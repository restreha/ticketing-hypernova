import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { auth, bootApp, buy, createEvent, createUsers, TestUser } from '../helpers';

/** Lee un stream SSE real (fetch con Authorization, igual que el portal) y junta los eventos. */
async function openStream(base: string, path: string, user: TestUser) {
  const ctrl = new AbortController();
  const res = await fetch(`${base}${path}`, { headers: { ...auth(user), Accept: 'text/event-stream' }, signal: ctrl.signal });
  const events: { type: string; data: any }[] = [];
  const waiters: (() => void)[] = [];
  if (res.ok && res.body) {
    void (async () => {
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i: number;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const type = /^event: (.*)$/m.exec(block)?.[1] ?? 'message';
            const data = /^data: (.*)$/m.exec(block)?.[1];
            if (data) events.push({ type, data: JSON.parse(data) });
            waiters.splice(0).forEach((w) => w());
          }
        }
      } catch {
        /* abortado */
      }
    })();
  }
  async function waitFor(pred: (e: { type: string; data: any }) => boolean, ms = 5000) {
    const end = Date.now() + ms;
    for (;;) {
      const hit = events.find(pred);
      if (hit) return hit;
      if (Date.now() > end) throw new Error(`no llegó el evento esperado; recibidos: ${events.map((e) => e.type).join(',')}`);
      await new Promise<void>((r) => {
        waiters.push(r);
        setTimeout(r, 200);
      });
    }
  }
  return { res, events, waitFor, close: () => ctrl.abort() };
}

describe('Panel de accesos en vivo (SSE)', () => {
  let app: INestApplication;
  let base: string;
  let organizer: TestUser;
  let otherOrganizer: TestUser;
  let staff: TestUser;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    app = await bootApp();
    await app.listen(0, '127.0.0.1');
    base = `${await app.getUrl()}/api/v1`.replace('[::1]', '127.0.0.1');
    [organizer, otherOrganizer] = await createUsers(app, 2, 'organizer', 'org');
    [staff] = await createUsers(app, 1, 'staff', 'st');
  });
  afterAll(() => app.close());

  it('envía el estado al conectar y cada escaneo confirmado en cuanto se sincroniza', async () => {
    const ev = await createEvent(app, organizer);
    await http().post(`/api/v1/admin/events/${ev.id}/staff`).set(auth(organizer)).send({ email: staff.email }).expect(201);
    const [buyer] = await createUsers(app, 1);
    const [ticketId] = await buy(app, buyer, ev.zones[0].id);

    const s = await openStream(base, `/admin/events/${ev.id}/access/live`, organizer);
    expect(s.res.status).toBe(200);
    expect(s.res.headers.get('content-type')).toContain('text/event-stream');
    const first = await s.waitFor((e) => e.type === 'snapshot');
    expect(first.data).toMatchObject({ inside: 0, issued: 1 });

    const device = (await http().post('/api/v1/scanner/devices').set(auth(staff)).send({ name: 'tel-live' }).expect(201)).body.device;
    const shift = (await http().post('/api/v1/scanner/shifts').set(auth(staff)).send({ deviceId: device.id, eventId: ev.id, gateId: ev.gates[0].id }).expect(201)).body.shift;
    const scans = [
      { id: randomUUID(), shiftId: shift.id, ticketId, ticketVersion: 1, result: 'valid', scannedAt: new Date().toISOString() },
      { id: randomUUID(), shiftId: shift.id, ticketId, ticketVersion: 1, result: 'valid', scannedAt: new Date(Date.now() + 1000).toISOString() },
    ];
    await http().post('/api/v1/scanner/scans/batch').set(auth(staff)).send({ deviceId: device.id, pendingCount: 0, scans }).expect(200);

    const entry = await s.waitFor((e) => e.type === 'scan' && e.data.outcome === 'entry');
    expect(entry.data).toMatchObject({ eventId: ev.id, gateId: ev.gates[0].id, ticketId, scanId: scans[0].id });
    await s.waitFor((e) => e.type === 'scan' && e.data.outcome === 'duplicate_entry');
    const after = await s.waitFor((e) => e.type === 'snapshot' && e.data.inside === 1);
    expect(after.data.byGate.find((g: any) => g.gateId === ev.gates[0].id)).toMatchObject({ entries: 1, duplicates: 1 });
    s.close();
  });

  it('un escaneo de otro evento no se filtra al stream', async () => {
    const ev = await createEvent(app, organizer);
    const other = await createEvent(app, organizer);
    await http().post(`/api/v1/admin/events/${other.id}/staff`).set(auth(organizer)).send({ email: staff.email }).expect(201);
    const s = await openStream(base, `/admin/events/${ev.id}/access/live`, organizer);
    await s.waitFor((e) => e.type === 'snapshot');
    const device = (await http().post('/api/v1/scanner/devices').set(auth(staff)).send({ name: 'tel-otro' }).expect(201)).body.device;
    const shift = (await http().post('/api/v1/scanner/shifts').set(auth(staff)).send({ deviceId: device.id, eventId: other.id, gateId: other.gates[0].id }).expect(201)).body.shift;
    await http()
      .post('/api/v1/scanner/scans/batch')
      .set(auth(staff))
      .send({ deviceId: device.id, pendingCount: 0, scans: [{ id: randomUUID(), shiftId: shift.id, result: 'invalid_signature', scannedAt: new Date().toISOString() }] })
      .expect(200);
    await new Promise((r) => setTimeout(r, 800));
    expect(s.events.filter((e) => e.type === 'scan')).toHaveLength(0);
    s.close();
  });

  it('un organizador ajeno recibe 404 y sin sesión 401, sin abrir el stream', async () => {
    const ev = await createEvent(app, organizer);
    const s = await openStream(base, `/admin/events/${ev.id}/access/live`, otherOrganizer);
    expect(s.res.status).toBe(404);
    const anon = await fetch(`${base}/admin/events/${ev.id}/access/live`);
    expect(anon.status).toBe(401);
  });
});
