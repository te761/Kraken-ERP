import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FormEvent, useEffect, useState } from 'react';
import { Camera, Car, Receipt, Utensils, Wrench } from 'lucide-react';
import { api, ApiError, fileToUpload, fileUrl, openPdf } from '../api';
import { PageHead } from '../components/PageHead';

/**
 * „Meine Spesen“ (mobil zuerst): Verpflegung, Fahrten, Auslöse und Belege eintragen und einreichen –
 * und für Projektleitung und Vorgesetzte die Spesen, die sie prüfen.
 */
type Kind = 'meal' | 'tariff' | 'mileage' | 'receipt';
type Trip = 'day' | 'arrival' | 'departure' | 'full';
type State = 'draft' | 'submitted' | 'approved' | 'rejected' | 'cancelled';

interface Entry {
  id: number;
  name: string;
  kind: Kind;
  day: string;
  state: State;
  amount: number;
  projectName: string | null;
  rejectReason: string | null;
  exported: boolean;
  files: number;
  approverName: string | null;
  projectId: number | null;
  trip: Trip | null;
  timeFrom: string | null;
  timeTo: string | null;
  breakfast: boolean;
  lunch: boolean;
  dinner: boolean;
  rateId: number | null;
  quantity: number | null;
  fromPlace: string | null;
  toPlace: string | null;
  category: string | null;
  merchant: string | null;
  receiptAmount: number | null;
  description: string | null;
}
interface SelfData {
  employee: { id: number; name: string };
  entries: Entry[];
  tariffs: { id: number; name: string; amount: number }[];
  rates: { meal8h: number; meal24h: number; mealTravel: number; mileage: number };
  month: { approved: number; open: number };
  approvalsPending: number;
}
interface Approval {
  id: number;
  name: string;
  employeeName: string;
  projectName: string | null;
  kind: Kind;
  day: string;
  amount: number;
  description: string | null;
  trip: Trip | null;
  hours: number | null;
  category: string | null;
  merchant: string | null;
  quantity: number | null;
  fromPlace: string | null;
  toPlace: string | null;
  timeFrom: string | null;
  timeTo: string | null;
  breakfast: boolean;
  lunch: boolean;
  dinner: boolean;
  receiptAmount: string | null;
  files: { id: number; name: string; mimeType: string }[];
  sameDay: { name: string; state: string; amount: number }[];
  standInFor: string | null;
}
interface Form {
  id?: number;
  kind: Kind;
  day: string;
  projectId: string;
  description: string;
  trip: Trip;
  timeFrom: string;
  timeTo: string;
  breakfast: boolean;
  lunch: boolean;
  dinner: boolean;
  rateId: string;
  quantity: string;
  fromPlace: string;
  toPlace: string;
  category: string;
  merchant: string;
  receiptAmount: string;
  files: File[];
  existingFiles: number;
}

const TRIPS: [Trip, string, string][] = [
  ['day', 'Eintägig', 'mehr als 8 Stunden unterwegs'],
  ['full', 'Ganzer Tag', '24 Stunden unterwegs'],
  ['arrival', 'Anreisetag', 'mehrtägig, mit Übernachtung'],
  ['departure', 'Abreisetag', 'mehrtägig, mit Übernachtung'],
];
const CATEGORIES: [string, string][] = [
  ['fuel', 'Tanken'],
  ['parking', 'Parken / Maut'],
  ['material', 'Material / Werkzeug'],
  ['purchase', 'Einkauf für die Firma'],
  ['other', 'Sonstiges'],
];
const KIND_LABEL: Record<Kind, string> = { meal: 'Verpflegung', tariff: 'Auslöse', mileage: 'Fahrt mit Privat-Pkw', receipt: 'Beleg / Einkauf' };
const STATE_LABEL: Record<State, string> = { draft: 'Entwurf', submitted: 'Zur Prüfung', approved: 'Genehmigt', rejected: 'Abgelehnt', cancelled: 'Storniert' };
const STATE_CLASS: Record<State, string> = { draft: '', submitted: 'state-requested', approved: 'state-approved', rejected: 'state-rejected', cancelled: '' };

const euro = (n: number) => n.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
const dateFmt = new Intl.DateTimeFormat('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric' });
const de = (iso: string) => dateFmt.format(new Date(`${iso.slice(0, 10)}T12:00:00`));
const todayIso = () => new Date().toLocaleDateString('sv-SE');
const num = (s: string) => {
  const n = Number(s.replace(',', '.'));
  return Number.isFinite(n) ? n : NaN;
};
const km = (n: number) => n.toLocaleString('de-DE', { maximumFractionDigits: 1 });
const catLabel = (c: string | null) => CATEGORIES.find(([v]) => v === c)?.[1] ?? '';

function blank(kind: Kind): Form {
  return {
    kind, day: todayIso(), projectId: '', description: '', trip: 'day', timeFrom: '06:30', timeTo: '16:30', breakfast: false, lunch: false, dinner: false,
    rateId: '', quantity: kind === 'tariff' ? '1' : '', fromPlace: '', toPlace: '', category: 'fuel', merchant: '', receiptAmount: '', files: [], existingFiles: 0,
  };
}
function fromEntry(e: Entry): Form {
  return {
    id: e.id, kind: e.kind, day: e.day.slice(0, 10), projectId: e.projectId ? String(e.projectId) : '', description: e.description ?? '', trip: e.trip ?? 'day',
    timeFrom: e.timeFrom ?? '06:30', timeTo: e.timeTo ?? '16:30', breakfast: e.breakfast, lunch: e.lunch, dinner: e.dinner, rateId: e.rateId ? String(e.rateId) : '',
    quantity: e.quantity != null ? String(e.quantity).replace('.', ',') : '', fromPlace: e.fromPlace ?? '', toPlace: e.toPlace ?? '', category: e.category ?? 'fuel',
    merchant: e.merchant ?? '', receiptAmount: e.receiptAmount != null ? String(e.receiptAmount).replace('.', ',') : '', files: [], existingFiles: e.files,
  };
}

/** Nur zur Anzeige vor dem Senden – die Datenbank rechnet verbindlich */
function preview(f: Form, d: SelfData): { amount: number | null; hint?: string } {
  if (f.kind === 'meal') {
    let base = f.trip === 'full' ? d.rates.meal24h : f.trip === 'day' ? d.rates.meal8h : d.rates.mealTravel;
    if (f.trip === 'day') {
      const [h1, m1] = f.timeFrom.split(':').map(Number);
      const [h2, m2] = f.timeTo.split(':').map(Number);
      const hours = (h2 * 60 + m2 - (h1 * 60 + m1)) / 60;
      if (!(hours > 0)) return { amount: null, hint: 'Die Rückkehr liegt vor der Abfahrt.' };
      if (hours <= 8) return { amount: null, hint: 'Bei höchstens 8 Stunden Abwesenheit gibt es keine Pauschale.' };
    }
    const cut = ((f.breakfast ? 0.2 : 0) + (f.lunch ? 0.4 : 0) + (f.dinner ? 0.4 : 0)) * d.rates.meal24h;
    return { amount: Math.max(Math.round((base - cut) * 100) / 100, 0), hint: cut > 0 ? `abzüglich ${euro(cut)} für gestellte Mahlzeiten` : undefined };
  }
  if (f.kind === 'mileage') {
    const k = num(f.quantity);
    return { amount: k > 0 ? Math.round(k * d.rates.mileage * 100) / 100 : null, hint: `${d.rates.mileage.toLocaleString('de-DE', { minimumFractionDigits: 2 })} € je Kilometer` };
  }
  if (f.kind === 'tariff') {
    const t = d.tariffs.find((x) => x.id === Number(f.rateId));
    const q = num(f.quantity);
    return { amount: t && q > 0 ? Math.round(t.amount * q * 100) / 100 : null };
  }
  const a = num(f.receiptAmount);
  return { amount: a > 0 ? a : null };
}

export function MyExpenses() {
  const qc = useQueryClient();
  const self = useQuery({ queryKey: ['expense-self'], queryFn: () => api<SelfData>('/expenses/self'), retry: false });
  const approvals = useQuery({ queryKey: ['expense-approvals'], queryFn: () => api<Approval[]>('/expenses/approvals'), retry: false });
  const projects = useQuery({
    queryKey: ['expense-projects'],
    queryFn: () => api<{ items: { id: number; name: string; code: string | null }[] }>('/models/project?limit=200&f.state=active'),
    retry: false,
    staleTime: 5 * 60_000,
  });
  const [form, setForm] = useState<Form | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string; fields?: Record<string, string> } | null>(null);
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['expense-self'] });
    qc.invalidateQueries({ queryKey: ['expense-approvals'] });
    qc.invalidateQueries({ queryKey: ['list', 'expense'] });
  };

  const save = useMutation({
    mutationFn: async ({ f, submit }: { f: Form; submit: boolean }) => {
      const files = await Promise.all(f.files.map((x) => fileToUpload(x)));
      const q = num(f.quantity);
      const body = {
        kind: f.kind,
        day: f.day,
        projectId: f.projectId ? Number(f.projectId) : null,
        description: f.description.trim() || null,
        ...(f.kind === 'meal' ? { trip: f.trip, timeFrom: f.trip === 'day' ? f.timeFrom : null, timeTo: f.trip === 'day' ? f.timeTo : null, breakfast: f.breakfast, lunch: f.lunch, dinner: f.dinner } : {}),
        ...(f.kind === 'tariff' ? { rateId: f.rateId ? Number(f.rateId) : null, quantity: q > 0 ? q : null } : {}),
        ...(f.kind === 'mileage' ? { quantity: q > 0 ? q : null, fromPlace: f.fromPlace.trim() || null, toPlace: f.toPlace.trim() || null } : {}),
        ...(f.kind === 'receipt' ? { category: f.category, merchant: f.merchant.trim() || null, receiptAmount: num(f.receiptAmount) > 0 ? num(f.receiptAmount) : null } : {}),
      };
      if (f.id) {
        // vorhandenen Entwurf ändern, Belege nachreichen, dann ggf. einreichen
        await api(`/expenses/self/${f.id}`, { method: 'POST', body });
        for (const file of files) await api(`/expenses/self/${f.id}/attachments`, { method: 'POST', body: file });
        if (submit) return api<{ message: string }>(`/expenses/self/${f.id}/submit`, { method: 'POST', body: {} });
        return { message: 'Entwurf gespeichert' };
      }
      return api<{ message: string }>('/expenses/self', { method: 'POST', body: { ...body, files, submit } });
    },
    onSuccess: (r) => {
      setForm(null);
      setMessage({ kind: 'ok', text: r.message });
      refresh();
    },
    onError: (e) => setMessage({ kind: 'error', text: (e as Error).message, fields: (e as ApiError).fields }),
  });
  const act = useMutation({
    mutationFn: ({ id, what }: { id: number; what: 'submit' | 'withdraw' | 'delete' }) =>
      what === 'delete' ? api<{ message: string }>(`/expenses/self/${id}`, { method: 'DELETE' }) : api<{ message: string }>(`/expenses/self/${id}/${what}`, { method: 'POST', body: {} }),
    onSuccess: (r) => (setMessage({ kind: 'ok', text: r.message }), refresh()),
    onError: (e) => setMessage({ kind: 'error', text: (e as Error).message }),
  });

  const data = self.data;
  const noEmployee = self.error instanceof ApiError && self.error.status === 400;
  const pending = approvals.data ?? [];
  const fieldErr = (k: string) => (message?.kind === 'error' ? message.fields?.[k] : undefined);

  // Aus der Benachrichtigung („Spesen zu prüfen“) gleich zum Prüfen
  useEffect(() => {
    if (window.location.pathname.endsWith('/pruefen') && pending.length) document.getElementById('spesen-pruefen')?.scrollIntoView({ block: 'start' });
  }, [pending.length]);

  return (
    <div className="page myexp">
      <PageHead icon="receipt" app="Zeiterfassung" title="Meine Spesen" sub={data?.employee.name} />

      {message && (
        <p className={message.kind === 'ok' ? 'banner ok' : 'banner error'} role={message.kind === 'error' ? 'alert' : 'status'}>
          {message.text}
        </p>
      )}

      {pending.length > 0 && <ApprovalList items={pending} onDone={(text, ok) => (setMessage({ kind: ok ? 'ok' : 'error', text }), refresh())} />}

      {data && (
        <section className="exp-sum" aria-label="Diesen Monat">
          <div>
            <span className="muted">Genehmigt in diesem Monat</span>
            <strong className="num">{euro(data.month.approved)}</strong>
          </div>
          <div>
            <span className="muted">Noch offen</span>
            <strong className="num">{euro(data.month.open)}</strong>
          </div>
        </section>
      )}

      {data && !form && (
        <div className="exp-kinds">
          <button type="button" className="exp-kind" onClick={() => (setMessage(null), setForm(blank('meal')))}>
            <Utensils size={22} aria-hidden />
            <strong>Verpflegung</strong>
            <span>Pauschale für Tage unterwegs</span>
          </button>
          <button type="button" className="exp-kind" onClick={() => (setMessage(null), setForm(blank('receipt')))}>
            <Receipt size={22} aria-hidden />
            <strong>Beleg / Einkauf</strong>
            <span>Tanken, Material, Einkäufe</span>
          </button>
          <button type="button" className="exp-kind" onClick={() => (setMessage(null), setForm(blank('mileage')))}>
            <Car size={22} aria-hidden />
            <strong>Fahrt mit Privat-Pkw</strong>
            <span>{data.rates.mileage.toLocaleString('de-DE', { minimumFractionDigits: 2 })} € je Kilometer</span>
          </button>
          {data.tariffs.length > 0 && (
            <button type="button" className="exp-kind" onClick={() => (setMessage(null), setForm(blank('tariff')))}>
              <Wrench size={22} aria-hidden />
              <strong>Auslöse</strong>
              <span>nach Tarif</span>
            </button>
          )}
        </div>
      )}

      {form && data && (
        <form
          className="leave-form card exp-form"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            save.mutate({ f: form, submit: true });
          }}
        >
          <h2>{form.id ? `${KIND_LABEL[form.kind]} ändern` : KIND_LABEL[form.kind]}</h2>
          <div className="leave-dates">
            <label>
              Tag
              <input type="date" required max={todayIso()} value={form.day} aria-invalid={!!fieldErr('day')} onChange={(e) => setForm({ ...form, day: e.target.value })} />
              {fieldErr('day') && <span className="field-error">{fieldErr('day')}</span>}
            </label>
            {projects.data && (
              <label>
                <span>
                  Projekt <span className="muted">(optional)</span>
                </span>
                <select value={form.projectId} onChange={(e) => setForm({ ...form, projectId: e.target.value })}>
                  <option value="">–</option>
                  {projects.data.items.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.code ? `${p.code} – ` : ''}
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>

          {form.kind === 'meal' && (
            <>
              <fieldset className="exp-trips">
                <legend>Wie lange waren Sie unterwegs?</legend>
                {TRIPS.map(([v, l, sub]) => (
                  <label key={v} className={form.trip === v ? 'on' : ''}>
                    <input type="radio" name="trip" value={v} checked={form.trip === v} onChange={() => setForm({ ...form, trip: v })} />
                    <span>
                      <strong>{l}</strong>
                      <small>{sub}</small>
                    </span>
                  </label>
                ))}
              </fieldset>
              {form.trip === 'day' && (
                <div className="leave-dates">
                  <label>
                    Abfahrt
                    <input type="time" required value={form.timeFrom} aria-invalid={!!fieldErr('timeFrom')} onChange={(e) => setForm({ ...form, timeFrom: e.target.value })} />
                  </label>
                  <label>
                    Rückkehr
                    <input type="time" required value={form.timeTo} aria-invalid={!!fieldErr('timeTo')} onChange={(e) => setForm({ ...form, timeTo: e.target.value })} />
                    {fieldErr('timeTo') && <span className="field-error">{fieldErr('timeTo')}</span>}
                  </label>
                </div>
              )}
              <fieldset className="leave-part">
                <legend>Mahlzeiten, die gestellt wurden (z. B. im Hotel)</legend>
                {(
                  [
                    ['breakfast', 'Frühstück'],
                    ['lunch', 'Mittagessen'],
                    ['dinner', 'Abendessen'],
                  ] as const
                ).map(([k, l]) => (
                  <label key={k}>
                    <input type="checkbox" checked={form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.checked })} />
                    {l}
                  </label>
                ))}
              </fieldset>
            </>
          )}

          {form.kind === 'mileage' && (
            <>
              <div className="leave-dates">
                <label>
                  Von
                  <input required value={form.fromPlace} maxLength={100} placeholder="z. B. Lager Essen" onChange={(e) => setForm({ ...form, fromPlace: e.target.value })} />
                </label>
                <label>
                  Nach
                  <input required value={form.toPlace} maxLength={100} placeholder="z. B. Baustelle Bochum" onChange={(e) => setForm({ ...form, toPlace: e.target.value })} />
                </label>
              </div>
              <label>
                Gefahrene Kilometer (hin und zurück zusammen)
                <input required inputMode="decimal" value={form.quantity} placeholder="48,5" aria-invalid={!!fieldErr('quantity')} onChange={(e) => setForm({ ...form, quantity: e.target.value })} />
                {fieldErr('quantity') && <span className="field-error">{fieldErr('quantity')}</span>}
              </label>
            </>
          )}

          {form.kind === 'tariff' && (
            <div className="leave-dates">
              <label>
                Auslöse
                <select required value={form.rateId} onChange={(e) => setForm({ ...form, rateId: e.target.value })}>
                  <option value="">Bitte wählen</option>
                  {data.tariffs.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name} – {euro(t.amount)} je Tag
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Tage
                <input required inputMode="decimal" value={form.quantity} onChange={(e) => setForm({ ...form, quantity: e.target.value })} />
              </label>
            </div>
          )}

          {form.kind === 'receipt' && (
            <>
              <div className="leave-dates">
                <label>
                  Wofür?
                  <select value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
                    {CATEGORIES.map(([v, l]) => (
                      <option key={v} value={v}>
                        {l}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Betrag laut Beleg (€)
                  <input required inputMode="decimal" value={form.receiptAmount} placeholder="23,99" aria-invalid={!!fieldErr('receiptAmount')} onChange={(e) => setForm({ ...form, receiptAmount: e.target.value })} />
                  {fieldErr('receiptAmount') && <span className="field-error">{fieldErr('receiptAmount')}</span>}
                </label>
              </div>
              <label>
                <span>
                  Gekauft bei <span className="muted">(optional)</span>
                </span>
                <input value={form.merchant} maxLength={100} placeholder="z. B. Baumarkt" onChange={(e) => setForm({ ...form, merchant: e.target.value })} />
              </label>
              <label className="exp-photo">
                <span>
                  <Camera size={18} aria-hidden /> Foto vom Beleg {form.existingFiles > 0 && <span className="muted">({form.existingFiles} schon angehängt)</span>}
                </span>
                <input type="file" accept="image/*,application/pdf" multiple onChange={(e) => setForm({ ...form, files: Array.from(e.target.files ?? []) })} />
                {form.files.length > 0 && <span className="muted">{form.files.map((x) => x.name).join(', ')}</span>}
              </label>
            </>
          )}

          <label>
            <span>
              Bemerkung <span className="muted">(optional)</span>
            </span>
            <input value={form.description} maxLength={300} placeholder={form.kind === 'receipt' ? 'z. B. Schrauben für Baustelle' : ''} onChange={(e) => setForm({ ...form, description: e.target.value })} />
          </label>

          {(() => {
            const p = preview(form, data);
            return (
              <p className="exp-preview" aria-live="polite">
                {p.amount !== null ? (
                  <>
                    Erstattung <strong className="num">{euro(p.amount)}</strong>
                    {p.hint && <span className="muted"> – {p.hint}</span>}
                  </>
                ) : (
                  <span className="muted">{p.hint ?? 'Die Erstattung wird nach Ihren Angaben berechnet.'}</span>
                )}
              </p>
            );
          })()}

          {message?.kind === 'error' && !Object.keys(message.fields ?? {}).length && null}
          <div className="leave-form-actions">
            <button type="submit" className="btn primary" disabled={save.isPending}>
              Einreichen
            </button>
            <button type="button" className="btn" disabled={save.isPending} onClick={() => save.mutate({ f: form, submit: false })}>
              Als Entwurf speichern
            </button>
            <button type="button" className="btn" onClick={() => setForm(null)}>
              Abbrechen
            </button>
          </div>
        </form>
      )}

      {data && (
        <section aria-label="Meine Spesen">
          <div className="exp-list-head">
            <h2 className="section-title">Meine Einträge</h2>
            <MonthPdf />
          </div>
          {!data.entries.length && <p className="empty">Noch nichts eingetragen.</p>}
          <ul className="leave-list">
            {data.entries.map((e) => (
              <li key={e.id} className={`leave-item is-${e.state === 'submitted' ? 'requested' : e.state}`}>
                <div>
                  <strong>{e.name}</strong>
                  <span className="muted">
                    {de(e.day)}
                    {e.projectName ? ` · ${e.projectName}` : ''}
                  </span>
                  {e.state === 'submitted' && e.approverName && <span className="muted">wird geprüft von {e.approverName}</span>}
                  {e.state === 'rejected' && e.rejectReason && <span className="leave-reason">Grund: {e.rejectReason}</span>}
                  {e.state === 'draft' && e.kind === 'receipt' && e.files === 0 && <span className="leave-reason">Beleg fehlt noch</span>}
                  {e.exported && <span className="muted">an die Lohnabrechnung übergeben</span>}
                </div>
                <div className="leave-item-side">
                  <strong className="num">{euro(e.amount)}</strong>
                  <span className={`chip ${STATE_CLASS[e.state]}`}>{STATE_LABEL[e.state]}</span>
                  {e.state === 'draft' && (
                    <span className="exp-row-actions">
                      <button type="button" className="btn small primary" disabled={act.isPending} onClick={() => act.mutate({ id: e.id, what: 'submit' })}>
                        Einreichen
                      </button>
                      <button type="button" className="btn small" onClick={() => (setMessage(null), setForm(fromEntry(e)), window.scrollTo({ top: 0, behavior: 'smooth' }))}>
                        Ändern
                      </button>
                      <button type="button" className="btn small" disabled={act.isPending} onClick={() => confirm('Entwurf löschen?') && act.mutate({ id: e.id, what: 'delete' })}>
                        Löschen
                      </button>
                    </span>
                  )}
                  {(e.state === 'submitted' || e.state === 'rejected') && !e.exported && (
                    <button type="button" className="btn small" disabled={act.isPending} onClick={() => act.mutate({ id: e.id, what: 'withdraw' })}>
                      {e.state === 'rejected' ? 'Überarbeiten' : 'Zurückziehen'}
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {noEmployee && !pending.length && <p className="banner">Ihr Benutzer ist keinem Mitarbeiter zugeordnet. Das Büro trägt Sie unter Mitarbeiter › Benutzerkonto ein.</p>}
      {self.error && !noEmployee && !pending.length && <p className="banner">{(self.error as Error).message}</p>}
    </div>
  );
}

/** Spesenabrechnung eines Monats als PDF (zum Unterschreiben) */
function MonthPdf() {
  const months = Array.from({ length: 6 }, (_, i) => {
    const d = new Date();
    d.setDate(1);
    d.setMonth(d.getMonth() - i);
    return { value: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`, label: d.toLocaleDateString('de-DE', { month: 'long', year: 'numeric' }) };
  });
  const [month, setMonth] = useState(months[0].value);
  const [error, setError] = useState('');
  return (
    <span className="exp-pdf">
      <label className="sr-only" htmlFor="exp-month">
        Monat
      </label>
      <select id="exp-month" value={month} onChange={(e) => setMonth(e.target.value)}>
        {months.map((m) => (
          <option key={m.value} value={m.value}>
            {m.label}
          </option>
        ))}
      </select>
      <button type="button" className="btn small" onClick={() => openPdf(`/expenses/statement?month=${month}`).catch((e: Error) => setError(e.message))}>
        Abrechnung (PDF)
      </button>
      {error && <span className="field-error">{error}</span>}
    </span>
  );
}

/** Belege der zu prüfenden Spesen: Fotos als Vorschaubild, PDFs zum Öffnen */
function Receipts({ files }: { files: Approval['files'] }) {
  const [urls, setUrls] = useState<Record<number, string>>({});
  useEffect(() => {
    let off = false;
    for (const f of files) {
      if (!f.mimeType.startsWith('image/')) continue;
      fileUrl(`/expenses/files/${f.id}`)
        .then((u) => !off && setUrls((p) => ({ ...p, [f.id]: u })))
        .catch(() => undefined);
    }
    return () => {
      off = true;
    };
  }, [files]);
  const open = async (id: number) => window.open(await fileUrl(`/expenses/files/${id}`), '_blank');
  if (!files.length) return null;
  return (
    <span className="exp-files">
      {files.map((f) =>
        urls[f.id] ? (
          <button key={f.id} type="button" className="exp-thumb" onClick={() => void open(f.id)} aria-label={`${f.name} groß ansehen`}>
            <img src={urls[f.id]} alt={f.name} />
          </button>
        ) : (
          <button key={f.id} type="button" className="btn small" onClick={() => void open(f.id)}>
            {f.name}
          </button>
        ),
      )}
    </span>
  );
}

function detail(a: Approval) {
  if (a.kind === 'meal') {
    const meals = [a.breakfast && 'Frühstück', a.lunch && 'Mittag', a.dinner && 'Abend'].filter(Boolean).join(', ');
    const trip = TRIPS.find(([v]) => v === a.trip)?.[1] ?? '';
    return `${trip}${a.trip === 'day' && a.timeFrom ? ` ${a.timeFrom}–${a.timeTo} Uhr (${a.hours?.toLocaleString('de-DE')} Std.)` : ''}${meals ? ` · gestellt: ${meals}` : ''}`;
  }
  if (a.kind === 'mileage') return `${a.fromPlace} → ${a.toPlace}, ${km(a.quantity ?? 0)} km`;
  if (a.kind === 'receipt') return `${catLabel(a.category)}${a.merchant ? ` bei ${a.merchant}` : ''}`;
  return a.quantity ? `${km(a.quantity)} ${a.quantity === 1 ? 'Tag' : 'Tage'}` : '';
}

function ApprovalList({ items, onDone }: { items: Approval[]; onDone: (text: string, ok: boolean) => void }) {
  const [rejecting, setRejecting] = useState<number | null>(null);
  const [reason, setReason] = useState('');
  const decide = useMutation({
    mutationFn: ({ id, decision }: { id: number; decision: 'approve' | 'reject' }) =>
      api<{ message: string }>(`/expenses/approvals/${id}`, { method: 'POST', body: { decision, reason: decision === 'reject' ? reason : undefined } }),
    onSuccess: (r) => (setRejecting(null), setReason(''), onDone(r.message, true)),
    onError: (e) => onDone((e as Error).message, false),
  });
  return (
    <section id="spesen-pruefen" aria-label="Zu prüfen" className="exp-approvals">
      <h2 className="section-title">Zu prüfen ({items.length})</h2>
      <ul className="leave-list">
        {items.map((a) => (
          <li key={a.id} className="leave-item approval">
            <div>
              <strong>
                {a.employeeName} – {a.name}
              </strong>
              <span className="muted">
                {de(a.day)}
                {a.projectName ? ` · ${a.projectName}` : ''}
              </span>
              <span>{detail(a)}</span>
              {a.description && <span className="muted">„{a.description}“</span>}
              {a.standInFor && <span className="pill tone-info">in Vertretung für {a.standInFor}</span>}
              {a.sameDay.length > 0 && <span className="muted">Am selben Tag außerdem: {a.sameDay.map((x) => `${x.name} (${euro(x.amount)})`).join(', ')}</span>}
              <Receipts files={a.files} />
              {rejecting === a.id && (
                <label className="leave-reject">
                  Grund der Ablehnung
                  <input autoFocus value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
                </label>
              )}
            </div>
            <div className="leave-item-side">
              <strong className="num">{euro(a.amount)}</strong>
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
