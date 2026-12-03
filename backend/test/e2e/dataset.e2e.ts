import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { runSeed, sid } from '../../src/seed/seed';
import { auth, bootApp, createUsers, key, login, OWNER_URL, ownerQuery } from '../helpers';

/**
 * Dataset oficial (data/datos-prueba-ticketing.json): se importa con la misma semilla que
 * usa docker compose y se comprueba, por la API, cada caso de meta.casos_borde.
 */
const FILE = join(__dirname, '../../../data/datos-prueba-ticketing.json');
const data = JSON.parse(readFileSync(FILE, 'utf8'));
const edge = data.meta.casos_borde;
const asistente = (id: number) => data.asistentes.find((a: any) => a.id === id);
const PASSWORD = { asistente: 'Asistente2026!', organizador: 'Organizador2026!', staff: 'Staff2026!', admin: 'Admin2026!' };

describe('Dataset oficial: importación y casos borde', () => {
  let app: INestApplication;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    app = await bootApp();
    await runSeed(OWNER_URL, FILE, () => undefined);
  });
  afterAll(() => app.close());

  it('importa todo y los conteos coinciden con meta.conteos', async () => {
    const c = data.meta.conteos;
    const [r] = await ownerQuery(`
      SELECT (SELECT count(*) FROM users WHERE email LIKE '%@ticketing.test' OR email LIKE '%@correo.test')::int AS users,
             (SELECT count(*) FROM users WHERE role = 'attendee' AND email LIKE '%@correo.test')::int AS attendees,
             (SELECT count(*) FROM users WHERE role = 'staff' AND organizer_id IS NOT NULL AND email LIKE '%@ticketing.test')::int AS staff,
             (SELECT count(*) FROM events WHERE external_ref LIKE 'E%')::int AS events,
             (SELECT count(*) FROM tickets WHERE external_ref IS NOT NULL)::int AS tickets,
             (SELECT count(*) FROM scans WHERE event_id IN (SELECT id FROM events WHERE external_ref LIKE 'E%'))::int AS scans,
             (SELECT count(*) FROM ticket_transfers t JOIN tickets k ON k.id = t.ticket_id WHERE k.external_ref IS NOT NULL)::int AS transfers,
             (SELECT count(*) FROM gates g JOIN events e ON e.id = g.event_id WHERE e.external_ref LIKE 'E%')::int AS gates`);
    expect(r).toEqual({
      users: c.usuarios_administrativos + c.organizadores + c.staff + c.asistentes,
      attendees: c.asistentes, staff: c.staff, events: c.eventos, tickets: c.entradas, scans: c.ingresos, transfers: c.transferencias, gates: c.puertas,
    });
  });

  it('es idempotente: importar de nuevo no duplica nada', async () => {
    const before = await ownerQuery(`SELECT (SELECT count(*) FROM users)::int u, (SELECT count(*) FROM tickets)::int t, (SELECT sum(sold)::int FROM zones) s`);
    const logs: string[] = [];
    await runSeed(OWNER_URL, FILE, (m) => logs.push(m));
    const after = await ownerQuery(`SELECT (SELECT count(*) FROM users)::int u, (SELECT count(*) FROM tickets)::int t, (SELECT sum(sold)::int FROM zones) s`);
    expect(after).toEqual(before);
    expect(logs.join()).toMatch(/ya importado/);
  });

  it('disponibilidad = aforo - entradas vigentes, en todas las zonas', async () => {
    for (const z of data.zonas) {
      const vigentes = data.entradas.filter((t: any) => t.zona_id === z.id && t.estado !== 'reembolsada').length;
      const [row] = await ownerQuery(`SELECT capacity - sold - reserved AS available FROM zones WHERE id = $1`, [sid('zona', z.id)]);
      expect(row.available).toBe(z.aforo - vigentes);
    }
  });

  it('cartelera: E4 en venta con 50 cupos en General, E8 próximo con fecha de apertura, eventos finalizados fuera', async () => {
    const list = (await http().get('/api/v1/events?limit=50').expect(200)).body.items;
    const names = list.map((e: any) => e.name);
    expect(names).not.toContain('Festival Bahia 2026');
    const e4 = list.find((e: any) => e.id === sid('evento', edge.zona_ultimas_50.evento_id));
    expect(e4.salesState).toBe('on_sale');
    const general = e4.zones.find((z: any) => z.id === sid('zona', edge.zona_ultimas_50.zona_id));
    expect(general.capacity).toBe(edge.zona_ultimas_50.aforo);
    expect(general.available).toBe(edge.zona_ultimas_50.restantes);
    expect(general.currentPhase).toMatchObject({ kind: 'general', priceCents: 3800 });
    const e8 = list.find((e: any) => e.id === sid('evento', 8));
    expect(e8.salesState).toBe('upcoming');
    expect(new Date(e8.salesOpenAt).getTime()).toBeGreaterThan(Date.now());
  });

  it('se puede iniciar sesión con las credenciales de cada rol del dataset', async () => {
    const who = [
      [data.usuarios_administrativos[0].email, PASSWORD.admin, 'admin'],
      [data.organizadores[0].email, PASSWORD.organizador, 'organizer'],
      [data.staff[0].email, PASSWORD.staff, 'staff'],
      [data.asistentes[0].email, PASSWORD.asistente, 'attendee'],
    ];
    for (const [email, pw, role] of who) {
      const r = await http().post('/api/v1/auth/login').send({ email, password: pw }).expect(200);
      expect(r.body.user.role).toBe(role);
    }
  });

  it(`entrada usada (#${edge.entrada_usada}): no se reembolsa ni se transfiere`, async () => {
    const t = data.entradas.find((x: any) => x.id === edge.entrada_usada);
    const owner = await login(app, asistente(t.titular_id).email, PASSWORD.asistente);
    const mine = (await http().get('/api/v1/me/tickets').set(auth(owner)).expect(200)).body.tickets;
    expect(mine.find((x: any) => x.id === sid('entrada', t.id)).status).toBe('used');
    const refund = await http().post(`/api/v1/tickets/${sid('entrada', t.id)}/refund`).set(auth(owner)).set('Idempotency-Key', key());
    expect(refund.status).toBe(409);
    expect(refund.body.error.code).toBe('TICKET_ALREADY_USED');
    const tr = await http().post(`/api/v1/tickets/${sid('entrada', t.id)}/transfers`).set(auth(owner)).send({ toEmail: asistente(1).email });
    expect(tr.status).toBe(409);
  });

  it(`transferencia pendiente (#${edge.transferencia_pendiente}): el destinatario la ve y al aceptarla el código anterior queda revocado`, async () => {
    const x = data.transferencias.find((y: any) => y.id === edge.transferencia_pendiente);
    const to = await login(app, asistente(x.a_usuario_id).email, PASSWORD.asistente);
    const incoming = (await http().get('/api/v1/me/transfers/incoming').set(auth(to)).expect(200)).body.items;
    expect(incoming.map((i: any) => i.id)).toContain(sid('transferencia', x.id));
    const acc = await http().post(`/api/v1/transfers/${sid('transferencia', x.id)}/accept`).set(auth(to)).expect(200);
    expect(acc.body.ticket.version).toBe(2);
    const [rev] = await ownerQuery(`SELECT kind, min_version FROM revocations WHERE ticket_id = $1 ORDER BY seq DESC LIMIT 1`, [sid('entrada', x.entrada_id)]);
    expect(rev).toEqual({ kind: 'superseded', min_version: 2 });
  });

  it(`límite por cuenta alcanzado (asistente ${edge.limite_por_cuenta_alcanzado.asistente_id}, evento ${edge.limite_por_cuenta_alcanzado.evento_id}): 409 TICKET_LIMIT_REACHED`, async () => {
    const l = edge.limite_por_cuenta_alcanzado;
    const u = await login(app, asistente(l.asistente_id).email, PASSWORD.asistente);
    const zone = data.zonas.find((z: any) => z.evento_id === l.evento_id);
    const r = await http().post('/api/v1/reservations').set(auth(u)).set('Idempotency-Key', key()).send({ zoneId: sid('zona', zone.id), quantity: 1 });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('TICKET_LIMIT_REACHED');
  });

  it(`evento de otro organizador: el organizador ${edge.evento_de_otro_organizador.organizador_id} no ve ni toca el evento ${edge.evento_de_otro_organizador.evento_ajeno_id}`, async () => {
    const o = edge.evento_de_otro_organizador;
    const org = await login(app, data.organizadores.find((x: any) => x.id === o.organizador_id).email, PASSWORD.organizador);
    const foreign = sid('evento', o.evento_ajeno_id);
    await http().get(`/api/v1/admin/events/${foreign}`).set(auth(org)).expect(404);
    await http().get(`/api/v1/admin/events/${foreign}/tickets`).set(auth(org)).expect(404);
    await http().patch(`/api/v1/admin/events/${foreign}`).set(auth(org)).send({ name: 'Evento ajeno renombrado' }).expect(404);
    const list = (await http().get('/api/v1/admin/events').set(auth(org)).expect(200)).body.items;
    const own = data.eventos.filter((e: any) => e.organizador_id === o.organizador_id).map((e: any) => sid('evento', e.id));
    expect(list.map((e: any) => e.id).sort()).toEqual(expect.arrayContaining(own.sort()));
    expect(list.map((e: any) => e.id)).not.toContain(foreign);
  });

  it('el staff pertenece a su organizador: no se puede asignar staff de otro', async () => {
    const org = await login(app, data.organizadores[0].email, PASSWORD.organizador);
    const ownEvent = sid('evento', data.eventos.find((e: any) => e.organizador_id === data.organizadores[0].id).id);
    const foreignStaff = data.staff.find((s: any) => s.organizador_id !== data.organizadores[0].id);
    const r = await http().post(`/api/v1/admin/events/${ownEvent}/staff`).set(auth(org)).send({ email: foreignStaff.email });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('STAFF_OTHER_ORGANIZER');
    const staffList = (await http().get('/api/v1/admin/staff-users').set(auth(org)).expect(200)).body.items.map((s: any) => s.email);
    expect(staffList).not.toContain(foreignStaff.email);
    expect(staffList).toContain(data.staff.find((s: any) => s.organizador_id === data.organizadores[0].id).email);
  });

  it('portal: la entrada se encuentra por su id del dataset (#5) con su historial de ingreso', async () => {
    const t = data.entradas.find((x: any) => x.id === edge.entrada_usada);
    const ev = data.eventos.find((e: any) => e.id === t.evento_id);
    const org = await login(app, data.organizadores.find((o: any) => o.id === ev.organizador_id).email, PASSWORD.organizador);
    const r = await http().get(`/api/v1/admin/events/${sid('evento', ev.id)}/tickets`).query({ q: `#${t.id}` }).set(auth(org)).expect(200);
    expect(r.body.items).toHaveLength(1);
    expect(r.body.items[0]).toMatchObject({ ref: String(t.id), status: 'used' });
    const access = (await http().get(`/api/v1/admin/events/${sid('evento', ev.id)}/access`).set(auth(org)).expect(200)).body;
    expect(access.inside).toBe(data.ingresos.filter((i: any) => i.evento_id === ev.id).length);
  });

  it('una cuenta desactivada no puede iniciar sesión y pierde su sesión al instante', async () => {
    const u = await login(app, asistente(500).email, PASSWORD.asistente);
    await ownerQuery(`UPDATE users SET active = false WHERE id = $1`, [sid('asistente', 500)]);
    await http().get('/api/v1/auth/me').set(auth(u)).expect(401);
    await http().post('/api/v1/auth/login').send({ email: asistente(500).email, password: PASSWORD.asistente }).expect(401);
    await ownerQuery(`UPDATE users SET active = true WHERE id = $1`, [sid('asistente', 500)]);
  });

  it(`zona de las últimas ${edge.zona_ultimas_50.restantes}: 200 compradores concurrentes => exactamente ${edge.zona_ultimas_50.restantes} vendidas`, async () => {
    const z = edge.zona_ultimas_50;
    const buyers = await createUsers(app, 200, 'attendee', 'ultimas');
    const results = await Promise.all(
      buyers.map(async (b) => {
        const r = await http().post('/api/v1/reservations').set(auth(b)).set('Idempotency-Key', key()).send({ zoneId: sid('zona', z.zona_id), quantity: 1 });
        if (r.status !== 201) return r.body.error.code;
        const p = await http().post(`/api/v1/reservations/${r.body.reservation.id}/pay`).set(auth(b)).set('Idempotency-Key', key()).send({});
        return p.status === 201 ? 'SOLD' : p.body.error.code;
      }),
    );
    const count = (k: string) => results.filter((x) => x === k).length;
    expect(count('SOLD')).toBe(z.restantes);
    expect(count('SOLD_OUT')).toBe(200 - z.restantes);
    const [row] = await ownerQuery(`SELECT capacity, sold, reserved FROM zones WHERE id = $1`, [sid('zona', z.zona_id)]);
    expect(row).toEqual({ capacity: z.aforo, sold: z.aforo, reserved: 0 });
  });
});
