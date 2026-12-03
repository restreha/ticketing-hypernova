import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { hashPassword } from '../crypto/password';

/**
 * Semilla automática e IDEMPOTENTE:
 *  - usuarios: INSERT ... ON CONFLICT (email) DO NOTHING
 *  - eventos: se identifican por events.external_ref = key del dataset; si ya existe, el
 *    evento (con sus zonas, fases, puertas, staff y compras previas) se omite completo.
 *  - todo corre en UNA transacción con advisory lock: dos arranques simultáneos no duplican.
 * Fechas: acepta absolutas (startsAt/endsAt ISO) o relativas al momento de cargar
 * (startsInDays / startsInHours), para que la demo siempre tenga fases vigentes.
 */
const SEED_LOCK = 728_311_002;

interface Dataset {
  meta?: Record<string, unknown>;
  users: { email: string; password: string; fullName: string; role: string }[];
  loadTestUsers?: { count: number; emailPattern: string; password: string; fullNamePattern?: string };
  events: any[];
  purchases?: { buyerEmail: string; event: string; zone: string; quantity: number; status?: 'paid' | 'refunded' | 'used' }[];
}

type Log = (msg: string) => void;

function at(base: Date, spec: { abs?: string; days?: number; hours?: number }): Date {
  if (spec.abs) return new Date(spec.abs);
  return new Date(base.getTime() + (spec.days ?? 0) * 86_400_000 + (spec.hours ?? 0) * 3_600_000);
}

export async function runSeed(databaseUrl: string, file: string, log: Log = console.log) {
  const data: Dataset = JSON.parse(readFileSync(file, 'utf8'));
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  const now = new Date();
  const hashCache = new Map<string, string>();
  const hash = async (pw: string) => {
    if (!hashCache.has(pw)) hashCache.set(pw, await hashPassword(pw));
    return hashCache.get(pw)!;
  };
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [SEED_LOCK]);

    let newUsers = 0;
    for (const u of data.users) {
      const r = await client.query(
        `INSERT INTO users (email, password_hash, full_name, role) VALUES ($1, $2, $3, $4) ON CONFLICT (email) DO NOTHING`,
        [u.email, await hash(u.password), u.fullName, u.role],
      );
      newUsers += r.rowCount ?? 0;
    }
    if (data.loadTestUsers) {
      const lt = data.loadTestUsers;
      const h = await hash(lt.password); // misma contraseña para todos: un solo hash scrypt
      const emails: string[] = [];
      const names: string[] = [];
      for (let n = 1; n <= lt.count; n++) {
        const id = String(n).padStart(3, '0');
        emails.push(lt.emailPattern.replace('{n}', id));
        names.push((lt.fullNamePattern ?? 'Comprador {n}').replace('{n}', id));
      }
      const r = await client.query(
        `INSERT INTO users (email, password_hash, full_name, role)
         SELECT e, $2, n, 'attendee' FROM unnest($1::text[], $3::text[]) AS x(e, n)
         ON CONFLICT (email) DO NOTHING`,
        [emails, h, names],
      );
      newUsers += r.rowCount ?? 0;
    }
    const userId = async (email: string) => {
      const r = await client.query(`SELECT id FROM users WHERE email = $1`, [email]);
      if (!r.rows[0]) throw new Error(`semilla: usuario inexistente ${email}`);
      return r.rows[0].id as string;
    };

    const createdEvents = new Map<string, { id: string; zones: Map<string, string>; startsAt: Date }>();
    for (const ev of data.events) {
      const exists = await client.query(`SELECT id FROM events WHERE external_ref = $1`, [ev.key]);
      if (exists.rowCount) continue;
      const startsAt = at(now, { abs: ev.startsAt, days: ev.startsInDays, hours: ev.startsInHours });
      const endsAt = ev.endsAt ? new Date(ev.endsAt) : new Date(startsAt.getTime() + (ev.durationHours ?? 4) * 3_600_000);
      const refundDeadline = ev.refundDeadline
        ? new Date(ev.refundDeadline)
        : new Date(startsAt.getTime() - ((ev.refundDeadlineDaysBefore ?? 0) * 24 + (ev.refundDeadlineHoursBefore ?? 0)) * 3_600_000);
      const e = await client.query(
        `INSERT INTO events (organizer_id, name, description, venue, starts_at, ends_at, refund_deadline, max_tickets_per_user, external_ref)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [await userId(ev.organizerEmail), ev.name, ev.description ?? '', ev.venue ?? '', startsAt, endsAt, refundDeadline, ev.maxTicketsPerUser ?? 6, ev.key],
      );
      const eventId = e.rows[0].id as string;
      const zones = new Map<string, string>();
      for (const z of ev.zones ?? []) {
        const zr = await client.query(`INSERT INTO zones (event_id, name, capacity) VALUES ($1, $2, $3) RETURNING id`, [eventId, z.name, z.capacity]);
        zones.set(z.name, zr.rows[0].id);
        for (const p of z.phases ?? []) {
          await client.query(
            `INSERT INTO price_phases (zone_id, kind, price_cents, starts_at, ends_at) VALUES ($1, $2, $3, $4, $5)`,
            [zr.rows[0].id, p.kind, p.priceCents, at(now, { abs: p.startsAt, days: p.startsInDays, hours: p.startsInHours }), at(now, { abs: p.endsAt, days: p.endsInDays, hours: p.endsInHours })],
          );
        }
      }
      for (const g of ev.gates ?? []) {
        const gr = await client.query(`INSERT INTO gates (event_id, name) VALUES ($1, $2) RETURNING id`, [eventId, g.name]);
        for (const zn of g.zones ?? []) await client.query(`INSERT INTO gate_zones (gate_id, zone_id) VALUES ($1, $2)`, [gr.rows[0].id, zones.get(zn)]);
      }
      for (const s of ev.staffEmails ?? []) {
        await client.query(`INSERT INTO event_staff (event_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [eventId, await userId(s)]);
      }
      // Ventas previas a granel (para dejar pocas entradas): emitidas a un comprador "taquilla".
      for (const ps of ev.previouslySold ?? []) {
        const boxOffice = await ensureBoxOfficeUser(client);
        const zoneId = zones.get(ps.zone)!;
        await client.query(
          `INSERT INTO tickets (event_id, zone_id, purchaser_id, owner_id, price_cents)
           SELECT $1, $2, $3, $3, 0 FROM generate_series(1, $4)`,
          [eventId, zoneId, boxOffice, ps.quantity],
        );
        await client.query(`UPDATE zones SET sold = sold + $2 WHERE id = $1`, [zoneId, ps.quantity]);
      }
      createdEvents.set(ev.key, { id: eventId, zones, startsAt });
      log(`semilla: evento ${ev.name}`);
    }

    // Compras previas: reserva pagada + pago + entradas, igual que el flujo real.
    for (const p of data.purchases ?? []) {
      const ev = createdEvents.get(p.event);
      if (!ev) continue; // el evento ya existía: sus compras ya se cargaron antes
      const buyer = await userId(p.buyerEmail);
      const zoneId = ev.zones.get(p.zone)!;
      const phase = (
        await client.query(
          `SELECT kind, price_cents FROM price_phases WHERE zone_id = $1 ORDER BY abs(extract(epoch FROM (starts_at - now()))) LIMIT 1`,
          [zoneId],
        )
      ).rows[0];
      const r = await client.query(
        `INSERT INTO reservations (user_id, event_id, zone_id, quantity, phase_kind, unit_price_cents, total_cents, status, expires_at, resolved_at)
         VALUES ($1, $2, $3, $4, $5, $6, $6::int * $4::int, 'paid', now(), now()) RETURNING id, total_cents`,
        [buyer, ev.id, zoneId, p.quantity, phase.kind, phase.price_cents],
      );
      const refunded = p.status === 'refunded';
      const pay = await client.query(
        `INSERT INTO payments (reservation_id, user_id, amount_cents, refunded_cents, status, outcome, provider_ref)
         VALUES ($1, $2, $3, $4, $5, 'issued', $6) RETURNING id`,
        [r.rows[0].id, buyer, r.rows[0].total_cents, refunded ? r.rows[0].total_cents : 0, refunded ? 'refunded' : 'succeeded', `seed_${r.rows[0].id.slice(0, 8)}`],
      );
      const status = refunded ? 'refunded' : 'valid';
      const tickets = await client.query(
        `INSERT INTO tickets (event_id, zone_id, reservation_id, payment_id, purchaser_id, owner_id, price_cents, status)
         SELECT $1, $2, $3, $4, $5, $5, $6, $7 FROM generate_series(1, $8) RETURNING id`,
        [ev.id, zoneId, r.rows[0].id, pay.rows[0].id, buyer, phase.price_cents, status, p.quantity],
      );
      if (refunded) {
        for (const t of tickets.rows) {
          await client.query(`INSERT INTO refunds (payment_id, ticket_id, amount_cents, reason) VALUES ($1, $2, $3, 'semilla: compra previa reembolsada')`, [pay.rows[0].id, t.id, phase.price_cents]);
          await client.query(`INSERT INTO revocations (event_id, ticket_id, kind, min_version, reason) VALUES ($1, $2, 'revoked', 2, 'refunded: semilla')`, [ev.id, t.id]);
        }
      } else {
        await client.query(`UPDATE zones SET sold = sold + $2 WHERE id = $1`, [zoneId, p.quantity]);
        await client.query(
          `INSERT INTO user_event_counters (user_id, event_id, held) VALUES ($1, $2, $3)
           ON CONFLICT (user_id, event_id) DO UPDATE SET held = user_event_counters.held + EXCLUDED.held`,
          [buyer, ev.id, p.quantity],
        );
      }
    }
    await client.query('COMMIT');
    log(`semilla aplicada: ${newUsers} usuarios nuevos, ${createdEvents.size} eventos nuevos${data.meta?.provisional ? ' (dataset PROVISIONAL)' : ''}`);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    await client.end();
  }
}

async function ensureBoxOfficeUser(client: Client): Promise<string> {
  // Cuenta técnica sin contraseña utilizable ("!" nunca coincide con un hash scrypt).
  await client.query(
    `INSERT INTO users (email, password_hash, full_name, role) VALUES ('taquilla@seed.invalid', '!', 'Ventas previas (semilla)', 'attendee')
     ON CONFLICT (email) DO NOTHING`,
  );
  return (await client.query(`SELECT id FROM users WHERE email = 'taquilla@seed.invalid'`)).rows[0].id;
}
