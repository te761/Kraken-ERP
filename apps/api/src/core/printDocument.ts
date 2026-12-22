/**
 * Dokumentvorlagen (Einstellungen › Dokumentvorlagen): eigene PDF-Dokumente je Bereich, z. B. ein Prüfbericht für einen
 * eigenen Bereich – aus Bausteinen zusammengesetzt, ohne Programmierung. Gedruckt am Datensatz („Drucken“) oder als Anhang
 * einer Automatisierung. Briefkopf, Farben und Schrift kommen aus der Druckvorlage (printLayout.ts).
 *
 * Gelesen wird alles mit den Rechten der druckenden Person: gesperrte Felder bleiben leer, Positionen aus Bereichen ohne
 * Leserecht fehlen. Texte kennen dieselben Platzhalter wie die Automatisierungen ({{feld}}, {{verweis.feld}}, {{heute}}).
 */
import { and, asc, desc, eq, inArray, isNull, ne, or } from 'drizzle-orm';
import { NotFoundException } from '@nestjs/common';
import type { Content } from 'pdfmake/interfaces';
import { z } from 'zod';
import { checkConditions, checkText, condition, conditionFilters, type Condition } from '../automation/spec';
import { fillText, placeholders, type TemplateContext } from '../automation/template';
import { appUrl } from '../auth/sso';
import { addressOf } from '../billing/invoicing';
import { db } from '../db/client';
import { attachments, companies, printDocuments } from '../db/schema';
import { isRenderableImage } from '../models/fieldservice';
import { tooManyPixels } from './files';
import { UserError } from './errors';
import type { FieldDef, ModelDef, UserContext } from './model';
import { isModelOn } from './modules';
import { GREY, mm, renderLetter, textValue } from './pdf';
import { loadLayout } from './printLayout';
import type { RecordsService } from './records.service';
import { getModel, hasPermission } from './registry';

type Row = Record<string, unknown> & { _display?: Record<string, unknown> };

const MAX_ROWS = 2000;
const SORTABLE = ['char', 'text', 'int', 'money', 'decimal', 'minutes', 'bool', 'date', 'datetime', 'selection'];
const NUMERIC = ['money', 'decimal', 'int', 'minutes'];
/** Feldtypen, die sich nicht als Text drucken lassen (oder nicht dürfen) */
const NOT_PRINTABLE = ['one2many', 'password', 'secret', 'signature', 'json'];
export const printable = (f: FieldDef | undefined): f is FieldDef => !!f && !NOT_PRINTABLE.includes(f.type);

/* ───────────── Aufbau ───────────── */

const text = (max: number) => z.string().max(max, `höchstens ${max} Zeichen`);
const when = z.array(condition).max(10).default([]);
const label = text(60).default('');
const path = z.string().min(1).max(120);

const block = z.discriminatedUnion('type', [
  z.object({ type: z.literal('heading'), when, text: text(200) }),
  /** Zeilen mit „- “ werden Aufzählungen, **…** fett */
  z.object({ type: z.literal('text'), when, text: text(10000) }),
  /** Feld oder Feld eines Verweises („partnerId.phone“) */
  z.object({ type: z.literal('fields'), when, columns: z.union([z.literal(1), z.literal(2)]).default(1), hideEmpty: z.boolean().default(true), fields: z.array(z.object({ field: path, label })).min(1, 'mindestens ein Feld wählen').max(60) }),
  z.object({
    type: z.literal('table'), when, field: z.string().max(80),
    columns: z.array(z.object({ field: z.string().max(80), label, sum: z.boolean().default(false) })).min(1, 'mindestens eine Spalte wählen').max(7, 'höchstens 7 Spalten'),
    conditions: z.array(condition).max(10).default([]),
    /** Feld der Zeilen, mit „-“ davor absteigend; „id“ = wie angelegt, leer = wie in der Liste */
    sort: z.string().max(81).default(''),
    /** statt der leeren Tabelle; leer = Tabelle weglassen */
    empty: text(200).default(''),
  }),
  z.object({ type: z.literal('photos'), when, perRow: z.number().int().min(1).max(3).default(2), names: z.boolean().default(true) }),
  /** Linien zum Unterschreiben; `captured`: auf dem Gerät geleistete Unterschrift über der ersten Linie */
  z.object({ type: z.literal('signature'), when, lines: z.array(text(80)).min(1, 'mindestens eine Linie').max(3), captured: z.boolean().default(false) }),
  z.object({ type: z.literal('space'), when, mm: z.number().int().min(1).max(100).default(10) }),
  z.object({ type: z.literal('pagebreak'), when }),
]);
type Block = z.infer<typeof block>;

const BLOCK_LABEL: Record<Block['type'], string> = {
  heading: 'Überschrift', text: 'Text', fields: 'Felder', table: 'Tabelle', photos: 'Fotos', signature: 'Unterschrift', space: 'Abstand', pagebreak: 'Seitenumbruch',
};

const specSchema = z.object({
  title: z.string().trim().min(1, 'Titel fehlt').max(300),
  /** Dateiname ohne Endung; leer = Name des Dokuments und des Datensatzes */
  fileName: text(200).default(''),
  /** Anschriftfeld: '' = ohne (Inhalt beginnt oben), sonst Feld mit einem Kontakt, „id“ = der Kontakt selbst */
  recipient: z.string().max(80).default(''),
  info: z.array(z.object({ label: z.string().trim().min(1, 'Bezeichnung fehlt').max(40), value: text(300) })).max(10).default([]),
  blocks: z.array(block).min(1, 'mindestens einen Baustein hinzufügen').max(60),
});
export type DocumentSpec = z.infer<typeof specSchema>;

const bad = (message: string) => new UserError(message, 400, { spec: message });

/** Aufbau prüfen: Bausteine, Felder, Platzhalter. Fehler nennen den Baustein. */
export function checkDocument(def: ModelDef, raw: unknown): DocumentSpec {
  const parsed = specSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    const i = parsed.error.issues[0];
    const n = i.path[0] === 'blocks' && typeof i.path[1] === 'number' ? i.path[1] : -1;
    const type = (raw as { blocks?: { type?: Block['type'] }[] } | null)?.blocks?.[n]?.type;
    const where = n >= 0 ? `Baustein ${n + 1}${type && BLOCK_LABEL[type] ? ` (${BLOCK_LABEL[type]})` : ''}: ` : i.path[0] === 'info' ? 'Angaben rechts oben: ' : i.path[0] === 'blocks' ? 'Inhalt: ' : '';
    throw bad(`${where}${i.message}`);
  }
  const spec = parsed.data;
  const scope = { def, record: true };
  checkText(spec.title, scope, 'Titel: ');
  checkText(spec.fileName, scope, 'Dateiname: ');
  if (spec.recipient && spec.recipient !== (def.name === 'partner' ? 'id' : null) && !contactField(def.fields[spec.recipient])) throw bad(`Empfänger: „${spec.recipient}“ ist kein Kontakt`);
  for (const i of spec.info) checkText(i.value, scope, `Angabe „${i.label}“: `);
  spec.blocks.forEach((b, i) => {
    const step = `Baustein ${i + 1} (${BLOCK_LABEL[b.type]}): `;
    checkConditions(def, b.when, step + 'Bedingung');
    if (b.type === 'heading' || b.type === 'text') checkText(b.text, scope, step);
    if (b.type === 'signature') for (const l of b.lines) checkText(l, scope, step);
    if (b.type === 'fields') for (const f of b.fields) if (!resolveField(def, f.field)) throw bad(`${step}Feld „${f.field}“ gibt es in ${def.labelPlural} nicht oder es lässt sich nicht drucken`);
    if (b.type === 'table') {
      const f = def.fields[b.field];
      const target = f?.type === 'one2many' ? getModel(f.relation!) : undefined;
      if (!target) throw bad(`${step}bitte eine Liste wählen`);
      for (const c of b.columns) {
        const tf = target.fields[c.field];
        if (!printable(tf)) throw bad(`${step}Spalte „${c.field}“ gibt es in ${target.labelPlural} nicht oder sie lässt sich nicht drucken`);
        if (c.sum && !NUMERIC.includes(tf.type)) throw bad(`${step}„${tf.label}“ lässt sich nicht zusammenzählen`);
      }
      const by = b.sort.replace(/^-/, '');
      if (by && by !== 'id' && !SORTABLE.includes(target.fields[by]?.type)) throw bad(`${step}nach „${target.fields[by]?.label ?? by}“ lässt sich nicht sortieren`);
      checkConditions(target, b.conditions, step + 'Filter');
      if (b.conditions.some((c) => c.field === f.inverse)) throw bad(`${step}Filter: „${target.fields[f.inverse!]?.label}“ ist schon festgelegt`);
    }
  });
  return spec;
}

const contactField = (f: FieldDef | undefined) => f?.type === 'many2one' && f.relation === 'partner';

/** Feld oder Feld eines Verweises (eine Ebene) */
function resolveField(def: ModelDef, p: string): { f: FieldDef; key: string; head?: string } | null {
  const [head, key, more] = p.split('.');
  if (!key) return printable(def.fields[head]) ? { f: def.fields[head], key: head } : null;
  const via = def.fields[head];
  if (more || via?.type !== 'many2one') return null;
  const f = getModel(via.relation!)?.fields[key];
  return printable(f) ? { f, key, head } : null;
}

/** Vorschlag für ein neues Dokument: alles, was das Formular zeigt – Felder nach Abschnitten, Listen als Tabellen */
export function suggestDocument(def: ModelDef): DocumentSpec {
  const shown = Object.entries(def.fields).filter(([, f]) => !f.hidden && f.type !== 'json' && !f.restricted);
  const contact = shown.find(([, f]) => contactField(f))?.[0];
  const number = def.fields.number ? 'number' : null;
  const groups = def.groups?.length ? def.groups : [{ key: '', label: '' }];
  const blocks: unknown[] = [];
  for (const g of groups) {
    const mine = shown.filter(([, f]) => (f.group ?? groups[0].key) === g.key);
    const fields = mine.filter(([k, f]) => printable(f) && ![def.displayField, number, contact, def.companyField].includes(k)).slice(0, 60);
    const lists = mine.filter(([, f]) => f.type === 'one2many');
    if (fields.length) {
      if (g.label) blocks.push({ type: 'heading', text: g.label });
      blocks.push({ type: 'fields', fields: fields.map(([field]) => ({ field })) });
    }
    for (const [key, f] of lists) {
      const target = getModel(f.relation!)!;
      const usable = Object.entries(target.fields).filter(([k, x]) => k !== f.inverse && !x.hidden && !x.restricted && printable(x));
      const columns = (usable.some(([, x]) => x.list) ? usable.filter(([, x]) => x.list) : usable).slice(0, 5);
      if (columns.length) blocks.push({ type: 'heading', text: f.label }, { type: 'table', field: key, columns: columns.map(([field]) => ({ field })), sort: target.fields.sequence || target.fields.position ? '' : 'id', empty: 'Keine Einträge' });
    }
  }
  if (!blocks.length) blocks.push({ type: 'text', text: `{{${def.displayField}}}` });
  return specSchema.parse({
    title: `${def.label} ${number && number !== def.displayField ? '{{number}} – ' : ''}{{${def.displayField}}}`,
    recipient: contact ?? '',
    info: [...(number ? [{ label: def.fields.number.label, value: '{{number}}' }] : []), { label: 'Datum', value: '{{heute}}' }],
    blocks: blocks.slice(0, 60),
  });
}

/* ───────────── Drucken ───────────── */

interface Run {
  records: RecordsService;
  def: ModelDef;
  user: UserContext;
  row: Row;
  ctx: TemplateContext;
}

/** gespeichertes Dokument für einen Datensatz drucken */
export async function renderDocument(records: RecordsService, def: ModelDef, user: UserContext, id: number, documentId: number) {
  const [doc] = await db.select().from(printDocuments).where(and(eq(printDocuments.id, documentId), eq(printDocuments.active, true)));
  if (!doc || doc.model !== def.name) throw new UserError(`Diese Dokumentvorlage gibt es für ${def.labelPlural} nicht (mehr)`, 404);
  return renderSpec(records, def, user, id, doc.name, specSchema.parse(doc.spec));
}

export async function renderSpec(records: RecordsService, def: ModelDef, user: UserContext, id: number, name: string, spec: DocumentSpec): Promise<{ buf: Buffer; fileName: string }> {
  const row = (await records.read(def, user, id)) as Row;
  const run: Run = { records, def, user, row, ctx: { def, record: row, related: await related(records, def, user, row, spec), appUrl: appUrl() } };
  const fill = (t: string) => fillText(t, run.ctx).trim();

  const body: Content[] = [];
  let heading: Content | null = null;
  for (const b of spec.blocks) {
    if (!(await applies(run, b.when))) continue;
    if (b.type === 'heading') {
      // Überschrift erst mit dem nächsten Baustein: fällt der weg (leer), fällt sie mit weg
      heading = fill(b.text) ? { text: fill(b.text), style: 'section' } : null;
      continue;
    }
    const c = await content(run, b);
    if (!c) {
      heading = null;
      continue;
    }
    // Überschrift nicht allein am Seitenende: mit kurzen Bausteinen zusammenhalten, lange dürfen umbrechen
    if (heading) body.push(c.short ? { stack: [heading, c.node], unbreakable: true } : heading);
    if (!heading || !c.short) body.push(c.node);
    heading = null;
  }
  if (heading) body.push(heading);

  const companyId = def.name === 'company' ? id : typeof row.companyId === 'number' ? row.companyId : user.companyId;
  const [company] = await db.select().from(companies).where(eq(companies.id, companyId));
  const recipient = await address(run, spec.recipient);
  const buf = await renderLetter({
    design: (await loadLayout(db, company.id)).design,
    company,
    recipient,
    compact: !recipient.length,
    info: spec.info.map((i) => [i.label, fill(i.value)] as [string, string]).filter(([, v]) => v),
    subject: fill(spec.title) || name,
    body,
  });
  const display = String(row[def.displayField] ?? `#${id}`);
  // eslint-disable-next-line no-control-regex
  const file = (fill(spec.fileName) || `${name} ${display}`).replace(/[\u0000-\u001f<>:"/\\|?*]+/g, '_').slice(0, 180).trim();
  return { buf: Buffer.from(buf), fileName: `${file || 'Dokument'}.pdf` };
}

/** verknüpfte Datensätze, deren Felder vorkommen; ohne Leserecht bleiben sie leer */
async function related(records: RecordsService, def: ModelDef, user: UserContext, row: Row, spec: DocumentSpec) {
  const heads = new Set(
    [...placeholders(JSON.stringify(spec)).map((p) => p.path), ...spec.blocks.flatMap((b) => (b.type === 'fields' ? b.fields.map((f) => f.field) : []))].filter((p) => p.includes('.')).map((p) => p.split('.')[0]),
  );
  const out: NonNullable<TemplateContext['related']> = new Map();
  for (const head of heads) {
    const f = def.fields[head];
    const rel = f?.type === 'many2one' ? getModel(f.relation!) : undefined;
    if (rel) out.set(head, { def: rel, row: await readIfAllowed(records, rel, user, row[head]) });
  }
  return out;
}

async function readIfAllowed(records: RecordsService, def: ModelDef, user: UserContext, id: unknown): Promise<Row | null> {
  if (typeof id !== 'number' || !isModelOn(def.name) || !hasPermission(user.permissions, def.name, 'read')) return null;
  return (await records.read(def, user, id).catch((e) => (e instanceof NotFoundException ? null : Promise.reject(e)))) as Row | null;
}

async function address(run: Run, field: string): Promise<string[]> {
  if (!field) return [];
  const id = field === 'id' ? run.row.id : run.row[field];
  if (!id) return [];
  const p = field === 'id' ? run.row : await readIfAllowed(run.records, getModel('partner')!, run.user, id);
  if (p) return addressOf(p as unknown as Parameters<typeof addressOf>[0]);
  return [String(run.row._display?.[field] ?? '')].filter(Boolean);
}

/** Bedingung des Bausteins am Datensatz; ein Feld, das die druckende Person nicht sehen darf, trifft nicht zu */
async function applies(run: Run, conds: Condition[]): Promise<boolean> {
  if (!conds.length) return true;
  const { def, user } = run;
  const usable = conds.filter((c) => c.field === 'id' || def.fields[c.field]);
  if (usable.length < conds.length || usable.some((c) => hiddenFrom(run, c.field))) return false;
  const filters = conditionFilters(def, usable);
  return !!filters && (await run.records.list(def, user, { filters: { ...filters, id: String(run.row.id) }, active: 'all', limit: 1, offset: 0 })).items.length > 0;
}

const hiddenFrom = (run: Run, key: string, def = run.def) => {
  const r = def.fields[key]?.restricted;
  return !!r && !run.user.permissions.has('*') && !run.user.permissions.has(r.perm);
};

type Part = { node: Content; short: boolean } | null;

async function content(run: Run, b: Exclude<Block, { type: 'heading' }>): Promise<Part> {
  switch (b.type) {
    case 'text': {
      const node = richText(b.text, run.ctx);
      return node ? { node, short: b.text.length < 800 } : null;
    }
    case 'fields':
      return fieldList(run, b);
    case 'table':
      return table(run, b);
    case 'photos':
      return photos(run, b);
    case 'signature':
      return signature(run, b);
    case 'space':
      return { node: { text: '', margin: [0, mm(b.mm), 0, 0] }, short: true };
    case 'pagebreak':
      return { node: { text: '', pageBreak: 'after' }, short: false };
  }
}

/** Text mit Platzhaltern: Aufzählung (Zeile beginnt mit „- “) und **fett** – Zeichen aus den eingesetzten Werten wirken nicht */
function richText(template: string, ctx: TemplateContext): Content | null {
  if (!fillText(template, ctx).trim()) return null;
  const out: Content[] = [];
  let list: Content[] | null = null;
  for (const line of template.replace(/\r/g, '').split('\n')) {
    const item = /^\s*[-•]\s+/.exec(line);
    const parts = (item ? line.slice(item[0].length) : line).split('**');
    // eine ungerade Zahl von ** ist kein Paar: das letzte bleibt stehen
    if (parts.length % 2 === 0) parts.push(`${parts.splice(-2).join('**')}`);
    const runs = parts.map((p, i) => ({ text: fillText(p, ctx), bold: i % 2 === 1 }));
    // leere Zeile bleibt als Abstand; eine Zeile nur aus leeren Platzhaltern fällt weg
    if (!runs.some((r) => r.text.trim())) {
      if (line.trim()) continue;
      list = null;
      out.push({ text: ' ' });
      continue;
    }
    if (!item) {
      list = null;
      out.push({ text: runs });
    } else if (list) list.push({ text: runs });
    else out.push({ ul: (list = [{ text: runs }]) });
  }
  return { stack: out, margin: [0, 0, 0, mm(3)] };
}

function fieldList(run: Run, b: Extract<Block, { type: 'fields' }>): Part {
  const pairs: [string, string][] = [];
  for (const { field, label: own } of b.fields) {
    const r = resolveField(run.def, field);
    if (!r) continue; // Feld inzwischen gelöscht
    const row = r.head ? run.ctx.related?.get(r.head)?.row : run.row;
    const v = row ? textValue(r.f, r.key, row as Row) : '';
    if (v !== '' || !b.hideEmpty) pairs.push([own || r.f.label, v || '–']);
  }
  if (!pairs.length) return null;
  const cell = ([k, v]: [string, string]): Content[] => [{ text: k, color: GREY }, { text: v }];
  const body: Content[][] = [];
  if (b.columns === 2) for (let i = 0; i < pairs.length; i += 2) body.push([...cell(pairs[i]), ...(pairs[i + 1] ? cell(pairs[i + 1]) : ['', ''])]);
  else for (const p of pairs) body.push(cell(p));
  return { node: { table: { widths: b.columns === 2 ? [mm(30), '*', mm(30), '*'] : [mm(55), '*'], body }, layout: 'noBorders', margin: [0, 0, 0, mm(3)] }, short: body.length <= 25 };
}

async function table(run: Run, b: Extract<Block, { type: 'table' }>): Promise<Part> {
  const f = run.def.fields[b.field];
  const target = f?.type === 'one2many' ? getModel(f.relation!) : undefined;
  if (!target || !isModelOn(target.name) || !hasPermission(run.user.permissions, target.name, 'read')) return null;
  if (b.conditions.some((c) => !target.fields[c.field] && c.field !== 'id')) throw new UserError(`Tabelle „${f.label}“: ein Feld im Filter gibt es nicht mehr – bitte die Dokumentvorlage anpassen`);
  const filters = b.conditions.some((c) => hiddenFrom(run, c.field, target)) ? null : conditionFilters(target, b.conditions);
  const rows = filters ? ((await run.records.list(target, run.user, { filters: { ...filters, [f.inverse!]: String(run.row.id) }, active: 'true', sort: b.sort || undefined, limit: MAX_ROWS + 1, offset: 0 })).items as Row[]) : [];
  if (rows.length > MAX_ROWS) throw new UserError(`Tabelle „${f.label}“ hat mehr als ${MAX_ROWS} Zeilen – bitte in der Dokumentvorlage filtern`);
  if (!rows.length) return b.empty ? { node: { text: fillText(b.empty, run.ctx), color: GREY, margin: [0, 0, 0, mm(3)] }, short: true } : null;
  const cols = b.columns.map((c) => ({ ...c, f: target.fields[c.field] })).filter((c) => printable(c.f));
  if (!cols.length) return null;
  const right = (t: string) => (NUMERIC.includes(t) ? ('right' as const) : ('left' as const));
  const body: Content[][] = [
    cols.map((c) => ({ text: c.label || c.f.label, bold: true, fontSize: 8.5, color: GREY, alignment: right(c.f.type) })),
    ...rows.map((r) => cols.map((c) => ({ text: textValue(c.f, c.field, r), fontSize: 9, alignment: right(c.f.type) }))),
  ];
  if (cols.some((c) => c.sum)) {
    body.push(
      cols.map((c, i) => {
        if (!c.sum) return { text: i === 0 ? 'Summe' : '', bold: true, fontSize: 9 };
        const total = rows.reduce((n, r) => n + Math.round(Number(r[c.field] ?? 0) * 10000), 0) / 10000;
        return { text: textValue(c.f, c.field, { [c.field]: total }), bold: true, fontSize: 9, alignment: 'right' as const };
      }),
    );
  }
  const narrow = cols.map((c) => [...NUMERIC, 'date', 'datetime', 'bool'].includes(c.f.type));
  // mindestens eine Spalte füllt die Breite
  if (narrow.every(Boolean)) narrow[0] = false;
  return { node: { table: { headerRows: 1, dontBreakRows: true, widths: narrow.map((n) => (n ? 'auto' : '*')), body }, layout: 'lightHorizontalLines', margin: [0, 0, 0, mm(3)] }, short: rows.length <= 15 };
}

/** Bilder am Datensatz (Dateien ohne Zweck, d. h. ohne Unterschriften, verschickte PDFs usw.), höchstens 24 */
async function photos(run: Run, b: Extract<Block, { type: 'photos' }>): Promise<Part> {
  const found = await db
    .select({ id: attachments.id, size: attachments.size })
    .from(attachments)
    .where(and(eq(attachments.model, run.def.name), eq(attachments.recordId, Number(run.row.id)), inArray(attachments.mimeType, ['image/png', 'image/jpeg']), or(isNull(attachments.purpose), ne(attachments.purpose, 'signature'))))
    .orderBy(asc(attachments.createdAt), asc(attachments.id))
    .limit(24);
  // erst die Größen, dann die Bilder: zusammen höchstens 60 MB im Speicher
  let sum = 0;
  const ids = found.filter((p) => (sum += p.size) <= 60_000_000).map((p) => p.id);
  if (!ids.length) return null;
  const files = await db.select({ name: attachments.name, mimeType: attachments.mimeType, data: attachments.data }).from(attachments).where(inArray(attachments.id, ids)).orderBy(asc(attachments.createdAt), asc(attachments.id));
  const width = (mm(165) - (b.perRow - 1) * 8) / b.perRow;
  const cells: Content[] = files
    .filter((p) => isRenderableImage(p.data, p.mimeType) && !(p.mimeType === 'image/png' && tooManyPixels(p.data, true)))
    .map((p) => ({
      stack: [
        { image: `data:${p.mimeType};base64,${p.data.toString('base64')}`, fit: [width - 8, mm([200, 70, 50][b.perRow - 1])] },
        ...(b.names ? [{ text: p.name, fontSize: 7, color: GREY, margin: [0, 2, 0, 0] as [number, number, number, number] }] : []),
      ],
      margin: [0, 0, 0, 8],
    }));
  if (!cells.length) return null;
  const rows: Content[][] = [];
  for (let i = 0; i < cells.length; i += b.perRow) rows.push(Array.from({ length: b.perRow }, (_, n) => cells[i + n] ?? { text: '' }));
  return { node: { table: { widths: Array.from({ length: b.perRow }, () => '*'), body: rows, dontBreakRows: true }, layout: 'noBorders' }, short: rows.length === 1 && b.perRow > 1 };
}

async function signature(run: Run, b: Extract<Block, { type: 'signature' }>): Promise<Part> {
  let image: string | null = null;
  if (b.captured) {
    const [s] = await db
      .select({ data: attachments.data })
      .from(attachments)
      .where(and(eq(attachments.model, run.def.name), eq(attachments.recordId, Number(run.row.id)), eq(attachments.purpose, 'signature'), eq(attachments.mimeType, 'image/png')))
      .orderBy(desc(attachments.createdAt), desc(attachments.id))
      .limit(1);
    if (s && isRenderableImage(s.data, 'image/png') && !tooManyPixels(s.data, true)) image = `data:image/png;base64,${s.data.toString('base64')}`;
  }
  const n = b.lines.length;
  const width = Math.min((mm(165) - (n - 1) * mm(8)) / n, mm(80));
  return {
    node: {
      unbreakable: true,
      columnGap: mm(8),
      columns: b.lines.map((l, i) => ({
        width,
        stack: [
          i === 0 && image ? { image, fit: [width, mm(20)], margin: [0, mm(2), 0, 0] } : { text: '', margin: [0, mm(n && image ? 22 : 18), 0, 0] },
          { canvas: [{ type: 'line', x1: 0, y1: 2, x2: width, y2: 2, lineWidth: 0.6, lineColor: GREY }] },
          { text: fillText(l, run.ctx), fontSize: 8, color: GREY, margin: [0, 2, 0, 0] },
        ],
      })) as Content[],
      margin: [0, 0, 0, mm(3)],
    } as Content,
    short: true,
  };
}
