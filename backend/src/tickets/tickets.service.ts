import { HttpStatus, Injectable } from '@nestjs/common';
import { AuthUser } from '../common/auth.decorators';
import { Errors } from '../common/errors';
import { IdempotencyService } from '../common/idempotency.service';
import { IssuerService } from '../crypto/issuer.service';
import { fromBase64Url, toBase64Url } from '../crypto/ticket-token';
import { DbService } from '../db/db.service';
import { TicketOpsService } from './ticket-ops.service';

@Injectable()
export class TicketsService {
  constructor(
    private readonly db: DbService,
    private readonly issuer: IssuerService,
    private readonly ops: TicketOpsService,
    private readonly idem: IdempotencyService,
  ) {}

  /**
   * Billetera + historial. Incluye las entradas que poseo (válida, usada, reembolsada,
   * anulada) y las que transferí a otra persona (estado "transferred" desde mi punto de vista).
   */
  async mine(user: AuthUser) {
    const owned = await this.db.query(
      `SELECT t.id, t.status, t.version, t.price_cents, t.used_at, t.created_at, t.purchaser_id,
              t.event_id, e.name AS event_name, e.venue, e.starts_at, e.ends_at, e.refund_deadline,
              t.zone_id, z.name AS zone_name,
              tr.id AS transfer_id, tr.to_email, tr.status AS transfer_status, tr.created_at AS transfer_created_at
         FROM tickets t
         JOIN events e ON e.id = t.event_id
         JOIN zones z ON z.id = t.zone_id
         LEFT JOIN ticket_transfers tr ON tr.ticket_id = t.id AND tr.status = 'pending'
        WHERE t.owner_id = $1
        ORDER BY e.starts_at, t.created_at`,
      [user.id],
    );
    const transferredOut = await this.db.query(
      `SELECT tr.id AS transfer_id, tr.ticket_id, tr.to_email, tr.status, tr.created_at, tr.resolved_at,
              e.name AS event_name, e.starts_at, z.name AS zone_name
         FROM ticket_transfers tr
         JOIN tickets t ON t.id = tr.ticket_id
         JOIN events e ON e.id = t.event_id
         JOIN zones z ON z.id = t.zone_id
        WHERE tr.from_user_id = $1 AND tr.status = 'accepted'
        ORDER BY tr.resolved_at DESC`,
      [user.id],
    );
    return {
      tickets: owned.map((t) => ({
        id: t.id,
        status: t.status,
        version: t.version,
        priceCents: t.price_cents,
        usedAt: t.used_at,
        purchasedByMe: t.purchaser_id === user.id,
        event: { id: t.event_id, name: t.event_name, venue: t.venue, startsAt: t.starts_at, endsAt: t.ends_at, refundDeadline: t.refund_deadline },
        zone: { id: t.zone_id, name: t.zone_name },
        pendingTransfer: t.transfer_id ? { id: t.transfer_id, toEmail: t.to_email, status: t.transfer_status, createdAt: t.transfer_created_at } : null,
      })),
      transferred: transferredOut.map((t) => ({
        transferId: t.transfer_id,
        ticketId: t.ticket_id,
        status: 'transferred',
        toEmail: t.to_email,
        transferredAt: t.resolved_at,
        event: { name: t.event_name, startsAt: t.starts_at },
        zone: { name: t.zone_name },
      })),
      serverTime: new Date().toISOString(),
    };
  }

  /**
   * Material para el código rotativo. El teléfono genera su par Ed25519 y envía SOLO la
   * clave pública. El servidor la liga a la entrada y devuelve el certificado firmado.
   * Si la entrada ya estaba ligada a OTRA clave (otro teléfono), sube la versión y
   * publica una revocación: el teléfono anterior deja de servir en los escáneres.
   */
  async credential(user: AuthUser, ticketId: string, publicKeyB64: string) {
    let pk: Uint8Array;
    try {
      pk = fromBase64Url(publicKeyB64);
    } catch {
      throw Errors.badRequest('INVALID_PUBLIC_KEY', 'Clave pública inválida');
    }
    if (pk.length !== 32) throw Errors.badRequest('INVALID_PUBLIC_KEY', 'La clave pública Ed25519 debe tener 32 bytes');

    return this.db.tx(async (c) => {
      const t = await this.ops.lockTicket(c, ticketId);
      if (t.owner_id !== user.id) throw Errors.notFound('La entrada');
      this.ops.assertActive(t);
      let version = t.version;
      const current: Buffer | null = t.holder_public_key;
      if (!current || !Buffer.from(pk).equals(current)) {
        if (current) {
          version += 1;
          await c.query(
            `INSERT INTO revocations (event_id, ticket_id, kind, min_version, reason) VALUES ($1, $2, 'superseded', $3, 'cambio de dispositivo')`,
            [t.event_id, t.id, version],
          );
        }
        await c.query(`UPDATE tickets SET holder_public_key = $2, version = $3, updated_at = now() WHERE id = $1`, [t.id, Buffer.from(pk), version]);
      }
      const signed = this.issuer.sign({ tid: t.id, ver: version, eid: t.event_id, zid: t.zone_id, hpk: toBase64Url(pk) });
      return { ticketId: t.id, version, cert: signed.cert, sig: signed.sig, certificate: signed.certificate };
    });
  }

  // ----------------------------------------------------------------- transferencias
  /**
   * Las transferencias (crear y aceptar) cierran cuando empieza el evento. Con las puertas
   * abiertas, un escáner sin red puede no tener todavía la revocación del código anterior:
   * cerrar la ventana evita que una transferencia de último minuto deje dos códigos útiles.
   */
  private assertTransfersOpen(t: { event_starts_at: Date }) {
    if (new Date(t.event_starts_at) <= new Date()) {
      throw Errors.conflict('TRANSFERS_CLOSED', 'Las transferencias cierran al iniciar el evento', { startsAt: t.event_starts_at });
    }
  }

  async transfer(user: AuthUser, ticketId: string, toEmail: string) {
    if (toEmail.trim().toLowerCase() === user.email.toLowerCase()) throw Errors.badRequest('SELF_TRANSFER', 'No puedes transferirte una entrada a ti mismo');
    return this.db.tx(async (c) => {
      const t = await this.ops.lockTicket(c, ticketId);
      if (t.owner_id !== user.id) throw Errors.notFound('La entrada');
      if (t.status === 'used') throw Errors.conflict('TICKET_ALREADY_USED', 'No se puede transferir una entrada usada');
      if (t.status === 'refunded') throw Errors.conflict('TICKET_REFUNDED', 'No se puede transferir una entrada reembolsada');
      this.ops.assertActive(t);
      this.assertTransfersOpen(t);
      const pending = await c.query(`SELECT 1 FROM ticket_transfers WHERE ticket_id = $1 AND status = 'pending'`, [t.id]);
      if (pending.rowCount) throw Errors.conflict('TRANSFER_PENDING', 'La entrada ya tiene una transferencia pendiente');
      const to = (await c.query(`SELECT id FROM users WHERE email = $1`, [toEmail.trim()])).rows[0];
      const tr = await c.query(
        `INSERT INTO ticket_transfers (ticket_id, from_user_id, to_email, to_user_id) VALUES ($1, $2, $3, $4)
         RETURNING id, ticket_id, to_email, status, created_at`,
        [t.id, user.id, toEmail.trim(), to?.id ?? null],
      );
      const r = tr.rows[0];
      return { transfer: { id: r.id, ticketId: r.ticket_id, toEmail: r.to_email, status: r.status, createdAt: r.created_at } };
    });
  }

  async incoming(user: AuthUser) {
    const rows = await this.db.query(
      `SELECT tr.id, tr.ticket_id, tr.status, tr.created_at, u.full_name AS from_name, u.email AS from_email,
              e.name AS event_name, e.starts_at, z.name AS zone_name
         FROM ticket_transfers tr
         JOIN users u ON u.id = tr.from_user_id
         JOIN tickets t ON t.id = tr.ticket_id
         JOIN events e ON e.id = t.event_id
         JOIN zones z ON z.id = t.zone_id
        WHERE tr.to_email = $1 AND tr.status = 'pending'
        ORDER BY tr.created_at DESC`,
      [user.email],
    );
    return {
      items: rows.map((r) => ({
        id: r.id,
        ticketId: r.ticket_id,
        status: r.status,
        createdAt: r.created_at,
        from: { name: r.from_name, email: r.from_email },
        event: { name: r.event_name, startsAt: r.starts_at },
        zone: { name: r.zone_name },
      })),
    };
  }

  async outgoing(user: AuthUser) {
    const rows = await this.db.query(
      `SELECT tr.id, tr.ticket_id, tr.to_email, tr.status, tr.created_at, tr.resolved_at, e.name AS event_name
         FROM ticket_transfers tr JOIN tickets t ON t.id = tr.ticket_id JOIN events e ON e.id = t.event_id
        WHERE tr.from_user_id = $1 ORDER BY tr.created_at DESC LIMIT 200`,
      [user.id],
    );
    return { items: rows.map((r) => ({ id: r.id, ticketId: r.ticket_id, toEmail: r.to_email, status: r.status, createdAt: r.created_at, resolvedAt: r.resolved_at, eventName: r.event_name })) };
  }

  /**
   * Aceptar: cambia el dueño, SUBE la versión y borra la clave del titular. Se publica
   * una revocación "superseded" con min_version = nueva versión: el certificado del dueño
   * anterior (versión vieja) deja de servir en todo escáner que sincronice.
   */
  async accept(user: AuthUser, transferId: string) {
    return this.db.tx(async (c) => {
      const tr = (await c.query(`SELECT * FROM ticket_transfers WHERE id = $1 FOR UPDATE`, [transferId])).rows[0];
      if (!tr || tr.to_email.toLowerCase() !== user.email.toLowerCase()) throw Errors.notFound('La transferencia');
      if (tr.status !== 'pending') throw Errors.conflict('TRANSFER_NOT_PENDING', `La transferencia está ${tr.status}`);
      const t = await this.ops.lockTicket(c, tr.ticket_id);
      if (t.owner_id !== tr.from_user_id) throw Errors.conflict('TRANSFER_STALE', 'La entrada cambió de dueño');
      this.ops.assertActive(t);
      this.assertTransfersOpen(t);
      const version = t.version + 1;
      await c.query(
        `UPDATE tickets SET owner_id = $2, version = $3, holder_public_key = NULL, updated_at = now() WHERE id = $1`,
        [t.id, user.id, version],
      );
      await c.query(
        `INSERT INTO revocations (event_id, ticket_id, kind, min_version, reason) VALUES ($1, $2, 'superseded', $3, 'transferencia')`,
        [t.event_id, t.id, version],
      );
      await c.query(`UPDATE ticket_transfers SET status = 'accepted', to_user_id = $2, resolved_at = now() WHERE id = $1`, [tr.id, user.id]);
      return { transfer: { id: tr.id, status: 'accepted' }, ticket: { id: t.id, version } };
    });
  }

  async cancelTransfer(user: AuthUser, transferId: string) {
    const r = await this.db.one(
      `UPDATE ticket_transfers SET status = 'cancelled', resolved_at = now()
        WHERE id = $1 AND from_user_id = $2 AND status = 'pending' RETURNING id, status`,
      [transferId, user.id],
    );
    if (!r) {
      const exists = await this.db.one(`SELECT status FROM ticket_transfers WHERE id = $1 AND from_user_id = $2`, [transferId, user.id]);
      if (!exists) throw Errors.notFound('La transferencia');
      throw Errors.conflict('TRANSFER_NOT_PENDING', `La transferencia está ${exists.status}`);
    }
    return { transfer: r };
  }

  // ----------------------------------------------------------------- reembolso
  /** Reembolso pedido por el asistente: idempotente; solo el comprador que aún la posee. */
  async refund(user: AuthUser, ticketId: string, key: string) {
    const result = await this.idem.run({ userId: user.id, scope: `refund:${ticketId}`, key, requestBody: { ticketId } }, async (c) => {
      const t = await this.ops.lockTicket(c, ticketId);
      if (t.owner_id !== user.id) throw Errors.notFound('La entrada');
      if (t.purchaser_id !== user.id) throw Errors.conflict('NOT_PURCHASER', 'Solo quien compró la entrada puede pedir su reembolso');
      const body = await this.ops.refund(c, t, { actor: user, reason: 'solicitado por el asistente', enforceDeadline: true });
      return { statusCode: HttpStatus.OK, body };
    });
    return result;
  }
}
