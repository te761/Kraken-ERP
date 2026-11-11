import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, ReactNode, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { api, getToken, Me, ModelMeta, setToken } from './api';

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
  logout: () => void;
}

const Ctx = createContext<Session | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(!!getToken());

  useEffect(() => {
    if (!getToken()) return;
    api<Me>('/auth/me')
      .then(setMe)
      .catch(() => setMe(null))
      .finally(() => setLoading(false));
  }, []);

  const logout = useCallback(() => {
    setToken(null);
    setMe(null);
    qc.clear();
  }, [qc]);

  useEffect(() => {
    const onLogout = () => logout();
    window.addEventListener('erp:logout', onLogout);
    return () => window.removeEventListener('erp:logout', onLogout);
  }, [logout]);

  const login = useCallback(async (login: string, password: string) => {
    const res = await api<{ token: string; user: Me }>('/auth/login', { method: 'POST', body: { login, password } });
    setToken(res.token);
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
