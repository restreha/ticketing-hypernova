import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { hashPassword } from '../crypto/password';

/**
 * Importa el dataset oficial (data/datos-prueba-ticketing.json) al arrancar.
 *
 * IDEMPOTENTE: todo corre en UNA transacción con advisory lock, y al final se registra
 * la importación en seed_imports. Si el dataset ya está importado, no hace nada; si algo
 * falla a la mitad, el ROLLBACK no deja nada a medias. Dos instancias arrancando a la vez
 * se serializan por el lock.
 *
 * IDS: el dataset usa enteros que se repiten entre listas (el asistente 101 no es el admin
 * 101). Cada registro recibe un UUID determinista derivado de (tipo, id), por ejemplo
 * sid('asistente', 77). El id de la entrada se guarda además en tickets.external_ref
 * para buscarla en el portal como "#5".
 *
 * FECHAS: el dataset describe el mundo visto desde meta.referencia_temporal
 * (2026-09-01T06:00Z). Para que el escenario sea el mismo el día que se corra (E4 en venta
 * con 50 cupos, E8 y E9 todavía sin abrir la venta), TODAS las fechas se corren la misma
 * cantidad de días enteros: los que hay entre la referencia y el momento de importar. Las
 * duraciones, el orden y la hora del día se conservan. SEED_TIME_SHIFT=none lo desactiva.
 *
 * DISPONIBILIDAD: el dataset no la trae ("se deriva de aforo menos entradas vigentes").
 * zones.sold se calcula aquí como entradas no reembolsadas por zona.
 */
const SEED_LOCK = 728_311_002;
const DAY_MS = 86_400_000;

type Log = (msg: string) => void;
type Row = Record<string, unknown>;

interface Person { id: number; nombre: string; email: string; password: string; rol: string; activo?: boolean; organizador_id?: number; creado_en?: string }
interface Dataset {
  meta: { prueba: string; version: number; referencia_temporal: string; conteos?: Record<string, number> };
  usuarios_administrativos: Person[];
  organizadores: Person[];
  staff: Person[];
  asistentes: Person[];
  eventos: { id: number; codigo: string; nombre: string; organizador_id: number; fecha: string; venta_abre: string; limite_por_cuenta: number; estado: string; reembolsable_hasta: string; recinto: string }[];
  zonas: { id: number; evento_id: number; nombre: string; aforo: number }[];
  fases_precio: { id: number; zona_id: number; fase: string; precio_centesimos: number; desde: string; hasta: string }[];
  puertas: { id: number; evento_id: number; nombre: string }[];
  asignaciones_staff: { evento_id: number; staff_id: number }[];
  compras: { id: number; asistente_id: number; evento_id: number; zona_id: number; fase_precio_id: number; cantidad: number; precio_unitario_centesimos: number; monto_centesimos: number; idempotency_key: string; estado: string; pagada_en: string; reembolsada_en: string | null }[];
  entradas: { id: number; compra_id: number; evento_id: number; zona_id: number; titular_id: number; comprador_id: number; estado: string; emitida_en: string }[];
  transferencias: { id: number; entrada_id: number; de_usuario_id: number; a_usuario_id: number; estado: string; creada_en: string; resuelta_en: string | null }[];
  ingresos: { id: number; entrada_id: number; evento_id: number; puerta_id: number; staff_id: number; client_scan_id: string; escaneado_en: string; sincronizado_en: string; resultado: string }[];
  reservas: { id: number; asistente_id: number; zona_id: number; cantidad: number; creada_en: string; expira_en: string; estado: string }[];
}

/** UUID determinista (formato v5) a partir de un tipo y un id del dataset. */
export function sid(kind: string, id: number | string): string {
  const h = createHash('sha1').update(`ticketing-dataset:${kind}:${id}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

const ROLE: Record<string, string> = { admin: 'admin', organizador: 'organizer', staff: 'staff', asistente: 'attendee' };
const PHASE: Record<string, string> = { preventa: 'presale', general: 'general', taquilla: 'box_office' };
const TICKET_STATUS: Record<string, string> = { pagada: 'valid', transferida: 'valid', usada: 'used', reembolsada: 'refunded' };

export function timeShiftMs(referenceIso: string, now: Date, mode = process.env.SEED_TIME_SHIFT ?? 'auto'): number {
  if (mode === 'none') return 0;
  return Math.max(0, Math.floor((now.getTime() - Date.parse(referenceIso)) / DAY_MS)) * DAY_MS;
}

export async function runSeed(databaseUrl: string, file: string, log: Log = console.log) {
  const data: Dataset = JSON.parse(readFileSync(file, 'utf8'));
  const datasetKey = `${data.meta.prueba}@v${data.meta.version}`;
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [SEED_LOCK]);
    const done = await client.query(`SELECT imported_at, time_shift FROM seed_imports WHERE dataset = $1`, [datasetKey]);
    if (done.rowCount) {
      await client.query('ROLLBACK');
      log(`semilla: ${datasetKey} ya importado el ${done.rows[0].imported_at.toISOString()} (corrimiento ${done.rows[0].time_shift.days ?? 0} días); nada que hacer`);
      return;
    }

    const shift = timeShiftMs(data.meta.referencia_temporal, new Date());
    const T = (iso: string | null | undefined) => (iso ? new Date(Date.parse(iso) + shift).toISOString() : null);
    const insert = async (table: string, cols: string[], rows: Row[]) => {
      if (!rows.length) return;
      // json_populate_recordset convierte cada objeto al tipo fila de la tabla: tipos y
      // CHECK se validan igual que en un INSERT normal, en una sola sentencia por tabla.
      await client.query(
        `INSERT INTO ${table} (${cols.join(', ')}) SELECT ${cols.join(', ')} FROM json_populate_recordset(NULL::${table}, $1::json)`,
        [JSON.stringify(rows)],
      );
    };

    // ---------------------------------------------------------------- usuarios
    const hashes = new Map<string, string>();
    const hash = async (pw: string) => {
      if (!hashes.has(pw)) hashes.set(pw, await hashPassword(pw));
      return hashes.get(pw)!;
    };
    const users: Row[] = [];
    const lists: [string, Person[]][] = [
      ['admin', data.usuarios_administrativos],
      ['organizador', data.organizadores],
      ['staff', data.staff],
      ['asistente', data.asistentes],
    ];
    for (const [kind, list] of lists) {
      for (const p of list) {
        users.push({
          id: sid(kind, p.id),
          email: p.email,
          password_hash: await hash(p.password),
          full_name: p.nombre,
          role: ROLE[p.rol] ?? ROLE[kind],
          active: p.activo ?? true,
          organizer_id: kind === 'staff' && p.organizador_id ? sid('organizador', p.organizador_id) : null,
          created_at: T(p.creado_en) ?? new Date().toISOString(),
        });
      }
    }
    // Organizadores antes que su staff (FK users.organizer_id).
    await insert('users', ['id', 'email', 'password_hash', 'full_name', 'role', 'active', 'organizer_id', 'created_at'], users);

    // ---------------------------------------------------------- eventos y zonas
    const phasesByZone = new Map<number, Dataset['fases_precio']>();
    for (const f of data.fases_precio) phasesByZone.set(f.zona_id, [...(phasesByZone.get(f.zona_id) ?? []), f]);
    const zonesByEvent = new Map<number, number[]>();
    for (const z of data.zonas) zonesByEvent.set(z.evento_id, [...(zonesByEvent.get(z.evento_id) ?? []), z.id]);

    await insert(
      'events',
      ['id', 'organizer_id', 'name', 'venue', 'starts_at', 'ends_at', 'refund_deadline', 'max_tickets_per_user', 'status', 'external_ref'],
      data.eventos.map((e) => {
        // El dataset solo trae la hora de inicio; el fin es el cierre de la última fase (taquilla).
        const lastPhaseEnd = Math.max(...(zonesByEvent.get(e.id) ?? []).flatMap((z) => (phasesByZone.get(z) ?? []).map((f) => Date.parse(f.hasta))));
        const ends = Number.isFinite(lastPhaseEnd) && lastPhaseEnd > Date.parse(e.fecha) ? new Date(lastPhaseEnd).toISOString() : new Date(Date.parse(e.fecha) + 6 * 3_600_000).toISOString();
        return {
          id: sid('evento', e.id), organizer_id: sid('organizador', e.organizador_id), name: e.nombre, venue: e.recinto,
          starts_at: T(e.fecha), ends_at: T(ends), refund_deadline: T(e.reembolsable_hasta), max_tickets_per_user: e.limite_por_cuenta,
          // finalizado / en_venta / proximo no se guardan: se derivan de las fechas y las fases
          // (GET /events devuelve salesState), así el estado nunca queda desactualizado.
          status: 'published', external_ref: e.codigo,
        };
      }),
    );

    const live = (t: { estado: string }) => t.estado !== 'reembolsada';
    const soldByZone = new Map<number, number>();
    for (const t of data.entradas) if (live(t)) soldByZone.set(t.zona_id, (soldByZone.get(t.zona_id) ?? 0) + 1);
    await insert('zones', ['id', 'event_id', 'name', 'capacity', 'sold', 'reserved'],
      data.zonas.map((z) => ({ id: sid('zona', z.id), event_id: sid('evento', z.evento_id), name: z.nombre, capacity: z.aforo, sold: soldByZone.get(z.id) ?? 0, reserved: 0 })));
    await insert('price_phases', ['id', 'zone_id', 'kind', 'price_cents', 'starts_at', 'ends_at'],
      data.fases_precio.map((f) => ({ id: sid('fase', f.id), zone_id: sid('zona', f.zona_id), kind: PHASE[f.fase], price_cents: f.precio_centesimos, starts_at: T(f.desde), ends_at: T(f.hasta) })));
    // Las puertas del dataset no restringen zonas: sin filas en gate_zones admiten todas.
    await insert('gates', ['id', 'event_id', 'name'], data.puertas.map((g) => ({ id: sid('puerta', g.id), event_id: sid('evento', g.evento_id), name: g.nombre })));
    await insert('event_staff', ['event_id', 'user_id'], data.asignaciones_staff.map((a) => ({ event_id: sid('evento', a.evento_id), user_id: sid('staff', a.staff_id) })));

    // ------------------------------------------- reservas vencidas (historial)
    const zoneEvent = new Map(data.zonas.map((z) => [z.id, z.evento_id]));
    const phaseAt = (zoneId: number, iso: string) => (phasesByZone.get(zoneId) ?? []).find((f) => f.desde <= iso && iso < f.hasta);
    await insert('reservations', ['id', 'user_id', 'event_id', 'zone_id', 'quantity', 'phase_kind', 'unit_price_cents', 'total_cents', 'status', 'expires_at', 'created_at', 'resolved_at'],
      data.reservas.map((r) => {
        const f = phaseAt(r.zona_id, r.creada_en) ?? (phasesByZone.get(r.zona_id) ?? [])[0];
        const status = r.estado === 'expirada' ? 'expired' : r.estado === 'cancelada' ? 'cancelled' : r.estado === 'pagada' ? 'paid' : 'expired';
        return {
          id: sid('reserva', r.id), user_id: sid('asistente', r.asistente_id), event_id: sid('evento', zoneEvent.get(r.zona_id)!), zone_id: sid('zona', r.zona_id),
          quantity: r.cantidad, phase_kind: PHASE[f.fase], unit_price_cents: f.precio_centesimos, total_cents: f.precio_centesimos * r.cantidad,
          status, expires_at: T(r.expira_en), created_at: T(r.creada_en), resolved_at: T(r.expira_en),
        };
      }));

    // -------------------------------------------- compras = reserva pagada + pago
    const phaseById = new Map(data.fases_precio.map((f) => [f.id, f]));
    await insert('reservations', ['id', 'user_id', 'event_id', 'zone_id', 'quantity', 'phase_kind', 'unit_price_cents', 'total_cents', 'status', 'expires_at', 'created_at', 'resolved_at'],
      data.compras.map((c) => {
        const paid = Date.parse(c.pagada_en);
        return {
          id: sid('compra', c.id), user_id: sid('asistente', c.asistente_id), event_id: sid('evento', c.evento_id), zone_id: sid('zona', c.zona_id),
          quantity: c.cantidad, phase_kind: PHASE[phaseById.get(c.fase_precio_id)!.fase], unit_price_cents: c.precio_unitario_centesimos, total_cents: c.monto_centesimos,
          status: 'paid', created_at: T(new Date(paid - 60_000).toISOString()), expires_at: T(new Date(paid + 540_000).toISOString()), resolved_at: T(c.pagada_en),
        };
      }));
    await insert('payments', ['id', 'reservation_id', 'user_id', 'amount_cents', 'refunded_cents', 'status', 'outcome', 'provider_ref', 'created_at'],
      data.compras.map((c) => ({
        id: sid('pago', c.id), reservation_id: sid('compra', c.id), user_id: sid('asistente', c.asistente_id), amount_cents: c.monto_centesimos,
        refunded_cents: 0, status: 'succeeded', outcome: 'issued',
        // La Idempotency-Key original de la compra queda trazable en la referencia del pago.
        provider_ref: `dataset:${c.idempotency_key}`, created_at: T(c.pagada_en),
      })));

    // ---------------------------------------------------------------- entradas
    const compra = new Map(data.compras.map((c) => [c.id, c]));
    const accepted = new Map(data.transferencias.filter((x) => x.estado === 'aceptada').map((x) => [x.entrada_id, x]));
    const scanByTicket = new Map(data.ingresos.map((i) => [i.entrada_id, i]));
    const versionOf = (ticketId: number) => (accepted.has(ticketId) ? 2 : 1);
    await insert('tickets', ['id', 'event_id', 'zone_id', 'reservation_id', 'payment_id', 'purchaser_id', 'owner_id', 'price_cents', 'status', 'version', 'used_at', 'used_scan_id', 'created_at', 'updated_at', 'external_ref'],
      data.entradas.map((t) => {
        const scan = scanByTicket.get(t.id);
        return {
          id: sid('entrada', t.id), event_id: sid('evento', t.evento_id), zone_id: sid('zona', t.zona_id),
          reservation_id: sid('compra', t.compra_id), payment_id: sid('pago', t.compra_id),
          purchaser_id: sid('asistente', t.comprador_id), owner_id: sid('asistente', t.titular_id),
          price_cents: compra.get(t.compra_id)!.precio_unitario_centesimos, status: TICKET_STATUS[t.estado], version: versionOf(t.id),
          used_at: scan ? T(scan.escaneado_en) : null, used_scan_id: scan ? sid('ingreso', scan.client_scan_id) : null,
          created_at: T(t.emitida_en), updated_at: T(t.emitida_en), external_ref: String(t.id),
        };
      }));

    // ------------------------------------------------ reembolsos (por entrada)
    const refundedTickets = data.entradas.filter((t) => t.estado === 'reembolsada');
    await insert('refunds', ['id', 'payment_id', 'ticket_id', 'amount_cents', 'reason', 'actor_id', 'created_at'],
      refundedTickets.map((t) => {
        const c = compra.get(t.compra_id)!;
        return { id: sid('reembolso', t.id), payment_id: sid('pago', c.id), ticket_id: sid('entrada', t.id), amount_cents: c.precio_unitario_centesimos, reason: 'reembolso del dataset', actor_id: sid('asistente', t.comprador_id), created_at: T(c.reembolsada_en ?? c.pagada_en) };
      }));
    await client.query(
      `UPDATE payments p SET refunded_cents = r.total,
              status = CASE WHEN r.total >= p.amount_cents THEN 'refunded'::payment_status ELSE 'partially_refunded'::payment_status END
         FROM (SELECT payment_id, sum(amount_cents)::int AS total FROM refunds WHERE payment_id = ANY($1::uuid[]) GROUP BY payment_id) r
        WHERE p.id = r.payment_id`,
      [[...new Set(refundedTickets.map((t) => sid('pago', t.compra_id)))]],
    );

    // Límite por cuenta: entradas vigentes por comprador y evento (igual que en la compra).
    const held = new Map<string, number>();
    for (const t of data.entradas) if (live(t)) {
      const k = `${t.comprador_id}:${t.evento_id}`;
      held.set(k, (held.get(k) ?? 0) + 1);
    }
    await insert('user_event_counters', ['user_id', 'event_id', 'held'],
      [...held].map(([k, n]) => { const [u, e] = k.split(':').map(Number); return { user_id: sid('asistente', u), event_id: sid('evento', e), held: n }; }));

    // ----------------------------------------------------------- transferencias
    const asistente = new Map(data.asistentes.map((a) => [a.id, a]));
    await insert('ticket_transfers', ['id', 'ticket_id', 'from_user_id', 'to_email', 'to_user_id', 'status', 'created_at', 'resolved_at'],
      data.transferencias.map((x) => ({
        id: sid('transferencia', x.id), ticket_id: sid('entrada', x.entrada_id), from_user_id: sid('asistente', x.de_usuario_id),
        to_email: asistente.get(x.a_usuario_id)!.email, to_user_id: sid('asistente', x.a_usuario_id),
        status: x.estado === 'aceptada' ? 'accepted' : x.estado === 'cancelada' ? 'cancelled' : 'pending',
        created_at: T(x.creada_en), resolved_at: T(x.resuelta_en),
      })));

    // ------------------------------------------------- ingresos (escaneos ya sincronizados)
    const staffName = new Map(data.staff.map((s) => [s.id, s.nombre]));
    const devices = new Map<number, Row>();
    const shifts = new Map<string, Row & { start: number; end: number }>();
    for (const i of data.ingresos) {
      const last = devices.get(i.staff_id)?.last_sync_at as string | undefined;
      const syncAt = T(i.sincronizado_en)!;
      devices.set(i.staff_id, { id: sid('dispositivo', i.staff_id), name: `Escáner de ${staffName.get(i.staff_id)}`, platform: 'dataset', registered_by: sid('staff', i.staff_id), last_sync_at: !last || syncAt > last ? syncAt : last });
      const k = `${i.staff_id}-${i.evento_id}-${i.puerta_id}`;
      const at = Date.parse(T(i.escaneado_en)!);
      const s = shifts.get(k);
      if (s) { s.start = Math.min(s.start, at); s.end = Math.max(s.end, at); } else {
        shifts.set(k, { id: sid('turno', k), device_id: sid('dispositivo', i.staff_id), staff_id: sid('staff', i.staff_id), event_id: sid('evento', i.evento_id), gate_id: sid('puerta', i.puerta_id), start: at, end: at });
      }
    }
    await insert('devices', ['id', 'name', 'platform', 'registered_by', 'last_sync_at'], [...devices.values()]);
    await insert('shifts', ['id', 'device_id', 'staff_id', 'event_id', 'gate_id', 'started_at', 'ended_at'],
      [...shifts.values()].map(({ start, end, ...s }) => ({ ...s, started_at: new Date(start - 30 * 60_000).toISOString(), ended_at: new Date(end + 60_000).toISOString() })));
    await insert('scans', ['id', 'device_id', 'shift_id', 'staff_id', 'event_id', 'gate_id', 'ticket_id', 'ticket_version', 'local_result', 'server_outcome', 'scanned_at', 'received_at'],
      data.ingresos.map((i) => {
        const tr = accepted.get(i.entrada_id);
        return {
          id: sid('ingreso', i.client_scan_id), device_id: sid('dispositivo', i.staff_id), shift_id: sid('turno', `${i.staff_id}-${i.evento_id}-${i.puerta_id}`),
          staff_id: sid('staff', i.staff_id), event_id: sid('evento', i.evento_id), gate_id: sid('puerta', i.puerta_id), ticket_id: sid('entrada', i.entrada_id),
          ticket_version: tr && tr.resuelta_en && tr.resuelta_en <= i.escaneado_en ? 2 : 1,
          local_result: 'valid', server_outcome: i.resultado === 'valido' ? 'entry' : 'rejected', scanned_at: T(i.escaneado_en), received_at: T(i.sincronizado_en),
        };
      }));

    // ----------------------------------------------- feed de revocaciones, en orden temporal
    const revs: { at: string; row: Row }[] = [];
    for (const x of accepted.values()) {
      const t = data.entradas.find((e) => e.id === x.entrada_id)!;
      revs.push({ at: x.resuelta_en ?? x.creada_en, row: { event_id: sid('evento', t.evento_id), ticket_id: sid('entrada', t.id), kind: 'superseded', min_version: 2, reason: 'transferencia' } });
    }
    for (const t of refundedTickets) {
      revs.push({ at: compra.get(t.compra_id)!.reembolsada_en ?? t.emitida_en, row: { event_id: sid('evento', t.evento_id), ticket_id: sid('entrada', t.id), kind: 'revoked', min_version: versionOf(t.id) + 1, reason: 'refunded: reembolso del dataset' } });
    }
    for (const i of data.ingresos) {
      revs.push({ at: i.sincronizado_en, row: { event_id: sid('evento', i.evento_id), ticket_id: sid('entrada', i.entrada_id), kind: 'used', min_version: versionOf(i.entrada_id), reason: 'ingreso registrado' } });
    }
    revs.sort((a, b) => a.at.localeCompare(b.at));
    await insert('revocations', ['event_id', 'ticket_id', 'kind', 'min_version', 'reason', 'created_at'], revs.map((r) => ({ ...r.row, created_at: T(r.at) })));

    // ---------------------------------------------------------- verificación y marca
    const counts = {
      usuarios: users.length, eventos: data.eventos.length, zonas: data.zonas.length, fases: data.fases_precio.length, puertas: data.puertas.length,
      compras: data.compras.length, entradas: data.entradas.length, transferencias: data.transferencias.length, ingresos: data.ingresos.length, reservas: data.reservas.length,
    };
    const expected = data.meta.conteos;
    if (expected) {
      const pairs: [string, number, number][] = [
        ['eventos', expected.eventos, counts.eventos], ['zonas', expected.zonas, counts.zonas], ['entradas', expected.entradas, counts.entradas],
        ['compras', expected.compras, counts.compras], ['ingresos', expected.ingresos, counts.ingresos], ['transferencias', expected.transferencias, counts.transferencias],
      ];
      const bad = pairs.filter(([, e, a]) => e !== undefined && e !== a);
      if (bad.length) throw new Error(`semilla: los conteos no coinciden con meta.conteos: ${JSON.stringify(bad)}`);
    }
    await client.query(
      `INSERT INTO seed_imports (dataset, reference_time, time_shift, counts) VALUES ($1, $2, make_interval(days => $3), $4)`,
      [datasetKey, data.meta.referencia_temporal, shift / DAY_MS, JSON.stringify(counts)],
    );
    await client.query(
      `INSERT INTO audit_log (action, entity_type, entity_id, details) VALUES ('dataset.import', 'dataset', $1, $2)`,
      [datasetKey, JSON.stringify({ counts, timeShiftDays: shift / DAY_MS })],
    );
    await client.query('COMMIT');
    log(`semilla: ${datasetKey} importado (${counts.usuarios} usuarios, ${counts.eventos} eventos, ${counts.entradas} entradas, ${counts.ingresos} ingresos); fechas corridas ${shift / DAY_MS} días`);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    await client.end();
  }
}
