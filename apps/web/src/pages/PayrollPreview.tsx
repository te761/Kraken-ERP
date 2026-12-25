import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { PageHead } from '../components/PageHead';

/** Lohnvorschau: was geht in die LODAS-Datei – vor dem Export prüfen, nichts wird gespeichert. */
interface Preview {
  month: string;
  error?: string;
  review?: { text: string; link?: { to: string; label: string } } | null;
  mode?: string;
  employees?: number;
  lines?: number;
  hours?: number;
  surchargeHours?: number;
  payoutHours?: number;
  bonusAmount?: number;
  absenceDays?: number;
  expenseAmount?: number;
  summary?: { employee: string; pnr: string; hours: number; surcharges: { name: string; hours: number }[]; payoutHours: number; bonus: number; centers: { center: string; hours: number }[]; expenses: number }[];
  warnings?: string[];
}

const de = (v: number | undefined, d = 2) => (v === undefined ? '–' : v.toLocaleString('de-DE', { minimumFractionDigits: d, maximumFractionDigits: d }));

export function PayrollPreview() {
  const now = new Date();
  const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const [month, setMonth] = useState(`${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, '0')}`);
  const q = useQuery({ queryKey: ['payroll-preview', month], queryFn: () => api<Preview>(`/payroll/preview?month=${month}`), retry: false });
  const d = q.data;
  const rows = d?.summary?.filter((r) => r.hours || r.surcharges.length || r.payoutHours || r.bonus || r.centers.length || r.expenses) ?? [];
  return (
    <div className="page payprev">
      <PageHead icon="file-text" app="Zeiterfassung" title="Lohnvorschau" />
      <p className="muted">Zeigt vor dem Export, was in die LODAS-Datei geht. Es wird nichts gespeichert und nichts als übergeben markiert.</p>
      <label className="payprev-month">
        Abrechnungsmonat
        <input type="month" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} />
      </label>
      {q.isError && <p className="banner error">{(q.error as Error).message}</p>}
      {d?.review && (
        <p className="banner warn" role="status">
          {d.review.text} {d.review.link && <Link to={d.review.link.to}>{d.review.link.label}</Link>}
        </p>
      )}
      {d?.error && <p className="banner error">{d.error}</p>}
      {d && !d.error && (
        <>
          <dl className="payprev-totals">
            <div><dt>Mitarbeiter</dt><dd>{d.employees}</dd></div>
            <div><dt>Arbeitsstunden</dt><dd>{de(d.hours)}</dd></div>
            <div><dt>Zuschlagsstunden</dt><dd>{de(d.surchargeHours)}</dd></div>
            <div><dt>Ausgezahlte Überstunden</dt><dd>{de(d.payoutHours)}</dd></div>
            {!!d.bonusAmount && <div><dt>Leistungsbonus (€)</dt><dd>{de(d.bonusAmount)}</dd></div>}
            <div><dt>Spesen</dt><dd>{de(d.expenseAmount)} €</dd></div>
            <div><dt>Abwesenheitstage</dt><dd>{de(d.absenceDays, 1)}</dd></div>
          </dl>
          {d.warnings && d.warnings.length > 0 && (
            <section className="card payprev-warn" aria-label="Hinweise">
              <h2>Hinweise ({d.warnings.length})</h2>
              <ul>{d.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
            </section>
          )}
          <div className="fleet-table-wrap" tabIndex={0} role="region" aria-label="Tabelle, seitlich verschiebbar">
            <table className="fleet-table">
              <thead>
                <tr>
                  <th>Mitarbeiter</th>
                  <th className="num">Std.</th>
                  <th>Zuschläge</th>
                  <th className="num">Ausz. Std.</th>
                  <th>Kostenstellen</th>
                  <th className="num">Bonus €</th>
                  <th className="num">Spesen €</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.pnr + r.employee}>
                    <td>{r.employee} <span className="muted">{r.pnr}</span></td>
                    <td className="num">{r.hours ? de(r.hours) : '–'}</td>
                    <td>{r.surcharges.length ? r.surcharges.map((s) => `${s.name} ${de(s.hours)}`).join(', ') : '–'}</td>
                    <td className="num">{r.payoutHours ? de(r.payoutHours) : '–'}</td>
                    <td>{r.centers.length ? r.centers.map((c) => `${c.center} ${de(c.hours)}`).join(', ') : '–'}</td>
                    <td className="num">{r.bonus ? de(r.bonus) : '–'}</td>
                    <td className="num">{r.expenses ? de(r.expenses) : '–'}</td>
                  </tr>
                ))}
                {rows.length === 0 && (
                  <tr><td colSpan={7} className="muted">Für diesen Monat gibt es nichts zu übergeben.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
