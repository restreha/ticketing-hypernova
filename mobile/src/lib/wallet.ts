import { openDatabaseAsync, SQLiteDatabase } from 'expo-sqlite';
import { api, ApiError } from './api';
import { getHolderKey } from './holder-key';
import { parseCertificate, SignedCertificate } from '../shared/ticket-token';

/**
 * Billetera offline: las entradas y sus certificados firmados se guardan en SQLite.
 * Con red, se refrescan y se pide material nuevo solo si hace falta (versión distinta o
 * certificado ligado a otra clave). Sin red, la billetera muestra lo último guardado y el
 * código rotativo se sigue generando localmente.
 */
export interface WalletTicket {
  id: string;
  status: 'valid' | 'used' | 'refunded' | 'voided';
  version: number;
  priceCents: number;
  usedAt: string | null;
  purchasedByMe: boolean;
  event: { id: string; name: string; venue: string; startsAt: string; endsAt: string; refundDeadline: string };
  zone: { id: string; name: string };
  pendingTransfer: { id: string; toEmail: string; status: string; createdAt: string } | null;
  credential?: SignedCertificate | null;
}
export interface TransferredTicket {
  transferId: string;
  ticketId: string;
  status: 'transferred';
  toEmail: string;
  transferredAt: string;
  event: { name: string; startsAt: string };
  zone: { name: string };
}

let dbPromise: Promise<SQLiteDatabase> | null = null;
function db() {
  dbPromise ??= openDatabaseAsync('wallet.db').then(async (d) => {
    await d.execAsync(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS tickets (id TEXT PRIMARY KEY NOT NULL, json TEXT NOT NULL, cert TEXT, sig TEXT, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);`);
    return d;
  });
  return dbPromise;
}

export async function readCachedWallet(): Promise<{ tickets: WalletTicket[]; transferred: TransferredTicket[]; syncedAt: string | null }> {
  const d = await db();
  const rows = await d.getAllAsync<{ json: string; cert: string | null; sig: string | null }>('SELECT json, cert, sig FROM tickets');
  const meta = await d.getFirstAsync<{ value: string }>(`SELECT value FROM meta WHERE key = 'transferred'`);
  const synced = await d.getFirstAsync<{ value: string }>(`SELECT value FROM meta WHERE key = 'syncedAt'`);
  const tickets = rows.map((r) => ({ ...(JSON.parse(r.json) as WalletTicket), credential: r.cert && r.sig ? { cert: r.cert, sig: r.sig } : null }));
  tickets.sort((a, b) => a.event.startsAt.localeCompare(b.event.startsAt));
  return { tickets, transferred: meta ? JSON.parse(meta.value) : [], syncedAt: synced?.value ?? null };
}

/** Sincroniza con el servidor. Lanza ApiError(offline) si no hay red. */
export async function syncWallet() {
  const d = await db();
  const remote = await api<{ tickets: WalletTicket[]; transferred: TransferredTicket[] }>('/me/tickets');
  const key = await getHolderKey();
  const cached = new Map((await readCachedWallet()).tickets.map((t) => [t.id, t.credential]));

  for (const t of remote.tickets) {
    let cred = cached.get(t.id) ?? null;
    if (t.status === 'valid') {
      const c = cred ? parseCertificate(cred.cert) : undefined;
      // Pide material nuevo si no hay, si la versión cambió o si está ligado a otra clave.
      if (!c || c.ver !== t.version || c.hpk !== key.publicKeyB64) {
        try {
          const r = await api<{ cert: string; sig: string; version: number }>(`/tickets/${t.id}/credential`, { method: 'POST', body: { publicKey: key.publicKeyB64 } });
          cred = { cert: r.cert, sig: r.sig };
          t.version = r.version;
        } catch (e) {
          if (e instanceof ApiError && e.offline) throw e;
          cred = null;
        }
      }
    } else {
      cred = null; // usada/reembolsada/anulada: ya no se muestra código
    }
    t.credential = cred;
  }

  await d.withTransactionAsync(async () => {
    await d.runAsync('DELETE FROM tickets');
    for (const t of remote.tickets) {
      const { credential, ...rest } = t;
      await d.runAsync('INSERT INTO tickets (id, json, cert, sig, updated_at) VALUES (?, ?, ?, ?, ?)', t.id, JSON.stringify(rest), credential?.cert ?? null, credential?.sig ?? null, Date.now());
    }
    await d.runAsync(`INSERT OR REPLACE INTO meta (key, value) VALUES ('transferred', ?)`, JSON.stringify(remote.transferred));
    await d.runAsync(`INSERT OR REPLACE INTO meta (key, value) VALUES ('syncedAt', ?)`, new Date().toISOString());
  });
  return readCachedWallet();
}

export async function clearWallet() {
  const d = await db();
  await d.execAsync('DELETE FROM tickets; DELETE FROM meta;');
}
