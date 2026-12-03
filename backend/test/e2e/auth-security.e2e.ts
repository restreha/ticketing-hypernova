import { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import request from 'supertest';
import { APP_URL, auth, bootApp, buy, createEvent, createUsers, key, ownerQuery, TestUser } from '../helpers';

describe('Autenticación, roles, permisos por organizador, rate limiting y auditoría', () => {
  let app: INestApplication;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    app = await bootApp({ RATE_LIMIT_AUTH_PER_MIN: '5', RATE_LIMIT_PURCHASE_PER_MIN: '8' });
  });
  afterAll(() => app.close());

  it('registro, login, refresh con rotación y logout que invalida de verdad', async () => {
    const email = `nuevo-${Date.now()}@test.local`;
    const reg = await http().post('/api/v1/auth/register').send({ email, password: 'Contraseña#Segura1', fullName: 'Nuevo Usuario' });
    expect(reg.status).toBe(201);
    expect(reg.body.user.role).toBe('attendee');
    const me = await http().get('/api/v1/auth/me').set('Authorization', `Bearer ${reg.body.accessToken}`).expect(200);
    expect(me.body.email).toBe(email);

    const r1 = await http().post('/api/v1/auth/refresh').send({ refreshToken: reg.body.refreshToken }).expect(200);
    expect(r1.body.refreshToken).not.toBe(reg.body.refreshToken);

    await http().post('/api/v1/auth/logout').set('Authorization', `Bearer ${r1.body.accessToken}`).expect(204);
    // El access token aún no expiró, pero la sesión está revocada.
    await http().get('/api/v1/auth/me').set('Authorization', `Bearer ${r1.body.accessToken}`).expect(401);
    await http().post('/api/v1/auth/refresh').send({ refreshToken: r1.body.refreshToken }).expect(401);
  });

  it('reusar un refresh token ya rotado revoca la sesión completa', async () => {
    const [u] = await createUsers(app, 1);
    const r1 = await http().post('/api/v1/auth/refresh').send({ refreshToken: u.refreshToken }).expect(200);
    const reuse = await http().post('/api/v1/auth/refresh').send({ refreshToken: u.refreshToken });
    expect(reuse.status).toBe(401);
    // El token "legítimo" emitido en r1 también deja de servir.
    await http().get('/api/v1/auth/me').set('Authorization', `Bearer ${r1.body.accessToken}`).expect(401);
    await http().post('/api/v1/auth/refresh').send({ refreshToken: r1.body.refreshToken }).expect(401);
  });

  it('roles verificados en el servidor: un asistente no entra al portal ni al escáner', async () => {
    const [u] = await createUsers(app, 1);
    const a = await http().get('/api/v1/admin/events').set(auth(u));
    expect(a.status).toBe(403);
    expect(a.body.error.code).toBe('FORBIDDEN');
    await http().post('/api/v1/scanner/devices').set(auth(u)).send({ name: 'x' }).expect(403);
    await http().get('/api/v1/admin/events').expect(401);
  });

  it('organizador ajeno: no puede ver, modificar, reembolsar ni ver ventas del evento de otro', async () => {
    const [owner, other] = await createUsers(app, 2, 'organizer', 'orgx');
    const ev = await createEvent(app, owner);
    const attempts = await Promise.all([
      http().get(`/api/v1/admin/events/${ev.id}`).set(auth(other)),
      http().patch(`/api/v1/admin/events/${ev.id}`).set(auth(other)).send({ name: 'hackeado' }),
      http().post(`/api/v1/admin/events/${ev.id}/zones`).set(auth(other)).send({ name: 'Extra', capacity: 10 }),
      http().patch(`/api/v1/admin/zones/${ev.zones[0].id}`).set(auth(other)).send({ capacity: 99999 }),
      http().get(`/api/v1/admin/events/${ev.id}/sales`).set(auth(other)),
      http().get(`/api/v1/admin/events/${ev.id}/tickets`).set(auth(other)),
    ]);
    for (const r of attempts) {
      expect(r.status).toBe(404);
      expect(r.body.error.code).toBe('NOT_FOUND');
    }
    const [e] = await ownerQuery(`SELECT name FROM events WHERE id = $1`, [ev.id]);
    expect(e.name).not.toBe('hackeado');
    const list = await http().get('/api/v1/admin/events').set(auth(other)).expect(200);
    expect(list.body.items.map((x: any) => x.id)).not.toContain(ev.id);
    // El dueño sí puede.
    await http().patch(`/api/v1/admin/events/${ev.id}`).set(auth(owner)).send({ name: 'Renombrado' }).expect(200);
  });

  it('reducir el aforo por debajo de lo vendido responde 409, no 500', async () => {
    const [owner] = await createUsers(app, 1, 'organizer', 'orgc');
    const [buyer] = await createUsers(app, 1);
    const ev = await createEvent(app, owner, { capacity: 10 });
    await http().post('/api/v1/reservations').set(auth(buyer)).set('Idempotency-Key', key()).send({ zoneId: ev.zones[0].id, quantity: 3 }).expect(201);
    const r = await http().patch(`/api/v1/admin/zones/${ev.zones[0].id}`).set(auth(owner)).send({ capacity: 2 });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('CAPACITY_BELOW_SOLD');
  });

  it('errores con forma consistente y requestId de correlación', async () => {
    const r = await http().post('/api/v1/auth/register').set('X-Request-Id', 'req-prueba-123').send({ email: 'no-es-email', password: 'x' });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ error: { code: 'VALIDATION_FAILED' }, requestId: 'req-prueba-123' });
    expect(r.headers['x-request-id']).toBe('req-prueba-123');
  });

  it('rate limiting en login (por cuenta e IP) y en compra (por usuario)', async () => {
    const [u] = await createUsers(app, 1, 'attendee', 'rl');
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) codes.push((await http().post('/api/v1/auth/login').send({ email: u.email, password: 'incorrecta' })).status);
    expect(codes.filter((c) => c === 401).length).toBe(4); // createUsers ya consumió 1 intento de esta cuenta
    expect(codes.slice(-2)).toEqual([429, 429]);

    const [owner] = await createUsers(app, 1, 'organizer', 'orgrl');
    const ev = await createEvent(app, owner, { capacity: 100, maxPerUser: 50 });
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) {
      statuses.push((await http().post('/api/v1/reservations').set(auth(u)).set('Idempotency-Key', key()).send({ zoneId: ev.zones[0].id, quantity: 1 })).status);
    }
    expect(statuses.filter((s) => s === 429).length).toBe(2);
  });

  it('auditoría: las acciones administrativas quedan registradas y el rol de la app no puede modificarlas', async () => {
    const [owner] = await createUsers(app, 1, 'organizer', 'orga');
    const ev = await createEvent(app, owner);
    const log = await http().get(`/api/v1/admin/audit?eventId=${ev.id}`).set(auth(owner)).expect(200);
    expect(log.body.items[0]).toMatchObject({ action: 'event.create', actor: { id: owner.id } });

    const c = new Client({ connectionString: APP_URL });
    await c.connect();
    try {
      await expect(c.query(`UPDATE audit_log SET action = 'x'`)).rejects.toThrow(/permission denied|solo inserción/);
      await expect(c.query(`DELETE FROM audit_log`)).rejects.toThrow(/permission denied|solo inserción/);
    } finally {
      await c.end();
    }
    // Ni siquiera el dueño del esquema puede: lo impide el trigger.
    await expect(ownerQuery(`DELETE FROM audit_log`)).rejects.toThrow(/solo inserción/);
  });
  it('portal: búsqueda de entradas por nombre/email (trigramas), por id, con comodines escapados y solo en eventos propios', async () => {
    const [owner, other] = await createUsers(app, 2, 'organizer', 'orgq');
    const [ana, beto] = await createUsers(app, 2, 'attendee', 'busq');
    await ownerQuery(`UPDATE users SET full_name = 'Ana Pérez_Ruiz' WHERE id = $1`, [ana.id]);
    const ev = await createEvent(app, owner);
    const [anaTicket] = await buy(app, ana, ev.zones[0].id);
    await buy(app, beto, ev.zones[0].id);
    const search = (q: string, who = owner) => http().get(`/api/v1/admin/events/${ev.id}/tickets`).query({ q }).set(auth(who));

    const byName = await search('pérez').expect(200);
    expect(byName.body.items.map((t: any) => t.id)).toEqual([anaTicket]);
    const byEmail = await search(beto.email.slice(0, 12)).expect(200);
    expect(byEmail.body.items).toHaveLength(1);
    expect(byEmail.body.items[0].owner.email).toBe(beto.email);
    // '_' y '%' se buscan literalmente, no como comodines de LIKE.
    expect((await search('z_r').expect(200)).body.items).toHaveLength(1);
    expect((await search('%').expect(200)).body.items).toHaveLength(0);
    expect((await search(anaTicket).expect(200)).body.items.map((t: any) => t.id)).toEqual([anaTicket]);
    expect((await search('').expect(200)).body.items).toHaveLength(2);
    await search('pérez', other).expect(404);
  });
});
