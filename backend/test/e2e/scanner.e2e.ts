import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { auth, bootApp, buy, createEvent, createUsers, ownerQuery, TestUser } from '../helpers';

/** INVARIANTE 4: una entrada entra una sola vez, aunque dos puertas estén offline. */
describe('Escáner: ingreso único y sincronización', () => {
  let app: INestApplication;
  let organizer: TestUser;
  let staffA: TestUser;
  let staffB: TestUser;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    app = await bootApp();
    [organizer] = await createUsers(app, 1, 'organizer', 'org');
    [staffA, staffB] = await createUsers(app, 2, 'staff', 'staff');
  });
  afterAll(() => app.close());

  async function setup() {
    const ev = await createEvent(app, organizer);
    for (const s of [staffA, staffB]) await http().post(`/api/v1/admin/events/${ev.id}/staff`).set(auth(organizer)).send({ email: s.email }).expect(201);
    const devA = (await http().post('/api/v1/scanner/devices').set(auth(staffA)).send({ name: 'Puerta A - tel 1', platform: 'android' }).expect(201)).body.device;
    const devB = (await http().post('/api/v1/scanner/devices').set(auth(staffB)).send({ name: 'Puerta B - tel 2', platform: 'ios' }).expect(201)).body.device;
    const shiftA = (await http().post('/api/v1/scanner/shifts').set(auth(staffA)).send({ deviceId: devA.id, eventId: ev.id, gateId: ev.gates[0].id }).expect(201)).body.shift;
    const shiftB = (await http().post('/api/v1/scanner/shifts').set(auth(staffB)).send({ deviceId: devB.id, eventId: ev.id, gateId: ev.gates[1].id }).expect(201)).body.shift;
    return { ev, devA, devB, shiftA, shiftB };
  }

  const scan = (shiftId: string, ticketId: string, result = 'valid', at = new Date()) => ({
    id: randomUUID(), shiftId, ticketId, ticketVersion: 1, result, scannedAt: at.toISOString(),
  });

  it('dos puertas offline aceptan la misma entrada: al sincronizar hay UN ingreso y un incidente double_entry visible en el portal', async () => {
    const { ev, devA, devB, shiftA, shiftB } = await setup();
    const [buyer] = await createUsers(app, 1);
    const [ticketId] = await buy(app, buyer, ev.zones[0].id);

    // Ambas puertas, sin red, validaron la firma y dejaron pasar la entrada.
    const sA = scan(shiftA.id, ticketId, 'valid', new Date(Date.now() - 5000));
    const sB = scan(shiftB.id, ticketId, 'valid', new Date(Date.now() - 3000));

    const upA = await http().post('/api/v1/scanner/scans/batch').set(auth(staffA)).send({ deviceId: devA.id, scans: [sA] }).expect(200);
    expect(upA.body.acks[0].outcome).toBe('entry');
    const upB = await http().post('/api/v1/scanner/scans/batch').set(auth(staffB)).send({ deviceId: devB.id, scans: [sB] }).expect(200);
    expect(upB.body.acks[0].outcome).toBe('duplicate_entry');
    expect(upB.body.incidentsCreated).toBe(1);

    // El segundo ingreso NO se borra: queda registrado como duplicate_entry.
    const scans = await ownerQuery(`SELECT id, server_outcome FROM scans WHERE ticket_id = $1 ORDER BY received_at`, [ticketId]);
    expect(scans.map((s) => s.server_outcome)).toEqual(['entry', 'duplicate_entry']);

    const inc = await http().get(`/api/v1/admin/incidents?eventId=${ev.id}&kind=double_entry`).set(auth(organizer)).expect(200);
    expect(inc.body.items).toHaveLength(1);
    expect(inc.body.items[0]).toMatchObject({ kind: 'double_entry', severity: 'high', ticketId });
    expect(inc.body.items[0].details.first.scanId).toBe(sA.id);
    expect(inc.body.items[0].details.second.scanId).toBe(sB.id);

    const [t] = await ownerQuery(`SELECT status, used_scan_id FROM tickets WHERE id = $1`, [ticketId]);
    expect(t).toEqual({ status: 'used', used_scan_id: sA.id });
  });

  it('reenviar el mismo lote no duplica ingresos ni incidentes', async () => {
    const { ev, devA, shiftA } = await setup();
    const [buyer] = await createUsers(app, 1);
    const tickets = await buy(app, buyer, ev.zones[0].id, 3);
    const batch = { deviceId: devA.id, pendingCount: 3, scans: tickets.map((t) => scan(shiftA.id, t)) };
    const first = await http().post('/api/v1/scanner/scans/batch').set(auth(staffA)).send(batch).expect(200);
    expect(first.body.accepted).toBe(3);
    const again = await http().post('/api/v1/scanner/scans/batch').set(auth(staffA)).send(batch).expect(200);
    expect(again.body.accepted).toBe(0);
    expect(again.body.duplicatesIgnored).toBe(3);
    expect(again.body.acks.map((a: any) => a.outcome)).toEqual(['entry', 'entry', 'entry']);
    const [{ n }] = await ownerQuery(`SELECT count(*)::int AS n FROM scans WHERE ticket_id = ANY($1::uuid[])`, [tickets]);
    expect(n).toBe(3);
    const [{ i }] = await ownerQuery(`SELECT count(*)::int AS i FROM incidents WHERE event_id = $1`, [ev.id]);
    expect(i).toBe(0);
  });

  it('las revocaciones incrementales incluyen ingresos (used) y reembolsos (revoked)', async () => {
    const { ev, devA, shiftA } = await setup();
    const [buyer] = await createUsers(app, 1);
    const [t1, t2] = await buy(app, buyer, ev.zones[0].id, 2);
    const base = await http().get(`/api/v1/scanner/events/${ev.id}/revocations?since=0`).set(auth(staffA)).expect(200);
    const since = base.body.nextSince;
    await http().post('/api/v1/scanner/scans/batch').set(auth(staffA)).send({ deviceId: devA.id, scans: [scan(shiftA.id, t1)] }).expect(200);
    await http().post(`/api/v1/admin/tickets/${t2}/refund`).set(auth(organizer)).send({ reason: 'cliente pidió devolución' }).expect(200);
    const delta = await http().get(`/api/v1/scanner/events/${ev.id}/revocations?since=${since}&deviceId=${devA.id}`).set(auth(staffA)).expect(200);
    expect(delta.body.items.map((i: any) => [i.ticketId, i.kind])).toEqual([[t1, 'used'], [t2, 'revoked']]);
    const [d] = await ownerQuery(`SELECT last_sync_at, last_revocation_seq FROM devices WHERE id = $1`, [devA.id]);
    expect(d.last_sync_at).not.toBeNull();
    expect(Number(d.last_revocation_seq)).toBe(delta.body.nextSince);
  });

  it('un escáner sin la revocación que deja pasar una entrada reembolsada genera incidente entry_after_revocation', async () => {
    const { ev, devA, shiftA } = await setup();
    const [buyer] = await createUsers(app, 1);
    const [t] = await buy(app, buyer, ev.zones[0].id);
    await http().post(`/api/v1/admin/tickets/${t}/refund`).set(auth(organizer)).send({ reason: 'prueba' }).expect(200);
    const up = await http().post('/api/v1/scanner/scans/batch').set(auth(staffA)).send({ deviceId: devA.id, scans: [scan(shiftA.id, t)] }).expect(200);
    expect(up.body.acks[0].outcome).toBe('entry_after_revocation');
    const inc = await http().get(`/api/v1/admin/incidents?eventId=${ev.id}`).set(auth(organizer)).expect(200);
    expect(inc.body.items[0].kind).toBe('entry_after_revocation');
  });

  it('firma inválida reportada por el escáner => incidente invalid_signature', async () => {
    const { ev, devA, shiftA } = await setup();
    const up = await http()
      .post('/api/v1/scanner/scans/batch')
      .set(auth(staffA))
      .send({ deviceId: devA.id, scans: [{ id: randomUUID(), shiftId: shiftA.id, result: 'invalid_signature', scannedAt: new Date().toISOString() }] })
      .expect(200);
    expect(up.body.incidentsCreated).toBe(1);
    const inc = await http().get(`/api/v1/admin/incidents?eventId=${ev.id}&kind=invalid_signature`).set(auth(organizer)).expect(200);
    expect(inc.body.items).toHaveLength(1);
  });

  it('staff no asignado al evento no puede abrir turno ni bajar el manifiesto', async () => {
    const ev = await createEvent(app, organizer);
    const [outsider] = await createUsers(app, 1, 'staff', 'outsider');
    const dev = (await http().post('/api/v1/scanner/devices').set(auth(outsider)).send({ name: 'x' }).expect(201)).body.device;
    await http().get(`/api/v1/scanner/events/${ev.id}/manifest`).set(auth(outsider)).expect(404);
    await http().post('/api/v1/scanner/shifts').set(auth(outsider)).send({ deviceId: dev.id, eventId: ev.id, gateId: ev.gates[0].id }).expect(404);
  });

  it('el reporte de accesos muestra ingresos por puerta, aforo dentro y dispositivos', async () => {
    const { ev, devA, devB, shiftA, shiftB } = await setup();
    const [buyer] = await createUsers(app, 1);
    const ts = await buy(app, buyer, ev.zones[0].id, 3);
    await http().post('/api/v1/scanner/scans/batch').set(auth(staffA)).send({ deviceId: devA.id, scans: [scan(shiftA.id, ts[0]), scan(shiftA.id, ts[1])] }).expect(200);
    await http().post('/api/v1/scanner/scans/batch').set(auth(staffB)).send({ deviceId: devB.id, scans: [scan(shiftB.id, ts[2])] }).expect(200);
    const rep = await http().get(`/api/v1/admin/events/${ev.id}/access`).set(auth(organizer)).expect(200);
    expect(rep.body.inside).toBe(3);
    expect(rep.body.byGate.map((g: any) => g.entries).sort()).toEqual([1, 2]);
    expect(rep.body.devices).toHaveLength(2);
    expect(rep.body.byHour.reduce((a: number, h: any) => a + h.entries, 0)).toBe(3);
  });
});
