import { useQueries } from '@tanstack/react-query';
import { type CSSProperties, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, getCompanySelection, ListResult, ModelMeta } from '../api';
import { AppDef, AppEntry, modelLink, useApps } from '../apps';
import { AppIcon } from '../components/AppIcon';
import { useMeta, useSession } from '../session';

/**
 * Was auf der Kachel als „zu erledigen“ zählt (roter Punkt) und oben in der Liste steht.
 * rank: 1 = Frist vorbei (zuerst, rot), 2 = heute dran, ohne Angabe = wartet ohne Frist
 */
const todayIso = () => new Date().toLocaleDateString('sv-SE');
const TODO: Record<string, { filter: () => string; label: string; rank?: 1 | 2 }> = {
  measurement: { filter: () => 'f.state=submitted', label: 'zur Prüfung' },
  invoice: { filter: () => `f.state=posted&f.kind=invoice&f.dueDate__lt=${todayIso()}`, label: 'überfällig', rank: 1 },
  work_report: { filter: () => 'f.state=draft', label: 'offen' },
  material_request: { filter: () => 'f.state=to_approve', label: 'zur Freigabe' },
  purchase_order: { filter: () => 'f.state=to_approve', label: 'zur Freigabe' },
  stock_inventory: { filter: () => 'f.state=counting', label: 'Zählung läuft' },
  vendor_bill: { filter: () => 'f.state=draft', label: 'zu prüfen' },
  inbox_message: { filter: () => 'f.state=error', label: 'nicht verarbeitet' },
  vehicle_maintenance: { filter: () => `f.state=planned&f.plannedDate__lt=${todayIso()}`, label: 'überfällig', rank: 1 },
  // Tage mit Hinweisen (vor 7 Uhr, automatisch beendet, über 10 Std., Ruhezeit …), die noch niemand geprüft hat
  attendance_day: { filter: () => 'f.reviewed=false&f.flags=early,auto,offline,over10h,rest,sunday_holiday,missing,leave_work', label: 'zu prüfen' },
  leave: { filter: () => 'f.state=requested', label: 'zur Genehmigung' },
  expense: { filter: () => 'f.state=submitted', label: 'zur Prüfung' },
  finding: { filter: () => `f.closedAt=null&f.deadline__lt=${todayIso()}`, label: 'Frist überschritten', rank: 1 },
  measurement_sheet: { filter: () => 'f.state=new,assigned,error', label: 'zu prüfen' },
  bank_statement: { filter: () => 'f.openCount__gte=1', label: 'mit offenen Umsätzen' },
  lead: { filter: () => `f.state=open&f.nextActionOn__lte=${todayIso()}`, label: 'zur Wiedervorlage', rank: 2 },
};

/** So viele Einträge zeigt „Zu erledigen“ auf dem Handy, bevor man aufklappt (styles.css blendet ab dem fünften aus) */
const TODO_PHONE = 4;

/** Schnellzugriff unten im Dock, falls vorhanden */
const DOCK = ['assignment', 'task', 'work_report', 'measurement', 'invoice', 'partner'];

function greeting() {
  const h = new Date().getHours();
  return h < 11 ? 'Guten Morgen' : h < 18 ? 'Guten Tag' : 'Guten Abend';
}

export function Home() {
  const { me } = useSession();
  const { data: models = [] } = useMeta();
  const apps = useApps();
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const [allTasks, setAllTasks] = useState(false);
  const visible = models.filter((m) => !m.hideInMenu);
  const todo = visible.filter((m) => TODO[m.name]);
  const counts = useQueries({
    queries: todo.map((m) => ({
      queryKey: ['count', m.name, 'todo'],
      queryFn: () => api<ListResult>(`/models/${m.name}?limit=1&${TODO[m.name].filter()}`),
    })),
  });
  const todoOf = (name: string) => counts[todo.findIndex((m) => m.name === name)]?.data?.total ?? 0;
  const sel = getCompanySelection();
  const company = sel === 'all' ? null : me?.companies.find((c) => c.id === sel);
  const companyLabel = company?.name ?? ((me?.companies.length ?? 0) > 1 ? 'Alle Unternehmen' : me?.companies.find((c) => c.id === me.companyId)?.name);
  const dock = DOCK.map((n) => visible.find((m) => m.name === n)).filter((m): m is ModelMeta => !!m);
  const open = (e: AppEntry) => navigate(e.to);
  const appTodo = (a: AppDef) => a.models.reduce((n, m) => n + (TODO[m.name] ? todoOf(m.name) : 0), 0);
  const tasks = todo.map((m) => ({ m, n: todoOf(m.name) })).filter((x) => x.n > 0).sort((a, b) => (TODO[a.m.name].rank ?? 3) - (TODO[b.m.name].rank ?? 3));
  // Die Liste steht über den Apps: erst zeigen, wenn alle Zahlen da sind, sonst rutschen die Kacheln beim Antippen weg
  const counting = counts.some((c) => c.isLoading);

  // Menü durchsuchen wie in Odoo: Tippen findet jeden Menüpunkt aller Apps
  const term = q.trim().toLowerCase();
  const hits = term
    ? apps.flatMap((a) => a.entries.filter((e) => e.label.toLowerCase().includes(term) || a.name.toLowerCase().includes(term)).map((e) => ({ a, e })))
    : [];

  return (
    <div className="launcher">
      <div className="launcher-panel">
        <header className="launcher-head">
          <h1>
            {greeting()}, {me?.name.split(' ')[0]}
          </h1>
          <p>{companyLabel}</p>
        </header>
        <form
          className="launcher-search"
          role="search"
          onSubmit={(ev) => {
            ev.preventDefault();
            if (hits[0]) open(hits[0].e);
          }}
        >
          <input type="search" value={q} onChange={(ev) => setQ(ev.target.value)} placeholder="Menü durchsuchen …" aria-label="Menü durchsuchen" autoFocus={window.innerWidth > 860} />
        </form>
        {term ? (
          <ul className="launcher-hits">
            {hits.map(({ a, e }) => (
              <li key={`${a.name}${e.to}`}>
                <button type="button" onClick={() => open(e)}>
                  <AppIcon icon={e.icon} app={a.name} size={28} />
                  <span>
                    <small>{a.name}</small> {e.label}
                  </span>
                </button>
              </li>
            ))}
            {!hits.length && <li className="muted">Kein Menüpunkt gefunden.</li>}
          </ul>
        ) : (
          <>
            {(counting || tasks.length > 0) && (
              <section className={`launcher-todo${allTasks ? ' show-all' : ''}`} aria-label="Zu erledigen" aria-busy={counting}>
                <h2>Zu erledigen</h2>
                {counting ? (
                  <div className="launcher-todo-wait" style={{ '--rows': Math.ceil(todo.length / 6), '--rows-phone': Math.min(todo.length, TODO_PHONE + 1) } as CSSProperties} />
                ) : (
                  <ul>
                    {tasks.map(({ m, n }) => (
                      <li key={m.name}>
                        <Link className={TODO[m.name].rank === 1 ? 'overdue' : undefined} to={`${modelLink(m.name)}${modelLink(m.name).startsWith('/m/') ? `?${TODO[m.name].filter()}` : ''}`}>
                          <AppIcon icon={m.icon} app={m.app} size={22} />
                          <strong className="num">{n}</strong> {m.labelPlural} {TODO[m.name].label}
                        </Link>
                      </li>
                    ))}
                  </ul>
                )}
                {!counting && tasks.length > TODO_PHONE && (
                  <button type="button" className="link-btn launcher-todo-more" aria-expanded={allTasks} onClick={() => setAllTasks(!allTasks)}>
                    {allTasks ? 'Weniger anzeigen' : `${tasks.length - TODO_PHONE} weitere anzeigen`}
                  </button>
                )}
              </section>
            )}
            <ul className="launcher-apps" aria-label="Apps">
              {apps.map((a) => {
                const n = appTodo(a);
                const first = a.entries[0];
                return (
                  <li key={a.name}>
                    <Link className="launcher-tile" to={first.to}>
                      <AppIcon icon={a.icon} app={a.name} size={72} />
                      {n > 0 && (
                        <span className="launcher-badge" aria-label={`${n} zu erledigen`}>
                          {n > 99 ? '99+' : n}
                        </span>
                      )}
                      <span>{a.name}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </>
        )}
        {dock.length > 2 && (
          <ul className="dock" aria-label="Schnellzugriff">
            {dock.map((m) => (
              <li key={m.name}>
                <Link className="launcher-tile" to={modelLink(m.name)}>
                  <AppIcon icon={m.icon} app={m.app} size={52} />
                  <span>{m.labelPlural}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
