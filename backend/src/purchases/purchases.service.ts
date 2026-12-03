import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { PoolClient } from 'pg';
import { APP_CONFIG, AppConfig } from '../config/config';
import { DbService, Queryable } from '../db/db.service';
import { AuthUser } from '../common/auth.decorators';
import { Errors } from '../common/errors';
import { IdempotencyService } from '../common/idempotency.service';
import { PaymentGateway } from './payment-gateway';

/** Señal interna: el cupo parece agotado pero hay reservas vencidas sin barrer. */
export class NeedsSweep extends Error {}

export function shapeReservation(r: any) {
  return {
    id: r.id,
    eventId: r.event_id,
    zoneId: r.zone_id,
    quantity: r.quantity,
    phase: r.phase_kind,
    unitPriceCents: r.unit_price_cents,
    totalCents: r.total_cents,
    currency: r.currency,
    status: r.status,
    expiresAt: r.expires_at,
    createdAt: r.created_at,
  };
}

function errorBody(code: string, message: string, details?: Record<string, unknown>) {
  return { error: { code, message, details } };
}

@Injectable()
export class PurchasesService {
  private readonly logger = new Logger(PurchasesService.name);

  constructor(
    private readonly db: DbService,
    private readonly idem: IdempotencyService,
    private readonly gateway: PaymentGateway,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  // ======================================================================= RESERVAR
  /**
   * INVARIANTE 1. El cupo se toma con un UPDATE condicional sobre la fila de la zona:
   *
   *   UPDATE zones SET reserved = reserved + n
   *    WHERE id = $zona AND sold + reserved + n <= capacity
   *
   * PostgreSQL bloquea la fila; las transacciones concurrentes esperan y, al obtener el
   * bloqueo, RE-EVALÚAN el WHERE contra la versión confirmada (READ COMMITTED). Si ya no
   * cabe, el UPDATE afecta 0 filas y respondemos 409. No existe un "leer y luego
   * insertar" con ventana de carrera. Además, el CHECK zone_capacity_not_exceeded haría
   * fallar cualquier escritura que sobrevendiera.
   */
  async reserve(user: AuthUser, dto: { zoneId: string; quantity: number }, key: string) {
    const attempt = () =>
      this.idem.run({ userId: user.id, scope: 'reserve', key, requestBody: dto }, async (c) => {
        const reservation = await this.reserveInTx(c, user.id, dto.zoneId, dto.quantity);
        return { statusCode: HttpStatus.CREATED, body: { reservation: shapeReservation(reservation), serverTime: new Date().toISOString() } };
      });
    try {
      return await attempt();
    } catch (e) {
      if (!(e instanceof NeedsSweep)) throw e;
      // Hay reservas vencidas aún contadas en "reserved" (p. ej. el proceso se reinició
      // y el job no corrió todavía). Las liberamos y reintentamos una sola vez.
      await this.expireDue({ zoneId: dto.zoneId });
      try {
        return await attempt();
      } catch (e2) {
        if (e2 instanceof NeedsSweep) throw Errors.conflict('SOLD_OUT', 'No queda cupo en la zona');
        throw e2;
      }
    }
  }

  /**
   * fromWaitlist: la llama el job de la lista de espera para la cabeza de la cola. Una compra
   * directa, en cambio, no puede adelantarse a quien ya está esperando en la zona.
   */
  async reserveInTx(c: PoolClient, userId: string, zoneId: string, quantity: number, opts: { fromWaitlist?: boolean } = {}) {
    const info = (
      await c.query(
        `SELECT z.id, z.event_id, e.max_tickets_per_user, e.status, e.ends_at,
                cur.kind AS phase_kind, cur.price_cents
           FROM zones z
           JOIN events e ON e.id = z.event_id
           LEFT JOIN LATERAL (
             SELECT kind, price_cents FROM price_phases p
              WHERE p.zone_id = z.id AND tstzrange(p.starts_at, p.ends_at) @> now() LIMIT 1) cur ON true
          WHERE z.id = $1`,
        [zoneId],
      )
    ).rows[0];
    if (!info || info.status !== 'published') throw Errors.notFound('La zona');
    if (new Date(info.ends_at) <= new Date()) throw Errors.conflict('EVENT_CLOSED', 'El evento ya terminó');
    if (!info.phase_kind) throw Errors.conflict('SALES_CLOSED', 'No hay una fase de precio vigente para esta zona');

    // Lista de espera: si hay gente en cola, el cupo que se libere es de ellos (FIFO).
    if (!opts.fromWaitlist) {
      const q = await c.query(`SELECT count(*)::int AS n FROM waitlist_entries WHERE zone_id = $1 AND status = 'waiting'`, [zoneId]);
      if (q.rows[0].n > 0) {
        throw Errors.conflict('SOLD_OUT', 'No queda cupo: hay personas en la lista de espera de esta zona', { waitlist: q.rows[0].n });
      }
    }

    // 0) Atajo de rendimiento, NO es la garantía: si la zona ya se ve agotada, respondemos
    //    409 sin hacer cola por el bloqueo de la fila. Un "disponible" aquí no asegura nada;
    //    quien decide es el UPDATE condicional del paso 1.
    const peek = await c.query(`SELECT capacity - sold - reserved AS available FROM zones WHERE id = $1`, [zoneId]);
    const seat =
      peek.rows[0].available < quantity
        ? { rowCount: 0 }
        : // 1) Aforo: decremento atómico condicional (ver comentario de reserve()).
          await c.query(
      `UPDATE zones SET reserved = reserved + $2
        WHERE id = $1 AND sold + reserved + $2 <= capacity
        RETURNING capacity - sold - reserved AS available`,
      [zoneId, quantity],
    );
    if (seat.rowCount === 0) {
      const stale = await c.query(
        `SELECT 1 FROM reservations WHERE zone_id = $1 AND status = 'active' AND expires_at <= now() LIMIT 1`,
        [zoneId],
      );
      if (stale.rowCount) throw new NeedsSweep();
      throw Errors.conflict('SOLD_OUT', 'No queda cupo suficiente en la zona', { requested: quantity });
    }

    // 2) Límite por cuenta y evento: mismo patrón atómico sobre la fila del contador.
    await c.query(
      `INSERT INTO user_event_counters (user_id, event_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [userId, info.event_id],
    );
    const limit = await c.query(
      `UPDATE user_event_counters SET held = held + $3
        WHERE user_id = $1 AND event_id = $2 AND held + $3 <= $4
        RETURNING held`,
      [userId, info.event_id, quantity, info.max_tickets_per_user],
    );
    if (limit.rowCount === 0) {
      // El throw revierte también el UPDATE de la zona (misma transacción).
      throw Errors.conflict('TICKET_LIMIT_REACHED', `Máximo ${info.max_tickets_per_user} entradas por cuenta para este evento`, {
        maxPerUser: info.max_tickets_per_user,
      });
    }

    // 3) Precio: lo fija el servidor con la fase vigente AL RESERVAR.
    const r = await c.query(
      `INSERT INTO reservations (user_id, event_id, zone_id, quantity, phase_kind, unit_price_cents, total_cents, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $6::int * $4::int, now() + make_interval(secs => $7))
       RETURNING *`,
      [userId, info.event_id, zoneId, quantity, info.phase_kind, info.price_cents, this.config.reservationTtlSec],
    );
    return r.rows[0];
  }

  // ======================================================================= PAGAR
  /**
   * INVARIANTE 2. Dentro de la transacción de idempotencia:
   *  - SELECT ... FOR UPDATE de la reserva: dos pagos de la misma reserva se serializan.
   *  - Si ya está pagada -> 409 (con otra clave) o la respuesta guardada (misma clave).
   *  - Índice único parcial payments(reservation_id) WHERE status <> 'failed': aunque
   *    todo lo anterior fallara, la base no acepta un segundo cobro de la misma reserva.
   *  - El monto es reservations.total_cents; nada del cliente participa en el precio.
   *
   * Política de pago tardío (la reserva venció antes de pagar):
   *  a) si la reserva aún figura activa (el job no la liberó), el cupo sigue retenido: se emite.
   *  b) si ya se liberó, se intenta tomar cupo de nuevo con el mismo UPDATE atómico; si hay, se emite.
   *  c) si no hay cupo (o se superaría el límite por cuenta), se cobra y se reembolsa en el
   *     acto: payment.status = refunded, outcome = refunded_late, respuesta 409 explícita.
   */
  async pay(user: AuthUser, reservationId: string, dto: { paymentToken?: string }, key: string) {
    return this.idem.run<unknown>({ userId: user.id, scope: `pay:${reservationId}`, key, requestBody: dto }, async (c) => {
      const r = (await c.query(`SELECT * FROM reservations WHERE id = $1 AND user_id = $2 FOR UPDATE`, [reservationId, user.id])).rows[0];
      if (!r) throw Errors.notFound('La reserva');
      if (r.status === 'paid') {
        const p = (await c.query(`SELECT id FROM payments WHERE reservation_id = $1 AND status <> 'failed'`, [r.id])).rows[0];
        throw Errors.conflict('ALREADY_PAID', 'La reserva ya fue pagada', { paymentId: p?.id });
      }
      if (r.status === 'cancelled') throw Errors.conflict('RESERVATION_CANCELLED', 'La reserva fue cancelada');

      const charge = await this.gateway.charge({ amountCents: r.total_cents, token: dto.paymentToken ?? 'tok_visa', idempotencyKey: `reservation:${r.id}` });
      if (!charge.ok) {
        const failed = await c.query(
          `INSERT INTO payments (reservation_id, user_id, amount_cents, status, outcome, provider_ref, failure_code)
           VALUES ($1, $2, $3, 'failed', 'declined', 'none', $4) RETURNING id`,
          [r.id, user.id, r.total_cents, charge.code],
        );
        return {
          statusCode: HttpStatus.PAYMENT_REQUIRED,
          body: errorBody('PAYMENT_DECLINED', 'El pago fue rechazado', { reason: charge.code, paymentId: failed.rows[0].id }),
        };
      }

      let outcome: 'issued' | 'issued_late' | 'refunded_late';
      if (r.status === 'active') {
        // El cupo sigue retenido por esta reserva: pasa de reserved a sold.
        await c.query(`UPDATE zones SET reserved = reserved - $2, sold = sold + $2 WHERE id = $1`, [r.zone_id, r.quantity]);
        outcome = new Date(r.expires_at) > new Date() ? 'issued' : 'issued_late';
      } else {
        // r.status === 'expired': el cupo se liberó; intentamos recuperarlo atómicamente.
        outcome = (await this.reacquire(c, r)) ? 'issued_late' : 'refunded_late';
      }

      if (outcome === 'refunded_late') {
        const pay = await c.query(
          `INSERT INTO payments (reservation_id, user_id, amount_cents, refunded_cents, status, outcome, provider_ref)
           VALUES ($1, $2, $3, $3, 'refunded', 'refunded_late', $4) RETURNING *`,
          [r.id, user.id, r.total_cents, charge.providerRef],
        );
        await this.gateway.refund({ providerRef: charge.providerRef, amountCents: r.total_cents, idempotencyKey: `late:${r.id}` });
        await c.query(
          `INSERT INTO refunds (payment_id, amount_cents, reason) VALUES ($1, $2, 'pago recibido con la reserva vencida y sin cupo')`,
          [pay.rows[0].id, r.total_cents],
        );
        return {
          statusCode: HttpStatus.CONFLICT,
          body: errorBody('RESERVATION_EXPIRED_REFUNDED', 'La reserva venció y ya no hay cupo: el pago se reembolsó automáticamente', {
            paymentId: pay.rows[0].id,
            refundedCents: r.total_cents,
          }),
        };
      }

      const pay = await c.query(
        `INSERT INTO payments (reservation_id, user_id, amount_cents, status, outcome, provider_ref)
         VALUES ($1, $2, $3, 'succeeded', $4, $5) RETURNING *`,
        [r.id, user.id, r.total_cents, outcome, charge.providerRef],
      );
      await c.query(`UPDATE reservations SET status = 'paid', resolved_at = now() WHERE id = $1`, [r.id]);
      const tickets = await c.query(
        `INSERT INTO tickets (event_id, zone_id, reservation_id, payment_id, purchaser_id, owner_id, price_cents)
         SELECT $1, $2, $3, $4, $5, $5, $6 FROM generate_series(1, $7)
         RETURNING id, status, version, price_cents, zone_id, event_id`,
        [r.event_id, r.zone_id, r.id, pay.rows[0].id, user.id, r.unit_price_cents, r.quantity],
      );
      return {
        statusCode: HttpStatus.CREATED,
        body: {
          payment: { id: pay.rows[0].id, amountCents: pay.rows[0].amount_cents, status: pay.rows[0].status, outcome },
          reservation: shapeReservation({ ...r, status: 'paid' }),
          tickets: tickets.rows.map((t) => ({ id: t.id, status: t.status, version: t.version, priceCents: t.price_cents, zoneId: t.zone_id, eventId: t.event_id })),
        },
      };
    });
  }

  /** Re-toma cupo y límite por cuenta para una reserva ya liberada. Todo o nada (SAVEPOINT). */
  private async reacquire(c: PoolClient, r: any): Promise<boolean> {
    await c.query('SAVEPOINT reacquire');
    const seat = await c.query(
      `UPDATE zones SET sold = sold + $2 WHERE id = $1 AND sold + reserved + $2 <= capacity RETURNING id`,
      [r.zone_id, r.quantity],
    );
    if (seat.rowCount) {
      await c.query(`INSERT INTO user_event_counters (user_id, event_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [r.user_id, r.event_id]);
      const lim = await c.query(
        `UPDATE user_event_counters uc SET held = held + $3
           FROM events e
          WHERE uc.user_id = $1 AND uc.event_id = $2 AND e.id = uc.event_id AND uc.held + $3 <= e.max_tickets_per_user
          RETURNING uc.held`,
        [r.user_id, r.event_id, r.quantity],
      );
      if (lim.rowCount) {
        await c.query('RELEASE SAVEPOINT reacquire');
        return true;
      }
    }
    await c.query('ROLLBACK TO SAVEPOINT reacquire');
    return false;
  }

  // ======================================================================= CANCELAR
  async cancel(user: AuthUser, reservationId: string) {
    return this.db.tx(async (c) => {
      const r = (await c.query(`SELECT * FROM reservations WHERE id = $1 AND user_id = $2 FOR UPDATE`, [reservationId, user.id])).rows[0];
      if (!r) throw Errors.notFound('La reserva');
      if (r.status === 'paid') throw Errors.conflict('ALREADY_PAID', 'La reserva ya fue pagada; solicita un reembolso de la entrada');
      if (r.status === 'active') {
        await this.release(c, r, 'cancelled');
        r.status = 'cancelled';
      }
      // expired / cancelled: ya no retiene cupo; la operación es idempotente.
      return { reservation: shapeReservation(r) };
    });
  }

  async getReservation(user: AuthUser, id: string) {
    const r = await this.db.one(`SELECT * FROM reservations WHERE id = $1 AND user_id = $2`, [id, user.id]);
    if (!r) throw Errors.notFound('La reserva');
    return { reservation: shapeReservation(r), serverTime: new Date().toISOString() };
  }

  /** Devuelve el cupo y el contador por cuenta de una reserva activa. */
  private async release(c: Queryable, r: any, status: 'expired' | 'cancelled') {
    await c.query(`UPDATE reservations SET status = $2, resolved_at = now() WHERE id = $1`, [r.id, status]);
    await c.query(`UPDATE zones SET reserved = reserved - $2 WHERE id = $1`, [r.zone_id, r.quantity]);
    await c.query(`UPDATE user_event_counters SET held = held - $3 WHERE user_id = $1 AND event_id = $2`, [r.user_id, r.event_id, r.quantity]);
  }

  // ======================================================================= EXPIRACIÓN
  /**
   * Libera reservas vencidas en lotes. FOR UPDATE SKIP LOCKED permite correr varias
   * instancias del job (o el job + un barrido puntual) sin bloquearse ni procesar dos
   * veces la misma reserva; una reserva que un pago tiene bloqueada se salta y la
   * resuelve ese pago. Orden de bloqueos: reserva -> zona -> contador (igual que pagar),
   * así no hay ciclos de espera.
   */
  async expireDue(opts: { zoneId?: string; batchSize?: number } = {}): Promise<number> {
    const batch = opts.batchSize ?? 500;
    let total = 0;
    for (;;) {
      const n = await this.db.tx(async (c) => {
        const due = await c.query(
          `UPDATE reservations r SET status = 'expired', resolved_at = now()
             FROM (SELECT id FROM reservations
                    WHERE status = 'active' AND expires_at <= now() AND ($1::uuid IS NULL OR zone_id = $1)
                    ORDER BY expires_at
                    LIMIT $2
                    FOR UPDATE SKIP LOCKED) due
            WHERE r.id = due.id
            RETURNING r.zone_id, r.event_id, r.user_id, r.quantity`,
          [opts.zoneId ?? null, batch],
        );
        const byZone = new Map<string, number>();
        const byUser = new Map<string, { userId: string; eventId: string; qty: number }>();
        for (const row of due.rows) {
          byZone.set(row.zone_id, (byZone.get(row.zone_id) ?? 0) + row.quantity);
          const k = `${row.user_id}|${row.event_id}`;
          const cur = byUser.get(k) ?? { userId: row.user_id, eventId: row.event_id, qty: 0 };
          cur.qty += row.quantity;
          byUser.set(k, cur);
        }
        for (const [zoneId, qty] of [...byZone].sort(([a], [b]) => a.localeCompare(b))) {
          await c.query(`UPDATE zones SET reserved = reserved - $2 WHERE id = $1`, [zoneId, qty]);
        }
        for (const u of [...byUser.values()].sort((a, b) => (a.userId + a.eventId).localeCompare(b.userId + b.eventId))) {
          await c.query(`UPDATE user_event_counters SET held = held - $3 WHERE user_id = $1 AND event_id = $2`, [u.userId, u.eventId, u.qty]);
        }
        return due.rowCount ?? 0;
      });
      total += n;
      if (n < batch) break;
    }
    if (total) this.logger.log({ expired: total, zoneId: opts.zoneId }, 'reservas vencidas liberadas');
    return total;
  }

  // ======================================================================= HISTORIAL
  async history(user: AuthUser) {
    const reservations = await this.db.query(
      `SELECT r.*, e.name AS event_name, z.name AS zone_name,
              p.id AS payment_id, p.status AS payment_status, p.outcome AS payment_outcome,
              p.amount_cents AS paid_cents, p.refunded_cents
         FROM reservations r
         JOIN events e ON e.id = r.event_id
         JOIN zones z ON z.id = r.zone_id
         LEFT JOIN payments p ON p.reservation_id = r.id AND p.status <> 'failed'
        WHERE r.user_id = $1
        ORDER BY r.created_at DESC
        LIMIT 200`,
      [user.id],
    );
    return {
      items: reservations.map((r) => ({
        ...shapeReservation(r),
        eventName: r.event_name,
        zoneName: r.zone_name,
        payment: r.payment_id
          ? { id: r.payment_id, status: r.payment_status, outcome: r.payment_outcome, amountCents: r.paid_cents, refundedCents: r.refunded_cents }
          : null,
      })),
    };
  }
}

