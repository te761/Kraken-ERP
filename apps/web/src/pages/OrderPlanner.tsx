import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, ApiError } from '../api';
import { PageHead } from '../components/PageHead';

/** Aufträge zuteilen: Aufträge eines Projekts auswählen und einem Monteur geben (optional mit Tag), Aufträge aus Excel einfügen. */
interface Order {
  id: number;
  name: string;
  reference: string | null;
  street: string | null;
  zip: string | null;
  city: string | null;
  info: string | null;
  units: number;
  state: 'open' | 'assigned' | 'done';
  projectId: number;
  project: string;
  unitType: string;
  employeeId: number | null;
  employee: string | null;
  plannedDay: string | null;
  doneDay: string | null;
  notDoneReason: string | null;
  attempts: number;
}
interface Data {
  items: Order[];
  counts: { open: number; assigned: number; done: number; total: number };
  limited: boolean;
  projects: { id: number; name: string }[];
  unitTypes: { id: number; name: string; unitLabel: string }[];
  employees: { id: number; name: string }[];
}
interface PasteResult {
  created: number;
  skipped: { line: number; reason: string }[];
  message: string;
}
const STATE: Record<Order['state'], string> = { open: 'Offen', assigned: 'Zugeteilt', done: 'Erledigt' };
const dateDe = (iso: string) => iso.split('-').reverse().join('.');

export function OrderPlanner() {
  const qc = useQueryClient();
  const [project, setProject] = useState('');
  const [state, setState] = useState('');
  const [employeeFilter, setEmployeeFilter] = useState('');
  const [search, setSearch] = useState('');
  const qs = new URLSearchParams();
  if (project) qs.set('projectId', project);
  if (state) qs.set('state', state);
  if (employeeFilter) qs.set('employeeId', employeeFilter);
  if (search.trim()) qs.set('q', search.trim());
  const q = useQuery({ queryKey: ['performance-orders', qs.toString()], queryFn: () => api<Data>(`/performance/orders?${qs}`) });
  const d = q.data;
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [target, setTarget] = useState('');
  const [day, setDay] = useState('');
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [pasteProject, setPasteProject] = useState('');
  const [pasteUnit, setPasteUnit] = useState('');
  const [text, setText] = useState('');
  const [result, setResult] = useState<PasteResult | null>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: ['performance-orders'] });
  const fail = (e: unknown) => setMessage({ kind: 'error', text: e instanceof ApiError ? e.message : 'Das hat nicht geklappt' });

  const assign = useMutation({
    mutationFn: (employeeId: number | null) => api<{ message: string }>('/performance/orders/assign', { method: 'POST', body: { ids: [...picked], employeeId, day: employeeId && day ? day : null } }),
    onSuccess: (r) => {
      setMessage({ kind: 'ok', text: r.message });
      setPicked(new Set());
      refresh();
    },
    onError: fail,
  });
  const paste = useMutation({
    mutationFn: () => api<PasteResult>('/performance/orders/paste', { method: 'POST', body: { projectId: Number(pasteProject), unitTypeId: Number(pasteUnit), text } }),
    onSuccess: (r) => {
      setResult(r);
      setMessage(null);
      if (r.created) setText('');
      refresh();
    },
    onError: fail,
  });

  const items = d?.items ?? [];
  const selectable = items.filter((o) => o.state !== 'done');
  const allPicked = selectable.length > 0 && selectable.every((o) => picked.has(o.id));
  const toggle = (id: number) => setPicked((s) => (s.has(id) ? new Set([...s].filter((x) => x !== id)) : new Set([...s, id])));
  const addr = (o: Order) => [o.street, [o.zip, o.city].filter(Boolean).join(' ')].filter(Boolean).join(', ');

  return (
    <div className="page ordplan">
      <PageHead icon="clipboard" app="Projekte" title="Aufträge zuteilen" />
      {message && (
        <p className={message.kind === 'ok' ? 'banner ok' : 'banner error'} role={message.kind === 'error' ? 'alert' : 'status'}>
          {message.text}
        </p>
      )}
      {q.isError && <p className="banner error">{(q.error as Error).message}</p>}

      <details className="card ordplan-paste">
        <summary>Aufträge einfügen (aus Excel)</summary>
        <p className="muted">
          Zeilen aus Excel kopieren und hier einfügen. Spalten: Kennung, Straße, PLZ, Ort, Hinweis, Einheiten – mit oder ohne Überschriftenzeile. Bereits vorhandene Kennungen im Projekt werden übersprungen.
        </p>
        <div className="ordplan-row">
          <select aria-label="Projekt" value={pasteProject} onChange={(e) => setPasteProject(e.target.value)}>
            <option value="">Projekt wählen …</option>
            {d?.projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <select aria-label="Leistungsart" value={pasteUnit} onChange={(e) => setPasteUnit(e.target.value)}>
            <option value="">Leistungsart wählen …</option>
            {d?.unitTypes.map((u) => (
              <option key={u.id} value={u.id}>
                {u.name}
              </option>
            ))}
          </select>
        </div>
        <textarea rows={6} aria-label="Eingefügte Zeilen" placeholder={'A-1\tHauptstraße 1\t10115\tBerlin\nA-2\tNebenweg 2\t10117\tBerlin'} value={text} onChange={(e) => setText(e.target.value)} />
        <div className="ord-actions">
          <button type="button" className="btn primary" disabled={!pasteProject || !pasteUnit || !text.trim() || paste.isPending} onClick={() => paste.mutate()}>
            Aufträge anlegen
          </button>
        </div>
        {result && (
          <div role="status">
            <p>
              <strong>{result.message}</strong>
            </p>
            {result.skipped.length > 0 && (
              <ul className="ordplan-skipped">
                {result.skipped.slice(0, 20).map((s) => (
                  <li key={s.line}>
                    Zeile {s.line}: {s.reason}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </details>

      <div className="ordplan-filter">
        <select aria-label="Projekt filtern" value={project} onChange={(e) => (setProject(e.target.value), setPicked(new Set()))}>
          <option value="">Alle Projekte</option>
          {d?.projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <select aria-label="Status filtern" value={state} onChange={(e) => (setState(e.target.value), setPicked(new Set()))}>
          <option value="">Alle Status</option>
          <option value="open">Offen</option>
          <option value="assigned">Zugeteilt</option>
          <option value="done">Erledigt</option>
        </select>
        <select aria-label="Monteur filtern" value={employeeFilter} onChange={(e) => (setEmployeeFilter(e.target.value), setPicked(new Set()))}>
          <option value="">Alle Monteure</option>
          {d?.employees.map((e) => (
            <option key={e.id} value={e.id}>
              {e.name}
            </option>
          ))}
        </select>
        <input type="search" placeholder="Suchen …" aria-label="Aufträge durchsuchen" value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>

      {d && (
        <p className="muted ordplan-counts">
          {d.counts.open} offen · {d.counts.assigned} zugeteilt · {d.counts.done} erledigt{d.limited ? ' · die ersten 500 werden gezeigt, bitte filtern' : ''}
        </p>
      )}

      <div className="card ordplan-bar" role="group" aria-label="Auswahl zuteilen">
        <strong>{picked.size} ausgewählt</strong>
        <select aria-label="Monteur" value={target} onChange={(e) => setTarget(e.target.value)}>
          <option value="">Monteur wählen …</option>
          {d?.employees.map((e) => (
            <option key={e.id} value={e.id}>
              {e.name}
            </option>
          ))}
        </select>
        <input type="date" aria-label="Geplanter Tag (optional)" value={day} onChange={(e) => setDay(e.target.value)} />
        <button type="button" className="btn primary" disabled={!picked.size || !target || assign.isPending} onClick={() => assign.mutate(Number(target))}>
          Zuteilen
        </button>
        <button type="button" className="btn" disabled={!picked.size || assign.isPending} onClick={() => assign.mutate(null)}>
          In den Pool zurück
        </button>
      </div>

      <div className="fleet-table-wrap" tabIndex={0} role="region" aria-label="Tabelle, seitlich verschiebbar">
        <table className="fleet-table">
          <thead>
            <tr>
              <th>
                <input type="checkbox" aria-label="Alle auswählen" checked={allPicked} onChange={() => setPicked(allPicked ? new Set() : new Set(selectable.map((o) => o.id)))} />
              </th>
              <th>Auftrag</th>
              <th>Projekt</th>
              <th>Status</th>
              <th>Monteur</th>
              <th>Hinweis</th>
            </tr>
          </thead>
          <tbody>
            {items.map((o) => (
              <tr key={o.id} className={picked.has(o.id) ? 'ordplan-on' : undefined}>
                <td>
                  <input type="checkbox" aria-label={`${o.name} auswählen`} disabled={o.state === 'done'} checked={picked.has(o.id)} onChange={() => toggle(o.id)} />
                </td>
                <td>
                  <strong>{o.reference ?? addr(o)}</strong>
                  {o.reference && addr(o) && <div className="muted">{addr(o)}</div>}
                </td>
                <td>
                  {o.project}
                  <div className="muted">{o.unitType}</div>
                </td>
                <td>
                  <span className={`ordplan-state ${o.state}`}>{STATE[o.state]}</span>
                  {o.state === 'done' && o.doneDay && <div className="muted">{dateDe(o.doneDay)}</div>}
                </td>
                <td>
                  {o.employee ?? '–'}
                  {o.plannedDay && <div className="muted">für {dateDe(o.plannedDay)}</div>}
                </td>
                <td>
                  {o.attempts > 0 && o.notDoneReason ? <span className="ordplan-reason">Nicht erledigt: {o.notDoneReason}</span> : (o.info ?? '')}
                </td>
              </tr>
            ))}
            {d && items.length === 0 && (
              <tr>
                <td colSpan={6} className="muted">
                  Keine Aufträge. Über „Aufträge einfügen“ lassen sich welche anlegen.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
