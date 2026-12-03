import { Injectable } from '@nestjs/common';
import { PoolClient } from 'pg';
import { AuditService } from '../audit/audit.service';
import { AuthUser } from '../common/auth.decorators';
import { Errors } from '../common/errors';
import { DbService } from '../db/db.service';
import { EventsService } from '../events/events.service';
import { EventAccessService } from '../scanner/event-access.service';
import { CreateEventDto, GateDto, PhaseDto, UpdateEventDto, UpdateZoneDto, ZoneDto } from './admin.dto';

/**
 * Gestión de eventos para organizadores (solo los suyos) y admin (todos).
 * Cada cambio se registra en audit_log dentro de la misma transacción.
 */
@Injectable()
export class AdminEventsService {
  constructor(
    private readonly db: DbService,
    private readonly access: EventAccessService,
    private readonly audit: AuditService,
    private readonly events: EventsService,
  ) {}

  async list(user: AuthUser) {
    const rows = await this.db.query(
      `SELECT e.id, e.name, e.venue, e.starts_at, e.ends_at, e.status, e.organizer_id, e.external_ref, u.full_name AS organizer_name,
              CASE WHEN e.ends_at <= now() THEN 'ended'
                   WHEN EXISTS (SELECT 1 FROM zones zz JOIN price_phases p ON p.zone_id = zz.id WHERE zz.event_id = e.id AND tstzrange(p.starts_at, p.ends_at) @> now()) THEN 'on_sale'
                   WHEN EXISTS (SELECT 1 FROM zones zz JOIN price_phases p ON p.zone_id = zz.id WHERE zz.event_id = e.id AND p.starts_at > now()) THEN 'upcoming'
                   ELSE 'closed' END AS sales_state,
              COALESCE(SUM(z.capacity), 0)::int AS capacity, COALESCE(SUM(z.sold), 0)::int AS sold, COALESCE(SUM(z.reserved), 0)::int AS reserved
         FROM events e
         JOIN users u ON u.id = e.organizer_id
         LEFT JOIN zones z ON z.event_id = e.id
        WHERE $2 = 'admin' OR e.organizer_id = $1
        GROUP BY e.id, u.full_name
        ORDER BY e.starts_at DESC`,
      [user.id, user.role],
    );
    return {
      items: rows.map((e) => ({
        id: e.id, name: e.name, venue: e.venue, startsAt: e.starts_at, endsAt: e.ends_at, status: e.status, salesState: e.sales_state, code: e.external_ref,
        organizer: { id: e.organizer_id, name: e.organizer_name }, capacity: e.capacity, sold: e.sold, reserved: e.reserved,
      })),
    };
  }

  async detail(user: AuthUser, eventId: string) {
    await this.access.assertCanManage(user, eventId);
    const e = await this.db.one(`SELECT e.*, u.full_name AS organizer_name FROM events e JOIN users u ON u.id = e.organizer_id WHERE e.id = $1`, [eventId]);
    const zones = await this.db.query(
      `SELECT z.id, z.name, z.capacity, z.sold, z.reserved,
              COALESCE(json_agg(json_build_object('id', p.id, 'kind', p.kind, 'priceCents', p.price_cents, 'startsAt', p.starts_at, 'endsAt', p.ends_at)
                       ORDER BY p.starts_at) FILTER (WHERE p.id IS NOT NULL), '[]') AS phases
         FROM zones z LEFT JOIN price_phases p ON p.zone_id = z.id
        WHERE z.event_id = $1 GROUP BY z.id ORDER BY z.name`,
      [eventId],
    );
    const gates = await this.db.query(
      `SELECT g.id, g.name, COALESCE(array_agg(gz.zone_id) FILTER (WHERE gz.zone_id IS NOT NULL), '{}') AS zone_ids
         FROM gates g LEFT JOIN gate_zones gz ON gz.gate_id = g.id WHERE g.event_id = $1 GROUP BY g.id ORDER BY g.name`,
      [eventId],
    );
    const staff = await this.db.query(
      `SELECT u.id, u.email, u.full_name FROM event_staff s JOIN users u ON u.id = s.user_id WHERE s.event_id = $1 ORDER BY u.full_name`,
      [eventId],
    );
    return {
      id: e.id, name: e.name, description: e.description, venue: e.venue, startsAt: e.starts_at, endsAt: e.ends_at,
      refundDeadline: e.refund_deadline, maxTicketsPerUser: e.max_tickets_per_user, status: e.status,
      organizer: { id: e.organizer_id, name: e.organizer_name },
      zones: zones.map((z) => ({ id: z.id, name: z.name, capacity: z.capacity, sold: z.sold, reserved: z.reserved, phases: z.phases })),
      gates: gates.map((g) => ({ id: g.id, name: g.name, zoneIds: g.zone_ids })),
      staff: staff.map((s) => ({ id: s.id, email: s.email, fullName: s.full_name })),
    };
  }

  async create(user: AuthUser, dto: CreateEventDto, requestId?: string) {
    if (user.role !== 'admin' && user.role !== 'organizer') throw Errors.forbidden();
    const organizerId = user.role === 'admin' && dto.organizerId ? dto.organizerId : user.id;
    const id = await this.db.tx(async (c) => {
      if (organizerId !== user.id) {
        const o = (await c.query(`SELECT 1 FROM users WHERE id = $1 AND role IN ('organizer', 'admin')`, [organizerId])).rows[0];
        if (!o) throw Errors.unprocessable('INVALID_ORGANIZER', 'El organizador no existe');
      }
      const e = (
        await c.query(
          `INSERT INTO events (organizer_id, name, description, venue, starts_at, ends_at, refund_deadline, max_tickets_per_user, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
          [organizerId, dto.name, dto.description ?? '', dto.venue ?? '', dto.startsAt, dto.endsAt, dto.refundDeadline, dto.maxTicketsPerUser, dto.status ?? 'published'],
        )
      ).rows[0];
      const zoneIds = new Map<string, string>();
      for (const z of dto.zones ?? []) zoneIds.set(z.name, await this.insertZone(c, e.id, z));
      for (const g of dto.gates ?? []) {
        const ids = (g.zoneNames ?? []).map((n) => {
          const zid = zoneIds.get(n);
          if (!zid) throw Errors.unprocessable('UNKNOWN_ZONE', `La puerta ${g.name} referencia una zona inexistente: ${n}`);
          return zid;
        });
        await this.insertGate(c, e.id, g.name, ids);
      }
      await this.audit.record(c, user, { action: 'event.create', entityType: 'event', entityId: e.id, eventId: e.id, details: { name: dto.name, zones: dto.zones?.length ?? 0, gates: dto.gates?.length ?? 0 } }, requestId);
      return e.id as string;
    });
    this.events.invalidate(id);
    return this.detail(user, id);
  }

  async update(user: AuthUser, eventId: string, dto: UpdateEventDto, requestId?: string) {
    await this.db.tx(async (c) => {
      await this.access.assertCanManage(user, eventId, c);
      const sets: string[] = [];
      const params: unknown[] = [eventId];
      const map: Record<string, string> = {
        name: 'name', description: 'description', venue: 'venue', startsAt: 'starts_at', endsAt: 'ends_at',
        refundDeadline: 'refund_deadline', maxTicketsPerUser: 'max_tickets_per_user', status: 'status',
      };
      for (const [k, col] of Object.entries(map)) {
        const v = (dto as any)[k];
        if (v !== undefined) {
          params.push(v);
          sets.push(`${col} = $${params.length}`);
        }
      }
      if (!sets.length) return;
      await c.query(`UPDATE events SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, params);
      await this.audit.record(c, user, { action: 'event.update', entityType: 'event', entityId: eventId, eventId, details: { ...dto } }, requestId);
    });
    this.events.invalidate(eventId);
    return this.detail(user, eventId);
  }

  async addZone(user: AuthUser, eventId: string, dto: ZoneDto, requestId?: string) {
    await this.db.tx(async (c) => {
      await this.access.assertCanManage(user, eventId, c);
      const id = await this.insertZone(c, eventId, dto);
      await this.audit.record(c, user, { action: 'zone.create', entityType: 'zone', entityId: id, eventId, details: { name: dto.name, capacity: dto.capacity } }, requestId);
    });
    this.events.invalidate(eventId);
    return this.detail(user, eventId);
  }

  async updateZone(user: AuthUser, zoneId: string, dto: UpdateZoneDto, requestId?: string) {
    const eventId = await this.eventOfZone(zoneId);
    await this.db.tx(async (c) => {
      await this.access.assertCanManage(user, eventId, c);
      // Reducir el aforo por debajo de vendidas + reservadas viola el CHECK de la zona -> 409.
      const r = await c.query(
        `UPDATE zones SET name = COALESCE($2, name), capacity = COALESCE($3, capacity) WHERE id = $1 RETURNING capacity, sold, reserved`,
        [zoneId, dto.name ?? null, dto.capacity ?? null],
      ).catch((e) => {
        if (e.code === '23514') throw Errors.conflict('CAPACITY_BELOW_SOLD', 'El aforo no puede quedar por debajo de vendidas + reservadas');
        throw e;
      });
      await this.audit.record(c, user, { action: 'zone.update', entityType: 'zone', entityId: zoneId, eventId, details: { ...dto, after: r.rows[0] } }, requestId);
    });
    this.events.invalidate(eventId);
    return this.detail(user, eventId);
  }

  async addPhase(user: AuthUser, zoneId: string, dto: PhaseDto, requestId?: string) {
    const eventId = await this.eventOfZone(zoneId);
    await this.db.tx(async (c) => {
      await this.access.assertCanManage(user, eventId, c);
      const id = await this.insertPhase(c, zoneId, dto);
      await this.audit.record(c, user, { action: 'phase.create', entityType: 'price_phase', entityId: id, eventId, details: { zoneId, ...dto } }, requestId);
    });
    this.events.invalidate(eventId);
    return this.detail(user, eventId);
  }

  async deletePhase(user: AuthUser, phaseId: string, requestId?: string) {
    const p = await this.db.one(`SELECT p.*, z.event_id FROM price_phases p JOIN zones z ON z.id = p.zone_id WHERE p.id = $1`, [phaseId]);
    if (!p) throw Errors.notFound('La fase');
    await this.db.tx(async (c) => {
      await this.access.assertCanManage(user, p.event_id, c);
      await c.query(`DELETE FROM price_phases WHERE id = $1`, [phaseId]);
      await this.audit.record(c, user, { action: 'phase.delete', entityType: 'price_phase', entityId: phaseId, eventId: p.event_id, details: { kind: p.kind, priceCents: p.price_cents } }, requestId);
    });
    this.events.invalidate(p.event_id);
    return this.detail(user, p.event_id);
  }

  async addGate(user: AuthUser, eventId: string, dto: GateDto, requestId?: string) {
    await this.db.tx(async (c) => {
      await this.access.assertCanManage(user, eventId, c);
      const zoneIds = dto.zoneIds ?? [];
      if (zoneIds.length) {
        const ok = await c.query(`SELECT count(*)::int AS n FROM zones WHERE event_id = $1 AND id = ANY($2::uuid[])`, [eventId, zoneIds]);
        if (ok.rows[0].n !== zoneIds.length) throw Errors.unprocessable('UNKNOWN_ZONE', 'Alguna zona no pertenece al evento');
      }
      const id = await this.insertGate(c, eventId, dto.name, zoneIds);
      await this.audit.record(c, user, { action: 'gate.create', entityType: 'gate', entityId: id, eventId, details: { name: dto.name, zoneIds } }, requestId);
    });
    return this.detail(user, eventId);
  }

  async assignStaff(user: AuthUser, eventId: string, email: string, requestId?: string) {
    await this.db.tx(async (c) => {
      await this.access.assertCanManage(user, eventId, c);
      const s = (await c.query(`SELECT id, role, organizer_id FROM users WHERE email = $1`, [email])).rows[0];
      if (!s || s.role !== 'staff') throw Errors.unprocessable('NOT_STAFF', 'No existe un usuario staff con ese correo');
      // El staff pertenece a un organizador: solo trabaja en eventos de ese organizador.
      // Staff sin organizador (creado por un admin) sirve para cualquier evento.
      const ev = (await c.query(`SELECT organizer_id FROM events WHERE id = $1`, [eventId])).rows[0];
      if (s.organizer_id && s.organizer_id !== ev.organizer_id) {
        throw Errors.unprocessable('STAFF_OTHER_ORGANIZER', 'Ese staff pertenece a otro organizador');
      }
      await c.query(`INSERT INTO event_staff (event_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [eventId, s.id]);
      await this.audit.record(c, user, { action: 'staff.assign', entityType: 'user', entityId: s.id, eventId, details: { email } }, requestId);
    });
    return this.detail(user, eventId);
  }

  async removeStaff(user: AuthUser, eventId: string, staffId: string, requestId?: string) {
    await this.db.tx(async (c) => {
      await this.access.assertCanManage(user, eventId, c);
      await c.query(`DELETE FROM event_staff WHERE event_id = $1 AND user_id = $2`, [eventId, staffId]);
      await this.audit.record(c, user, { action: 'staff.remove', entityType: 'user', entityId: staffId, eventId }, requestId);
    });
    return this.detail(user, eventId);
  }

  /** Staff disponible: el admin ve todo; un organizador, el suyo y el staff sin organizador. */
  async staffUsers(user: AuthUser) {
    const rows = await this.db.query(
      `SELECT id, email, full_name FROM users
        WHERE role = 'staff' AND active AND ($1::uuid IS NULL OR organizer_id IS NULL OR organizer_id = $1)
        ORDER BY full_name LIMIT 500`,
      [user.role === 'admin' ? null : user.id],
    );
    return { items: rows.map((u) => ({ id: u.id, email: u.email, fullName: u.full_name })) };
  }

  private async eventOfZone(zoneId: string): Promise<string> {
    const z = await this.db.one(`SELECT event_id FROM zones WHERE id = $1`, [zoneId]);
    if (!z) throw Errors.notFound('La zona');
    return z.event_id;
  }

  private async insertZone(c: PoolClient, eventId: string, z: ZoneDto): Promise<string> {
    const r = await c.query(`INSERT INTO zones (event_id, name, capacity) VALUES ($1, $2, $3) RETURNING id`, [eventId, z.name, z.capacity]);
    for (const p of z.phases ?? []) await this.insertPhase(c, r.rows[0].id, p);
    return r.rows[0].id;
  }

  private async insertPhase(c: PoolClient, zoneId: string, p: PhaseDto): Promise<string> {
    if (new Date(p.endsAt) <= new Date(p.startsAt)) throw Errors.unprocessable('INVALID_PHASE', 'La fase debe terminar después de empezar');
    const r = await c.query(
      `INSERT INTO price_phases (zone_id, kind, price_cents, starts_at, ends_at) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [zoneId, p.kind, p.priceCents, p.startsAt, p.endsAt],
    );
    return r.rows[0].id;
  }

  private async insertGate(c: PoolClient, eventId: string, name: string, zoneIds: string[]): Promise<string> {
    const g = await c.query(`INSERT INTO gates (event_id, name) VALUES ($1, $2) RETURNING id`, [eventId, name]);
    for (const zid of zoneIds) await c.query(`INSERT INTO gate_zones (gate_id, zone_id) VALUES ($1, $2)`, [g.rows[0].id, zid]);
    return g.rows[0].id;
  }
}
