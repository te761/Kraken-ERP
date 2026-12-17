import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FormEvent, Ref, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, ApiError, ListResult, openPdf, Rec } from '../api';
import { PageHead } from '../components/PageHead';
import { useCameraScanner } from '../scanner';

/**
 * Prüfungen der Arbeitsmittel (Arbeitssicherheit › Prüfungen): Prüfliste nach Zustand, Gerät per Nummer oder Kamera finden,
 * Prüfung in einem Zug erfassen (Sicht-, Funktions- und Messprüfung mit Grenzwerten), Prüfprotokoll und Etiketten.
 * Regeln (Grenzwerte, Pflichtangaben, Fälligkeit, Sperre) prüft die Datenbank: apps/api/drizzle/0170_equipment_inspections.sql
 */
type State = 'ok' | 'due' | 'overdue' | 'failed' | 'defect' | 'unknown';
interface Overview {
  counts: Record<State, number>;
  can: { test: boolean; write: boolean; create: boolean };
}
interface Limits {
  peResistanceMax?: number;
  insulationMin?: number;
  peCurrentMax?: number;
  touchCurrentMax?: number;
}
interface Entry {
  equipment: Rec;
  kind: { id: number; name: string; method: 'electrical' | 'rcd' | 'visual'; basis: string | null; tester: string | null; userCheck: string | null } | null;
  limits: Limits;
  tests: { id: number; number: string; testedOn: string; testType: string; testerName: string; result: 'passed' | 'failed'; nextDue: string | null; limitNotes: string | null; defects: string | null }[];
  defaults: { testerName: string; instrument: string };
  can: { test: boolean };
}
interface Saved {
  id: number;
  number: string;
  result: 'passed' | 'failed';
  nextDue: string | null;
  limitNotes: string | null;
  equipment: string;
}

const STATES: { key: State; label: string; tone: string }[] = [
  { key: 'overdue', label: 'Überfällig', tone: 'danger' },
  { key: 'due', label: 'Bald fällig', tone: 'warn' },
  { key: 'defect', label: 'Defekt gemeldet', tone: 'danger' },
  { key: 'failed', label: 'Nicht bestanden', tone: 'danger' },
  { key: 'unknown', label: 'Ohne Prüfdatum', tone: 'info' },
  { key: 'ok', label: 'In Ordnung', tone: 'ok' },
];
const TODO: State[] = ['overdue', 'due', 'defect', 'failed', 'unknown'];
const TEST_TYPES: [string, string][] = [
  ['repeat', 'Wiederholungsprüfung'],
  ['initial', 'Erstprüfung'],
  ['repair', 'Nach Instandsetzung'],
];
const stateOf = (k: unknown) => STATES.find((s) => s.key === k);
const typeLabel = (k: string) => TEST_TYPES.find(([v]) => v === k)?.[1] ?? k;
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
const fmtDate = (v: unknown) => (v ? new Date(`${String(v).slice(0, 10)}T12:00:00Z`).toLocaleDateString('de-DE') : '—');
const fmtNum = (v: number, digits = 3) => v.toLocaleString('de-DE', { maximumFractionDigits: digits });
/** Eingabe mit Komma oder Punkt */
const parse = (s: string) => {
  const t = s.trim().replace(/\s/g, '');
  if (!t) return null;
  const n = Number(t.includes(',') ? t.replace(/\./g, '').replace(',', '.') : t);
  return Number.isFinite(n) && n >= 0 ? n : NaN;
};
const where = (r: Rec) => {
  const d = (r._display ?? {}) as Record<string, string>;
  return [d.employeeId, d.vehicleId, d.projectId, r.location as string].filter(Boolean).join(' · ') || '—';
};

export function EquipmentChecks() {
  const { id } = useParams();
  const selected = id ? Number(id) : null;
  const navigate = useNavigate();
  const [show, setShow] = useState<State[]>(TODO);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [code, setCode] = useState('');
  const [findError, setFindError] = useState<string | null>(null);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const search = useRef<HTMLInputElement>(null);

  const overview = useQuery({ queryKey: ['equipment-overview'], queryFn: () => api<Overview>('/equipment/overview') });
  const list = useQuery({
    queryKey: ['equipment-checklist', show.join(',')],
    queryFn: () => api<ListResult>(`/models/equipment?f.state=${show.join(',')}&sort=nextDue&limit=300`),
  });

  const find = async (raw: string) => {
    const c = raw.trim();
    if (!c) return;
    setFindError(null);
    try {
      const r = await api<{ id: number; active: boolean }>(`/equipment/find?code=${encodeURIComponent(c)}`);
      setCode('');
      navigate(`/pruefungen/${r.id}`);
    } catch (e) {
      setFindError((e as Error).message);
    }
  };
  const camera = useCameraScanner((c) => void find(c));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void find(code);
  };
  const next = () => {
    navigate('/pruefungen');
    window.setTimeout(() => search.current?.focus(), 50);
  };
  const toggle = (rid: number) =>
    setPicked((s) => {
      const n = new Set(s);
      if (n.has(rid)) n.delete(rid);
      else n.add(rid);
      return n;
    });
  const items = list.data?.items ?? [];
  const allPicked = items.length > 0 && items.every((r) => picked.has(r.id));

  return (
    <div className="page page-wide equipment-checks">
      <PageHead icon="plug" app="Arbeitssicherheit" title="Prüfungen" sub="Arbeitsmittel prüfen: fällige Geräte, Messwerte mit Grenzwerten, Prüfprotokoll und Etiketten">
        <Link className="btn" to="/m/equipment">
          Arbeitsmittel
        </Link>
        <Link className="btn" to="/m/equipment_kind">
          Gerätearten und Fristen
        </Link>
      </PageHead>
      {overview.isError && <p className="banner error">{(overview.error as Error).message}</p>}

      <div className="eq-tiles" role="group" aria-label="Arbeitsmittel nach Zustand">
        {STATES.map((s) => {
          const on = show.length === 1 && show[0] === s.key;
          return (
            <button key={s.key} type="button" className={`eq-tile tone-${s.tone}${on ? ' on' : ''}`} aria-pressed={on} onClick={() => setShow(on ? TODO : [s.key])}>
              <span className="eq-tile-value">{overview.data?.counts[s.key] ?? '–'}</span>
              <span className="eq-tile-label">{s.label}</span>
            </button>
          );
        })}
      </div>

      <div className="eq-grid">
        <section className="eq-list card" aria-labelledby="eq-list-h">
          <form className="eq-find" onSubmit={submit}>
            <label htmlFor="eq-code" className="sr-only">
              Inventar- oder Seriennummer
            </label>
            <input
              id="eq-code"
              ref={search}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="Inventar- oder Seriennummer, z. B. BM-00012"
              autoComplete="off"
              autoCapitalize="characters"
              enterKeyHint="search"
            />
            <button type="submit" className="btn" disabled={!code.trim()}>
              Öffnen
            </button>
            {camera.state === 'on' ? (
              <button type="button" className="btn" onClick={camera.stop}>
                Kamera aus
              </button>
            ) : (
              <button type="button" className="btn" onClick={() => void camera.start()} disabled={camera.state === 'starting'}>
                {camera.state === 'starting' ? 'Kamera startet …' : 'Kamera'}
              </button>
            )}
          </form>
          <div className={`scan-cam eq-cam ${camera.state}`}>
            <video ref={camera.videoRef} playsInline muted aria-label="Kamerabild" />
            {camera.state === 'on' && <span className="scan-frame" aria-hidden />}
          </div>
          {camera.error && <p className="banner error">{camera.error}</p>}
          {findError && (
            <p className="banner error" role="alert">
              {findError}
            </p>
          )}

          <div className="eq-list-head">
            <h2 id="eq-list-h">{show.length === 1 ? stateOf(show[0])?.label : 'Zu prüfen'}</h2>
            <span className="muted">{list.data ? `${list.data.total} Arbeitsmittel` : ''}</span>
            <button type="button" className="btn small" disabled={!picked.size} onClick={() => openPdf(`/equipment/labels?ids=${[...picked].join(',')}`).catch((e: Error) => setPdfError(e.message))}>
              Etiketten drucken ({picked.size})
            </button>
          </div>
          {pdfError && <p className="banner error">{pdfError}</p>}
          {list.isError && <p className="banner error">{(list.error as Error).message}</p>}
          {list.data && !items.length && <p className="muted">Nichts zu prüfen – alles in Ordnung.</p>}
          {items.length > 0 && (
            <div className="cost-table-wrap">
              <table className="grid eq-table">
                <thead>
                  <tr>
                    <th className="plain eq-sel">
                      <input
                        type="checkbox"
                        checked={allPicked}
                        aria-label="Alle für Etiketten auswählen"
                        onChange={() => setPicked(allPicked ? new Set() : new Set(items.map((r) => r.id)))}
                      />
                    </th>
                    <th className="plain">Arbeitsmittel</th>
                    <th className="plain">Wo</th>
                    <th className="plain">Fällig</th>
                    <th className="plain">Zustand</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((r) => {
                    const s = stateOf(r.state);
                    return (
                      <tr key={r.id} className={r.id === selected ? 'on' : undefined}>
                        <td>
                          <input type="checkbox" checked={picked.has(r.id)} onChange={() => toggle(r.id)} aria-label={`${r.number as string} für Etiketten auswählen`} />
                        </td>
                        <td>
                          <Link to={`/pruefungen/${r.id}`}>
                            <strong>{r.number as string}</strong> {r.name as string}
                          </Link>
                          <small className="cost-sub">{(r._display as Record<string, string> | undefined)?.kindId}</small>
                        </td>
                        <td>{where(r)}</td>
                        <td className="num">{fmtDate(r.nextDue)}</td>
                        <td>{s && <span className={`pill tone-${s.tone}`}>{s.label}</span>}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="eq-entry card" aria-live="polite">
          {selected ? (
            <EntryPanel key={selected} id={selected} onNext={next} />
          ) : (
            <div className="eq-empty">
              <h2>Prüfung erfassen</h2>
              <p className="muted">Gerät links wählen, Inventarnummer eintippen oder das Etikett mit der Kamera bzw. einem Handscanner lesen.</p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function EntryPanel({ id, onNext }: { id: number; onNext: () => void }) {
  const qc = useQueryClient();
  const entry = useQuery({ queryKey: ['equipment-entry', id], queryFn: () => api<Entry>(`/equipment/${id}/entry`) });
  const [saved, setSaved] = useState<Saved | null>(null);

  if (entry.isError) return <p className="banner error">{(entry.error as Error).message}</p>;
  if (!entry.data) return <p className="muted">Lädt …</p>;
  const e = entry.data;
  const r = e.equipment;
  const s = stateOf(r.state);

  return (
    <div className="eq-entry-body">
      <header className="eq-entry-head">
        <div>
          <h2>
            <Link to={`/m/equipment/${r.id}`}>
              {r.number as string} {r.name as string}
            </Link>
          </h2>
          <p className="muted">
            {[e.kind?.name, [r.manufacturer, r.model].filter(Boolean).join(' '), r.serialNumber ? `SN ${r.serialNumber as string}` : null].filter(Boolean).join(' · ')}
          </p>
          <p className="muted">Bei: {where(r)}</p>
        </div>
        <div className="eq-entry-state">
          {s && <span className={`pill tone-${s.tone}`}>{r.active ? s.label : 'Ausgesondert'}</span>}
          <small className="muted">Nächste Prüfung {fmtDate(r.nextDue)}</small>
        </div>
      </header>
      {r.defectNote ? <p className="banner warn">Defekt gemeldet: {r.defectNote as string}</p> : null}
      {e.kind?.basis && <p className="muted eq-basis">Grundlage: {e.kind.basis}{e.kind.tester ? ` – prüft: ${e.kind.tester}` : ''}</p>}

      {saved ? (
        <div className={`banner ${saved.result === 'passed' ? 'ok' : 'warn'} eq-saved`} role="status">
          <p>
            <strong>{saved.number}</strong> gespeichert: {saved.result === 'passed' ? `bestanden – nächste Prüfung ${fmtDate(saved.nextDue)}` : 'nicht bestanden – das Arbeitsmittel ist gesperrt'}.
            {saved.limitNotes && <> Außerhalb der Grenzwerte: {saved.limitNotes}.</>}
          </p>
          <div className="eq-actions">
            <button type="button" className="btn" onClick={() => void openPdf(`/models/equipment_test/${saved.id}/pdf`)}>
              Prüfprotokoll (PDF)
            </button>
            <button type="button" className="btn" onClick={() => setSaved(null)}>
              Weitere Prüfung
            </button>
            <button type="button" className="btn primary" onClick={onNext}>
              Nächstes Gerät
            </button>
          </div>
        </div>
      ) : e.can.test ? (
        <TestForm
          entry={e}
          onSaved={(x) => {
            setSaved(x);
            void qc.invalidateQueries({ queryKey: ['equipment-entry', id] });
            void qc.invalidateQueries({ queryKey: ['equipment-overview'] });
            void qc.invalidateQueries({ queryKey: ['equipment-checklist'] });
          }}
        />
      ) : (
        <p className="muted">{r.active ? 'Prüfungen erfassen darf nur, wer das Recht dazu hat.' : 'Ausgesonderte Arbeitsmittel werden nicht mehr geprüft.'}</p>
      )}

      <h3 className="eq-h3">Letzte Prüfungen</h3>
      {e.tests.length ? (
        <ul className="eq-history">
          {e.tests.map((t) => (
            <li key={t.id}>
              <span className="num">{fmtDate(t.testedOn)}</span>
              <span>
                {typeLabel(t.testType)} · {t.testerName}
                {(t.defects || t.limitNotes) && <small className="cost-sub">{t.defects ?? t.limitNotes}</small>}
              </span>
              <span className={`pill tone-${t.result === 'passed' ? 'ok' : 'danger'}`}>{t.result === 'passed' ? 'Bestanden' : 'Nicht bestanden'}</span>
              <button type="button" className="link-btn" onClick={() => void openPdf(`/models/equipment_test/${t.id}/pdf`)} aria-label={`Prüfprotokoll ${t.number} öffnen`}>
                {t.number}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">Noch keine Prüfung erfasst.</p>
      )}
    </div>
  );
}

type Check = boolean | null;
const MEASURES: { key: 'peResistance' | 'insulation' | 'peCurrent' | 'touchCurrent'; label: string; unit: string; limit: keyof Limits; max: boolean; digits: number }[] = [
  { key: 'peResistance', label: 'Schutzleiterwiderstand', unit: 'Ω', limit: 'peResistanceMax', max: true, digits: 3 },
  { key: 'insulation', label: 'Isolationswiderstand', unit: 'MΩ', limit: 'insulationMin', max: false, digits: 2 },
  { key: 'peCurrent', label: 'Schutzleiterstrom', unit: 'mA', limit: 'peCurrentMax', max: true, digits: 3 },
  { key: 'touchCurrent', label: 'Berührungsstrom', unit: 'mA', limit: 'touchCurrentMax', max: true, digits: 3 },
];
const RCD: { key: 'rcdTripMs' | 'rcdTripMa'; label: string; unit: string }[] = [
  { key: 'rcdTripMs', label: 'Auslösezeit', unit: 'ms' },
  { key: 'rcdTripMa', label: 'Auslösestrom', unit: 'mA' },
];

function TestForm({ entry, onSaved }: { entry: Entry; onSaved: (s: Saved) => void }) {
  const r = entry.equipment;
  const method = entry.kind?.method ?? 'visual';
  const blocked = r.state === 'failed' || r.state === 'defect';
  const [testedOn, setTestedOn] = useState(today());
  const [testType, setTestType] = useState(blocked ? 'repair' : entry.tests.length ? 'repeat' : 'initial');
  const [testerName, setTesterName] = useState(entry.defaults.testerName);
  const [instrument, setInstrument] = useState(entry.defaults.instrument);
  const [visualOk, setVisualOk] = useState<Check>(null);
  const [functionOk, setFunctionOk] = useState<Check>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [defects, setDefects] = useState('');
  const [notes, setNotes] = useState('');
  const [nextDue, setNextDue] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => first.current?.focus(), []);

  // Schutzklasse II: kein Schutzleiter (nur Isolationswiderstand und Berührungsstrom), III: Schutzkleinspannung
  const cls = (r.protectionClass as string | null) ?? null;
  const measures =
    method !== 'electrical'
      ? []
      : MEASURES.filter((m) => !cls || cls === 'I' || (cls === 'II' && (m.key === 'insulation' || m.key === 'touchCurrent')) || (cls === 'III' && m.key === 'insulation'));
  const out = measures
    .map((m) => {
      const v = parse(values[m.key] ?? '');
      const lim = entry.limits[m.limit];
      if (v === null || Number.isNaN(v) || lim === undefined) return null;
      return (m.max ? v > lim : v < lim) ? m.key : null;
    })
    .filter(Boolean) as string[];
  const invalid = [...measures, ...(method === 'rcd' ? RCD : [])].filter((m) => Number.isNaN(parse(values[m.key] ?? '')));
  const findings = visualOk === false || functionOk === false;

  const save = useMutation({
    mutationFn: (result: 'passed' | 'failed') => {
      const body: Record<string, unknown> = {
        equipmentId: r.id,
        testedOn,
        testType,
        testerName: testerName.trim(),
        instrument: instrument.trim() || null,
        visualOk,
        functionOk,
        result,
        defects: result === 'failed' ? defects.trim() : null,
        notes: notes.trim() || null,
        nextDue: result === 'passed' && nextDue ? nextDue : null,
      };
      for (const m of [...measures, ...(method === 'rcd' ? RCD : [])]) body[m.key] = parse(values[m.key] ?? '');
      return api<Rec>('/models/equipment_test', { method: 'POST', body });
    },
    onSuccess: (t) => {
      onSaved({
        id: t.id,
        number: t.number as string,
        result: t.result as 'passed' | 'failed',
        nextDue: (t.nextDue as string) ?? null,
        limitNotes: (t.limitNotes as string) ?? null,
        equipment: `${r.number as string} ${r.name as string}`,
      });
    },
    onError: (e: Error) => {
      setError(e.message);
      setFields(e instanceof ApiError ? (e.fields ?? {}) : {});
    },
  });
  const run = (result: 'passed' | 'failed') => {
    setError(null);
    const f: Record<string, string> = {};
    if (!testerName.trim()) f.testerName = 'Bitte den Namen des Prüfers eintragen';
    if (result === 'failed' && !defects.trim()) f.defects = 'Bitte die festgestellten Mängel eintragen';
    if (result === 'passed' && out.length && !notes.trim()) f.notes = 'Messwert außerhalb des Grenzwerts: bitte begründen oder „nicht bestanden“ wählen';
    for (const m of invalid) f[m.key] = 'Zahl eingeben, z. B. 0,25';
    setFields(f);
    if (Object.keys(f).length) return;
    save.mutate(result);
  };
  const err = (k: string) =>
    fields[k] ? (
      <p className="field-error" id={`eq-err-${k}`}>
        {fields[k]}
      </p>
    ) : null;
  const check = (label: string, v: Check, set: (x: Check) => void, ref?: Ref<HTMLButtonElement>) => (
    <div className="eq-row">
      <span className="eq-label">{label}</span>
      <div className="seg" role="group" aria-label={label}>
        <button type="button" ref={ref} className={v === true ? 'on' : undefined} aria-pressed={v === true} onClick={() => set(true)}>
          Ohne Mängel
        </button>
        <button type="button" className={v === false ? 'on danger' : undefined} aria-pressed={v === false} onClick={() => set(false)}>
          Mängel
        </button>
      </div>
    </div>
  );

  return (
    <form className="eq-form" onSubmit={(ev) => ev.preventDefault()}>
      <div className="eq-form-grid">
        <label className="stack">
          <span>Geprüft am</span>
          <input type="date" value={testedOn} max={today()} onChange={(ev) => setTestedOn(ev.target.value)} aria-invalid={!!fields.testedOn || undefined} />
          {err('testedOn')}
        </label>
        <label className="stack">
          <span>Art</span>
          <select value={testType} onChange={(ev) => setTestType(ev.target.value)}>
            {TEST_TYPES.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </label>
        <label className="stack">
          <span>Prüfer</span>
          <input value={testerName} onChange={(ev) => setTesterName(ev.target.value)} maxLength={150} aria-invalid={!!fields.testerName || undefined} />
          {err('testerName')}
        </label>
        <label className="stack">
          <span>Prüfgerät</span>
          <input value={instrument} onChange={(ev) => setInstrument(ev.target.value)} maxLength={150} placeholder="Hersteller, Typ, Seriennummer" />
        </label>
      </div>

      {check('Sichtprüfung', visualOk, setVisualOk, first)}
      {check('Funktionsprüfung', functionOk, setFunctionOk)}

      {measures.length > 0 && (
        <fieldset className="eq-measures">
          <legend>Messwerte (DIN EN 50699){cls ? ` – Schutzklasse ${cls}` : ''}</legend>
          {measures.map((m) => {
            const lim = entry.limits[m.limit];
            const bad = out.includes(m.key);
            return (
              <label key={m.key} className={`eq-measure${bad ? ' bad' : ''}`}>
                <span>{m.label}</span>
                <span className="eq-input">
                  <input
                    inputMode="decimal"
                    value={values[m.key] ?? ''}
                    onChange={(ev) => setValues((x) => ({ ...x, [m.key]: ev.target.value }))}
                    aria-invalid={bad || !!fields[m.key] || undefined}
                    aria-describedby={`eq-lim-${m.key}`}
                  />
                  <span className="muted">{m.unit}</span>
                </span>
                <small id={`eq-lim-${m.key}`} className={bad ? 'eq-bad' : 'muted'}>
                  {lim === undefined ? (cls ? 'ohne Grenzwert' : 'kein Grenzwert – Schutzklasse am Arbeitsmittel fehlt') : `${m.max ? 'höchstens' : 'mindestens'} ${fmtNum(lim, m.digits)} ${m.unit}`}
                  {bad && ' – außerhalb'}
                </small>
                {err(m.key)}
              </label>
            );
          })}
        </fieldset>
      )}
      {method === 'rcd' && (
        <fieldset className="eq-measures">
          <legend>Auslöseprüfung</legend>
          {RCD.map((m) => (
            <label key={m.key} className="eq-measure">
              <span>{m.label}</span>
              <span className="eq-input">
                <input inputMode="decimal" value={values[m.key] ?? ''} onChange={(ev) => setValues((x) => ({ ...x, [m.key]: ev.target.value }))} aria-invalid={!!fields[m.key] || undefined} />
                <span className="muted">{m.unit}</span>
              </span>
              {err(m.key)}
            </label>
          ))}
        </fieldset>
      )}

      <label className="stack">
        <span>Festgestellte Mängel {findings || out.length ? '' : '(bei „nicht bestanden“)'}</span>
        <textarea rows={2} value={defects} onChange={(ev) => setDefects(ev.target.value)} aria-invalid={!!fields.defects || undefined} />
        {err('defects')}
      </label>
      <label className="stack">
        <span>Bemerkungen</span>
        <textarea rows={2} value={notes} onChange={(ev) => setNotes(ev.target.value)} aria-invalid={!!fields.notes || undefined} />
        {err('notes')}
      </label>
      <label className="stack eq-next">
        <span>Nächste Prüfung</span>
        <input type="date" value={nextDue} min={testedOn} onChange={(ev) => setNextDue(ev.target.value)} />
        <small className="muted">leer = Prüfdatum + {(r.intervalEffective as number) ?? '…'} Monate</small>
        {err('nextDue')}
      </label>

      {error && !Object.keys(fields).length && (
        <p className="banner error" role="alert">
          {error}
        </p>
      )}
      {(findings || out.length > 0) && <p className="banner warn">{findings ? 'Sicht- oder Funktionsprüfung mit Mängeln' : 'Messwert außerhalb des Grenzwerts'} – in der Regel „nicht bestanden“.</p>}
      <div className="eq-actions">
        <button type="button" className={`btn${findings || out.length ? '' : ' primary'}`} disabled={save.isPending || findings} onClick={() => run('passed')}>
          Bestanden – speichern
        </button>
        <button type="button" className={`btn danger${findings || out.length ? ' primary' : ''}`} disabled={save.isPending} onClick={() => run('failed')}>
          Nicht bestanden – speichern
        </button>
      </div>
    </form>
  );
}
