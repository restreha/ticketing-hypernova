import { Inject, Injectable } from '@nestjs/common';
import { PoolClient } from 'pg';
import { APP_CONFIG, AppConfig } from '../config/config';
import { AuthUser } from '../common/auth.decorators';
import { Errors } from '../common/errors';
import { IssuerService } from '../crypto/issuer.service';
import { DbService } from '../db/db.service';
import { ACCESS_CHANNEL, AccessNotice } from './access-notice';
import { EventAccessService } from './event-access.service';
import { ScanBatchDto, ScanDto } from './scanner.dto';

type ServerOutcome = 'entry' | 'duplicate_entry' | 'rejected' | 'entry_after_revocation';

@Injectable()
export class ScannerService {
  constructor(
    private readonly db: DbService,
    private readonly access: EventAccessService,
    private readonly issuer: IssuerService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async registerDevice(user: AuthUser, name: string, platform?: string) {
    const d = await this.db.one(
      `INSERT INTO devices (name, platform, registered_by) VALUES ($1, $2, $3) RETURNING id, name, platform, created_at`,
      [name, platform ?? 'unknown', user.id],
    );
    return { device: { id: d.id, name: d.name, platform: d.platform, createdAt: d.created_at } };
  }

  /** Eventos que este usuario puede escanear (para elegir turno en la app). */
  async myEvents(user: AuthUser) {
    const rows = await this.db.query(
      `SELECT e.id, e.name, e.venue, e.starts_at, e.ends_at
         FROM events e
        WHERE e.status = 'published' AND e.ends_at > now() - interval '1 day'
          AND ($2 = 'admin'
               OR ($2 = 'organizer' AND e.organizer_id = $1)
               OR EXISTS (SELECT 1 FROM event_staff s WHERE s.event_id = e.id AND s.user_id = $1))
        ORDER BY e.starts_at`,
      [user.id, user.role],
    );
    return { items: rows.map((e) => ({ id: e.id, name: e.name, venue: e.venue, startsAt: e.starts_at, endsAt: e.ends_at })) };
  }

  /** Todo lo que el escáner necesita para verificar sin red. */
  async manifest(user: AuthUser, eventId: string) {
    await this.access.assertCanScan(user, eventId);
    const e = await this.db.one(`SELECT id, name, venue, starts_at, ends_at FROM events WHERE id = $1`, [eventId]);
    const zones = await this.db.query(`SELECT id, name FROM zones WHERE event_id = $1 ORDER BY name`, [eventId]);
    const gates = await this.db.query(
      `SELECT g.id, g.name, COALESCE(array_agg(gz.zone_id) FILTER (WHERE gz.zone_id IS NOT NULL), '{}') AS zone_ids
         FROM gates g LEFT JOIN gate_zones gz ON gz.gate_id = g.id
        WHERE g.event_id = $1 GROUP BY g.id ORDER BY g.name`,
      [eventId],
    );
    return {
      event: { id: e.id, name: e.name, venue: e.venue, startsAt: e.starts_at, endsAt: e.ends_at },
      zones: zones.map((z) => ({ id: z.id, name: z.name })),
      gates: gates.map((g) => ({ id: g.id, name: g.name, zoneIds: g.zone_ids })),
      issuerKeys: this.issuer.publicKeys(),
      codeMaxAgeSec: this.config.codeMaxAgeSec,
      serverTime: new Date().toISOString(),
    };
  }

  async startShift(user: AuthUser, deviceId: string, eventId: string, gateId: string) {
    await this.access.assertCanScan(user, eventId);
    return this.db.tx(async (c) => {
      const dev = (await c.query(`SELECT id FROM devices WHERE id = $1`, [deviceId])).rows[0];
      if (!dev) throw Errors.notFound('El dispositivo');
      const gate = (await c.query(`SELECT id FROM gates WHERE id = $1 AND event_id = $2`, [gateId, eventId])).rows[0];
      if (!gate) throw Errors.notFound('La puerta');
      await c.query(`UPDATE shifts SET ended_at = now() WHERE device_id = $1 AND ended_at IS NULL`, [deviceId]);
      const s = (
        await c.query(
          `INSERT INTO shifts (device_id, staff_id, event_id, gate_id) VALUES ($1, $2, $3, $4) RETURNING id, started_at`,
          [deviceId, user.id, eventId, gateId],
        )
      ).rows[0];
      return { shift: { id: s.id, deviceId, eventId, gateId, staffId: user.id, startedAt: s.started_at } };
    });
  }

  async endShift(user: AuthUser, shiftId: string) {
    const s = await this.db.one(
      `UPDATE shifts SET ended_at = COALESCE(ended_at, now()) WHERE id = $1 AND (staff_id = $2 OR $3 = 'admin') RETURNING id, ended_at`,
      [shiftId, user.id, user.role],
    );
    if (!s) throw Errors.notFound('El turno');
    return { shift: { id: s.id, endedAt: s.ended_at } };
  }

  /**
   * Revocaciones incrementales: el escáner guarda el último seq recibido y pide solo
   * lo nuevo (índice revocations(event_id, seq)). Incluye transferencias/cambios de
   * dispositivo (superseded), reembolsos/anulaciones (revoked) e ingresos ya
   * sincronizados por otras puertas (used).
   */
  async revocations(user: AuthUser, eventId: string, since: number, limit: number, deviceId?: string) {
    await this.access.assertCanScan(user, eventId);
    const rows = await this.db.query(
      `SELECT seq, ticket_id, kind, min_version FROM revocations WHERE event_id = $1 AND seq > $2 ORDER BY seq LIMIT $3`,
      [eventId, since, limit + 1],
    );
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map((r) => ({ seq: Number(r.seq), ticketId: r.ticket_id, kind: r.kind, minVersion: r.min_version }));
    const nextSince = items.length ? items[items.length - 1].seq : since;
    if (deviceId) {
      await this.db.query(
        `UPDATE devices SET last_sync_at = now(), last_revocation_seq = GREATEST(last_revocation_seq, $2) WHERE id = $1`,
        [deviceId, nextSince],
      );
      await this.resolveDesync(deviceId);
    }
    return { items, nextSince, hasMore, serverTime: new Date().toISOString() };
  }

  /**
   * INVARIANTE 4 (lado servidor). Por cada escaneo:
   *  1. INSERT ... ON CONFLICT (id) DO NOTHING: el id lo generó el dispositivo, así que
   *     reenviar el mismo lote (respuesta perdida, reintento) no crea ingresos nuevos.
   *  2. Si el escáner lo aceptó localmente, se bloquea la entrada (FOR UPDATE) y:
   *       - status valid  -> pasa a used: es EL ingreso.
   *       - status used   -> otro escáner ya registró el ingreso: el escaneo queda como
   *                          duplicate_entry (no se borra) y se abre un incidente double_entry.
   *       - refunded/voided o versión vieja -> entry_after_revocation + incidente.
   *  3. Se publica una revocación "used" para que las demás puertas lo rechacen localmente.
   * Los escaneos se procesan ordenados por (ticket, hora): los bloqueos se toman siempre en
   * el mismo orden y dos lotes concurrentes no pueden entrar en deadlock.
   */
  async uploadBatch(user: AuthUser, dto: ScanBatchDto) {
    const device = await this.db.one(`SELECT id FROM devices WHERE id = $1`, [dto.deviceId]);
    if (!device) throw Errors.notFound('El dispositivo');

    const shiftIds = [...new Set(dto.scans.map((s) => s.shiftId))];
    const shifts = new Map<string, any>();
    if (shiftIds.length) {
      const rows = await this.db.query(`SELECT * FROM shifts WHERE id = ANY($1::uuid[]) AND device_id = $2`, [shiftIds, dto.deviceId]);
      for (const s of rows) shifts.set(s.id, s);
    }
    for (const id of shiftIds) {
      const s = shifts.get(id);
      if (!s) throw Errors.unprocessable('UNKNOWN_SHIFT', 'Turno inexistente para este dispositivo', { shiftId: id });
      if (s.staff_id !== user.id && user.role !== 'admin') throw Errors.forbidden('El turno pertenece a otro usuario');
    }

    const ordered = [...dto.scans].sort((a, b) =>
      (a.ticketId ?? '').localeCompare(b.ticketId ?? '') || a.scannedAt.localeCompare(b.scannedAt) || a.id.localeCompare(b.id),
    );

    const acks: { id: string; outcome: ServerOutcome; duplicateUpload: boolean }[] = [];
    let incidents = 0;
    const CHUNK = 500;
    for (let i = 0; i < ordered.length; i += CHUNK) {
      const chunk = ordered.slice(i, i + CHUNK);
      await this.db.tx(async (c) => {
        for (const scan of chunk) {
          const r = await this.processScan(c, scan, shifts.get(scan.shiftId), dto.deviceId);
          acks.push(r.ack);
          incidents += r.incidents;
        }
      });
    }

    await this.db.query(`UPDATE devices SET last_sync_at = now(), pending_reported = $2 WHERE id = $1`, [dto.deviceId, dto.pendingCount ?? 0]);
    await this.resolveDesync(dto.deviceId);
    return {
      accepted: acks.filter((a) => !a.duplicateUpload).length,
      duplicatesIgnored: acks.filter((a) => a.duplicateUpload).length,
      incidentsCreated: incidents,
      acks,
      serverTime: new Date().toISOString(),
    };
  }

  private async processScan(c: PoolClient, scan: ScanDto, shift: any, deviceId: string) {
    const ins = await c.query(
      `INSERT INTO scans (id, device_id, shift_id, staff_id, event_id, gate_id, ticket_id, ticket_version, local_result, server_outcome, scanned_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'rejected', $10)
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      [scan.id, deviceId, shift.id, shift.staff_id, shift.event_id, shift.gate_id, scan.ticketId ?? null, scan.ticketVersion ?? null, scan.result, scan.scannedAt],
    );
    if (ins.rowCount === 0) {
      const prev = (await c.query(`SELECT server_outcome FROM scans WHERE id = $1`, [scan.id])).rows[0];
      return { ack: { id: scan.id, outcome: prev.server_outcome as ServerOutcome, duplicateUpload: true }, incidents: 0 };
    }

    let outcome: ServerOutcome = 'rejected';
    let incidents = 0;
    const ticket = scan.ticketId
      ? (await c.query(`SELECT * FROM tickets WHERE id = $1 AND event_id = $2 FOR UPDATE`, [scan.ticketId, shift.event_id])).rows[0]
      : undefined;

    if (scan.result === 'valid' && ticket) {
      if (ticket.status === 'valid') {
        const stale = scan.ticketVersion !== undefined && scan.ticketVersion < ticket.version;
        outcome = stale ? 'entry_after_revocation' : 'entry';
        await c.query(`UPDATE tickets SET status = 'used', used_at = $2, used_scan_id = $3, updated_at = now() WHERE id = $1`, [ticket.id, scan.scannedAt, scan.id]);
        await c.query(
          `INSERT INTO revocations (event_id, ticket_id, kind, min_version, reason) VALUES ($1, $2, 'used', $3, 'ingreso registrado')`,
          [ticket.event_id, ticket.id, ticket.version],
        );
        if (stale) {
          incidents += await this.incident(c, shift.event_id, 'entry_after_revocation', 'medium', ticket.id, deviceId, {
            scanId: scan.id, gateId: shift.gate_id, scannedVersion: scan.ticketVersion, currentVersion: ticket.version,
            note: 'Ingresó con un código de una versión anterior (transferida o re-ligada) en un escáner sin la revocación',
          });
        }
      } else if (ticket.status === 'used') {
        outcome = 'duplicate_entry';
        const first = (
          await c.query(
            `SELECT s.id, s.gate_id, s.device_id, s.scanned_at, g.name AS gate_name, d.name AS device_name
               FROM scans s JOIN gates g ON g.id = s.gate_id JOIN devices d ON d.id = s.device_id WHERE s.id = $1`,
            [ticket.used_scan_id],
          )
        ).rows[0];
        const second = (await c.query(`SELECT g.name AS gate_name, d.name AS device_name FROM gates g, devices d WHERE g.id = $1 AND d.id = $2`, [shift.gate_id, deviceId])).rows[0];
        incidents += await this.incident(c, shift.event_id, 'double_entry', 'high', ticket.id, deviceId, {
          first: first ? { scanId: first.id, gateId: first.gate_id, gateName: first.gate_name, deviceId: first.device_id, deviceName: first.device_name, scannedAt: first.scanned_at } : null,
          second: { scanId: scan.id, gateId: shift.gate_id, gateName: second?.gate_name, deviceId, deviceName: second?.device_name, scannedAt: scan.scannedAt },
          sameDevice: first?.device_id === deviceId,
        });
      } else {
        outcome = 'entry_after_revocation';
        incidents += await this.incident(c, shift.event_id, 'entry_after_revocation', 'high', ticket.id, deviceId, {
          scanId: scan.id, gateId: shift.gate_id, ticketStatus: ticket.status,
          note: 'El escáner aceptó una entrada reembolsada/anulada: no había sincronizado la revocación',
        });
      }
    } else if (scan.result === 'valid' && !ticket) {
      // Firma válida para una entrada que no existe en este evento: clave comprometida o bug.
      incidents += await this.incident(c, shift.event_id, 'invalid_signature', 'high', null, deviceId, { scanId: scan.id, ticketId: scan.ticketId, note: 'código válido para una entrada desconocida' });
    } else if (scan.result === 'invalid_signature') {
      incidents += await this.incident(c, shift.event_id, 'invalid_signature', 'medium', ticket?.id ?? null, deviceId, { scanId: scan.id, gateId: shift.gate_id, claimedTicketId: scan.ticketId ?? null });
    }

    if (outcome !== 'rejected') await c.query(`UPDATE scans SET server_outcome = $2 WHERE id = $1`, [scan.id, outcome]);
    // Panel en vivo: el aviso se entrega solo si esta transacción confirma (ver LiveAccessService).
    const notice: AccessNotice = {
      eventId: shift.event_id, scanId: scan.id, gateId: shift.gate_id, deviceId, ticketId: ticket?.id ?? null,
      localResult: scan.result, outcome, scannedAt: scan.scannedAt,
    };
    await c.query(`SELECT pg_notify($1, $2)`, [ACCESS_CHANNEL, JSON.stringify(notice)]);
    return { ack: { id: scan.id, outcome, duplicateUpload: false }, incidents };
  }

  private async incident(c: PoolClient, eventId: string, kind: string, severity: string, ticketId: string | null, deviceId: string, details: object) {
    await c.query(
      `INSERT INTO incidents (event_id, kind, severity, ticket_id, device_id, details) VALUES ($1, $2, $3, $4, $5, $6)`,
      [eventId, kind, severity, ticketId, deviceId, JSON.stringify(details)],
    );
    return 1;
  }

  private async resolveDesync(deviceId: string) {
    await this.db.query(
      `UPDATE incidents SET resolved_at = now(), details = details || '{"autoResolved": "el dispositivo volvió a sincronizar"}'::jsonb
        WHERE device_id = $1 AND kind = 'scanner_desync' AND resolved_at IS NULL`,
      [deviceId],
    );
  }
}
