import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FormEvent, useEffect, useState } from 'react';
import { Banknote, Briefcase, Camera, Car, Receipt, Utensils, Wrench } from 'lucide-react';
import { api, ApiError, fileToUpload, fileUrl, openPdf } from '../api';
import { PageHead } from '../components/PageHead';

/**
 * „Meine Spesen“ (mobil zuerst): Verpflegung, Fahrten, Auslöse und Belege eintragen und einreichen –
 * und für Projektleitung und Vorgesetzte die Spesen, die sie prüfen.
 */
type Kind = 'meal' | 'tariff' | 'mileage' | 'receipt' | 'lodging' | 'lodging_flat';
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
  tripId: number | null;
  countryId: number | null;
  paidBy: string;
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
interface Country {
  id: number;
  name: string;
  meal24h: number;
  meal8h: number;
  lodging: number;
}
interface TripInfo {
  countryName: string | null;
  countryId: number | null;
  projectId: number | null;
  planned: boolean;
  advanceId: number | null;
  advanceAmount: number | null;
  advanceState: 'requested' | 'approved' | null;
  advancePaid: boolean | null;
  advanceSettled: boolean | null;
  id: number;
  name: string;
  destination: string | null;
  startDay: string;
  endDay: string;
  projectName: string | null;
}
interface SelfData {
  employee: { id: number; name: string };
  entries: Entry[];
  trips: TripInfo[];
  countries: Country[];
  tariffs: { id: number; name: string; amount: number }[];
  rates: {
    meal8h: number;
    meal24h: number;
    mealTravel: number;
    mileage: number;
  };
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
  tripId: number | null;
  tripName: string | null;
  paidBy: string;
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
  countryId: string;
  tripId?: number;
  files: File[];
  existingFiles: number;
}
interface AdvanceForm {
  name: string;
  destination: string;
  countryId: string;
  projectId: string;
  startDay: string;
  endDay: string;
  amount: string;
  reason: string;
}
interface AdvanceApproval {
  id: number;
  employeeName: string;
  tripName: string;
  destination: string | null;
  countryName: string | null;
  startDay: string;
  endDay: string;
  projectName: string | null;
  amount: number;
  reason: string | null;
  standInFor: string | null;
}
interface TripForm {
  tripId?: number;
  name: string;
  destination: string;
  startDay: string;
  endDay: string;
  projectId: string;
  timeFrom: string;
  timeTo: string;
  countryId: string;
  mode: 'none' | 'receipt' | 'flat' | 'company';
  amount: string;
  hotel: string;
  breakfastIncluded: boolean;
  files: File[];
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
  ['train', 'Bahn'],
  ['flight', 'Flug'],
  ['taxi', 'Taxi / ÖPNV'],
  ['rental', 'Mietwagen'],
  ['other', 'Sonstiges'],
];
const KIND_LABEL: Record<Kind, string> = {
  meal: 'Verpflegung',
  tariff: 'Auslöse',
  mileage: 'Fahrt mit Privat-Pkw',
  receipt: 'Beleg / Einkauf',
  lodging: 'Übernachtung',
  lodging_flat: 'Übernachtungspauschale',
};
const STATE_LABEL: Record<State, string> = {
  draft: 'Entwurf',
  submitted: 'Zur Prüfung',
  approved: 'Genehmigt',
  rejected: 'Abgelehnt',
  cancelled: 'Storniert',
};
const STATE_CLASS: Record<State, string> = {
  draft: '',
  submitted: 'state-requested',
  approved: 'state-approved',
  rejected: 'state-rejected',
  cancelled: '',
};

const euro = (n: number) => n.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
const dateFmt = new Intl.DateTimeFormat('de-DE', {
  weekday: 'short',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
});
const de = (iso: string) => dateFmt.format(new Date(`${iso.slice(0, 10)}T12:00:00`));
const todayIso = () => new Date().toLocaleDateString('sv-SE');
const num = (s: string) => {
  const n = Number(s.replace(',', '.'));
  return Number.isFinite(n) ? n : NaN;
};
const km = (n: number) => n.toLocaleString('de-DE', { maximumFractionDigits: 1 });
const blankAdvance = (): AdvanceForm => ({ name: '', destination: '', countryId: '', projectId: '', startDay: todayIso(), endDay: todayIso(), amount: '', reason: '' });
const blankTrip = (): TripForm => ({
  countryId: '',
  name: '',
  destination: '',
  startDay: todayIso(),
  endDay: todayIso(),
  projectId: '',
  timeFrom: '06:30',
  timeTo: '17:00',
  mode: 'receipt',
  amount: '',
  hotel: '',
  breakfastIncluded: false,
  files: [],
});
const catLabel = (c: string | null) => CATEGORIES.find(([v]) => v === c)?.[1] ?? '';

function blank(kind: Kind): Form {
  return {
    kind,
    day: todayIso(),
    projectId: '',
    description: '',
    trip: 'day',
    timeFrom: '06:30',
    timeTo: '16:30',
    breakfast: false,
    lunch: false,
    dinner: false,
    rateId: '',
    quantity: kind === 'tariff' ? '1' : '',
    fromPlace: '',
    toPlace: '',
    category: 'fuel',
    merchant: '',
    receiptAmount: '',
    countryId: '',
    files: [],
    existingFiles: 0,
  };
}
function fromEntry(e: Entry): Form {
  return {
    tripId: e.tripId ?? undefined,
    countryId: e.countryId ? String(e.countryId) : '',
    id: e.id,
    kind: e.kind,
    day: e.day.slice(0, 10),
    projectId: e.projectId ? String(e.projectId) : '',
    description: e.description ?? '',
    trip: e.trip ?? 'day',
    timeFrom: e.timeFrom ?? '06:30',
    timeTo: e.timeTo ?? '16:30',
    breakfast: e.breakfast,
    lunch: e.lunch,
    dinner: e.dinner,
    rateId: e.rateId ? String(e.rateId) : '',
    quantity: e.quantity != null ? String(e.quantity).replace('.', ',') : '',
    fromPlace: e.fromPlace ?? '',
    toPlace: e.toPlace ?? '',
    category: e.category ?? 'fuel',
    merchant: e.merchant ?? '',
    receiptAmount: e.receiptAmount != null ? String(e.receiptAmount).replace('.', ',') : '',
    files: [],
    existingFiles: e.files,
  };
}

/** Nur zur Anzeige vor dem Senden – die Datenbank rechnet verbindlich */
function preview(f: Form, d: SelfData): { amount: number | null; hint?: string } {
  if (f.kind === 'meal') {
    const land = d.countries.find((c) => c.id === Number(f.countryId));
    let base = land ? (f.trip === 'full' ? land.meal24h : land.meal8h) : f.trip === 'full' ? d.rates.meal24h : f.trip === 'day' ? d.rates.meal8h : d.rates.mealTravel;
    if (f.trip === 'day') {
      const [h1, m1] = f.timeFrom.split(':').map(Number);
      const [h2, m2] = f.timeTo.split(':').map(Number);
      const hours = (h2 * 60 + m2 - (h1 * 60 + m1)) / 60;
      if (!(hours > 0)) return { amount: null, hint: 'Die Rückkehr liegt vor der Abfahrt.' };
      if (hours <= 8)
        return {
          amount: null,
          hint: 'Bei höchstens 8 Stunden Abwesenheit gibt es keine Pauschale.',
        };
    }
    const cut = ((f.breakfast ? 0.2 : 0) + (f.lunch ? 0.4 : 0) + (f.dinner ? 0.4 : 0)) * (land?.meal24h ?? d.rates.meal24h);
    return {
      amount: Math.max(Math.round((base - cut) * 100) / 100, 0),
      hint: cut > 0 ? `abzüglich ${euro(cut)} für gestellte Mahlzeiten` : undefined,
    };
  }
  if (f.kind === 'mileage') {
    const k = num(f.quantity);
    return {
      amount: k > 0 ? Math.round(k * d.rates.mileage * 100) / 100 : null,
      hint: `${d.rates.mileage.toLocaleString('de-DE', { minimumFractionDigits: 2 })} € je Kilometer`,
    };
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
  const self = useQuery({
    queryKey: ['expense-self'],
    queryFn: () => api<SelfData>('/expenses/self'),
    retry: false,
  });
  const approvals = useQuery({
    queryKey: ['expense-approvals'],
    queryFn: () => api<Approval[]>('/expenses/approvals'),
    retry: false,
  });
  const projects = useQuery({
    queryKey: ['expense-projects'],
    queryFn: () => api<{ items: { id: number; name: string; code: string | null }[] }>('/models/project?limit=200&f.state=active'),
    retry: false,
    staleTime: 5 * 60_000,
  });
  const [form, setForm] = useState<Form | null>(null);
  const [tripForm, setTripForm] = useState<TripForm | null>(null);
  const [advForm, setAdvForm] = useState<AdvanceForm | null>(null);
  const advApprovals = useQuery({ queryKey: ['expense-advance-approvals'], queryFn: () => api<AdvanceApproval[]>('/expenses/advance-approvals'), retry: false });
  const [message, setMessage] = useState<{
    kind: 'ok' | 'error';
    text: string;
    fields?: Record<string, string>;
  } | null>(null);
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['expense-self'] });
    qc.invalidateQueries({ queryKey: ['expense-approvals'] });
    qc.invalidateQueries({ queryKey: ['expense-advance-approvals'] });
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
        ...(f.tripId ? { tripId: f.tripId } : {}),
        ...(f.kind === 'meal' ? { countryId: f.countryId ? Number(f.countryId) : null } : {}),
        ...(f.kind === 'meal'
          ? {
              trip: f.trip,
              timeFrom: f.trip === 'day' ? f.timeFrom : null,
              timeTo: f.trip === 'day' ? f.timeTo : null,
              breakfast: f.breakfast,
              lunch: f.lunch,
              dinner: f.dinner,
            }
          : {}),
        ...(f.kind === 'tariff'
          ? {
              rateId: f.rateId ? Number(f.rateId) : null,
              quantity: q > 0 ? q : null,
            }
          : {}),
        ...(f.kind === 'mileage'
          ? {
              quantity: q > 0 ? q : null,
              fromPlace: f.fromPlace.trim() || null,
              toPlace: f.toPlace.trim() || null,
            }
          : {}),
        ...(f.kind === 'receipt'
          ? {
              category: f.category,
              merchant: f.merchant.trim() || null,
              receiptAmount: num(f.receiptAmount) > 0 ? num(f.receiptAmount) : null,
            }
          : {}),
      };
      if (f.id) {
        // vorhandenen Entwurf ändern, Belege nachreichen, dann ggf. einreichen
        if (f.kind !== 'lodging') await api(`/expenses/self/${f.id}`, { method: 'POST', body });
        for (const file of files)
          await api(`/expenses/self/${f.id}/attachments`, {
            method: 'POST',
            body: file,
          });
        if (submit)
          return api<{ message: string }>(`/expenses/self/${f.id}/submit`, {
            method: 'POST',
            body: {},
          });
        return { message: 'Entwurf gespeichert' };
      }
      return api<{ message: string }>('/expenses/self', {
        method: 'POST',
        body: { ...body, files, submit },
      });
    },
    onSuccess: (r) => {
      setForm(null);
      setMessage({ kind: 'ok', text: r.message });
      refresh();
    },
    onError: (e) =>
      setMessage({
        kind: 'error',
        text: (e as Error).message,
        fields: (e as ApiError).fields,
      }),
  });
  const saveAdvance = useMutation({
    mutationFn: (a: AdvanceForm) =>
      api<{ message: string }>('/expenses/advances', {
        method: 'POST',
        body: {
          name: a.name.trim(),
          destination: a.destination.trim() || null,
          countryId: a.countryId ? Number(a.countryId) : null,
          projectId: a.projectId ? Number(a.projectId) : null,
          startDay: a.startDay,
          endDay: a.endDay,
          amount: num(a.amount),
          reason: a.reason.trim() || null,
        },
      }),
    onSuccess: (r) => {
      setAdvForm(null);
      setMessage({ kind: 'ok', text: r.message });
      refresh();
    },
    onError: (e) => setMessage({ kind: 'error', text: (e as Error).message, fields: (e as ApiError).fields }),
  });
  const cancelAdvance = useMutation({
    mutationFn: (id: number) => api<{ message: string }>(`/expenses/advances/${id}/cancel`, { method: 'POST', body: {} }),
    onSuccess: (r) => (setMessage({ kind: 'ok', text: r.message }), refresh()),
    onError: (e) => setMessage({ kind: 'error', text: (e as Error).message }),
  });
  const saveTrip = useMutation({
    mutationFn: async (t: TripForm) => {
      const files = await Promise.all(t.files.map((x) => fileToUpload(x)));
      const one = t.startDay === t.endDay;
      const amount = num(t.amount);
      return api<{ message: string }>('/expenses/trips', {
        method: 'POST',
        body: {
          ...(t.tripId ? { tripId: t.tripId } : {}),
          name: t.name.trim(),
          destination: t.destination.trim() || null,
          startDay: t.startDay,
          endDay: t.endDay,
          projectId: t.projectId ? Number(t.projectId) : null,
          countryId: t.countryId ? Number(t.countryId) : null,
          ...(one ? { timeFrom: t.timeFrom, timeTo: t.timeTo } : {}),
          lodging: one
            ? { mode: 'none' }
            : {
                mode: t.mode,
                amount: amount > 0 ? amount : null,
                hotel: t.hotel.trim() || null,
                breakfastIncluded: t.breakfastIncluded,
              },
          files,
        },
      });
    },
    onSuccess: (r) => {
      setTripForm(null);
      setMessage({ kind: 'ok', text: r.message });
      refresh();
    },
    onError: (e) =>
      setMessage({
        kind: 'error',
        text: (e as Error).message,
        fields: (e as ApiError).fields,
      }),
  });
  const tripAct = useMutation({
    mutationFn: ({ id, what }: { id: number; what: 'submit' | 'withdraw' | 'delete' }) =>
      what === 'delete'
        ? api<{ message: string }>(`/expenses/trips/${id}`, {
            method: 'DELETE',
          })
        : api<{ message: string }>(`/expenses/trips/${id}/${what}`, {
            method: 'POST',
            body: {},
          }),
    onSuccess: (r) => (setMessage({ kind: 'ok', text: r.message }), refresh()),
    onError: (e) => setMessage({ kind: 'error', text: (e as Error).message }),
  });
  const act = useMutation({
    mutationFn: ({ id, what }: { id: number; what: 'submit' | 'withdraw' | 'delete' }) =>
      what === 'delete'
        ? api<{ message: string }>(`/expenses/self/${id}`, { method: 'DELETE' })
        : api<{ message: string }>(`/expenses/self/${id}/${what}`, {
            method: 'POST',
            body: {},
          }),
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

  const entryRow = (e: Entry) => (
    <li key={e.id} className={`leave-item${e.tripId ? ' in-trip' : ''} is-${e.state === 'submitted' ? 'requested' : e.state}`}>
      <div>
        <strong>{e.name}</strong>
        <span className="muted">
          {de(e.day)}
          {e.projectName ? ` · ${e.projectName}` : ''}
        </span>
        {e.state === 'submitted' && e.approverName && <span className="muted">wird geprüft von {e.approverName}</span>}
        {e.state === 'rejected' && e.rejectReason && <span className="leave-reason">Grund: {e.rejectReason}</span>}
        {e.state === 'draft' && (e.kind === 'receipt' || (e.kind === 'lodging' && e.paidBy === 'employee')) && e.files === 0 && (
          <span className="leave-reason">Beleg fehlt noch</span>
        )}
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
            {(e.kind !== 'lodging' && e.kind !== 'lodging_flat') || e.files === 0 ? (
              <button type="button" className="btn small" onClick={() => (setMessage(null), setForm(fromEntry(e)), window.scrollTo({ top: 0, behavior: 'smooth' }))}>
                {e.kind === 'lodging' ? 'Beleg ergänzen' : 'Ändern'}
              </button>
            ) : null}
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
  );

  return (
    <div className="page myexp">
      <PageHead icon="receipt" app="Zeiterfassung" title="Meine Spesen" sub={data?.employee.name} />

      {message && (
        <p className={message.kind === 'ok' ? 'banner ok' : 'banner error'} role={message.kind === 'error' ? 'alert' : 'status'}>
          {message.text}
        </p>
      )}

      {(pending.length > 0 || (advApprovals.data ?? []).length > 0) && (
        <ApprovalList items={pending} advances={advApprovals.data ?? []} onDone={(text, ok) => (setMessage({ kind: ok ? 'ok' : 'error', text }), refresh())} />
      )}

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

      {data && !form && !tripForm && !advForm && (
        <div className="exp-kinds">
          <button type="button" className="exp-kind" onClick={() => (setMessage(null), setAdvForm(blankAdvance()))}>
            <Banknote size={22} aria-hidden />
            <strong>Vorschuss</strong>
            <span>für eine geplante Dienstreise</span>
          </button>
          <button type="button" className="exp-kind" onClick={() => (setMessage(null), setTripForm(blankTrip()))}>
            <Briefcase size={22} aria-hidden />
            <strong>Dienstreise</strong>
            <span>Verpflegung, Hotel, Fahrkarten</span>
          </button>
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
            <span>
              {data.rates.mileage.toLocaleString('de-DE', {
                minimumFractionDigits: 2,
              })}{' '}
              € je Kilometer
            </span>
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

      {advForm && data && (
        <form
          className="leave-form card exp-form"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            saveAdvance.mutate(advForm);
          }}
        >
          <h2>Reisekostenvorschuss</h2>
          <p className="muted">Nach der Genehmigung wird der Vorschuss mit der nächsten Lohnabrechnung ausgezahlt und bei der Abrechnung der Reise verrechnet.</p>
          <label>
            Wofür ist die Reise?
            <input required value={advForm.name} maxLength={160} placeholder="z. B. Messe München" onChange={(e) => setAdvForm({ ...advForm, name: e.target.value })} />
          </label>
          <div className="leave-dates">
            <label>
              <span>
                Reiseziel <span className="muted">(optional)</span>
              </span>
              <input value={advForm.destination} maxLength={100} onChange={(e) => setAdvForm({ ...advForm, destination: e.target.value })} />
            </label>
            {projects.data && (
              <label>
                <span>
                  Projekt <span className="muted">(optional)</span>
                </span>
                <select value={advForm.projectId} onChange={(e) => setAdvForm({ ...advForm, projectId: e.target.value })}>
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
          <CountryPick countries={data.countries} value={advForm.countryId} onChange={(id) => setAdvForm({ ...advForm, countryId: id })} />
          <div className="leave-dates">
            <label>
              Abreise (Tag)
              <input
                type="date"
                required
                min={todayIso()}
                value={advForm.startDay}
                onChange={(e) => setAdvForm({ ...advForm, startDay: e.target.value, endDay: e.target.value > advForm.endDay ? e.target.value : advForm.endDay })}
              />
            </label>
            <label>
              Rückkehr (Tag)
              <input
                type="date"
                required
                min={advForm.startDay}
                value={advForm.endDay}
                aria-invalid={!!fieldErr('endDay')}
                onChange={(e) => setAdvForm({ ...advForm, endDay: e.target.value })}
              />
              {fieldErr('endDay') && <span className="field-error">{fieldErr('endDay')}</span>}
            </label>
          </div>
          <div className="leave-dates">
            <label>
              Gewünschter Vorschuss (€)
              <input
                required
                inputMode="decimal"
                value={advForm.amount}
                placeholder="200,00"
                aria-invalid={!!fieldErr('amount')}
                onChange={(e) => setAdvForm({ ...advForm, amount: e.target.value })}
              />
              {fieldErr('amount') && <span className="field-error">{fieldErr('amount')}</span>}
            </label>
            <label>
              <span>
                Begründung <span className="muted">(optional)</span>
              </span>
              <input value={advForm.reason} maxLength={300} placeholder="z. B. Standaufbau" onChange={(e) => setAdvForm({ ...advForm, reason: e.target.value })} />
            </label>
          </div>
          <div className="leave-form-actions">
            <button type="submit" className="btn primary" disabled={saveAdvance.isPending}>
              Vorschuss beantragen
            </button>
            <button type="button" className="btn" onClick={() => setAdvForm(null)}>
              Abbrechen
            </button>
          </div>
        </form>
      )}

      {tripForm && data && (
        <form
          className="leave-form card exp-form"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            saveTrip.mutate(tripForm);
          }}
        >
          <h2>Dienstreise</h2>
          <p className="muted">Wir legen die Verpflegung für jeden Tag und die Übernachtung an. Belege (Bahn, Taxi …) ergänzen Sie danach bei der Reise.</p>
          <label>
            Wofür war die Reise?
            <input required value={tripForm.name} maxLength={160} placeholder="z. B. Montage Hamburg" onChange={(e) => setTripForm({ ...tripForm, name: e.target.value })} />
          </label>
          <div className="leave-dates">
            <label>
              <span>
                Reiseziel <span className="muted">(optional)</span>
              </span>
              <input value={tripForm.destination} maxLength={100} onChange={(e) => setTripForm({ ...tripForm, destination: e.target.value })} />
            </label>
            {projects.data && (
              <label>
                <span>
                  Projekt <span className="muted">(optional)</span>
                </span>
                <select value={tripForm.projectId} onChange={(e) => setTripForm({ ...tripForm, projectId: e.target.value })}>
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
          <CountryPick countries={data.countries} value={tripForm.countryId} onChange={(id) => setTripForm({ ...tripForm, countryId: id })} />
          <div className="leave-dates">
            <label>
              Abreise (Tag)
              <input
                type="date"
                required
                max={todayIso()}
                value={tripForm.startDay}
                onChange={(e) =>
                  setTripForm({
                    ...tripForm,
                    startDay: e.target.value,
                    endDay: e.target.value > tripForm.endDay ? e.target.value : tripForm.endDay,
                  })
                }
              />
            </label>
            <label>
              Rückkehr (Tag)
              <input
                type="date"
                required
                min={tripForm.startDay}
                max={todayIso()}
                value={tripForm.endDay}
                aria-invalid={!!fieldErr('endDay')}
                onChange={(e) => setTripForm({ ...tripForm, endDay: e.target.value })}
              />
              {fieldErr('endDay') && <span className="field-error">{fieldErr('endDay')}</span>}
            </label>
          </div>
          {tripForm.startDay === tripForm.endDay ? (
            <div className="leave-dates">
              <label>
                Abfahrt
                <input type="time" required value={tripForm.timeFrom} onChange={(e) => setTripForm({ ...tripForm, timeFrom: e.target.value })} />
              </label>
              <label>
                Rückkehr
                <input type="time" required value={tripForm.timeTo} onChange={(e) => setTripForm({ ...tripForm, timeTo: e.target.value })} />
              </label>
            </div>
          ) : (
            <>
              <fieldset className="exp-trips">
                <legend>Übernachtung</legend>
                {(
                  [
                    ['receipt', 'Hotelrechnung', 'Sie haben bezahlt – Rechnung wird erstattet'],
                    ['flat', 'Übernachtungspauschale', 'ohne Beleg, je Nacht'],
                    ['company', 'Von der Firma gebucht', 'z. B. vom Einkauf – nichts zu erstatten'],
                    ['none', 'Keine Übernachtungskosten', 'z. B. bei Bekannten'],
                  ] as const
                ).map(([v, l, sub]) => (
                  <label key={v} className={tripForm.mode === v ? 'on' : ''}>
                    <input type="radio" name="lodging" value={v} checked={tripForm.mode === v} onChange={() => setTripForm({ ...tripForm, mode: v })} />
                    <span>
                      <strong>{l}</strong>
                      <small>{sub}</small>
                    </span>
                  </label>
                ))}
              </fieldset>
              {(tripForm.mode === 'receipt' || tripForm.mode === 'company') && (
                <>
                  <div className="leave-dates">
                    <label>
                      <span>
                        Hotel <span className="muted">(optional)</span>
                      </span>
                      <input value={tripForm.hotel} maxLength={100} onChange={(e) => setTripForm({ ...tripForm, hotel: e.target.value })} />
                    </label>
                    {tripForm.mode === 'receipt' && (
                      <label>
                        Betrag der Rechnung, alle Nächte (€)
                        <input required inputMode="decimal" value={tripForm.amount} placeholder="150,00" onChange={(e) => setTripForm({ ...tripForm, amount: e.target.value })} />
                      </label>
                    )}
                  </div>
                  <label>
                    <input
                      type="checkbox"
                      checked={tripForm.breakfastIncluded}
                      onChange={(e) =>
                        setTripForm({
                          ...tripForm,
                          breakfastIncluded: e.target.checked,
                        })
                      }
                    />{' '}
                    Frühstück ist im Hotelpreis enthalten (kürzt die Verpflegung ab dem zweiten Tag)
                  </label>
                  {tripForm.mode === 'receipt' && (
                    <label className="exp-photo">
                      <span>
                        <Camera size={18} aria-hidden /> Foto der Hotelrechnung
                      </span>
                      <input
                        type="file"
                        accept="image/*,application/pdf"
                        multiple
                        onChange={(e) =>
                          setTripForm({
                            ...tripForm,
                            files: Array.from(e.target.files ?? []),
                          })
                        }
                      />
                      {tripForm.files.length > 0 && <span className="muted">{tripForm.files.map((x) => x.name).join(', ')}</span>}
                    </label>
                  )}
                </>
              )}
            </>
          )}
          <div className="leave-form-actions">
            <button type="submit" className="btn primary" disabled={saveTrip.isPending}>
              Reise anlegen
            </button>
            <button type="button" className="btn" onClick={() => setTripForm(null)}>
              Abbrechen
            </button>
          </div>
        </form>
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
          {form.tripId && <p className="muted">Gehört zur Dienstreise „{data.trips.find((t) => t.id === form.tripId)?.name}“.</p>}
          {form.kind === 'lodging' && <p className="muted">Bitte das Foto der Hotelrechnung ergänzen.</p>}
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
              <CountryPick countries={data.countries} value={form.countryId} onChange={(id) => setForm({ ...form, countryId: id })} />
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
                <input
                  required
                  inputMode="decimal"
                  value={form.quantity}
                  placeholder="48,5"
                  aria-invalid={!!fieldErr('quantity')}
                  onChange={(e) => setForm({ ...form, quantity: e.target.value })}
                />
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
                  <input
                    required
                    inputMode="decimal"
                    value={form.receiptAmount}
                    placeholder="23,99"
                    aria-invalid={!!fieldErr('receiptAmount')}
                    onChange={(e) => setForm({ ...form, receiptAmount: e.target.value })}
                  />
                  {fieldErr('receiptAmount') && <span className="field-error">{fieldErr('receiptAmount')}</span>}
                </label>
              </div>
              <label>
                <span>
                  Gekauft bei <span className="muted">(optional)</span>
                </span>
                <input value={form.merchant} maxLength={100} placeholder="z. B. Baumarkt" onChange={(e) => setForm({ ...form, merchant: e.target.value })} />
              </label>
            </>
          )}

          {(form.kind === 'receipt' || form.kind === 'lodging') && (
            <label className="exp-photo">
              <span>
                <Camera size={18} aria-hidden /> Foto vom Beleg {form.existingFiles > 0 && <span className="muted">({form.existingFiles} schon angehängt)</span>}
              </span>
              <input type="file" accept="image/*,application/pdf" multiple onChange={(e) => setForm({ ...form, files: Array.from(e.target.files ?? []) })} />
              {form.files.length > 0 && <span className="muted">{form.files.map((x) => x.name).join(', ')}</span>}
            </label>
          )}

          {form.kind !== 'lodging' && form.kind !== 'lodging_flat' && (
            <label>
              <span>
                Bemerkung <span className="muted">(optional)</span>
              </span>
              <input
                value={form.description}
                maxLength={300}
                placeholder={form.kind === 'receipt' ? 'z. B. Schrauben für Baustelle' : ''}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
              />
            </label>
          )}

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
          {data.trips
            .filter((t) => t.planned || data.entries.some((e) => e.tripId === t.id))
            .map((t) => {
              const rows = data.entries.filter((e) => e.tripId === t.id);
              const total = rows.filter((e) => e.state !== 'cancelled').reduce((n, e) => n + e.amount, 0);
              const drafts = rows.filter((e) => e.state === 'draft').length;
              const open = rows.filter((e) => e.state === 'submitted' || e.state === 'rejected').length;
              const locked = rows.some((e) => e.exported);
              return (
                <div key={t.id} className="exp-trip card">
                  <div className="exp-trip-head">
                    <div>
                      <strong>
                        <Briefcase size={16} aria-hidden /> {t.name}
                      </strong>
                      <span className="muted">
                        {de(t.startDay)}
                        {t.endDay !== t.startDay ? ` – ${de(t.endDay)}` : ''}
                        {t.destination ? ` · ${t.destination}` : ''}
                        {t.countryName ? ` · ${t.countryName}` : ''}
                        {t.projectName ? ` · ${t.projectName}` : ''}
                      </span>
                      {t.advanceAmount != null && (
                        <span className="exp-advance">
                          Vorschuss {euro(t.advanceAmount)}:{' '}
                          {t.advanceSettled
                            ? 'mit der Reiseabrechnung verrechnet'
                            : t.advanceState === 'requested'
                              ? 'wird geprüft'
                              : t.advancePaid
                                ? 'ausgezahlt – wird bei der Abrechnung verrechnet'
                                : 'genehmigt – wird mit der nächsten Lohnabrechnung ausgezahlt'}
                        </span>
                      )}
                      {t.planned && <span className="chip">geplant</span>}
                    </div>
                    <div className="leave-item-side">
                      <strong className="num">{euro(total)}</strong>
                      <span className="exp-row-actions">
                        {t.planned && (
                          <button
                            type="button"
                            className="btn small primary"
                            disabled={t.advanceState === 'requested'}
                            title={t.advanceState === 'requested' ? 'Der Vorschuss ist noch nicht entschieden' : undefined}
                            onClick={() => (
                              setMessage(null),
                              setTripForm({
                                ...blankTrip(),
                                tripId: t.id,
                                name: t.name,
                                destination: t.destination ?? '',
                                countryId: t.countryId ? String(t.countryId) : '',
                                projectId: t.projectId ? String(t.projectId) : '',
                                startDay: t.startDay.slice(0, 10),
                                endDay: t.endDay.slice(0, 10) > todayIso() ? todayIso() : t.endDay.slice(0, 10),
                              }),
                              window.scrollTo({ top: 0, behavior: 'smooth' })
                            )}
                          >
                            Reise abrechnen
                          </button>
                        )}
                        {t.advanceId != null && !t.advancePaid && (
                          <button type="button" className="btn small" disabled={cancelAdvance.isPending} onClick={() => cancelAdvance.mutate(t.advanceId as number)}>
                            Vorschuss zurückziehen
                          </button>
                        )}
                        {drafts > 0 && (
                          <button type="button" className="btn small primary" disabled={tripAct.isPending} onClick={() => tripAct.mutate({ id: t.id, what: 'submit' })}>
                            Reise einreichen
                          </button>
                        )}
                        {drafts > 0 && (
                          <button
                            type="button"
                            className="btn small"
                            onClick={() => (
                              setMessage(null),
                              setForm({
                                ...blank('receipt'),
                                tripId: t.id,
                                day: t.endDay.slice(0, 10),
                                category: 'train',
                              }),
                              window.scrollTo({ top: 0, behavior: 'smooth' })
                            )}
                          >
                            Beleg zur Reise
                          </button>
                        )}
                        {open > 0 && !locked && (
                          <button type="button" className="btn small" disabled={tripAct.isPending} onClick={() => tripAct.mutate({ id: t.id, what: 'withdraw' })}>
                            Zurückziehen
                          </button>
                        )}
                        {rows.every((e) => e.state === 'draft') && t.advanceId == null && (
                          <button
                            type="button"
                            className="btn small"
                            disabled={tripAct.isPending}
                            onClick={() => confirm('Dienstreise mit allen Einträgen löschen?') && tripAct.mutate({ id: t.id, what: 'delete' })}
                          >
                            Löschen
                          </button>
                        )}
                      </span>
                    </div>
                  </div>
                  <ul className="leave-list">{rows.map((e) => entryRow(e))}</ul>
                </div>
              );
            })}
          <ul className="leave-list">{data.entries.filter((e) => !e.tripId).map((e) => entryRow(e))}</ul>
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
    return {
      value: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`,
      label: d.toLocaleDateString('de-DE', { month: 'long', year: 'numeric' }),
    };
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
  if (a.kind === 'lodging' || a.kind === 'lodging_flat') {
    const n = a.quantity ? `${km(a.quantity)} ${a.quantity === 1 ? 'Nacht' : 'Nächte'}` : '';
    if (a.kind === 'lodging_flat') return `Übernachtungspauschale, ${n}`;
    return `Unterkunft${a.merchant ? `: ${a.merchant}` : ''}, ${n}${a.paidBy === 'company' ? ' – von der Firma gebucht, keine Erstattung' : ''}`;
  }
  return a.quantity ? `${km(a.quantity)} ${a.quantity === 1 ? 'Tag' : 'Tage'}` : '';
}

function ApprovalList({ items, advances, onDone }: { items: Approval[]; advances: AdvanceApproval[]; onDone: (text: string, ok: boolean) => void }) {
  const [rejecting, setRejecting] = useState<number | null>(null);
  const [reason, setReason] = useState('');
  const decide = useMutation({
    mutationFn: ({ id, decision }: { id: number; decision: 'approve' | 'reject' }) =>
      api<{ message: string }>(`/expenses/approvals/${id}`, {
        method: 'POST',
        body: { decision, reason: decision === 'reject' ? reason : undefined },
      }),
    onSuccess: (r) => (setRejecting(null), setReason(''), onDone(r.message, true)),
    onError: (e) => onDone((e as Error).message, false),
  });
  return (
    <section id="spesen-pruefen" aria-label="Zu prüfen" className="exp-approvals">
      <h2 className="section-title">Zu prüfen ({items.length + advances.length})</h2>
      {advances.map((a) => (
        <AdvanceApprovalCard key={`adv${a.id}`} a={a} onDone={onDone} />
      ))}
      {[...new Set(items.filter((a) => a.tripId).map((a) => a.tripId as number))].map((id) => (
        <TripApproval key={id} items={items.filter((a) => a.tripId === id)} onDone={onDone} />
      ))}
      <ul className="leave-list">
        {items
          .filter((a) => !a.tripId)
          .map((a) => (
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
                    <button
                      type="button"
                      className="btn small danger"
                      disabled={!reason.trim() || decide.isPending}
                      onClick={() => decide.mutate({ id: a.id, decision: 'reject' })}
                    >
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

/** Dienstreise prüfen: alle Einträge der Reise zusammen genehmigen oder ablehnen */
function TripApproval({ items, onDone }: { items: Approval[]; onDone: (text: string, ok: boolean) => void }) {
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const first = items[0];
  const total = items.reduce((n, a) => n + a.amount, 0);
  const decide = useMutation({
    mutationFn: (decision: 'approve' | 'reject') =>
      api<{ message: string }>(`/expenses/approvals/trip/${first.tripId}`, { method: 'POST', body: { decision, reason: decision === 'reject' ? reason : undefined } }),
    onSuccess: (r) => (setRejecting(false), setReason(''), onDone(r.message, true)),
    onError: (e) => onDone((e as Error).message, false),
  });
  return (
    <div className="exp-trip card approval">
      <div className="exp-trip-head">
        <div>
          <strong>
            <Briefcase size={16} aria-hidden /> {first.employeeName} – Dienstreise „{first.tripName}“
          </strong>
          <span className="muted">
            {de(items[0].day)}
            {items[items.length - 1].day !== items[0].day ? ` – ${de(items[items.length - 1].day)}` : ''}
            {first.projectName ? ` · ${first.projectName}` : ''}
          </span>
          {first.standInFor && <span className="pill tone-info">in Vertretung für {first.standInFor}</span>}
          {rejecting && (
            <label className="leave-reject">
              Grund der Ablehnung
              <input autoFocus value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
            </label>
          )}
        </div>
        <div className="leave-item-side">
          <strong className="num">{euro(total)}</strong>
          {rejecting ? (
            <>
              <button type="button" className="btn small danger" disabled={!reason.trim() || decide.isPending} onClick={() => decide.mutate('reject')}>
                Alles ablehnen
              </button>
              <button type="button" className="btn small" onClick={() => setRejecting(false)}>
                Abbrechen
              </button>
            </>
          ) : (
            <>
              <button type="button" className="btn small primary" disabled={decide.isPending} onClick={() => decide.mutate('approve')}>
                Alles genehmigen
              </button>
              <button type="button" className="btn small" onClick={() => (setRejecting(true), setReason(''))}>
                Ablehnen …
              </button>
            </>
          )}
        </div>
      </div>
      <ul className="exp-trip-lines">
        {items.map((a) => (
          <li key={a.id}>
            <span>
              <strong>{a.name}</strong>
              <span className="muted"> – {detail(a)}</span>
              <Receipts files={a.files} />
            </span>
            <span className="num">{euro(a.amount)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Reiseziel im Ausland wählen (Tippen filtert); leer = Inland */
function CountryPick({ countries, value, onChange }: { countries: Country[]; value: string; onChange: (id: string) => void }) {
  const [text, setText] = useState(countries.find((c) => c.id === Number(value))?.name ?? '');
  const chosen = countries.find((c) => c.id === Number(value));
  return (
    <label>
      <span>
        Reiseziel im Ausland <span className="muted">(leer = Inland)</span>
      </span>
      <input
        list="exp-countries"
        value={text}
        placeholder="z. B. Österreich oder Frankreich – Paris"
        onChange={(e) => {
          setText(e.target.value);
          const c = countries.find((x) => x.name === e.target.value);
          onChange(c ? String(c.id) : '');
        }}
      />
      <datalist id="exp-countries">
        {countries.map((c) => (
          <option key={c.id} value={c.name} />
        ))}
      </datalist>
      {chosen && (
        <span className="muted">
          Pauschalen {chosen.name}: {euro(chosen.meal24h)} ganzer Tag, {euro(chosen.meal8h)} An-/Abreisetag, Übernachtung {euro(chosen.lodging)}
        </span>
      )}
      {text && !chosen && <span className="field-error">Bitte einen Eintrag aus der Liste wählen</span>}
    </label>
  );
}

/** Reisekostenvorschuss prüfen */
function AdvanceApprovalCard({ a, onDone }: { a: AdvanceApproval; onDone: (text: string, ok: boolean) => void }) {
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const decide = useMutation({
    mutationFn: (decision: 'approve' | 'reject') =>
      api<{ message: string }>(`/expenses/advance-approvals/${a.id}`, { method: 'POST', body: { decision, reason: decision === 'reject' ? reason : undefined } }),
    onSuccess: (r) => (setRejecting(false), setReason(''), onDone(r.message, true)),
    onError: (e) => onDone((e as Error).message, false),
  });
  return (
    <div className="exp-trip card approval">
      <div className="exp-trip-head">
        <div>
          <strong>
            <Banknote size={16} aria-hidden /> {a.employeeName} – Vorschuss für „{a.tripName}“
          </strong>
          <span className="muted">
            {de(a.startDay)}
            {a.endDay !== a.startDay ? ` – ${de(a.endDay)}` : ''}
            {a.destination ? ` · ${a.destination}` : ''}
            {a.countryName ? ` · ${a.countryName}` : ''}
            {a.projectName ? ` · ${a.projectName}` : ''}
          </span>
          {a.reason && <span className="muted">„{a.reason}“</span>}
          {a.standInFor && <span className="pill tone-info">in Vertretung für {a.standInFor}</span>}
          {rejecting && (
            <label className="leave-reject">
              Grund der Ablehnung
              <input autoFocus value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
            </label>
          )}
        </div>
        <div className="leave-item-side">
          <strong className="num">{euro(a.amount)}</strong>
          {rejecting ? (
            <>
              <button type="button" className="btn small danger" disabled={!reason.trim() || decide.isPending} onClick={() => decide.mutate('reject')}>
                Ablehnen
              </button>
              <button type="button" className="btn small" onClick={() => setRejecting(false)}>
                Abbrechen
              </button>
            </>
          ) : (
            <>
              <button type="button" className="btn small primary" disabled={decide.isPending} onClick={() => decide.mutate('approve')}>
                Genehmigen
              </button>
              <button type="button" className="btn small" onClick={() => (setRejecting(true), setReason(''))}>
                Ablehnen …
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
