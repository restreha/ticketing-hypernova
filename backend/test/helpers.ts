import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import request from 'supertest';
import { withDb } from './global-setup';

const adminUrl = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
const dbName = process.env.TEST_DB_NAME ?? 'ticketing_test';
export const OWNER_URL = withDb(adminUrl, dbName);
export const APP_URL = (() => {
  const u = new URL(OWNER_URL);
  u.username = 'ticketing_app';
  u.password = 'test-app-password';
  return u.toString();
})();

/** Variables de entorno de prueba. Claves generadas en el momento: nada fijo en el repo. */
export function testEnv(overrides: Record<string, string> = {}) {
  const { randomBytes } = require('node:crypto');
  Object.assign(process.env, {
    NODE_ENV: 'test',
    DATABASE_URL: APP_URL,
    MIGRATION_DATABASE_URL: OWNER_URL,
    APP_DB_PASSWORD: 'test-app-password',
    JWT_ACCESS_SECRET: randomBytes(32).toString('base64'),
    TICKET_SIGNING_KEY: randomBytes(32).toString('base64'),
    RESERVATION_TTL_SEC: '600',
    EXPIRY_SWEEP_INTERVAL_MS: '0',
    INCIDENT_MONITOR_INTERVAL_MS: '0',
    RATE_LIMIT_AUTH_PER_MIN: '1000',
    RATE_LIMIT_AUTH_PER_IP_PER_MIN: '100000',
    RATE_LIMIT_PURCHASE_PER_MIN: '100000',
    AVAILABILITY_CACHE_MS: '0',
    DB_POOL_MAX: '40',
    LOG_LEVEL: 'silent',
    ...overrides,
  });
}

export async function bootApp(overrides: Record<string, string> = {}): Promise<INestApplication> {
  testEnv(overrides);
  // Import diferido: la configuración se lee al crear el módulo, después de fijar el entorno.
  const { createApp } = await import('../src/bootstrap');
  const app = await createApp({ logger: false });
  await app.init();
  return app;
}

export async function ownerQuery<T = any>(sql: string, params: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: OWNER_URL });
  await c.connect();
  try {
    return (await c.query(sql, params)).rows;
  } finally {
    await c.end();
  }
}

export interface TestUser {
  id: string;
  email: string;
  token: string;
  refreshToken: string;
}

// Hash scrypt precalculado de "Password#123" para crear usuarios rápido sin pasar por /register.
let cachedHash: string | undefined;
async function pwHash() {
  if (!cachedHash) {
    const { hashPassword } = await import('../src/crypto/password');
    cachedHash = await hashPassword('Password#123');
  }
  return cachedHash;
}

export async function createUsers(app: INestApplication, n: number, role = 'attendee', prefix = 'u'): Promise<TestUser[]> {
  const hash = await pwHash();
  const emails = Array.from({ length: n }, (_, i) => `${prefix}${i}-${randomUUID().slice(0, 8)}@test.local`);
  await ownerQuery(`INSERT INTO users (email, password_hash, full_name, role) SELECT e, $2, e, $3::user_role FROM unnest($1::text[]) e`, [emails, hash, role]);
  const out: TestUser[] = [];
  // Logins en tandas para no saturar el pool.
  for (let i = 0; i < emails.length; i += 25) {
    const batch = await Promise.all(emails.slice(i, i + 25).map((email) => login(app, email)));
    out.push(...batch);
  }
  return out;
}

export async function login(app: INestApplication, email: string, password = 'Password#123'): Promise<TestUser> {
  const r = await request(app.getHttpServer()).post('/api/v1/auth/login').send({ email, password });
  if (r.status !== 200) throw new Error(`login ${email}: ${r.status} ${JSON.stringify(r.body)}`);
  return { id: r.body.user.id, email, token: r.body.accessToken, refreshToken: r.body.refreshToken };
}

export const auth = (u: TestUser) => ({ Authorization: `Bearer ${u.token}` });

const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
const DAY = 86_400_000;

/** Crea un evento vía API como organizador. */
export async function createEvent(
  app: INestApplication,
  organizer: TestUser,
  opts: { capacity?: number; zones?: { name: string; capacity: number; priceCents?: number }[]; maxPerUser?: number; refundDeadlineMs?: number; startsInMs?: number } = {},
) {
  const startsIn = opts.startsInMs ?? 10 * DAY;
  const zones = opts.zones ?? [{ name: 'General', capacity: opts.capacity ?? 100, priceCents: 2500 }];
  const r = await request(app.getHttpServer())
    .post('/api/v1/admin/events')
    .set(auth(organizer))
    .send({
      name: `Evento ${randomUUID().slice(0, 6)}`,
      venue: 'Lugar de prueba',
      startsAt: iso(startsIn),
      endsAt: iso(startsIn + 5 * 3_600_000),
      refundDeadline: iso(opts.refundDeadlineMs ?? startsIn - DAY),
      maxTicketsPerUser: opts.maxPerUser ?? 6,
      zones: zones.map((z) => ({
        name: z.name,
        capacity: z.capacity,
        phases: [{ kind: 'general', priceCents: z.priceCents ?? 2500, startsAt: iso(-DAY), endsAt: iso(startsIn - 1000) }],
      })),
      gates: [{ name: 'Puerta A' }, { name: 'Puerta B' }],
    });
  if (r.status !== 201) throw new Error(`createEvent: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { id: string; zones: { id: string; name: string }[]; gates: { id: string; name: string }[] };
}

export function key() {
  return `k-${randomUUID()}`;
}

/** Reserva + pago. Devuelve los ids de las entradas emitidas. */
export async function buy(app: INestApplication, user: TestUser, zoneId: string, quantity = 1): Promise<string[]> {
  const http = request(app.getHttpServer());
  const r = await http.post('/api/v1/reservations').set(auth(user)).set('Idempotency-Key', key()).send({ zoneId, quantity });
  if (r.status !== 201) throw new Error(`reserve: ${r.status} ${JSON.stringify(r.body)}`);
  const p = await request(app.getHttpServer()).post(`/api/v1/reservations/${r.body.reservation.id}/pay`).set(auth(user)).set('Idempotency-Key', key()).send({ paymentToken: 'tok_visa' });
  if (p.status !== 201) throw new Error(`pay: ${p.status} ${JSON.stringify(p.body)}`);
  return p.body.tickets.map((t: any) => t.id);
}
