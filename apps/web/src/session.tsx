import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, ReactNode, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { api, getToken, Me, ModelMeta, setToken } from './api';
import { clearOffline, pendingCount, setOfflineOwner } from './offline';

/** Rückkehr vom Anmeldedienst (OIDC): Sitzung oder Fehler steht im Adress-Fragment; danach aus der Adresse entfernen */
export let ssoError: string | null = null;
(function consumeSsoFragment() {
  const h = window.location.hash;
  if (!h.startsWith('#sso=') && !h.startsWith('#ssoerror=')) return;
  const [k, v] = h.slice(1).split('=');
  if (k === 'sso') setToken(v);
  else ssoError = decodeURIComponent(v ?? '');
  window.history.replaceState(null, '', window.location.pathname + window.location.search);
})();

interface Session {
  me: Me | null;
  loading: boolean;
  login: (login: string, password: string) => Promise<void>;
  /** expired: Sitzung abgelaufen (eigene Vormerkungen bleiben); sonst bewusstes Abmelden (alles Offline-Gespeicherte wird gelöscht) */
  logout: (opts?: { expired?: boolean }) => void;
}

/**
 * Vor dem bewussten Abmelden: Gibt es noch nicht übertragene Änderungen, nachfragen – beim Abmelden werden sie gelöscht.
 * true = abmelden.
 */
export async function confirmLogout(): Promise<boolean> {
  const n = await pendingCount();
  if (!n) return true;
  return window.confirm(
    `${n} ${n === 1 ? 'Änderung ist' : 'Änderungen sind'} noch nicht übertragen (ohne Netz vorgemerkt). Beim Abmelden ${n === 1 ? 'geht sie' : 'gehen sie'} verloren. Trotzdem abmelden?`,
  );
}

const Ctx = createContext<Session | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(!!getToken());

  useEffect(() => {
    if (!getToken()) return;
    api<Me>('/auth/me')
      .then((m) => {
        setOfflineOwner(m.id);
        setMe(m);
      })
      .catch(() => setMe(null))
      .finally(() => setLoading(false));
  }, []);

  const logout = useCallback(
    (opts: { expired?: boolean } = {}) => {
      setToken(null);
      setMe(null);
      qc.clear();
      // gelesene Daten nie für die nächste Person auf dem Gerät liegen lassen
      void clearOffline({ keepQueue: !!opts.expired }).then(() => setOfflineOwner(null));
    },
    [qc],
  );

  useEffect(() => {
    const onLogout = () => logout({ expired: true });
    window.addEventListener('erp:logout', onLogout);
    return () => window.removeEventListener('erp:logout', onLogout);
  }, [logout]);

  const login = useCallback(async (login: string, password: string) => {
    const res = await api<{ token: string; user: Me }>('/auth/login', { method: 'POST', body: { login, password } });
    setToken(res.token);
    setOfflineOwner(res.user.id);
    setMe(res.user);
  }, []);

  const value = useMemo(() => ({ me, loading, login, logout }), [me, loading, login, logout]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession() {
  const s = useContext(Ctx);
  if (!s) throw new Error('SessionProvider fehlt');
  return s;
}

export function useMeta() {
  const { me } = useSession();
  return useQuery({
    queryKey: ['meta', me?.id],
    queryFn: () => api<ModelMeta[]>('/meta'),
    enabled: !!me,
    staleTime: Infinity,
  });
}

export function useModel(name: string | undefined) {
  const { data } = useMeta();
  return data?.find((m) => m.name === name);
}
