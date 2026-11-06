import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { PageHead } from '../components/PageHead';

/**
 * Auswertung je Geschäftsbereich: was angeboten ist, was beauftragt und noch nicht berechnet ist, Umsatz im Jahr
 * (je Monat), offene Posten und laufende Projekte – eine Zeile je Sparte.
 */
interface Area {
  id: number | null;
  name: string;
  code: string | null;
  quotes: number;
  backlog: number;
  receivables: number;
  projects: number;
  overdue: number;
  months: number[];
  revenue: number;
}

const eur = (n: number) => n.toLocaleString('de-DE', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 });
const MONTHS = ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez'];

export function AreaReport() {
  const [year, setYear] = useState(new Date().getFullYear());
  const { data, error } = useQuery({ queryKey: ['area-report', year], queryFn: () => api<{ year: number; areas: Area[] }>(`/business-areas/report?year=${year}`) });
  const areas = data?.areas ?? [];
  const total = (k: 'quotes' | 'backlog' | 'receivables' | 'revenue') => areas.reduce((s, a) => s + a[k], 0);
  const peak = Math.max(1, ...areas.flatMap((a) => a.months));
  const projectsLink = (a: Area) => (a.id ? `/m/project?f.businessAreaId=${a.id}&f.state=active` : '/m/project?f.state=active');

  return (
    <div className="page page-wide areas">
      <PageHead icon="sitemap" app="Faktura" title="Geschäftsbereiche" sub="Angebote, Auftragsbestand, Umsatz und offene Posten je Sparte">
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
        <div className="area-table-wrap">
          <table className="grid area-table">
            <thead>
              <tr>
                <th>Geschäftsbereich</th>
                <th className="right">Projekte</th>
                <th className="right">Angebote offen</th>
                <th className="right">Beauftragt, nicht berechnet</th>
                <th>Umsatz {year} je Monat</th>
                <th className="right">Umsatz {year}</th>
                <th className="right">Offene Posten</th>
              </tr>
            </thead>
            <tbody>
              {areas.map((a) => (
                <tr key={a.id ?? 'none'}>
                  <td>
                    <strong>{a.name}</strong>
                    {a.code && <small className="muted"> {a.code}</small>}
                  </td>
                  <td className="right num">
                    <Link to={projectsLink(a)}>{a.projects}</Link>
                    {a.overdue > 0 && (
                      <small className="area-overdue" title="Projekte mit überschrittener Frist">
                        {a.overdue} mit Frist überschritten
                      </small>
                    )}
                  </td>
                  <td className="right num">{a.quotes ? eur(a.quotes) : '—'}</td>
                  <td className="right num">{a.backlog ? eur(a.backlog) : '—'}</td>
                  <td>
                    <div className="area-bars" role="img" aria-label={`Umsatz je Monat: ${a.months.map((m, i) => `${MONTHS[i]} ${eur(m)}`).join(', ')}`}>
                      {a.months.map((m, i) => (
                        <span key={i} title={`${MONTHS[i]} ${eur(m)}`} className={m < 0 ? 'neg' : undefined} style={{ height: `${Math.max(m > 0 ? 6 : 0, (Math.abs(m) / peak) * 100)}%` }} />
                      ))}
                    </div>
                  </td>
                  <td className="right num strong">{a.revenue ? eur(a.revenue) : '—'}</td>
                  <td className="right num">{a.receivables ? eur(a.receivables) : '—'}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td>Summe</td>
                <td />
                <td className="right num">{eur(total('quotes'))}</td>
                <td className="right num">{eur(total('backlog'))}</td>
                <td />
                <td className="right num">{eur(total('revenue'))}</td>
                <td className="right num">{eur(total('receivables'))}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      <p className="muted area-note">
        Umsatz = gebuchte Rechnungen netto nach Rechnungsdatum, Gutschriften abgezogen. Offene Posten = noch nicht bezahlte Rechnungen (brutto). Den
        Geschäftsbereich bekommen Aufträge und Rechnungen aus dem Projekt; einstellen unter Einstellungen › Geschäftsbereiche.
      </p>
    </div>
  );
}
