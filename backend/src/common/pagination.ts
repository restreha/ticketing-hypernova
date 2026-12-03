import { Errors } from './errors';

/**
 * Paginación por cursor (keyset). El cursor es opaco para el cliente: base64url de
 * [created_at, id] de la última fila. La consulta usa (created_at, id) < (cursor)
 * con un índice compuesto, así el costo no crece con la profundidad de la página.
 */
export interface Cursor { t: string; id: string }

export function encodeCursor(t: Date | string, id: string | number): string {
  const ts = t instanceof Date ? t.toISOString() : t;
  return Buffer.from(JSON.stringify([ts, String(id)])).toString('base64url');
}

export function decodeCursor(cursor?: string): Cursor | undefined {
  if (!cursor) return undefined;
  try {
    const [t, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (typeof t !== 'string' || typeof id !== 'string') throw new Error();
    return { t, id };
  } catch {
    throw Errors.badRequest('INVALID_CURSOR', 'Cursor inválido');
  }
}

export function clampLimit(limit: unknown, def = 50, max = 200): number {
  const n = Number(limit ?? def);
  if (!Number.isFinite(n) || n < 1) return def;
  return Math.min(Math.floor(n), max);
}

export function page<T>(rows: T[], limit: number, cursorOf: (row: T) => string) {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  return { items, nextCursor: hasMore ? cursorOf(items[items.length - 1]) : null };
}
