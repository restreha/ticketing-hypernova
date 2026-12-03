import { Injectable } from '@nestjs/common';
import { PoolClient } from 'pg';
import { AuthUser } from '../common/auth.decorators';
import { Errors } from '../common/errors';
import { PaymentGateway } from '../purchases/payment-gateway';

/**
 * Operaciones que cambian el estado de una entrada y que comparten la app del
 * asistente y el portal (reembolso, anulación). Siempre dentro de la transacción del
 * llamador. Orden de bloqueos: entrada -> zona -> contador -> pago.
 */
@Injectable()
export class TicketOpsService {
  constructor(private readonly gateway: PaymentGateway) {}

  async lockTicket(c: PoolClient, ticketId: string) {
    const t = (
      await c.query(
        `SELECT t.*, e.refund_deadline, e.organizer_id, e.starts_at AS event_starts_at
           FROM tickets t JOIN events e ON e.id = t.event_id
          WHERE t.id = $1
          FOR UPDATE OF t`,
        [ticketId],
      )
    ).rows[0];
    if (!t) throw Errors.notFound('La entrada');
    return t;
  }

  assertActive(t: any) {
    if (t.status === 'used') throw Errors.conflict('TICKET_ALREADY_USED', 'La entrada ya fue usada');
    if (t.status === 'refunded') throw Errors.conflict('TICKET_REFUNDED', 'La entrada ya fue reembolsada');
    if (t.status === 'voided') throw Errors.conflict('TICKET_VOIDED', 'La entrada fue anulada');
  }

  /**
   * Reembolsa una entrada: nunca si fue usada; para el asistente solo hasta
   * events.refund_deadline. Devuelve el cupo a la venta y revoca el código en escáneres.
   */
  async refund(c: PoolClient, t: any, opts: { actor: AuthUser; reason: string; enforceDeadline: boolean }) {
    this.assertActive(t);
    if (opts.enforceDeadline && new Date(t.refund_deadline) <= new Date()) {
      throw Errors.conflict('REFUND_WINDOW_CLOSED', 'El plazo de reembolso terminó', { refundDeadline: t.refund_deadline });
    }
    if (!t.payment_id) throw Errors.conflict('NOT_REFUNDABLE', 'La entrada no tiene un pago asociado');
    await this.closeTicket(c, t, 'refunded', opts.reason);

    const pay = (
      await c.query(
        `UPDATE payments SET refunded_cents = refunded_cents + $2,
                status = CASE WHEN refunded_cents + $2 >= amount_cents THEN 'refunded'::payment_status ELSE 'partially_refunded'::payment_status END
          WHERE id = $1 RETURNING provider_ref`,
        [t.payment_id, t.price_cents],
      )
    ).rows[0];
    await this.gateway.refund({ providerRef: pay.provider_ref, amountCents: t.price_cents, idempotencyKey: `ticket:${t.id}` });
    const refund = await c.query(
      `INSERT INTO refunds (payment_id, ticket_id, amount_cents, reason, actor_id) VALUES ($1, $2, $3, $4, $5) RETURNING id, amount_cents, created_at`,
      [t.payment_id, t.id, t.price_cents, opts.reason, opts.actor.id],
    );
    return { ticketId: t.id, status: 'refunded', refund: { id: refund.rows[0].id, amountCents: refund.rows[0].amount_cents, createdAt: refund.rows[0].created_at } };
  }

  /** Anulación administrativa (fraude, error): sin dinero, pero libera el cupo y revoca. */
  async void(c: PoolClient, t: any, opts: { reason: string }) {
    this.assertActive(t);
    await this.closeTicket(c, t, 'voided', opts.reason);
    return { ticketId: t.id, status: 'voided' };
  }

  private async closeTicket(c: PoolClient, t: any, status: 'refunded' | 'voided', reason: string) {
    await c.query(`UPDATE tickets SET status = $2, updated_at = now() WHERE id = $1`, [t.id, status]);
    await c.query(`UPDATE ticket_transfers SET status = 'cancelled', resolved_at = now() WHERE ticket_id = $1 AND status = 'pending'`, [t.id]);
    await c.query(`UPDATE zones SET sold = sold - 1 WHERE id = $1`, [t.zone_id]);
    await c.query(`UPDATE user_event_counters SET held = held - 1 WHERE user_id = $1 AND event_id = $2 AND held > 0`, [t.purchaser_id, t.event_id]);
    await c.query(
      `INSERT INTO revocations (event_id, ticket_id, kind, min_version, reason) VALUES ($1, $2, 'revoked', $3, $4)`,
      [t.event_id, t.id, t.version + 1, `${status}: ${reason}`.slice(0, 300)],
    );
  }
}
