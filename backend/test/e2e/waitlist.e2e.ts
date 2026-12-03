import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PurchasesService } from '../../src/purchases/purchases.service';
import { WaitlistService } from '../../src/purchases/waitlist.service';
import { auth, bootApp, createEvent, createUsers, key, ownerQuery, TestUser } from '../helpers';

/** Lista de espera: FIFO, sin saltarse la cola y sin tocar el invariante de aforo. */
describe('Lista de espera', () => {
  let app: INestApplication;
  let organizer: TestUser;
  let purchases: PurchasesService;
  let waitlist: WaitlistService;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    app = await bootApp();
    purchases = app.get(PurchasesService);
    waitlist = app.get(WaitlistService);
    [organizer] = await createUsers(app, 1, 'organizer', 'org');
  });
  afterAll(() => app.close());

  const reserve = (u: TestUser, zoneId: string, quantity = 1) =>
    http().post('/api/v1/reservations').set(auth(u)).set('Idempotency-Key', key()).send({ zoneId, quantity });
  const join = (u: TestUser, zoneId: string, quantity = 1) => http().post(`/api/v1/zones/${zoneId}/waitlist`).set(auth(u)).send({ quantity });
  const mine = async (u: TestUser) => (await http().get('/api/v1/me/waitlist').set(auth(u)).expect(200)).body.items;
  const zoneRow = async (zoneId: string) => (await ownerQuery(`SELECT capacity, sold, reserved FROM zones WHERE id = $1`, [zoneId]))[0];

  it('con cupo no deja entrar a la cola; agotada sí, con posición; no se puede repetir', async () => {
    const ev = await createEvent(app, organizer, { capacity: 1 });
    const zoneId = ev.zones[0].id;
    const [a, b, c] = await createUsers(app, 3);
    expect((await join(a, zoneId)).body.error.code).toBe('SEATS_AVAILABLE');
    await reserve(a, zoneId).expect(201);
    expect((await join(b, zoneId).expect(201)).body.entry).toMatchObject({ status: 'waiting', position: 1 });
    expect((await join(c, zoneId).expect(201)).body.entry.position).toBe(2);
    expect((await join(b, zoneId)).body.error.code).toBe('ALREADY_WAITING');
    const ev2 = (await http().get(`/api/v1/events/${ev.id}`).expect(200)).body;
    expect(ev2.zones[0].waiting).toBe(2);
  });

  it('el cupo liberado va al primero de la cola; una compra directa no se lo puede ganar', async () => {
    const ev = await createEvent(app, organizer, { capacity: 2 });
    const zoneId = ev.zones[0].id;
    const [a, b, c, intruder] = await createUsers(app, 4);
    const ra = (await reserve(a, zoneId, 2).expect(201)).body.reservation;
    await join(b, zoneId, 1).expect(201);
    await join(c, zoneId, 1).expect(201);

    await http().post(`/api/v1/reservations/${ra.id}/cancel`).set(auth(a)).expect(200);
    // Hay 2 cupos libres, pero hay cola: la compra directa responde SOLD_OUT.
    const direct = await reserve(intruder, zoneId);
    expect(direct.status).toBe(409);
    expect(direct.body.error).toMatchObject({ code: 'SOLD_OUT', details: { waitlist: 2 } });

    expect(await waitlist.promote()).toBe(2);
    const [wb] = await mine(b);
    expect(wb.status).toBe('offered');
    expect(wb.offer).toMatchObject({ status: 'active' });
    // La oferta es una reserva normal: se paga igual que cualquier otra.
    const p = await http().post(`/api/v1/reservations/${wb.offer.reservationId}/pay`).set(auth(b)).set('Idempotency-Key', key()).send({}).expect(201);
    expect(p.body.tickets).toHaveLength(1);
    expect(await zoneRow(zoneId)).toMatchObject({ capacity: 2, sold: 1, reserved: 1 });
    // Sin cola, vuelve a ser una zona normal (agotada).
    expect((await reserve(intruder, zoneId)).body.error.code).toBe('SOLD_OUT');
    expect((await join(intruder, zoneId).expect(201)).body.entry.position).toBe(1);
  });

  it('FIFO estricto: si la cabeza pide más de lo que hay, nadie se le adelanta', async () => {
    const ev = await createEvent(app, organizer, { capacity: 3 });
    const zoneId = ev.zones[0].id;
    const [a, b, c] = await createUsers(app, 3);
    const ra = (await reserve(a, zoneId, 3).expect(201)).body.reservation;
    await join(b, zoneId, 3).expect(201);
    await join(c, zoneId, 1).expect(201);
    await ownerQuery(`UPDATE reservations SET expires_at = now() - interval '1 second' WHERE id = $1`, [ra.id]);
    await purchases.expireDue();
    expect(await waitlist.promote()).toBe(1);
    expect((await mine(b))[0].status).toBe('offered');
    expect((await mine(c))[0]).toMatchObject({ status: 'waiting', position: 1 });
  });

  it('si la oferta vence sin pagar, el cupo pasa al siguiente', async () => {
    const ev = await createEvent(app, organizer, { capacity: 1 });
    const zoneId = ev.zones[0].id;
    const [a, b, c] = await createUsers(app, 3);
    const ra = (await reserve(a, zoneId).expect(201)).body.reservation;
    await join(b, zoneId).expect(201);
    await join(c, zoneId).expect(201);
    await http().post(`/api/v1/reservations/${ra.id}/cancel`).set(auth(a)).expect(200);
    await waitlist.promote();
    const offerB = (await mine(b))[0].offer;
    await ownerQuery(`UPDATE reservations SET expires_at = now() - interval '1 second' WHERE id = $1`, [offerB.reservationId]);
    await purchases.expireDue();
    expect((await mine(b))[0].offer.status).toBe('expired');
    expect(await waitlist.promote()).toBe(1);
    expect((await mine(c))[0].status).toBe('offered');
    expect(await zoneRow(zoneId)).toMatchObject({ sold: 0, reserved: 1 });
  });

  it('quien ya llegó a su límite por cuenta se salta; salir de la cola funciona', async () => {
    const ev = await createEvent(app, organizer, { capacity: 3, maxPerUser: 2 });
    const zoneId = ev.zones[0].id;
    const [a, b, c, d] = await createUsers(app, 4);
    await reserve(b, zoneId, 1).expect(201);
    const ra = (await reserve(a, zoneId, 2).expect(201)).body.reservation;
    await join(b, zoneId, 1).expect(201); // b tiene 1 y pide 1: cabe en su límite al unirse
    await join(c, zoneId, 1).expect(201);
    const dEntry = (await join(d, zoneId, 1).expect(201)).body.entry;
    await http().post(`/api/v1/waitlist/${dEntry.id}/leave`).set(auth(d)).expect(200);
    // b reserva 1 más por otra vía antes de que se libere: ahora está en su límite.
    await ownerQuery(`UPDATE user_event_counters SET held = 2 WHERE user_id = $1`, [b.id]);
    await http().post(`/api/v1/reservations/${ra.id}/cancel`).set(auth(a)).expect(200);
    await waitlist.promote();
    expect((await mine(b))[0]).toMatchObject({ status: 'skipped', skipReason: 'TICKET_LIMIT_REACHED' });
    expect((await mine(c))[0].status).toBe('offered');
    expect((await mine(d))[0].status).toBe('cancelled');
  });

  it('dos barridos a la vez no ofrecen el mismo cupo dos veces', async () => {
    const ev = await createEvent(app, organizer, { capacity: 5 });
    const zoneId = ev.zones[0].id;
    const [a, ...queue] = await createUsers(app, 9);
    const ra = (await reserve(a, zoneId, 5).expect(201)).body.reservation;
    for (const u of queue) await join(u, zoneId, 1).expect(201);
    await http().post(`/api/v1/reservations/${ra.id}/cancel`).set(auth(a)).expect(200);
    const offers = await Promise.all([waitlist.promote(), waitlist.promote(), waitlist.promote()]);
    const total = offers.reduce((x, y) => x + y, 0);
    expect(total).toBe(5);
    const z = await zoneRow(zoneId);
    expect(z.sold + z.reserved).toBe(5);
    const [{ n }] = await ownerQuery(`SELECT count(*)::int AS n FROM waitlist_entries WHERE zone_id = $1 AND status = 'offered'`, [zoneId]);
    expect(n).toBe(5);
  });
});
