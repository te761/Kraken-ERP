import { useQueries } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, getCompanySelection, ListResult, ModelMeta } from '../api';
import { AppIcon } from '../components/AppIcon';
import { groupByApp, modelLink } from '../components/Layout';
import { useMeta, useSession } from '../session';

/** Was auf der Kachel als „zu erledigen“ zählt (roter Punkt) */
const todayIso = () => new Date().toLocaleDateString('sv-SE');
const TODO: Record<string, { filter: () => string; label: string }> = {
  measurement: { filter: () => 'f.state=submitted', label: 'zur Prüfung' },
  invoice: { filter: () => `f.state=posted&f.kind=invoice&f.dueDate__lt=${todayIso()}`, label: 'überfällig' },
  work_report: { filter: () => 'f.state=draft', label: 'offen' },
  material_request: { filter: () => 'f.state=to_approve', label: 'zur Freigabe' },
  purchase_order: { filter: () => 'f.state=to_approve', label: 'zur Freigabe' },
  stock_inventory: { filter: () => 'f.state=counting', label: 'Zählung läuft' },
  vendor_bill: { filter: () => 'f.state=draft', label: 'zu prüfen' },
  inbox_message: { filter: () => 'f.state=error', label: 'nicht verarbeitet' },
  vehicle_maintenance: { filter: () => `f.state=planned&f.plannedDate__lt=${todayIso()}`, label: 'überfällig' },
  // Tage mit Hinweisen (vor 7 Uhr, automatisch beendet, über 10 Std., Ruhezeit …), die noch niemand geprüft hat
  attendance_day: { filter: () => 'f.reviewed=false&f.flags=early,auto,over10h,rest,sunday_holiday,missing', label: 'zu prüfen' },
  leave: { filter: () => 'f.state=requested', label: 'zur Genehmigung' },
  finding: { filter: () => `f.closedAt=null&f.deadline__lt=${todayIso()}`, label: 'Frist überschritten' },
  measurement_sheet: { filter: () => 'f.state=new,assigned,error', label: 'zu prüfen' },
  bank_statement: { filter: () => 'f.openCount__gte=1', label: 'mit offenen Umsätzen' },
};

/** Schnellzugriff unten im Dock, falls vorhanden */
const DOCK = ['assignment', 'task', 'work_report', 'measurement', 'invoice', 'partner'];

function greeting() {
  const h = new Date().getHours();
  return h < 11 ? 'Guten Morgen' : h < 18 ? 'Guten Tag' : 'Guten Abend';
}

export function Home() {
  const { me } = useSession();
  const { data: models = [] } = useMeta();
  const visible = models.filter((m) => !m.hideInMenu);
  const todo = visible.filter((m) => TODO[m.name]);
  const counts = useQueries({
    queries: todo.map((m) => ({
      queryKey: ['count', m.name, 'todo'],
      queryFn: () => api<ListResult>(`/models/${m.name}?limit=1&${TODO[m.name].filter()}`),
    })),
  });
  const todoOf = (name: string) => counts[todo.findIndex((m) => m.name === name)]?.data?.total ?? 0;
  const hasField = models.some((m) => m.name === 'assignment');
  const mayLeave = !!me && (me.permissions.includes('*') || me.permissions.includes('leave.self'));
  const sel = getCompanySelection();
  const company = sel === 'all' ? null : me?.companies.find((c) => c.id === sel);
  const companyLabel = company?.name ?? ((me?.companies.length ?? 0) > 1 ? 'Alle Unternehmen' : me?.companies.find((c) => c.id === me.companyId)?.name);
  const dock = DOCK.map((n) => visible.find((m) => m.name === n)).filter((m): m is ModelMeta => !!m);

  const tile = (m: ModelMeta, size = 64) => {
    const n = TODO[m.name] ? todoOf(m.name) : 0;
    return (
      <li key={m.name}>
        <Link className="launcher-tile" to={modelLink(m.name)} title={n ? `${n} ${TODO[m.name].label}` : undefined}>
          <AppIcon icon={m.icon} app={m.app} size={size} />
          {n > 0 && (
            <span className="launcher-badge" aria-label={`${n} ${TODO[m.name].label}`}>
              {n > 99 ? '99+' : n}
            </span>
          )}
          <span>{m.labelPlural}</span>
        </Link>
      </li>
    );
  };

  return (
    <div className="launcher">
      <div className="launcher-panel">
        <header className="launcher-head">
          <h1>
            {greeting()}, {me?.name.split(' ')[0]}
          </h1>
          <p>{companyLabel}</p>
        </header>
        <div className="launcher-groups">
          {groupByApp(models).map(([app, list]) => (
            <section className="launcher-group" key={app} aria-label={app}>
              <h2>{app}</h2>
              <ul className="launcher-grid">
                {app === 'Außendienst' && hasField && (
                  <li>
                    <Link className="launcher-tile" to="/heute">
                      <AppIcon icon="sun" app="Außendienst" size={64} />
                      <span>Mein Tag</span>
                    </Link>
                  </li>
                )}
                {((app === 'Außendienst' && hasField) || (app === 'Zeiterfassung' && !hasField)) && mayLeave && (
                  <li>
                    <Link className="launcher-tile" to="/urlaub">
                      <AppIcon icon="calendar" app="Zeiterfassung" size={64} />
                      <span>Mein Urlaub</span>
                    </Link>
                  </li>
                )}
                {app === 'Lager' && list.some((m) => m.name === 'stock_location') && (
                  <li>
                    <Link className="launcher-tile" to="/scan">
                      <AppIcon icon="scan" app="Lager" size={64} />
                      <span>Scannen</span>
                    </Link>
                  </li>
                )}
                {list.map((m) => tile(m))}
                {app === 'Faktura' && list.some((m) => m.name === 'invoice') && (
                  <li>
                    <Link className="launcher-tile" to="/geschaeftsbereiche">
                      <AppIcon icon="sitemap" app="Faktura" size={64} />
                      <span>Geschäftsbereiche</span>
                    </Link>
                  </li>
                )}
                {app === 'Faktura' && list.some((m) => m.name === 'bank_statement') && (
                  <li>
                    <Link className="launcher-tile" to="/bank">
                      <AppIcon icon="bank" app="Faktura" size={64} />
                      <span>Bankabgleich</span>
                    </Link>
                  </li>
                )}
                {app === 'Einstellungen' && me?.permissions.includes('*') && (
                  <li>
                    <a className="launcher-tile" href="/prozesse/" target="_blank" rel="noopener">
                      <AppIcon icon="flow" app="Einstellungen" size={64} />
                      <span>Prozesse (Node-RED)</span>
                    </a>
                  </li>
                )}
              </ul>
            </section>
          ))}
        </div>
        {dock.length > 2 && (
          <ul className="dock" aria-label="Schnellzugriff">
            {dock.map((m) => tile(m, 52))}
          </ul>
        )}
      </div>
    </div>
  );
}
