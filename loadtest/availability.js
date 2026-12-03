// Disponibilidad bajo tráfico de lectura: 300 usuarios consultan sin pausa el detalle de E4
// (zonas, precio vigente y cupo) durante 30 s, mientras 20 compradores reservan en el mismo
// evento. Mide las lecturas por segundo, si las compras se frenan y cuánto tarda en verse
// una reserva en la cartelera.
//   docker compose --profile loadtest run --rm k6 run /loadtest/availability.js
// Las lecturas van por READ_URL (por defecto nginx, con su micro-caché de 1 s); las compras,
// directo al backend. READ_URL=http://backend:3000/api/v1 mide el backend sin la caché HTTP.
import http from 'k6/http';
import { check } from 'k6';
import { Trend } from 'k6/metrics';

const API = __ENV.API_URL || 'http://localhost:3000/api/v1';
const READ = __ENV.READ_URL || 'http://portal/api/v1';
const lag = new Trend('desfase_visible_ms', true);
const reserveTime = new Trend('reserva_ms', true);

export const options = {
  scenarios: {
    lecturas: { executor: 'constant-vus', vus: 300, duration: '30s', exec: 'read' },
    compras: { executor: 'per-vu-iterations', vus: 20, iterations: 1, exec: 'buy', startTime: '10s' },
  },
  thresholds: {
    'http_req_failed{scenario:lecturas}': ['rate<0.001'],
    'http_req_duration{scenario:lecturas}': ['p(95)<250'],
  },
  summaryTrendStats: ['p(50)', 'p(95)', 'max', 'count'],
};

export function setup() {
  const list = http.get(`${READ}/events?limit=50`).json('items');
  const ev = list.find((e) => e.name === 'Rock en el Casco');
  const zone = ev.zones.find((z) => z.available > 0);
  return { eventId: ev.id, zoneId: zone.id };
}

export function read(data) {
  const r = http.get(`${READ}/events/${data.eventId}`, { tags: { name: 'detalle' } });
  check(r, { '200': (x) => x.status === 200 });
}

export function buy(data) {
  const email = `k6-disp-${Date.now()}-${__VU}@carga.test`;
  const reg = http.post(`${API}/auth/register`, JSON.stringify({ email, password: `Carga-${__VU}-2026!`, fullName: 'Lectura' }), { headers: { 'Content-Type': 'application/json' } });
  const token = reg.json('accessToken');
  const z0 = http.get(`${API}/events/${data.eventId}`).json('zones').find((z) => z.id === data.zoneId);
  const before = z0.sold + z0.reserved;
  const t0 = Date.now();
  const res = http.post(`${API}/reservations`, JSON.stringify({ zoneId: data.zoneId, quantity: 1 }), {
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'Idempotency-Key': `disp-${__VU}-${t0}` },
  });
  reserveTime.add(res.timings.duration);
  // Cuánto tarda la cartelera, vista por READ_URL, en reflejar la reserva. Cota: las dos
  // micro-cachés (nginx 1 s + backend 1 s).
  const t1 = Date.now();
  for (let i = 0; i < 50; i++) {
    const z = http.get(`${READ}/events/${data.eventId}`).json('zones').find((x) => x.id === data.zoneId);
    if (z.sold + z.reserved > before) break;
    http.get(`${READ}/events/${data.eventId}`); // pequeña espera sin sleep
  }
  lag.add(Date.now() - t1);
}
