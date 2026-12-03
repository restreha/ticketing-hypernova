import { useCallback, useEffect, useState } from 'react';
import { ApiError } from './api';
import { readCachedWallet, syncWallet, TransferredTicket, WalletTicket } from './wallet';

/** Muestra primero la copia local (instantáneo, sirve sin red) y luego sincroniza. */
export function useWallet() {
  const [tickets, setTickets] = useState<WalletTicket[] | null>(null);
  const [transferred, setTransferred] = useState<TransferredTicket[]>([]);
  const [syncedAt, setSyncedAt] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [refreshing, setRefreshing] = useState(false);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const w = await syncWallet();
      setTickets(w.tickets);
      setTransferred(w.transferred);
      setSyncedAt(w.syncedAt);
      setOffline(false);
      setError(null);
    } catch (e) {
      if (e instanceof ApiError && e.offline) setOffline(true);
      else setError(e);
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    readCachedWallet().then((w) => {
      setTickets((cur) => cur ?? w.tickets);
      setTransferred((cur) => (cur.length ? cur : w.transferred));
      setSyncedAt(w.syncedAt);
    });
    void refresh();
  }, [refresh]);

  return { tickets, transferred, syncedAt, offline, error, refreshing, refresh };
}
