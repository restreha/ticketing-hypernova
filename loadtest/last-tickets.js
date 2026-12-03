// Carrera por el último cupo: BUYERS compradores concurrentes (200) contra TICKETS entradas (50).
// Cada comprador virtual hace UNA iteración: reservar (Idempotency-Key) -> pagar (Idempotency-Key).
// Resultado esperado: exactamente TICKETS vendidas, el resto 409 SOLD_OUT, cero errores 5xx.
//
//   docker compose --profile loadtest run --rm k6
//   # o con k6 local:  API_URL=http://localhost:3000/api/v1 k6 run loadtest/last-tickets.js
import http from 'k6/http';
import { check } from 'k6';
import { Counter, Trend } from 'k6/metrics';
import exec from 'k6/execution';

const API = __ENV.API_URL || 'http://localhost:3000/api/v1';
const BUYERS = Number(__ENV.BUYERS || 200);
const TICKETS = Number(__ENV.TICKETS || 50);
// Organizador del dataset oficial dueño de "Rock en el Casco" (E4).
const ORGANIZER_EMAIL = __ENV.ORGANIZER_EMAIL || 'org.istmo@ticketing.test';
const ORGANIZER_PASSWORD = __ENV.ORGANIZER_PASSWORD || 'Organizador2026!';
// Caso borde del dataset: evento E4, zona "General", 500 de aforo, 50 restantes.
const SEED_EVENT_CODE = __ENV.SEED_EVENT_CODE || 'E4';
const SEED_ZONE_NAME = __ENV.SEED_ZONE_NAME || 'General';
const RESULTS_DIR = __ENV.RESULTS_DIR || '/loadtest/results';

const reserveTime = new Trend('reserve_duration', true);
const payTime = new Trend('pay_duration', true);
const sold = new Counter('tickets_sold');
const soldOut = new Counter('sold_out_409');
const serverErrors = new Counter('server_errors_5xx');
const unexpected = new Counter('unexpected_responses');

export const options = {
  setupTimeout: '180s',
  scenarios: {
    race: { executor: 'per-vu-iterations', vus: BUYERS, iterations: 1, maxDuration: '120s' },
  },
  thresholds: {
    tickets_sold: [`count==${TICKETS}`],
    server_errors_5xx: ['count==0'],
    unexpected_responses: ['count==0'],
  },
  summaryTrendStats: ['min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

const json = (body) => JSON.stringify(body);
const headers = (token, extra = {}) => ({ headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...extra } });
const uuid = () => 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
  const r = (Math.random() * 16) | 0;
  return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
});

export function setup() {
  const org = http.post(`${API}/auth/login`, json({ email: ORGANIZER_EMAIL, password: ORGANIZER_PASSWORD }), { headers: { 'Content-Type': 'application/json' } });
  if (org.status !== 200) throw new Error(`login organizador: ${org.status} ${org.body}`);
  const orgToken = org.json('accessToken');

  const tokens = registerBuyers();

  // TARGET=seed: la zona del dataset con las últimas 50 (E4 "Rock en el Casco", General,
  // 450 de 500 vendidas). Solo sirve una vez por base limpia: después queda agotada.
  if (__ENV.TARGET === 'seed') {
    const list = http.get(`${API}/admin/events`, headers(orgToken)).json('items');
    const ev = list.find((e) => e.code === SEED_EVENT_CODE);
    if (!ev) throw new Error(`no existe el evento ${SEED_EVENT_CODE} del dataset`);
    const pub = http.get(`${API}/events/${ev.id}`).json();
    const zone = pub.zones.find((z) => z.name === SEED_ZONE_NAME);
    if (!zone || !zone.currentPhase) throw new Error(`la zona ${SEED_ZONE_NAME} no está en venta`);
    if (zone.available !== TICKETS) throw new Error(`la zona tiene ${zone.available} disponibles y se esperaban ${TICKETS}; reinicia con "docker compose down -v"`);
    return { eventId: ev.id, zoneId: zone.id, priceCents: zone.currentPhase.priceCents, orgToken, tokens };
  }

  // Por defecto: evento NUEVO en cada corrida con exactamente TICKETS entradas: reproducible.
  const now = Date.now();
  const day = 86400000;
  const ev = http.post(
    `${API}/admin/events`,
    json({
      name: `Carrera por el último cupo ${new Date().toISOString()}`,
      venue: 'Prueba de carga',
      startsAt: new Date(now + 10 * day).toISOString(),
      endsAt: new Date(now + 10 * day + 4 * 3600000).toISOString(),
      refundDeadline: new Date(now + 9 * day).toISOString(),
      maxTicketsPerUser: 4,
      zones: [{ name: 'General', capacity: TICKETS, phases: [{ kind: 'general', priceCents: 2500, startsAt: new Date(now - day).toISOString(), endsAt: new Date(now + 9 * day).toISOString() }] }],
      gates: [{ name: 'Puerta Única' }],
    }),
    headers(orgToken),
  );
  if (ev.status !== 201) throw new Error(`crear evento: ${ev.status} ${ev.body}`);
  return { eventId: ev.json('id'), zoneId: ev.json('zones.0.id'), priceCents: 2500, orgToken, tokens };
}

// Registra compradores NUEVOS antes de la carrera (en lotes paralelos), así la medición es
// solo reservar + pagar, ninguna cuenta del dataset se toca (algunas ya están en su límite
// por evento) y se puede repetir la corrida sin esperar al rate limit de login.
function registerBuyers() {
  const run = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
  const tokens = [];
  for (let start = 1; start <= BUYERS; start += 20) {
    const reqs = [];
    for (let n = start; n < start + 20 && n <= BUYERS; n++) {
      const body = { email: `k6-${run}-${n}@carga.test`, password: `Carga-${run}-${n}`, fullName: `Comprador de carga ${n}` };
      reqs.push(['POST', `${API}/auth/register`, json(body), { headers: { 'Content-Type': 'application/json' } }]);
    }
    for (const r of http.batch(reqs)) {
      if (r.status !== 201) throw new Error(`registro comprador: ${r.status} ${r.body}`);
      tokens.push(r.json('accessToken'));
    }
  }
  return tokens;
}

export default function (data) {
  const token = data.tokens[exec.vu.idInTest - 1];
  const r = http.post(`${API}/reservations`, json({ zoneId: data.zoneId, quantity: 1 }), headers(token, { 'Idempotency-Key': uuid() }));
  reserveTime.add(r.timings.duration);
  if (r.status >= 500) serverErrors.add(1);
  if (r.status === 409 && r.json('error.code') === 'SOLD_OUT') {
    soldOut.add(1);
    return;
  }
  if (!check(r, { 'reserva 201 o 409 SOLD_OUT': (x) => x.status === 201 })) {
    unexpected.add(1);
    return;
  }
  const p = http.post(`${API}/reservations/${r.json('reservation.id')}/pay`, json({ paymentToken: 'tok_visa', amountCents: 1 }), headers(token, { 'Idempotency-Key': uuid() }));
  payTime.add(p.timings.duration);
  if (p.status >= 500) serverErrors.add(1);
  if (check(p, { 'pago 201': (x) => x.status === 201, 'cobra el precio del servidor, no el enviado': (x) => x.json('payment.amountCents') === data.priceCents })) {
    sold.add(p.json('tickets').length);
  } else {
    unexpected.add(1);
  }
}

export function teardown(data) {
  const s = http.get(`${API}/admin/events/${data.eventId}/sales`, headers(data.orgToken));
  const z = s.json('zones').find((x) => x.id === data.zoneId);
  console.log(`RESULTADO EN BASE DE DATOS -> aforo=${z.capacity} vendidas=${z.sold} reservadas=${z.reserved} disponibles=${z.available}`);
  // Nunca más vendidas que el aforo, y el aforo completo vendido (sin reservas colgadas).
  check(s, { 'la base registra vendidas == aforo, 0 reservadas, 0 disponibles': () => z.sold === z.capacity && z.reserved === 0 && z.available === 0 });
}

export function handleSummary(data) {
  const m = data.metrics;
  const val = (name, stat) => (m[name] && m[name].values[stat] !== undefined ? m[name].values[stat] : 0);
  const ms = (x) => `${x.toFixed(1)} ms`;
  const report = [
    `# Resultado de la prueba de carga: ${BUYERS} compradores vs ${TICKETS} entradas`,
    '',
    `Fecha: ${new Date().toISOString()}`,
    '',
    '| Métrica | Valor |',
    '|---|---|',
    `| Entradas vendidas | **${val('tickets_sold', 'count')}** (esperado ${TICKETS}) |`,
    `| Respuestas 409 SOLD_OUT | ${val('sold_out_409', 'count')} |`,
    `| Errores 5xx | ${val('server_errors_5xx', 'count')} |`,
    `| Respuestas inesperadas | ${val('unexpected_responses', 'count')} |`,
    `| Reserva p50 / p95 / max | ${ms(val('reserve_duration', 'med'))} / ${ms(val('reserve_duration', 'p(95)'))} / ${ms(val('reserve_duration', 'max'))} |`,
    `| Pago p50 / p95 / max | ${ms(val('pay_duration', 'med'))} / ${ms(val('pay_duration', 'p(95)'))} / ${ms(val('pay_duration', 'max'))} |`,
    `| Checks OK | ${val('checks', 'passes')} de ${val('checks', 'passes') + val('checks', 'fails')} |`,
    '',
  ].join('\n');
  return {
    stdout: `\n${report}\n`,
    [`${RESULTS_DIR}/latest.md`]: report,
    [`${RESULTS_DIR}/latest.json`]: JSON.stringify(data, null, 2),
  };
}
