/**
 * Abfragen der Dashboard-Panels.
 *
 * Ohne Code („model“): Bereich + Kennzahl (Anzahl, Summe, Durchschnitt …) + Gruppierung (Feld oder Zeitraster)
 *   + Filter wie in den Listen. Es gelten Rechte, Unternehmen und Archiv wie in den Listen – jeder sieht nur seine Daten.
 * SQL („sql“): wie in Grafana, über die Nur-Lese-Anmeldung (reader.ts). Platzhalter:
 *   $__timeFilter(spalte)  →  spalte im gewählten Zeitraum
 *   $__from, $__to         →  Beginn/Ende des Zeitraums (timestamptz)
 *   $__interval            →  'day' | 'week' | 'month' passend zum Zeitraum (für date_trunc)
 *   $__companies           →  Unternehmen der/des Ansehenden (int[]), z. B. company_id = ANY($__companies)
 *   $__user                →  Benutzer-Nummer der/des Ansehenden
 *   $__businessArea        →  oben gewählter Geschäftsbereich (int, NULL = alle)
 *   $__areaFilter(spalte)  →  spalte = gewählter Geschäftsbereich (bei „alle“: true)
 * Ergebnis immer { columns: [{ key, label, type }], rows: unknown[][] } – das Panel entscheidet über die Darstellung.
 */
import { sql, SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { UserError } from '../core/errors';
import { resolveOptions, type ModelDef, type UserContext } from '../core/model';
import { isModelOn } from '../core/modules';
import type { RecordsService } from '../core/records.service';
import { canSeeField, columns, getModel, hasPermission } from '../core/registry';
import { db } from '../db/client';
import type { ReaderService } from './reader';
import { stripSqlComments } from './company-scope';

export const RANGES = ['7d', '30d', '90d', 'mtd', 'qtd', 'ytd', '12m', 'lastyear', 'all'] as const;
export type Range = (typeof RANGES)[number];

const NUMERIC = ['int', 'decimal', 'money', 'minutes'];
const DATES = ['date', 'datetime'];

export const modelQuery = z.object({
  model: z.string().max(60),
  measure: z.enum(['count', 'sum', 'avg', 'min', 'max']).default('count'),
  /** Feld für Summe/Durchschnitt … */
  field: z.string().max(60).optional(),
  /** Gruppierung nach Feld (Auswahl, Verknüpfung, Text, Ja/Nein) */
  groupBy: z.string().max(60).optional(),
  /** Datumsfeld, auf das der Zeitraum des Dashboards wirkt */
  dateField: z.string().max(60).optional(),
  /** Zeitraster für Verläufe (Linie/Balken über die Zeit) */
  interval: z.enum(['auto', 'day', 'week', 'month', 'quarter', 'year']).optional(),
  /** Filter wie in der Liste, z. B. f.state=posted&f.kind=invoice */
  filter: z.string().max(500).optional(),
  limit: z.number().int().min(1).max(50).optional(),
  /** Liste: älteste/früheste zuerst (z. B. nächste Termine) */
  sort: z.enum(['asc', 'desc']).optional(),
  /** Zeitraum des Dashboards nicht anwenden (z. B. offene Posten, kommende Termine) */
  ignoreRange: z.boolean().optional(),
});
export type ModelQuery = z.infer<typeof modelQuery>;

export const panelSchema = z.object({
  id: z.string().min(1).max(40),
  title: z.string().trim().max(120).default(''),
  type: z.enum(['stat', 'line', 'bar', 'pie', 'table', 'list']),
  x: z.number().int().min(0).max(11),
  y: z.number().int().min(0).max(500),
  w: z.number().int().min(1).max(12),
  h: z.number().int().min(1).max(20),
  source: z.enum(['model', 'sql']),
  model: modelQuery.optional(),
  sql: z.string().max(20000).optional(),
  options: z
    .object({
      unit: z.enum(['number', 'money', 'percent', 'hours']).optional(),
      /** Kennzahl: Vergleich mit dem Zeitraum davor */
      compare: z.boolean().optional(),
      /** Klick auf das Panel öffnet diese Seite (z. B. die gefilterte Liste) */
      link: z.string().max(300).regex(/^\/[^/]/).optional(),
      stacked: z.boolean().optional(),
      /** gutes Ergebnis ist ein kleinerer Wert (z. B. überfällige Rechnungen) */
      lowerIsBetter: z.boolean().optional(),
      description: z.string().max(300).optional(),
      /** SQL-Panel zeigt bewusst die Daten aller Unternehmen (ohne $__companies) – beim Speichern bestätigt */
      allCompanies: z.boolean().optional(),
    })
    .default({}),
});
export type Panel = z.infer<typeof panelSchema>;

export interface QueryResult {
  columns: { key: string; label: string; type: 'text' | 'number' | 'date' | 'datetime' | 'bool' }[];
  rows: unknown[][];
  /** Kennzahl im Zeitraum davor (Panel „stat“ mit Vergleich) */
  previous?: number | null;
  /** Ein Datensatz je Zeile (Panel „list“): Modell und Nummern für Links */
  links?: { model: string; ids: number[] };
  /** Geschäftsbereich gewählt, aber dieser Bereich hat keinen – Panel zeigt alles */
  areaIgnored?: boolean;
  /** SQL-Panel ohne Einschränkung auf die Unternehmen der ansehenden Person (nur bei mehreren Unternehmen gesetzt) */
  allCompanies?: boolean;
}

/* ───────────── Zeitraum ───────────── */

const berlinToday = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
const d = (s: string) => new Date(`${s}T00:00:00`);
const iso = (x: Date) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;

/** [von, bis) als Kalendertage (bis = morgen bzw. Ende des Zeitraums); null = gesamt */
export function rangeDates(range: Range, todayStr = berlinToday()): { from: string; to: string; interval: 'day' | 'week' | 'month' } | null {
  const t = d(todayStr);
  const tomorrow = new Date(t);
  tomorrow.setDate(t.getDate() + 1);
  const minus = (days: number) => {
    const x = new Date(tomorrow);
    x.setDate(x.getDate() - days);
    return x;
  };
  switch (range) {
    case '7d':
      return { from: iso(minus(7)), to: iso(tomorrow), interval: 'day' };
    case '30d':
      return { from: iso(minus(30)), to: iso(tomorrow), interval: 'day' };
    case '90d':
      return { from: iso(minus(90)), to: iso(tomorrow), interval: 'week' };
    case 'mtd':
      return { from: iso(new Date(t.getFullYear(), t.getMonth(), 1)), to: iso(tomorrow), interval: 'day' };
    case 'qtd':
      return { from: iso(new Date(t.getFullYear(), Math.floor(t.getMonth() / 3) * 3, 1)), to: iso(tomorrow), interval: 'week' };
    case 'ytd':
      return { from: iso(new Date(t.getFullYear(), 0, 1)), to: iso(tomorrow), interval: 'month' };
    case '12m':
      return { from: iso(new Date(t.getFullYear(), t.getMonth() - 11, 1)), to: iso(tomorrow), interval: 'month' };
    case 'lastyear':
      return { from: iso(new Date(t.getFullYear() - 1, 0, 1)), to: iso(new Date(t.getFullYear(), 0, 1)), interval: 'month' };
    default:
      return null;
  }
}

/** gleich langer Zeitraum direkt davor */
function previousRange(r: { from: string; to: string }) {
  const len = d(r.to).getTime() - d(r.from).getTime();
  return { from: iso(new Date(d(r.from).getTime() - len)), to: r.from };
}

/* ───────────── Ohne Code ───────────── */

/** Wie ein Bereich zum Geschäftsbereich kommt: eigenes Feld, sonst die erste Verknüpfung mit einem (Projekt zuerst) */
export function areaPathOf(def: ModelDef): 'self' | string | null {
  if (def.fields.businessAreaId?.relation === 'business_area') return 'self';
  const links = Object.entries(def.fields)
    .filter(([, f]) => f.type === 'many2one' && f.relation && f.relation !== def.name && getModel(f.relation)?.fields.businessAreaId?.relation === 'business_area')
    .sort(([a], [b]) => Number(b === 'projectId') - Number(a === 'projectId'));
  return links[0]?.[0] ?? null;
}

/** Darf die Person alles lesen, was das Panel auswertet? (gleiche Prüfung wie in runModelQuery; SQL-Panels sehen alle, die das Dashboard sehen) */
export function canSeePanel(user: UserContext, p: Panel): boolean {
  if (p.source === 'sql' || !p.model) return true;
  const def = getModel(p.model.model);
  if (!def || !isModelOn(def.name) || !hasPermission(user.permissions, def.name, 'read')) return false;
  const used = [p.model.measure === 'count' ? undefined : p.model.field, p.model.dateField, p.model.groupBy];
  return used.every((k) => !k || !def.fields[k]?.restricted || canSeeField(user, def.fields[k]));
}

export async function runModelQuery(
  records: RecordsService,
  user: UserContext,
  q: ModelQuery,
  type: Panel['type'],
  range: Range,
  compare: boolean,
  area: number | null = null,
): Promise<QueryResult> {
  const def = getModel(q.model);
  if (!def || !isModelOn(def.name)) throw new UserError(`Unbekannter Bereich: ${q.model}`, 400);
  if (!hasPermission(user.permissions, def.name, 'read')) throw new UserError(`Keine Leserechte für ${def.labelPlural}`, 403);
  const cols = columns(def);
  const fieldOf = (key: string | undefined, kinds: string[], what: string) => {
    if (!key) return undefined;
    const f = def.fields[key];
    if (!f || !cols[key] || !kinds.includes(f.type)) throw new UserError(`${what}: Feld „${key}“ passt nicht in ${def.labelPlural}`, 400);
    if (f.restricted && !canSeeField(user, f)) throw new UserError(`${what}: Feld „${key}“ ist nur mit dem Recht „${f.restricted.perm}“ auswertbar`, 403);
    return f;
  };
  const measureField = q.measure === 'count' ? undefined : fieldOf(q.field, NUMERIC, 'Kennzahl');
  if (q.measure !== 'count' && !measureField) throw new UserError('Für Summe/Durchschnitt bitte ein Zahlenfeld wählen', 400);
  const dateField = fieldOf(q.dateField, DATES, 'Zeitraum');
  const groupField = q.groupBy ? fieldOf(q.groupBy, ['selection', 'many2one', 'char', 'bool', 'int'], 'Gruppierung') : undefined;

  // {{heute}}, {{heute+30}}, {{heute-7}}, {{jetzt}} (Zeitpunkt) im Filter
  const filterText = (q.filter ?? '').replace(/\{\{\s*heute\s*(?:([+-]\d+)\s*)?\}\}/g, (_, n: string | undefined) => {
    const x = d(berlinToday());
    x.setDate(x.getDate() + Number(n ?? 0));
    return iso(x);
  }).replace(/\{\{\s*jetzt\s*\}\}/g, () => new Date().toISOString());
  const filters = Object.fromEntries(
    [...new URLSearchParams(filterText.replace(/^\?/, ''))].filter(([k]) => k.startsWith('f.')).map(([k, v]) => [k.slice(2), v]),
  );
  // Geschäftsbereich oben im Dashboard: eigenes Feld oder über die Verknüpfung (z. B. Aufgabe → Projekt)
  const areaPath = area ? areaPathOf(def) : null;
  if (area && areaPath === 'self') filters.businessAreaId = String(area);
  const base = records.conditions(def, user, { filters, active: 'true' });
  if (area && areaPath && areaPath !== 'self') {
    const target = getModel(def.fields[areaPath].relation!)!;
    base.push(sql`${cols[areaPath]} IN (SELECT id FROM ${target.table} WHERE ${columns(target).businessAreaId} = ${area})`);
  }
  const window = q.ignoreRange ? null : rangeDates(range);
  const inRange = (r: { from: string; to: string } | null): SQL[] =>
    dateField && r ? [sql`${cols[q.dateField!]} >= ${r.from}::date AND ${cols[q.dateField!]} < ${r.to}::date`] : [];

  // Minuten-Felder als Stunden (eine Nachkommastelle reicht in Diagrammen)
  const perHour = measureField?.type === 'minutes' ? sql` / 60.0` : sql``;
  const value = q.measure === 'count' ? sql`count(*)::numeric` : sql.raw(`${q.measure}(`).append(sql`${cols[q.field!]})::numeric${perHour}`);
  const unitLabel = q.measure === 'count' ? 'Anzahl' : `${{ sum: 'Summe', avg: 'Durchschnitt', min: 'Kleinster Wert', max: 'Größter Wert' }[q.measure]} ${measureField!.label}`;

  // Kennzahl
  if (type === 'stat') {
    const one = async (r: { from: string; to: string } | null) => {
      const [row] = (await db.execute(sql`SELECT ${value} AS v FROM ${def.table} WHERE ${sql.join([...base, ...inRange(r), sql`true`], sql` AND `)}`))
        .rows as { v: string | null }[];
      return row?.v === null || row?.v === undefined ? 0 : Number(row.v);
    };
    const current = await one(window);
    const previous = compare && window && dateField ? await one(previousRange(window)) : undefined;
    return { columns: [{ key: 'value', label: unitLabel, type: 'number' }], rows: [[current]], previous };
  }

  // Liste der Datensätze (neueste/zuerst nach Datumsfeld)
  if (type === 'list') {
    const dir = q.sort === 'asc' ? sql.raw('ASC') : sql.raw('DESC');
    const order = dateField ? sql`${cols[q.dateField!]} ${dir} NULLS LAST` : sql`${cols.id} ${dir}`;
    const titleCol = cols[def.displayField] ?? cols.id;
    // Liste: das Zahlenfeld wird je Zeile angezeigt (z. B. Betrag)
    const shown = q.field ? fieldOf(q.field, NUMERIC, 'Anzeige') : undefined;
    const extra = shown ? sql`, ${cols[q.field!]}::numeric AS v` : sql``;
    const rows = (await db.execute(sql`SELECT ${cols.id} AS id, ${titleCol}::text AS title
      ${dateField ? sql`, ${cols[q.dateField!]}::text AS d` : sql`, NULL AS d`}${extra}
      FROM ${def.table} WHERE ${sql.join([...base, ...inRange(window), sql`true`], sql` AND `)} ORDER BY ${order} LIMIT ${q.limit ?? 10}`))
      .rows as { id: number; title: string | null; d: string | null; v?: string }[];
    return {
      columns: [
        { key: 'title', label: def.fields[def.displayField]?.label ?? def.label, type: 'text' },
        { key: 'date', label: dateField?.label ?? '', type: dateField?.type === 'datetime' ? 'datetime' : 'date' },
        ...(shown ? [{ key: 'value', label: shown.label, type: 'number' as const }] : []),
      ],
      rows: rows.map((r) => [r.title ?? `#${r.id}`, r.d, ...(shown ? [r.v === undefined || r.v === null ? null : Number(r.v)] : [])]),
      links: { model: def.name, ids: rows.map((r) => r.id) },
    };
  }

  // Verlauf über die Zeit
  const interval = q.interval && q.interval !== 'auto' ? q.interval : window?.interval ?? 'month';
  if (dateField && (q.interval || (!groupField && (type === 'line' || type === 'bar')))) {
    const bucket = sql`date_trunc(${interval}, ${cols[q.dateField!]}::timestamp)::date`;
    const series = groupField ? await groupKey(def, q.groupBy!, cols) : null;
    const rows = (await db.execute(sql`SELECT ${bucket} AS b, ${series ? series.expr : sql`NULL`} AS g, ${value} AS v
      FROM ${def.table} WHERE ${sql.join([...base, ...inRange(window), sql`${cols[q.dateField!]} IS NOT NULL`], sql` AND `)}
      GROUP BY 1, 2 ORDER BY 1`)).rows as { b: string; g: unknown; v: string }[];
    const buckets = fillBuckets(window, interval, rows.map((r) => String(r.b).slice(0, 10)));
    if (!series) {
      const m = new Map(rows.map((r) => [String(r.b).slice(0, 10), Number(r.v)]));
      return {
        columns: [{ key: 'bucket', label: dateField.label, type: 'date' }, { key: 'value', label: unitLabel, type: 'number' }],
        rows: buckets.map((b) => [b, m.get(b) ?? 0]),
      };
    }
    const labels = await series.labels([...new Set(rows.map((r) => r.g))]);
    const keys = [...labels.keys()];
    const cell = new Map(rows.map((r) => [`${String(r.b).slice(0, 10)}|${JSON.stringify(r.g)}`, Number(r.v)]));
    return {
      columns: [{ key: 'bucket', label: dateField.label, type: 'date' }, ...keys.map((k) => ({ key: JSON.stringify(k), label: labels.get(k)!, type: 'number' as const }))],
      rows: buckets.map((b) => [b, ...keys.map((k) => cell.get(`${b}|${JSON.stringify(k)}`) ?? 0)]),
    };
  }

  // Verteilung nach Feld (Balken, Torte, Tabelle)
  if (groupField) {
    const g = await groupKey(def, q.groupBy!, cols);
    const rows = (await db.execute(sql`SELECT ${g.expr} AS g, ${value} AS v FROM ${def.table}
      WHERE ${sql.join([...base, ...inRange(window), sql`true`], sql` AND `)} GROUP BY 1 ORDER BY 2 DESC NULLS LAST LIMIT ${q.limit ?? 12}`))
      .rows as { g: unknown; v: string }[];
    const labels = await g.labels(rows.map((r) => r.g));
    return {
      columns: [{ key: 'group', label: groupField.label, type: 'text' }, { key: 'value', label: unitLabel, type: 'number' }],
      rows: rows.map((r) => [labels.get(r.g) ?? '—', Number(r.v)]),
    };
  }
  throw new UserError('Für Linie/Balken/Torte/Tabelle bitte gruppieren (Feld) oder ein Datumsfeld mit Zeitraster wählen', 400);
}

/** Gruppierungsschlüssel und Anzeigenamen (Auswahl → Beschriftung, Verknüpfung → Name, Ja/Nein) */
async function groupKey(def: ModelDef, key: string, cols: Record<string, PgColumn>) {
  const f = def.fields[key];
  return {
    expr: sql`${cols[key]}`,
    async labels(values: unknown[]): Promise<Map<unknown, string>> {
      const m = new Map<unknown, string>();
      if (f.type === 'selection') {
        const opts = new Map(resolveOptions(f));
        for (const v of values) m.set(v, v === null ? 'ohne Angabe' : (opts.get(String(v)) ?? String(v)));
      } else if (f.type === 'bool') {
        for (const v of values) m.set(v, v === null ? 'ohne Angabe' : v ? 'Ja' : 'Nein');
      } else if (f.type === 'many2one') {
        const target = getModel(f.relation!);
        const ids = values.filter((v): v is number => typeof v === 'number');
        const names = new Map<number, string>();
        if (target && ids.length) {
          const tc = columns(target);
          const r = (await db.execute(sql`SELECT ${tc.id} AS id, ${tc[target.displayField] ?? tc.id}::text AS n FROM ${target.table} WHERE ${tc.id} = ANY(${`{${ids.join(',')}}`}::int[])`))
            .rows as { id: number; n: string }[];
          for (const x of r) names.set(x.id, x.n);
        }
        for (const v of values) m.set(v, v === null ? 'ohne Angabe' : (names.get(v as number) ?? `#${v}`));
      } else for (const v of values) m.set(v, v === null || v === '' ? 'ohne Angabe' : String(v));
      return m;
    },
  };
}

/** alle Zeitpunkte im Zeitraum (auch ohne Werte), damit Linien nicht springen */
function fillBuckets(window: { from: string; to: string } | null, interval: string, present: string[]): string[] {
  if (!window) return [...new Set(present)].sort();
  const out: string[] = [];
  const start = d(window.from);
  let x =
    interval === 'week'
      ? new Date(start.getFullYear(), start.getMonth(), start.getDate() - ((start.getDay() + 6) % 7))
      : interval === 'month'
        ? new Date(start.getFullYear(), start.getMonth(), 1)
        : interval === 'quarter'
          ? new Date(start.getFullYear(), Math.floor(start.getMonth() / 3) * 3, 1)
          : interval === 'year'
            ? new Date(start.getFullYear(), 0, 1)
            : start;
  const end = d(window.to);
  for (let i = 0; x < end && i < 400; i++) {
    out.push(iso(x));
    x = new Date(x);
    if (interval === 'day') x.setDate(x.getDate() + 1);
    else if (interval === 'week') x.setDate(x.getDate() + 7);
    else if (interval === 'month') x.setMonth(x.getMonth() + 1);
    else if (interval === 'quarter') x.setMonth(x.getMonth() + 3);
    else x.setFullYear(x.getFullYear() + 1);
  }
  return out;
}

/* ───────────── SQL ───────────── */

const PG_TYPES: Record<number, QueryResult['columns'][number]['type']> = {
  16: 'bool',
  20: 'number',
  21: 'number',
  23: 'number',
  700: 'number',
  701: 'number',
  1700: 'number',
  1082: 'date',
  1114: 'datetime',
  1184: 'datetime',
};

/** Platzhalter ersetzen, nur eine Abfrage (SELECT/WITH), höchstens 5000 Zeilen */
export function prepareSql(text: string, ctx: { from: string | null; to: string | null; interval: string; companies: number[]; user: number; area?: number | null }) {
  // Kommentare entfernen (sie dürfen Platzhalter erwähnen), ein Semikolon am Ende ist erlaubt
  let body = stripSqlComments(text, '').trim();
  if (body.endsWith(';')) body = body.slice(0, -1);
  const stripped = body;
  if (!/^(select|with)\b/i.test(stripped)) throw new UserError('Nur Abfragen mit SELECT oder WITH', 400, { sql: 'Nur lesen' });
  if (/\$\d/.test(body)) throw new UserError('Bitte Platzhalter wie $__from verwenden, nicht $1', 400, { sql: 'Platzhalter' });
  const params: unknown[] = [];
  const param = (v: unknown, cast: string) => {
    params.push(v);
    return `$${params.length}::${cast}`;
  };
  const from = ctx.from ?? '1900-01-01';
  const to = ctx.to ?? '2999-01-01';
  body = body.replace(/\$__timeFilter\(\s*([^)]+?)\s*\)/g, (_, col: string) => `(${col} >= ${param(from, 'timestamptz')} AND ${col} < ${param(to, 'timestamptz')})`);
  body = body.replace(/\$__from\b/g, () => param(from, 'timestamptz'));
  body = body.replace(/\$__to\b/g, () => param(to, 'timestamptz'));
  body = body.replace(/\$__interval\b/g, () => param(ctx.interval, 'text'));
  body = body.replace(/\$__companies\b/g, () => param(ctx.companies, 'int[]'));
  body = body.replace(/\$__user\b/g, () => param(ctx.user, 'int'));
  body = body.replace(/\$__areaFilter\(\s*([^)]+?)\s*\)/g, (_, col: string) => (ctx.area ? `(${col} = ${param(ctx.area, 'int')})` : '(true)'));
  body = body.replace(/\$__businessArea\b/g, () => param(ctx.area ?? null, 'int'));
  if (/\$__\w+/.test(body)) throw new UserError(`Unbekannter Platzhalter ${/\$__\w+/.exec(body)![0]}`, 400, { sql: 'Platzhalter' });
  // Die Zeilengrenze als Parameter: so geht die Abfrage immer als vorbereitete Anweisung an die Datenbank, und die nimmt
  // nur genau eine Anweisung an. Ohne Parameter schickt node-postgres den Text als einfache Abfrage, in der mehrere
  // Anweisungen erlaubt sind – „SELECT 1) a; COMMIT; SET …; SELECT * FROM (SELECT 1“ käme dann aus der Nur-Lese-Transaktion heraus.
  const limit = param(5000, 'int');
  return { text: `SELECT * FROM (\n${body}\n) AS kraken_panel LIMIT ${limit}`, params };
}

export async function runSql(reader: ReaderService, user: UserContext, text: string, range: Range, area: number | null = null): Promise<QueryResult> {
  const window = rangeDates(range);
  const p = prepareSql(text, { from: window?.from ?? null, to: window?.to ?? null, interval: window?.interval ?? 'month', companies: user.companyIds, user: user.id, area });
  try {
    const r = await reader.query(p.text, p.params);
    return {
      columns: r.fields.map((f) => ({ key: f.name, label: f.name, type: PG_TYPES[f.dataTypeID] ?? 'text' })),
      rows: r.rows.map((row: unknown[]) => row.map((v, i) => (PG_TYPES[r.fields[i].dataTypeID] === 'number' && v !== null ? Number(v) : v instanceof Date ? v.toISOString() : v))),
    };
  } catch (e) {
    const err = e as { message?: string; code?: string; position?: string };
    const msg = err.code === '42501' ? `Keine Leserechte (gesperrte Tabelle oder Spalte): ${err.message}` : err.code === '57014' ? 'Abfrage dauert zu lange (über 15 Sekunden)' : err.message;
    throw new UserError(`SQL: ${msg ?? 'Fehler'}`, 400, { sql: msg ?? 'Fehler' });
  }
}
