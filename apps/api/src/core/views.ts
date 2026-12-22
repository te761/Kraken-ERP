/**
 * Formulare und Listen anpassen (wie Odoo Studio), ohne Code – je Bereich eine Zeile in view_settings:
 * - Formular: Abschnitte in Reihenfolge (eigene Bezeichnung, neue Abschnitte) mit ihren Feldern in Reihenfolge; je Feld
 *   ausblenden, Pflichtfeld, „nur zeigen, wenn …“, Vorbelegung beim Anlegen und eigener Hilfetext
 * - Liste: Spalten in Reihenfolge, Standardsortierung
 *
 * Wirkt in /api/meta (Formular, Liste, Positionen), im Stammdatenblatt, als Standardsortierung der Liste und beim Speichern:
 * Pflichtfelder und Vorbelegungen gelten auch für API, Import und Automatisierungen. Ausblenden betrifft nur das Formular –
 * Werte, Liste, Filter und Export bleiben.
 * Felder, die der Aufbau nicht nennt (neue eigene Felder, neue Felder nach einem Update), stehen hinten in ihrem
 * ursprünglichen Abschnitt; Abschnitte, die er nicht nennt, kommen ans Ende.
 * Geladen beim Start, nach jeder Änderung und über LISTEN kraken_custom_fields (wie eigene Felder und Bezeichnungen).
 */
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db, Tx } from '../db/client';
import { viewSettings } from '../db/schema';
import { today } from '../automation/template';
import { UserError } from './errors';
import { isColumnField, matchesCondition, resolveOptions, type FieldDef, type ModelDef } from './model';
import { columns, getModel } from './registry';
import { fieldSchema } from './validation';

type Row = Record<string, unknown>;
export type Cond = Record<string, unknown>;

export interface FieldTweak {
  hidden?: boolean;
  required?: boolean;
  showIf?: Cond;
  default?: unknown;
  help?: string;
}
export interface FormLayout {
  sections?: { key: string; label: string; fields: string[] }[];
  fields?: Record<string, FieldTweak>;
}
export interface ListLayout {
  columns?: string[];
  sort?: string;
}

/* ───────────── Prüfen ───────────── */

const key = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,59}$/, 'Ungültiger Feldname');
const condValue = z.union([
  z.string().max(100),
  z.number(),
  z.boolean(),
  z.null(),
  z.array(z.union([z.string().max(100), z.number(), z.boolean()])).min(1).max(50),
  z.object({ not: z.null() }).strict(),
]);
const tweakSchema = z
  .object({
    hidden: z.boolean().optional(),
    required: z.boolean().optional(),
    showIf: z.record(key, condValue).optional(),
    default: z.unknown().optional(),
    help: z.string().trim().max(300).optional(),
    /** neue Bezeichnung: wird als eigene Bezeichnung (bzw. am eigenen Feld) gespeichert, nicht im Aufbau */
    label: z.string().trim().max(100).optional(),
  })
  .strict();
export const formSchema = z
  .object({
    sections: z
      .array(
        z
          .object({
            key: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,59}$/, 'Ungültiger Abschnitt'),
            label: z.string().trim().max(100),
            fields: z.array(key).max(500),
          })
          .strict(),
      )
      .max(40)
      .optional(),
    fields: z.record(key, tweakSchema).optional(),
  })
  .strict();
export const listSchema = z
  .object({
    columns: z.array(key).max(60).optional(),
    sort: z
      .string()
      .regex(/^-?[A-Za-z_][A-Za-z0-9_]*$/)
      .optional(),
  })
  .strict();

/** Pflichtfeld: nur Felder, in die man etwas eintragen kann (Ja/Nein ist immer gesetzt) */
const REQUIRABLE = ['char', 'text', 'html', 'phone', 'email', 'url', 'int', 'decimal', 'money', 'minutes', 'date', 'datetime', 'selection', 'multiselect', 'many2one', 'many2many'];
/** Vorbelegung: feste Werte; Datum auch „heute“, „heute+7“ */
const DEFAULTABLE = ['char', 'text', 'phone', 'email', 'url', 'int', 'decimal', 'money', 'minutes', 'date', 'selection', 'bool', 'many2one'];
/** Spalten der Liste */
export const listable = (f: FieldDef) => !f.hidden && !['one2many', 'many2many', 'password', 'secret', 'json', 'signature'].includes(f.type);
/** Sortieren geht über echte Spalten und eigene Felder */
export const sortable = (f: FieldDef) => listable(f) && (isColumnField(f) || !!f.custom) && f.type !== 'html';
export const requirable = (f: FieldDef) => REQUIRABLE.includes(f.type) && !f.readonly && !f.restricted && !f.hidden;
export const defaultable = (f: FieldDef) => DEFAULTABLE.includes(f.type) && !f.readonly && !f.restricted && !f.hidden;
const RELATIVE_DAY = /^heute([+-]\d{1,4})?$/;

/** Pflichtfeld ohne Wert in der Datenbank: muss beim Anlegen kommen – also weder ausblenden noch an eine Bedingung knüpfen */
function needsInput(def: ModelDef, k: string, t: FieldTweak | undefined) {
  const f = def.fields[k];
  return !!f.required && !columns(def)[k]?.hasDefault && t?.default === undefined && !f.readonly;
}

/**
 * Aufbau prüfen und bereinigen (leere Angaben weg); Fehler als UserError mit Feld form bzw. list.
 * `lenient`: Unbekanntes still weglassen statt abzulehnen (Vorlagenpaket aus einem anderen Kraken).
 */
export async function checkLayout(
  def: ModelDef,
  formIn: unknown,
  listIn: unknown,
  tx: Tx = db,
  lenient = false,
): Promise<{ form: FormLayout | null; list: ListLayout | null; labels: Record<string, string> }> {
  const fail = (field: 'form' | 'list', message: string): never => {
    throw new UserError(message, 400, { [field]: message });
  };
  const label = (k: string) => `„${def.fields[k]?.label ?? k}“`;
  const usable = (k: string) => !!def.fields[k] && !def.fields[k].hidden;

  let form: FormLayout | null = null;
  const labels: Record<string, string> = {};
  if (formIn !== null && formIn !== undefined) {
    const parsed = formSchema.safeParse(formIn);
    if (!parsed.success) fail('form', `Formular: ${parsed.error.issues[0]?.message ?? 'ungültig'}`);
    const f = structuredClone(parsed.data!) as FormLayout;
    // Abschnitte: eindeutig, Felder höchstens einmal
    const seen = new Set<string>();
    const keys = new Set<string>();
    for (const s of f.sections ?? []) {
      if (keys.has(s.key)) fail('form', `Abschnitt „${s.label || s.key}“ doppelt`);
      keys.add(s.key);
      s.fields = s.fields.filter((k) => {
        if (!usable(k)) return lenient ? false : fail('form', `${k}: kein Feld von ${def.labelPlural}`);
        if (seen.has(k)) return lenient ? false : fail('form', `${label(k)} steht zweimal im Formular`);
        seen.add(k);
        return true;
      });
    }
    const tweaks: Record<string, FieldTweak> = {};
    for (const [k, t] of Object.entries(f.fields ?? {}) as [string, FieldTweak & { label?: string }][]) {
      if (!usable(k)) {
        if (lenient) continue;
        fail('form', `${k}: kein Feld von ${def.labelPlural}`);
      }
      const fd = def.fields[k];
      if (t.label && t.label !== fd.label) labels[k] = t.label;
      const out: FieldTweak = {};
      if (t.help) out.help = t.help;
      if (t.default !== undefined && t.default !== null && t.default !== '') {
        if (!defaultable(fd)) {
          if (!lenient) fail('form', `${label(k)} lässt sich nicht vorbelegen`);
        } else {
          const v = await checkDefault(def, k, t.default, tx);
          if (v === undefined) {
            if (!lenient) fail('form', `Vorbelegung von ${label(k)}: ungültiger Wert`);
          } else out.default = v;
        }
      }
      if (t.hidden) {
        if (needsInput(def, k, out)) {
          if (!lenient) fail('form', `${label(k)} ist ein Pflichtfeld – zum Ausblenden bitte eine Vorbelegung angeben`);
        } else out.hidden = true;
      }
      if (t.required && !fd.required) {
        if (!requirable(fd)) {
          if (!lenient) fail('form', `${label(k)} lässt sich nicht zum Pflichtfeld machen`);
        } else if (out.hidden) {
          if (!lenient) fail('form', `${label(k)} ist ausgeblendet und kann deshalb kein Pflichtfeld sein`);
        } else out.required = true;
      }
      if (t.showIf && Object.keys(t.showIf).length) {
        const cond = checkCond(def, k, t.showIf, lenient, (m) => fail('form', m));
        if (cond && needsInput(def, k, out)) {
          if (!lenient) fail('form', `${label(k)} ist ein Pflichtfeld und muss immer zu sehen sein`);
        } else if (cond) out.showIf = cond;
      }
      if (Object.keys(out).length) tweaks[k] = out;
    }
    form = {};
    if (f.sections?.length) form.sections = f.sections;
    if (Object.keys(tweaks).length) form.fields = tweaks;
    if (!form.sections && !form.fields) form = null;
  }

  let list: ListLayout | null = null;
  if (listIn !== null && listIn !== undefined) {
    const parsed = listSchema.safeParse(listIn);
    if (!parsed.success) fail('list', `Liste: ${parsed.error.issues[0]?.message ?? 'ungültig'}`);
    const l = parsed.data!;
    const seen = new Set<string>();
    const cols = (l.columns ?? []).filter((k) => {
      if (!def.fields[k] || !listable(def.fields[k])) return lenient ? false : fail('list', `${k}: keine Spalte von ${def.labelPlural}`);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    list = {};
    if (l.columns) {
      if (!cols.length) fail('list', 'Bitte mindestens eine Spalte wählen');
      list.columns = cols;
    }
    if (l.sort) {
      const sk = l.sort.replace(/^-/, '');
      if (def.fields[sk] && sortable(def.fields[sk])) list.sort = l.sort;
      else if (!lenient) fail('list', `Nach ${label(sk)} lässt sich nicht sortieren`);
    }
    if (!list.columns && !list.sort) list = null;
  }
  return { form, list, labels };
}

/** Bedingung „nur zeigen, wenn …“: bis zu drei Felder, Werte passend zum Feld */
function checkCond(def: ModelDef, self: string, c: Cond, lenient: boolean, fail: (m: string) => never): Cond | null {
  const out: Cond = {};
  for (const [k, v] of Object.entries(c)) {
    const f = def.fields[k];
    const bad = (m: string) => (lenient ? undefined : fail(m));
    if (!f || f.hidden || k === self) {
      bad(`Bedingung: ${k === self ? 'ein Feld kann nicht von sich selbst abhängen' : `${k} ist kein Feld von ${def.labelPlural}`}`);
      continue;
    }
    const isEmptyCheck = v === null || (typeof v === 'object' && !Array.isArray(v));
    if (!isEmptyCheck) {
      const vals = Array.isArray(v) ? v : [v];
      if (f.type === 'bool' && !vals.every((x) => typeof x === 'boolean')) {
        bad(`Bedingung „${f.label}“: ja oder nein`);
        continue;
      }
      if (f.type === 'selection') {
        const keys = resolveOptions(f).map(([x]) => x);
        if (!vals.every((x) => keys.includes(String(x)))) {
          bad(`Bedingung „${f.label}“: unbekannter Wert`);
          continue;
        }
      }
      if (!['bool', 'selection'].includes(f.type)) {
        bad(`Bedingung „${f.label}“: nur „ist gesetzt“ oder „ist leer“`);
        continue;
      }
    }
    out[k] = v;
  }
  if (Object.keys(out).length > 3) fail('Bedingung: höchstens drei Felder');
  return Object.keys(out).length ? out : null;
}

/** Vorbelegung prüfen und in die gespeicherte Form bringen; undefined = ungültig */
async function checkDefault(def: ModelDef, k: string, v: unknown, tx: Tx): Promise<unknown> {
  const f = def.fields[k];
  if (f.type === 'date' && typeof v === 'string' && RELATIVE_DAY.test(v.trim().toLowerCase())) return v.trim().toLowerCase().replace(/\+0+$|-0+$/, '');
  if (f.type === 'many2one') {
    const id = Number(v);
    const target = getModel(f.relation!);
    if (!Number.isInteger(id) || id <= 0 || !target) return undefined;
    const [hit] = await tx
      .select({ id: columns(target).id })
      .from(target.table)
      .where(eq(columns(target).id, id))
      .limit(1);
    return hit ? id : undefined;
  }
  const r = fieldSchema({ ...f, required: false }).safeParse(v);
  return r.success && r.data !== null ? r.data : undefined;
}

/* ───────────── Laden ───────────── */

const forms = new Map<string, FormLayout>();
const lists = new Map<string, ListLayout>();

export const readViews = (tx: Tx = db) => tx.select({ model: viewSettings.model, form: viewSettings.form, list: viewSettings.list }).from(viewSettings);

export async function loadViews(tx: Tx = db) {
  applyViews(await readViews(tx));
}

export function applyViews(rows: { model: string; form: unknown; list: unknown }[]) {
  forms.clear();
  lists.clear();
  for (const r of rows) {
    if (r.form) forms.set(r.model, r.form as FormLayout);
    if (r.list) lists.set(r.model, r.list as ListLayout);
  }
}

export const formLayout = (model: string) => forms.get(model);
export const listLayout = (model: string) => lists.get(model);

/* ───────────── Anwenden ───────────── */

/** Anpassungen eines Feldes – nur solche, die zum heutigen Feld noch passen (Feld kann sich nach Updates ändern) */
export function tweakOf(def: ModelDef, k: string): FieldTweak {
  const t = forms.get(def.name)?.fields?.[k];
  const f = def.fields[k];
  if (!t || !f) return {};
  return {
    help: t.help,
    hidden: t.hidden && !needsInput(def, k, t) ? true : undefined,
    required: t.required && requirable(f) ? true : undefined,
    showIf: t.showIf && Object.keys(t.showIf).every((c) => def.fields[c]) ? t.showIf : undefined,
    default: t.default !== undefined && defaultable(f) ? t.default : undefined,
  };
}

/**
 * Formular in der angepassten Reihenfolge: Abschnitte und je Feld der Abschnitt. Ohne Anpassung genau wie im Modell
 * (Abschnitte des Modells, Feld ohne Abschnitt = erster Abschnitt).
 */
export function arrange(def: ModelDef): { groups: { key: string; label: string }[]; order: string[]; groupOf: Map<string, string> } {
  const baseGroups = def.groups?.length ? def.groups : [];
  const keys = Object.keys(def.fields);
  const layout = forms.get(def.name);
  if (!layout?.sections?.length) return { groups: baseGroups, order: keys, groupOf: new Map(keys.flatMap((k) => (def.fields[k].group ? [[k, def.fields[k].group!]] : []))) };
  const groups = baseGroups.length ? baseGroups : [{ key: 'main', label: '' }];
  const first = groups[0].key;
  const sections = layout.sections.map((s) => ({ key: s.key, label: s.label, fields: [] as string[] }));
  const placed = new Set<string>();
  for (const s of layout.sections) {
    const out = sections.find((x) => x.key === s.key)!;
    for (const k of s.fields) {
      if (!def.fields[k] || def.fields[k].hidden || placed.has(k)) continue;
      out.fields.push(k);
      placed.add(k);
    }
  }
  for (const g of groups) if (!sections.some((s) => s.key === g.key)) sections.push({ key: g.key, label: g.label, fields: [] });
  const rest: string[] = [];
  for (const k of keys) {
    if (placed.has(k)) continue;
    const home = sections.find((s) => s.key === (def.fields[k].group ?? first));
    if (home) home.fields.push(k);
    else rest.push(k);
  }
  const groupOf = new Map<string, string>();
  for (const s of sections) for (const k of s.fields) groupOf.set(k, s.key);
  for (const k of rest) if (def.fields[k].group) groupOf.set(k, def.fields[k].group!);
  return { groups: sections.map(({ key: k, label }) => ({ key: k, label })), order: [...sections.flatMap((s) => s.fields), ...rest], groupOf };
}

/** Modell mit dem angepassten Formular (Stammdatenblatt): Reihenfolge, Abschnitte, ausgeblendet bzw. Bedingung nicht erfüllt */
export function laidOut(def: ModelDef, row: Row): ModelDef {
  if (!forms.has(def.name)) return def;
  const { groups, order, groupOf } = arrange(def);
  const fields: Record<string, FieldDef> = {};
  for (const k of order) {
    const f = def.fields[k];
    const t = tweakOf(def, k);
    fields[k] = { ...f, group: groupOf.get(k) ?? f.group, hidden: !!f.hidden || !!t.hidden || (t.showIf ? !matchesCondition(t.showIf, row) : false) };
  }
  return { ...def, groups, fields };
}

/** Spalten der Liste in Reihenfolge: angepasst oder die Felder mit „list“ im Modell */
export function listColumns(def: ModelDef): string[] {
  const cols = lists.get(def.name)?.columns?.filter((k) => def.fields[k] && listable(def.fields[k]));
  return cols?.length ? cols : Object.keys(def.fields).filter((k) => def.fields[k].list && listable(def.fields[k]));
}

/** Standardsortierung der Liste (ohne Angabe in der Adresse) */
export function listSort(def: ModelDef): string | undefined {
  const s = lists.get(def.name)?.sort;
  const k = s?.replace(/^-/, '');
  return s && k && def.fields[k] && sortable(def.fields[k]) ? s : undefined;
}

/** Datumsangabe der Vorbelegung auflösen („heute+7“ → JJJJ-MM-TT) */
export function resolveDefault(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const m = RELATIVE_DAY.exec(v);
  return m ? today(Number(m[1] ?? 0)) : v;
}

/** Beim Anlegen: Vorbelegungen für Felder, die nicht mitkommen (gilt auch für API, Import und Automatisierungen) */
export function withDefaults(def: ModelDef, input: unknown): unknown {
  const tweaks = forms.get(def.name)?.fields;
  if (!tweaks || !input || typeof input !== 'object' || Array.isArray(input)) return input;
  const out = { ...(input as Row) };
  for (const k of Object.keys(tweaks)) {
    const d = tweakOf(def, k).default;
    if (d !== undefined && out[k] === undefined) out[k] = resolveDefault(d);
  }
  return out;
}

const empty = (v: unknown) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && !v.length);

/**
 * Zusätzliche Pflichtfelder: beim Anlegen alle sichtbaren, beim Ändern die mitgeschickten (wie Pflichtfelder des Modells –
 * ältere Datensätze ohne Wert bleiben bearbeitbar). Unsichtbar wegen einer Bedingung = keine Pflicht.
 */
export function checkRequired(def: ModelDef, data: Row, old?: Row) {
  const tweaks = forms.get(def.name)?.fields;
  if (!tweaks) return;
  const row = { ...(old ?? {}), ...data };
  const errors: Record<string, string> = {};
  for (const k of Object.keys(tweaks)) {
    const t = tweakOf(def, k);
    if (!t.required) continue;
    if (old && !(k in data)) continue;
    if (!matchesCondition(def.fields[k].showIf, row) || !matchesCondition(t.showIf, row)) continue;
    if (empty(row[k])) errors[k] = 'Pflichtfeld';
  }
  if (Object.keys(errors).length) throw new UserError('Bitte die markierten Felder prüfen', 400, errors);
}

/** Paket-Export: Vorbelegung eines Verweises als Name (Nummern gibt es im anderen Kraken nicht) */
export async function exportLayout(def: ModelDef, form: FormLayout | null): Promise<FormLayout | null> {
  if (!form?.fields) return form;
  const out = structuredClone(form);
  for (const [k, t] of Object.entries(out.fields!)) {
    const f = def.fields[k];
    if (f?.type !== 'many2one' || t.default === undefined) continue;
    const target = getModel(f.relation!);
    if (!target) continue;
    const [hit] = await db
      .select({ name: sql<string>`${columns(target)[target.displayField]}::text` })
      .from(target.table)
      .where(eq(columns(target).id, Number(t.default)));
    if (hit?.name) t.default = { name: hit.name };
    else delete t.default;
  }
  return out;
}

/** Paket-Import: Vorbelegung { name } wieder als Nummer; gibt es den Namen nicht, entfällt die Vorbelegung */
export async function importLayout(def: ModelDef, form: unknown, tx: Tx): Promise<unknown> {
  const fields = (form as FormLayout | null)?.fields;
  if (!fields) return form;
  for (const [k, t] of Object.entries(fields)) {
    const d = t.default as { name?: unknown } | undefined;
    if (!d || typeof d !== 'object' || typeof d.name !== 'string') continue;
    const f = def.fields[k];
    const target = f?.type === 'many2one' ? getModel(f.relation!) : undefined;
    const hits = target
      ? await tx
          .select({ id: columns(target).id })
          .from(target.table)
          .where(sql`lower(${columns(target)[target.displayField]}::text) = lower(${d.name})`)
          .limit(2)
      : [];
    if (hits.length === 1) t.default = hits[0].id;
    else delete t.default;
  }
  return form;
}
