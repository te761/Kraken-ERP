import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, ReactNode, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { api, ApiError, getToken, Me, ModelMeta, setToken } from './api';
import { cachePut, clearOffline, pendingCount, setOfflineOwner } from './offline';
import type { TotpSetup } from './components/TwoFactor';

/**
 * Antwort der Anmeldung: angemeldet (bei frisch eingerichtetem zweiten Faktor mit Wiederherstellungscodes, die erst noch gezeigt
 * werden) oder es fehlt noch der zweite Faktor – `code` = Code aus der App eingeben, `setup` = Pflicht laut Rolle, jetzt einrichten.
 */
export type LoginResult =
  | { token: string; user: Me; recoveryCodes?: string[]; recoveryLeft?: number }
  | { twoFactor: 'code' }
  | { twoFactor: 'setup'; setup: TotpSetup };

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
  /** Sitzung vorhanden, der Server antwortet aber gerade nicht (z. B. Neustart nach einem Update) – wird von selbst wiederholt */
  unavailable: boolean;
  /** meldet an, sobald alles da ist – außer es sind noch Wiederherstellungscodes zu zeigen (dann `accept`) */
  login: (login: string, password: string, code?: string) => Promise<LoginResult>;
  accept: (res: { token: string; user: Me }) => void;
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

/**
 * Wer angemeldet ist, auf dem Gerät merken – sonst startet die App ohne Netz nicht. Beim ersten Mal (gerade angemeldet) steht
 * noch nicht fest, wem der Zwischenspeicher gehört; api() konnte die Antwort dann nicht selbst ablegen.
 */
function remember(m: Me) {
  setOfflineOwner(m.id);
  void cachePut('/auth/me', m);
}

const Ctx = createContext<Session | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(!!getToken());
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    if (!getToken()) return;
    let timer: number | undefined;
    let stopped = false;
    const load = () =>
      api<Me>('/auth/me')
        .then((m) => {
          if (stopped) return;
          remember(m);
          setMe(m);
          setUnavailable(false);
        })
        .catch((err) => {
          if (stopped) return;
          // Nur eine abgelehnte Anmeldung führt zur Anmeldeseite. Störung (5xx) oder kein Netz: Sitzung behalten, wieder versuchen
          const status = err instanceof ApiError ? err.status : 0;
          const again = !!getToken() && (status === 0 || status >= 500 || status === 429);
          setUnavailable(again);
          if (again) timer = window.setTimeout(load, 4000);
        })
        .finally(() => !stopped && setLoading(false));
    void load();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, []);

  const logout = useCallback(
    (opts: { expired?: boolean } = {}) => {
      setToken(null);
      setMe(null);
      setUnavailable(false);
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

  const accept = useCallback((res: { token: string; user: Me }) => {
    setToken(res.token);
    remember(res.user);
    setMe(res.user);
  }, []);

  const login = useCallback(
    async (login: string, password: string, code?: string) => {
      const res = await api<LoginResult>('/auth/login', { method: 'POST', body: { login, password, ...(code ? { code } : {}) } });
      if ('token' in res && !res.recoveryCodes?.length) accept(res);
      return res;
    },
    [accept],
  );

  const value = useMemo(() => ({ me, loading, unavailable, login, accept, logout }), [me, loading, unavailable, login, accept, logout]);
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
