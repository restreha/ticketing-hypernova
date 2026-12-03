import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { PoolClient } from 'pg';
import { DbService } from '../db/db.service';
import { Errors } from './errors';

export interface StoredResult<T = unknown> {
  statusCode: number;
  body: T;
  /** true si la respuesta viene de un intento anterior con la misma clave. */
  replayed: boolean;
}

/**
 * Idempotency-Key al estilo Stripe, resuelto dentro de la MISMA transacción que la
 * operación de negocio:
 *
 *   BEGIN
 *     INSERT INTO idempotency_keys ... ON CONFLICT DO NOTHING   <- reclama la clave
 *     ...operación (reservar / cobrar / reembolsar)...
 *     UPDATE idempotency_keys SET response = ...
 *   COMMIT
 *
 * Si llegan dos requests con la misma clave a la vez (doble toque), el segundo INSERT
 * queda bloqueado por el índice único hasta que el primero hace COMMIT; entonces ve el
 * conflicto y devuelve la respuesta guardada. Si el primero falla (ROLLBACK), la clave
 * desaparece con él y el reintento ejecuta de nuevo: nunca queda una clave "a medias".
 */
@Injectable()
export class IdempotencyService {
  constructor(private readonly db: DbService) {}

  /**
   * Borra claves más viejas que la retención (24 h por defecto, como Stripe). Pasado ese
   * plazo, reusar una clave ejecuta de nuevo, pero no puede cobrar dos veces: el índice
   * único payments_one_charge_per_reservation lo impide aunque la clave ya no exista.
   */
  async purgeOlderThan(hours: number): Promise<number> {
    const r = await this.db.query<{ n: number }>(
      `WITH d AS (DELETE FROM idempotency_keys WHERE created_at < now() - make_interval(hours => $1) RETURNING 1)
       SELECT count(*)::int AS n FROM d`,
      [hours],
    );
    return r[0].n;
  }

  static hashRequest(body: unknown): string {
    return createHash('sha256').update(stableStringify(body)).digest('hex');
  }

  async run<T>(
    params: { userId: string; scope: string; key: string; requestBody: unknown },
    fn: (client: PoolClient) => Promise<{ statusCode: number; body: T }>,
  ): Promise<StoredResult<T>> {
    validateKey(params.key);
    const requestHash = IdempotencyService.hashRequest(params.requestBody);
    return this.db.tx(async (client) => {
      const claimed = await client.query(
        `INSERT INTO idempotency_keys (user_id, scope, key, request_hash, status_code, response)
         VALUES ($1, $2, $3, $4, 0, 'null'::jsonb)
         ON CONFLICT (user_id, scope, key) DO NOTHING`,
        [params.userId, params.scope, params.key, requestHash],
      );
      if (claimed.rowCount === 0) {
        const prev = await client.query(
          'SELECT request_hash, status_code, response FROM idempotency_keys WHERE user_id = $1 AND scope = $2 AND key = $3',
          [params.userId, params.scope, params.key],
        );
        const row = prev.rows[0];
        if (row.request_hash !== requestHash) {
          throw Errors.unprocessable('IDEMPOTENCY_KEY_REUSED', 'La clave de idempotencia ya se usó con otra solicitud');
        }
        return { statusCode: row.status_code, body: row.response as T, replayed: true };
      }
      const result = await fn(client);
      await client.query(
        'UPDATE idempotency_keys SET status_code = $4, response = $5 WHERE user_id = $1 AND scope = $2 AND key = $3',
        [params.userId, params.scope, params.key, result.statusCode, JSON.stringify(result.body)],
      );
      return { ...result, replayed: false };
    });
  }
}

function validateKey(key: string | undefined): asserts key is string {
  if (!key || key.length < 8 || key.length > 128 || !/^[A-Za-z0-9_\-:.]+$/.test(key)) {
    throw Errors.badRequest('IDEMPOTENCY_KEY_REQUIRED', 'Envía el header Idempotency-Key (8-128 caracteres [A-Za-z0-9_-:.])');
  }
}

function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(',')}}`;
}
