import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, ApiError } from '../api';
import { PageHead } from '../components/PageHead';

/** „Meine Aufträge“ (mobil zuerst): zugeteilte Aufträge als erledigt oder nicht erledigt (mit Grund) melden. */
interface Order {
  id: number;
  name: string;
  reference: string | null;
  street: string | null;
  zip: string | null;
  city: string | null;
  info: string | null;
  units: number;
  project: string;
  unitType: string;
  unitLabel: string;
  plannedDay: string | null;
  doneDay: string | null;
  attempts: number;
  notDoneReason: string | null;
}
interface Data {
  employee: number | null;
  day: string;
  todo: Order[];
  done: Order[];
}
const REASONS = ['Kunde nicht angetroffen', 'Zugang nicht möglich', 'Material fehlt', 'Adresse nicht gefunden'];
const dateDe = (iso: string) => iso.split('-').reverse().join('.');

function Address({ o }: { o: Order }) {
  const line = [o.street, [o.zip, o.city].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  return (
    <>
      <strong>{o.reference ?? line}</strong>
      {o.reference && line && <span className="muted"> · {line}</span>}
    </>
  );
}

export function MyOrders() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['performance-orders-self'], queryFn: () => api<Data>('/performance/self/orders') });
  const d = q.data;
  const [open, setOpen] = useState<number | null>(null);
  const [reason, setReason] = useState('');
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const done = useMutation({
    mutationFn: (v: { id: number; done: boolean; reason?: string }) => api<{ message: string }>(`/performance/self/orders/${v.id}/report`, { method: 'POST', body: { done: v.done, reason: v.reason } }),
    onSuccess: (r) => {
      setMessage({ kind: 'ok', text: r.message });
      setOpen(null);
      setReason('');
      void qc.invalidateQueries({ queryKey: ['performance-orders-self'] });
      void qc.invalidateQueries({ queryKey: ['performance-self'] });
    },
    onError: (e) => setMessage({ kind: 'error', text: e instanceof ApiError ? e.message : 'Das hat nicht geklappt' }),
  });
  const reopen = useMutation({
    mutationFn: (id: number) => api<{ message: string }>(`/performance/self/orders/${id}/reopen`, { method: 'POST' }),
    onSuccess: (r) => {
      setMessage({ kind: 'ok', text: r.message });
      void qc.invalidateQueries({ queryKey: ['performance-orders-self'] });
      void qc.invalidateQueries({ queryKey: ['performance-self'] });
    },
    onError: (e) => setMessage({ kind: 'error', text: e instanceof ApiError ? e.message : 'Das hat nicht geklappt' }),
  });

  return (
    <div className="page myexp">
      <PageHead icon="clipboard" app="Projekte" title="Meine Aufträge" />
      {message && (
        <p className={message.kind === 'ok' ? 'banner ok' : 'banner error'} role={message.kind === 'error' ? 'alert' : 'status'}>
          {message.text}
        </p>
      )}
      {q.isError && <p className="banner error">{(q.error as Error).message}</p>}
      {d && !d.employee && <p className="banner error">Für Ihr Benutzerkonto ist kein Mitarbeiter hinterlegt.</p>}
      {d?.employee && (
        <>
          <h2 className="perf-h">Zu erledigen ({d.todo.length})</h2>
          {d.todo.length === 0 && <p className="muted">Ihnen ist aktuell kein Auftrag zugeteilt.</p>}
          <ul className="perf-list">
            {d.todo.map((o) => (
              <li key={o.id} className="card perf-card ord-card">
                <div>
                  <Address o={o} />
                </div>
                <p className="muted perf-goal">
                  {o.project} · {o.unitType}
                  {o.units > 1 ? ` · zählt ${o.units} ${o.unitLabel}` : ''}
                  {o.plannedDay ? ` · geplant ${o.plannedDay === d.day ? 'heute' : dateDe(o.plannedDay)}` : ''}
                </p>
                {o.info && <p className="ord-info">{o.info}</p>}
                {o.attempts > 0 && o.notDoneReason && <p className="perf-hint ord-prev">Zuletzt nicht erledigt: {o.notDoneReason}</p>}
                {open === o.id ? (
                  <div className="ord-reason">
                    <div className="ord-chips" role="group" aria-label="Häufige Gründe">
                      {REASONS.map((r) => (
                        <button key={r} type="button" className={reason === r ? 'perf-day on' : 'perf-day'} aria-pressed={reason === r} onClick={() => setReason(r)}>
                          {r}
                        </button>
                      ))}
                    </div>
                    <input type="text" maxLength={300} placeholder="Grund (Pflicht)" aria-label="Grund, warum nicht erledigt" value={reason} onChange={(e) => setReason(e.target.value)} />
                    <div className="ord-actions">
                      <button type="button" className="btn" onClick={() => (setOpen(null), setReason(''))}>
                        Abbrechen
                      </button>
                      <button type="button" className="btn primary" disabled={reason.trim().length < 3 || done.isPending} onClick={() => done.mutate({ id: o.id, done: false, reason })}>
                        Nicht erledigt melden
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="ord-actions">
                    <button type="button" className="btn" onClick={() => (setOpen(o.id), setReason(''), setMessage(null))}>
                      Nicht erledigt
                    </button>
                    <button type="button" className="btn primary" disabled={done.isPending} onClick={() => done.mutate({ id: o.id, done: true })}>
                      Erledigt
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
          {d.done.length > 0 && (
            <>
              <h2 className="perf-h">Zuletzt erledigt</h2>
              <ul className="fleet-list">
                {d.done.map((o) => (
                  <li key={o.id} className="card">
                    <div className="fleet-row">
                      <span>
                        <Address o={o} />
                      </span>
                      <button type="button" className="btn" disabled={reopen.isPending} onClick={() => reopen.mutate(o.id)}>
                        Zurücknehmen
                      </button>
                    </div>
                    <div className="fleet-row muted">
                      <span>{o.project}</span>
                      <span>{o.doneDay ? (o.doneDay === d.day ? 'heute' : dateDe(o.doneDay)) : ''}</span>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </div>
  );
}
