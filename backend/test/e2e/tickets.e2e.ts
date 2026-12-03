import { INestApplication } from '@nestjs/common';
import nacl from 'tweetnacl';
import request from 'supertest';
import { buildRotatingCode, fromBase64Url, toBase64Url, verifyRotatingCode } from '../../src/crypto/ticket-token';
import { auth, bootApp, buy, createEvent, createUsers, key, ownerQuery, TestUser } from '../helpers';

/** INVARIANTE 3 + reglas de transferencia y reembolso. */
describe('Entradas: código rotativo, transferencia y reembolso', () => {
  let app: INestApplication;
  let organizer: TestUser;
  let issuerKeys: Record<string, Uint8Array>;
  const http = () => request(app.getHttpServer());
  const now = () => Math.floor(Date.now() / 1000);

  beforeAll(async () => {
    app = await bootApp();
    [organizer] = await createUsers(app, 1, 'organizer', 'org');
    const k = await http().get('/api/v1/scanner/keys').expect(200);
    issuerKeys = Object.fromEntries(k.body.keys.map((x: any) => [x.kid, fromBase64Url(x.publicKey)]));
  });
  afterAll(() => app.close());

  async function credential(user: TestUser, ticketId: string) {
    const holder = nacl.sign.keyPair();
    const r = await http().post(`/api/v1/tickets/${ticketId}/credential`).set(auth(user)).send({ publicKey: toBase64Url(holder.publicKey) });
    return { r, holder };
  }

  /** Simula el estado local del escáner tras bajar la lista de revocaciones. */
  async function scannerRejects(eventId: string, code: string): Promise<string> {
    const v = verifyRotatingCode(code, issuerKeys, now());
    if (!v.ok) return v.reason;
    const rev = await http().get(`/api/v1/scanner/events/${eventId}/revocations?since=0`).set(auth(organizer)).expect(200);
    const mine = rev.body.items.filter((i: any) => i.ticketId === v.certificate.tid);
    if (mine.some((i: any) => i.kind === 'revoked')) return 'revoked';
    if (mine.some((i: any) => i.kind === 'used')) return 'already_used';
    if (mine.some((i: any) => i.kind === 'superseded' && v.certificate.ver < i.minVersion)) return 'revoked';
    return 'valid';
  }

  it('el certificado firmado + firma del teléfono se verifica offline; la clave privada nunca viaja', async () => {
    const ev = await createEvent(app, organizer);
    const [a] = await createUsers(app, 1);
    const [ticketId] = await buy(app, a, ev.zones[0].id);
    const { r, holder } = await credential(a, ticketId);
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).not.toContain(toBase64Url(holder.secretKey));
    const code = buildRotatingCode({ cert: r.body.cert, sig: r.body.sig }, holder.secretKey, now());
    const v = verifyRotatingCode(code, issuerKeys, now());
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.certificate).toMatchObject({ tid: ticketId, eid: ev.id, zid: ev.zones[0].id, ver: 1 });
  });

  it('captura de pantalla de hace un minuto => expired_code', async () => {
    const ev = await createEvent(app, organizer);
    const [a] = await createUsers(app, 1);
    const [ticketId] = await buy(app, a, ev.zones[0].id);
    const { r, holder } = await credential(a, ticketId);
    const screenshot = buildRotatingCode({ cert: r.body.cert, sig: r.body.sig }, holder.secretKey, now() - 60);
    expect(verifyRotatingCode(screenshot, issuerKeys, now())).toMatchObject({ ok: false, reason: 'expired_code' });
  });

  it('un código alterado o firmado por otra clave => invalid_signature', async () => {
    const ev = await createEvent(app, organizer);
    const [a] = await createUsers(app, 1);
    const [ticketId] = await buy(app, a, ev.zones[0].id);
    const { r } = await credential(a, ticketId);
    const thief = nacl.sign.keyPair();
    const forged = buildRotatingCode({ cert: r.body.cert, sig: r.body.sig }, thief.secretKey, now());
    expect(verifyRotatingCode(forged, issuerKeys, now())).toMatchObject({ ok: false, reason: 'invalid_signature' });
  });

  it('transferencia: al aceptar, el código del dueño anterior deja de servir y el nuevo sí', async () => {
    const ev = await createEvent(app, organizer);
    const [a, b] = await createUsers(app, 2);
    const [ticketId] = await buy(app, a, ev.zones[0].id);
    const old = await credential(a, ticketId);
    const oldCode = () => buildRotatingCode({ cert: old.r.body.cert, sig: old.r.body.sig }, old.holder.secretKey, now());
    expect(await scannerRejects(ev.id, oldCode())).toBe('valid');

    const t = await http().post(`/api/v1/tickets/${ticketId}/transfers`).set(auth(a)).send({ toEmail: b.email });
    expect(t.status).toBe(201);
    expect(t.body.transfer.status).toBe('pending');
    const incoming = await http().get('/api/v1/me/transfers/incoming').set(auth(b)).expect(200);
    expect(incoming.body.items.map((i: any) => i.id)).toContain(t.body.transfer.id);
    await http().post(`/api/v1/transfers/${t.body.transfer.id}/accept`).set(auth(b)).expect(200);

    expect(await scannerRejects(ev.id, oldCode())).toBe('revoked');
    // El dueño anterior ya no puede pedir material nuevo.
    expect((await credential(a, ticketId)).r.status).toBe(404);
    const fresh = await credential(b, ticketId);
    expect(fresh.r.body.version).toBe(2);
    const newCode = buildRotatingCode({ cert: fresh.r.body.cert, sig: fresh.r.body.sig }, fresh.holder.secretKey, now());
    expect(await scannerRejects(ev.id, newCode)).toBe('valid');
    // Historial del emisor: aparece como transferida.
    const mine = await http().get('/api/v1/me/tickets').set(auth(a)).expect(200);
    expect(mine.body.transferred[0]).toMatchObject({ ticketId, status: 'transferred' });
  });

  it('ligar la entrada a otro teléfono invalida el teléfono anterior', async () => {
    const ev = await createEvent(app, organizer);
    const [a] = await createUsers(app, 1);
    const [ticketId] = await buy(app, a, ev.zones[0].id);
    const phone1 = await credential(a, ticketId);
    const again = await credential(a, ticketId); // otro dispositivo
    expect(again.r.body.version).toBe(2);
    const code1 = buildRotatingCode({ cert: phone1.r.body.cert, sig: phone1.r.body.sig }, phone1.holder.secretKey, now());
    expect(await scannerRejects(ev.id, code1)).toBe('revoked');
  });

  it('una transferencia pendiente se puede cancelar', async () => {
    const ev = await createEvent(app, organizer);
    const [a, b] = await createUsers(app, 2);
    const [ticketId] = await buy(app, a, ev.zones[0].id);
    const t = await http().post(`/api/v1/tickets/${ticketId}/transfers`).set(auth(a)).send({ toEmail: b.email }).expect(201);
    await http().post(`/api/v1/transfers/${t.body.transfer.id}/cancel`).set(auth(a)).expect(200);
    const acc = await http().post(`/api/v1/transfers/${t.body.transfer.id}/accept`).set(auth(b));
    expect(acc.status).toBe(409);
  });

  it('reembolso: devuelve el cupo, revoca el código y es idempotente', async () => {
    const ev = await createEvent(app, organizer, { capacity: 3 });
    const [a] = await createUsers(app, 1);
    const [ticketId] = await buy(app, a, ev.zones[0].id);
    const { r, holder } = await credential(a, ticketId);
    const k = key();
    const ref = await http().post(`/api/v1/tickets/${ticketId}/refund`).set(auth(a)).set('Idempotency-Key', k);
    expect(ref.status).toBe(200);
    expect(ref.body.status).toBe('refunded');
    const replay = await http().post(`/api/v1/tickets/${ticketId}/refund`).set(auth(a)).set('Idempotency-Key', k);
    expect(replay.body).toEqual(ref.body);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    const [{ n }] = await ownerQuery(`SELECT count(*)::int AS n FROM refunds WHERE ticket_id = $1`, [ticketId]);
    expect(n).toBe(1);
    const [z] = await ownerQuery(`SELECT sold FROM zones WHERE id = $1`, [ev.zones[0].id]);
    expect(z.sold).toBe(0);
    const code = buildRotatingCode({ cert: r.body.cert, sig: r.body.sig }, holder.secretKey, now());
    expect(await scannerRejects(ev.id, code)).toBe('revoked');
    // No se puede transferir una entrada reembolsada.
    const [b] = await createUsers(app, 1);
    const tr = await http().post(`/api/v1/tickets/${ticketId}/transfers`).set(auth(a)).send({ toEmail: b.email });
    expect(tr.status).toBe(409);
    expect(tr.body.error.code).toBe('TICKET_REFUNDED');
  });

  it('reembolso tras el plazo => 409 REFUND_WINDOW_CLOSED', async () => {
    const ev = await createEvent(app, organizer, { refundDeadlineMs: 2_000 });
    const [a] = await createUsers(app, 1);
    const [ticketId] = await buy(app, a, ev.zones[0].id);
    await new Promise((r) => setTimeout(r, 2_100));
    const ref = await http().post(`/api/v1/tickets/${ticketId}/refund`).set(auth(a)).set('Idempotency-Key', key());
    expect(ref.status).toBe(409);
    expect(ref.body.error.code).toBe('REFUND_WINDOW_CLOSED');
  });

  it('reembolso y transferencia de una entrada usada => rechazados (409)', async () => {
    const ev = await createEvent(app, organizer);
    const [a, b] = await createUsers(app, 2);
    const [ticketId] = await buy(app, a, ev.zones[0].id);
    await ownerQuery(`UPDATE tickets SET status = 'used', used_at = now() WHERE id = $1`, [ticketId]);
    const ref = await http().post(`/api/v1/tickets/${ticketId}/refund`).set(auth(a)).set('Idempotency-Key', key());
    expect(ref.status).toBe(409);
    expect(ref.body.error.code).toBe('TICKET_ALREADY_USED');
    const adm = await http().post(`/api/v1/admin/tickets/${ticketId}/refund`).set(auth(organizer)).send({ reason: 'prueba' });
    expect(adm.status).toBe(409);
    const tr = await http().post(`/api/v1/tickets/${ticketId}/transfers`).set(auth(a)).send({ toEmail: b.email });
    expect(tr.status).toBe(409);
    expect(tr.body.error.code).toBe('TICKET_ALREADY_USED');
  });
  it('transferencias cerradas al iniciar el evento: ni crear ni aceptar una pendiente', async () => {
    const ev = await createEvent(app, organizer);
    const [a, b] = await createUsers(app, 2);
    const [t1, t2] = await buy(app, a, ev.zones[0].id, 2);
    const pending = (await http().post(`/api/v1/tickets/${t1}/transfers`).set(auth(a)).send({ toEmail: b.email }).expect(201)).body.transfer;
    await ownerQuery(`UPDATE events SET refund_deadline = now() - interval '2 minutes', starts_at = now() - interval '1 minute' WHERE id = $1`, [ev.id]);
    const create = await http().post(`/api/v1/tickets/${t2}/transfers`).set(auth(a)).send({ toEmail: b.email });
    expect(create.status).toBe(409);
    expect(create.body.error.code).toBe('TRANSFERS_CLOSED');
    const acc = await http().post(`/api/v1/transfers/${pending.id}/accept`).set(auth(b));
    expect(acc.status).toBe(409);
    expect(acc.body.error.code).toBe('TRANSFERS_CLOSED');
    const [{ owner_id }] = await ownerQuery(`SELECT owner_id FROM tickets WHERE id = $1`, [t1]);
    expect(owner_id).toBe(a.id);
  });
  it('entrada transferida: ni quien la recibió (NOT_PURCHASER) ni quien la compró (ya no es suya) pueden reembolsarla', async () => {
    const ev = await createEvent(app, organizer);
    const [a, b] = await createUsers(app, 2);
    const [ticketId] = await buy(app, a, ev.zones[0].id);
    const tr = (await http().post(`/api/v1/tickets/${ticketId}/transfers`).set(auth(a)).send({ toEmail: b.email }).expect(201)).body.transfer;
    await http().post(`/api/v1/transfers/${tr.id}/accept`).set(auth(b)).expect(200);
    const byRecipient = await http().post(`/api/v1/tickets/${ticketId}/refund`).set(auth(b)).set('Idempotency-Key', key());
    expect(byRecipient.status).toBe(409);
    expect(byRecipient.body.error.code).toBe('NOT_PURCHASER');
    await http().post(`/api/v1/tickets/${ticketId}/refund`).set(auth(a)).set('Idempotency-Key', key()).expect(404);
    const [{ status }] = await ownerQuery(`SELECT status FROM tickets WHERE id = $1`, [ticketId]);
    expect(status).toBe('valid');
  });
});
