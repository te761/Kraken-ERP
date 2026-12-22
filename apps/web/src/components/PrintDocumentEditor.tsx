/**
 * Dokumentvorlage einrichten (Einstellungen › Dokumentvorlagen, Feld „spec“): links Titel, Angaben und Bausteine, rechts die
 * Vorschau mit einem echten Datensatz (POST /print-documents/preview). Prüfung und Druck: apps/api/src/core/printDocument.ts.
 */
import { ArrowDown, ArrowUp, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { api, apiDirect, type FieldMeta, type ModelMeta } from '../api';
import { useMeta } from '../session';
import { type Cond, Conditions, DATES, type Group, recordGroups, TextWithPlaceholders } from './AutomationEditor';
import { Combobox } from './Fields';

interface Common {
  when?: Cond[];
}
type Block = Common &
  (
    | { type: 'heading'; text: string }
    | { type: 'text'; text: string }
    | { type: 'fields'; columns: 1 | 2; hideEmpty: boolean; fields: { field: string; label?: string }[] }
    | { type: 'table'; field: string; columns: { field: string; label?: string; sum?: boolean }[]; conditions?: Cond[]; sort?: string; empty?: string }
    | { type: 'photos'; perRow: number; names: boolean }
    | { type: 'signature'; lines: string[]; captured: boolean }
    | { type: 'space'; mm: number }
    | { type: 'pagebreak' }
  );
type BlockType = Block['type'];
export interface DocumentSpec {
  title?: string;
  fileName?: string;
  recipient?: string;
  info?: { label: string; value: string }[];
  blocks?: Block[];
}

const BLOCKS: [BlockType, string][] = [
  ['heading', 'Überschrift'],
  ['text', 'Text'],
  ['fields', 'Felder'],
  ['table', 'Tabelle'],
  ['photos', 'Fotos'],
  ['signature', 'Unterschrift'],
  ['space', 'Abstand'],
  ['pagebreak', 'Seitenumbruch'],
];
const SORTABLE = ['char', 'text', 'int', 'money', 'decimal', 'minutes', 'bool', 'date', 'datetime', 'selection'];
const NUMERIC = ['money', 'decimal', 'int', 'minutes'];
const NOT_PRINTABLE = ['one2many', 'password', 'secret', 'signature', 'json'];
const printable = (f: FieldMeta) => !f.hidden && !NOT_PRINTABLE.includes(f.type);

function empty(type: BlockType, model: ModelMeta): Block {
  switch (type) {
    case 'fields':
      return { type, columns: 1, hideEmpty: true, fields: [{ field: model.displayField }] };
    case 'table':
      return { type, field: '', columns: [] };
    case 'photos':
      return { type, perRow: 2, names: true };
    case 'signature':
      return { type, lines: ['Ort, Datum', 'Unterschrift'], captured: false };
    case 'space':
      return { type, mm: 10 };
    case 'pagebreak':
      return { type };
    default:
      return { type, text: '' };
  }
}

/** Element um einen Platz verschieben */
function moved<T>(list: T[], i: number, by: number): T[] {
  const next = [...list];
  if (!(i + by in next)) return list;
  [next[i], next[i + by]] = [next[i + by], next[i]];
  return next;
}

export function PrintDocumentEditor(props: { value: DocumentSpec | null | undefined; model: string; name: string; readOnly: boolean; error?: string; onChange: (v: DocumentSpec) => void }) {
  const { data: models = [] } = useMeta();
  const model = models.find((m) => m.name === props.model);
  const spec = props.value ?? {};
  const [error, setError] = useState<string | null>(null);
  const onChange = useRef(props.onChange);
  onChange.current = props.onChange;
  // neu oder Bereich gewechselt: Vorschlag aus dem Formular des Bereichs
  const builtFor = useRef(props.value?.blocks ? props.model : '');
  useEffect(() => {
    if (!props.model || props.readOnly || builtFor.current === props.model) return;
    const wanted = props.model;
    let gone = false;
    setError(null);
    api<DocumentSpec>(`/print-documents/suggest/${wanted}`)
      .then((s) => {
        if (gone) return;
        builtFor.current = wanted;
        onChange.current(s);
      })
      .catch((e) => !gone && setError((e as Error).message));
    return () => {
      gone = true;
    };
  }, [props.model, props.readOnly]);

  if (!props.model) return <p className="muted">Zuerst den Bereich wählen.</p>;
  if (error) return <p className="banner error">{error}</p>;
  if (!model) return <p className="banner error">Diesen Bereich gibt es nicht oder Ihnen fehlen die Rechte.</p>;
  if (!spec.blocks || (builtFor.current !== props.model && !props.readOnly)) return <p className="muted">Lädt …</p>;
  return (
    <div className="pl">
      <div className="pl-side">
        {props.error && (
          <p className="banner error" role="alert">
            {props.error}
          </p>
        )}
        <fieldset className="pl-set" disabled={props.readOnly}>
          <Head model={model} models={models} spec={spec} onChange={(p) => props.onChange({ ...spec, ...p })} />
          <Blocks model={model} models={models} blocks={spec.blocks} onChange={(blocks) => props.onChange({ ...spec, blocks })} />
        </fieldset>
      </div>
      <Preview key={model.name} spec={spec} model={model} name={props.name} />
    </div>
  );
}

const groupsOf = (models: ModelMeta[], model: ModelMeta): Group[] => [...recordGroups(models, model, true), DATES, { label: 'Datensatz', items: [['{{link}}', 'Link zum Datensatz in Kraken']] }];

/* ───────────── Kopf ───────────── */

function Head({ model, models, spec, onChange }: { model: ModelMeta; models: ModelMeta[]; spec: DocumentSpec; onChange: (p: Partial<DocumentSpec>) => void }) {
  const id = useId();
  const groups = groupsOf(models, model);
  const contacts = model.fields.filter((f) => f.type === 'many2one' && f.relation === 'partner' && !f.hidden);
  const info = spec.info ?? [];
  const setInfo = (i: number, p: Partial<{ label: string; value: string }>) => onChange({ info: info.map((x, j) => (j === i ? { ...x, ...p } : x)) });
  return (
    <section className="au-block">
      <h3>Kopf</h3>
      <label className="au-label">
        Titel
        <TextWithPlaceholders value={spec.title ?? ''} onChange={(title) => onChange({ title })} groups={groups} />
      </label>
      <label className="au-label" htmlFor={`${id}-r`}>
        Anschriftfeld
      </label>
      <select id={`${id}-r`} value={spec.recipient ?? ''} onChange={(e) => onChange({ recipient: e.target.value })}>
        <option value="">ohne – der Inhalt beginnt oben</option>
        {model.name === 'partner' && <option value="id">der Kontakt selbst</option>}
        {contacts.map((f) => (
          <option key={f.key} value={f.key}>
            {f.label}
          </option>
        ))}
      </select>
      <span className="au-label">Angaben (leere fallen beim Drucken weg)</span>
      {info.map((x, i) => (
        <div key={i} className="pd-info">
          <input aria-label={`Bezeichnung der Angabe ${i + 1}`} value={x.label} maxLength={40} placeholder="Bezeichnung" onChange={(e) => setInfo(i, { label: e.target.value })} />
          <TextWithPlaceholders value={x.value} onChange={(value) => setInfo(i, { value })} groups={groups} />
          <button type="button" className="icon-btn" aria-label={`Angabe ${x.label || i + 1} entfernen`} onClick={() => onChange({ info: info.filter((_, j) => j !== i) })}>
            <X size={15} />
          </button>
        </div>
      ))}
      {info.length < 10 && (
        <button type="button" className="btn small pd-start" onClick={() => onChange({ info: [...info, { label: '', value: '' }] })}>
          + Angabe
        </button>
      )}
      <details>
        <summary>Dateiname</summary>
        <TextWithPlaceholders value={spec.fileName ?? ''} onChange={(fileName) => onChange({ fileName })} groups={groups} placeholder="leer = Name des Dokuments und des Datensatzes" />
      </details>
    </section>
  );
}

/* ───────────── Bausteine ───────────── */

function Blocks({ model, models, blocks, onChange }: { model: ModelMeta; models: ModelMeta[]; blocks: Block[]; onChange: (b: Block[]) => void }) {
  const label = (t: BlockType) => BLOCKS.find(([k]) => k === t)?.[1] ?? t;
  return (
    <>
      <ol className="pd-blocks">
        {blocks.map((b, i) => {
          const patch = (p: Partial<Block>) => onChange(blocks.map((x, j) => (j === i ? ({ ...x, ...p } as Block) : x)));
          const name = `Baustein ${i + 1} (${label(b.type)})`;
          return (
            <li key={i} className="au-block">
              <h3>
                <span>
                  {i + 1}. {label(b.type)}
                </span>
                <span className="pd-tools">
                  <button type="button" className="icon-btn" aria-label={`${name} nach oben`} disabled={i === 0} onClick={() => onChange(moved(blocks, i, -1))}>
                    <ArrowUp size={15} />
                  </button>
                  <button type="button" className="icon-btn" aria-label={`${name} nach unten`} disabled={i === blocks.length - 1} onClick={() => onChange(moved(blocks, i, 1))}>
                    <ArrowDown size={15} />
                  </button>
                  <button type="button" className="icon-btn" aria-label={`${name} entfernen`} onClick={() => onChange(blocks.filter((_, j) => j !== i))}>
                    <X size={15} />
                  </button>
                </span>
              </h3>
              <BlockBody model={model} models={models} block={b} patch={patch} />
              <details open={!!b.when?.length || undefined}>
                <summary>Nur drucken, wenn …</summary>
                <Conditions model={model} conds={b.when ?? []} onChange={(when) => patch({ when })} />
              </details>
            </li>
          );
        })}
      </ol>
      <div className="au-add" role="group" aria-label="Baustein hinzufügen">
        {BLOCKS.map(([t, l]) => (
          <button key={t} type="button" className="btn small" onClick={() => onChange([...blocks, empty(t, model)])}>
            + {l}
          </button>
        ))}
      </div>
    </>
  );
}

function BlockBody({ model, models, block: b, patch }: { model: ModelMeta; models: ModelMeta[]; block: Block; patch: (p: Partial<Block>) => void }) {
  const groups = groupsOf(models, model);
  switch (b.type) {
    case 'heading':
      return <TextWithPlaceholders value={b.text} onChange={(text) => patch({ text })} groups={groups} />;
    case 'text':
      return (
        <>
          <TextWithPlaceholders multiline value={b.text} onChange={(text) => patch({ text })} groups={groups} />
          <p className="field-help">**fett** und Zeilen mit „- “ als Aufzählung.</p>
        </>
      );
    case 'fields': {
      const options = fieldOptions(models, model);
      return (
        <>
          <Columns items={b.fields} options={options} add="+ Feld …" onChange={(fields) => patch({ fields })} />
          <label className="pl-check">
            <input type="checkbox" checked={b.columns === 2} onChange={(e) => patch({ columns: e.target.checked ? 2 : 1 })} /> zwei nebeneinander
          </label>
          <label className="pl-check">
            <input type="checkbox" checked={b.hideEmpty} onChange={(e) => patch({ hideEmpty: e.target.checked })} /> leere Felder weglassen
          </label>
        </>
      );
    }
    case 'table': {
      const lists = model.fields.filter((f) => f.type === 'one2many' && models.some((m) => m.name === f.relation));
      const field = lists.find((f) => f.key === b.field);
      const target = models.find((m) => m.name === field?.relation);
      if (!lists.length) return <p className="field-help">{model.labelPlural} haben keine Listen. Ein eigenes Feld „Verweis“ in einem anderen Bereich, das hierher zeigt, legt eine an.</p>;
      return (
        <>
          <select
            aria-label="Liste"
            value={b.field}
            onChange={(e) => {
              const f = lists.find((x) => x.key === e.target.value);
              const t = models.find((m) => m.name === f?.relation);
              const cols = (t?.fields ?? []).filter((x) => printable(x) && x.key !== f?.inverse);
              patch({ field: e.target.value, conditions: [], sort: 'id', columns: (cols.some((x) => x.list) ? cols.filter((x) => x.list) : cols).slice(0, 5).map((x) => ({ field: x.key })) });
            }}
          >
            <option value="">– welche Liste? –</option>
            {lists.map((f) => (
              <option key={f.key} value={f.key}>
                {f.label}
              </option>
            ))}
          </select>
          {target && (
            <>
              <Columns
                items={b.columns}
                options={[{ label: target.labelPlural, items: target.fields.filter((f) => printable(f) && f.key !== field?.inverse).map((f) => [f.key, f.label]) }]}
                add="+ Spalte …"
                max={7}
                summable={(k) => NUMERIC.includes(target.fields.find((f) => f.key === k)?.type ?? '')}
                onChange={(columns) => patch({ columns })}
              />
              <label className="au-label">
                Reihenfolge
                <select value={b.sort ?? ''} onChange={(e) => patch({ sort: e.target.value })}>
                  <option value="">wie in der Liste</option>
                  <option value="id">wie angelegt</option>
                  {target.fields
                    .filter((f) => !f.hidden && SORTABLE.includes(f.type))
                    .flatMap((f) => [
                      <option key={f.key} value={f.key}>
                        {f.label} aufsteigend
                      </option>,
                      <option key={`-${f.key}`} value={`-${f.key}`}>
                        {f.label} absteigend
                      </option>,
                    ])}
                </select>
              </label>
              <label className="au-label">
                Text, wenn die Liste leer ist
                <input value={b.empty ?? ''} maxLength={200} placeholder="leer = nichts drucken" onChange={(e) => patch({ empty: e.target.value })} />
              </label>
              <details open={!!b.conditions?.length || undefined}>
                <summary>Nur bestimmte Zeilen</summary>
                <Conditions model={target} conds={b.conditions ?? []} onChange={(conditions) => patch({ conditions })} />
              </details>
            </>
          )}
        </>
      );
    }
    case 'photos':
      return (
        <>
          <p className="field-help">Bilder unter „Fotos und Dateien“ (PNG, JPEG), höchstens 24.</p>
          <label className="au-label">
            Bilder nebeneinander
            <select value={b.perRow} onChange={(e) => patch({ perRow: Number(e.target.value) })}>
              {[1, 2, 3].map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          </label>
          <label className="pl-check">
            <input type="checkbox" checked={b.names} onChange={(e) => patch({ names: e.target.checked })} /> Dateinamen darunter
          </label>
        </>
      );
    case 'signature':
      return (
        <>
          {b.lines.map((l, i) => (
            <div key={i} className="pd-line">
              <input aria-label={`Linie ${i + 1}`} value={l} maxLength={80} onChange={(e) => patch({ lines: b.lines.map((x, j) => (j === i ? e.target.value : x)) })} />
              <button type="button" className="icon-btn" aria-label={`Linie ${i + 1} entfernen`} disabled={b.lines.length === 1} onClick={() => patch({ lines: b.lines.filter((_, j) => j !== i) })}>
                <X size={15} />
              </button>
            </div>
          ))}
          {b.lines.length < 3 && (
            <button type="button" className="btn small pd-start" onClick={() => patch({ lines: [...b.lines, 'Unterschrift'] })}>
              + Linie
            </button>
          )}
          <label className="pl-check">
            <input type="checkbox" checked={b.captured} onChange={(e) => patch({ captured: e.target.checked })} /> in Kraken geleistete Unterschrift über der ersten Linie
          </label>
        </>
      );
    case 'space':
      return (
        <label className="au-label">
          Höhe in mm
          <input type="number" min={1} max={100} value={b.mm || ''} onChange={(e) => patch({ mm: Number(e.target.value) })} />
        </label>
      );
    case 'pagebreak':
      return null;
  }
}

type Options = { label: string; items: [string, string][] }[];

/** Felder des Bereichs und der Verweise (eine Ebene) */
function fieldOptions(models: ModelMeta[], model: ModelMeta): Options {
  const out: Options = [{ label: model.label, items: model.fields.filter(printable).map((f) => [f.key, f.label]) }];
  for (const f of model.fields.filter((x) => x.type === 'many2one' && !x.hidden)) {
    const rel = models.find((m) => m.name === f.relation);
    if (rel) out.push({ label: `${f.label} ›`, items: rel.fields.filter(printable).map((x) => [`${f.key}.${x.key}`, x.label]) });
  }
  return out;
}

interface Column {
  field: string;
  label?: string;
  sum?: boolean;
}

/** Felder bzw. Spalten: eigene Bezeichnung, Reihenfolge, Summe */
function Columns(props: { items: Column[]; options: Options; add: string; max?: number; summable?: (key: string) => boolean; onChange: (c: Column[]) => void }) {
  const { items, options } = props;
  const nameOf = (k: string) => options.flatMap((g) => g.items).find(([x]) => x === k)?.[1] ?? k;
  const patch = (i: number, p: Partial<Column>) => props.onChange(items.map((c, j) => (j === i ? { ...c, ...p } : c)));
  return (
    <>
      <ul className="pd-cols">
        {items.map((c, i) => (
          <li key={c.field}>
            <input aria-label={`Bezeichnung für ${nameOf(c.field)}`} value={c.label ?? ''} placeholder={nameOf(c.field)} maxLength={60} onChange={(e) => patch(i, { label: e.target.value })} />
            {props.summable?.(c.field) && (
              <label className="pl-check">
                <input type="checkbox" checked={!!c.sum} onChange={(e) => patch(i, { sum: e.target.checked })} /> Summe
              </label>
            )}
            <button type="button" className="icon-btn" aria-label={`${nameOf(c.field)} nach oben`} disabled={i === 0} onClick={() => props.onChange(moved(items, i, -1))}>
              <ArrowUp size={15} />
            </button>
            <button type="button" className="icon-btn" aria-label={`${nameOf(c.field)} nach unten`} disabled={i === items.length - 1} onClick={() => props.onChange(moved(items, i, 1))}>
              <ArrowDown size={15} />
            </button>
            <button type="button" className="icon-btn" aria-label={`${nameOf(c.field)} entfernen`} onClick={() => props.onChange(items.filter((_, j) => j !== i))}>
              <X size={15} />
            </button>
          </li>
        ))}
      </ul>
      {(!props.max || items.length < props.max) && (
        <select aria-label={props.add} value="" onChange={(e) => e.target.value && props.onChange([...items, { field: e.target.value }])}>
          <option value="">{props.add}</option>
          {options.map((g) => {
            const free = g.items.filter(([k]) => !items.some((c) => c.field === k));
            return (
              free.length > 0 && (
                <optgroup key={g.label} label={g.label}>
                  {free.map(([k, l]) => (
                    <option key={k} value={k}>
                      {l}
                    </option>
                  ))}
                </optgroup>
              )
            );
          })}
        </select>
      )}
    </>
  );
}

/* ───────────── Vorschau ───────────── */

function Preview({ spec, model, name }: { spec: DocumentSpec; model: ModelMeta; name: string }) {
  const id = useId();
  const [picked, setPicked] = useState<number | null>(null);
  const [shown, setShown] = useState<{ pages: string[]; record: { id: number; name: string } | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const run = useRef(0);
  const body = JSON.stringify({ spec, model: model.name, name, recordId: picked });
  useEffect(() => {
    const mine = ++run.current;
    setBusy(true);
    const t = setTimeout(() => {
      apiDirect<{ pages: string[]; record: { id: number; name: string } | null }>('/print-documents/preview', { method: 'POST', body: JSON.parse(body) })
        .then((r) => {
          if (mine !== run.current) return;
          setShown(r);
          setError(null);
        })
        .catch((e) => mine === run.current && setError((e as Error).message))
        .finally(() => mine === run.current && setBusy(false));
    }, 500);
    return () => {
      clearTimeout(t);
      run.current++;
    };
  }, [body]);
  return (
    <div className="pl-preview" aria-busy={busy}>
      <div className="pd-pick">
        <label htmlFor={id}>Vorschau mit</label>
        <Combobox id={id} relation={model.name} displayField={model.displayField} text={shown?.record?.name ?? ''} onPick={(rid) => setPicked(rid)} />
      </div>
      {error && (
        <p className="banner error" role="alert">
          {error}
        </p>
      )}
      {shown && !shown.record && !error && <p className="muted">Es gibt noch keine {model.labelPlural} – die Vorschau erscheint, sobald ein Datensatz angelegt ist.</p>}
      {shown?.pages.map((p, i) => <img key={i} src={p} alt={`Vorschau, Seite ${i + 1}`} className={busy ? 'busy' : undefined} />)}
    </div>
  );
}
