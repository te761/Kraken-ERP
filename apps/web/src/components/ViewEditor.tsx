/**
 * Formular und Liste anpassen (wie Odoo Studio): Felder per Ziehen oder mit „nach oben/unten“ anordnen, Abschnitte
 * anlegen und benennen, je Feld Bezeichnung, Hilfetext, ausblenden, Pflichtfeld, „nur zeigen, wenn …“ und Vorbelegung;
 * eigene Felder direkt hier anlegen. Für die Liste: Spalten in Reihenfolge und Standardsortierung.
 * Grundlage ist der Aufbau des Bereichs ohne Anpassungen (GET /views/:model/base); gespeichert wird nur, was abweicht.
 * Wirkung und Prüfung auf dem Server: apps/api/src/core/views.ts.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, EyeOff, GripVertical, Plus, RotateCcw, X } from 'lucide-react';
import { DragEvent, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { api, FieldMeta, FieldType, Rec } from '../api';
import { useMeta, useModel } from '../session';
import { FieldRow } from './Fields';

type Cond = Record<string, unknown>;
export interface FieldTweak {
  hidden?: boolean;
  required?: boolean;
  showIf?: Cond;
  default?: unknown;
  help?: string;
  /** neue Bezeichnung – speichert der Server als eigene Bezeichnung bzw. am eigenen Feld */
  label?: string;
}
interface Section {
  key: string;
  label: string;
  fields: string[];
}
export interface FormLayout {
  sections?: Section[];
  fields?: Record<string, FieldTweak>;
}
export interface ListLayout {
  columns?: string[];
  sort?: string;
}

interface BaseField {
  key: string;
  label: string;
  original?: string;
  type: FieldType;
  group: string;
  required: boolean;
  needsInput: boolean;
  readonly: boolean;
  help?: string;
  options?: [string, string][];
  relation?: string;
  showIf?: Cond;
  widget?: string;
  custom?: boolean;
  list: boolean;
  can: { required: boolean; default: boolean; list: boolean; sort: boolean };
}
interface Base {
  name: string;
  label: string;
  labelPlural: string;
  groups: { key: string; label: string }[];
  fields: BaseField[];
  customFields: boolean;
  rights: { terms: boolean; customFields: boolean };
}

const TYPE_LABEL: Record<FieldType, string> = {
  char: 'Text',
  text: 'Text, mehrzeilig',
  html: 'Formatierter Text',
  email: 'E-Mail',
  phone: 'Telefon',
  url: 'Internetadresse',
  int: 'Ganze Zahl',
  decimal: 'Zahl',
  money: 'Betrag',
  minutes: 'Dauer',
  bool: 'Ja/Nein',
  date: 'Datum',
  datetime: 'Datum und Uhrzeit',
  selection: 'Auswahl',
  multiselect: 'Mehrfachauswahl',
  many2one: 'Verweis',
  many2many: 'Mehrere Verweise',
  one2many: 'Liste (Positionen)',
  password: 'Passwort',
  secret: 'Geheimer Wert',
  signature: 'Unterschrift',
  json: 'Baustein',
};

function useBase(model: string | undefined) {
  return useQuery({ queryKey: ['viewbase', model], queryFn: () => api<Base>(`/views/${model}/base`), enabled: !!model, staleTime: 0 });
}

/** Abschnitte mit ihren Feldern – genauso wie der Server sie anordnet (core/views.ts, arrange) */
function arrangeSections(base: Base, layout?: FormLayout | null): Section[] {
  const known = new Set(base.fields.map((f) => f.key));
  const own = layout?.sections?.length ? layout.sections : null;
  const sections: Section[] = (own ?? base.groups).map((s) => ({ key: s.key, label: s.label, fields: [] }));
  const placed = new Set<string>();
  for (const s of own ?? []) {
    const out = sections.find((x) => x.key === s.key)!;
    for (const k of s.fields) {
      if (!known.has(k) || placed.has(k)) continue;
      out.fields.push(k);
      placed.add(k);
    }
  }
  for (const g of base.groups) if (!sections.some((s) => s.key === g.key)) sections.push({ key: g.key, label: g.label, fields: [] });
  for (const f of base.fields) if (!placed.has(f.key)) (sections.find((s) => s.key === f.group) ?? sections[0]).fields.push(f.key);
  return sections;
}

const sameSections = (a: Section[], b: Section[]) => JSON.stringify(a) === JSON.stringify(b);

/** Feld eines Bereichs als Eingabe (für die Vorbelegung) */
function asMeta(f: BaseField, label: string): FieldMeta {
  return { key: f.key, label, type: f.type, required: false, readonly: false, list: false, search: false, options: f.options, relation: f.relation };
}

/* ───────────── Formular ───────────── */

export function FormLayoutEditor({
  model,
  value,
  readOnly,
  error,
  onChange,
}: {
  model?: string;
  value?: FormLayout | null;
  readOnly: boolean;
  error?: string;
  onChange: (v: FormLayout | null) => void;
}) {
  const { data: base, error: loadError } = useBase(model);
  const [sel, setSel] = useState<{ kind: 'field' | 'section'; key: string } | null>(null);
  const [drag, setDrag] = useState<string | null>(null);
  const [over, setOver] = useState<{ section: string; index: number } | null>(null);
  const [showHidden, setShowHidden] = useState(true);
  const [adding, setAdding] = useState<string | null>(null);

  const sections = useMemo(() => (base ? arrangeSections(base, value) : []), [base, value]);
  if (!model) return <p className="field-help">Bitte zuerst den Bereich wählen.</p>;
  if (loadError) return <p className="banner error">{(loadError as Error).message}</p>;
  if (!base) return <p className="muted">Lädt …</p>;

  const tweaks = value?.fields ?? {};
  const fieldOf = new Map(base.fields.map((f) => [f.key, f]));
  const standard = arrangeSections(base, null);

  /** Speichern nur, was vom Standard abweicht (so kommen neue Felder nach Updates an ihren natürlichen Platz) */
  function emit(next: Section[], fields: Record<string, FieldTweak> = tweaks) {
    const cleaned = Object.fromEntries(Object.entries(fields).filter(([, t]) => Object.keys(t).length));
    const out: FormLayout = {};
    if (!sameSections(next, standard)) out.sections = next;
    if (Object.keys(cleaned).length) out.fields = cleaned;
    onChange(out.sections || out.fields ? out : null);
  }
  function tweak(key: string, patch: Partial<FieldTweak>) {
    const t: FieldTweak = { ...tweaks[key], ...patch };
    for (const k of Object.keys(t) as (keyof FieldTweak)[]) if (t[k] === undefined || t[k] === '' || t[k] === false || t[k] === null) delete t[k];
    emit(sections, { ...tweaks, [key]: t });
  }
  function moveTo(key: string, target: string, index: number) {
    const from = sections.find((s) => s.fields.includes(key));
    let i = index;
    if (from?.key === target && from.fields.indexOf(key) < index) i--;
    const next = sections.map((s) => ({ ...s, fields: s.fields.filter((k) => k !== key) }));
    const to = next.find((s) => s.key === target)!;
    to.fields.splice(Math.max(0, Math.min(i, to.fields.length)), 0, key);
    emit(next);
  }
  function step(key: string, dir: -1 | 1) {
    const s = sections.find((x) => x.fields.includes(key));
    if (!s) return;
    const i = s.fields.indexOf(key);
    // am Rand: in den vorigen bzw. nächsten Abschnitt
    if ((dir < 0 && i === 0) || (dir > 0 && i === s.fields.length - 1)) {
      const si = sections.indexOf(s) + dir;
      if (si < 0 || si >= sections.length) return;
      return moveTo(key, sections[si].key, dir < 0 ? sections[si].fields.length : 0);
    }
    moveTo(key, s.key, dir < 0 ? i - 1 : i + 2);
  }
  function moveSection(key: string, dir: -1 | 1) {
    const i = sections.findIndex((s) => s.key === key);
    const j = i + dir;
    if (j < 0 || j >= sections.length) return;
    const next = [...sections];
    [next[i], next[j]] = [next[j], next[i]];
    emit(next);
  }
  function addSection() {
    const key = `v_${Date.now().toString(36)}`;
    emit([...sections, { key, label: 'Neuer Abschnitt', fields: [] }]);
    setSel({ kind: 'section', key });
  }

  const onDragOverRow = (e: DragEvent<HTMLElement>, section: string, index: number) => {
    if (!drag) return;
    e.preventDefault();
    e.stopPropagation();
    const r = e.currentTarget.getBoundingClientRect();
    const at = index + (e.clientY > r.top + r.height / 2 ? 1 : 0);
    if (over?.section !== section || over.index !== at) setOver({ section, index: at });
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    if (drag && over) moveTo(drag, over.section, over.index);
    setDrag(null);
    setOver(null);
  };

  const selField = sel?.kind === 'field' ? fieldOf.get(sel.key) : undefined;
  const selSection = sel?.kind === 'section' ? sections.find((s) => s.key === sel.key) : undefined;
  const hiddenCount = Object.values(tweaks).filter((t) => t.hidden).length;

  return (
    <div className="vl">
      <div className="vl-bar">
        <p className="field-help">
          Felder ziehen oder anklicken. Gilt für alle, die {base.labelPlural} öffnen;{' '}
          <Link to={`/m/${base.name}`}>{base.labelPlural} ansehen</Link>
        </p>
        {hiddenCount > 0 && (
          <label className="menu-check">
            <input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} /> Ausgeblendete zeigen ({hiddenCount})
          </label>
        )}
        {!readOnly && value && (
          <button type="button" className="btn" onClick={() => confirm('Formular auf den Standard zurücksetzen? Eigene Bezeichnungen bleiben.') && (setSel(null), onChange(null))}>
            <RotateCcw size={15} aria-hidden /> Standard
          </button>
        )}
      </div>
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="vl-work">
        <div className="vl-canvas" onDragOver={(e) => drag && e.preventDefault()} onDrop={onDrop}>
          {sections.map((s, si) => (
            <section key={s.key} className={`vl-section${sel?.kind === 'section' && sel.key === s.key ? ' sel' : ''}`} aria-label={s.label || 'Abschnitt ohne Überschrift'}>
              <button type="button" className="vl-section-head" onClick={() => setSel({ kind: 'section', key: s.key })}>
                {s.label || <span className="muted">(ohne Überschrift)</span>}
              </button>
              <ol className="vl-fields" onDragOver={(e) => onDragOverRow(e, s.key, s.fields.length)} onDrop={onDrop}>
                {s.fields.map((k, i) => {
                  const f = fieldOf.get(k)!;
                  const t = tweaks[k] ?? {};
                  if (t.hidden && !showHidden) return null;
                  const label = t.label || f.label;
                  return (
                    <li
                      key={k}
                      className={`vl-field${t.hidden ? ' off' : ''}${sel?.kind === 'field' && sel.key === k ? ' sel' : ''}${drag === k ? ' dragging' : ''}${over?.section === s.key && over.index === i ? ' drop-before' : ''}${over?.section === s.key && over.index === i + 1 && i === s.fields.length - 1 ? ' drop-after' : ''}`}
                      draggable={!readOnly}
                      onDragStart={(e) => {
                        e.dataTransfer.effectAllowed = 'move';
                        e.dataTransfer.setData('text/plain', k);
                        setDrag(k);
                      }}
                      onDragEnd={() => {
                        setDrag(null);
                        setOver(null);
                      }}
                      onDragOver={(e) => onDragOverRow(e, s.key, i)}
                      onDrop={onDrop}
                    >
                      {!readOnly && <GripVertical size={15} className="vl-grip" aria-hidden />}
                      <button type="button" className="vl-field-name" aria-pressed={sel?.kind === 'field' && sel.key === k} onClick={() => setSel({ kind: 'field', key: k })}>
                        <span className={f.required || t.required ? 'req' : undefined}>{label}</span>
                        <small>{TYPE_LABEL[f.type] ?? f.type}</small>
                      </button>
                      <span className="vl-badges">
                        {t.hidden && <span className="vl-badge" title="Im Formular ausgeblendet"><EyeOff size={13} aria-hidden /> aus</span>}
                        {t.showIf && <span className="vl-badge">bedingt</span>}
                        {t.default !== undefined && <span className="vl-badge">vorbelegt</span>}
                        {t.required && <span className="vl-badge">Pflicht</span>}
                      </span>
                    </li>
                  );
                })}
                {!s.fields.length && <li className={`vl-empty${over?.section === s.key ? ' drop-before' : ''}`}>Felder hierher ziehen</li>}
              </ol>
              {!readOnly && base.customFields && base.rights.customFields && (
                adding === s.key ? (
                  <NewField
                    model={base.name}
                    onCancel={() => setAdding(null)}
                    onDone={(key) => {
                      setAdding(null);
                      const next = sections.map((x) => (x.key === s.key ? { ...x, fields: [...x.fields.filter((k) => k !== key), key] } : { ...x, fields: x.fields.filter((k) => k !== key) }));
                      emit(next);
                      setSel({ kind: 'field', key });
                    }}
                  />
                ) : (
                  <button type="button" className="link-btn vl-add" onClick={() => setAdding(s.key)}>
                    <Plus size={14} aria-hidden /> Eigenes Feld
                  </button>
                )
              )}
              <span className="sr-only">Abschnitt {si + 1} von {sections.length}</span>
            </section>
          ))}
          {!readOnly && (
            <button type="button" className="btn vl-add-section" onClick={addSection}>
              <Plus size={15} aria-hidden /> Abschnitt
            </button>
          )}
        </div>
        <aside className="vl-inspector" aria-label="Eigenschaften">
          {selField ? (
            <FieldPanel
              key={selField.key}
              base={base}
              f={selField}
              t={tweaks[selField.key] ?? {}}
              section={sections.find((s) => s.fields.includes(selField.key))?.key ?? ''}
              sections={sections}
              readOnly={readOnly}
              onTweak={(p) => tweak(selField.key, p)}
              onMove={(target) => moveTo(selField.key, target, sections.find((s) => s.key === target)!.fields.length)}
              onStep={(dir) => step(selField.key, dir)}
            />
          ) : selSection ? (
            <SectionPanel
              key={selSection.key}
              s={selSection}
              builtIn={base.groups.some((g) => g.key === selSection.key)}
              first={sections[0] === selSection}
              last={sections[sections.length - 1] === selSection}
              readOnly={readOnly}
              onLabel={(label) => emit(sections.map((x) => (x.key === selSection.key ? { ...x, label } : x)))}
              onStep={(dir) => moveSection(selSection.key, dir)}
              onRemove={() => {
                setSel(null);
                emit(sections.filter((x) => x.key !== selSection.key));
              }}
            />
          ) : (
            <p className="muted">Feld oder Abschnitt anklicken, um es anzupassen.</p>
          )}
        </aside>
      </div>
    </div>
  );
}

function SectionPanel({
  s,
  builtIn,
  first,
  last,
  readOnly,
  onLabel,
  onStep,
  onRemove,
}: {
  s: Section;
  builtIn: boolean;
  first: boolean;
  last: boolean;
  readOnly: boolean;
  onLabel: (v: string) => void;
  onStep: (dir: -1 | 1) => void;
  onRemove: () => void;
}) {
  return (
    <div className="vl-panel">
      <h3>Abschnitt</h3>
      <label className="au-label">
        Überschrift
        <input value={s.label} maxLength={100} disabled={readOnly} placeholder="(ohne Überschrift)" onChange={(e) => onLabel(e.target.value)} />
      </label>
      {!readOnly && (
        <div className="vl-steps">
          <button type="button" className="btn" disabled={first} onClick={() => onStep(-1)}>
            <ArrowUp size={15} aria-hidden /> Nach oben
          </button>
          <button type="button" className="btn" disabled={last} onClick={() => onStep(1)}>
            <ArrowDown size={15} aria-hidden /> Nach unten
          </button>
        </div>
      )}
      {!readOnly && !builtIn && (
        <button type="button" className="btn danger" disabled={s.fields.length > 0} title={s.fields.length ? 'Erst die Felder verschieben' : undefined} onClick={onRemove}>
          Abschnitt entfernen
        </button>
      )}
      {builtIn && <p className="field-help">Abschnitt des Bereichs: ohne Felder erscheint er nicht im Formular.</p>}
    </div>
  );
}

function FieldPanel({
  base,
  f,
  t,
  section,
  sections,
  readOnly,
  onTweak,
  onMove,
  onStep,
}: {
  base: Base;
  f: BaseField;
  t: FieldTweak;
  section: string;
  sections: Section[];
  readOnly: boolean;
  onTweak: (p: Partial<FieldTweak>) => void;
  onMove: (section: string) => void;
  onStep: (dir: -1 | 1) => void;
}) {
  const canRename = f.custom ? base.rights.customFields : base.rights.terms;
  const lockedVisible = f.needsInput && t.default === undefined;
  const label = t.label ?? f.label;
  return (
    <div className="vl-panel">
      <h3>{label}</h3>
      <p className="field-help">
        {TYPE_LABEL[f.type] ?? f.type}
        {f.custom ? ' · eigenes Feld' : ''} · technisch <code>{f.key}</code>
      </p>
      <label className="au-label">
        Bezeichnung
        <input value={label} maxLength={100} disabled={readOnly || !canRename} onChange={(e) => onTweak({ label: e.target.value === f.label ? undefined : e.target.value })} />
      </label>
      {f.original && label !== f.original && (
        <p className="field-help">
          Standard: „{f.original}“{' '}
          {!readOnly && canRename && (
            <button type="button" className="link-btn" onClick={() => onTweak({ label: f.original })}>
              zurück
            </button>
          )}
        </p>
      )}
      <label className="au-label">
        Hilfetext
        <input value={t.help ?? ''} maxLength={300} disabled={readOnly} placeholder={f.help ?? 'Erklärung unter dem Feld'} onChange={(e) => onTweak({ help: e.target.value })} />
      </label>
      <label className="au-label">
        Abschnitt
        <select value={section} disabled={readOnly} onChange={(e) => onMove(e.target.value)}>
          {sections.map((s) => (
            <option key={s.key} value={s.key}>
              {s.label || '(ohne Überschrift)'}
            </option>
          ))}
        </select>
      </label>
      {!readOnly && (
        <div className="vl-steps">
          <button type="button" className="btn" onClick={() => onStep(-1)}>
            <ArrowUp size={15} aria-hidden /> Nach oben
          </button>
          <button type="button" className="btn" onClick={() => onStep(1)}>
            <ArrowDown size={15} aria-hidden /> Nach unten
          </button>
        </div>
      )}
      <label className="menu-check">
        <input type="checkbox" checked={!!t.hidden} disabled={readOnly || (lockedVisible && !t.hidden)} onChange={(e) => onTweak({ hidden: e.target.checked, required: e.target.checked ? undefined : t.required })} />
        Im Formular ausblenden
      </label>
      {lockedVisible && <p className="field-help">Pflichtfeld – ausblenden geht nur mit einer Vorbelegung.</p>}
      {t.hidden && <p className="field-help">Werte bleiben erhalten; Liste, Filter und Export zeigen das Feld weiter.</p>}
      <label className="menu-check">
        <input
          type="checkbox"
          checked={f.required || !!t.required}
          disabled={readOnly || f.required || !f.can.required || !!t.hidden}
          onChange={(e) => onTweak({ required: e.target.checked })}
        />
        Pflichtfeld
      </label>
      {f.required ? (
        <p className="field-help">Immer Pflicht in diesem Bereich.</p>
      ) : (
        t.required && <p className="field-help">Gilt beim Anlegen und wenn das Feld geändert wird – auch über API, Import und Automatisierungen.</p>
      )}
      {!f.can.required && !f.required && !['bool'].includes(f.type) && <p className="field-help">Dieses Feld kann kein Pflichtfeld werden.</p>}
      <CondEditor base={base} f={f} value={t.showIf} disabled={readOnly || lockedVisible} onChange={(showIf) => onTweak({ showIf })} />
      {f.can.default && <DefaultEditor f={f} value={t.default} disabled={readOnly} onChange={(v) => onTweak({ default: v })} />}
    </div>
  );
}

/** „Nur zeigen, wenn …“: ein Feld, bei Ja/Nein und Auswahl der Wert, sonst „gesetzt“ oder „leer“ */
function CondEditor({ base, f, value, disabled, onChange }: { base: Base; f: BaseField; value?: Cond; disabled: boolean; onChange: (v: Cond | undefined) => void }) {
  const key = value ? Object.keys(value)[0] : '';
  const v = key ? value![key] : undefined;
  const cf = base.fields.find((x) => x.key === key);
  const candidates = base.fields.filter((x) => x.key !== f.key && !['one2many', 'json', 'html', 'signature'].includes(x.type));
  const start = (k: string) => {
    const x = base.fields.find((y) => y.key === k);
    if (!x) return onChange(undefined);
    onChange({ [k]: x.type === 'bool' ? true : x.type === 'selection' ? [x.options?.[0]?.[0] ?? ''] : { not: null } });
  };
  const list = Array.isArray(v) ? (v as string[]) : typeof v === 'string' ? [v] : [];
  return (
    <fieldset className="vl-cond" disabled={disabled}>
      <legend>Nur zeigen, wenn …</legend>
      <select value={key} aria-label="Feld der Bedingung" onChange={(e) => start(e.target.value)}>
        <option value="">immer zeigen</option>
        {candidates.map((x) => (
          <option key={x.key} value={x.key}>
            {x.label}
          </option>
        ))}
      </select>
      {cf?.type === 'bool' && (
        <select value={String(v)} aria-label="Wert der Bedingung" onChange={(e) => onChange({ [key]: e.target.value === 'true' })}>
          <option value="true">ja</option>
          <option value="false">nein</option>
        </select>
      )}
      {cf?.type === 'selection' && (
        <div className="vl-cond-values">
          {cf.options?.map(([k, l]) => (
            <label key={k} className="menu-check">
              <input
                type="checkbox"
                checked={list.includes(k)}
                onChange={(e) => {
                  const next = e.target.checked ? [...list, k] : list.filter((x) => x !== k);
                  onChange(next.length ? { [key]: next } : undefined);
                }}
              />
              {l}
            </label>
          ))}
        </div>
      )}
      {cf && !['bool', 'selection'].includes(cf.type) && (
        <select value={v === null ? 'empty' : 'set'} aria-label="Wert der Bedingung" onChange={(e) => onChange({ [key]: e.target.value === 'empty' ? null : { not: null } })}>
          <option value="set">ist ausgefüllt</option>
          <option value="empty">ist leer</option>
        </select>
      )}
      {disabled && f.needsInput && <p className="field-help">Pflichtfeld – muss immer zu sehen sein.</p>}
    </fieldset>
  );
}

/** Vorbelegung beim Anlegen: Wert passend zum Feld; Datum auch „heute“ oder „heute+14“ */
function DefaultEditor({ f, value, disabled, onChange }: { f: BaseField; value: unknown; disabled: boolean; onChange: (v: unknown) => void }) {
  const { data: models } = useMeta();
  const shownField = models?.find((m) => m.name === f.relation)?.displayField ?? 'name';
  const { data: rec } = useQuery({
    queryKey: ['record', f.relation, value],
    queryFn: () => api<Rec>(`/models/${f.relation}/${value}`),
    enabled: f.type === 'many2one' && typeof value === 'number',
  });
  const [shown, setShown] = useState<unknown>(undefined);
  const label = 'Vorbelegung beim Anlegen';
  if (f.type === 'bool')
    return (
      <label className="au-label">
        {label}
        <select value={value === undefined ? '' : String(value)} disabled={disabled} onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value === 'true')}>
          <option value="">keine</option>
          <option value="true">ja</option>
          <option value="false">nein</option>
        </select>
      </label>
    );
  if (f.type === 'date')
    return (
      <label className="au-label">
        {label}
        <input
          value={typeof value === 'string' ? (/^\d{4}-\d{2}-\d{2}$/.test(value) ? value.split('-').reverse().join('.') : value) : ''}
          disabled={disabled}
          placeholder="z. B. heute, heute+14 oder 31.12.2026"
          onChange={(e) => {
            const s = e.target.value.trim().toLowerCase().replace(/\s+/g, '');
            const de = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(s);
            onChange(!s ? undefined : de ? `${de[3]}-${de[2].padStart(2, '0')}-${de[1].padStart(2, '0')}` : s);
          }}
        />
      </label>
    );
  return (
    <div className="vl-default">
      <FieldRow
        field={asMeta(f, label)}
        value={value ?? null}
        display={shown ?? (rec ? rec[shownField] : undefined)}
        readOnly={disabled}
        onChange={(v, d) => {
          setShown(d);
          onChange(v === '' || v === null ? undefined : v);
        }}
      />
    </div>
  );
}

/** Eigenes Feld anlegen (sofort gespeichert); seinen Platz speichert danach „Speichern“ */
function NewField({ model, onDone, onCancel }: { model: string; onDone: (key: string) => void; onCancel: () => void }) {
  const qc = useQueryClient();
  const cf = useModel('custom_field');
  const types = cf?.fields.find((x) => x.key === 'type')?.options ?? [];
  const targets = cf?.fields.find((x) => x.key === 'relation')?.options ?? [];
  const [label, setLabel] = useState('');
  const [type, setType] = useState('char');
  const [options, setOptions] = useState('');
  const [relation, setRelation] = useState('');
  const [back, setBack] = useState(false);
  const target = targets.find(([k]) => k === relation)?.[1];
  const create = useMutation({
    mutationFn: () =>
      api<{ code: string }>('/models/custom_field', {
        method: 'POST',
        body: {
          model,
          label,
          type,
          optionsText: type === 'selection' ? options : undefined,
          relation: type === 'many2one' ? relation || undefined : undefined,
          showOnTarget: type === 'many2one' && back,
        },
      }),
    onSuccess: async (r) => {
      await qc.refetchQueries({ queryKey: ['viewbase', model] });
      qc.invalidateQueries({ queryKey: ['meta'] });
      onDone(`x_${r.code}`);
    },
  });
  return (
    <div className="vl-new">
      <label className="au-label">
        Bezeichnung
        <input autoFocus value={label} maxLength={100} onChange={(e) => setLabel(e.target.value)} />
      </label>
      <label className="au-label">
        Art
        <select value={type} onChange={(e) => setType(e.target.value)}>
          {types.map(([k, l]) => (
            <option key={k} value={k}>
              {l}
            </option>
          ))}
        </select>
      </label>
      {type === 'selection' && (
        <label className="au-label">
          Auswahlwerte (eine Zeile je Wert)
          <textarea rows={3} value={options} onChange={(e) => setOptions(e.target.value)} />
        </label>
      )}
      {type === 'many2one' && (
        <label className="au-label">
          Verweist auf
          <select value={relation} onChange={(e) => setRelation(e.target.value)}>
            <option value="">bitte wählen</option>
            {targets.map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </select>
        </label>
      )}
      {type === 'many2one' && relation && (
        <label className="menu-check">
          <input type="checkbox" checked={back} onChange={(e) => setBack(e.target.checked)} />
          Bei {target ?? 'dem verknüpften Datensatz'} als Liste zeigen
        </label>
      )}
      {create.error && <p className="field-error">{(create.error as Error).message}</p>}
      <div className="vl-steps">
        <button type="button" className="btn primary" disabled={!label.trim() || create.isPending} onClick={() => create.mutate()}>
          Feld anlegen
        </button>
        <button type="button" className="btn" onClick={onCancel}>
          Abbrechen
        </button>
      </div>
      <p className="field-help">Das Feld ist sofort angelegt (Einstellungen › Eigene Felder); seinen Platz im Formular speichert „Speichern“.</p>
    </div>
  );
}

/* ───────────── Liste ───────────── */

export function ListLayoutEditor({
  model,
  value,
  readOnly,
  error,
  onChange,
}: {
  model?: string;
  value?: ListLayout | null;
  readOnly: boolean;
  error?: string;
  onChange: (v: ListLayout | null) => void;
}) {
  const { data: base, error: loadError } = useBase(model);
  const [filter, setFilter] = useState('');
  const [drag, setDrag] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const { hash } = useLocation();
  // „Anpassen“ in der Liste führt hierher
  useEffect(() => {
    if (base && hash === '#liste') ref.current?.scrollIntoView({ block: 'start' });
  }, [base, hash]);
  if (!model) return <p className="field-help">Bitte zuerst den Bereich wählen.</p>;
  if (loadError) return <p className="banner error">{(loadError as Error).message}</p>;
  if (!base) return <p className="muted">Lädt …</p>;

  const fieldOf = new Map(base.fields.map((f) => [f.key, f]));
  const standard = base.fields.filter((f) => f.list && f.can.list).map((f) => f.key);
  const cols = value?.columns?.filter((k) => fieldOf.get(k)?.can.list) ?? standard;
  const rest = base.fields.filter((f) => f.can.list && !cols.includes(f.key) && (!filter || f.label.toLowerCase().includes(filter.toLowerCase())));
  const sortKey = value?.sort?.replace(/^-/, '') ?? '';
  const desc = !!value?.sort?.startsWith('-');

  function emit(next: ListLayout) {
    const out: ListLayout = {};
    if (next.columns && JSON.stringify(next.columns) !== JSON.stringify(standard)) out.columns = next.columns;
    if (next.sort) out.sort = next.sort;
    onChange(out.columns || out.sort ? out : null);
  }
  const setCols = (c: string[]) => emit({ columns: c, sort: value?.sort });
  const move = (k: string, to: number) => {
    const next = cols.filter((x) => x !== k);
    next.splice(Math.max(0, Math.min(to, next.length)), 0, k);
    setCols(next);
  };

  return (
    <div className="vl" ref={ref} id="liste">
      <div className="vl-bar">
        <p className="field-help">Standard für alle; über „Spalten“ in der Liste kann jede Person für sich ein- und ausblenden.</p>
        {!readOnly && value && (
          <button type="button" className="btn" onClick={() => onChange(null)}>
            <RotateCcw size={15} aria-hidden /> Standard
          </button>
        )}
      </div>
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="vl-preview" aria-hidden>
        {cols.map((k) => (
          <span key={k}>{fieldOf.get(k)?.label}</span>
        ))}
      </div>
      <div className="vl-work">
        <div className="vl-canvas single">
          <section className="vl-section">
            <h4 className="vl-section-head">Spalten in dieser Reihenfolge</h4>
            <ol className="vl-fields">
              {cols.map((k, i) => (
                <li
                  key={k}
                  className={`vl-field${drag === k ? ' dragging' : ''}`}
                  draggable={!readOnly}
                  onDragStart={(e) => {
                    e.dataTransfer.setData('text/plain', k);
                    setDrag(k);
                  }}
                  onDragEnd={() => setDrag(null)}
                  onDragOver={(e) => drag && e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (drag && drag !== k) move(drag, i);
                    setDrag(null);
                  }}
                >
                  {!readOnly && <GripVertical size={15} className="vl-grip" aria-hidden />}
                  <span className="vl-field-name">
                    <span>{fieldOf.get(k)?.label}</span>
                    <small>{TYPE_LABEL[fieldOf.get(k)!.type]}</small>
                  </span>
                  {!readOnly && (
                    <span className="vl-row-btns">
                      <button type="button" className="icon-btn" aria-label={`${fieldOf.get(k)?.label} nach oben`} disabled={i === 0} onClick={() => move(k, i - 1)}>
                        <ArrowUp size={15} />
                      </button>
                      <button type="button" className="icon-btn" aria-label={`${fieldOf.get(k)?.label} nach unten`} disabled={i === cols.length - 1} onClick={() => move(k, i + 1)}>
                        <ArrowDown size={15} />
                      </button>
                      <button type="button" className="icon-btn" aria-label={`${fieldOf.get(k)?.label} entfernen`} disabled={cols.length === 1} onClick={() => setCols(cols.filter((x) => x !== k))}>
                        <X size={15} />
                      </button>
                    </span>
                  )}
                </li>
              ))}
            </ol>
          </section>
        </div>
        <aside className="vl-inspector">
          <div className="vl-panel">
            <h3>Sortierung</h3>
            <label className="au-label">
              Standardmäßig sortiert nach
              <select value={sortKey} disabled={readOnly} onChange={(e) => emit({ columns: cols, sort: e.target.value ? `${desc ? '-' : ''}${e.target.value}` : undefined })}>
                <option value="">wie im Bereich vorgesehen</option>
                {base.fields
                  .filter((f) => f.can.sort)
                  .map((f) => (
                    <option key={f.key} value={f.key}>
                      {f.label}
                    </option>
                  ))}
              </select>
            </label>
            {sortKey && (
              <select value={desc ? 'desc' : 'asc'} aria-label="Richtung" disabled={readOnly} onChange={(e) => emit({ columns: cols, sort: `${e.target.value === 'desc' ? '-' : ''}${sortKey}` })}>
                <option value="asc">aufsteigend (A–Z, alt → neu)</option>
                <option value="desc">absteigend (Z–A, neu → alt)</option>
              </select>
            )}
            {!readOnly && (
              <>
                <h3>Weitere Felder</h3>
                <input type="search" placeholder="Feld suchen …" aria-label="Feld suchen" value={filter} onChange={(e) => setFilter(e.target.value)} />
                <ul className="vl-more">
                  {rest.map((f) => (
                    <li key={f.key}>
                      <button type="button" className="link-btn" disabled={cols.length >= 60} onClick={() => setCols([...cols, f.key])}>
                        <Plus size={14} aria-hidden /> {f.label}
                      </button>
                    </li>
                  ))}
                  {!rest.length && <li className="muted">keine weiteren</li>}
                </ul>
              </>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
