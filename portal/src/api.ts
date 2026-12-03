// Cliente HTTP del portal: guarda la sesión en sessionStorage (se borra al cerrar la
// pestaña), renueva el access token con el refresh token cuando expira y normaliza errores.

export interface Session {
  accessToken: string;
  refreshToken: string;
  user: { id: string; email: string; fullName: string; role: 'attendee' | 'staff' | 'organizer' | 'admin' };
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

const BASE = '/api/v1';
const KEY = 'ticketing.session';
let session: Session | null = (() => {
  try {
    return JSON.parse(sessionStorage.getItem(KEY) ?? 'null');
  } catch {
    return null;
  }
})();
const listeners = new Set<(s: Session | null) => void>();

export function getSession() {
  return session;
}

export function onSession(fn: (s: Session | null) => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function setSession(s: Session | null) {
  session = s;
  try {
    if (s) sessionStorage.setItem(KEY, JSON.stringify(s));
    else sessionStorage.removeItem(KEY);
  } catch {
    /* almacenamiento no disponible: la sesión vive solo en memoria */
  }
  listeners.forEach((l) => l(s));
}

let refreshing: Promise<boolean> | null = null;
async function refresh(): Promise<boolean> {
  if (!session) return false;
  refreshing ??= fetch(`${BASE}/auth/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refreshToken: session.refreshToken }),
  })
    .then(async (r) => {
      if (!r.ok) return false;
      const b = await r.json();
      setSession({ accessToken: b.accessToken, refreshToken: b.refreshToken, user: b.user });
      return true;
    })
    .catch(() => false)
    .finally(() => (refreshing = null));
  return refreshing;
}

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown; idempotencyKey?: string } = {}, retry = true): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (session) headers.Authorization = `Bearer ${session.accessToken}`;
  if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;
  const res = await fetch(`${BASE}${path}`, { method: opts.method ?? 'GET', headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  if (res.status === 401 && retry && session && !path.startsWith('/auth/')) {
    if (await refresh()) return api<T>(path, opts, false);
    setSession(null);
  }
  if (res.status === 204) return undefined as T;
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, body?.error?.code ?? `HTTP_${res.status}`, body?.error?.message ?? res.statusText, body?.error?.details);
  return body as T;
}

/**
 * Lee un stream de Server-Sent Events con fetch (EventSource no permite el header
 * Authorization). Renueva el token una vez si el servidor responde 401. Resuelve cuando el
 * servidor cierra el stream; el llamador decide si reconectar.
 */
export async function stream(path: string, onEvent: (type: string, data: any) => void, signal: AbortSignal, retry = true): Promise<void> {
  const headers: Record<string, string> = { Accept: 'text/event-stream' };
  if (session) headers.Authorization = `Bearer ${session.accessToken}`;
  const res = await fetch(`${BASE}${path}`, { headers, signal });
  if (res.status === 401 && retry && session) {
    if (await refresh()) return stream(path, onEvent, signal, false);
    setSession(null);
  }
  if (!res.ok || !res.body) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(res.status, body?.error?.code ?? `HTTP_${res.status}`, body?.error?.message ?? res.statusText);
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += value;
    let i: number;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      let type = 'message';
      const data: string[] = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) type = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
      }
      if (data.length) {
        try {
          onEvent(type, JSON.parse(data.join('\n')));
        } catch {
          /* evento mal formado: se ignora */
        }
      }
    }
  }
}

export async function login(email: string, password: string) {
  const b = await api<Session>('/auth/login', { method: 'POST', body: { email, password } });
  if (b.user.role !== 'organizer' && b.user.role !== 'admin') {
    await fetch(`${BASE}/auth/logout`, { method: 'POST', headers: { Authorization: `Bearer ${b.accessToken}` } });
    throw new ApiError(403, 'FORBIDDEN', 'El portal es solo para organizadores y administradores');
  }
  setSession({ accessToken: b.accessToken, refreshToken: b.refreshToken, user: b.user });
}

export async function logout() {
  try {
    await api('/auth/logout', { method: 'POST' });
  } finally {
    setSession(null);
  }
}

export const money = (cents: number) => new Intl.NumberFormat('es-PA', { style: 'currency', currency: 'USD' }).format(cents / 100);
export const dt = (s?: string | null) => (s ? new Date(s).toLocaleString('es-PA', { dateStyle: 'short', timeStyle: 'short' }) : '—');
export const ago = (s?: string | null) => {
  if (!s) return 'nunca';
  const sec = Math.round((Date.now() - new Date(s).getTime()) / 1000);
  if (sec < 60) return `hace ${sec} s`;
  if (sec < 3600) return `hace ${Math.round(sec / 60)} min`;
  return `hace ${Math.round(sec / 3600)} h`;
};
