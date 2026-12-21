/**
 * Freigaberegeln in der Oberfläche:
 *  - ApprovalRuleEditor: Knopf und Bedingungen einer Regel (Einstellungen › Freigaberegeln, Feld „spec“)
 *  - ApprovalPanel: Leiste im Formular eines Datensatzes – welcher Knopf eine Freigabe braucht, wer freigibt, wie es steht;
 *    anfragen (mit Begründung), freigeben, ablehnen (mit Grund), zurückziehen.
 * Die Prüfung macht der Server (core/approvals.ts) – hier nur Anzeige und Knöpfe.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { api } from '../api';
import { formatDateTime } from '../format';
import { useMeta } from '../session';
import { type Cond, Conditions, conditionsText } from './AutomationEditor';

/* ───────────── Regel bearbeiten ───────────── */

export interface ApprovalSpec {
  conditions: Cond[];
}

export function ApprovalRuleEditor(props: {
  record: Record<string, unknown>;
  value: Partial<ApprovalSpec> | null | undefined;
  readOnly: boolean;
  error?: string;
  onChange: (v: ApprovalSpec) => void;
  onAction: (key: string) => void;
}) {
  const id = useId();
  const { data: models = [] } = useMeta();
  const model = models.find((m) => m.name === props.record.model);
  const conds = props.value?.conditions ?? [];
  const action = String(props.record.action ?? '');
  if (!model) return <p className="muted">Zuerst den Bereich wählen.</p>;
  const label = model.actions.find((a) => a.key === action)?.label;
  const summary = label
    ? `„${label}“ in ${model.labelPlural} braucht ${conds.length ? `eine Freigabe, wenn ${conditionsText(model, conds)}` : 'immer eine Freigabe'}.`
    : 'Welcher Knopf braucht eine Freigabe?';

  if (props.readOnly) return <p className="au-summary">{summary}</p>;
  return (
    <div className="au">
      {props.error && (
        <p className="banner error" role="alert">
          {props.error}
        </p>
      )}
      <p className="au-summary">{summary}</p>
      <section className="au-block">
        <h3>
          <label htmlFor={id}>Knopf</label>
        </h3>
        <select id={id} value={label ? action : ''} onChange={(e) => props.onAction(e.target.value)}>
          <option value="">– Knopf wählen –</option>
          {model.actions.map((a) => (
            <option key={a.key} value={a.key}>
              {a.label}
            </option>
          ))}
        </select>
        <p className="field-help">Drücken lässt sich der Knopf erst mit gültiger Freigabe – auch für mehrere Datensätze auf einmal und in Automatisierungen.</p>
      </section>
      <section className="au-block">
        <h3>Nur wenn …</h3>
        <p className="field-help">Alle Bedingungen müssen zutreffen, z. B. Betrag mindestens 5000. Ohne Bedingung: immer.</p>
        <Conditions model={model} conds={conds} onChange={(c) => props.onChange({ conditions: c })} />
      </section>
    </div>
  );
}

/* ───────────── Leiste im Formular ───────────── */

interface RuleStatus {
  id: number;
  name: string;
  message: string | null;
  approver: string;
  fourEyes: boolean;
  valid: boolean;
  self: boolean;
  request: {
    id: number;
    state: 'pending' | 'approved' | 'rejected' | 'withdrawn';
    note: string | null;
    requestedBy: string;
    requestedAt: string;
    decidedBy: string | null;
    decidedAt: string | null;
    decisionNote: string | null;
    stale: boolean;
  } | null;
  canDecide: boolean;
  canWithdraw: boolean;
}

interface ActionStatus {
  key: string;
  label: string;
  visible: boolean;
  ready: boolean;
  canRequest: boolean;
  rules: RuleStatus[];
}

type Msg = { kind: 'ok' | 'error'; text: string };

/** Stand einer Regel in Worten */
function ruleState(r: RuleStatus): { tone: 'ok' | 'warn' | 'danger' | 'info'; text: string } {
  const q = r.request;
  if (r.valid) return { tone: 'ok', text: `Freigegeben von ${q?.decidedBy ?? '–'}${q?.decidedAt ? `, ${formatDateTime(q.decidedAt)}` : ''}` };
  if (r.self) return { tone: 'ok', text: 'Sie dürfen selbst freigeben – das geschieht beim Drücken des Knopfs' };
  if (!q) return { tone: 'warn', text: 'Noch nicht angefragt' };
  if (q.state === 'pending') return { tone: 'info', text: `Angefragt von ${q.requestedBy}, ${formatDateTime(q.requestedAt)}${q.note ? `: „${q.note}“` : ''}` };
  if (q.state === 'approved' && q.stale) return { tone: 'warn', text: `Freigegeben von ${q.decidedBy}, danach geändert – bitte neu anfragen` };
  if (q.state === 'rejected') return { tone: 'danger', text: `Abgelehnt von ${q.decidedBy}${q.decisionNote ? `: „${q.decisionNote}“` : ''}` };
  return { tone: 'warn', text: 'Anfrage zurückgezogen' };
}

export function ApprovalPanel(props: { model: string; id: number; dirty: boolean; onMessage: (m: Msg) => void; onChanged: () => void }) {
  const qc = useQueryClient();
  const key = ['approvals', props.model, props.id];
  const { data } = useQuery({ queryKey: key, queryFn: () => api<{ actions: ActionStatus[] }>(`/approvals/record/${props.model}/${props.id}`) });
  // offenes Eingabefeld: Begründung zur Anfrage (Knopf) oder Grund der Ablehnung (Anfrage)
  const [form, setForm] = useState<{ kind: 'request'; action: string } | { kind: 'reject'; request: number } | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const textId = useId();

  if (!data?.actions.length) return null;

  async function send(path: string, body: Record<string, unknown>) {
    setBusy(true);
    try {
      const res = await api<{ message: string }>(path, { method: 'POST', body });
      props.onMessage({ kind: 'ok', text: res.message });
      setForm(null);
      setText('');
      props.onChanged();
    } catch (err) {
      props.onMessage({ kind: 'error', text: (err as Error).message });
    } finally {
      setBusy(false);
      qc.invalidateQueries({ queryKey: key });
    }
  }

  return (
    <section className="approval-panel" aria-label="Freigaben">
      {data.actions.map((a) => (
        <div key={a.key} className="approval-action">
          <div className="approval-head">
            <strong>Freigabe für „{a.label}“</strong>
            <span className={`pill tone-${a.ready ? 'ok' : 'warn'}`}>{a.ready ? 'kann ausgeführt werden' : 'braucht Freigabe'}</span>
            {a.canRequest && !form && (
              <button type="button" className="btn small primary" disabled={props.dirty || busy} title={props.dirty ? 'Erst speichern' : undefined} onClick={() => setForm({ kind: 'request', action: a.key })}>
                Freigabe anfragen
              </button>
            )}
          </div>
          <ul className="approval-rules">
            {a.rules.map((r) => {
              const st = ruleState(r);
              const q = r.request;
              return (
                <li key={r.id}>
                  <div>
                    <span className="approval-rule">{r.name}</span> <span className="muted">· gibt frei: {r.approver || '–'}{r.fourEyes ? ' (Vier-Augen-Prinzip)' : ''}</span>
                  </div>
                  <div className={`approval-state tone-${st.tone}`}>{st.text}</div>
                  {r.message && <div className="field-help">{r.message}</div>}
                  {q && (r.canDecide || r.canWithdraw) && !form && (
                    <div className="approval-buttons">
                      {r.canDecide && (
                        <>
                          <button type="button" className="btn small primary" disabled={busy} onClick={() => send(`/approvals/${q.id}/approve`, {})}>
                            Freigeben
                          </button>
                          <button type="button" className="btn small" disabled={busy} onClick={() => setForm({ kind: 'reject', request: q.id })}>
                            Ablehnen …
                          </button>
                        </>
                      )}
                      {r.canWithdraw && (
                        <button type="button" className="btn small" disabled={busy} onClick={() => send(`/approvals/${q.id}/withdraw`, {})}>
                          Anfrage zurückziehen
                        </button>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          {form && ((form.kind === 'request' && form.action === a.key) || (form.kind === 'reject' && a.rules.some((r) => r.request?.id === form.request))) && (
            <form
              className="approval-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (form.kind === 'request') send(`/approvals/record/${props.model}/${props.id}/${a.key}/request`, { note: text });
                else send(`/approvals/${form.request}/reject`, { note: text });
              }}
            >
              <label htmlFor={textId}>{form.kind === 'request' ? 'Begründung (optional)' : 'Grund der Ablehnung'}</label>
              <textarea id={textId} rows={2} value={text} required={form.kind === 'reject'} maxLength={2000} onChange={(e) => setText(e.target.value)} autoFocus />
              <div className="approval-buttons">
                <button type="submit" className="btn small primary" disabled={busy || (form.kind === 'reject' && !text.trim())}>
                  {form.kind === 'request' ? 'Anfrage senden' : 'Ablehnen'}
                </button>
                <button type="button" className="btn small" onClick={() => { setForm(null); setText(''); }}>
                  Abbrechen
                </button>
              </div>
            </form>
          )}
        </div>
      ))}
    </section>
  );
}
