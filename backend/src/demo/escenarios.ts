import { randomBytes, randomUUID } from 'node:crypto';
import { ScannerEngine } from '../crypto/scanner-engine';
import { buildRotatingCode, keyPairFromSeed, toBase64Url } from '../crypto/ticket-token';

/**
 * Los 9 escenarios de "Cómo se va a probar tu entrega", contra el stack en marcha:
 *
 *   docker compose exec backend node dist/demo/escenarios.js
 *
 * 1 (carrera por el último cupo) es la prueba de carga k6 y 6 (dos puertas offline) es
 * dist/demo/doble-ingreso.js; aquí se repiten en pequeño para que todo quede en una corrida.
 * Crea su propio evento con org.istmo, así no toca los datos del dataset (salvo leer la #5).
 * El escenario 3 espera a que venza una reserva: con el TTL por defecto (600 s) se omite;
 * para verlo, antes: RESERVATION_TTL_SEC=20 docker compose up -d backend. Ojo: correr k6
 * después recrea el backend con el TTL por defecto.
 */
const API = process.env.API_URL ?? `http://localhost:${process.env.PORT ?? 3000}/api/v1`;
const now = () => Math.floor(Date.now() / 1000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const run = Date.now().toString(36);
let failures = 0;

async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json: any = r.status === 204 ? null : await r.json().catch(() => null);
  return { status: r.status, body: json };
}
async function ok(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await call(method, path, token, body, headers);
  if (r.status >= 300) throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}
const key = () => `esc-${randomUUID()}`;
const login = async (email: string, password: string) => (await ok('POST', '/auth/login', undefined, { email, password })).accessToken as string;
const newUser = async (n: string) => {
  const email = `esc-${run}-${n}@correo.test`;
  const b = await ok('POST', '/auth/register', undefined, { email, password: `Escenario-${run}!`, fullName: `Escenario ${n}` });
  return { email, token: b.accessToken as string };
};

function check(n: number, title: string, pass: boolean, detail: string) {
  if (!pass) failures++;
  console.log(`${pass ? 'OK   ' : 'FALLA'} ${n}. ${title}\n        ${detail}`);
}

async function main() {
  console.log(`API: ${API}\n`);
  const org = await login('org.istmo@ticketing.test', 'Organizador2026!');
  const staff = await login('staff1@ticketing.test', 'Staff2026!');
  const iso = (ms: number) => new Date(Date.now() + ms).toISOString();
  const DAY = 86_400_000;
  const mkEvent = async (capacity: number) => {
    const ev = await ok('POST', '/admin/events', org, {
      name: `Escenarios ${run} (${capacity})`, venue: 'Prueba', startsAt: iso(10 * DAY), endsAt: iso(10 * DAY + 5 * 3_600_000),
      refundDeadline: iso(9 * DAY), maxTicketsPerUser: 4,
      zones: [{ name: 'General', capacity, phases: [{ kind: 'general', priceCents: 2500, startsAt: iso(-DAY), endsAt: iso(10 * DAY - 1000) }] }],
      gates: [{ name: 'Puerta A' }, { name: 'Puerta B' }],
    });
    await ok('POST', `/admin/events/${ev.id}/staff`, org, { email: 'staff1@ticketing.test' });
    return ev as { id: string; zones: { id: string }[]; gates: { id: string }[] };
  };
  const ev = await mkEvent(100);
  const zoneId = ev.zones[0].id;
  const buy = async (token: string) => {
    const r = await ok('POST', '/reservations', token, { zoneId, quantity: 1 }, { 'Idempotency-Key': key() });
    const p = await ok('POST', `/reservations/${r.reservation.id}/pay`, token, {}, { 'Idempotency-Key': key() });
    return p.tickets[0].id as string;
  };
  const bind = async (token: string, ticketId: string) => {
    const k = keyPairFromSeed(new Uint8Array(randomBytes(32)));
    const cred = await ok('POST', `/tickets/${ticketId}/credential`, token, { publicKey: toBase64Url(k.publicKey) });
    return (at: number) => buildRotatingCode({ cert: cred.cert, sig: cred.sig }, k.secretKey, at);
  };
  const scanner = async (gate = 0) => {
    const m = await ok('GET', `/scanner/events/${ev.id}/manifest`, staff);
    const g = m.gates[gate];
    const engine = new ScannerEngine({ eventId: ev.id, gateId: g.id, gateZoneIds: g.zoneIds, issuerKeys: m.issuerKeys, codeMaxAgeSec: m.codeMaxAgeSec });
    const page = await ok('GET', `/scanner/events/${ev.id}/revocations?since=0&limit=1000`, staff);
    page.items.forEach((i: any) => engine.applyRevocation(i));
    return { engine, gateId: g.id };
  };

  // 1. Carrera por el último cupo (en pequeño: 60 compradores contra 20).
  {
    const small = await mkEvent(20);
    const buyers = await Promise.all(Array.from({ length: 60 }, (_, i) => newUser(`c${i}`)));
    const res = await Promise.all(
      buyers.map((b) => call('POST', '/reservations', b.token, { zoneId: small.zones[0].id, quantity: 1 }, { 'Idempotency-Key': key() })),
    );
    const sales = await ok('GET', `/admin/events/${small.id}/sales`, org);
    const won = res.filter((r) => r.status === 201).length;
    const sold = res.filter((r) => r.status === 409 && r.body?.error?.code === 'SOLD_OUT').length;
    check(1, 'Carrera por el último cupo', won === 20 && sold === 40 && sales.totals.reserved === 20,
      `60 a la vez contra 20: ${won} reservas, ${sold} x 409 SOLD_OUT, ${res.length - won - sold} otras. La versión completa (200 vs 50 con pago) es k6.`);
  }

  // 2. Doble toque: la misma compra dos veces, con la misma clave, a la vez.
  {
    const u = await newUser('doble');
    const r = await ok('POST', '/reservations', u.token, { zoneId, quantity: 1 }, { 'Idempotency-Key': key() });
    const k = key();
    const [a, b] = await Promise.all([1, 2].map(() => call('POST', `/reservations/${r.reservation.id}/pay`, u.token, {}, { 'Idempotency-Key': k })));
    const mine = await ok('GET', '/me/tickets', u.token);
    const hist = await ok('GET', '/me/purchases', u.token);
    const payments = hist.items.filter((x: any) => x.payment).length;
    check(2, 'Doble toque', a.body?.payment?.id === b.body?.payment?.id && mine.tickets.length === 1 && payments === 1,
      `respuestas ${a.status} y ${b.status}, mismo pago: ${a.body?.payment?.id === b.body?.payment?.id}; entradas: ${mine.tickets.length}; cobros: ${payments}`);
  }

  // 3. Reserva vencida: el cupo vuelve.
  {
    const tiny = await mkEvent(1);
    const u = await newUser('vence');
    const r = await ok('POST', '/reservations', u.token, { zoneId: tiny.zones[0].id, quantity: 1 }, { 'Idempotency-Key': key() });
    const ttl = Math.round((new Date(r.reservation.expiresAt).getTime() - Date.now()) / 1000);
    const avail = async () => (await ok('GET', `/events/${tiny.id}`)).zones[0].available;
    if (ttl > 90) {
      console.log(`OMITIDO 3. Reserva vencida\n        TTL de ${ttl} s. Para verlo: RESERVATION_TTL_SEC=20 docker compose up -d backend y vuelve a correr. Cubierto por e2e/expiry.`);
    } else {
      const before = await avail();
      await sleep((ttl + 7) * 1000); // TTL + un ciclo del job (5 s)
      const after = await avail();
      const r2 = await call('POST', '/reservations', (await newUser('vence2')).token, { zoneId: tiny.zones[0].id, quantity: 1 }, { 'Idempotency-Key': key() });
      check(3, 'Reserva vencida', before === 0 && after === 1 && r2.status === 201, `disponibles: ${before} con la reserva, ${after} al vencer; otro comprador reserva: ${r2.status}`);
    }
  }

  // 4. Captura de pantalla de hace un minuto.
  const holder = await newUser('dueno');
  const ticketId = await buy(holder.token);
  const code = await bind(holder.token, ticketId);
  {
    const { engine } = await scanner();
    const old = engine.scan(code(now() - 60), now()).result;
    check(4, 'Captura de pantalla de hace un minuto', old === 'expired_code', `código de hace 60 s: ${old} (vigencia máxima 30 s)`);
  }

  // 5. Transferencia: el código del dueño anterior deja de servir.
  {
    const to = await newUser('recibe');
    const t = await ok('POST', `/tickets/${ticketId}/transfers`, holder.token, { toEmail: to.email });
    await ok('POST', `/transfers/${t.transfer.id}/accept`, to.token);
    const { engine } = await scanner();
    const oldOwner = engine.scan(code(now()), now()).result;
    const fresh = await bind(to.token, ticketId);
    const newOwner = engine.scan(fresh(now()), now()).result;
    check(5, 'Transferencia', oldOwner === 'revoked' && newOwner === 'valid', `código del dueño anterior: ${oldOwner}; código del nuevo dueño: ${newOwner}`);
  }

  // 6. Dos puertas offline con la misma entrada.
  let usedTicket = '';
  let usedOwner = '';
  {
    const u = await newUser('puertas');
    const tid = await buy(u.token);
    const c = await bind(u.token, tid);
    const doors = [];
    for (const gate of [0, 1]) {
      const { device } = await ok('POST', '/scanner/devices', staff, { name: `escenarios ${gate}`, platform: 'demo' });
      const { engine, gateId } = await scanner(gate);
      const { shift } = await ok('POST', '/scanner/shifts', staff, { deviceId: device.id, eventId: ev.id, gateId });
      doors.push({ device, engine, shift });
    }
    const results = doors.map((d) => ({ d, x: d.engine.scan(c(now()), now()) }));
    const acks = [];
    for (const { d, x } of results) {
      const up = await ok('POST', '/scanner/scans/batch', staff, {
        deviceId: d.device.id, pendingCount: 0,
        scans: [{ id: randomUUID(), shiftId: d.shift.id, ticketId: x.ticketId, ticketVersion: x.version, result: x.result, scannedAt: new Date().toISOString() }],
      });
      acks.push(up);
    }
    const inc = await ok('GET', `/admin/incidents?eventId=${ev.id}&kind=double_entry`, org);
    const found = inc.items.some((i: any) => i.ticketId === tid);
    check(6, 'Dos puertas offline', results.every((r) => r.x.result === 'valid') && acks[1].acks[0].outcome === 'duplicate_entry' && found,
      `sin red: ${results.map((r) => r.x.result).join(' y ')}; al sincronizar: ${acks.map((a) => a.acks[0].outcome).join(', ')}; incidente double_entry: ${found ? 'sí' : 'no'}`);
    for (const d of doors) await ok('POST', `/scanner/shifts/${d.shift.id}/end`, staff, {});
    usedTicket = tid;
    usedOwner = u.token;
  }

  // 7. Reembolso de una entrada ya usada.
  {
    const own = await call('POST', `/tickets/${usedTicket}/refund`, usedOwner, {}, { 'Idempotency-Key': key() });
    const found = await ok('GET', `/admin/events/${(await ok('GET', '/admin/events', org)).items.find((e: any) => e.code === 'E1').id}/tickets?q=%235`, org);
    const five = found.items[0];
    const admin = five ? await call('POST', `/admin/tickets/${five.id}/refund`, org, { reason: 'escenario 7' }) : { status: 0, body: null };
    check(7, 'Reembolso tras uso', own.status === 409 && own.body?.error?.code === 'TICKET_ALREADY_USED' && admin.status === 409 && admin.body?.error?.code === 'TICKET_ALREADY_USED',
      `el asistente: ${own.status} ${own.body?.error?.code}; el organizador sobre la #5 del dataset: ${admin.status} ${admin.body?.error?.code}`);
  }

  // 8. Organizador ajeno.
  {
    const canal = await login('org.canal@ticketing.test', 'Organizador2026!');
    const patch = await call('PATCH', `/admin/events/${ev.id}`, canal, { name: 'hackeado' });
    const zone = await call('PATCH', `/admin/zones/${zoneId}`, canal, { capacity: 100000 });
    const sales = await call('GET', `/admin/events/${ev.id}/sales`, canal);
    const still = (await ok('GET', `/admin/events/${ev.id}`, org)).name;
    check(8, 'Organizador ajeno', patch.status === 404 && zone.status === 404 && sales.status === 404 && !still.includes('hackeado'),
      `editar evento: ${patch.status}; editar aforo: ${zone.status}; ver ventas: ${sales.status}; el nombre sigue igual: ${!still.includes('hackeado')}`);
  }

  // 9. Precio manipulado.
  {
    const u = await newUser('precio');
    const r = await ok('POST', '/reservations', u.token, { zoneId, quantity: 2, priceCents: 1, unitPriceCents: 1, totalCents: 1 }, { 'Idempotency-Key': key() });
    const p = await ok('POST', `/reservations/${r.reservation.id}/pay`, u.token, { amountCents: 1, totalCents: 1 }, { 'Idempotency-Key': key() });
    check(9, 'Precio manipulado', p.payment.amountCents === 5000, `se envió 1 centavo; cobrado: ${p.payment.amountCents} centavos (2 x 2500, la fase vigente)`);
  }

  console.log(failures ? `\n${failures} escenario(s) con falla` : '\nTodos los escenarios OK');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
