import * as Crypto from 'expo-crypto';
import { openDatabaseAsync, SQLiteDatabase } from 'expo-sqlite';
import { api } from './api';
import { Decision, RevocationItem, ScannerEngine, ScannerManifest, ScanResult } from '../shared/scanner-engine';

/**
 * Persistencia del escáner en SQLite + motor de decisión en memoria.
 *
 *  - scans: cada lectura con su id generado AQUÍ (UUID v4). synced=0 hasta que el
 *    servidor confirma el lote; reenviar es seguro porque el servidor ignora ids repetidos.
 *  - revocations: espejo local del feed incremental (seq) del servidor.
 *  - meta: dispositivo, turno, manifiesto y último seq sincronizado.
 *
 * Al abrir se cargan revocaciones e ingresos válidos al motor (Map/Set en memoria): la
 * decisión por lectura es O(1) más dos verificaciones Ed25519, aunque haya miles de
 * escaneos acumulados. El contador de pendientes se mantiene en memoria.
 */
export interface Shift {
  id: string;
  deviceId: string;
  eventId: string;
  eventName: string;
  gateId: string;
  gateName: string;
}
export interface LocalScan {
  id: string;
  ticketId: string | null;
  result: ScanResult;
  scannedAt: string;
  synced: number;
  serverOutcome?: string | null;
}

let dbPromise: Promise<SQLiteDatabase> | null = null;
function db() {
  dbPromise ??= openDatabaseAsync('scanner.db').then(async (d) => {
    await d.execAsync(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS revocations (ticket_id TEXT NOT NULL, kind TEXT NOT NULL, min_version INTEGER NOT NULL, PRIMARY KEY (ticket_id, kind));
      CREATE TABLE IF NOT EXISTS scans (
        id TEXT PRIMARY KEY NOT NULL, shift_id TEXT NOT NULL, ticket_id TEXT, ticket_version INTEGER,
        result TEXT NOT NULL, scanned_at TEXT NOT NULL, synced INTEGER NOT NULL DEFAULT 0, server_outcome TEXT);
      CREATE INDEX IF NOT EXISTS scans_pending ON scans (synced, scanned_at);
      CREATE INDEX IF NOT EXISTS scans_shift ON scans (shift_id, scanned_at DESC);`);
    return d;
  });
  return dbPromise;
}

async function getMeta<T>(key: string): Promise<T | null> {
  const r = await (await db()).getFirstAsync<{ value: string }>('SELECT value FROM meta WHERE key = ?', key);
  return r ? (JSON.parse(r.value) as T) : null;
}
async function setMeta(key: string, value: unknown) {
  await (await db()).runAsync('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', key, JSON.stringify(value));
}

export class ScannerSession {
  engine!: ScannerEngine;
  pending = 0;
  lastSyncAt: string | null = null;
  recent: LocalScan[] = [];
  private syncing: Promise<void> | null = null;

  constructor(
    public shift: Shift,
    public manifest: ScannerManifest & { eventName: string },
  ) {}

  /** Restaura el turno guardado (sirve sin red tras reiniciar la app). */
  static async restore(): Promise<ScannerSession | null> {
    const shift = await getMeta<Shift>('shift');
    const manifest = await getMeta<ScannerManifest & { eventName: string }>('manifest');
    if (!shift || !manifest) return null;
    const s = new ScannerSession(shift, manifest);
    await s.load();
    return s;
  }

  /** Inicia turno: requiere red una vez para registrar dispositivo, turno, manifiesto y revocaciones. */
  static async start(eventId: string, gateId: string, deviceName: string): Promise<ScannerSession> {
    let deviceId = await getMeta<string>('deviceId');
    if (!deviceId) {
      const d = await api<{ device: { id: string } }>('/scanner/devices', { method: 'POST', body: { name: deviceName, platform: 'mobile' } });
      deviceId = d.device.id;
      await setMeta('deviceId', deviceId);
    }
    const m = await api<any>(`/scanner/events/${eventId}/manifest`);
    const gate = m.gates.find((g: any) => g.id === gateId);
    const sh = await api<{ shift: { id: string } }>('/scanner/shifts', { method: 'POST', body: { deviceId, eventId, gateId } });
    const shift: Shift = { id: sh.shift.id, deviceId, eventId, eventName: m.event.name, gateId, gateName: gate.name };
    const manifest = { eventId, gateId, gateZoneIds: gate.zoneIds, issuerKeys: m.issuerKeys, codeMaxAgeSec: m.codeMaxAgeSec, eventName: m.event.name };
    const prevEvent = (await getMeta<Shift>('shift'))?.eventId;
    const d = await db();
    if (prevEvent !== eventId) {
      // Otro evento: la lista de revocaciones local no aplica. Los escaneos pendientes se conservan.
      await d.execAsync('DELETE FROM revocations');
      await setMeta('revSince', 0);
    }
    await setMeta('shift', shift);
    await setMeta('manifest', manifest);
    const s = new ScannerSession(shift, manifest);
    await s.load();
    await s.sync();
    return s;
  }

  private async load() {
    const d = await db();
    this.engine = new ScannerEngine(this.manifest);
    const revs = await d.getAllAsync<{ ticket_id: string; kind: RevocationItem['kind']; min_version: number }>('SELECT ticket_id, kind, min_version FROM revocations');
    for (const r of revs) this.engine.applyRevocation({ ticketId: r.ticket_id, kind: r.kind, minVersion: r.min_version });
    // Ingresos que ESTE dispositivo ya aceptó para el evento (de cualquier turno).
    // (los ids de entrada son únicos globalmente, así que no hace falta filtrar por evento)
    const admitted = await d.getAllAsync<{ ticket_id: string }>(`SELECT DISTINCT ticket_id FROM scans WHERE result = 'valid' AND ticket_id IS NOT NULL`);
    for (const a of admitted) this.engine.markAdmitted(a.ticket_id);
    this.pending = (await d.getFirstAsync<{ n: number }>('SELECT count(*) AS n FROM scans WHERE synced = 0'))?.n ?? 0;
    this.recent = await d.getAllAsync<LocalScan>(
      'SELECT id, ticket_id AS ticketId, result, scanned_at AS scannedAt, synced, server_outcome AS serverOutcome FROM scans WHERE shift_id = ? ORDER BY scanned_at DESC LIMIT 200',
      this.shift.id,
    );
    this.lastSyncAt = await getMeta<string>('lastSyncAt');
  }

  /** Decide y registra una lectura. 100 % local: funciona en modo avión. */
  async scan(code: string, nowSec: number): Promise<Decision & { id: string }> {
    const decision = this.engine.scan(code, nowSec);
    const row: LocalScan = { id: Crypto.randomUUID(), ticketId: decision.ticketId ?? null, result: decision.result, scannedAt: new Date().toISOString(), synced: 0 };
    await (await db()).runAsync(
      'INSERT INTO scans (id, shift_id, ticket_id, ticket_version, result, scanned_at) VALUES (?, ?, ?, ?, ?, ?)',
      row.id, this.shift.id, row.ticketId, decision.version ?? null, row.result, row.scannedAt,
    );
    this.pending++;
    this.recent = [row, ...this.recent].slice(0, 200);
    return { ...decision, id: row.id };
  }

  /** Sube pendientes en lotes y baja revocaciones nuevas. Un solo sync a la vez. */
  sync(): Promise<void> {
    this.syncing ??= this.doSync().finally(() => (this.syncing = null));
    return this.syncing;
  }

  private async doSync() {
    const d = await db();
    for (;;) {
      const batch = await d.getAllAsync<{ id: string; shift_id: string; ticket_id: string | null; ticket_version: number | null; result: string; scanned_at: string }>(
        'SELECT id, shift_id, ticket_id, ticket_version, result, scanned_at FROM scans WHERE synced = 0 ORDER BY scanned_at LIMIT 500',
      );
      if (!batch.length) break;
      const res = await api<{ acks: { id: string; outcome: string }[] }>('/scanner/scans/batch', {
        method: 'POST',
        timeoutMs: 30000,
        body: {
          deviceId: this.shift.deviceId,
          // Lo que quedará pendiente en el teléfono cuando este lote se confirme.
          pendingCount: Math.max(0, this.pending - batch.length),
          scans: batch.map((s) => ({
            id: s.id, shiftId: s.shift_id, ticketId: s.ticket_id ?? undefined, ticketVersion: s.ticket_version ?? undefined, result: s.result, scannedAt: s.scanned_at,
          })),
        },
      });
      await d.withTransactionAsync(async () => {
        for (const a of res.acks) await d.runAsync('UPDATE scans SET synced = 1, server_outcome = ? WHERE id = ?', a.outcome, a.id);
      });
      const outcome = new Map(res.acks.map((a) => [a.id, a.outcome]));
      this.recent = this.recent.map((r) => (outcome.has(r.id) ? { ...r, synced: 1, serverOutcome: outcome.get(r.id) } : r));
      this.pending = Math.max(0, this.pending - res.acks.length);
      if (batch.length < 500) break;
    }
    let since = (await getMeta<number>('revSince')) ?? 0;
    for (;;) {
      const r = await api<{ items: RevocationItem[]; nextSince: number; hasMore: boolean }>(
        `/scanner/events/${this.shift.eventId}/revocations?since=${since}&deviceId=${this.shift.deviceId}`,
        { timeoutMs: 30000 },
      );
      await d.withTransactionAsync(async () => {
        for (const it of r.items) {
          await d.runAsync('INSERT OR REPLACE INTO revocations (ticket_id, kind, min_version) VALUES (?, ?, ?)', it.ticketId, it.kind, it.minVersion);
        }
      });
      r.items.forEach((it) => this.engine.applyRevocation(it));
      since = r.nextSince;
      await setMeta('revSince', since);
      if (!r.hasMore) break;
    }
    this.lastSyncAt = new Date().toISOString();
    await setMeta('lastSyncAt', this.lastSyncAt);
  }

  /** Cierra el turno. Exige red: primero se suben todos los escaneos pendientes. */
  async end() {
    await this.sync();
    await api(`/scanner/shifts/${this.shift.id}/end`, { method: 'POST' });
    await (await db()).runAsync(`DELETE FROM meta WHERE key IN ('shift', 'manifest')`);
  }
}
