import { useQuery } from '@tanstack/react-query';
import { KeyboardEvent, lazy, Suspense, useEffect, useId, useMemo, useRef, useState } from 'react';
import { RichView } from './RichView';
import { Link } from 'react-router-dom';
import { api, FieldMeta, ListResult } from '../api';
import { formatMinutes, formatValue, fromLocalInput, stateTone, toLocalInput } from '../format';
import { NumberInput } from './NumberInput';
import { SignatureInput } from './Signature';
import { useModel } from '../session';
import { useCameraScanner } from '../scanner';

// Editor für formatierten Text (TipTap) erst laden, wenn ein solches Feld bearbeitet wird
const RichText = lazy(() => import('./RichText').then((m) => ({ default: m.RichText })));

export interface FieldProps {
  field: FieldMeta;
  value: unknown;
  display?: unknown;
  readOnly: boolean;
  error?: string;
  onChange: (value: unknown, display?: unknown) => void;
  /** übrige Werte des Formulars (für eingeschränkte Auswahl) */
  record?: Record<string, unknown>;
}

/** Eine Formularzeile: Beschriftung, Eingabe, Hinweis oder Fehler. */
export function FieldRow(props: FieldProps) {
  const { field, error } = props;
  const id = useId();
  const wide = ['text', 'html', 'multiselect', 'signature'].includes(field.type);
  // nur zum Lesen und kurz: am Handy steht der Wert neben der Beschriftung (styles.css)
  const short = props.readOnly && !wide && field.type !== 'many2many';
  return (
    <div className={`field${wide ? ' wide' : ''}${short ? ' is-ro' : ''}${error ? ' invalid' : ''}`} data-field={field.key}>
      <label htmlFor={id} className={field.required && !props.readOnly ? 'req' : undefined}>
        {field.label}
      </label>
      <div className="field-input">
        <FieldInput {...props} id={id} />
        {error ? (
          <p className="field-error" role="alert">{error}</p>
        ) : (
          field.help && !props.readOnly && <p className="field-help">{field.help}</p>
        )}
      </div>
    </div>
  );
}

function FieldInput({ field, value, display, readOnly, onChange, id, record }: FieldProps & { id: string }) {
  if (readOnly && !['bool', 'many2one', 'many2many', 'multiselect'].includes(field.type)) {
    if (field.type === 'html') return <RichView html={value as string | null} />;
    const text = formatValue(field, value, display);
    if (field.key === 'state' && field.type === 'selection' && text) return <span className={`ro pill tone-${stateTone(value)}`}>{text}</span>;
    if (field.type === 'email' && text) return <a href={`mailto:${text}`} className="ro">{text}</a>;
    if (field.type === 'phone' && text) return <a href={`tel:${text.replace(/\s/g, '')}`} className="ro">{text}</a>;
    return <span className={`ro${field.type === 'text' ? ' pre' : ''}`}>{text || '—'}</span>;
  }
  const str = value === null || value === undefined ? '' : String(value);
  switch (field.type) {
    case 'text':
      if (field.widget?.startsWith('snippet:')) return <SnippetText id={id} widget={field.widget} value={str} record={record} onChange={(v) => onChange(v)} />;
      return <textarea id={id} rows={4} value={str} onChange={(e) => onChange(e.target.value)} />;
    case 'html':
      return (
        <Suspense fallback={<div className="rich-body ro-rich muted">Editor wird geladen …</div>}>
          <RichText id={id} label={field.label} value={str} onChange={onChange} />
        </Suspense>
      );
    case 'int':
      // kein type="number": Der Browser machte aus „81.000“ 81. Die Zifferntastatur des iPhones hat kein Minus (widget 'signed')
      return (
        <NumberInput
          id={id}
          inputMode={field.widget === 'signed' ? 'text' : 'numeric'}
          value={value}
          minDigits={0}
          grouping={false}
          onChange={(t) => onChange(t === '' ? null : Number.isInteger(Number(t)) ? Number(t) : t)}
        />
      );
    case 'money':
    case 'decimal':
      return <NumberInput id={id} className="right num" value={value} minDigits={Math.min(field.digits ?? 2, 2)} onChange={onChange} />;
    case 'bool':
      return (
        <input id={id} type="checkbox" className="check" checked={!!value} disabled={readOnly} onChange={(e) => onChange(e.target.checked)} />
      );
    case 'date':
      return <input id={id} type="date" value={str} onChange={(e) => onChange(e.target.value || null)} />;
    case 'datetime':
      return (
        <input id={id} type="datetime-local" step={900} value={toLocalInput(value)} onChange={(e) => onChange(fromLocalInput(e.target.value))} />
      );

    case 'minutes':
      return (
        <input
          id={id}
          className="right num"
          placeholder="Std:Min"
          defaultValue={value === null || value === undefined || value === '' ? '' : formatMinutes(Number(value)).replace('−', '-')}
          onChange={(e) => onChange(e.target.value === '' ? null : e.target.value)}
        />
      );
    case 'selection':
      return (
        <select id={id} value={str} onChange={(e) => onChange(e.target.value || null)}>
          {(!field.required || !str) && <option value="">—</option>}
          {field.options?.map(([k, l]) => (
            <option key={k} value={k}>{l}</option>
          ))}
        </select>
      );
    case 'multiselect':
      return <MultiSelect id={id} field={field} value={(value as string[]) ?? []} readOnly={readOnly} onChange={onChange} />;
    case 'many2one':
      return <Many2One id={id} field={field} value={value as number | null} display={display as string | undefined} readOnly={readOnly} onChange={onChange} record={record} />;
    case 'many2many':
      return (
        <Many2Many
          id={id}
          field={field}
          value={(value as number[]) ?? []}
          display={(display as { id: number; name: string }[]) ?? []}
          readOnly={readOnly}
          onChange={onChange}
        />
      );
    case 'signature':
      return <SignatureInput id={id} onChange={(v) => onChange(v)} />;
    case 'password':
    case 'secret':
      return <input id={id} type="password" autoComplete="new-password" value={str === '***' ? '' : str} placeholder={field.type === 'secret' ? 'unverändert' : undefined} onChange={(e) => onChange(e.target.value)} />;
    default: {
      // Uhrzeit HH:MM: am Handy das Auswahlrad statt der Buchstabentastatur
      if (field.widget === 'time') return <input id={id} type="time" value={str} onChange={(e) => onChange(e.target.value || null)} />;
      if (field.widget === 'scan') return <ScanInput id={id} value={str} maxLength={field.maxLength} onChange={(v) => onChange(v)} />;
      const type = field.type === 'email' ? 'email' : field.type === 'phone' ? 'tel' : field.type === 'url' ? 'url' : 'text';
      // Vorschläge (z. B. vorhandene Menüs): auswählen oder frei eingeben
      if (field.suggestions?.length) {
        return (
          <>
            <input id={id} type={type} maxLength={field.maxLength} value={str} list={`${id}-suggest`} autoComplete="off" onChange={(e) => onChange(e.target.value)} />
            <datalist id={`${id}-suggest`}>
              {field.suggestions.map((v) => (
                <option key={v} value={v} />
              ))}
            </datalist>
          </>
        );
      }
      return <input id={id} type={type} maxLength={field.maxLength} value={str} onChange={(e) => onChange(e.target.value)} />;
    }
  }
}

/* ───────────── Textfeld mit Kamera-Scan (z. B. Seriennummer) ───────────── */

function ScanInput(props: { id: string; value: string; maxLength?: number; onChange: (v: string) => void }) {
  const [open, setOpen] = useState(false);
  const camera = useCameraScanner((code) => {
    props.onChange(code);
    camera.stop();
    setOpen(false);
  });
  return (
    <div className="scan-input-field">
      <div className="scan-input-row">
        <input id={props.id} value={props.value} maxLength={props.maxLength} autoComplete="off" onChange={(e) => props.onChange(e.target.value)} />
        <button
          type="button"
          className="btn small"
          onClick={() => {
            if (open) {
              camera.stop();
              setOpen(false);
            } else {
              setOpen(true);
              void camera.start();
            }
          }}
        >
          {open ? 'Kamera aus' : 'Scannen'}
        </button>
      </div>
      {open && (
        <div className={`scan-cam small ${camera.state}`}>
          <video ref={camera.videoRef} playsInline muted aria-label="Kamerabild" />
          {camera.state === 'on' && <span className="scan-frame" aria-hidden />}
          {camera.error && <p className="field-error">{camera.error}</p>}
        </div>
      )}
    </div>
  );
}

/* ───────────── Textfeld mit Textbausteinen (Einleitung, Schlusstext, Langtext) ───────────── */

/** Belegarten passend zum Beleg: Angebot oder Auftragsbestätigung, Rechnungsart – wie billing/snippets.ts */
function snippetDocuments(model: string | undefined, record?: Record<string, unknown>): string[] {
  if (model === 'sale_order') return [['confirmed', 'done'].includes(String(record?.state ?? '')) ? 'confirmation' : 'quote', 'all'];
  if (model === 'invoice') {
    const t = String(record?.invoiceType ?? 'standard');
    return [...(t === 'down_payment' || t === 'final' ? [t] : []), 'invoice', 'all'];
  }
  return [];
}

interface Snippet {
  id: number;
  name: string;
  body: string;
  document: string;
  isDefault: boolean;
}

function SnippetText(props: { id: string; widget: string; value: string; record?: Record<string, unknown>; onChange: (v: string) => void }) {
  const [, usage, model] = props.widget.split(':');
  const target = useModel('text_snippet');
  const ref = useRef<HTMLTextAreaElement>(null);
  const [open, setOpen] = useState(false);
  const [term, setTerm] = useState('');
  const docs = snippetDocuments(model, props.record);
  const { data, isLoading } = useQuery({
    queryKey: ['snippets', usage, docs.join(',')],
    queryFn: () => api<ListResult>(`/models/text_snippet?f.usage=${usage}${docs.length ? `&f.document=${docs.join(',')}` : ''}&sort=sequence&limit=200`),
    enabled: open,
  });
  const q = term.trim().toLowerCase();
  const items = ((data?.items ?? []) as unknown as Snippet[]).filter((s) => !q || s.name.toLowerCase().includes(q) || s.body.toLowerCase().includes(q));

  function insert(body: string) {
    const el = ref.current;
    const value = props.value;
    // an der Schreibmarke einfügen; ohne Marke (Feld nie angeklickt) ans Ende, mit Leerzeile
    const start = el && document.activeElement === el ? el.selectionStart : el?.dataset.caret ? Number(el.dataset.caret) : value.length;
    const end = el && document.activeElement === el ? el.selectionEnd : start;
    const before = value.slice(0, start);
    const sep = before && !before.endsWith('\n') && start === value.length ? '\n\n' : '';
    const next = before + sep + body + value.slice(end);
    props.onChange(next);
    setOpen(false);
    setTerm('');
    requestAnimationFrame(() => {
      const caret = (before + sep + body).length;
      ref.current?.focus();
      ref.current?.setSelectionRange(caret, caret);
    });
  }

  return (
    <div className="snippet-field">
      <textarea
        ref={ref}
        id={props.id}
        rows={4}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        onBlur={(e) => (e.currentTarget.dataset.caret = String(e.currentTarget.selectionStart))}
      />
      {target && (
        <div className="snippet-bar">
          <button type="button" className="btn small" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            Textbaustein einfügen
          </button>
        </div>
      )}
      {open && (
        <div className="snippet-pop" role="dialog" aria-label="Textbaustein wählen">
          <input
            type="search"
            placeholder="Textbaustein suchen …"
            aria-label="Textbaustein suchen"
            value={term}
            autoFocus
            onChange={(e) => setTerm(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setOpen(false);
              if (e.key === 'Enter' && items[0]) {
                e.preventDefault();
                insert(items[0].body);
              }
            }}
          />
          {isLoading && <p className="muted">Lädt …</p>}
          {data && !items.length && (
            <p className="muted">
              Keine passenden Textbausteine.{' '}
              {target?.access.create && <Link to="/m/text_snippet/new">Textbaustein anlegen</Link>}
            </p>
          )}
          <ul>
            {items.map((s) => (
              <li key={s.id}>
                <button type="button" onClick={() => insert(s.body)}>
                  <strong>
                    {s.name}
                    {s.isDefault && <span className="pill">Standard</span>}
                  </strong>
                  <span>{s.body}</span>
                </button>
              </li>
            ))}
          </ul>
          {usage !== 'line' && <p className="snippet-hint muted">Platzhalter wie {'{kunde}'} oder {'{nummer}'} werden beim Drucken gefüllt.</p>}
        </div>
      )}
    </div>
  );
}

/* ───────────── Verknüpfung (many2one) mit Suche ───────────── */

function useNameSearch(relation: string, term: string, enabled: boolean, filter = '') {
  // Tippen kurz abwarten: nicht für jeden Buchstaben eine Anfrage
  const [settled, setSettled] = useState(term);
  useEffect(() => {
    if (term === '') return setSettled('');
    const t = window.setTimeout(() => setSettled(term), 150);
    return () => window.clearTimeout(t);
  }, [term]);
  const wanted = term === '' ? '' : settled;
  const query = useQuery({
    queryKey: ['namesearch', relation, wanted, filter],
    queryFn: () => api<ListResult>(`/models/${relation}?limit=8&q=${encodeURIComponent(wanted)}${filter}`),
    enabled,
    staleTime: 10_000,
    // bisherige Treffer stehen lassen, bis die neuen da sind – die Liste flackert sonst bei jedem Buchstaben
    placeholderData: (prev, prevQuery) => (prevQuery?.queryKey[1] === relation && prevQuery?.queryKey[3] === filter ? prev : undefined),
  });
  /** gehören die gezeigten Treffer schon zum getippten Text? */
  return { ...query, current: wanted === term && !query.isPlaceholderData };
}

/** Filter für die Auswahl aus field.domain, z. B. nur Positionen des Auftrags, zu dem das Aufmaß gehört */
function useDomainFilter(field: FieldMeta, record?: Record<string, unknown>) {
  const via = field.domain?.find((d) => d.via);
  const viaId = via ? record?.[via.field] : undefined;
  const { data: related } = useQuery({
    queryKey: ['record', via?.via?.model, viaId],
    queryFn: () => api<Record<string, unknown>>(`/models/${via!.via!.model}/${viaId}`),
    enabled: !!via?.via?.model && typeof viaId === 'number',
    staleTime: 30_000,
  });
  if (!field.domain?.length) return '';
  return field.domain
    .map((d) => {
      const v = d.value !== undefined ? d.value : d.via ? related?.[d.via.field] : record?.[d.field];
      return v === undefined || v === null || v === '' ? '' : `&f.${d.target}=${encodeURIComponent(String(v))}`;
    })
    .join('');
}

function Many2One(props: {
  id: string;
  field: FieldMeta;
  value: number | null;
  display?: string;
  readOnly: boolean;
  onChange: (v: unknown, d?: unknown) => void;
  record?: Record<string, unknown>;
}) {
  const { field, value, display, readOnly, onChange } = props;
  const target = useModel(field.relation);
  const filter = useDomainFilter(field, props.record);
  if (readOnly) {
    if (!value) return <span className="ro">—</span>;
    return target ? <Link className="ro" to={`/m/${field.relation}/${value}`}>{display ?? `#${value}`}</Link> : <span className="ro">{display}</span>;
  }
  return (
    <Combobox
      id={props.id}
      relation={field.relation!}
      displayField={target?.displayField ?? 'name'}
      text={value ? (display ?? `#${value}`) : ''}
      filter={filter}
      onPick={(id, name) => onChange(id, name)}
      onClear={value ? () => onChange(null, undefined) : undefined}
      openLink={value && target ? `/m/${field.relation}/${value}` : undefined}
    />
  );
}

export function Combobox(props: {
  id: string;
  relation: string;
  displayField: string;
  text: string;
  exclude?: number[];
  onPick: (id: number, name: string, row: Record<string, unknown>) => void;
  onClear?: () => void;
  openLink?: string;
  placeholder?: string;
  /** eigene Beschriftung der Treffer, z. B. „Nummer – Name“ */
  optionLabel?: (row: Record<string, unknown>) => string;
  /** zusätzliche Listenfilter, z. B. „&f.orderId=12“ */
  filter?: string;
}) {
  const [term, setTerm] = useState<string | null>(null);
  const [cursor, setCursor] = useState(0);
  const listId = useId();
  const open = term !== null;
  const { data, current } = useNameSearch(props.relation, term ?? '', open, props.filter);
  const options = useMemo(
    () => (data?.items ?? []).filter((r) => !props.exclude?.includes(r.id)),
    [data, props.exclude],
  );
  const blurTimer = useRef<number>(undefined);

  useEffect(() => setCursor(0), [term]);

  function pick(i: number) {
    const r = options[i];
    if (!r) return;
    props.onPick(r.id, String(r[props.displayField] ?? `#${r.id}`), r);
    setTerm(null);
  }

  function onKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open) setTerm('');
      setCursor((c) => Math.min(c + 1, options.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setCursor((c) => Math.max(c - 1, 0));
    } else if (e.key === 'Enter' && open) {
      e.preventDefault();
      // solange noch gesucht wird, stehen die alten Treffer da – sonst wählt schnelles Tippen + Enter den falschen Eintrag
      if (current) pick(cursor);
    } else if (e.key === 'Escape') {
      setTerm(null);
    }
  }

  return (
    <div className="combo">
      <input
        id={props.id}
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        autoComplete="off"
        placeholder={props.placeholder ?? 'Suchen …'}
        value={term ?? props.text}
        onFocus={() => {
          // gleich wieder im Feld: Das Schließen vom Verlassen gilt nicht mehr
          clearTimeout(blurTimer.current);
          setTerm('');
        }}
        onChange={(e) => setTerm(e.target.value)}
        onKeyDown={onKey}
        onBlur={() => (blurTimer.current = window.setTimeout(() => setTerm(null), 150))}
      />
      {props.onClear && (
        <button type="button" className="combo-clear" aria-label="Auswahl entfernen" onClick={props.onClear}>
          ×
        </button>
      )}
      {props.openLink && (
        <Link className="combo-open" to={props.openLink} title="Datensatz öffnen" aria-label="Datensatz öffnen">
          ↗
        </Link>
      )}
      {open && (
        <ul className="combo-list" id={listId} role="listbox" onMouseDown={() => clearTimeout(blurTimer.current)}>
          {options.map((r, i) => (
            <li
              key={r.id}
              role="option"
              aria-selected={i === cursor}
              className={i === cursor ? 'cur' : undefined}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(i)}
            >
              {props.optionLabel ? props.optionLabel(r) : String(r[props.displayField] ?? `#${r.id}`)}
            </li>
          ))}
          {data && !options.length && <li className="muted">{current ? 'Keine Treffer' : 'Sucht …'}</li>}
        </ul>
      )}
    </div>
  );
}

/* ───────────── Mehrfachverknüpfung (many2many) als Schlagwörter ───────────── */

function Many2Many(props: {
  id: string;
  field: FieldMeta;
  value: number[];
  display: { id: number; name: string }[];
  readOnly: boolean;
  onChange: (v: unknown, d?: unknown) => void;
}) {
  const { field, value, display, readOnly, onChange } = props;
  const target = useModel(field.relation);
  const names = new Map(display.map((d) => [d.id, d.name]));
  const tags = value.map((id) => ({ id, name: names.get(id) ?? `#${id}` }));
  return (
    <div className="tags">
      {tags.map((t) => (
        <span key={t.id} className="tag">
          {t.name}
          {!readOnly && (
            <button
              type="button"
              aria-label={`${t.name} entfernen`}
              onClick={() => onChange(value.filter((v) => v !== t.id), tags.filter((x) => x.id !== t.id))}
            >
              ×
            </button>
          )}
        </span>
      ))}
      {readOnly && !tags.length && <span className="ro">—</span>}
      {!readOnly && (
        <Combobox
          id={props.id}
          relation={field.relation!}
          displayField={target?.displayField ?? 'name'}
          text=""
          exclude={value}
          placeholder="Hinzufügen …"
          onPick={(id, name) => onChange([...value, id], [...tags, { id, name }])}
        />
      )}
    </div>
  );
}

/* ───────────── Mehrfachauswahl (z. B. Rechte), gruppiert nach "Bereich: Aktion" ───────────── */

function MultiSelect(props: { id: string; field: FieldMeta; value: string[]; readOnly: boolean; onChange: (v: unknown) => void }) {
  const { field, value, readOnly, onChange } = props;
  const groups = new Map<string, [string, string][]>();
  for (const [k, l] of field.options ?? []) {
    const [g, item] = l.includes(': ') ? l.split(': ') : ['', l];
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push([k, item]);
  }
  const toggle = (k: string) => onChange(value.includes(k) ? value.filter((v) => v !== k) : [...value, k]);
  return (
    <div className="multi" id={props.id}>
      {[...groups.entries()].map(([g, opts]) => (
        <div className="multi-row" key={g}>
          {g && <span className="multi-group">{g}</span>}
          <span className="multi-opts">
            {opts.map(([k, l]) => (
              <label key={k} className="multi-opt">
                <input type="checkbox" checked={value.includes(k)} disabled={readOnly} onChange={() => toggle(k)} />
                {l}
              </label>
            ))}
          </span>
        </div>
      ))}
    </div>
  );
}
