/**
 * Motor de decisión del escáner (INVARIANTE 4, lado dispositivo). FUENTE ÚNICA:
 * shared/scanner-engine.ts, copiado a backend y mobile por scripts/sync-shared.mjs.
 *
 * Es lógica pura y síncrona: no hace red ni disco. La app la alimenta con el manifiesto
 * del turno, la lista de revocaciones y los ingresos ya registrados en este dispositivo
 * (todo persistido en SQLite), y le pide una decisión por cada código leído. Así la
 * respuesta es inmediata y funciona en modo avión.
 */
import { fromBase64Url, verifyRotatingCode } from './ticket-token';

export type ScanResult =
  | 'valid'
  | 'already_used'
  | 'revoked'
  | 'expired_code'
  | 'wrong_event'
  | 'wrong_zone'
  | 'invalid_signature'
  | 'malformed';

export interface ScannerManifest {
  eventId: string;
  gateId: string;
  /** Zonas que admite la puerta; vacío = todas. */
  gateZoneIds: string[];
  issuerKeys: { kid: string; publicKey: string }[];
  codeMaxAgeSec: number;
}

export interface RevocationItem {
  ticketId: string;
  kind: 'superseded' | 'revoked' | 'used';
  minVersion: number;
}

export interface Decision {
  result: ScanResult;
  ticketId?: string;
  version?: number;
  zoneId?: string;
}

interface RevocationState {
  revoked: boolean;
  used: boolean;
  minVersion: number;
}

export class ScannerEngine {
  private readonly keys: Record<string, Uint8Array>;
  private readonly zones: Set<string>;
  private readonly revocations = new Map<string, RevocationState>();
  /** Entradas que ESTE dispositivo ya dejó pasar (sobrevive reinicios vía SQLite). */
  private readonly admitted = new Set<string>();
  /** Certificados del emisor ya verificados: cada QR rota, pero su certificado no. */
  private readonly certCache = new Map<string, boolean>();

  constructor(private readonly manifest: ScannerManifest) {
    this.keys = Object.fromEntries(manifest.issuerKeys.map((k) => [k.kid, fromBase64Url(k.publicKey)]));
    this.zones = new Set(manifest.gateZoneIds);
  }

  /** Aplica una entrada del feed incremental /revocations. Idempotente. */
  applyRevocation(item: RevocationItem) {
    const cur = this.revocations.get(item.ticketId) ?? { revoked: false, used: false, minVersion: 0 };
    if (item.kind === 'revoked') cur.revoked = true;
    if (item.kind === 'used') cur.used = true;
    if (item.kind === 'superseded') cur.minVersion = Math.max(cur.minVersion, item.minVersion);
    this.revocations.set(item.ticketId, cur);
  }

  markAdmitted(ticketId: string) {
    this.admitted.add(ticketId);
  }

  get admittedCount() {
    return this.admitted.size;
  }

  evaluate(code: string, nowSec: number): Decision {
    const v = verifyRotatingCode(code, this.keys, nowSec, { maxAgeSec: this.manifest.codeMaxAgeSec, certCache: this.certCache });
    if (!v.ok) {
      const base = v.certificate ? { ticketId: v.certificate.tid, version: v.certificate.ver, zoneId: v.certificate.zid } : {};
      if (v.reason === 'malformed') return { result: 'malformed', ...base };
      if (v.reason === 'expired_code') return { result: 'expired_code', ...base };
      return { result: 'invalid_signature', ...base };
    }
    const c = v.certificate;
    const d = { ticketId: c.tid, version: c.ver, zoneId: c.zid };
    if (c.eid !== this.manifest.eventId) return { result: 'wrong_event', ...d };
    const rev = this.revocations.get(c.tid);
    if (rev?.revoked || (rev && c.ver < rev.minVersion)) return { result: 'revoked', ...d };
    if (this.admitted.has(c.tid) || rev?.used) return { result: 'already_used', ...d };
    if (this.zones.size > 0 && !this.zones.has(c.zid)) return { result: 'wrong_zone', ...d };
    return { result: 'valid', ...d };
  }

  /** evaluate + registra el ingreso si es válido (lo que hace la app al escanear). */
  scan(code: string, nowSec: number): Decision {
    const d = this.evaluate(code, nowSec);
    if (d.result === 'valid' && d.ticketId) this.admitted.add(d.ticketId);
    return d;
  }
}
