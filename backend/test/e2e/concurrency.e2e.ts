import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { auth, bootApp, createEvent, createUsers, key, ownerQuery, TestUser } from '../helpers';

/**
 * INVARIANTE 1 bajo concurrencia real: 200 compradores con sesiones distintas atacan a la
 * vez las últimas 50 entradas. Debe haber exactamente 50 vendidas y 150 respuestas 409.
 */
describe('Invariante 1: nunca se vende más que el aforo', () => {
  let app: INestApplication;
  let organizer: TestUser;

  beforeAll(async () => {
    app = await bootApp();
    [organizer] = await createUsers(app, 1, 'organizer', 'org');
  });
  afterAll(() => app.close());

  it('200 compradores concurrentes por 50 entradas => exactamente 50 vendidas', async () => {
    const ev = await createEvent(app, organizer, { capacity: 50 });
    const zoneId = ev.zones[0].id;
    const buyers = await createUsers(app, 200, 'attendee', 'race');
    const server = app.getHttpServer();

    const results = await Promise.all(
      buyers.map(async (b) => {
        const r = await request(server).post('/api/v1/reservations').set(auth(b)).set('Idempotency-Key', key()).send({ zoneId, quantity: 1 });
        if (r.status !== 201) return { reserve: r.status, code: r.body.error?.code };
        const p = await request(server).post(`/api/v1/reservations/${r.body.reservation.id}/pay`).set(auth(b)).set('Idempotency-Key', key()).send({});
        return { reserve: r.status, pay: p.status };
      }),
    );

    const reserved = results.filter((r) => r.reserve === 201).length;
    const paid = results.filter((r) => r.pay === 201).length;
    const soldOut = results.filter((r) => r.reserve === 409 && r.code === 'SOLD_OUT').length;
    expect(reserved).toBe(50);
    expect(paid).toBe(50);
    expect(soldOut).toBe(150);
    expect(results.some((r) => r.reserve === 500 || r.pay === 500)).toBe(false);

    const [zone] = await ownerQuery(`SELECT capacity, sold, reserved FROM zones WHERE id = $1`, [zoneId]);
    expect(zone).toEqual({ capacity: 50, sold: 50, reserved: 0 });
    const [{ n }] = await ownerQuery(`SELECT count(*)::int AS n FROM tickets WHERE zone_id = $1`, [zoneId]);
    expect(n).toBe(50);
  });

  it('el límite por cuenta se respeta con 10 reservas simultáneas del mismo usuario', async () => {
    const ev = await createEvent(app, organizer, { capacity: 100, maxPerUser: 4 });
    const [u] = await createUsers(app, 1, 'attendee', 'greedy');
    const server = app.getHttpServer();
    const res = await Promise.all(
      Array.from({ length: 10 }, () => request(server).post('/api/v1/reservations').set(auth(u)).set('Idempotency-Key', key()).send({ zoneId: ev.zones[0].id, quantity: 1 })),
    );
    expect(res.filter((r) => r.status === 201)).toHaveLength(4);
    expect(res.filter((r) => r.status === 409 && r.body.error.code === 'TICKET_LIMIT_REACHED')).toHaveLength(6);
    const [zone] = await ownerQuery(`SELECT reserved FROM zones WHERE id = $1`, [ev.zones[0].id]);
    expect(zone.reserved).toBe(4);
  });

  it('la base de datos rechaza cualquier escritura que sobrevenda (CHECK como última barrera)', async () => {
    const ev = await createEvent(app, organizer, { capacity: 5 });
    await expect(ownerQuery(`UPDATE zones SET sold = 6 WHERE id = $1`, [ev.zones[0].id])).rejects.toThrow(/zone_capacity_not_exceeded/);
  });
});
