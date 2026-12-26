import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, ApiError } from '../api';
import { PageHead } from '../components/PageHead';
import { formatMinutes, fromLocalInput, toLocalInput } from '../format';
import { useMeta } from '../session';

/**
 * „Tage prüfen“: alle ungeprüften Tage eines Monats mit Grund, Zeiten und Begründung – bestätigen oder korrigieren.
 * Zuerst die Tage, auf die der Lohnexport wartet.
 */
interface Stamp {
  id: number;
  checkIn: string;
  checkOut: string | null;
  source: string;
  checkOutSource: string | null;
  autoClosed: boolean;
  note: string | null;
  project: string | null;
  updatedAt: string;
}
interface Day {
  id: number;
  day: string;
  employeeId: number;
  name: string;
  flags: string[];
  holdsPayroll: boolean;
  netMinutes: number;
  targetMinutes: number;
  holiday: string | null;
  leaveName: string | null;
  updatedAt: string;
  stamps: Stamp[];
}
interface Review {
  month: string;
  can: { correct: boolean; add: boolean };
  days: Day[];
}
interface Edit {
  dayId: number;
  /** id null = Zeit nachtragen */
  rows: { id: number | null; checkIn: string; checkOut: string }[];
  note: string;
}

const dayDe = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric' });
const time = (v: string, day: string) => {
  const d = new Date(v);
  const t = d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
  // Nachtschicht: Gehen am Folgetag
  return toLocalInput(v).slice(0, 10) === day ? t : `${t} (${d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit' })})`;
};
/** bis zum 9. geht es meist noch um den Vormonat */
const defaultMonth = () => {
  const n = new Date();
  const d = new Date(n.getFullYear(), n.getMonth() - (n.getDate() < 10 ? 1 : 0), 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

export function ReviewDays() {
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(params.get('monat') ?? '') ? params.get('monat')! : defaultMonth();
  const { data: models = [] } = useMeta();
  const options = models.find((m) => m.name === 'attendance_day')?.fields.find((f) => f.key === 'flags')?.options ?? [];
  const label = (flag: string) => options.find(([k]) => k === flag)?.[1] ?? flag;
  const q = useQuery({ queryKey: ['review-days', month], queryFn: () => api<Review>(`/attendance/review?month=${month}`), retry: false });
  const [edit, setEdit] = useState<Edit | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const refresh = () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: ['review-days'] }),
      qc.invalidateQueries({ queryKey: ['payroll-preview'] }),
      ...['attendance_day', 'attendance'].flatMap((m) => [qc.invalidateQueries({ queryKey: ['list', m] }), qc.invalidateQueries({ queryKey: ['count', m] })]),
    ]);
  const fail = (e: unknown) => {
    setMessage({ ok: false, text: (e as Error).message });
    // inzwischen von jemand anderem geändert: den neuen Stand zeigen
    if ((e as ApiError).status === 409) void refresh();
  };

  const confirm = useMutation({
    mutationFn: (d: Day) => api(`/models/attendance_day/${d.id}`, { method: 'PATCH', body: { reviewed: true }, baseUpdatedAt: d.updatedAt }),
    onSuccess: async (_r, d) => {
      await refresh();
      setMessage({ ok: true, text: `Geprüft: ${d.name}, ${dayDe(d.day)}` });
    },
    onError: fail,
  });
  const correct = useMutation({
    mutationFn: async ({ day, form }: { day: Day; form: Edit }) => {
      for (const r of form.rows) {
        const body = { checkIn: fromLocalInput(r.checkIn), checkOut: fromLocalInput(r.checkOut), note: form.note.trim() };
        if (r.id === null) {
          await api('/models/attendance', { method: 'POST', body: { ...body, employeeId: day.employeeId } });
          continue;
        }
        const old = day.stamps.find((s) => s.id === r.id)!;
        if (toLocalInput(old.checkIn) === r.checkIn && toLocalInput(old.checkOut) === r.checkOut) continue;
        // nur geänderte Zeiten senden – die Eingabe kennt keine Sekunden
        const changed = { note: body.note, ...(toLocalInput(old.checkIn) === r.checkIn ? {} : { checkIn: body.checkIn }), ...(toLocalInput(old.checkOut) === r.checkOut ? {} : { checkOut: body.checkOut }) };
        await api(`/models/attendance/${r.id}`, { method: 'PATCH', body: changed, baseUpdatedAt: old.updatedAt });
      }
    },
    onSuccess: async (_r, { day }) => {
      setEdit(null);
      await refresh();
      const left = qc.getQueryData<Review>(['review-days', month])?.days.some((d) => d.id === day.id);
      setMessage({ ok: true, text: `Korrigiert: ${day.name}, ${dayDe(day.day)}${left ? ' – der Tag hat noch Hinweise, bitte ansehen und bestätigen' : ''}` });
    },
    // bei mehreren Zeiten kann ein Teil schon gespeichert sein
    onError: (e) => (fail(e), void refresh()),
  });
  const busy = confirm.isPending || correct.isPending;

  const startEdit = (d: Day) => {
    setMessage(null);
    setEdit({
      dayId: d.id,
      rows: d.stamps.length ? d.stamps.map((s) => ({ id: s.id, checkIn: toLocalInput(s.checkIn), checkOut: toLocalInput(s.checkOut) })) : [{ id: null, checkIn: `${d.day}T07:00`, checkOut: '' }],
      note: '',
    });
  };

  const card = (d: Day) => {
    const open = d.stamps.some((s) => !s.checkOut);
    const form = edit?.dayId === d.id ? edit : null;
    const mayEdit = d.stamps.length ? q.data!.can.correct : q.data!.can.add;
    const same = form?.rows.every((r) => r.id !== null && d.stamps.some((s) => s.id === r.id && toLocalInput(s.checkIn) === r.checkIn && toLocalInput(s.checkOut) === r.checkOut));
    const setRow = (i: number, v: Partial<Edit['rows'][number]>) => form && setEdit({ ...form, rows: form.rows.map((r, x) => (x === i ? { ...r, ...v } : r)) });
    return (
      <li key={d.id} className="card review-day" aria-label={`${d.name}, ${dayDe(d.day)}`}>
        <div className="fleet-row">
          <strong>
            {d.name} – {dayDe(d.day)}
          </strong>
          <span className="num">
            {formatMinutes(d.netMinutes)} <span className="muted">{d.targetMinutes ? `von ${formatMinutes(d.targetMinutes)} Std.` : 'Std.'}</span>
          </span>
        </div>
        <p className="fleet-warn">
          {d.flags.filter((f) => f !== 'break_deducted').map(label).join(' · ')}
          {d.holiday && ` · ${d.holiday}`}
          {d.leaveName && ` · ${d.leaveName}`}
        </p>
        {!form && d.stamps.length > 0 && (
          <ul className="review-stamps">
            {d.stamps.map((s) => (
              <li key={s.id}>
                {time(s.checkIn, d.day)} – {s.checkOut ? time(s.checkOut, d.day) : 'offen'}
                <span className="muted">
                  {s.autoClosed && ' · Ende angenommen'}
                  {(s.source === 'offline' || s.checkOutSource === 'offline') && ' · Zeit vom Handy'}
                  {s.project && ` · ${s.project}`}
                </span>
                {s.note && <span className="review-note">„{s.note}“</span>}
              </li>
            ))}
          </ul>
        )}
        {form && (
          <form
            className="review-form"
            onSubmit={(e: FormEvent) => {
              e.preventDefault();
              correct.mutate({ day: d, form });
            }}
          >
            {form.rows.map((r, i) => (
              <div className="leave-dates review-times" key={r.id ?? 'neu'}>
                <label>
                  Kommen
                  <input type="datetime-local" required value={r.checkIn} onChange={(e) => setRow(i, { checkIn: e.target.value })} />
                </label>
                <label>
                  Gehen
                  <input type="datetime-local" required value={r.checkOut} min={r.checkIn} onChange={(e) => setRow(i, { checkOut: e.target.value })} />
                </label>
              </div>
            ))}
            <label>
              Begründung
              <input required maxLength={500} value={form.note} placeholder="z. B. nach Rücksprache" onChange={(e) => setEdit({ ...form, note: e.target.value })} />
            </label>
            <span className="exp-row-actions">
              <button type="submit" className="btn small primary" disabled={busy || same}>
                Speichern
              </button>
              <button type="button" className="btn small" onClick={() => setEdit(null)}>
                Abbrechen
              </button>
            </span>
          </form>
        )}
        {!form && (
          <span className="exp-row-actions">
            {open ? (
              <span className="muted">Noch nicht abgemeldet – zuerst das Gehen eintragen</span>
            ) : (
              <button type="button" className="btn small primary" disabled={busy} onClick={() => (setMessage(null), confirm.mutate(d))}>
                Bestätigen
              </button>
            )}
            {mayEdit && (
              <button type="button" className="btn small" disabled={busy} onClick={() => startEdit(d)}>
                {d.stamps.length ? 'Korrigieren' : 'Zeit nachtragen'}
              </button>
            )}
          </span>
        )}
      </li>
    );
  };

  const held = q.data?.days.filter((d) => d.holdsPayroll) ?? [];
  const other = q.data?.days.filter((d) => !d.holdsPayroll) ?? [];
  return (
    <div className="page payprev">
      <PageHead icon="clipboard" app="Zeiterfassung" title="Tage prüfen" />
      <p className="muted">Tage mit Hinweisen, die noch niemand geprüft hat. Bestätigen heißt: Die Zeiten stimmen so.</p>
      <label className="payprev-month">
        Monat
        <input type="month" value={month} onChange={(e) => e.target.value && (setEdit(null), setMessage(null), setParams({ monat: e.target.value }, { replace: true }))} />
      </label>
      {message && (
        <p className={message.ok ? 'banner ok' : 'banner error'} role={message.ok ? 'status' : 'alert'}>
          {message.text}
        </p>
      )}
      {q.isError && <p className="banner error">{(q.error as Error).message}</p>}
      {q.data && q.data.days.length === 0 && <p>In diesem Monat ist alles geprüft.</p>}
      {held.length > 0 && (
        <section aria-label="Wartet auf Prüfung für den Lohn">
          <h2>Für den Lohn zu prüfen ({held.length})</h2>
          <p className="muted">Zeiten nur angenommen oder von der Uhr des Handys. Betroffene Stunden und Zuschläge gehen erst nach der Prüfung in den Lohnexport.</p>
          <ul className="fleet-list">{held.map(card)}</ul>
        </section>
      )}
      {other.length > 0 && (
        <section aria-label="Weitere Hinweise">
          <h2>Weitere Hinweise ({other.length})</h2>
          <ul className="fleet-list">{other.map(card)}</ul>
        </section>
      )}
    </div>
  );
}
