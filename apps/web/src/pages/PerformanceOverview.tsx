import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { PageHead } from '../components/PageHead';

/** Leistungsübersicht für die Disposition: Kontingente mit Stand, Bedarf je Tag und Prognose; Mitarbeiter im Monat. */
interface Quota {
  id: number;
  project: string;
  unitType: string;
  unitLabel: string;
  quantity: number;
  done: number;
  remaining: number;
  dateFrom: string;
  dateTo: string;
  workdaysLeft: number;
  neededPerDay: number;
  plannedPerDay: number;
  forecast: number;
  status: 'done' | 'ok' | 'behind' | 'late';
  orders: { open: number; assigned: number; done: number } | null;
}
interface Person {
  id: number;
  name: string;
  quantity: number;
  bonus: number;
  approved: number;
  open: number;
  ordersAssigned: number;
}
const STATUS: Record<Quota['status'], string> = { done: 'erledigt', ok: 'im Plan', behind: 'Rückstand', late: 'Frist vorbei' };
const eur = (n: number) => n.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
const dateDe = (iso: string) => iso.split('-').reverse().join('.');

export function PerformanceOverview() {
  const q = useQuery({ queryKey: ['performance-overview'], queryFn: () => api<{ day: string; quotas: Quota[]; people: Person[] }>('/performance/overview') });
  const d = q.data;
  return (
    <div className="page">
      <PageHead icon="chart" app="Projekte" title="Leistungsübersicht" />
      {q.isError && <p className="banner error">{(q.error as Error).message}</p>}
      {d && d.quotas.length === 0 && (
        <p className="muted">
          Noch kein Kontingent angelegt. <Link to="/m/work_quota">Kontingent anlegen</Link>
        </p>
      )}
      {d && d.quotas.length > 0 && (
        <div className="perf-quotas">
          {d.quotas.map((x) => {
            const pct = Math.min(100, Math.round((x.done / x.quantity) * 100));
            return (
              <section key={x.id} className="card perf-card">
                <div className="fleet-row">
                  <strong>
                    {x.project} – {x.unitType}
                  </strong>
                  <span className={`perf-status ${x.status}`}>{STATUS[x.status]}</span>
                </div>
                <p className="muted perf-goal">
                  {dateDe(x.dateFrom)} bis {dateDe(x.dateTo)} · {x.workdaysLeft} Werktage übrig
                </p>
                <div className="perf-bar" role="img" aria-label={`${pct} % erledigt`}>
                  <span style={{ width: `${pct}%` }} className={x.status === 'done' ? 'done' : x.status === 'ok' ? 'ok' : 'bad'} />
                </div>
                <dl className="perf-facts">
                  <div>
                    <dt>Erledigt</dt>
                    <dd>
                      {x.done.toLocaleString('de-DE')} von {x.quantity.toLocaleString('de-DE')} {x.unitLabel}
                    </dd>
                  </div>
                  <div>
                    <dt>Nötig je Tag</dt>
                    <dd>{x.neededPerDay.toLocaleString('de-DE')}</dd>
                  </div>
                  <div>
                    <dt>Geplant je Tag</dt>
                    <dd>{x.plannedPerDay.toLocaleString('de-DE')}</dd>
                  </div>
                  <div>
                    <dt>Prognose zum Termin</dt>
                    <dd>{x.forecast.toLocaleString('de-DE')}</dd>
                  </div>
                  {x.orders && (
                    <div>
                      <dt>Aufträge</dt>
                      <dd>
                        {x.orders.open} offen · {x.orders.assigned} zugeteilt · {x.orders.done} erledigt
                      </dd>
                    </div>
                  )}
                </dl>
              </section>
            );
          })}
        </div>
      )}
      {d && d.people.length > 0 && (
        <>
          <h2 className="perf-h">Mitarbeiter im laufenden Monat</h2>
          <div className="card perf-table" tabIndex={0} role="region" aria-label="Tabelle, seitlich verschiebbar">
            <table>
              <thead>
                <tr>
                  <th>Mitarbeiter</th>
                  <th className="num">Geschafft</th>
                  <th className="num">Aufträge offen</th>
                  <th className="num">Bonus</th>
                  <th className="num">davon freigegeben</th>
                  <th className="num">offen zur Freigabe</th>
                </tr>
              </thead>
              <tbody>
                {d.people.map((p) => (
                  <tr key={p.id}>
                    <td>{p.name}</td>
                    <td className="num">{p.quantity.toLocaleString('de-DE')}</td>
                    <td className="num">{p.ordersAssigned || '–'}</td>
                    <td className="num">{eur(p.bonus)}</td>
                    <td className="num">{eur(p.approved)}</td>
                    <td className="num">{p.open ? `${p.open} ${p.open === 1 ? 'Tag' : 'Tage'}` : '–'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p>
            <Link to="/m/work_output">Tagesleistungen prüfen und freigeben</Link>
          </p>
        </>
      )}
    </div>
  );
}
