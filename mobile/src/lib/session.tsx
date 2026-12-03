import { createContext, ReactNode, useCallback, useContext, useEffect, useState } from 'react';
import * as SecureStore from 'expo-secure-store';
import { ApiError, loadTokens, login as apiLogin, logout as apiLogout, me, register as apiRegister, setLogoutHandler, User } from './api';

const USER_KEY = 'auth.user.v1';

interface SessionCtx {
  user: User | null;
  ready: boolean;
  login: (email: string, password: string) => Promise<void>;
  register: (email: string, password: string, fullName: string) => Promise<void>;
  logout: () => Promise<void>;
}

const Ctx = createContext<SessionCtx | null>(null);

/**
 * Sesión. El usuario se cachea en SecureStore para poder abrir la app sin red
 * (billetera y escáner offline). Al haber red se revalida con /auth/me.
 */
export function SessionProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [ready, setReady] = useState(false);

  const persist = useCallback(async (u: User | null) => {
    setUser(u);
    if (u) await SecureStore.setItemAsync(USER_KEY, JSON.stringify(u));
    else await SecureStore.deleteItemAsync(USER_KEY);
  }, []);

  useEffect(() => {
    setLogoutHandler(() => void persist(null));
    (async () => {
      const t = await loadTokens();
      const cached = await SecureStore.getItemAsync(USER_KEY);
      if (t && cached) setUser(JSON.parse(cached));
      setReady(true);
      if (t) {
        try {
          await persist(await me());
        } catch (e) {
          if (e instanceof ApiError && !e.offline && e.status === 401) await persist(null);
        }
      }
    })();
  }, [persist]);

  const value: SessionCtx = {
    user,
    ready,
    login: async (email, password) => persist(await apiLogin(email, password)),
    register: async (email, password, fullName) => persist(await apiRegister(email, password, fullName)),
    logout: async () => {
      await apiLogout();
      await persist(null);
    },
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession() {
  const c = useContext(Ctx);
  if (!c) throw new Error('SessionProvider faltante');
  return c;
}
