import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../config/config';
import { DbService, Queryable } from '../db/db.service';
import { Errors } from '../common/errors';
import { clampLimit, decodeCursor, encodeCursor, page } from '../common/pagination';
import { MicroCache } from './micro-cache';

export interface ZoneAvailability {
  id: string;
  name: string;
  capacity: number;
  sold: number;
  reserved: number;
  available: number;
  /** Personas en la lista de espera de la zona. */
  waiting: number;
  currentPhase: { kind: string; priceCents: number; endsAt: string } | null;
  phases: { kind: string; priceCents: number; startsAt: string; endsAt: string }[];
}

/**
 * Disponibilidad = capacity - sold - reserved, leída de UNA fila por zona (contadores
 * mantenidos transaccionalmente), nunca con COUNT(*) sobre tickets/reservas.
 * La fase vigente se busca con tstzrange(...) @> now(), que aprovecha el índice GiST
 * de la restricción de no solapamiento.
 */
const ZONES_SQL = `
  SELECT z.id, z.event_id, z.name, z.capacity, z.sold, z.reserved,
         GREATEST(z.capacity - z.sold - z.reserved, 0) AS available,
         (SELECT count(*)::int FROM waitlist_entries w WHERE w.zone_id = z.id AND w.status = 'waiting') AS waiting,
         cur.kind AS phase_kind, cur.price_cents AS phase_price, cur.ends_at AS phase_ends_at,
         COALESCE((SELECT json_agg(json_build_object('kind', p.kind, 'priceCents', p.price_cents,
                     'startsAt', p.starts_at, 'endsAt', p.ends_at) ORDER BY p.starts_at)
                   FROM price_phases p WHERE p.zone_id = z.id), '[]') AS phases
    FROM zones z
    LEFT JOIN LATERAL (
      SELECT kind, price_cents, ends_at FROM price_phases p
       WHERE p.zone_id = z.id AND tstzrange(p.starts_at, p.ends_at) @> now()
       LIMIT 1) cur ON true
   WHERE z.event_id = ANY($1::uuid[])
   ORDER BY z.name`;

@Injectable()
export class EventsService {
  private readonly cache: MicroCache<any>;

  constructor(
    private readonly db: DbService,
    @Inject(APP_CONFIG) config: AppConfig,
  ) {
    this.cache = new MicroCache(config.availabilityCacheMs);
  }

  async list(params: { cursor?: string; limit?: number }) {
    const limit = clampLimit(params.limit, 20, 100);
    const key = `list:${params.cursor ?? ''}:${limit}`;
    return this.cache.get(key, async () => {
      const cur = decodeCursor(params.cursor);
      const events = await this.db.query(
        `SELECT id, name, description, venue, starts_at, ends_at, refund_deadline, max_tickets_per_user
           FROM events
          WHERE status = 'published' AND ends_at > now()
            AND ($1::timestamptz IS NULL OR (starts_at, id) > ($1::timestamptz, $2::uuid))
          ORDER BY starts_at, id
          LIMIT $3`,
        [cur?.t ?? null, cur?.id ?? null, limit + 1],
      );
      const zones = await this.zonesFor(this.db.pool, events.map((e) => e.id));
      const result = page(events.map((e) => this.shape(e, zones)), limit, (e: any) => encodeCursor(e.startsAt, e.id));
      return { ...result, generatedAt: new Date().toISOString() };
    });
  }

  async detail(eventId: string) {
    return this.cache.get(`detail:${eventId}`, async () => {
      const e = await this.db.one(
        `SELECT id, name, description, venue, starts_at, ends_at, refund_deadline, max_tickets_per_user
           FROM events WHERE id = $1 AND status = 'published'`,
        [eventId],
      );
      if (!e) throw Errors.notFound('El evento');
      const zones = await this.zonesFor(this.db.pool, [eventId]);
      return { ...this.shape(e, zones), generatedAt: new Date().toISOString() };
    });
  }

  invalidate(eventId?: string) {
    // Tras una compra no se invalida a propósito: el TTL de 1 s acota el desfase y
    // evita que cada compra provoque una consulta extra. Sí se invalida al editar eventos.
    if (eventId) this.cache.invalidate(`detail:${eventId}`);
    this.cache.invalidate();
  }

  async zonesFor(q: Queryable, eventIds: string[]): Promise<Map<string, ZoneAvailability[]>> {
    const map = new Map<string, ZoneAvailability[]>();
    if (!eventIds.length) return map;
    const rows = (await q.query(ZONES_SQL, [eventIds])).rows;
    for (const r of rows) {
      const list = map.get(r.event_id) ?? [];
      list.push({
        id: r.id,
        name: r.name,
        capacity: r.capacity,
        sold: r.sold,
        reserved: r.reserved,
        available: r.available,
        waiting: r.waiting,
        currentPhase: r.phase_kind ? { kind: r.phase_kind, priceCents: r.phase_price, endsAt: r.phase_ends_at } : null,
        phases: r.phases,
      });
      map.set(r.event_id, list);
    }
    return map;
  }

  private shape(e: any, zones: Map<string, ZoneAvailability[]>) {
    return {
      id: e.id,
      name: e.name,
      description: e.description,
      venue: e.venue,
      startsAt: e.starts_at,
      endsAt: e.ends_at,
      refundDeadline: e.refund_deadline,
      maxTicketsPerUser: e.max_tickets_per_user,
      ...salesState(e.ends_at, zones.get(e.id) ?? []),
      zones: zones.get(e.id) ?? [],
    };
  }
}

/**
 * Estado de venta derivado de fechas y fases (no se guarda, así nunca queda desactualizado):
 * on_sale (alguna zona tiene fase vigente), upcoming (la venta abre en salesOpenAt),
 * closed (ya no hay fases por delante) o ended (el evento terminó).
 */
export function salesState(endsAt: Date | string, zones: Pick<ZoneAvailability, 'currentPhase' | 'phases'>[], now = new Date()) {
  const starts = zones.flatMap((z) => z.phases.map((p) => new Date(p.startsAt).getTime())).filter((t) => t > now.getTime());
  const salesOpenAt = starts.length ? new Date(Math.min(...starts)).toISOString() : null;
  if (new Date(endsAt) <= now) return { salesState: 'ended' as const, salesOpenAt: null };
  if (zones.some((z) => z.currentPhase)) return { salesState: 'on_sale' as const, salesOpenAt: null };
  return salesOpenAt ? { salesState: 'upcoming' as const, salesOpenAt } : { salesState: 'closed' as const, salesOpenAt: null };
}
