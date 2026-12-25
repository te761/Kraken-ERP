import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { Plus } from 'lucide-react';
import { api } from '../api';
import { AppIcon } from '../components/AppIcon';
import { PageHead } from '../components/PageHead';
import { useState } from 'react';
import type { SchemaInfo } from '../dashboards/PanelEditor';
import type { Dashboard, DashboardList, DashboardSummary } from '../dashboards/types';

/** Alle Dashboards: Übersichten der Apps, eigene, geteilte; neues anlegen */
export function Dashboards() {
  const q = useQuery({ queryKey: ['dashboards'], queryFn: () => api<DashboardList>('/dashboards') });
  const qc = useQueryClient();
  const navigate = useNavigate();
  const create = useMutation({
    mutationFn: () => api<Dashboard>('/dashboards', { method: 'POST', body: { name: 'Neues Dashboard', visibility: 'private', timeRange: '30d', panels: [] } }),
    onSuccess: (d) => {
      void qc.invalidateQueries({ queryKey: ['dashboards'] });
      navigate(`/dashboards/${d.id}`, { state: { edit: true } });
    },
  });
  const items = q.data?.items ?? [];
  const groups: [string, DashboardSummary[]][] = [
    ['Meine Dashboards', items.filter((d) => d.mine && !d.appDefault)],
    ['Mit mir geteilt', items.filter((d) => !d.mine && !d.appDefault)],
    ['Übersichten der Apps', items.filter((d) => d.appDefault)],
  ];
  return (
    <div className="page">
      <PageHead app="Dashboards" icon="chart" title="Dashboards" sub="Kennzahlen und Diagramme – je App eine Übersicht, dazu eigene und geteilte" crumbs={[{ label: 'Dashboards' }]}>
        {q.data?.can.create && (
          <button type="button" className="btn primary" onClick={() => create.mutate()} disabled={create.isPending}>
            <Plus size={16} aria-hidden /> Neues Dashboard
          </button>
        )}
      </PageHead>
      {q.isError && <p className="banner error">{(q.error as Error).message}</p>}
      {groups.map(([title, ds]) =>
        ds.length ? (
          <section key={title} className="dash-group">
            <h2>{title}</h2>
            <ul className="dash-cards">
              {ds.map((d) => (
                <li key={d.id}>
                  <Link to={d.appDefault ? `/dashboards/app/${encodeURIComponent(d.app!)}` : `/dashboards/${d.id}`} className="dash-card">
                    <AppIcon icon={d.app ? undefined : 'chart'} app={d.app ?? 'Dashboards'} size={40} />
                    <span>
                      <strong>{d.name}</strong>
                      <small className="muted">
                        {d.description ?? `${d.panels} Panels`}
                        {!d.mine && d.owner ? ` – von ${d.owner}` : ''}
                        {d.mine && d.visibility !== 'private' ? (d.visibility === 'all' ? ' – geteilt mit allen' : ' – geteilt mit Rollen') : ''}
                      </small>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        ) : null,
      )}
    </div>
  );
}

/** Datenmodell für SQL-Panels: welche Daten wo liegen, mit den Bezeichnungen aus Kraken */
export function DataModel() {
  const q = useQuery({ queryKey: ['dashboard-schema'], queryFn: () => api<SchemaInfo>('/dashboards/schema'), staleTime: 300_000 });
  const [term, setTerm] = useState('');
  const t = term.trim().toLowerCase();
  const hit = (s: string | null | undefined) => !!s && s.toLowerCase().includes(t);
  const tables = (q.data?.tables ?? []).filter((x) => !t || hit(x.name) || hit(x.label) || x.columns.some((c) => hit(c.name) || hit(c.label)));
  return (
    <div className="page">
      <PageHead
        app="Dashboards"
        icon="chart"
        title="Datenmodell"
        sub="Tabellen und Spalten für SQL-Abfragen in Dashboards – mit Bedeutung, Werten und Verweisen wie in Kraken"
        crumbs={[{ label: 'Dashboards', to: '/dashboards' }, { label: 'Datenmodell' }]}
      />
      {q.isError && <p className="banner error">{(q.error as Error).message}</p>}
      {q.isPending && <p className="muted">Lädt …</p>}
      {q.data && !q.data.available && <p className="banner error">{q.data.reason}</p>}
      {q.data && (
        <div className="dm-intro">
          <input type="search" value={term} onChange={(e) => setTerm(e.target.value)} placeholder="Tabelle, Spalte oder Bedeutung suchen, z. B. Rechnung, Fälligkeit, partner_id …" aria-label="Datenmodell durchsuchen" />
          <details>
            <summary>Platzhalter für Abfragen</summary>
            <dl className="dm-macros">
              {q.data.macros.map(([k, v]) => (
                <div key={k}>
                  <dt>
                    <code>{k}</code>
                  </dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
          </details>
          <p className="muted">
            Nicht lesbar (Datenschutz): {q.data.hidden.join(', ')}; außerdem Passwörter, private Adressen und Geburtstage. Die Beschriftungen stehen auch als Kommentar in PostgreSQL (sichtbar z. B. in DBeaver).
          </p>
        </div>
      )}
      <div className="dm-tables">
        {tables.map((x) => (
          <details key={x.name} id={`t-${x.name}`} className="dm-table" open={!!t && tables.length <= 6}>
            <summary>
              <code>{x.name}</code>
              <span>{x.label ?? 'Hilfstabelle'}</span>
              {x.app && <small className="muted">{x.app}</small>}
            </summary>
            <table>
              <thead>
                <tr>
                  <th>Spalte</th>
                  <th>Bedeutung</th>
                  <th>Typ</th>
                  <th>Verweis / Werte</th>
                </tr>
              </thead>
              <tbody>
                {x.columns.map((c) => (
                  <tr key={c.name} className={t && (hit(c.name) || hit(c.label)) ? 'is-hit' : undefined}>
                    <td>
                      <code>{c.name}</code>
                    </td>
                    <td>{c.label ?? <span className="muted">—</span>}</td>
                    <td className="muted">{c.type}</td>
                    <td>
                      {c.references ? (
                        <a href={`#t-${c.references.split('.')[0]}`} onClick={() => setTerm('')}>
                          → {c.references}
                        </a>
                      ) : c.values ? (
                        <span className="muted">{c.values.map(([k, l]) => `${k} = ${l}`).join(', ')}</span>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <button
              type="button"
              className="btn small"
              onClick={() => void navigator.clipboard?.writeText(`SELECT ${x.columns.slice(0, 6).map((c) => c.name).join(', ')}\nFROM ${x.name}\nWHERE ${x.columns.some((c) => c.name === 'company_id') ? 'company_id = ANY($__companies)' : 'true'}\nLIMIT 100`)}
            >
              Abfrage-Gerüst kopieren
            </button>
          </details>
        ))}
      </div>
    </div>
  );
}
