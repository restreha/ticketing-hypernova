import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { IdempotencyService } from '../../src/common/idempotency.service';
import { auth, bootApp, createEvent, createUsers, key, ownerQuery, TestUser } from '../helpers';

/** INVARIANTE 2: una compra se cobra exactamente una vez; el precio lo decide el servidor. */
describe('Invariante 2: cobro exactamente una vez', () => {
  let app: INestApplication;
  let organizer: TestUser;
  let buyer: TestUser;
  let zoneId: string;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    app = await bootApp();
    [organizer] = await createUsers(app, 1, 'organizer', 'org');
    const ev = await createEvent(app, organizer, { zones: [{ name: 'General', capacity: 100, priceCents: 4550 }], maxPerUser: 10 });
    zoneId = ev.zones[0].id;
  });
  beforeEach(async () => {
    [buyer] = await createUsers(app, 1, 'attendee', 'payer');
  });
  afterAll(() => app.close());

  async function reserve(quantity = 2) {
    const r = await http().post('/api/v1/reservations').set(auth(buyer)).set('Idempotency-Key', key()).send({ zoneId, quantity });
    expect(r.status).toBe(201);
    return r.body.reservation;
  }

  it('doble toque: el mismo pago enviado dos veces a la vez con la misma clave => un cobro, una emisión', async () => {
    const res = await reserve(2);
    const k = key();
    const [a, b] = await Promise.all([
      http().post(`/api/v1/reservations/${res.id}/pay`).set(auth(buyer)).set('Idempotency-Key', k).send({ paymentToken: 'tok_visa' }),
      http().post(`/api/v1/reservations/${res.id}/pay`).set(auth(buyer)).set('Idempotency-Key', k).send({ paymentToken: 'tok_visa' }),
    ]);
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(a.body).toEqual(b.body);
    expect([a.headers['idempotent-replayed'], b.headers['idempotent-replayed']].filter(Boolean)).toEqual(['true']);

    const payments = await ownerQuery(`SELECT * FROM payments WHERE reservation_id = $1`, [res.id]);
    expect(payments).toHaveLength(1);
    const tickets = await ownerQuery(`SELECT * FROM tickets WHERE reservation_id = $1`, [res.id]);
    expect(tickets).toHaveLength(2);
  });

  it('reintento por timeout (respuesta perdida): misma clave más tarde => misma respuesta, sin nuevo cobro', async () => {
    const res = await reserve(1);
    const k = key();
    const first = await http().post(`/api/v1/reservations/${res.id}/pay`).set(auth(buyer)).set('Idempotency-Key', k).send({});
    const retry = await http().post(`/api/v1/reservations/${res.id}/pay`).set(auth(buyer)).set('Idempotency-Key', k).send({});
    expect(retry.status).toBe(first.status);
    expect(retry.body).toEqual(first.body);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    const [{ n }] = await ownerQuery(`SELECT count(*)::int AS n FROM payments WHERE reservation_id = $1`, [res.id]);
    expect(n).toBe(1);
  });

  it('pagar con OTRA clave una reserva ya pagada => 409 ALREADY_PAID y sigue habiendo un solo cobro', async () => {
    const res = await reserve(1);
    await http().post(`/api/v1/reservations/${res.id}/pay`).set(auth(buyer)).set('Idempotency-Key', key()).send({}).expect(201);
    const again = await http().post(`/api/v1/reservations/${res.id}/pay`).set(auth(buyer)).set('Idempotency-Key', key()).send({});
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('ALREADY_PAID');
    const [{ n }] = await ownerQuery(`SELECT count(*)::int AS n FROM payments WHERE reservation_id = $1`, [res.id]);
    expect(n).toBe(1);
  });

  it('la reserva también es idempotente: doble toque en "reservar" crea una sola reserva', async () => {
    const k = key();
    const [a, b] = await Promise.all([
      http().post('/api/v1/reservations').set(auth(buyer)).set('Idempotency-Key', k).send({ zoneId, quantity: 1 }),
      http().post('/api/v1/reservations').set(auth(buyer)).set('Idempotency-Key', k).send({ zoneId, quantity: 1 }),
    ]);
    expect(a.body.reservation.id).toBe(b.body.reservation.id);
    const [{ n }] = await ownerQuery(`SELECT count(*)::int AS n FROM reservations WHERE user_id = $1`, [buyer.id]);
    expect(n).toBe(1);
  });

  it('misma clave con un cuerpo distinto => 422 IDEMPOTENCY_KEY_REUSED', async () => {
    const k = key();
    await http().post('/api/v1/reservations').set(auth(buyer)).set('Idempotency-Key', k).send({ zoneId, quantity: 1 }).expect(201);
    const r = await http().post('/api/v1/reservations').set(auth(buyer)).set('Idempotency-Key', k).send({ zoneId, quantity: 2 });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('sin Idempotency-Key => 400', async () => {
    const r = await http().post('/api/v1/reservations').set(auth(buyer)).send({ zoneId, quantity: 1 });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('precio manipulado: el monto enviado por el cliente se ignora y se cobra el precio real', async () => {
    const r = await http()
      .post('/api/v1/reservations')
      .set(auth(buyer))
      .set('Idempotency-Key', key())
      .send({ zoneId, quantity: 2, amountCents: 1, unitPriceCents: 1, totalCents: 1 });
    expect(r.status).toBe(201);
    expect(r.body.reservation.unitPriceCents).toBe(4550);
    expect(r.body.reservation.totalCents).toBe(9100);
    const p = await http().post(`/api/v1/reservations/${r.body.reservation.id}/pay`).set(auth(buyer)).set('Idempotency-Key', key()).send({ amountCents: 1 });
    expect(p.status).toBe(201);
    expect(p.body.payment.amountCents).toBe(9100);
    const [pay] = await ownerQuery(`SELECT amount_cents FROM payments WHERE id = $1`, [p.body.payment.id]);
    expect(pay.amount_cents).toBe(9100);
  });

  it('pago rechazado => 402, la reserva sigue activa y se puede reintentar con otra tarjeta', async () => {
    const res = await reserve(1);
    const declined = await http().post(`/api/v1/reservations/${res.id}/pay`).set(auth(buyer)).set('Idempotency-Key', key()).send({ paymentToken: 'tok_declined' });
    expect(declined.status).toBe(402);
    expect(declined.body.error.code).toBe('PAYMENT_DECLINED');
    const ok = await http().post(`/api/v1/reservations/${res.id}/pay`).set(auth(buyer)).set('Idempotency-Key', key()).send({ paymentToken: 'tok_visa' });
    expect(ok.status).toBe(201);
    const rows = await ownerQuery(`SELECT status FROM payments WHERE reservation_id = $1 ORDER BY created_at`, [res.id]);
    expect(rows.map((r) => r.status)).toEqual(['failed', 'succeeded']);
  });

  it('la base impide un segundo cobro exitoso de la misma reserva (índice único parcial)', async () => {
    const res = await reserve(1);
    await http().post(`/api/v1/reservations/${res.id}/pay`).set(auth(buyer)).set('Idempotency-Key', key()).send({}).expect(201);
    await expect(
      ownerQuery(`INSERT INTO payments (reservation_id, user_id, amount_cents, status, outcome, provider_ref) VALUES ($1, $2, 1, 'succeeded', 'issued', 'x')`, [res.id, buyer.id]),
    ).rejects.toThrow(/payments_one_charge_per_reservation/);
  });

  it('cancelar una reserva devuelve el cupo y es idempotente', async () => {
    const res = await reserve(3);
    const [before] = await ownerQuery(`SELECT reserved FROM zones WHERE id = $1`, [zoneId]);
    await http().post(`/api/v1/reservations/${res.id}/cancel`).set(auth(buyer)).expect(200);
    await http().post(`/api/v1/reservations/${res.id}/cancel`).set(auth(buyer)).expect(200);
    const [after] = await ownerQuery(`SELECT reserved FROM zones WHERE id = $1`, [zoneId]);
    expect(after.reserved).toBe(before.reserved - 3);
  });
  it('purga de claves viejas: pasada la retención la clave se olvida, pero el segundo cobro sigue siendo imposible', async () => {
    const res = await reserve(1);
    const k = key();
    await http().post(`/api/v1/reservations/${res.id}/pay`).set(auth(buyer)).set('Idempotency-Key', k).send({}).expect(201);
    await ownerQuery(`UPDATE idempotency_keys SET created_at = now() - interval '25 hours' WHERE user_id = $1`, [buyer.id]);
    expect(await app.get(IdempotencyService).purgeOlderThan(24)).toBeGreaterThanOrEqual(2);
    const again = await http().post(`/api/v1/reservations/${res.id}/pay`).set(auth(buyer)).set('Idempotency-Key', k).send({});
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('ALREADY_PAID');
    const [{ n }] = await ownerQuery(`SELECT count(*)::int AS n FROM payments WHERE reservation_id = $1`, [res.id]);
    expect(n).toBe(1);
  });
});
