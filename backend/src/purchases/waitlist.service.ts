import { Injectable, Logger } from '@nestjs/common';
import { AuthUser } from '../common/auth.decorators';
import { AppError, Errors } from '../common/errors';
import { DbService, Queryable } from '../db/db.service';
import { NeedsSweep, PurchasesService } from './purchases.service';

/** Motivos por los que la cabeza de la cola se salta: ya no puede recibir el cupo. */
const SKIP_CODES = new Set(['TICKET_LIMIT_REACHED', 'EVENT_CLOSED', 'SALES_CLOSED', 'NOT_FOUND']);

/**
 * Lista de espera por zona (bonus).
 *
 * - Unirse solo tiene sentido si no alcanza el cupo para la cantidad pedida (o ya hay cola).
 * - Mientras haya cola, una compra directa en esa zona responde SOLD_OUT: el cupo que se
 *   libera es de quien llegó primero (ver PurchasesService.reserveInTx).
 * - promote() corre en el mismo job que expira reservas (cada 5 s). Por zona toma un
 *   advisory lock de transacción, así dos instancias nunca ofrecen el mismo cupo, y
 *   reserva para la cabeza con el MISMO UPDATE condicional que una compra normal. El
 *   invariante 1 no cambia: la lista de espera no tiene un camino propio hacia el aforo.
 * - La oferta es una reserva normal: la persona paga desde la app antes de que venza. Si no
 *   paga, la reserva vence, el cupo vuelve y el siguiente de la cola lo recibe.
 */
@Injectable()
export class WaitlistService {
  private readonly logger = new Logger(WaitlistService.name);

  constructor(
    private readonly db: DbService,
    private readonly purchases: PurchasesService,
  ) {}

  async join(user: AuthUser, zoneId: string, quantity: number) {
    return this.db.tx(async (c) => {
      const z = (
        await c.query(
          `SELECT z.id, z.event_id, z.capacity - z.sold - z.reserved AS available, e.status, e.ends_at, e.max_tickets_per_user,
                  EXISTS (SELECT 1 FROM price_phases p WHERE p.zone_id = z.id AND tstzrange(p.starts_at, p.ends_at) @> now()) AS on_sale,
                  (SELECT count(*)::int FROM waitlist_entries w WHERE w.zone_id = z.id AND w.status = 'waiting') AS queue,
                  COALESCE((SELECT held FROM user_event_counters u WHERE u.user_id = $2 AND u.event_id = z.event_id), 0) AS held
             FROM zones z JOIN events e ON e.id = z.event_id
            WHERE z.id = $1`,
          [zoneId, user.id],
        )
      ).rows[0];
      if (!z || z.status !== 'published') throw Errors.notFound('La zona');
      if (new Date(z.ends_at) <= new Date()) throw Errors.conflict('EVENT_CLOSED', 'El evento ya terminó');
      if (!z.on_sale) throw Errors.conflict('SALES_CLOSED', 'La zona no está en venta');
      if (z.queue === 0 && z.available >= quantity) {
        throw Errors.conflict('SEATS_AVAILABLE', 'Hay cupo disponible: reserva directamente', { available: z.available });
      }
      if (z.held + quantity > z.max_tickets_per_user) {
        throw Errors.conflict('TICKET_LIMIT_REACHED', `Máximo ${z.max_tickets_per_user} entradas por cuenta para este evento`, { maxPerUser: z.max_tickets_per_user });
      }
      const ins = await c.query(
        `INSERT INTO waitlist_entries (event_id, zone_id, user_id, quantity) VALUES ($1, $2, $3, $4)
         ON CONFLICT (zone_id, user_id) WHERE status = 'waiting' DO NOTHING
         RETURNING id`,
        [z.event_id, zoneId, user.id, quantity],
      );
      if (!ins.rowCount) throw Errors.conflict('ALREADY_WAITING', 'Ya estás en la lista de espera de esta zona');
      return { entry: (await this.entries(c, user.id, ins.rows[0].id))[0] };
    });
  }

  async mine(user: AuthUser) {
    return { items: await this.entries(this.db.pool, user.id) };
  }

  async leave(user: AuthUser, id: string) {
    const r = await this.db.query(
      `UPDATE waitlist_entries SET status = 'cancelled', resolved_at = now() WHERE id = $1 AND user_id = $2 AND status = 'waiting' RETURNING id`,
      [id, user.id],
    );
    if (!r.length) {
      const e = await this.db.one(`SELECT status FROM waitlist_entries WHERE id = $1 AND user_id = $2`, [id, user.id]);
      if (!e) throw Errors.notFound('La entrada de la lista de espera');
      if (e.status !== 'cancelled') throw Errors.conflict('WAITLIST_NOT_WAITING', 'Esta solicitud ya no está en espera', { status: e.status });
    }
    return { id, status: 'cancelled' };
  }

  /** Ofrece el cupo libre a la cabeza de cada cola. Devuelve cuántas ofertas creó. */
  async promote(): Promise<number> {
    const zones = await this.db.query<{ zone_id: string }>(`SELECT DISTINCT zone_id FROM waitlist_entries WHERE status = 'waiting'`);
    let offers = 0;
    for (const { zone_id } of zones) offers += await this.promoteZone(zone_id);
    if (offers) this.logger.log({ offers }, 'lista de espera: cupos ofrecidos');
    return offers;
  }

  private async promoteZone(zoneId: string): Promise<number> {
    return this.db.tx(async (c) => {
      // Una sola instancia trabaja cada cola a la vez; las demás la saltan (no esperan).
      const lock = await c.query(`SELECT pg_try_advisory_xact_lock(hashtext('waitlist:' || $1)) AS ok`, [zoneId]);
      if (!lock.rows[0].ok) return 0;
      let offers = 0;
      for (;;) {
        const head = (
          await c.query(
            `SELECT * FROM waitlist_entries WHERE zone_id = $1 AND status = 'waiting' ORDER BY created_at, id LIMIT 1 FOR UPDATE`,
            [zoneId],
          )
        ).rows[0];
        if (!head) return offers;
        await c.query('SAVEPOINT offer');
        try {
          const r = await this.purchases.reserveInTx(c, head.user_id, zoneId, head.quantity, { fromWaitlist: true });
          await c.query(`UPDATE waitlist_entries SET status = 'offered', reservation_id = $2, resolved_at = now() WHERE id = $1`, [head.id, r.id]);
          await c.query('RELEASE SAVEPOINT offer');
          offers++;
        } catch (e) {
          await c.query('ROLLBACK TO SAVEPOINT offer');
          // Sin cupo suficiente para la cabeza: FIFO estricto, la cola espera.
          if (e instanceof NeedsSweep || (e instanceof AppError && e.code === 'SOLD_OUT')) return offers;
          const code = e instanceof AppError ? e.code : 'ERROR';
          if (!SKIP_CODES.has(code)) throw e;
          await c.query(`UPDATE waitlist_entries SET status = 'skipped', skip_reason = $2, resolved_at = now() WHERE id = $1`, [head.id, code]);
        }
      }
    });
  }

  private async entries(q: Queryable, userId: string, id?: string) {
    const rows = (
      await q.query(
        `SELECT w.*, e.name AS event_name, z.name AS zone_name,
                r.status AS reservation_status, r.expires_at AS reservation_expires_at, r.total_cents,
                CASE WHEN w.status = 'waiting' THEN
                  (SELECT count(*)::int FROM waitlist_entries x
                    WHERE x.zone_id = w.zone_id AND x.status = 'waiting' AND (x.created_at, x.id) <= (w.created_at, w.id))
                END AS position
           FROM waitlist_entries w
           JOIN events e ON e.id = w.event_id
           JOIN zones z ON z.id = w.zone_id
           LEFT JOIN reservations r ON r.id = w.reservation_id
          WHERE w.user_id = $1 AND ($2::uuid IS NULL OR w.id = $2)
          ORDER BY w.created_at DESC
          LIMIT 50`,
        [userId, id ?? null],
      )
    ).rows;
    return rows.map((w: any) => ({
      id: w.id,
      eventId: w.event_id,
      eventName: w.event_name,
      zoneId: w.zone_id,
      zoneName: w.zone_name,
      quantity: w.quantity,
      status: w.status,
      position: w.position,
      skipReason: w.skip_reason,
      createdAt: w.created_at,
      offer: w.reservation_id
        ? { reservationId: w.reservation_id, status: w.reservation_status, expiresAt: w.reservation_expires_at, totalCents: w.total_cents }
        : null,
    }));
  }
}
