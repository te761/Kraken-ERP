import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { PageHead } from '../components/PageHead';
import { formatDate } from '../format';

/** Qualifikationsmatrix: Mitarbeitende × Schulungen mit Status – für Audits und die Planung von Terminen */
type State = 'valid' | 'expiring' | 'due' | 'overdue' | 'expired' | 'pending';
interface Matrix {
  courses: { id: number; title: string; topic: string | null }[];
  rows: { id: number; name: string; department: string | null; cells: Record<number, { state: State; until?: string | null; due?: string; done?: string }> }[];
}
const LABEL: Record<State, string> = { valid: 'gültig', expiring: 'läuft bald ab', due: 'fällig', overdue: 'überfällig', expired: 'abgelaufen', pending: 'wird geprüft' };
const SHORT: Record<State, string> = { valid: '✓', expiring: '!', due: '○', overdue: '✕', expired: '✕', pending: '?' };

export function TrainingMatrix() {
  const [dep, setDep] = useState('');
  const deps = useQuery({ queryKey: ['departments-all'], queryFn: () => api<{ items: { id: number; name: string }[] }>('/models/department?limit=200') });
  const q = useQuery({ queryKey: ['lms-matrix', dep], queryFn: () => api<Matrix>(`/lms/matrix${dep ? `?department=${dep}` : ''}`) });
  const m = q.data;
  const title = (s: State, c?: { until?: string | null; due?: string; done?: string }) =>
    [LABEL[s], c?.done && `teilgenommen ${formatDate(c.done)}`, c?.until && `gültig bis ${formatDate(c.until)}`, c?.due && `fällig ${formatDate(c.due)}`].filter(Boolean).join(' · ');
  return (
    <div className="page lms-matrix">
      <PageHead app="Schulungen" icon="graduation" title="Qualifikationsmatrix" sub="Wer welche Schulung hat, bis wann sie gilt und was fällig ist" crumbs={[{ label: 'Qualifikationsmatrix' }]}>
        <select value={dep} onChange={(e) => setDep(e.target.value)} aria-label="Abteilung">
          <option value="">Alle Abteilungen</option>
          {deps.data?.items.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
        </select>
      </PageHead>
      {q.isError && <p className="banner error">{(q.error as Error).message}</p>}
      <p className="lms-legend">
        {(Object.keys(LABEL) as State[]).map((s) => (
          <span key={s}>
            <span className={`lms-cell s-${s}`} aria-hidden>
              {SHORT[s]}
            </span>{' '}
            {LABEL[s]}
          </span>
        ))}
      </p>
      {m && (
        <div className="lms-matrix-wrap">
          <table>
            <thead>
              <tr>
                <th>Mitarbeiter</th>
                {m.courses.map((c) => (
                  <th key={c.id} className="rot">
                    <Link to={`/m/lms_course/${c.id}`}>
                      <span>{c.title}</span>
                    </Link>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {m.rows.map((r) => (
                <tr key={r.id}>
                  <th>
                    <Link to={`/m/employee/${r.id}`}>{r.name}</Link>
                    {r.department && <small className="muted">{r.department}</small>}
                  </th>
                  {m.courses.map((c) => {
                    const cell = r.cells[c.id];
                    return (
                      <td key={c.id}>
                        {cell && (
                          <span className={`lms-cell s-${cell.state}`} title={title(cell.state, cell)}>
                            {SHORT[cell.state]}
                            <span className="sr-only">{title(cell.state, cell)}</span>
                          </span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
