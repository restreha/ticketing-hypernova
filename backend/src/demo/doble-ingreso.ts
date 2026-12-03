import { randomBytes, randomUUID } from 'node:crypto';
import { ScannerEngine } from '../crypto/scanner-engine';
import { buildRotatingCode, keyPairFromSeed, toBase64Url } from '../crypto/ticket-token';

/**
 * Demostración del INVARIANTE 4 contra el stack en marcha, sin dos teléfonos:
 *
 *   docker compose exec backend node dist/demo/doble-ingreso.js
 *
 * Simula dos puertas del evento E4 ("Rock en el Casco") con el MISMO motor de escaneo
 * que corre en la app (ScannerEngine). Las dos trabajan "en modo avión": cada una decide
 * sola, con lo que descargó al abrir el turno. Ambas aceptan la misma entrada, y al
 * sincronizar el servidor registra un ingreso y abre un incidente double_entry, que se
 * ve en el portal (Incidentes). Con el portal abierto en Accesos, cada paso aparece en vivo.
 *
 * Usa cuentas del dataset oficial: staff1 y staff4 (asignados a E4) y asistente568, que
 * tiene entradas vigentes de E4. Toma la ÚLTIMA entrada vigente de esa persona. Si se
 * corre de nuevo, usa la siguiente, porque la anterior ya quedó usada.
 */
const API = process.env.API_URL ?? `http://localhost:${process.env.PORT ?? 3000}/api/v1`;
const EVENT_CODE = process.env.DEMO_EVENT ?? 'E4';
const HOLDER = process.env.DEMO_HOLDER ?? 'asistente568@correo.test';
const now = () => Math.floor(Date.now() / 1000);
// Pausa entre pasos para verlo con calma en el panel de accesos en vivo (DEMO_PAUSE_MS=0 la quita).
const PAUSE_MS = Number(process.env.DEMO_PAUSE_MS ?? 2000);
const pause = () => new Promise((r) => setTimeout(r, PAUSE_MS));

async function call(method: string, path: string, token?: string, body?: unknown) {
  const r = await fetch(`${API}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json: any = r.status === 204 ? null : await r.json();
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(json)}`);
  return json;
}
const login = async (email: string, password: string) => (await call('POST', '/auth/login', undefined, { email, password })).accessToken as string;

async function openGate(token: string, eventId: string, gate: { id: string; name: string; zoneIds: string[] }, deviceName: string) {
  const { device } = await call('POST', '/scanner/devices', token, { name: deviceName, platform: 'demo' });
  const { shift } = await call('POST', '/scanner/shifts', token, { deviceId: device.id, eventId, gateId: gate.id });
  const m = await call('GET', `/scanner/events/${eventId}/manifest`, token);
  const engine = new ScannerEngine({ eventId, gateId: gate.id, gateZoneIds: gate.zoneIds, issuerKeys: m.issuerKeys, codeMaxAgeSec: m.codeMaxAgeSec });
  let since = 0;
  for (;;) {
    const page = await call('GET', `/scanner/events/${eventId}/revocations?since=${since}&deviceId=${device.id}`, token);
    page.items.forEach((i: any) => engine.applyRevocation(i));
    since = page.nextSince;
    if (!page.hasMore) break;
  }
  const pending: any[] = [];
  return {
    name: gate.name,
    scan(code: string) {
      const d = engine.scan(code, now());
      pending.push({ id: randomUUID(), shiftId: shift.id, ticketId: d.ticketId, ticketVersion: d.version, result: d.result, scannedAt: new Date().toISOString() });
      return d.result;
    },
    async sync() {
      // Igual que la app: sube el lote (pendingCount = lo que queda en el teléfono después)
      // y baja las revocaciones nuevas.
      const r = await call('POST', '/scanner/scans/batch', token, { deviceId: device.id, pendingCount: 0, scans: pending.splice(0) });
      for (;;) {
        const page = await call('GET', `/scanner/events/${eventId}/revocations?since=${since}&deviceId=${device.id}`, token);
        page.items.forEach((i: any) => engine.applyRevocation(i));
        since = page.nextSince;
        if (!page.hasMore) break;
      }
      return r;
    },
    async close() {
      await call('POST', `/scanner/shifts/${shift.id}/end`, token, {});
    },
  };
}

async function main() {
  console.log(`API: ${API}\n`);
  const org = await login('org.istmo@ticketing.test', 'Organizador2026!');
  const event = (await call('GET', '/admin/events', org)).items.find((e: any) => e.code === EVENT_CODE);
  if (!event) throw new Error(`no existe el evento ${EVENT_CODE}`);

  const holder = await login(HOLDER, 'Asistente2026!');
  const mine = (await call('GET', '/me/tickets', holder)).tickets.filter((t: any) => t.event.id === event.id && t.status === 'valid');
  if (!mine.length) throw new Error(`${HOLDER} no tiene entradas vigentes de ${EVENT_CODE}`);
  const ticket = mine[mine.length - 1];
  // El "teléfono" del asistente: genera su clave y liga la entrada (como hace la app).
  const key = keyPairFromSeed(new Uint8Array(randomBytes(32)));
  const cred = await call('POST', `/tickets/${ticket.id}/credential`, holder, { publicKey: toBase64Url(key.publicKey) });
  const code = () => buildRotatingCode({ cert: cred.cert, sig: cred.sig }, key.secretKey, now());
  console.log(`Entrada ${ticket.id} de ${HOLDER} (${event.name}), versión ${cred.version}`);

  const gates = (await call('GET', `/scanner/events/${event.id}/manifest`, org)).gates;
  const a = await openGate(await login('staff1@ticketing.test', 'Staff2026!'), event.id, gates[0], 'Demo puerta A (staff1)');
  const b = await openGate(await login('staff4@ticketing.test', 'Staff2026!'), event.id, gates[1], 'Demo puerta B (staff4)');
  console.log(`Turnos abiertos: ${a.name} con staff1, ${b.name} con staff4. Desde aquí, sin red.\n`);

  console.log(`[sin red] ${a.name}: ${a.scan(code())}`);
  console.log(`[sin red] ${a.name}, otra vez: ${a.scan(code())}   <- la misma puerta lo rechaza sola`);
  console.log(`[sin red] ${b.name}: ${b.scan(code())}   <- la otra puerta no puede saberlo\n`);

  await pause();
  const sa = await a.sync();
  console.log(`[vuelve la red] ${a.name} sube: ${sa.acks.map((x: any) => x.outcome).join(', ')}`);
  await pause();
  const sb = await b.sync();
  console.log(`[vuelve la red] ${b.name} sube: ${sb.acks.map((x: any) => x.outcome).join(', ')}; incidentes creados: ${sb.incidentsCreated}\n`);

  console.log(`Después de sincronizar, ${b.name} ya la rechaza sola: ${b.scan(code())}`);
  await b.sync();
  await a.close();
  await b.close();
  console.log('Turnos cerrados.\n');

  const inc = (await call('GET', `/admin/incidents?eventId=${event.id}&kind=double_entry`, org)).items.find((i: any) => i.ticketId === ticket.id);
  console.log(inc ? `Incidente ${inc.kind} (${inc.severity}) visible en el portal: Incidentes > ${event.name}` : 'No se encontró el incidente (revisa los logs)');
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
