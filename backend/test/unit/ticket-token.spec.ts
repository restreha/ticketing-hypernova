import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import {
  buildRotatingCode, fromBase64Url, keyId, ROTATION_SECONDS, signCertificate, toBase64Url, verifyRotatingCode, windowStart,
} from '../../src/crypto/ticket-token';

describe('ticket-token (Invariante 3)', () => {
  const issuer = nacl.sign.keyPair();
  const kid = keyId(issuer.publicKey);
  const keys = { [kid]: issuer.publicKey };
  const holder = nacl.sign.keyPair();
  const signed = signCertificate(
    { kid, tid: '11111111-1111-4111-8111-111111111111', ver: 3, eid: 'e', zid: 'z', hpk: toBase64Url(holder.publicKey), iat: 1 },
    issuer.secretKey,
  );
  const now = 1_800_000_000;

  it('base64url ida y vuelta para todos los largos', () => {
    for (let n = 0; n < 70; n++) {
      const bytes = nacl.randomBytes(n);
      expect(Array.from(fromBase64Url(toBase64Url(bytes)))).toEqual(Array.from(bytes));
    }
    // También acepta base64 estándar con relleno (formato de la variable de entorno).
    const b = nacl.randomBytes(32);
    expect(Array.from(fromBase64Url(Buffer.from(b).toString('base64')))).toEqual(Array.from(b));
  });

  it('un código recién generado es válido y expone el certificado', () => {
    const v = verifyRotatingCode(buildRotatingCode(signed, holder.secretKey, now), keys, now);
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.certificate.ver).toBe(3);
  });

  it('el código rota: cambia cada ROTATION_SECONDS', () => {
    const a = buildRotatingCode(signed, holder.secretKey, now);
    const b = buildRotatingCode(signed, holder.secretKey, now + ROTATION_SECONDS);
    expect(a).not.toEqual(b);
    expect(buildRotatingCode(signed, holder.secretKey, windowStart(now) + 1)).toEqual(buildRotatingCode(signed, holder.secretKey, windowStart(now)));
  });

  it('caduca: más de maxAgeSec => expired_code; reloj del teléfono muy adelantado también', () => {
    const old = buildRotatingCode(signed, holder.secretKey, now - 60);
    expect(verifyRotatingCode(old, keys, now, { maxAgeSec: 30 })).toMatchObject({ ok: false, reason: 'expired_code' });
    const future = buildRotatingCode(signed, holder.secretKey, now + 120);
    expect(verifyRotatingCode(future, keys, now)).toMatchObject({ ok: false, reason: 'expired_code' });
  });

  it('no se puede cambiar el sello de tiempo de una captura (la firma del teléfono lo cubre)', () => {
    const old = buildRotatingCode(signed, holder.secretKey, now - 60).split('.');
    old[3] = String(windowStart(now));
    expect(verifyRotatingCode(old.join('.'), keys, now)).toMatchObject({ ok: false, reason: 'invalid_signature' });
  });

  it('certificado alterado (p. ej. subir la versión) => invalid_signature', () => {
    const parts = buildRotatingCode(signed, holder.secretKey, now).split('.');
    const cert = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    cert.ver = 99;
    parts[1] = Buffer.from(JSON.stringify(cert)).toString('base64url');
    expect(verifyRotatingCode(parts.join('.'), keys, now)).toMatchObject({ ok: false, reason: 'invalid_signature' });
  });

  it('clave de emisor desconocida => unknown_key; basura => malformed', () => {
    expect(verifyRotatingCode(buildRotatingCode(signed, holder.secretKey, now), {}, now)).toMatchObject({ ok: false, reason: 'unknown_key' });
    expect(verifyRotatingCode('hola', keys, now)).toMatchObject({ ok: false, reason: 'malformed' });
    expect(verifyRotatingCode('TK1.a.b.c.d', keys, now)).toMatchObject({ ok: false, reason: 'malformed' });
  });

  it('las copias del módulo compartido (backend y mobile) son idénticas a shared/', () => {
    const root = join(__dirname, '..', '..', '..');
    const source = join(root, 'shared', 'ticket-token.ts');
    if (!existsSync(source)) return; // imagen Docker del backend: solo trae backend/
    for (const file of ['ticket-token.ts', 'scanner-engine.ts']) {
      const src = readFileSync(join(root, 'shared', file), 'utf8');
      expect(readFileSync(join(root, 'backend', 'src', 'crypto', file), 'utf8')).toBe(src);
      expect(readFileSync(join(root, 'mobile', 'src', 'shared', file), 'utf8')).toBe(src);
    }
  });
});

describe('utf-8 propio (sin TextEncoder)', () => {
  it('codifica igual que Buffer, con acentos y emoji', () => {
    const { signCertificate: sc } = require('../../src/crypto/ticket-token');
    const nacl2 = require('tweetnacl');
    const k = nacl2.sign.keyPair();
    const cert = { kid: 'k', tid: 'Ñandú 🎫', ver: 1, eid: 'é', zid: 'Balcón', hpk: 'x', iat: 1 };
    const signed = sc(cert, k.secretKey);
    expect(Buffer.from(signed.cert, 'base64url').toString('utf8')).toBe(JSON.stringify(cert));
  });
});
