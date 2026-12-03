import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';

export type ChargeResult = { ok: true; providerRef: string } | { ok: false; code: 'card_declined' | 'insufficient_funds' };

/**
 * Pasarela de pago SIMULADA. Tokens de prueba:
 *   tok_visa (o cualquier otro)  -> aprobado
 *   tok_declined                 -> rechazado
 *   tok_insufficient_funds       -> fondos insuficientes
 *
 * Igual que una pasarela real, recibe una clave de idempotencia propia (usamos el id de
 * la reserva): el mismo cargo pedido dos veces devuelve la misma referencia. En producción
 * esta es la segunda línea de defensa contra el doble cobro, además de la nuestra.
 */
@Injectable()
export class PaymentGateway {
  async charge(input: { amountCents: number; token: string; idempotencyKey: string }): Promise<ChargeResult> {
    if (!Number.isInteger(input.amountCents) || input.amountCents < 0) throw new Error('monto inválido');
    if (input.token === 'tok_declined') return { ok: false, code: 'card_declined' };
    if (input.token === 'tok_insufficient_funds') return { ok: false, code: 'insufficient_funds' };
    return { ok: true, providerRef: `sim_ch_${createHash('sha256').update(input.idempotencyKey).digest('hex').slice(0, 24)}` };
  }

  async refund(input: { providerRef: string; amountCents: number; idempotencyKey: string }): Promise<{ refundRef: string }> {
    return { refundRef: `sim_re_${createHash('sha256').update(input.idempotencyKey).digest('hex').slice(0, 24)}` };
  }
}
