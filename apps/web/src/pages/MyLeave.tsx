import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FormEvent, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, ApiError } from '../api';
import { RestoredNote, useKeptForm } from '../components/KeptForm';
import { PageHead } from '../components/PageHead';

/**
 * „Mein Urlaub“ (mobil zuerst): Resturlaub, Urlaub beantragen, krank melden, eigene Abwesenheiten –
 * und für Vorgesetzte die Anträge, über die sie entscheiden.
 */
interface Balance {
  year: number;
  entitlement: number;
  adjusted: number;
  carried: number;
  expired: number;
  taken: number;
  planned: number;
  remaining: number;
  carryUntil: string;
}
interface LeaveType {
  id: number;
  name: string;
  kind: string;
  needsApproval: boolean;
}
interface MyLeaveRow {
  id: number;
  name: string;
  typeName: string;
  kind: string;
  dateFrom: string;
  dateTo: string;
  days: number;
  state: 'requested' | 'approved' | 'rejected' | 'cancelled';
  rejectReason: string | null;
  certificateRequired: boolean;
  certificateReceived: boolean;
  cancellable: boolean;
}
interface SelfData {
  employee: { id: number; name: string };
  balance: Balance | null;
  types: LeaveType[];
  leaves: MyLeaveRow[];
  approvalsPending: number;
}
interface Approval {
  id: number;
  name: string;
  employeeName: string;
  typeName: string;
  dateFrom: string;
  dateTo: string;
  days: number;
  note: string | null;
  remainingAfter: number | null;
  alsoAbsent: { name: string; type: string; state: string }[];
  /** Antrag liegt bei jemandem, der heute fehlt – diese Person vertritt */
  standInFor: string | null;
}

const STATE_LABEL: Record<MyLeaveRow['state'], string> = { requested: 'Beantragt', approved: 'Genehmigt', rejected: 'Abgelehnt', cancelled: 'Zurückgezogen' };
const days = (n: number) => `${n.toLocaleString('de-DE', { maximumFractionDigits: 1 })} ${Math.abs(n) === 1 ? 'Tag' : 'Tage'}`;
const dateFmt = new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
const de = (iso: string) => dateFmt.format(new Date(`${iso.slice(0, 10)}T12:00:00`));
const todayIso = () => new Date().toLocaleDateString('sv-SE');

export function MyLeave() {
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const self = useQuery({ queryKey: ['leave-self'], queryFn: () => api<SelfData>('/leave/self'), retry: false });
  const approvals = useQuery({ queryKey: ['leave-approvals'], queryFn: () => api<Approval[]>('/leave/approvals'), retry: false });
  const kept = useKeptForm<{ typeId: number; dateFrom: string; dateTo: string; dayPart: string; note: string }>('leave/self');
  const { form, setForm } = kept;
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string; fields?: Record<string, string> } | null>(null);
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['leave-self'] });
    qc.invalidateQueries({ queryKey: ['leave-approvals'] });
    qc.invalidateQueries({ queryKey: ['list', 'leave'] });
  };

  // Aufruf mit ?neu=vacation|sick (z. B. aus „Mein Tag“) öffnet gleich das passende Formular
  const want = params.get('neu');
  useEffect(() => {
    if (!want || !self.data || !kept.loaded) return;
    const type = self.data.types.find((t) => t.kind === want) ?? self.data.types[0];
    // dieselbe Art schon angefangen: weiter ausfüllen
    if (type && form?.typeId !== type.id) open(type);
    const next = new URLSearchParams(params);
    next.delete('neu');
    setParams(next, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [want, self.data, kept.loaded]);

  function open(type: LeaveType) {
    const sick = !type.needsApproval;
    setMessage(null);
    kept.open({ typeId: type.id, dateFrom: sick ? todayIso() : '', dateTo: sick ? todayIso() : '', dayPart: 'full', note: '' });
  }

  const submit = useMutation({
    mutationFn: (f: NonNullable<typeof form>) =>
      kept.send('senden', (requestId) => api('/leave/self', { method: 'POST', body: { ...f, typeId: Number(f.typeId), note: f.note || undefined }, requestId })),
    onSuccess: (r) => {
      kept.close();
      setMessage({ kind: 'ok', text: r.message });
      refresh();
    },
    onError: (e) => setMessage({ kind: 'error', text: (e as Error).message, fields: (e as ApiError).fields }),
  });
  const cancel = useMutation({
    mutationFn: (id: number) => api(`/leave/self/${id}/cancel`, { method: 'POST', body: {} }),
    onSuccess: () => (setMessage({ kind: 'ok', text: 'Zurückgezogen' }), refresh()),
    onError: (e) => setMessage({ kind: 'error', text: (e as Error).message }),
  });

  const noEmployee = self.error instanceof ApiError && self.error.status === 400;
  const data = self.data;
  const type = form && data?.types.find((t) => t.id === Number(form.typeId));
  const sick = type ? !type.needsApproval : false;
  const fieldErr = (k: string) => (message?.kind === 'error' ? message.fields?.[k] : undefined);

  return (
    <div className="page myleave">
      <PageHead icon="calendar" app="Zeiterfassung" title="Mein Urlaub" sub={data?.employee.name} />

      {message && (
        <p className={message.kind === 'ok' ? 'banner ok' : 'banner error'} role={message.kind === 'error' ? 'alert' : 'status'}>
          {message.text}
        </p>
      )}

      {data && (
        <section className="leave-balance" aria-label="Urlaubskonto">
          <div className="leave-left">
            <span className="leave-left-label">Resturlaub {data.balance?.year}</span>
            <strong className="num">{days(data.balance?.remaining ?? 0)}</strong>
            {(data.balance?.planned ?? 0) > 0 && <span className="muted">davon {days(data.balance!.planned)} beantragt</span>}
          </div>
          {data.balance && (
            <dl className="leave-facts">
              <div>
                <dt>Anspruch</dt>
                <dd className="num">{days(data.balance.entitlement + data.balance.adjusted)}</dd>
              </div>
              {data.balance.carried !== 0 && (
                <div>
                  <dt>Aus dem Vorjahr</dt>
                  <dd className="num">{days(data.balance.carried)}</dd>
                </div>
              )}
              {data.balance.expired > 0 && (
                <div>
                  <dt>Verfallen am {de(data.balance.carryUntil)}</dt>
                  <dd className="num">−{days(data.balance.expired)}</dd>
                </div>
              )}
              <div>
                <dt>Genommen und genehmigt</dt>
                <dd className="num">{days(data.balance.taken)}</dd>
              </div>
            </dl>
          )}
          {data.balance && data.balance.carried > data.balance.expired && todayIso() <= data.balance.carryUntil && (
            <p className="leave-warn">Resturlaub aus dem Vorjahr bitte bis {de(data.balance.carryUntil)} nehmen, sonst verfällt er.</p>
          )}
        </section>
      )}

      {data && !form && (
        <div className="leave-actions">
          {data.types.map((t) => (
            <button key={t.id} type="button" className={`btn${t.kind === 'vacation' ? ' primary' : ''}`} onClick={() => open(t)}>
              {t.kind === 'vacation' ? 'Urlaub beantragen' : t.kind === 'sick' ? 'Krank melden' : t.name}
            </button>
          ))}
        </div>
      )}

      {form && type && <RestoredNote at={kept.restored} onDiscard={() => (setMessage(null), void kept.discard())} />}
      {form && type && (
        <form
          className="leave-form card"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            submit.mutate(form);
          }}
        >
          <h2>{type.kind === 'vacation' ? 'Urlaub beantragen' : type.kind === 'sick' ? 'Krank melden' : type.name}</h2>
          <div className="leave-dates">
            <label>
              {sick ? 'Seit' : 'Von'}
              <input
                type="date"
                required
                value={form.dateFrom}
                aria-invalid={!!fieldErr('dateFrom')}
                onChange={(e) => setForm({ ...form, dateFrom: e.target.value, dateTo: !form.dateTo || form.dateTo < e.target.value ? e.target.value : form.dateTo })}
              />
            </label>
            <label>
              {sick ? 'Voraussichtlich bis' : 'Bis'}
              <input type="date" required min={form.dateFrom} value={form.dateTo} aria-invalid={!!fieldErr('dateTo')} onChange={(e) => setForm({ ...form, dateTo: e.target.value })} />
            </label>
          </div>
          {form.dateFrom && form.dateFrom === form.dateTo && !sick && (
            <fieldset className="leave-part">
              <legend>Umfang</legend>
              {[
                ['full', 'Ganzer Tag'],
                ['am', 'Vormittags'],
                ['pm', 'Nachmittags'],
              ].map(([v, l]) => (
                <label key={v}>
                  <input type="radio" name="dayPart" value={v} checked={form.dayPart === v} onChange={() => setForm({ ...form, dayPart: v })} />
                  {l}
                </label>
              ))}
            </fieldset>
          )}
          <label>
            <span>
              Bemerkung <span className="muted">(optional)</span>
            </span>
            <input value={form.note} maxLength={500} onChange={(e) => setForm({ ...form, note: e.target.value })} placeholder={sick ? 'Keine Diagnose angeben' : 'z. B. Vertretung'} />
          </label>
          {type.kind === 'sick' && <p className="muted">Ab dem 4. Kalendertag bitte die Arbeitsunfähigkeits­bescheinigung (AU) im Büro abgeben.</p>}
          {type.needsApproval && <p className="muted">Wochenenden und Feiertage zählen nicht. Sie bekommen Bescheid, sobald entschieden ist.</p>}
          <div className="leave-form-actions">
            <button type="submit" className="btn primary" disabled={submit.isPending}>
              {sick ? 'Krankmeldung senden' : 'Antrag senden'}
            </button>
            <button type="button" className="btn" onClick={() => void kept.discard()}>
              Abbrechen
            </button>
          </div>
        </form>
      )}

      {(approvals.data?.length ?? 0) > 0 && <Approvals items={approvals.data!} onDone={(text, ok) => (setMessage({ kind: ok ? 'ok' : 'error', text }), refresh())} />}

      {data && (
        <section aria-label="Meine Abwesenheiten">
          <h2 className="section-title">Meine Abwesenheiten</h2>
          {!data.leaves.length && <p className="empty">Noch nichts eingetragen.</p>}
          <ul className="leave-list">
            {data.leaves.map((l) => (
              <li key={l.id} className={`leave-item is-${l.state}`}>
                <div>
                  <strong>{l.name}</strong>
                  <span className="muted num">{days(l.days)}</span>
                  {l.state === 'rejected' && l.rejectReason && <span className="leave-reason">Grund: {l.rejectReason}</span>}
                  {l.state === 'approved' && l.certificateRequired && !l.certificateReceived && <span className="leave-reason">AU bitte im Büro abgeben</span>}
                </div>
                <div className="leave-item-side">
                  <span className={`chip state-${l.state}`}>{STATE_LABEL[l.state]}</span>
                  {l.cancellable && (
                    <button type="button" className="btn small" disabled={cancel.isPending} onClick={() => cancel.mutate(l.id)}>
                      Zurückziehen
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {noEmployee && !(approvals.data?.length ?? 0) && <p className="banner">Ihr Benutzer ist keinem Mitarbeiter zugeordnet. Das Büro trägt Sie unter Mitarbeiter › Benutzerkonto ein.</p>}
      {self.error && !noEmployee && !(approvals.data?.length ?? 0) && <p className="banner">{(self.error as Error).message}</p>}
    </div>
  );
}

function Approvals({ items, onDone }: { items: Approval[]; onDone: (text: string, ok: boolean) => void }) {
  const [rejecting, setRejecting] = useState<number | null>(null);
  const [reason, setReason] = useState('');
  const decide = useMutation({
    mutationFn: ({ id, decision }: { id: number; decision: 'approve' | 'reject' }) =>
      api<{ message: string }>(`/leave/approvals/${id}`, { method: 'POST', body: { decision, reason: decision === 'reject' ? reason : undefined } }),
    onSuccess: (r) => (setRejecting(null), setReason(''), onDone(r.message, true)),
    onError: (e) => onDone((e as Error).message, false),
  });
  return (
    <section aria-label="Zu genehmigen">
      <h2 className="section-title">Zu genehmigen</h2>
      <ul className="leave-list">
        {items.map((a) => (
          <li key={a.id} className="leave-item approval">
            <div>
              <strong>{a.employeeName}</strong>
              <span>
                {a.typeName}: {a.dateFrom === a.dateTo ? de(a.dateFrom) : `${de(a.dateFrom)} – ${de(a.dateTo)}`} <span className="muted num">({days(a.days)})</span>
              </span>
              {a.standInFor && <span className="pill tone-info">in Vertretung für {a.standInFor}</span>}
              {a.note && <span className="muted">„{a.note}“</span>}
              {a.remainingAfter !== null && (
                <span className={a.remainingAfter < 0 ? 'leave-reason' : 'muted'}>Resturlaub danach: {days(a.remainingAfter)}</span>
              )}
              {a.alsoAbsent.length > 0 && (
                <span className="muted">Gleichzeitig weg: {a.alsoAbsent.map((x) => `${x.name} (${x.type}${x.state === 'requested' ? ', beantragt' : ''})`).join(', ')}</span>
              )}
              {rejecting === a.id && (
                <label className="leave-reject">
                  Grund der Ablehnung
                  <input autoFocus value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
                </label>
              )}
            </div>
            <div className="leave-item-side">
              {rejecting === a.id ? (
                <>
                  <button type="button" className="btn small danger" disabled={!reason.trim() || decide.isPending} onClick={() => decide.mutate({ id: a.id, decision: 'reject' })}>
                    Ablehnen
                  </button>
                  <button type="button" className="btn small" onClick={() => setRejecting(null)}>
                    Abbrechen
                  </button>
                </>
              ) : (
                <>
                  <button type="button" className="btn small primary" disabled={decide.isPending} onClick={() => decide.mutate({ id: a.id, decision: 'approve' })}>
                    Genehmigen
                  </button>
                  <button type="button" className="btn small" onClick={() => (setRejecting(a.id), setReason(''))}>
                    Ablehnen …
                  </button>
                </>
              )}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
