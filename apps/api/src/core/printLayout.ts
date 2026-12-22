/**
 * Druckvorlagen: Aussehen der Schreiben ohne Programmierung (Einstellungen › Druckvorlagen).
 *  - design     Briefbogen für alle Schreiben (renderLetter): Logo, Farben, Schrift, Kopf- und Fußzeile
 *  - documents  Angebot, Auftragsbestätigung, Rechnung, Bestellung: Spalten, Angaben rechts oben und Bausteine –
 *               Reihenfolge, ausblenden, eigene Bezeichnung; eigene Felder von Beleg und Positionen lassen sich zuschalten
 *
 * Gespeichert wird nur, was abweicht. Was der Beleg enthalten muss (`locked`, z. B. Pflichtangaben nach § 14 UStG), lässt sich
 * nicht ausblenden – geprüft beim Speichern und noch einmal beim Drucken. Pflichtangaben des Unternehmens (Name, Anschrift,
 * Register, Geschäftsführung, Steuernummer) stehen immer im Fuß.
 * Gelesen wird bei jedem Druck aus der Datenbank; gebuchte Rechnungen kommen aus dem Archiv und bleiben, wie sie sind.
 */
import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '../db/client';
import { printLayouts, printLogos } from '../db/schema';
import { UserError } from './errors';
import type { FieldDef } from './model';
import { BRAND, type Design, FONTS, STANDARD_DESIGN, textValue } from './pdf';
import { getModel } from './registry';

/* ───────────── Was es gibt ───────────── */

export type DocKind = 'quote' | 'order' | 'invoice' | 'purchase';

export interface PrintItem {
  key: string;
  label: string;
  /** gehört zwingend auf den Beleg: nicht ausblendbar */
  locked?: boolean;
  /** ohne Anpassung ausgeblendet */
  off?: boolean;
  /** eigenes Feld (Kürzel im JSONB `custom`) */
  custom?: string;
}

interface DocDef {
  label: string;
  model: string;
  lineModel: string;
  columns: PrintItem[];
  info: PrintItem[];
  blocks: PrintItem[];
}

const COLUMNS: PrintItem[] = [
  { key: 'pos', label: 'Pos.' },
  { key: 'code', label: 'Artikel-Nr.', off: true },
  { key: 'description', label: 'Beschreibung', locked: true },
  { key: 'quantity', label: 'Menge', locked: true },
  { key: 'uom', label: 'Einheit', locked: true },
  { key: 'unitPrice', label: 'Einzelpreis', locked: true },
  { key: 'discount', label: 'Rabatt', off: true },
  { key: 'taxRate', label: 'USt', off: true },
  { key: 'subtotal', label: 'Betrag', locked: true },
];
/** bei Angebot, Auftrag und Bestellung dürfen Preise und Mengen wegfallen (z. B. Pauschalangebot nur mit Summe) */
const freeColumns = (without: string[] = []) => COLUMNS.filter((c) => !without.includes(c.key)).map((c) => ({ ...c, locked: c.key === 'description' }));

const ORDER_INFO: PrintItem[] = [
  { key: 'number', label: 'Nummer', locked: true },
  { key: 'date', label: 'Datum', locked: true },
  { key: 'customerNumber', label: 'Kunden-Nr.' },
  { key: 'customerRef', label: 'Ihre Bestellung' },
  { key: 'frameOrderRef', label: 'Rahmenvertrag' },
  { key: 'project', label: 'Projekt', off: true },
];
const ORDER_BLOCKS: PrintItem[] = [
  { key: 'salutation', label: 'Anrede' },
  { key: 'intro', label: 'Einleitung' },
  { key: 'positions', label: 'Positionen', locked: true },
  { key: 'summary', label: 'Zusammenstellung der Titel' },
  { key: 'totals', label: 'Summen', locked: true },
  { key: 'options', label: 'Wahlpositionen', locked: true },
  { key: 'notes', label: 'Hinweise (Zahlungsziel, § 13b UStG …)', locked: true },
  { key: 'closing', label: 'Schlusstext' },
  { key: 'greeting', label: 'Grußformel' },
];

export const DOCUMENTS: Record<DocKind, DocDef> = {
  quote: {
    label: 'Angebot',
    model: 'sale_order',
    lineModel: 'sale_order_line',
    columns: freeColumns(),
    info: [...ORDER_INFO, { key: 'validUntil', label: 'Gültig bis' }],
    blocks: [...ORDER_BLOCKS, { key: 'signature', label: 'Unterschrift des Auftraggebers', off: true }],
  },
  order: { label: 'Auftragsbestätigung', model: 'sale_order', lineModel: 'sale_order_line', columns: freeColumns(), info: ORDER_INFO, blocks: ORDER_BLOCKS },
  invoice: {
    label: 'Rechnung',
    model: 'invoice',
    lineModel: 'invoice_line',
    columns: COLUMNS,
    info: [
      { key: 'number', label: 'Rechnungs-Nr.', locked: true },
      { key: 'date', label: 'Datum', locked: true },
      { key: 'customerNumber', label: 'Kunden-Nr.' },
      { key: 'customerRef', label: 'Ihre Bestellung' },
      { key: 'frameOrderRef', label: 'Rahmenvertrag' },
      { key: 'order', label: 'Unser Auftrag' },
      { key: 'period', label: 'Leistungszeitraum', locked: true },
      { key: 'project', label: 'Projekt', off: true },
    ],
    blocks: [
      { key: 'salutation', label: 'Anrede' },
      { key: 'intro', label: 'Einleitung' },
      { key: 'positions', label: 'Positionen', locked: true },
      { key: 'totals', label: 'Summen und Umsatzsteuer', locked: true },
      { key: 'notes', label: 'Steuer- und Zahlungshinweise', locked: true },
      { key: 'closing', label: 'Schlusstext' },
      { key: 'companyNote', label: 'Hinweis des Unternehmens (z. B. Abtretung)', locked: true },
      { key: 'greeting', label: 'Grußformel' },
    ],
  },
  purchase: {
    label: 'Bestellung',
    model: 'purchase_order',
    lineModel: 'purchase_order_line',
    columns: freeColumns(['discount']),
    info: [
      { key: 'number', label: 'Nummer', locked: true },
      { key: 'date', label: 'Datum', locked: true },
      { key: 'supplierRef', label: 'Unsere Kunden-Nr. bei Ihnen' },
      { key: 'expectedDate', label: 'Liefertermin' },
      { key: 'location', label: 'Lieferort' },
    ],
    blocks: [
      { key: 'salutation', label: 'Anrede' },
      { key: 'intro', label: 'Einleitung', locked: true },
      { key: 'positions', label: 'Positionen', locked: true },
      { key: 'totals', label: 'Summen' },
      { key: 'notes', label: 'Hinweise und Notizen', locked: true },
      { key: 'greeting', label: 'Grußformel' },
    ],
  },
};
export const DOC_KINDS = Object.keys(DOCUMENTS) as DocKind[];

/** eigene Felder, die sich als kurzer Text drucken lassen (keine Verweise: Namen fremder Datensätze gehören nicht ungeprüft auf Belege) */
const PRINTABLE = ['char', 'text', 'int', 'decimal', 'money', 'minutes', 'date', 'datetime', 'bool', 'selection', 'multiselect', 'email', 'phone', 'url'];
const customItems = (model: string): PrintItem[] =>
  Object.entries(getModel(model)?.fields ?? {})
    .filter(([, f]) => f.custom && PRINTABLE.includes(f.type))
    .map(([key, f]) => ({ key, label: f.label, off: true, custom: f.custom }));

const PARTS = ['columns', 'info', 'blocks'] as const;
type Part = (typeof PARTS)[number];

/** alles, was sich auf einem Beleg anordnen lässt, in der Reihenfolge des Standards – mit den eigenen Feldern */
export function catalog(kind: DocKind): Pick<DocDef, Part | 'label'> {
  const d = DOCUMENTS[kind];
  const last = d.columns.length - 1;
  return {
    label: d.label,
    columns: [...d.columns.slice(0, last), ...customItems(d.lineModel), d.columns[last]],
    info: [...d.info, ...customItems(d.model)],
    blocks: d.blocks,
  };
}

/* ───────────── Prüfen ───────────── */

const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Farbe bitte als #RRGGBB');
const designSchema = z
  .object({
    logo: z.number().int().positive().nullable(),
    logoPosition: z.enum(['left', 'right']),
    logoHeight: z.number().min(8).max(35),
    accent: color,
    bar: color.nullable(),
    font: z.enum(Object.keys(FONTS) as [string, ...string[]]),
    showName: z.boolean(),
    showAddress: z.boolean(),
    headerText: z.string().trim().max(80, 'Zeile im Kopf: höchstens 80 Zeichen'),
    footerText: z.string().trim().max(200, 'Zeile im Fuß: höchstens 200 Zeichen'),
    footerContact: z.boolean(),
    footerBank: z.boolean(),
    foldMarks: z.boolean(),
  })
  .partial()
  .strict();
const itemSchema = z.object({ key: z.string().max(80), label: z.string().trim().max(40, 'Bezeichnung: höchstens 40 Zeichen').optional(), hidden: z.boolean().optional() }).strict();
const items = z.array(itemSchema).max(60);
const docSchema = z.object({ columns: items, info: items, blocks: items }).partial().strict();
const specSchema = z.object({ design: designSchema.optional(), documents: z.partialRecord(z.enum(DOC_KINDS as [DocKind, ...DocKind[]]), docSchema).optional() }).strict();
export type PrintSpec = z.infer<typeof specSchema>;

const bad = (msg: string) => new UserError(msg, 400, { spec: msg });
/** nutzbare Breite im Text (A4, Ränder nach DIN 5008) und was die Beschreibung mindestens braucht, in mm */
const TEXT_WIDTH = 165;
const MIN_DESCRIPTION = 25;
/** Innenabstand links und rechts je Spalte (pdfmake: 2 × 4 pt) */
const PADDING = 2.8;
const MAX_INFO = 10;
export const COLUMN_WIDTH: Record<string, number> = { pos: 9, code: 18, quantity: 16, uom: 13, unitPrice: 22, discount: 13, taxRate: 11, subtotal: 24 };
export const CUSTOM_WIDTH = 24;

/** Eingabe prüfen (Speichern und Vorschau); Fehler nennen Beleg und Zeile */
export async function checkSpec(tx: Tx, input: unknown): Promise<PrintSpec> {
  const r = specSchema.safeParse(input ?? {});
  if (!r.success) throw bad(r.error.issues[0].message.startsWith('Invalid') || r.error.issues[0].message.startsWith('Unrecognized') ? `Druckvorlage ungültig (${r.error.issues[0].path.join('.')})` : r.error.issues[0].message);
  const spec = r.data;
  if (spec.design?.logo) {
    const [l] = await tx.select({ id: printLogos.id }).from(printLogos).where(eq(printLogos.id, spec.design.logo));
    if (!l) throw bad('Das Logo gibt es nicht mehr – bitte neu hochladen');
  }
  for (const [kind, doc] of Object.entries(spec.documents ?? {}) as [DocKind, z.infer<typeof docSchema>][]) {
    const cat = catalog(kind);
    for (const part of PARTS) {
      const list = doc[part];
      if (!list) continue;
      if (new Set(list.map((i) => i.key)).size !== list.length) throw bad(`${cat.label}: Eintrag doppelt`);
      for (const i of list) {
        const known = cat[part].find((c) => c.key === i.key);
        if (known?.locked && i.hidden) throw bad(`${cat.label}: „${known.label}“ gehört auf den Beleg und lässt sich nicht ausblenden`);
      }
      // Felder, die es nicht mehr gibt (eigenes Feld gelöscht), fallen still weg
      doc[part] = list.filter((i) => cat[part].some((c) => c.key === i.key));
    }
    const res = resolve(kind, spec);
    const used = res.columns.reduce((n, c) => n + (c.key === 'description' ? 0 : (COLUMN_WIDTH[c.key] ?? CUSTOM_WIDTH)), 0);
    if (TEXT_WIDTH - used - res.columns.length * PADDING < MIN_DESCRIPTION) throw bad(`${cat.label}: zu viele Spalten – für die Beschreibung bleibt kein Platz. Bitte eine Spalte ausblenden`);
    if (res.info.length > MAX_INFO) throw bad(`${cat.label}: höchstens ${MAX_INFO} Angaben rechts oben`);
  }
  return spec;
}

/* ───────────── Anwenden ───────────── */

export interface ResolvedDoc {
  kind: DocKind;
  /** sichtbare Einträge in Reihenfolge */
  columns: PrintItem[];
  info: PrintItem[];
  blocks: PrintItem[];
}

/** gespeicherte Reihenfolge über den Standard gelegt; Neues steht hinter seinem Vorgänger aus dem Standard */
function merge(all: PrintItem[], saved: z.infer<typeof items> | undefined): PrintItem[] {
  if (!saved) return all.filter((c) => !c.off);
  const out: (PrintItem & { hidden: boolean })[] = [];
  for (const s of saved) {
    const c = all.find((x) => x.key === s.key);
    if (c) out.push({ ...c, label: s.label || c.label, hidden: !c.locked && !!s.hidden });
  }
  all.forEach((c, n) => {
    if (out.some((o) => o.key === c.key)) return;
    const before = all.slice(0, n).reverse().find((p) => out.some((o) => o.key === p.key));
    out.splice(before ? out.findIndex((o) => o.key === before.key) + 1 : 0, 0, { ...c, hidden: !!c.off });
  });
  return out.filter((o) => !o.hidden);
}

function resolve(kind: DocKind, spec: PrintSpec): ResolvedDoc {
  const cat = catalog(kind);
  const saved = spec.documents?.[kind];
  // „Pos.“ steht immer vorn und der Betrag hinten: Titel und Zwischensummen laufen über die Spalten dazwischen
  const place = (c: PrintItem) => (c.key === 'pos' ? 0 : c.key === 'subtotal' ? 2 : 1);
  return {
    kind,
    columns: merge(cat.columns, saved?.columns).sort((a, b) => place(a) - place(b)),
    info: merge(cat.info, saved?.info),
    blocks: merge(cat.blocks, saved?.blocks),
  };
}

export interface PrintLayout {
  design: Design;
  doc: (kind: DocKind) => ResolvedDoc;
}

export async function layoutOf(tx: Tx, spec: PrintSpec): Promise<PrintLayout> {
  const { logo, ...rest } = spec.design ?? {};
  const [img] = logo ? await tx.select().from(printLogos).where(eq(printLogos.id, logo)) : [];
  const design = { ...STANDARD_DESIGN, ...rest, logo: img ? `data:${img.mimeType};base64,${img.data.toString('base64')}` : null } as Design;
  return { design, doc: (kind) => resolve(kind, spec) };
}

export const STANDARD_LAYOUT: PrintLayout = { design: STANDARD_DESIGN, doc: (kind) => resolve(kind, {}) };

/** Vorlage des Unternehmens, sonst die für alle, sonst der Standard */
export async function loadLayout(tx: Tx, companyId: number | null | undefined): Promise<PrintLayout> {
  const [row] = await tx
    .select({ spec: printLayouts.spec })
    .from(printLayouts)
    .where(and(eq(printLayouts.active, true), companyId ? or(eq(printLayouts.companyId, companyId), isNull(printLayouts.companyId)) : isNull(printLayouts.companyId)))
    .orderBy(sql`${printLayouts.companyId} nulls last`)
    .limit(1);
  return row ? layoutOf(tx, row.spec as PrintSpec) : STANDARD_LAYOUT;
}

/** Wert eines eigenen Feldes als Text */
export function customText(kind: DocKind, on: 'model' | 'lineModel', item: PrintItem, custom: unknown): string {
  const f: FieldDef | undefined = getModel(DOCUMENTS[kind][on])?.fields[item.key];
  const v = (custom as Record<string, unknown> | null | undefined)?.[item.custom!];
  return f && v !== undefined ? textValue(f, item.key, { [item.key]: v }) : '';
}

/** Angaben rechts oben: vorhandene Werte in der Reihenfolge der Vorlage, leere fallen weg. `labels`: Bezeichnung je nach Beleg (Angebots-Nr. …) */
export function infoRows(doc: ResolvedDoc, values: Record<string, string | null | undefined>, custom: unknown, labels: Record<string, string> = {}): [string, string][] {
  const standard = DOCUMENTS[doc.kind].info;
  return doc.info.flatMap((i): [string, string][] => {
    const v = i.custom ? customText(doc.kind, 'model', i, custom) : values[i.key];
    if (v === null || v === undefined || (v === '' && !i.locked)) return [];
    if (v === '' && i.key !== 'number') return [];
    const renamed = i.label !== standard.find((s) => s.key === i.key)?.label;
    return [[renamed ? i.label : (labels[i.key] ?? i.label), v]];
  });
}

/** Bausteine in der Reihenfolge der Vorlage */
export const arrange = <T>(doc: ResolvedDoc, parts: Record<string, T[]>): T[] => doc.blocks.flatMap((b) => parts[b.key] ?? []);

/** Auswahl für den Editor */
export const catalogForEditor = () => ({
  design: { ...STANDARD_DESIGN, logo: null },
  fonts: Object.entries(FONTS).map(([key, f]) => [key, f.label]),
  accent: BRAND,
  documents: DOC_KINDS.map((key) => {
    const { label, ...parts } = catalog(key);
    return { key, label, ...parts };
  }),
});
