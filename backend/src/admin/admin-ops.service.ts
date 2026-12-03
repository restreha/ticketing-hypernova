import { Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { AuthService } from '../auth/auth.service';
import { AuthUser, Role } from '../common/auth.decorators';
import { Errors } from '../common/errors';
import { clampLimit, decodeCursor, encodeCursor, page } from '../common/pagination';
import { DbService } from '../db/db.service';
import { EventAccessService } from '../scanner/event-access.service';
import { TicketOpsService } from '../tickets/ticket-ops.service';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class AdminOpsService {
  constructor(
    private readonly db: DbService,
    private readonly access: EventAccessService,
    private readonly audit: AuditService,
    private readonly ops: TicketOpsService,
    private readonly auth: AuthService,
  ) {}

  // ------------------------------------------------------------------ ventas
  /** Lee los contadores de zona (O(zonas)), así el portal puede consultar cada pocos segundos. */
  async sales(user: AuthUser, eventId: string) {
    await this.access.assertCanManage(user, eventId);
    const zones = await this.db.query(
      `SELECT id, name, capacity, sold, reserved, GREATEST(capacity - sold - reserved, 0) AS available,
              (SELECT count(*)::int FROM waitlist_entries w WHERE w.zone_id = zones.id AND w.status = 'waiting') AS waiting
         FROM zones WHERE event_id = $1 ORDER BY name`,
      [eventId],
    );
    const money = await this.db.one(
      `SELECT COALESCE(SUM(p.amount_cents), 0)::bigint AS gross, COALESCE(SUM(p.refunded_cents), 0)::bigint AS refunded, count(*)::int AS payments
         FROM payments p JOIN reservations r ON r.id = p.reservation_id
        WHERE r.event_id = $1 AND p.status <> 'failed'`,
      [eventId],
    );
    const byStatus = await this.db.query(`SELECT status, count(*)::int AS n FROM tickets WHERE event_id = $1 GROUP BY status`, [eventId]);
    const lastHour = await this.db.query(
      `SELECT date_trunc('minute', created_at) AS minute, sum(quantity)::int AS qty
         FROM reservations WHERE event_id = $1 AND created_at > now() - interval '60 minutes'
        GROUP BY 1 ORDER BY 1`,
      [eventId],
    );
    return {
      zones: zones.map((z) => ({ id: z.id, name: z.name, capacity: z.capacity, sold: z.sold, reserved: z.reserved, available: z.available, waiting: z.waiting })),
      totals: {
        capacity: zones.reduce((a, z) => a + z.capacity, 0),
        sold: zones.reduce((a, z) => a + z.sold, 0),
        reserved: zones.reduce((a, z) => a + z.reserved, 0),
        available: zones.reduce((a, z) => a + z.available, 0),
      },
      revenue: { grossCents: Number(money.gross), refundedCents: Number(money.refunded), netCents: Number(money.gross) - Number(money.refunded), payments: money.payments },
      ticketsByStatus: Object.fromEntries(byStatus.map((r) => [r.status, r.n])),
      reservationsPerMinute: lastHour.map((r) => ({ minute: r.minute, quantity: r.qty })),
      generatedAt: new Date().toISOString(),
    };
  }

  // ------------------------------------------------------------------ entradas
  /** Búsqueda por comprador/dueño (email o nombre) con paginación por cursor. */
  async searchTickets(user: AuthUser, eventId: string, params: { q?: string; status?: string; cursor?: string; limit?: number }) {
    await this.access.assertCanManage(user, eventId);
    const limit = clampLimit(params.limit, 50, 200);
    const cur = decodeCursor(params.cursor);
    const raw = params.q?.trim() ?? '';
    const byId = UUID_RE.test(raw) ? raw : null;
    // "#5" = id de la entrada en el dataset (tickets.external_ref).
    const byRef = /^#\d{1,9}$/.test(raw) ? raw.slice(1) : null;
    const q = raw && !byId && !byRef ? `%${raw.replace(/[\\%_]/g, '\\$&')}%` : null;
    // Con texto: primero las personas que coinciden (índices GIN de trigramas sobre users), luego sus
    // entradas por tickets_owner_idx y tickets_purchaser_idx (UNION). Sin texto: recorrido por
    // tickets_event_created_idx con cursor. Ver docs/EXPLAIN.md, consultas 1a/1b/2.
    const args: unknown[] = [eventId];
    const arg = (v: unknown) => `$${args.push(v)}`;
    const where = ['t.event_id = $1'];
    let hits = '';
    if (q) {
      const p = arg(q);
      hits = `JOIN (WITH m AS (SELECT id FROM users WHERE email::text ILIKE ${p} OR full_name ILIKE ${p})
                    SELECT x.id FROM m JOIN tickets x ON x.owner_id = m.id WHERE x.event_id = $1
                    UNION
                    SELECT x.id FROM m JOIN tickets x ON x.purchaser_id = m.id WHERE x.event_id = $1) h ON h.id = t.id`;
    }
    if (byId) where.push(`t.id = ${arg(byId)}::uuid`);
    if (byRef) where.push(`t.external_ref = ${arg(byRef)}`);
    if (params.status) where.push(`t.status = ${arg(params.status)}::ticket_status`);
    if (cur) where.push(`(t.created_at, t.id) < (${arg(cur.t)}::timestamptz, ${arg(cur.id)}::uuid)`);
    const rows = await this.db.query(
      `SELECT t.id, t.external_ref, t.status, t.version, t.price_cents, t.created_at, t.used_at,
              z.name AS zone_name, o.email AS owner_email, o.full_name AS owner_name, p.email AS purchaser_email, p.full_name AS purchaser_name
         FROM tickets t
         ${hits}
         JOIN zones z ON z.id = t.zone_id
         JOIN users o ON o.id = t.owner_id
         JOIN users p ON p.id = t.purchaser_id
        WHERE ${where.join(' AND ')}
        ORDER BY t.created_at DESC, t.id DESC
        LIMIT ${arg(limit + 1)}`,
      args,
    );
    return page(
      rows.map((t) => ({
        id: t.id, ref: t.external_ref, status: t.status, version: t.version, priceCents: t.price_cents, createdAt: t.created_at, usedAt: t.used_at, zone: t.zone_name,
        owner: { email: t.owner_email, name: t.owner_name }, purchaser: { email: t.purchaser_email, name: t.purchaser_name },
      })),
      limit,
      (t) => encodeCursor(t.createdAt, t.id),
    );
  }

  /** Reembolso administrativo: con motivo y autor en auditoría; nunca de una entrada usada. */
  async refundTicket(user: AuthUser, ticketId: string, reason: string, requestId?: string) {
    return this.db.tx(async (c) => {
      const t = await this.ops.lockTicket(c, ticketId);
      await this.access.assertCanManage(user, t.event_id, c);
      const r = await this.ops.refund(c, t, { actor: user, reason, enforceDeadline: false });
      await this.audit.record(c, user, { action: 'ticket.refund', entityType: 'ticket', entityId: ticketId, eventId: t.event_id, details: { reason, amountCents: t.price_cents } }, requestId);
      return r;
    });
  }

  async voidTicket(user: AuthUser, ticketId: string, reason: string, requestId?: string) {
    return this.db.tx(async (c) => {
      const t = await this.ops.lockTicket(c, ticketId);
      await this.access.assertCanManage(user, t.event_id, c);
      const r = await this.ops.void(c, t, { reason });
      await this.audit.record(c, user, { action: 'ticket.void', entityType: 'ticket', entityId: ticketId, eventId: t.event_id, details: { reason } }, requestId);
      return r;
    });
  }

  // ------------------------------------------------------------------ accesos
  async accessReport(user: AuthUser, eventId: string) {
    await this.access.assertCanManage(user, eventId);
    const byGate = await this.db.query(
      `SELECT g.id, g.name,
              count(s.id) FILTER (WHERE s.server_outcome IN ('entry', 'entry_after_revocation'))::int AS entries,
              count(s.id) FILTER (WHERE s.server_outcome = 'duplicate_entry')::int AS duplicates,
              count(s.id) FILTER (WHERE s.server_outcome = 'rejected')::int AS rejected
         FROM gates g LEFT JOIN scans s ON s.gate_id = g.id
        WHERE g.event_id = $1 GROUP BY g.id ORDER BY g.name`,
      [eventId],
    );
    const byHour = await this.db.query(
      `SELECT date_trunc('hour', s.scanned_at) AS hour, s.gate_id, count(*)::int AS entries
         FROM scans s WHERE s.event_id = $1 AND s.server_outcome IN ('entry', 'entry_after_revocation')
        GROUP BY 1, 2 ORDER BY 1`,
      [eventId],
    );
    const inside = await this.db.one(
      `SELECT count(*) FILTER (WHERE status = 'used')::int AS inside,
              count(*) FILTER (WHERE status IN ('valid', 'used'))::int AS issued
         FROM tickets WHERE event_id = $1`,
      [eventId],
    );
    const devices = await this.db.query(
      `SELECT DISTINCT ON (d.id) d.id, d.name, d.platform, d.last_sync_at, d.last_revocation_seq, d.pending_reported,
              sh.id AS shift_id, sh.started_at, sh.ended_at, g.name AS gate_name, u.full_name AS staff_name,
              (SELECT count(*)::int FROM scans x WHERE x.device_id = d.id AND x.event_id = $1) AS scans
         FROM shifts sh
         JOIN devices d ON d.id = sh.device_id
         JOIN gates g ON g.id = sh.gate_id
         JOIN users u ON u.id = sh.staff_id
        WHERE sh.event_id = $1
        ORDER BY d.id, sh.started_at DESC`,
      [eventId],
    );
    const maxSeq = await this.db.one(`SELECT COALESCE(max(seq), 0)::bigint AS s FROM revocations WHERE event_id = $1`, [eventId]);
    return {
      inside: inside.inside,
      issued: inside.issued,
      byGate: byGate.map((g) => ({ gateId: g.id, gate: g.name, entries: g.entries, duplicates: g.duplicates, rejected: g.rejected })),
      byHour: byHour.map((h) => ({ hour: h.hour, gateId: h.gate_id, entries: h.entries })),
      devices: devices.map((d) => ({
        id: d.id, name: d.name, platform: d.platform, lastSyncAt: d.last_sync_at, revocationLag: Number(maxSeq.s) - Number(d.last_revocation_seq),
        pendingReported: d.pending_reported, gate: d.gate_name, staff: d.staff_name, shiftActive: !d.ended_at, scans: d.scans,
      })),
      generatedAt: new Date().toISOString(),
    };
  }

  // ------------------------------------------------------------------ incidentes
  async incidents(user: AuthUser, params: { eventId?: string; kind?: string; open?: string; cursor?: string; limit?: number }) {
    if (params.eventId) await this.access.assertCanManage(user, params.eventId);
    const limit = clampLimit(params.limit, 50, 200);
    const cur = decodeCursor(params.cursor);
    const rows = await this.db.query(
      `SELECT i.*, e.name AS event_name, d.name AS device_name
         FROM incidents i
         LEFT JOIN events e ON e.id = i.event_id
         LEFT JOIN devices d ON d.id = i.device_id
        WHERE ($1::uuid IS NULL OR i.event_id = $1)
          AND ($2 = 'admin' OR e.organizer_id = $3)
          AND ($4::incident_kind IS NULL OR i.kind = $4)
          AND ($5::boolean IS NULL OR (i.resolved_at IS NULL) = $5)
          AND ($6::timestamptz IS NULL OR (i.created_at, i.id) < ($6::timestamptz, $7::uuid))
        ORDER BY i.created_at DESC, i.id DESC
        LIMIT $8`,
      [params.eventId ?? null, user.role, user.id, params.kind || null, params.open === undefined ? null : params.open === 'true', cur?.t ?? null, cur?.id ?? null, limit + 1],
    );
    return page(
      rows.map((i) => ({
        id: i.id, kind: i.kind, severity: i.severity, eventId: i.event_id, eventName: i.event_name, ticketId: i.ticket_id,
        deviceId: i.device_id, deviceName: i.device_name, details: i.details, createdAt: i.created_at, resolvedAt: i.resolved_at,
      })),
      limit,
      (i) => encodeCursor(i.createdAt, i.id),
    );
  }

  async resolveIncident(user: AuthUser, id: string, note: string | undefined, requestId?: string) {
    return this.db.tx(async (c) => {
      const i = (await c.query(`SELECT * FROM incidents WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!i) throw Errors.notFound('El incidente');
      if (i.event_id) await this.access.assertCanManage(user, i.event_id, c);
      else if (user.role !== 'admin') throw Errors.notFound('El incidente');
      if (i.resolved_at) return { id, resolvedAt: i.resolved_at };
      const r = await c.query(
        `UPDATE incidents SET resolved_at = now(), resolved_by = $2, details = details || jsonb_build_object('resolutionNote', $3::text) WHERE id = $1 RETURNING resolved_at`,
        [id, user.id, note ?? ''],
      );
      await this.audit.record(c, user, { action: 'incident.resolve', entityType: 'incident', entityId: id, eventId: i.event_id, details: { kind: i.kind, note } }, requestId);
      return { id, resolvedAt: r.rows[0].resolved_at };
    });
  }

  // ------------------------------------------------------------------ auditoría
  async auditLog(user: AuthUser, params: { eventId?: string; cursor?: string; limit?: number }) {
    if (params.eventId) await this.access.assertCanManage(user, params.eventId);
    const limit = clampLimit(params.limit, 50, 200);
    const cur = decodeCursor(params.cursor);
    const rows = await this.db.query(
      `SELECT a.*, u.email AS actor_email
         FROM audit_log a
         LEFT JOIN users u ON u.id = a.actor_id
         LEFT JOIN events e ON e.id = a.event_id
        WHERE ($1::uuid IS NULL OR a.event_id = $1)
          AND ($2 = 'admin' OR e.organizer_id = $3 OR a.actor_id = $3)
          AND ($4::bigint IS NULL OR a.id < $4::bigint)
        ORDER BY a.id DESC
        LIMIT $5`,
      [params.eventId ?? null, user.role, user.id, cur ? cur.id : null, limit + 1],
    );
    return page(
      rows.map((a) => ({
        id: String(a.id), action: a.action, entityType: a.entity_type, entityId: a.entity_id, eventId: a.event_id,
        actor: { id: a.actor_id, email: a.actor_email, role: a.actor_role }, details: a.details, requestId: a.request_id, createdAt: a.created_at,
      })),
      limit,
      (a) => encodeCursor(a.createdAt, a.id),
    );
  }

  // ------------------------------------------------------------------ usuarios
  /** admin crea cualquier rol; organizer solo staff. Queda en auditoría. */
  async createUser(user: AuthUser, dto: { email: string; password: string; fullName: string; role: Role; organizerId?: string }, requestId?: string) {
    if (user.role !== 'admin' && dto.role !== 'staff') throw Errors.forbidden('Un organizador solo puede crear cuentas de staff');
    return this.db.tx(async (c) => {
      // Staff creado por un organizador queda ligado a él; un admin puede indicar el organizador.
      const organizerId = dto.role !== 'staff' ? null : user.role === 'admin' ? (dto.organizerId ?? null) : user.id;
      const u = await this.auth.register(dto.email, dto.password, dto.fullName, dto.role, c, organizerId);
      await this.audit.record(c, user, { action: 'user.create', entityType: 'user', entityId: u.id, details: { email: u.email, role: u.role } }, requestId);
      return { user: u };
    });
  }
}
