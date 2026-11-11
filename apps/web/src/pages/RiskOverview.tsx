import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Plus } from 'lucide-react';
import { api } from '../api';
import { PageHead } from '../components/PageHead';
import { formatDate } from '../format';

/**
 * Übersicht Gefährdungen bzw. Risiken: Matrix Wahrscheinlichkeit × Schwere vor und nach den Maßnahmen,
 * höchste Risiken, offene Maßnahmen und Wiedervorlagen.
 */
type Level = 'low' | 'medium' | 'high' | 'critical';
interface Risks {
  kind: 'hazard' | 'risk';
  before: Record<string, number>;
  after: Record<string, number>;
  hazards: { id: number; assessmentId: number; number: string; assessment: string; description: string; opportunity: boolean; risk: number; residual: number | null; open: number; level: Level }[];
  measures: { id: number; description: string; stop: string; state: string; dueOn: string | null; checkOn: string | null; responsible: string | null; number: string; assessmentId: number }[];
  assessments: { id: number; number: string; title: string; state: string; nextReview: string | null }[];
  today: string;
}
const LEVELS: [Level, string, string][] = [
  ['low', 'gering', '1–4'],
  ['medium', 'mittel', '5–9'],
  ['high', 'hoch', '10–15'],
  ['critical', 'sehr hoch', '16–25'],
];
const levelOf = (r: number): Level => (r <= 4 ? 'low' : r <= 9 ? 'medium' : r <= 15 ? 'high' : 'critical');
const P = ['sehr häufig', 'häufig', 'gelegentlich', 'selten', 'sehr selten'];
const S = ['geringfügig', 'leicht', 'mittel', 'schwer', 'tödlich'];

function Matrix({ title, cells }: { title: string; cells: Record<string, number> }) {
  const total = Object.values(cells).reduce((a, b) => a + b, 0);
  return (
    <figure className="rm">
      <figcaption>
        {title} <span className="muted">({total})</span>
      </figcaption>
      <div className="rm-grid" role="table" aria-label={title}>
        <span className="rm-y" aria-hidden>
          Wahrscheinlichkeit
        </span>
        {[5, 4, 3, 2, 1].map((p, row) => (
          <div key={p} className="rm-row" role="row">
            <span className="rm-label" role="rowheader">
              {p} <small>{P[row]}</small>
            </span>
            {[1, 2, 3, 4, 5].map((s) => {
              const n = cells[`${p}${s}`] ?? 0;
              const lv = levelOf(p * s);
              return (
                <span key={s} role="cell" className={`rm-cell ${lv}${n ? ' has' : ''}`} title={`Wahrscheinlichkeit ${p} × Schwere ${s} = ${p * s}: ${n} Gefährdung${n === 1 ? '' : 'en'}`}>
                  {n || ''}
                </span>
              );
            })}
          </div>
        ))}
        <div className="rm-row rm-foot" aria-hidden>
          <span />
          {S.map((t, i) => (
            <span key={t} className="rm-label">
              {i + 1} <small>{t}</small>
            </span>
          ))}
        </div>
        <span className="rm-x" aria-hidden>
          Schwere
        </span>
      </div>
    </figure>
  );
}

export function RiskOverview() {
  const [kind, setKind] = useState<'hazard' | 'risk'>('hazard');
  const q = useQuery({ queryKey: ['qm-risks', kind], queryFn: () => api<Risks>(`/qm/risks?kind=${kind}`) });
  const d = q.data;
  const top = d?.hazards.filter((h) => !h.opportunity).slice(0, 8) ?? [];
  const chances = d?.hazards.filter((h) => h.opportunity) ?? [];
  return (
    <div className="page risk">
      <PageHead app="Qualität" icon="hardhat" title={kind === 'hazard' ? 'Gefährdungen' : 'Risiken und Chancen'} sub="Bewertung vor und nach den Maßnahmen, was offen ist und was zur Überprüfung ansteht" crumbs={[{ label: 'Risikoübersicht' }]}>
        <div className="seg" role="tablist" aria-label="Art">
          <button type="button" role="tab" aria-selected={kind === 'hazard'} className={kind === 'hazard' ? 'on' : ''} onClick={() => setKind('hazard')}>
            Arbeitsschutz
          </button>
          <button type="button" role="tab" aria-selected={kind === 'risk'} className={kind === 'risk' ? 'on' : ''} onClick={() => setKind('risk')}>
            Risiken und Chancen
          </button>
        </div>
        <Link className="btn primary" to={`/m/qm_assessment/new`}>
          <Plus size={16} aria-hidden /> Neue Beurteilung
        </Link>
      </PageHead>
      {q.isError && <p className="banner error">{(q.error as Error).message}</p>}
      {d && (
        <>
          <div className="rm-pair">
            <Matrix title="Vor den Maßnahmen" cells={d.before} />
            <Matrix title="Nach den Maßnahmen" cells={d.after} />
            <ul className="rm-legend" aria-label="Risikostufen">
              {LEVELS.map(([k, l, r]) => (
                <li key={k}>
                  <span className={`rm-cell ${k} has`} aria-hidden />
                  {l} <small className="muted">({r})</small>
                </li>
              ))}
            </ul>
          </div>
          <div className="risk-cols">
            <section>
              <h2 className="mt-h">Höchste Risiken</h2>
              {!top.length && <p className="muted">Noch nichts bewertet.</p>}
              <ul className="risk-list">
                {top.map((h) => (
                  <li key={h.id}>
                    <span className={`risk-pill ${h.level}`}>{h.residual ?? h.risk}</span>
                    <div>
                      <Link to={`/m/qm_hazard/${h.id}`}>{h.description}</Link>
                      <small className="muted">
                        {h.number} {h.assessment}
                        {h.residual != null && h.residual !== h.risk ? ` · vorher ${h.risk}` : h.residual == null ? ' · noch ohne Bewertung nach Maßnahmen' : ''}
                        {h.open ? ` · ${h.open} Maßnahme${h.open === 1 ? '' : 'n'} offen` : ''}
                      </small>
                    </div>
                  </li>
                ))}
              </ul>
              {!!chances.length && (
                <>
                  <h2 className="mt-h">Chancen</h2>
                  <ul className="risk-list">
                    {chances.map((h) => (
                      <li key={h.id}>
                        <span className="risk-pill chance">{h.risk}</span>
                        <div>
                          <Link to={`/m/qm_hazard/${h.id}`}>{h.description}</Link>
                          <small className="muted">{h.number}</small>
                        </div>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </section>
            <section>
              <h2 className="mt-h">Offene Maßnahmen</h2>
              {!d.measures.length && <p className="muted">Keine offenen Maßnahmen.</p>}
              <ul className="risk-list">
                {d.measures.map((m) => {
                  const date = m.state === 'open' ? m.dueOn : m.checkOn;
                  const late = !!date && date < d.today;
                  return (
                    <li key={m.id}>
                      <span className="stop" title="STOP">
                        {m.stop}
                      </span>
                      <div>
                        <Link to={`/m/qm_measure/${m.id}`}>{m.description}</Link>
                        <small className="muted">
                          {m.number}
                          {m.responsible ? ` · ${m.responsible}` : ''}
                          {date && (
                            <>
                              {' · '}
                              <span className={late ? 'late' : ''}>
                                {m.state === 'open' ? 'bis' : 'Wirksamkeit prüfen'} {formatDate(date)}
                                {late ? ' – überfällig' : ''}
                              </span>
                            </>
                          )}
                        </small>
                      </div>
                    </li>
                  );
                })}
              </ul>
              <h2 className="mt-h">Beurteilungen</h2>
              <ul className="risk-list">
                {d.assessments.map((a) => (
                  <li key={a.id}>
                    <span className={`state-dot ${a.state}`} aria-hidden />
                    <div>
                      <Link to={`/m/qm_assessment/${a.id}`}>
                        {a.number} {a.title}
                      </Link>
                      <small className="muted">
                        {a.state === 'draft' ? 'in Arbeit' : a.nextReview ? <span className={a.nextReview < d.today ? 'late' : ''}>überprüfen bis {formatDate(a.nextReview)}</span> : ''}
                      </small>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          </div>
        </>
      )}
    </div>
  );
}
