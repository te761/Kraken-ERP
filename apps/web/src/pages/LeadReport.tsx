import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { PageHead } from '../components/PageHead';

/**
 * Vertriebsauswertung: Leads eines Jahres je Geschäftsbereich und je Quelle – wie viele gewonnen, verloren, offen,
 * Abschlussquote, gewonnener Auftragswert, gewichtete offene Summe; dazu die Verlustgründe.
 */
interface Row {
  id: number | null;
  name: string;
  total: number;
  open: number;
  won: number;
  lost: number;
  private: number;
  business: number;
  winRate: number | null;
  wonAmount: number;
  weighted: number;
  daysToWin: number | null;
}
interface Report {
  year: number;
  areas: Row[];
  sources: Row[];
  lostReasons: { name: string; n: number }[];
}

const eur = (n: number) => n.toLocaleString('de-DE', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 });

export function LeadReport() {
  const [year, setYear] = useState(new Date().getFullYear());
  const { data, error } = useQuery({ queryKey: ['lead-report', year], queryFn: () => api<Report>(`/leads/report?year=${year}`) });
  const maxReason = Math.max(1, ...(data?.lostReasons ?? []).map((r) => r.n));

  return (
    <div className="page page-wide areas lead-report">
      <PageHead icon="funnel" app="Vertrieb" title="Vertriebsauswertung" sub="Abschlussquote je Geschäftsbereich und Quelle – Leads nach Eingangsjahr">
        <div className="year-switch" role="group" aria-label="Jahr">
          <button type="button" className="btn small" onClick={() => setYear(year - 1)} aria-label="Vorjahr">
            ‹
          </button>
          <strong className="num">{year}</strong>
          <button type="button" className="btn small" onClick={() => setYear(year + 1)} disabled={year >= new Date().getFullYear()} aria-label="Folgejahr">
            ›
          </button>
        </div>
      </PageHead>
      {error && <p className="banner error">{(error as Error).message}</p>}
      {data && (
        <>
          <ReportTable title="Geschäftsbereich" rows={data.areas} filter="businessAreaId" />
          <ReportTable title="Quelle" rows={data.sources} filter="sourceId" />
          {data.lostReasons.length > 0 && (
            <section className="lost-reasons" aria-label="Verlustgründe">
              <h2>Warum Leads verloren gingen</h2>
              <ul>
                {data.lostReasons.map((r) => (
                  <li key={r.name}>
                    <span>{r.name}</span>
                    <span className="lost-bar" aria-hidden>
                      <span style={{ width: `${(r.n / maxReason) * 100}%` }} />
                    </span>
                    <strong className="num">{r.n}</strong>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
      <p className="muted area-note">
        Abschlussquote = gewonnen ÷ (gewonnen + verloren); offene Leads zählen nicht mit. Gewichtet offen = Angebotssumme (sonst Schätzung) ×
        Wahrscheinlichkeit der Phase. Gewonnen = Auftragswert netto des beauftragten Angebots.
      </p>
    </div>
  );
}

function ReportTable({ title, rows, filter }: { title: string; rows: Row[]; filter: 'businessAreaId' | 'sourceId' }) {
  const sum = (k: keyof Row) => rows.reduce((s, r) => s + Number(r[k] ?? 0), 0);
  const won = sum('won');
  const lost = sum('lost');
  const link = (r: Row, state?: string) => `/m/lead?view=list&f.${filter}=${r.id ?? 'null'}${state ? `&f.state=${state}` : ''}`;
  return (
    <div className="area-table-wrap">
      <table className="grid area-table lead-table">
        <thead>
          <tr>
            <th>{title}</th>
            <th className="right">Leads</th>
            <th className="right">Offen</th>
            <th className="right">Gewonnen</th>
            <th className="right">Verloren</th>
            <th>Abschlussquote</th>
            <th className="right">Auftragswert gewonnen</th>
            <th className="right">Offen gewichtet</th>
            <th className="right">Ø Tage bis Auftrag</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id ?? 'none'}>
              <td>
                <strong>{r.name}</strong>
                {r.total > 0 && (
                  <small className="muted lead-mix">
                    {r.private} privat, {r.business} gewerblich
                  </small>
                )}
              </td>
              <td className="right num">{r.total ? <Link to={link(r)}>{r.total}</Link> : '—'}</td>
              <td className="right num">{r.open ? <Link to={link(r, 'open')}>{r.open}</Link> : '—'}</td>
              <td className="right num">{r.won ? <Link to={link(r, 'won')}>{r.won}</Link> : '—'}</td>
              <td className="right num">{r.lost ? <Link to={link(r, 'lost')}>{r.lost}</Link> : '—'}</td>
              <td>
                <Rate rate={r.winRate} />
              </td>
              <td className="right num strong">{r.wonAmount ? eur(r.wonAmount) : '—'}</td>
              <td className="right num">{r.weighted ? eur(r.weighted) : '—'}</td>
              <td className="right num">{r.daysToWin ?? '—'}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td>Summe</td>
            <td className="right num">{sum('total')}</td>
            <td className="right num">{sum('open')}</td>
            <td className="right num">{won}</td>
            <td className="right num">{lost}</td>
            <td>
              <Rate rate={won + lost ? Math.round((won / (won + lost)) * 1000) / 10 : null} />
            </td>
            <td className="right num">{eur(sum('wonAmount'))}</td>
            <td className="right num">{eur(sum('weighted'))}</td>
            <td />
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

function Rate({ rate }: { rate: number | null }) {
  if (rate === null) return <span className="muted">noch nichts entschieden</span>;
  return (
    <span className="rate">
      <span className="rate-bar" aria-hidden>
        <span style={{ width: `${rate}%` }} />
      </span>
      <span className="num">{rate.toLocaleString('de-DE')} %</span>
    </span>
  );
}
