'use client';

import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import type { AuthResponse, LoginBody, MeResponse, RegisterBody } from '@revenue-os/shared';
import { api, ApiError, refreshSession, setAccessToken } from './api';

type Status = 'loading' | 'authenticated' | 'anonymous';

interface AuthState {
  status: Status;
  me: MeResponse | null;
  login: (b: LoginBody) => Promise<void>;
  register: (b: RegisterBody) => Promise<void>;
  logout: () => Promise<void>;
  /** reload the signed-in user after a token was set elsewhere (demo buttons) */
  refresh: () => Promise<void>;
}

const Ctx = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status>('loading');
  const [me, setMe] = useState<MeResponse | null>(null);

  const loadMe = useCallback(async () => {
    setMe(await api<MeResponse>('/auth/me'));
    setStatus('authenticated');
  }, []);

  // Silent session restore on page load via the httpOnly refresh cookie. Only "no valid
  // session" (401/403) means anonymous; a 429, 5xx or network blip is retried with backoff
  // instead of bouncing the user to the login page.
  useEffect(() => {
    void (async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          if (!(await refreshSession())) return setStatus('anonymous');
          await loadMe();
          return;
        } catch (e) {
          if ((e instanceof ApiError && e.status === 401) || attempt >= 4)
            return setStatus('anonymous');
          await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
        }
      }
    })();
  }, [loadMe]);

  const login = useCallback(
    async (b: LoginBody) => {
      const r = await api<AuthResponse>('/auth/login', { method: 'POST', body: JSON.stringify(b) });
      setAccessToken(r.accessToken);
      await loadMe();
    },
    [loadMe],
  );

  const register = useCallback(
    async (b: RegisterBody) => {
      const r = await api<AuthResponse>('/auth/register', {
        method: 'POST',
        body: JSON.stringify(b),
      });
      setAccessToken(r.accessToken);
      await loadMe();
    },
    [loadMe],
  );

  const logout = useCallback(async () => {
    await api('/auth/logout', { method: 'POST' }).catch(() => undefined);
    setAccessToken(null);
    setMe(null);
    setStatus('anonymous');
  }, []);

  const refresh = useCallback(async () => {
    await loadMe().catch(() => setStatus('anonymous'));
  }, [loadMe]);

  return (
    <Ctx.Provider value={{ status, me, login, register, logout, refresh }}>{children}</Ctx.Provider>
  );
}

export function useAuth(): AuthState {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAuth must be used inside AuthProvider');
  return v;
}
