import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PurchasesService } from '../../src/purchases/purchases.service';
import { auth, bootApp, createEvent, createUsers, key, ownerQuery, TestUser } from '../helpers';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Reserva vencida: el cupo vuelve solo; pago tardío con política explícita. */
describe('Expiración de reservas y pago tardío', () => {
  let app: INestApplication;
  let organizer: TestUser;
  let purchases: PurchasesService;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    app = await bootApp({ RESERVATION_TTL_SEC: '1' });
    purchases = app.get(PurchasesService);
    [organizer] = await createUsers(app, 1, 'organizer', 'org');
  });
  afterAll(() => app.close());

  async function availability(eventId: string) {
    const r = await http().get(`/api/v1/events/${eventId}`).expect(200);
    return r.body.zones[0];
  }

  it('se reserva y no se paga: al vencer, el job libera el cupo', async () => {
    const ev = await createEvent(app, organizer, { capacity: 1 });
    const [a] = await createUsers(app, 1);
    await http().post('/api/v1/reservations').set(auth(a)).set('Idempotency-Key', key()).send({ zoneId: ev.zones[0].id, quantity: 1 }).expect(201);
    expect((await availability(ev.id)).available).toBe(0);
    await sleep(1200);
    const released = await purchases.expireDue();
    expect(released).toBeGreaterThanOrEqual(1);
    const z = await availability(ev.id);
    expect(z.available).toBe(1);
    expect(z.reserved).toBe(0);
    const [c] = await ownerQuery(`SELECT held FROM user_event_counters WHERE user_id = $1`, [a.id]);
    expect(c.held).toBe(0);
  });

  it('si el job no corrió (p. ej. reinicio), reservar barre las vencidas y no da falso agotado', async () => {
    const ev = await createEvent(app, organizer, { capacity: 1 });
    const [a, b] = await createUsers(app, 2);
    await http().post('/api/v1/reservations').set(auth(a)).set('Idempotency-Key', key()).send({ zoneId: ev.zones[0].id, quantity: 1 }).expect(201);
    await sleep(1200);
    // Sin llamar al job: el siguiente comprador debe obtener el cupo.
    const r = await http().post('/api/v1/reservations').set(auth(b)).set('Idempotency-Key', key()).send({ zoneId: ev.zones[0].id, quantity: 1 });
    expect(r.status).toBe(201);
  });

  it('pago tardío con la reserva aún retenida (job no corrió) => se emite (issued_late)', async () => {
    const ev = await createEvent(app, organizer, { capacity: 1 });
    const [a] = await createUsers(app, 1);
    const r = await http().post('/api/v1/reservations').set(auth(a)).set('Idempotency-Key', key()).send({ zoneId: ev.zones[0].id, quantity: 1 }).expect(201);
    await sleep(1200);
    const p = await http().post(`/api/v1/reservations/${r.body.reservation.id}/pay`).set(auth(a)).set('Idempotency-Key', key()).send({});
    expect(p.status).toBe(201);
    expect(p.body.payment.outcome).toBe('issued_late');
  });

  it('pago tardío con la reserva liberada pero con cupo disponible => se re-toma el cupo y se emite', async () => {
    const ev = await createEvent(app, organizer, { capacity: 5 });
    const [a] = await createUsers(app, 1);
    const r = await http().post('/api/v1/reservations').set(auth(a)).set('Idempotency-Key', key()).send({ zoneId: ev.zones[0].id, quantity: 2 }).expect(201);
    await sleep(1200);
    await purchases.expireDue();
    const p = await http().post(`/api/v1/reservations/${r.body.reservation.id}/pay`).set(auth(a)).set('Idempotency-Key', key()).send({});
    expect(p.status).toBe(201);
    expect(p.body.payment.outcome).toBe('issued_late');
    const [z] = await ownerQuery(`SELECT sold, reserved FROM zones WHERE id = $1`, [ev.zones[0].id]);
    expect(z).toEqual({ sold: 2, reserved: 0 });
  });

  it('pago tardío sin cupo => se cobra y se reembolsa automáticamente (409 explícito), sin entradas', async () => {
    const ev = await createEvent(app, organizer, { capacity: 1 });
    const [a, b] = await createUsers(app, 2);
    const r = await http().post('/api/v1/reservations').set(auth(a)).set('Idempotency-Key', key()).send({ zoneId: ev.zones[0].id, quantity: 1 }).expect(201);
    await sleep(1200);
    await purchases.expireDue();
    // Otro comprador toma el único cupo.
    const rb = await http().post('/api/v1/reservations').set(auth(b)).set('Idempotency-Key', key()).send({ zoneId: ev.zones[0].id, quantity: 1 }).expect(201);
    await http().post(`/api/v1/reservations/${rb.body.reservation.id}/pay`).set(auth(b)).set('Idempotency-Key', key()).send({}).expect(201);

    const k = key();
    const late = await http().post(`/api/v1/reservations/${r.body.reservation.id}/pay`).set(auth(a)).set('Idempotency-Key', k).send({});
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('RESERVATION_EXPIRED_REFUNDED');
    const [pay] = await ownerQuery(`SELECT status, outcome, amount_cents, refunded_cents FROM payments WHERE reservation_id = $1`, [r.body.reservation.id]);
    expect(pay).toEqual({ status: 'refunded', outcome: 'refunded_late', amount_cents: 2500, refunded_cents: 2500 });
    const tickets = await ownerQuery(`SELECT 1 FROM tickets WHERE reservation_id = $1`, [r.body.reservation.id]);
    expect(tickets).toHaveLength(0);
    // Reintento con la misma clave: misma respuesta, sin un segundo cobro.
    const again = await http().post(`/api/v1/reservations/${r.body.reservation.id}/pay`).set(auth(a)).set('Idempotency-Key', k).send({});
    expect(again.status).toBe(409);
    expect(again.headers['idempotent-replayed']).toBe('true');
    const [{ n }] = await ownerQuery(`SELECT count(*)::int AS n FROM payments WHERE reservation_id = $1`, [r.body.reservation.id]);
    expect(n).toBe(1);
    const [z] = await ownerQuery(`SELECT sold, reserved, capacity FROM zones WHERE id = $1`, [ev.zones[0].id]);
    expect(z).toEqual({ sold: 1, reserved: 0, capacity: 1 });
  });
});
