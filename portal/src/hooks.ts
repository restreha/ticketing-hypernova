import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, stream } from './api';

/** Carga un recurso; con intervalMs hace polling (datos "casi en tiempo real"). */
export function useResource<T>(path: string | null, intervalMs?: number) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(true);
  const alive = useRef(true);

  const load = useCallback(async () => {
    if (!path) return;
    try {
      const d = await api<T>(path);
      if (alive.current) {
        setData(d);
        setError(null);
      }
    } catch (e) {
      if (alive.current) setError(e instanceof ApiError ? e : new ApiError(0, 'NETWORK', 'No se pudo conectar con el servidor'));
    } finally {
      if (alive.current) setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    alive.current = true;
    setLoading(true);
    void load();
    if (!intervalMs) return () => void (alive.current = false);
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, intervalMs);
    return () => {
      alive.current = false;
      clearInterval(t);
    };
  }, [load, intervalMs]);

  return { data, error, loading, reload: load };
}

export type LiveMode = 'connecting' | 'live' | 'reconnecting';

/**
 * Panel de accesos en vivo: un stream SSE con el estado ("snapshot") y cada escaneo ("scan").
 * Si la conexión se corta, reconecta con espera creciente (1 s a 15 s). El servidor cierra el
 * stream cada 10 minutos a propósito: se reconecta solo, con el token vigente.
 */
export function useLiveAccess(eventId: string) {
  const [data, setData] = useState<any>(null);
  const [feed, setFeed] = useState<any[]>([]);
  const [mode, setMode] = useState<LiveMode>('connecting');
  const [error, setError] = useState<ApiError | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    let failures = 0;
    (async () => {
      while (!ctrl.signal.aborted) {
        try {
          await stream(
            `/admin/events/${eventId}/access/live`,
            (type, payload) => {
              failures = 0;
              setMode('live');
              setError(null);
              if (type === 'snapshot') setData(payload);
              else if (type === 'scan') setFeed((f) => [{ ...payload, receivedAt: Date.now() }, ...f].slice(0, 30));
            },
            ctrl.signal,
          );
        } catch (e) {
          if (ctrl.signal.aborted) return;
          if (e instanceof ApiError && e.status >= 400 && e.status < 500) {
            setError(e);
            return;
          }
          failures++;
        }
        if (ctrl.signal.aborted) return;
        setMode('reconnecting');
        await new Promise((r) => setTimeout(r, Math.min(15_000, 1000 * 2 ** failures)));
      }
    })();
    return () => ctrl.abort();
  }, [eventId]);

  return { data, feed, mode, error };
}
