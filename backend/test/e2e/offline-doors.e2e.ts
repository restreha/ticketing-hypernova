import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import nacl from 'tweetnacl';
import request from 'supertest';
import { ScannerEngine } from '../../src/crypto/scanner-engine';
import { buildRotatingCode, toBase64Url } from '../../src/crypto/ticket-token';
import { auth, bootApp, buy, createEvent, createUsers, TestUser } from '../helpers';

/**
 * Recorrido completo con el MISMO motor de decisión que usa la app (shared/scanner-engine.ts):
 * dos teléfonos de staff bajan el manifiesto y las revocaciones, se desconectan, ambos
 * aceptan la misma entrada, y al reconectarse el servidor detecta el doble ingreso.
 */
describe('Dos puertas offline con el motor real del escáner', () => {
  let app: INestApplication;
  let organizer: TestUser;
  let staff1: TestUser;
  let staff2: TestUser;
  const http = () => request(app.getHttpServer());
  const now = () => Math.floor(Date.now() / 1000);

  beforeAll(async () => {
    app = await bootApp();
    [organizer] = await createUsers(app, 1, 'organizer', 'org');
    [staff1, staff2] = await createUsers(app, 2, 'staff', 'st');
  });
  afterAll(() => app.close());

  async function openDoor(staff: TestUser, eventId: string, gateId: string) {
    const device = (await http().post('/api/v1/scanner/devices').set(auth(staff)).send({ name: `tel-${staff.email.slice(0, 6)}` }).expect(201)).body.device;
    const shift = (await http().post('/api/v1/scanner/shifts').set(auth(staff)).send({ deviceId: device.id, eventId, gateId }).expect(201)).body.shift;
    const m = (await http().get(`/api/v1/scanner/events/${eventId}/manifest`).set(auth(staff)).expect(200)).body;
    const gate = m.gates.find((g: any) => g.id === gateId);
    const engine = new ScannerEngine({ eventId, gateId, gateZoneIds: gate.zoneIds, issuerKeys: m.issuerKeys, codeMaxAgeSec: m.codeMaxAgeSec });
    const rev = (await http().get(`/api/v1/scanner/events/${eventId}/revocations?since=0&deviceId=${device.id}`).set(auth(staff)).expect(200)).body;
    rev.items.forEach((i: any) => engine.applyRevocation(i));
    const pending: any[] = [];
    return {
      engine,
      // --- modo avión: solo lógica local ---
      scan(code: string) {
        const d = engine.scan(code, now());
        pending.push({ id: randomUUID(), shiftId: shift.id, ticketId: d.ticketId, ticketVersion: d.version, result: d.result, scannedAt: new Date().toISOString() });
        return d.result;
      },
      // --- vuelve la red ---
      async sync() {
        const up = await http().post('/api/v1/scanner/scans/batch').set(auth(staff)).send({ deviceId: device.id, pendingCount: pending.length, scans: pending }).expect(200);
        pending.length = 0;
        const r = (await http().get(`/api/v1/scanner/events/${eventId}/revocations?since=${rev.nextSince}&deviceId=${device.id}`).set(auth(staff)).expect(200)).body;
        r.items.forEach((i: any) => engine.applyRevocation(i));
        return up.body;
      },
    };
  }

  it('la misma entrada en dos puertas sin red: ambas la aceptan, al sincronizar hay incidente y luego ambas la rechazan', async () => {
    const ev = await createEvent(app, organizer);
    for (const s of [staff1, staff2]) await http().post(`/api/v1/admin/events/${ev.id}/staff`).set(auth(organizer)).send({ email: s.email }).expect(201);
    const [buyer] = await createUsers(app, 1);
    const [ticketId] = await buy(app, buyer, ev.zones[0].id);
    const holder = nacl.sign.keyPair();
    const cred = (await http().post(`/api/v1/tickets/${ticketId}/credential`).set(auth(buyer)).send({ publicKey: toBase64Url(holder.publicKey) }).expect(200)).body;
    const code = () => buildRotatingCode({ cert: cred.cert, sig: cred.sig }, holder.secretKey, now());

    const doorA = await openDoor(staff1, ev.id, ev.gates[0].id);
    const doorB = await openDoor(staff2, ev.id, ev.gates[1].id);

    // Offline: cada puerta solo conoce sus propios ingresos.
    expect(doorA.scan(code())).toBe('valid');
    expect(doorA.scan(code())).toBe('already_used'); // rechazo local sin red
    expect(doorB.scan(code())).toBe('valid'); // la otra puerta no lo sabe todavía

    const syncA = await doorA.sync();
    expect(syncA.acks.map((a: any) => a.outcome)).toEqual(['entry', 'rejected']);
    const syncB = await doorB.sync();
    expect(syncB.acks[0].outcome).toBe('duplicate_entry');
    expect(syncB.incidentsCreated).toBe(1);

    const inc = await http().get(`/api/v1/admin/incidents?eventId=${ev.id}&kind=double_entry`).set(auth(organizer)).expect(200);
    expect(inc.body.items).toHaveLength(1);

    // Tras sincronizar la lista (kind=used), las dos puertas la rechazan localmente.
    expect(doorB.scan(code())).toBe('already_used');
    const doorC = await openDoor(staff1, ev.id, ev.gates[0].id);
    expect(doorC.scan(code())).toBe('already_used');
  });

  it('revocada por transferencia/reembolso deja de entrar en escáneres que sincronizaron; captura vieja => expired_code', async () => {
    const ev = await createEvent(app, organizer);
    await http().post(`/api/v1/admin/events/${ev.id}/staff`).set(auth(organizer)).send({ email: staff1.email }).expect(201);
    const [a, b] = await createUsers(app, 2);
    const [t1, t2] = await buy(app, a, ev.zones[0].id, 2);
    const keyA = nacl.sign.keyPair();
    const c1 = (await http().post(`/api/v1/tickets/${t1}/credential`).set(auth(a)).send({ publicKey: toBase64Url(keyA.publicKey) }).expect(200)).body;
    const c2 = (await http().post(`/api/v1/tickets/${t2}/credential`).set(auth(a)).send({ publicKey: toBase64Url(keyA.publicKey) }).expect(200)).body;
    const oldCode1 = buildRotatingCode({ cert: c1.cert, sig: c1.sig }, keyA.secretKey, now());
    const code2 = buildRotatingCode({ cert: c2.cert, sig: c2.sig }, keyA.secretKey, now());

    // t1 se transfiere a b; t2 se reembolsa.
    const tr = (await http().post(`/api/v1/tickets/${t1}/transfers`).set(auth(a)).send({ toEmail: b.email }).expect(201)).body.transfer;
    await http().post(`/api/v1/transfers/${tr.id}/accept`).set(auth(b)).expect(200);
    await http().post(`/api/v1/tickets/${t2}/refund`).set(auth(a)).set('Idempotency-Key', `k-${randomUUID()}`).expect(200);

    const door = await openDoor(staff1, ev.id, ev.gates[0].id);
    expect(door.scan(oldCode1)).toBe('revoked');
    expect(door.scan(code2)).toBe('revoked');
    const screenshot = buildRotatingCode({ cert: c1.cert, sig: c1.sig }, keyA.secretKey, now() - 60);
    expect(door.scan(screenshot)).toBe('expired_code');

    // El nuevo dueño sí entra.
    const keyB = nacl.sign.keyPair();
    const cb = (await http().post(`/api/v1/tickets/${t1}/credential`).set(auth(b)).send({ publicKey: toBase64Url(keyB.publicKey) }).expect(200)).body;
    expect(door.scan(buildRotatingCode({ cert: cb.cert, sig: cb.sig }, keyB.secretKey, now()))).toBe('valid');
  });

  it('evento o zona equivocados', async () => {
    const ev = await createEvent(app, organizer, { zones: [{ name: 'General', capacity: 10 }, { name: 'VIP', capacity: 10 }] });
    const other = await createEvent(app, organizer);
    await http().post(`/api/v1/admin/events/${ev.id}/staff`).set(auth(organizer)).send({ email: staff1.email }).expect(201);
    const vipOnly = (await http().post(`/api/v1/admin/events/${ev.id}/gates`).set(auth(organizer)).send({ name: 'Solo VIP', zoneIds: [ev.zones.find((z) => z.name === 'VIP')!.id] }).expect(201)).body;
    const vipGate = vipOnly.gates.find((g: any) => g.name === 'Solo VIP');
    const [a] = await createUsers(app, 1);
    const general = ev.zones.find((z) => z.name === 'General')!;
    const [t] = await buy(app, a, general.id);
    const [tOther] = await buy(app, a, other.zones[0].id);
    const k = nacl.sign.keyPair();
    const cred = async (id: string) => (await http().post(`/api/v1/tickets/${id}/credential`).set(auth(a)).send({ publicKey: toBase64Url(k.publicKey) }).expect(200)).body;
    const c = await cred(t);
    const co = await cred(tOther);
    const door = await openDoor(staff1, ev.id, vipGate.id);
    expect(door.scan(buildRotatingCode({ cert: c.cert, sig: c.sig }, k.secretKey, now()))).toBe('wrong_zone');
    expect(door.scan(buildRotatingCode({ cert: co.cert, sig: co.sig }, k.secretKey, now()))).toBe('wrong_event');
    expect(door.scan('no-es-un-codigo')).toBe('malformed');
  });

  it('fluido con miles de escaneos acumulados: con 20.000 revocaciones y 10.000 ingresos locales, cada decisión tarda pocos ms', async () => {
    const ev = await createEvent(app, organizer);
    await http().post(`/api/v1/admin/events/${ev.id}/staff`).set(auth(organizer)).send({ email: staff1.email }).expect(201);
    const door = await openDoor(staff1, ev.id, ev.gates[0].id);
    for (let i = 0; i < 20000; i++) door.engine.applyRevocation({ ticketId: randomUUID(), kind: 'used', minVersion: 1 });
    for (let i = 0; i < 10000; i++) door.engine.markAdmitted(randomUUID());
    const [a] = await createUsers(app, 1);
    const [t] = await buy(app, a, ev.zones[0].id);
    const k = nacl.sign.keyPair();
    const c = (await http().post(`/api/v1/tickets/${t}/credential`).set(auth(a)).send({ publicKey: toBase64Url(k.publicKey) }).expect(200)).body;
    const code = buildRotatingCode({ cert: c.cert, sig: c.sig }, k.secretKey, now());
    for (let i = 0; i < 20; i++) door.engine.evaluate(code, now()); // calentamiento JIT
    const start = Date.now();
    for (let i = 0; i < 200; i++) expect(door.engine.evaluate(code, now()).result).toBe('valid');
    const perScanMs = (Date.now() - start) / 200;
    expect(perScanMs).toBeLessThan(20);
  });
});
