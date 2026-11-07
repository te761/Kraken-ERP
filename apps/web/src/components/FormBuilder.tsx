import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import { api, fileToUpload, fileUrl } from '../api';
import { toLocalInput, fromLocalInput } from '../format';
import { SignatureInput } from './Signature';
import { Combobox } from './Fields';
import { useModel } from '../session';

/* ───────────── Aufbau einer Vorlage (wie im Server: forms/schema.ts) ───────────── */

export type FormFieldType = 'text' | 'textarea' | 'number' | 'int' | 'date' | 'datetime' | 'bool' | 'select' | 'check' | 'photo' | 'signature';

export interface FormField {
  key: string;
  label: string;
  type: FormFieldType;
  required?: boolean;
  options?: string[];
  issueOptions?: string[];
  unit?: string;
  help?: string;
  /** Leistung fürs Aufmaß: Interne Referenz des Produkts */
  productCode?: string;
  /** liefert die Kundenreferenz (Belegnummer) fürs Aufmaß */
  voucher?: boolean;
  /** Vorbelegen aus der Aufgabe (Feldnamen mit Leerzeichen) */
  prefill?: string;
}

const SERVICE_TYPES: FormFieldType[] = ['bool', 'number', 'int'];

export interface FormSchema {
  sections: { key: string; title: string; fields: FormField[] }[];
}

const CHECKS: [string, string][] = [
  ['io', 'i.O.'],
  ['nio', 'n.i.O.'],
  ['na', 'entfällt'],
];

export function useFormSchema(templateId: unknown, version: unknown) {
  return useQuery({
    queryKey: ['form-schema', templateId, version ?? 'current'],
    queryFn: () => api<{ name: string; schema: FormSchema; version: number }>(`/forms/schema/${templateId}${version ? `?version=${version}` : ''}`),
    enabled: typeof templateId === 'number',
    staleTime: 5 * 60_000,
  });
}

/* ───────────── Formular ausfüllen ───────────── */

/**
 * Inhalt eines Außendienst-Formulars, gebaut aus der Vorlage. Mobil zuerst: große Tipp-Flächen,
 * Prüfpunkte als i.O./n.i.O./entfällt-Knöpfe, Fotos direkt aus der Kamera, Unterschrift mit dem Finger.
 */
export function FormDataInput(props: {
  record: Record<string, unknown>;
  value: Record<string, unknown> | undefined;
  readOnly: boolean;
  errors: Record<string, string>;
  onChange: (v: Record<string, unknown>) => void;
}) {
  const { record, readOnly, errors } = props;
  const value = props.value ?? {};
  const { data, error } = useFormSchema(record.templateId, record.id ? record.templateVersion : undefined);
  if (typeof record.templateId !== 'number') return <p className="muted">Bitte zuerst die Vorlage wählen.</p>;
  if (error) return <p className="banner error">{(error as Error).message}</p>;
  if (!data) return <p className="muted">Lädt …</p>;
  const set = (key: string, v: unknown) => props.onChange({ ...value, [key]: v });
  const total = data.schema.sections.flatMap((s) => s.fields).filter((f) => f.required).length;
  const filled = data.schema.sections.flatMap((s) => s.fields).filter((f) => f.required && !isEmpty(value[f.key])).length;

  return (
    <div className="fd">
      {!readOnly && total > 0 && (
        <div className="fd-progress" role="status">
          <span>
            Pflichtangaben: {filled} von {total}
          </span>
          <span className="fd-bar" aria-hidden>
            <span style={{ width: `${Math.round((filled / total) * 100)}%` }} />
          </span>
        </div>
      )}
      {data.schema.sections.map((s) => (
        <section key={s.key} className="fd-section">
          <h3>{s.title}</h3>
          {s.fields.map((f) => (
            <FormDataField
              key={f.key}
              field={f}
              value={value[f.key]}
              readOnly={readOnly}
              error={errors[`data.${f.key}`]}
              recordId={typeof record.id === 'number' ? record.id : null}
              onChange={(v) => set(f.key, v)}
            />
          ))}
        </section>
      ))}
    </div>
  );
}

function isEmpty(v: unknown) {
  return v === undefined || v === null || v === '' || v === false || (Array.isArray(v) && !v.length);
}

function FormDataField(props: { field: FormField; value: unknown; readOnly: boolean; error?: string; recordId: number | null; onChange: (v: unknown) => void }) {
  const { field: f, value, readOnly, onChange } = props;
  const id = useId();
  const str = value === undefined || value === null ? '' : String(value);
  const issue = (f.type === 'check' && value === 'nio') || (f.type === 'select' && f.issueOptions?.includes(str));
  let input: React.ReactNode;
  switch (f.type) {
    case 'bool':
      input = (
        <label className="fd-bool">
          <input id={id} type="checkbox" checked={!!value} disabled={readOnly} onChange={(e) => onChange(e.target.checked)} />
          <span>{f.label}</span>
        </label>
      );
      break;
    case 'check':
    case 'select': {
      const opts: [string, string][] = f.type === 'check' ? CHECKS : (f.options ?? []).map((o) => [o, o]);
      input =
        opts.length <= 4 || f.type === 'check' ? (
          <div className="fd-seg" role="radiogroup" aria-labelledby={`${id}-l`}>
            {opts.map(([k, l]) => (
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={value === k}
                disabled={readOnly}
                className={`${value === k ? 'on' : ''}${k === 'nio' || f.issueOptions?.includes(k) ? ' bad' : ''}${k === 'io' ? ' good' : ''}`}
                onClick={() => onChange(value === k ? null : k)}
              >
                {l}
              </button>
            ))}
          </div>
        ) : (
          <select id={id} value={str} disabled={readOnly} onChange={(e) => onChange(e.target.value || null)}>
            <option value="">—</option>
            {opts.map(([k, l]) => (
              <option key={k} value={k}>{l}</option>
            ))}
          </select>
        );
      break;
    }
    case 'textarea':
      input = <textarea id={id} rows={3} value={str} readOnly={readOnly} onChange={(e) => onChange(e.target.value)} />;
      break;
    case 'number':
    case 'int':
      input = (
        <span className="fd-unit">
          <input
            id={id}
            inputMode={f.type === 'int' ? 'numeric' : 'decimal'}
            className="num"
            value={str.replace('.', ',')}
            readOnly={readOnly}
            onChange={(e) => {
              const t = e.target.value.replace(',', '.').trim();
              if (t === '') return onChange(null);
              const n = Number(t);
              onChange(Number.isFinite(n) ? (f.type === 'int' ? Math.trunc(n) : n) : t);
            }}
          />
          {f.unit && <span>{f.unit}</span>}
        </span>
      );
      break;
    case 'date':
      input = <input id={id} type="date" value={str} readOnly={readOnly} onChange={(e) => onChange(e.target.value || null)} />;
      break;
    case 'datetime':
      input = <input id={id} type="datetime-local" value={toLocalInput(value)} readOnly={readOnly} onChange={(e) => onChange(fromLocalInput(e.target.value))} />;
      break;
    case 'signature':
      input = readOnly || typeof value === 'string' ? (
        <div className="fd-sig">
          {typeof value === 'string' ? <img src={value} alt={`Unterschrift: ${f.label}`} /> : <span className="muted">—</span>}
          {!readOnly && typeof value === 'string' && (
            <button type="button" className="btn small" onClick={() => onChange(null)}>
              Neu unterschreiben
            </button>
          )}
        </div>
      ) : (
        <SignatureInput id={id} onChange={(v) => v && onChange(v)} />
      );
      break;
    case 'photo':
      input = <FormPhotos ids={Array.isArray(value) ? (value as number[]) : []} recordId={props.recordId} readOnly={readOnly} onChange={onChange} />;
      break;
    default:
      input = <input id={id} value={str} readOnly={readOnly} onChange={(e) => onChange(e.target.value)} />;
  }
  return (
    <div className={`fd-field${props.error ? ' invalid' : ''}${issue ? ' issue' : ''}${f.type === 'bool' ? ' bool' : ''}`}>
      {f.type !== 'bool' && (
        <label id={`${id}-l`} htmlFor={id} className={f.required && !readOnly ? 'req' : undefined}>
          {f.label}
        </label>
      )}
      {input}
      {props.error ? <p className="field-error" role="alert">{props.error}</p> : f.help && !readOnly && <p className="field-help">{f.help}</p>}
    </div>
  );
}

/** Fotos eines Formularfelds: Anhänge des Formulars, im Feld als Liste der IDs gemerkt */
function FormPhotos(props: { ids: number[]; recordId: number | null; readOnly: boolean; onChange: (v: number[]) => void }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  if (!props.recordId) return <p className="muted">Fotos nach dem ersten Speichern.</p>;
  async function add(files: FileList | null) {
    if (!files?.length) return;
    setBusy(true);
    setErr('');
    try {
      const ids = [...props.ids];
      for (const file of Array.from(files)) {
        const r = await api<{ id: number }>(`/models/form_entry/${props.recordId}/attachments`, { method: 'POST', body: await fileToUpload(file) });
        ids.push(r.id);
      }
      props.onChange(ids);
      qc.invalidateQueries({ queryKey: ['attachments', 'form_entry', props.recordId] });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="fd-photos">
      {props.ids.map((id) => (
        <Thumb key={id} id={id} onRemove={props.readOnly ? undefined : () => props.onChange(props.ids.filter((x) => x !== id))} />
      ))}
      {!props.readOnly && (
        <label className="btn small">
          {busy ? 'Lädt hoch …' : 'Foto aufnehmen'}
          <input type="file" accept="image/*" capture="environment" multiple hidden onChange={(e) => add(e.target.files)} />
        </label>
      )}
      {err && <p className="field-error">{err}</p>}
    </div>
  );
}

function Thumb({ id, onRemove }: { id: number; onRemove?: () => void }) {
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    let url: string | undefined;
    fileUrl(`/attachments/${id}`)
      .then((u) => setSrc((url = u)))
      .catch(() => undefined);
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [id]);
  return (
    <span className="fd-thumb">
      {src ? <img src={src} alt="Foto" /> : <span className="muted">…</span>}
      {onRemove && (
        <button type="button" aria-label="Foto entfernen" onClick={onRemove}>
          ×
        </button>
      )}
    </span>
  );
}

/* ───────────── Vorlage bauen ───────────── */

const TYPES: [FormFieldType, string][] = [
  ['text', 'Text'],
  ['textarea', 'Text mehrzeilig'],
  ['number', 'Zahl'],
  ['int', 'Ganze Zahl'],
  ['date', 'Datum'],
  ['datetime', 'Datum + Uhrzeit'],
  ['bool', 'Häkchen'],
  ['select', 'Auswahl'],
  ['check', 'Prüfpunkt i.O./n.i.O.'],
  ['photo', 'Foto'],
  ['signature', 'Unterschrift'],
];

const slug = (s: string) =>
  (s
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]+(.)?/g, (_, c: string | undefined) => (c ? c.toUpperCase() : ''))
    .replace(/^[^a-z]+/, '') || 'feld').slice(0, 40);

/** Baukasten: Abschnitte und Felder anlegen, sortieren, ändern. Kürzel entstehen aus der Beschriftung. */
export function FormSchemaEditor(props: { value: FormSchema | undefined; readOnly: boolean; error?: string; onChange: (v: FormSchema) => void }) {
  const schema: FormSchema = props.value?.sections ? props.value : { sections: [] };
  const [open, setOpen] = useState<string | null>(null);
  const setSections = (sections: FormSchema['sections']) => props.onChange({ sections });
  const keys = new Set(schema.sections.flatMap((s) => s.fields.map((f) => f.key)));
  const uniqueKey = (base: string) => {
    let k = slug(base);
    let i = 2;
    while (keys.has(k)) k = `${slug(base)}${i++}`;
    return k;
  };
  const move = <T,>(arr: T[], i: number, d: number) => {
    const a = [...arr];
    const j = i + d;
    if (j < 0 || j >= a.length) return a;
    [a[i], a[j]] = [a[j], a[i]];
    return a;
  };

  if (props.readOnly) {
    return (
      <div className="fb">
        {schema.sections.map((s) => (
          <div key={s.key} className="fb-section">
            <h3>{s.title}</h3>
            <ul className="fb-ro">
              {s.fields.map((f) => (
                <li key={f.key}>
                  {f.label}{' '}
                  <span className="muted">
                    – {TYPES.find(([t]) => t === f.type)?.[1]}
                    {f.required ? ', Pflicht' : ''}
                    {f.voucher ? ', Kundenreferenz' : ''}
                  </span>
                  {f.productCode && <span className="fb-badge">Leistung {f.productCode}</span>}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="fb">
      {props.error && <p className="field-error" role="alert">{props.error}</p>}
      {schema.sections.map((s, si) => (
        <div key={s.key} className="fb-section">
          <div className="fb-section-head">
            <input aria-label="Abschnitt" className="fb-title" value={s.title} onChange={(e) => setSections(schema.sections.map((x, i) => (i === si ? { ...x, title: e.target.value } : x)))} />
            <span className="fb-tools">
              <button type="button" className="btn small" aria-label="Abschnitt nach oben" onClick={() => setSections(move(schema.sections, si, -1))}>↑</button>
              <button type="button" className="btn small" aria-label="Abschnitt nach unten" onClick={() => setSections(move(schema.sections, si, 1))}>↓</button>
              <button
                type="button"
                className="btn small danger"
                onClick={() => (!s.fields.length || confirm(`Abschnitt „${s.title}“ mit ${s.fields.length} Feldern entfernen?`)) && setSections(schema.sections.filter((_, i) => i !== si))}
              >
                Entfernen
              </button>
            </span>
          </div>
          <ul className="fb-fields">
            {s.fields.map((f, fi) => {
              const setField = (patch: Partial<FormField>) =>
                setSections(schema.sections.map((x, i) => (i === si ? { ...x, fields: x.fields.map((y, j) => (j === fi ? { ...y, ...patch } : y)) } : x)));
              const id = `${s.key}.${f.key}`;
              return (
                <li key={f.key} className="fb-field">
                  <div className="fb-row">
                    <input aria-label="Beschriftung" value={f.label} onChange={(e) => setField({ label: e.target.value })} />
                    <select aria-label="Art" value={f.type} onChange={(e) => {
                        const type = e.target.value as FormFieldType;
                        setField({
                          type,
                          ...(type === 'select' && !f.options ? { options: ['Ja', 'Nein'] } : {}),
                          ...(SERVICE_TYPES.includes(type) ? {} : { productCode: undefined }),
                          ...(type === 'text' ? {} : { voucher: undefined }),
                        });
                      }}
                    >
                      {TYPES.map(([t, l]) => (
                        <option key={t} value={t}>{l}</option>
                      ))}
                    </select>
                    <label className="fb-req">
                      <input type="checkbox" checked={!!f.required} onChange={(e) => setField({ required: e.target.checked || undefined })} /> Pflicht
                    </label>
                    {SERVICE_TYPES.includes(f.type) && f.productCode && (
                      <button type="button" className="fb-badge" title="Wird als Leistung ins Aufmaß übernommen" onClick={() => setOpen(id)}>
                        Leistung {f.productCode}
                      </button>
                    )}
                    {f.type === 'text' && f.voucher && <span className="fb-badge">Kundenreferenz</span>}
                    <span className="fb-tools">
                      <button type="button" className="btn small" aria-label="Feld nach oben" onClick={() => setSections(schema.sections.map((x, i) => (i === si ? { ...x, fields: move(x.fields, fi, -1) } : x)))}>↑</button>
                      <button type="button" className="btn small" aria-label="Feld nach unten" onClick={() => setSections(schema.sections.map((x, i) => (i === si ? { ...x, fields: move(x.fields, fi, 1) } : x)))}>↓</button>
                      <button type="button" className="btn small" aria-expanded={open === id} onClick={() => setOpen(open === id ? null : id)}>Mehr</button>
                      <button type="button" className="btn small danger" aria-label={`Feld ${f.label} entfernen`} onClick={() => setSections(schema.sections.map((x, i) => (i === si ? { ...x, fields: x.fields.filter((_, j) => j !== fi) } : x)))}>×</button>
                    </span>
                  </div>
                  {f.type === 'select' && (
                    <label className="fb-opts">
                      Auswahlwerte (je Zeile einer)
                      <textarea rows={Math.min(6, (f.options?.length ?? 2) + 1)} value={(f.options ?? []).join('\n')} onChange={(e) => setField({ options: e.target.value.split('\n').map((x) => x.trim()).filter(Boolean) })} />
                    </label>
                  )}
                  {open === id && (
                    <div className="fb-more">
                      <label>Hinweis<input value={f.help ?? ''} onChange={(e) => setField({ help: e.target.value || undefined })} /></label>
                      {(f.type === 'number' || f.type === 'int') && <label>Einheit<input value={f.unit ?? ''} onChange={(e) => setField({ unit: e.target.value || undefined })} /></label>}
                      {f.type === 'select' && (
                        <label>Gilt als Mangel (je Zeile)<textarea rows={2} value={(f.issueOptions ?? []).join('\n')} onChange={(e) => setField({ issueOptions: e.target.value.split('\n').map((x) => x.trim()).filter(Boolean) })} /></label>
                      )}
                      {SERVICE_TYPES.includes(f.type) && <ServicePicker field={f} onChange={(productCode) => setField({ productCode })} />}
                      {f.type === 'text' && (
                        <label className="fb-check">
                          <input
                            type="checkbox"
                            checked={!!f.voucher}
                            onChange={(e) =>
                              setSections(
                                schema.sections.map((x, i) => ({
                                  ...x,
                                  fields: x.fields.map((y, j) => (i === si && j === fi ? { ...y, voucher: e.target.checked || undefined } : e.target.checked ? { ...y, voucher: undefined } : y)),
                                })),
                              )
                            }
                          />{' '}
                          Liefert die Kundenreferenz fürs Aufmaß
                        </label>
                      )}
                      {['text', 'textarea', 'date', 'number', 'int'].includes(f.type) && <PrefillPicker value={f.prefill} onChange={(prefill) => setField({ prefill })} />}
                      <span className="muted">Kürzel: {f.key}</span>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          <button
            type="button"
            className="btn small"
            onClick={() => setSections(schema.sections.map((x, i) => (i === si ? { ...x, fields: [...x.fields, { key: uniqueKey(`feld ${keys.size + 1}`), label: 'Neues Feld', type: 'text' }] } : x)))}
          >
            Feld hinzufügen
          </button>
        </div>
      ))}
      <button
        type="button"
        className="btn"
        onClick={() => {
          let k = `abschnitt${schema.sections.length + 1}`;
          while (schema.sections.some((s) => s.key === k)) k += 'x';
          setSections([...schema.sections, { key: k, title: 'Neuer Abschnitt', fields: [] }]);
        }}
      >
        Abschnitt hinzufügen
      </button>
    </div>
  );
}

/** Leistung fürs Aufmaß wählen: gespeichert wird die Interne Referenz, damit die Kopplung einen Produktimport übersteht */
function ServicePicker(props: { field: FormField; onChange: (code: string | undefined) => void }) {
  const id = useId();
  const code = props.field.productCode;
  const { data } = useQuery({
    queryKey: ['product-by-code', code],
    queryFn: () => api<{ items: { id: number; name: string }[] }>(`/models/product?limit=1&f.defaultCode=${encodeURIComponent(code!)}`),
    enabled: !!code,
    staleTime: 60_000,
  });
  const product = data?.items[0];
  const [error, setError] = useState('');
  return (
    <div className="fb-service">
      <label htmlFor={id}>Als Leistung ins Aufmaß</label>
      <Combobox
        id={id}
        relation="product"
        displayField="name"
        placeholder="Produkt suchen …"
        text={code ? (product ? `${code} – ${product.name}` : code) : ''}
        optionLabel={(r) => (r.defaultCode ? `${String(r.defaultCode)} – ${String(r.name)}` : `${String(r.name)} (ohne Interne Referenz)`)}
        onPick={(_id, name, row) => {
          if (!row.defaultCode) return setError(`„${name}“ hat keine Interne Referenz – bitte zuerst im Produkt eintragen`);
          setError('');
          props.onChange(String(row.defaultCode));
        }}
        onClear={code ? () => props.onChange(undefined) : undefined}
      />
      {error ? (
        <p className="field-error" role="alert">{error}</p>
      ) : code && data && !product ? (
        <p className="field-help">Noch kein Produkt mit der Internen Referenz {code} – die Position kommt ohne Preis ins Aufmaß.</p>
      ) : (
        <p className="field-help">{props.field.type === 'bool' ? 'Angekreuzt = Menge 1.' : 'Die eingetragene Zahl ist die Menge.'} Abgeschlossene Formulare kommen mit „Leistungen übernehmen“ ins Aufmaß.</p>
      )}
    </div>
  );
}

/** Vorbelegen aus der Aufgabe: Feld der Aufgabe (auch eigene Felder) oder Kombination wie „PLZ und Ort“ */
function PrefillPicker({ value, onChange }: { value?: string; onChange: (v: string | undefined) => void }) {
  const task = useModel('task');
  const options: [string, string][] = [
    ['siteZip siteCity', 'PLZ und Ort des Einsatzorts'],
    ...((task?.fields ?? [])
      .filter((f) => ['char', 'text', 'date', 'int', 'decimal', 'email', 'phone'].includes(f.type))
      .map((f) => [f.key, f.label] as [string, string])),
  ];
  return (
    <label>
      Vorbelegen aus der Aufgabe
      <select value={value ?? ''} onChange={(e) => onChange(e.target.value || undefined)}>
        <option value="">– nicht vorbelegen –</option>
        {options.map(([k, l]) => (
          <option key={k} value={k}>
            {l}
          </option>
        ))}
        {value && !options.some(([k]) => k === value) && <option value={value}>{value}</option>}
      </select>
    </label>
  );
}
