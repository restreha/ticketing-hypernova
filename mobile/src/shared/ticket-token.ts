/**
 * Código rotativo de entradas (INVARIANTE 3). FUENTE ÚNICA: shared/ticket-token.ts.
 * Se copia a backend/src/crypto y mobile/src/shared con `node scripts/sync-shared.mjs`;
 * una prueba verifica que las copias sean idénticas.
 *
 * Dos firmas Ed25519:
 *  1. Certificado (lo firma el SERVIDOR con su clave privada, que nunca sale del backend):
 *       { kid, tid, ver, eid, zid, hpk, iat }
 *     tid = entrada, ver = versión vigente, eid/zid = evento y zona,
 *     hpk = clave pública Ed25519 generada en el teléfono del titular.
 *  2. Sello de tiempo (lo firma el TELÉFONO con su clave privada, que nunca sale del
 *     dispositivo): firma de `${cert}.${t}` donde t es el inicio de la ventana de 10 s.
 *
 * Código mostrado en el QR:  TK1.<cert b64url>.<firma servidor>.<t>.<firma teléfono>
 *
 * El escáner, sin red, verifica: firma del servidor con la clave pública del emisor,
 * firma del teléfono con hpk del certificado y que t no tenga más de maxAgeSec segundos.
 * Una captura de pantalla deja de servir al pasar la ventana; generar un código nuevo
 * requiere la clave privada del teléfono. Al transferir, el servidor sube ver y los
 * escáneres revocan las versiones anteriores.
 */
import nacl from 'tweetnacl';

export const CODE_PREFIX = 'TK1';
export const ROTATION_SECONDS = 10;

export interface TicketCertificate {
  kid: string;
  tid: string;
  ver: number;
  eid: string;
  zid: string;
  hpk: string;
  iat: number;
}

export interface SignedCertificate {
  /** base64url(JSON del certificado) */
  cert: string;
  /** base64url(firma Ed25519 del servidor sobre los bytes ASCII de cert) */
  sig: string;
}

export type VerifyFailure = 'malformed' | 'unknown_key' | 'invalid_signature' | 'expired_code';
export type VerifyResult =
  | { ok: true; certificate: TicketCertificate; timestamp: number }
  | { ok: false; reason: VerifyFailure; certificate?: TicketCertificate };

// ---------------------------------------------------------------- base64url sin Buffer (Hermes/RN)
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const LOOKUP: Record<string, number> = {};
for (let i = 0; i < ALPHABET.length; i++) LOOKUP[ALPHABET[i]] = i;
LOOKUP['+'] = 62;
LOOKUP['/'] = 63;

export function toBase64Url(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += ALPHABET[(n >> 18) & 63] + ALPHABET[(n >> 12) & 63] + ALPHABET[(n >> 6) & 63] + ALPHABET[n & 63];
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i] << 16;
    out += ALPHABET[(n >> 18) & 63] + ALPHABET[(n >> 12) & 63];
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += ALPHABET[(n >> 18) & 63] + ALPHABET[(n >> 12) & 63] + ALPHABET[(n >> 6) & 63];
  }
  return out;
}

export function fromBase64Url(s: string): Uint8Array {
  const clean = s.replace(/=+$/, '');
  if (!/^[A-Za-z0-9\-_+/]*$/.test(clean) || clean.length % 4 === 1) throw new Error('base64 inválido');
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let o = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const a = LOOKUP[clean[i]], b = LOOKUP[clean[i + 1]];
    const c = i + 2 < clean.length ? LOOKUP[clean[i + 2]] : 0;
    const d = i + 3 < clean.length ? LOOKUP[clean[i + 3]] : 0;
    const n = (a << 18) | (b << 12) | (c << 6) | d;
    out[o++] = (n >> 16) & 255;
    if (i + 2 < clean.length) out[o++] = (n >> 8) & 255;
    if (i + 3 < clean.length) out[o++] = n & 255;
  }
  return out.subarray(0, o);
}

function utf8(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

function fromUtf8(b: Uint8Array): string {
  return new TextDecoder().decode(b);
}

// ---------------------------------------------------------------- claves
/** kid = primeros 8 bytes (hex) de SHA-512 de la clave pública; identifica la clave del emisor. */
export function keyId(publicKey: Uint8Array): string {
  const h = nacl.hash(publicKey);
  let hex = '';
  for (let i = 0; i < 8; i++) hex += h[i].toString(16).padStart(2, '0');
  return hex;
}

export function keyPairFromSeed(seed: Uint8Array) {
  if (seed.length !== 32) throw new Error('La semilla Ed25519 debe tener 32 bytes');
  return nacl.sign.keyPair.fromSeed(seed);
}

// ---------------------------------------------------------------- servidor
export function signCertificate(cert: TicketCertificate, issuerSecretKey: Uint8Array): SignedCertificate {
  const encoded = toBase64Url(utf8(JSON.stringify(cert)));
  const sig = nacl.sign.detached(utf8(encoded), issuerSecretKey);
  return { cert: encoded, sig: toBase64Url(sig) };
}

// ---------------------------------------------------------------- teléfono
export function windowStart(nowSec: number): number {
  return Math.floor(nowSec / ROTATION_SECONDS) * ROTATION_SECONDS;
}

/** Construye el código del QR para la ventana actual. No hace red ni toca disco. */
export function buildRotatingCode(signed: SignedCertificate, holderSecretKey: Uint8Array, nowSec: number): string {
  const t = windowStart(nowSec);
  const hsig = nacl.sign.detached(utf8(`${signed.cert}.${t}`), holderSecretKey);
  return `${CODE_PREFIX}.${signed.cert}.${signed.sig}.${t}.${toBase64Url(hsig)}`;
}

// ---------------------------------------------------------------- escáner
export function parseCertificate(encoded: string): TicketCertificate | undefined {
  try {
    const c = JSON.parse(fromUtf8(fromBase64Url(encoded)));
    if (typeof c.kid !== 'string' || typeof c.tid !== 'string' || typeof c.ver !== 'number' || typeof c.eid !== 'string' ||
        typeof c.zid !== 'string' || typeof c.hpk !== 'string' || typeof c.iat !== 'number') return undefined;
    return c as TicketCertificate;
  } catch {
    return undefined;
  }
}

/**
 * Verificación 100 % offline. issuerKeys: kid -> clave pública del emisor (se bajan al
 * iniciar turno). maxAgeSec: antigüedad máxima del sello; maxFutureSec tolera relojes
 * adelantados del teléfono.
 */
export function verifyRotatingCode(
  code: string,
  issuerKeys: Record<string, Uint8Array>,
  nowSec: number,
  opts: { maxAgeSec?: number; maxFutureSec?: number } = {},
): VerifyResult {
  const maxAge = opts.maxAgeSec ?? 30;
  const maxFuture = opts.maxFutureSec ?? 15;
  const parts = code.trim().split('.');
  if (parts.length !== 5 || parts[0] !== CODE_PREFIX) return { ok: false, reason: 'malformed' };
  const [, certEnc, sigEnc, tStr, hsigEnc] = parts;
  const certificate = parseCertificate(certEnc);
  const t = Number(tStr);
  if (!certificate || !Number.isInteger(t)) return { ok: false, reason: 'malformed' };
  const issuerKey = issuerKeys[certificate.kid];
  if (!issuerKey) return { ok: false, reason: 'unknown_key', certificate };
  let sig: Uint8Array, hsig: Uint8Array, hpk: Uint8Array;
  try {
    sig = fromBase64Url(sigEnc);
    hsig = fromBase64Url(hsigEnc);
    hpk = fromBase64Url(certificate.hpk);
  } catch {
    return { ok: false, reason: 'malformed', certificate };
  }
  if (sig.length !== 64 || hsig.length !== 64 || hpk.length !== 32) return { ok: false, reason: 'invalid_signature', certificate };
  if (!nacl.sign.detached.verify(utf8(certEnc), sig, issuerKey)) return { ok: false, reason: 'invalid_signature', certificate };
  if (!nacl.sign.detached.verify(utf8(`${certEnc}.${t}`), hsig, hpk)) return { ok: false, reason: 'invalid_signature', certificate };
  if (nowSec - t > maxAge || t - nowSec > maxFuture) return { ok: false, reason: 'expired_code', certificate };
  return { ok: true, certificate, timestamp: t };
}
