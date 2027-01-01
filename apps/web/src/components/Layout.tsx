import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, matchPath, NavLink, Outlet, useLocation } from 'react-router-dom';
import { api, apiDirect, CompanySelection, getCompanySelection, setCompanySelection } from '../api';
import { AppDef, appOfPath, useApps } from '../apps';
import { confirmLogout, useMeta, useSession } from '../session';
import { AppIcon } from './AppIcon';
import { ErrorBoundary } from './ErrorBoundary';
import { LoadErrorBar } from './LoadErrorBar';
import { OfflineBar } from './OfflineBar';
import { GlobalSearch } from './GlobalSearch';

export { modelLink } from '../apps';

/** Menüleiste wie in Odoo: links Hauptmenü und die Einträge der offenen App, rechts Unternehmen, Glocke, Benutzer. */
export function Layout() {
  const { me, logout } = useSession();
  const { error } = useMeta();
  const apps = useApps();
  const location = useLocation();
  const current = appOfPath(apps, location.pathname);
  // Seiten ohne eigene App (z. B. Benachrichtigungen) behalten die zuletzt benutzte App in der Leiste
  const [last, setLast] = useState<string | null>(null);
  useEffect(() => {
    if (current) setLast(current.name);
    else if (location.pathname === '/') setLast(null);
  }, [current, location.pathname]);
  const app = current ?? apps.find((a) => a.name === last);

  const qc = useQueryClient();
  const [selection, setSelection] = useState<CompanySelection>(() => {
    const s = getCompanySelection();
    return s !== 'all' && !me?.companies.some((c) => c.id === s) ? 'all' : s;
  });
  // ungelesene Benachrichtigungen (Glocke) – jede Minute und beim Zurückkehren ins Fenster
  const unread =
    useQuery({
      queryKey: ['notifications', 'count'],
      queryFn: () => api<{ unread: number }>('/notifications/count'),
      refetchInterval: 60_000,
      refetchOnWindowFocus: true,
      meta: { quiet: true },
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
    <div className="shell">
      <header className="topbar">
        <Link to="/" className="apps-btn" title="Hauptmenü" aria-label="Hauptmenü">
          <GridIcon />
        </Link>
        {app ? <AppMenu app={app} /> : <span className="topbar-brand">Kraken</span>}
        <div className="topbar-right">
          <GlobalSearch />
          {multi ? (
            <label className="topbar-company">
              <span className="sr-only">Unternehmen</span>
              <select value={String(selection)} onChange={(e) => switchCompany(e.target.value)} title="Unternehmen wechseln">
                {me!.companies.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
                <option value="all">Alle Unternehmen</option>
              </select>
            </label>
          ) : (
            <span className="topbar-company-name">{company?.name}</span>
          )}
          <NavLink to="/benachrichtigungen" className="topbar-bell" aria-label={unread ? `Benachrichtigungen, ${unread} ungelesen` : 'Benachrichtigungen'} title="Benachrichtigungen">
            <Bell />
            {unread > 0 && <span className="bell-count">{unread > 99 ? '99+' : unread}</span>}
          </NavLink>
          <Dropdown
            className="topbar-user"
            label={
              <>
                <span className="user-avatar" aria-hidden>
                  {initials(me?.name ?? '')}
                </span>
                <span className="topbar-user-name">{me?.name}</span>
              </>
            }
            title={me?.login}
          >
            {/* Name und Unternehmen stehen nur in der Leiste, wenn neben dem Menü Platz ist */}
            <p className="menu-note">
              <strong>{me?.name}</strong>
              {me?.login}
              {!multi && company && (
                <>
                  <br />
                  {company.name}
                </>
              )}
            </p>
            <Link to="/benachrichtigungen">Benachrichtigungen einstellen</Link>
            <Link to="/sicherheit">Anmeldung & Sicherheit</Link>
            <Link to="/kalender-abos">Kalender-Abos</Link>
            <button
              type="button"
              onClick={async () => {
                if (!(await confirmLogout())) return;
                // bei eingestelltem „auch beim Anbieter abmelden“ (z. B. Microsoft) dorthin weiter
                const r = await api<{ url: string | null }>('/auth/logout-url').catch(() => ({ url: null }));
                // die Sitzung auch auf dem Server beenden (ein kopiertes Token gilt dann nicht mehr)
                await apiDirect('/auth/logout', { method: 'POST', body: {} }).catch(() => undefined);
                logout();
                if (r.url) window.location.href = r.url;
              }}
            >
              Abmelden
            </button>
            <button
              type="button"
              title="Beendet die Anmeldung auf allen Geräten, z. B. nach Verlust eines Handys"
              onClick={async () => {
                if (!window.confirm('Auf allen Geräten abmelden (auch hier)?')) return;
                if (!(await confirmLogout())) return;
                await apiDirect('/auth/logout', { method: 'POST', body: { everywhere: true } }).catch(() => undefined);
                logout();
              }}
            >
              Überall abmelden
            </button>
          </Dropdown>
        </div>
      </header>
      <main className="main">
        <OfflineBar />
        <LoadErrorBar />
        {error ? <p className="banner error">Menü konnte nicht geladen werden: {String((error as Error).message)}</p> : (
          // key: ein Fehler auf einer Seite bleibt auf dieser Seite, das Menü geht weiter
          <ErrorBoundary key={location.pathname}>
            <Outlet />
          </ErrorBoundary>
        )}
      </main>
    </div>
  );
}

/** Platz für „Mehr“ samt Abstand */
const MORE_WIDTH = 90;

/**
 * Wie viele Menüpunkte nebeneinander passen: gemessen an einer unsichtbaren Kopie der Leiste. Eine feste Zahl passte auf
 * schmalen Fenstern nicht („Mehr“ lag unter der Suche) und ließ auf breiten Platz frei.
 * Passen neben langem Suchfeld und Namen nicht alle, bekommt die Leiste is-tight (styles.css): Menüpunkte gehen vor.
 */
function useFitting(count: number, key: string) {
  const nav = useRef<HTMLElement>(null);
  const measure = useRef<HTMLDivElement>(null);
  const [fits, setFits] = useState(count);
  useLayoutEffect(() => {
    const bar = nav.current?.parentElement;
    const update = () => {
      if (!nav.current?.clientWidth || !measure.current) return; // Handy: Leiste ausgeblendet
      const ends = Array.from(measure.current.children, (c) => (c as HTMLElement).offsetLeft + (c as HTMLElement).offsetWidth);
      const all = ends.at(-1) ?? 0;
      bar?.classList.remove('is-tight');
      if (all > nav.current.clientWidth) bar?.classList.add('is-tight');
      const room = nav.current.clientWidth;
      if (all <= room) return setFits(ends.length);
      setFits(ends.filter((e) => e <= room - MORE_WIDTH).length);
    };
    update();
    // erst im nächsten Bild: update() ändert selbst die Breite, die hier beobachtet wird
    let frame = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    });
    if (nav.current) ro.observe(nav.current);
    if (measure.current) ro.observe(measure.current); // Schrift nachgeladen
    return () => {
      ro.disconnect();
      cancelAnimationFrame(frame);
      bar?.classList.remove('is-tight');
    };
  }, [key, count]);
  return { nav, measure, fits };
}

/** App-Name und ihre Menüpunkte; auf dem Handy als aufklappbare Liste, was nicht in die Breite passt unter „Mehr“ */
function AppMenu({ app }: { app: AppDef }) {
  const first = app.entries[0];
  const { nav, measure, fits } = useFitting(app.entries.length, app.entries.map((e) => e.label).join('|'));
  const shown = app.entries.slice(0, fits);
  const more = app.entries.slice(fits);
  const { pathname } = useLocation();
  // Liegt ein Menüpunkt unter der Adresse eines anderen (Aufträge zuteilen /auftraege, Meine Aufträge /auftraege/meine), zählt der genauere
  const current = app.entries.filter((e) => e.to !== '/' && matchPath({ path: e.to, end: false }, pathname)).sort((a, b) => b.to.length - a.to.length)[0]?.to;
  // offene Seite steckt unter „Mehr“: dann „Mehr“ hervorheben, sonst zeigt die Leiste nicht, wo man ist
  const inMore = more.some((e) => e.to === current);
  const item = (e: AppDef['entries'][number]) => (
    <Link key={e.to} to={e.to} className={e.to === current ? 'active' : undefined} aria-current={e.to === current ? 'page' : undefined}>
      {e.label}
    </Link>
  );
  return (
    <>
      <Link to={first.to} className="topbar-app">
        <AppIcon icon={app.icon} app={app.name} size={26} />
        <span>{app.name}</span>
      </Link>
      <nav className="topbar-menu" aria-label={`Menü ${app.name}`} ref={nav}>
        <div className="topbar-measure" aria-hidden ref={measure}>
          {app.entries.map((e) => (
            <span key={e.to}>{e.label}</span>
          ))}
        </div>
        {shown.map(item)}
        {more.length > 0 && (
          <Dropdown className={`topbar-more${inMore ? ' is-current' : ''}`} label="Mehr" title="Weitere Menüpunkte">
            {more.map(item)}
          </Dropdown>
        )}
      </nav>
      {/* Handy: alle Punkte in einer Liste */}
      <Dropdown className="topbar-menu-mobile" label="Menü" title={`Menü ${app.name}`}>
        {app.entries.map(item)}
      </Dropdown>
    </>
  );
}

/** Aufklappmenü: schließt bei Klick daneben, Escape und Seitenwechsel */
export function Dropdown(props: { className?: string; disabled?: boolean; /** nach einer Auswahl schließen */ closeOnPick?: boolean; label: React.ReactNode; title?: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const location = useLocation();
  useEffect(() => setOpen(false), [location.pathname, location.search]);
  // ragt die Liste rechts aus dem Fenster (Knopf am Rand, Handy), so weit nach links rücken
  useLayoutEffect(() => {
    if (!open || !panel.current) return;
    const over = panel.current.getBoundingClientRect().right - (document.documentElement.clientWidth - 8);
    if (over > 0) panel.current.style.marginLeft = `${-over}px`;
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);
  return (
    <div className={`dropdown ${props.className ?? ''}${open ? ' is-open' : ''}`} ref={ref}>
      <button type="button" className="dropdown-btn" disabled={props.disabled} aria-expanded={open} aria-haspopup="menu" title={props.title} onClick={() => setOpen(!open)}>
        {props.label}
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M1.5 3.5 5 7l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      </button>
      {open && <div className="dropdown-panel" ref={panel} onClick={props.closeOnPick ? () => setOpen(false) : undefined}>{props.children}</div>}
    </div>
  );
}

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase())
    .join('');

function GridIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
      {[0, 7, 14].flatMap((y) => [0, 7, 14].map((x) => <rect key={`${x}${y}`} x={x + 1} y={y + 1} width="4.5" height="4.5" rx="1.2" fill="currentColor" />))}
    </svg>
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
