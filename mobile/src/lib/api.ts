import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';

/**
 * Cliente HTTP de la app. URL del backend: EXPO_PUBLIC_API_URL (ver mobile/.env.example).
 * Los tokens viven en SecureStore (Keychain / Keystore), nunca en AsyncStorage.
 */
export const API_URL = (process.env.EXPO_PUBLIC_API_URL ?? 'http://10.0.2.2:3000/api/v1').replace(/\/$/, '');

export type Role = 'attendee' | 'staff' | 'organizer' | 'admin';
export interface User {
  id: string;
  email: string;
  fullName: string;
  role: Role;
}
interface Tokens {
  accessToken: string;
  refreshToken: string;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: any,
  ) {
    super(message);
  }
  /** Sin red o servidor inalcanzable: la app pasa a modo offline. */
  get offline() {
    return this.status === 0;
  }
}

const TOKENS_KEY = 'auth.tokens.v1';
let tokens: Tokens | null = null;
let onLogout: (() => void) | null = null;
/** Diferencia reloj servidor - reloj local (ms). Se usa para el sello del código rotativo. */
let serverOffsetMs = 0;

export async function loadTokens() {
  const raw = await SecureStore.getItemAsync(TOKENS_KEY);
  tokens = raw ? JSON.parse(raw) : null;
  return tokens;
}

async function saveTokens(t: Tokens | null) {
  tokens = t;
  if (t) await SecureStore.setItemAsync(TOKENS_KEY, JSON.stringify(t));
  else await SecureStore.deleteItemAsync(TOKENS_KEY);
}

export function setLogoutHandler(fn: () => void) {
  onLogout = fn;
}

export function serverNowSec() {
  return Math.floor((Date.now() + serverOffsetMs) / 1000);
}

export function newIdempotencyKey() {
  return `m-${Crypto.randomUUID()}`;
}

let refreshing: Promise<boolean> | null = null;
async function refresh(): Promise<boolean> {
  if (!tokens) return false;
  refreshing ??= (async () => {
    try {
      const r = await fetch(`${API_URL}/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: tokens!.refreshToken }),
      });
      if (!r.ok) return false;
      const b = await r.json();
      await saveTokens({ accessToken: b.accessToken, refreshToken: b.refreshToken });
      return true;
    } catch {
      return false;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

export async function api<T = any>(
  path: string,
  opts: { method?: string; body?: unknown; idempotencyKey?: string; timeoutMs?: number } = {},
  retry = true,
): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (tokens) headers.Authorization = `Bearer ${tokens.accessToken}`;
  if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 15000);
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: ctrl.signal,
    });
  } catch {
    throw new ApiError(0, 'OFFLINE', 'Sin conexión con el servidor');
  } finally {
    clearTimeout(timer);
  }
  const date = res.headers.get('date');
  if (date) serverOffsetMs = new Date(date).getTime() - Date.now();
  if (res.status === 401 && retry && tokens && !path.startsWith('/auth/login')) {
    if (await refresh()) return api<T>(path, opts, false);
    await saveTokens(null);
    onLogout?.();
  }
  if (res.status === 204) return undefined as T;
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, body?.error?.code ?? `HTTP_${res.status}`, body?.error?.message ?? 'Error', body?.error?.details);
  return body as T;
}

export async function login(email: string, password: string): Promise<User> {
  const b = await api<Tokens & { user: User }>('/auth/login', { method: 'POST', body: { email, password } });
  await saveTokens({ accessToken: b.accessToken, refreshToken: b.refreshToken });
  return b.user;
}

export async function register(email: string, password: string, fullName: string): Promise<User> {
  const b = await api<Tokens & { user: User }>('/auth/register', { method: 'POST', body: { email, password, fullName } });
  await saveTokens({ accessToken: b.accessToken, refreshToken: b.refreshToken });
  return b.user;
}

export async function me(): Promise<User> {
  return api<User>('/auth/me');
}

export async function logout() {
  try {
    await api('/auth/logout', { method: 'POST', timeoutMs: 5000 });
  } catch {
    /* sin red: igual borramos la sesión local */
  }
  await saveTokens(null);
}

export const money = (cents: number) => `US$ ${(cents / 100).toFixed(2)}`;
export const when = (iso: string) =>
  new Date(iso).toLocaleString('es-PA', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
