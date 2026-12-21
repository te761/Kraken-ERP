/**
 * Platzhalter in Texten und Werten der Automatisierungen.
 *
 *  {{feld}}              Feld des Datensatzes – im Text lesbar (Datum 16.11.2026, Betrag 1.234,50 €, Verweis mit Namen,
 *                        Auswahl mit Bezeichnung), als ganzer Wert eines Feldes roh (Nummer, 2026-11-16 …)
 *  {{verweis.feld}}      Feld des verknüpften Datensatzes, z. B. {{partnerId.email}}
 *  {{heute}} {{heute+7}} {{heute-3}} {{jetzt}}
 *  {{link}}              Adresse des Datensatzes in Kraken (APP_URL)
 *  {{anzahl}} {{liste}} {{gruppe}}         Zeitplan als Zusammenfassung bzw. gruppiert ({{gruppe.id}}: Nummer bzw. Schlüssel)
 *  {{eingang.feld}}      Feld des Webformulars
 *  {{neu.feld}}          Feld des zuvor angelegten Datensatzes
 *  {{gefunden.anzahl}} {{gefunden.liste}} {{gefunden.feld}}  Ergebnis von „Datensätze suchen“ (Feld: erster Treffer)
 *  Format nach einem senkrechten Strich: {{faelligAm|datum}}, {{summe|betrag}}
 */
import type { FieldDef, ModelDef } from '../core/model';
import { resolveOptions } from '../core/model';

type Row = Record<string, unknown>;

const PATTERN = /\{\{\s*([\w.+-]+)\s*(?:\|\s*(\w+)\s*)?\}\}/g;

/** Platzhalter eines Textes (für Prüfung und Vorab-Laden verknüpfter Datensätze) */
export function placeholders(text: string | null | undefined): { path: string; format?: string }[] {
  const out: { path: string; format?: string }[] = [];
  for (const m of String(text ?? '').matchAll(PATTERN)) out.push({ path: m[1], format: m[2] });
  return out;
}

export interface ListContext {
  def: ModelDef;
  rows: Row[];
  /** Zeile je Datensatz; leer = Anzeigename */
  line: string;
}

export interface TemplateContext {
  def?: ModelDef;
  record?: Row | null;
  /** verknüpfte Datensätze für {{verweis.feld}}: Feldname → Datensatz (vorab geladen) */
  related?: Map<string, { def: ModelDef; row: Row | null }>;
  input?: Record<string, string>;
  created?: { def: ModelDef; row: Row } | null;
  found?: ListContext | null;
  list?: ListContext | null;
  group?: { label: string; value?: unknown } | null;
  appUrl?: string;
}

const BERLIN = 'Europe/Berlin';
const WD = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];

/** Heutiges Datum in deutscher Zeit, verschoben um Tage: JJJJ-MM-TT */
export function today(offsetDays = 0, now = new Date()): string {
  const [y, m, d] = now.toLocaleDateString('sv-SE', { timeZone: BERLIN }).split('-').map(Number);
  const x = new Date(Date.UTC(y, m - 1, d + offsetDays));
  return x.toISOString().slice(0, 10);
}

const deDate = (iso: string) => iso.slice(0, 10).split('-').reverse().join('.');

function deDateTime(v: Date | string): string {
  const d = v instanceof Date ? v : new Date(v);
  if (isNaN(d.getTime())) return String(v);
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('de-DE', { timeZone: BERLIN, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  const wd = WD[new Date(d.toLocaleString('en-US', { timeZone: BERLIN })).getDay()];
  return `${wd} ${p.day}.${p.month}.${p.year} ${p.hour}:${p.minute}`;
}

const money = (v: unknown) => new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }).format(Number(v));

/** Wert eines Feldes lesbar */
export function readable(f: FieldDef | undefined, value: unknown, display?: unknown): string {
  if (value === null || value === undefined || value === '') return '';
  if (!f) return value instanceof Date ? deDateTime(value) : typeof value === 'object' ? '' : String(value);
  switch (f.type) {
    case 'date':
      return typeof value === 'string' ? deDate(value) : String(value);
    case 'datetime':
      return deDateTime(value as Date | string);
    case 'money':
      return isNaN(Number(value)) ? String(value) : money(value);
    case 'decimal':
      return isNaN(Number(value)) ? String(value) : new Intl.NumberFormat('de-DE', { maximumFractionDigits: f.digits ?? 2 }).format(Number(value));
    case 'minutes': {
      const n = Number(value);
      return `${n < 0 ? '-' : ''}${Math.floor(Math.abs(n) / 60)}:${String(Math.abs(n) % 60).padStart(2, '0')}`;
    }
    case 'bool':
      return value ? 'ja' : 'nein';
    case 'selection':
      return resolveOptions(f).find(([k]) => k === value)?.[1] ?? String(value);
    case 'multiselect': {
      const opts = resolveOptions(f);
      return (Array.isArray(value) ? value : []).map((v) => opts.find(([k]) => k === v)?.[1] ?? String(v)).join(', ');
    }
    case 'many2one':
      return typeof display === 'string' && display ? display : `#${String(value)}`;
    case 'many2many':
      return Array.isArray(display) ? display.map((d) => (d as { name: string }).name).join(', ') : '';
    case 'html':
      return String(value)
        .replace(/<\/(p|li|h\d)>|<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .trim();
    case 'json':
    case 'password':
    case 'secret':
    case 'signature':
      return '';
    default:
      return String(value);
  }
}

/** Rohwert für Werte und Filter: Datum als JJJJ-MM-TT, Zeitpunkt ISO, Zahl, Wahrheitswert, Liste */
function rawOf(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  return value === undefined ? null : value;
}

const display = (row: Row | null | undefined, key: string) => (row?._display as Row | undefined)?.[key];

/** Feld eines Datensatzes: lesbar oder roh */
function fieldValue(def: ModelDef | undefined, row: Row | null | undefined, key: string, raw: boolean): unknown {
  if (!row) return raw ? null : '';
  const v = row[key];
  return raw ? rawOf(v) : readable(key === 'id' ? undefined : def?.fields[key], v, display(row, key));
}

/** Zeilen einer Liste ({{liste}}, {{gefunden.liste}}): je Datensatz eine Zeile mit „- “ */
export function renderList(l: ListContext, appUrl?: string): string {
  return l.rows
    .map((row) => {
      const text = l.line ? String(fill(l.line, { def: l.def, record: row, appUrl }, false)) : String(row[l.def.displayField] ?? `#${String(row.id)}`);
      return `- ${text.replace(/\n+/g, ' ').trim()}`;
    })
    .join('\n');
}

function resolve(path: string, ctx: TemplateContext, raw: boolean): unknown {
  const day = /^heute([+-]\d+)?$/.exec(path);
  if (day) {
    const iso = today(day[1] ? Number(day[1]) : 0);
    return raw ? iso : deDate(iso);
  }
  if (path === 'jetzt') return raw ? new Date().toISOString() : deDateTime(new Date());
  const [head, ...rest] = path.split('.');
  if (head === 'eingang') return ctx.input?.[rest.join('.')] ?? (raw ? null : '');
  if (head === 'neu') return fieldValue(ctx.created?.def, ctx.created?.row, rest.join('.'), raw);
  if (head === 'gefunden') {
    if (rest[0] === 'anzahl') return ctx.found?.rows.length ?? 0;
    if (rest[0] === 'liste') return ctx.found ? renderList(ctx.found, ctx.appUrl) : '';
    // Feld des ersten Treffers, z. B. {{gefunden.id}} oder {{gefunden.email}}
    return fieldValue(ctx.found?.def, ctx.found?.rows[0], rest.join('.'), raw);
  }
  if (path === 'anzahl') return ctx.list?.rows.length ?? 0;
  if (path === 'liste') return ctx.list ? renderList(ctx.list, ctx.appUrl) : '';
  if (path === 'gruppe') return ctx.group?.label ?? '';
  if (path === 'gruppe.id') return ctx.group?.value ?? '';
  if (path === 'link') return ctx.def && ctx.record ? `${ctx.appUrl ?? ''}/m/${ctx.def.name}/${String(ctx.record.id)}` : '';
  if (rest.length) {
    const rel = ctx.related?.get(head);
    return fieldValue(rel?.def, rel?.row, rest[0], raw);
  }
  return fieldValue(ctx.def, ctx.record, head, raw);
}

const FORMATS: Record<string, (v: unknown) => string> = {
  datum: (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? (v.length > 10 ? deDateTime(v) : deDate(v)) : String(v ?? '')),
  betrag: (v) => (v === '' || v === null || v === undefined || isNaN(Number(String(v).replace(/[^\d.,-]/g, '').replace(',', '.'))) ? String(v ?? '') : money(Number(v))),
};

/**
 * Platzhalter füllen. `raw` = für Feldwerte und Filter: besteht der Text nur aus einem Platzhalter, kommt dessen Rohwert
 * zurück (Nummer, Datum, Wahrheitswert); sonst wird mit Rohwerten (Datum JJJJ-MM-TT) eingesetzt. Ohne `raw`: lesbarer Text.
 */
export function fill(template: string, ctx: TemplateContext, raw: boolean): unknown {
  const t = template ?? '';
  if (raw) {
    const single = /^\s*\{\{\s*([\w.+-]+)\s*\}\}\s*$/.exec(t);
    if (single) return resolve(single[1], ctx, true);
  }
  return t.replace(PATTERN, (_all, path: string, format?: string) => {
    let v = resolve(path, ctx, raw || !!format);
    if (format && FORMATS[format]) return FORMATS[format](v);
    if (v instanceof Date) v = v.toISOString();
    return v === null || v === undefined ? '' : typeof v === 'object' ? (Array.isArray(v) ? v.join(',') : '') : String(v);
  });
}

/** Text füllen (lesbar) */
export const fillText = (template: string, ctx: TemplateContext) => String(fill(template, ctx, false));
