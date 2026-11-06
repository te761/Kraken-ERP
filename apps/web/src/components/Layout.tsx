import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, CompanySelection, getCompanySelection, setCompanySelection } from '../api';
import { Link, NavLink, Outlet, useLocation } from 'react-router-dom';
import type { ModelMeta } from '../api';
import { useMeta, useSession } from '../session';
import { AppIcon } from './AppIcon';
import { OfflineBar } from './OfflineBar';

/** Modelle nach App gruppieren, Reihenfolge wie vom Server geliefert. */
/** Modelle mit eigener Arbeitsseite statt der Liste */
const MODEL_PAGES: Record<string, string> = { measurement_sheet: '/aufmassblaetter' };
export const modelLink = (name: string) => MODEL_PAGES[name] ?? `/m/${name}`;

export function groupByApp(models: ModelMeta[]) {
  const apps = new Map<string, ModelMeta[]>();
  for (const m of models) {
    if (m.hideInMenu) continue;
    if (!apps.has(m.app)) apps.set(m.app, []);
    apps.get(m.app)!.push(m);
  }
  return [...apps.entries()];
}

export function Layout() {
  const { me, logout } = useSession();
  // eigener Urlaub (Recht leave.self) – Vorgesetzte entscheiden ebenfalls dort
  const mayLeave = !!me && (me.permissions.includes('*') || me.permissions.includes('leave.self'));
  const { data: models, error } = useMeta();
  const [open, setOpen] = useState(false);
  const location = useLocation();
  useEffect(() => setOpen(false), [location.pathname]);

  const qc = useQueryClient();
  const [selection, setSelection] = useState<CompanySelection>(() => {
    const s = getCompanySelection();
    return s !== 'all' && !me?.companies.some((c) => c.id === s) ? 'all' : s;
  });
  // ungelesene Benachrichtigungen (Glocke) – jede Minute und beim Zurückkehren ins Fenster
  const unread = useQuery({
    queryKey: ['notifications', 'count'],
    queryFn: () => api<{ unread: number }>('/notifications/count'),
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
    enabled: !!me,
  }).data?.unread ?? 0;
  const multi = (me?.companies.length ?? 0) > 1;
  const company = me?.companies.find((c) => c.id === (selection === 'all' ? me.companyId : selection));
  const switchCompany = (v: string) => {
    const sel: CompanySelection = v === 'all' ? 'all' : Number(v);
    setCompanySelection(sel);
    setSelection(sel);
    // alles neu laden, was unter der alten Auswahl geholt wurde (die Anmeldung bleibt)
    void qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'me' });
  };

  return (
    <div className={`shell${open ? ' nav-open' : ''}`}>
      <aside className="rail" aria-label="Hauptnavigation">
        <Link to="/" className="rail-brand">
          <AppIcon icon="kraken" app="Kraken" size={38} />
          <span>
            <strong>Kraken</strong>
            {!multi && <small>{company?.name}</small>}
          </span>
        </Link>
        {multi && (
          <label className="rail-company">
            <span className="sr-only">Unternehmen</span>
            <select value={String(selection)} onChange={(e) => switchCompany(e.target.value)} title="Unternehmen wechseln">
              {me!.companies.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
              <option value="all">Alle Unternehmen</option>
            </select>
          </label>
        )}
        <NavLink to="/benachrichtigungen" className="rail-bell">
          <Bell />
          <span>Benachrichtigungen</span>
          {unread > 0 && <span className="bell-count" aria-label={`${unread} ungelesen`}>{unread > 99 ? '99+' : unread}</span>}
        </NavLink>
        <nav className="rail-nav">
          {models?.some((m) => m.name === 'assignment') && (
            <div className="rail-app">
              <div className="rail-app-name">Außendienst</div>
              <ul>
                <li>
                  <NavLink to="/heute"><AppIcon icon="sun" app="Außendienst" size={22} />Mein Tag</NavLink>
                </li>
                {mayLeave && (
                  <li>
                    <NavLink to="/urlaub"><AppIcon icon="calendar" app="Zeiterfassung" size={22} />Mein Urlaub</NavLink>
                  </li>
                )}
                {models.filter((m) => m.app === 'Außendienst' && !m.hideInMenu).map((m) => (
                  <li key={m.name}>
                    <NavLink to={`/m/${m.name}`}><AppIcon icon={m.icon} app={m.app} size={22} />{m.labelPlural}</NavLink>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {groupByApp((models ?? []).filter((m) => !(m.app === 'Außendienst' && models?.some((x) => x.name === 'assignment')))).map(([app, list]) => (
            <div className="rail-app" key={app}>
              <div className="rail-app-name">{app}</div>
              <ul>
                {app === 'Zeiterfassung' && mayLeave && !models?.some((m) => m.name === 'assignment') && (
                  <li>
                    <NavLink to="/urlaub"><AppIcon icon="calendar" app="Zeiterfassung" size={22} />Mein Urlaub</NavLink>
                  </li>
                )}
                {app === 'Lager' && list.some((m) => m.name === 'stock_location') && (
                  <li>
                    <NavLink to="/scan"><AppIcon icon="scan" app="Lager" size={22} />Scannen</NavLink>
                  </li>
                )}
                {list.map((m) => (
                  <li key={m.name}>
                    <NavLink to={modelLink(m.name)}><AppIcon icon={m.icon} app={m.app} size={22} />{m.labelPlural}</NavLink>
                  </li>
                ))}
                {app === 'Faktura' && list.some((m) => m.name === 'bank_statement') && (
                  <li>
                    <NavLink to="/bank"><AppIcon icon="bank" app="Faktura" size={22} />Bankabgleich</NavLink>
                  </li>
                )}
                {app === 'Faktura' && list.some((m) => m.name === 'invoice') && (
                  <li>
                    <NavLink to="/geschaeftsbereiche"><AppIcon icon="sitemap" app="Faktura" size={22} />Geschäftsbereiche</NavLink>
                  </li>
                )}
              </ul>
            </div>
          ))}
        </nav>
        <div className="rail-user">
          <span title={me?.login}>{me?.name}</span>
          <button type="button" className="link-btn" onClick={logout}>
            Abmelden
          </button>
        </div>
      </aside>
      <button type="button" className="nav-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
        {open ? 'Menü schließen' : 'Menü'}
      </button>
      <Link to="/benachrichtigungen" className="bell-mobile" aria-label={unread ? `Benachrichtigungen, ${unread} ungelesen` : 'Benachrichtigungen'}>
        <Bell />
        {unread > 0 && <span className="bell-count">{unread > 99 ? '99+' : unread}</span>}
      </Link>
      <main className="main">
        <OfflineBar />
        {error ? <p className="banner error">Menü konnte nicht geladen werden: {String((error as Error).message)}</p> : <Outlet />}
      </main>
    </div>
  );
}

function Bell() {
  return (
    <svg className="bell-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
    </svg>
  );
}
