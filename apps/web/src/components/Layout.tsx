import { useEffect, useState } from 'react';
import { Link, NavLink, Outlet, useLocation } from 'react-router-dom';
import type { ModelMeta } from '../api';
import { useMeta, useSession } from '../session';
import { AppIcon } from './AppIcon';
import { OfflineBar } from './OfflineBar';

/** Modelle nach App gruppieren, Reihenfolge wie vom Server geliefert. */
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
  const { data: models, error } = useMeta();
  const [open, setOpen] = useState(false);
  const location = useLocation();
  useEffect(() => setOpen(false), [location.pathname]);

  const company = me?.companies.find((c) => c.id === me.companyId);

  return (
    <div className={`shell${open ? ' nav-open' : ''}`}>
      <aside className="rail" aria-label="Hauptnavigation">
        <Link to="/" className="rail-brand">
          <AppIcon icon="kraken" app="Kraken" size={38} />
          <span>
            <strong>Kraken</strong>
            <small>{company?.name}</small>
          </span>
        </Link>
        <nav className="rail-nav">
          {models?.some((m) => m.name === 'assignment') && (
            <div className="rail-app">
              <div className="rail-app-name">Außendienst</div>
              <ul>
                <li>
                  <NavLink to="/heute"><AppIcon icon="sun" app="Außendienst" size={22} />Mein Tag</NavLink>
                </li>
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
                {list.map((m) => (
                  <li key={m.name}>
                    <NavLink to={`/m/${m.name}`}><AppIcon icon={m.icon} app={m.app} size={22} />{m.labelPlural}</NavLink>
                  </li>
                ))}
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
      <main className="main">
        <OfflineBar />
        {error ? <p className="banner error">Menü konnte nicht geladen werden: {String((error as Error).message)}</p> : <Outlet />}
      </main>
    </div>
  );
}
