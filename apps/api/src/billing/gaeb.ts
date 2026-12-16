/**
 * GAEB DA XML 3.x: Leistungsverzeichnis (X81–X86) als Angebot einlesen und das Angebot als Angebotsabgabe (X84) ausgeben.
 *
 * Einlesen: Titel/Lose (BoQCtgy) werden Überschriften, Positionen (Item) Auftragspositionen mit Ordnungszahl, Kurz- und
 * Langtext, Menge, Einheit und – wenn die Datei welche hat – Einheitspreis; Hinweistexte (Remark, Ausführungsbeschreibung)
 * werden Hinweiszeilen. Bedarfspositionen ohne Gesamtbetrag und Wahlpositionen zählen nicht zur Summe.
 * Ausgeben (X84): dieselbe Gliederung mit den IDs der eingelesenen Datei, Einheitspreis und Gesamtbetrag je Position und
 * Summen je Titel – so ordnet die AVA-Software des Auftraggebers das Angebot ihrem Leistungsverzeichnis zu.
 *
 * Nur DA XML 3.0–3.3 (das heutige Format); GAEB 90/2000 und DA XML 2.x lehnen wir mit klarer Meldung ab.
 * Gelesen wird ohne DTD und Entitäten (Dateien mit DOCTYPE werden abgewiesen).
 */
import { and, asc, eq } from 'drizzle-orm';
import { XMLParser } from 'fast-xml-parser';
import type { Tx } from '../db/client';
import { companies, saleOrderLines, saleOrders, uoms, type GaebBreakdown, type GaebLineInfo, type GaebOrderInfo } from '../db/schema';
import { UserError } from '../core/errors';
import { lvStructure } from './structure';

/* ───────────── XML lesen ───────────── */

interface XNode {
  name: string;
  attrs: Record<string, string>;
  children: XNode[];
  /** Textknoten (#text) */
  text?: string;
}

const parser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '',
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  processEntities: false,
});

/** die fünf XML-Entitäten und Zeichenreferenzen – mehr kennt GAEB nicht (ohne DTD) */
const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
    const k = e.toLowerCase();
    if (k.startsWith('#x')) return String.fromCodePoint(parseInt(k.slice(2), 16));
    if (k.startsWith('#')) return String.fromCodePoint(parseInt(k.slice(1), 10));
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[k] ?? '';
  });

function toNodes(raw: unknown[]): XNode[] {
  const out: XNode[] = [];
  for (const entry of raw as Record<string, unknown>[]) {
    for (const [key, value] of Object.entries(entry)) {
      if (key === ':@' || key.startsWith('?')) continue;
      if (key === '#text') {
        out.push({ name: '#text', attrs: {}, children: [], text: decode(String(value)) });
        continue;
      }
      const attrs: Record<string, string> = {};
      for (const [a, v] of Object.entries((entry[':@'] as Record<string, unknown>) ?? {})) attrs[a.replace(/^.*:/, '')] = decode(String(v));
      out.push({ name: key, attrs, children: toNodes(Array.isArray(value) ? value : []) });
    }
  }
  return out;
}

const kids = (n: XNode | undefined, name: string) => n?.children.filter((c) => c.name === name) ?? [];
const kid = (n: XNode | undefined, ...path: string[]) => path.reduce<XNode | undefined>((x, p) => kids(x, p)[0], n);
/** reiner Text eines einfachen Elements (Menge, Einheit, Preis) */
const val = (n: XNode | undefined, ...path: string[]) => {
  const el = kid(n, ...path);
  if (!el) return undefined;
  const t = el.children
    .filter((c) => c.name === '#text')
    .map((c) => c.text)
    .join('')
    .trim();
  return t || undefined;
};

const BLOCK = new Set(['p', 'div', 'li', 'tr', 'table', 'ul', 'ol', 'h1', 'h2', 'h3', 'h4', 'TextComplement']);

/** Formatierter GAEB-Text (p, span, br, Tabellen, Ergänzungen) als Klartext mit Zeilenumbrüchen */
export function plainText(n: XNode | undefined): string {
  if (!n) return '';
  let out = '';
  const walk = (x: XNode) => {
    if (x.name === '#text') {
      const t = (x.text ?? '').replace(/\s+/g, ' ');
      // Einrückung zwischen Absätzen ist kein Text
      if (t.trim() || (out && !out.endsWith('\n'))) out += t;
      return;
    }
    if (x.name === 'br') {
      out += '\n';
      return;
    }
    if (['image', 'img', 'ComplBodyDec', 'ComplBodyInt'].includes(x.name)) return;
    const block = BLOCK.has(x.name);
    // ein Absatz = eine Zeile; ein leerer Absatz = Leerzeile
    if (block && out && !out.endsWith('\n')) out += '\n';
    if (x.name === 'td' || x.name === 'th') out += ' ';
    const before = out.length;
    x.children.forEach(walk);
    if (block && (out.length === before || !out.endsWith('\n'))) out += '\n';
  };
  n.children.forEach(walk);
  return out
    .split('\n')
    .map((l) => l.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** einzeilig, höchstens `max` Zeichen (am Wortende gekürzt) */
function oneLine(s: string, max = 500) {
  const t = s.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), max - 40))}…`;
}

/* ───────────── Einlesen ───────────── */

export interface GaebLine {
  displayType: 'section' | 'item' | 'note';
  level: number;
  positionNo: string | null;
  description: string;
  longText: string | null;
  quantity: number;
  /** Menge laut Datei, wenn genauer als zwei Nachkommastellen */
  rounded: boolean;
  unit: string | null;
  unitPrice: number | null;
  optional: boolean;
  gaeb: GaebLineInfo;
}

export interface GaebDocument {
  info: GaebOrderInfo;
  lines: GaebLine[];
  /** Zuschlagspositionen, als Hinweis übernommen */
  markups: number;
}

const PHASES = ['81', '82', '83', '84', '85', '86'];

export function parseGaeb(data: Buffer, fileName = ''): GaebDocument {
  const head = data.subarray(0, 4096).toString('latin1');
  if (/^\s*#begin\[GAEB\]/i.test(head) || /\.(p|d)8\d$/i.test(fileName)) {
    throw new UserError('GAEB 90 und GAEB 2000 (Dateien .D83/.P83) werden nicht unterstützt – bitte das Leistungsverzeichnis als GAEB DA XML (.X83) anfordern', 400);
  }
  const text = data.toString('utf8').replace(/^﻿/, '');
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new UserError('Die Datei enthält eine DTD – das ist in GAEB-Dateien nicht vorgesehen und wird aus Sicherheitsgründen nicht gelesen', 400);
  let nodes: XNode[];
  try {
    nodes = toNodes(parser.parse(text) as unknown[]);
  } catch {
    throw new UserError('Die Datei ist kein lesbares XML', 400);
  }
  const root = nodes.find((n) => n.name === 'GAEB');
  if (!root) throw new UserError('Keine GAEB-Datei (Element „GAEB“ fehlt)', 400);
  const version = val(root, 'GAEBInfo', 'Version') ?? '';
  if (!/^3\./.test(version)) {
    throw new UserError(`GAEB DA XML ${version || '(ohne Version)'} wird nicht unterstützt – bitte als DA XML 3.x (3.0 bis 3.3) anfordern`, 400);
  }
  const award = kid(root, 'Award');
  const boq = kid(award, 'BoQ');
  if (!award || !boq) throw new UserError('Die Datei enthält kein Leistungsverzeichnis (Award/BoQ fehlt)', 400);
  const ext = /\.x(8\d)$/i.exec(fileName)?.[1];
  const phase = val(award, 'DP') ?? ext ?? '';
  if (!PHASES.includes(phase)) {
    throw new UserError(`Austauschphase ${phase ? `X${phase}` : 'unbekannt'}: eingelesen werden Leistungsverzeichnisse X81 bis X86 (meist X83 Angebotsaufforderung)`, 400);
  }

  const boqInfo = kid(boq, 'BoQInfo');
  const bkdn: GaebBreakdown[] = kids(boqInfo, 'BoQBkdn').map((b) => ({
    type: (val(b, 'Type') ?? 'BoQLevel') as GaebBreakdown['type'],
    length: Number(val(b, 'Length') ?? 0) || 0,
    num: (val(b, 'Num') ?? 'Yes') !== 'No',
    ...(val(b, 'LblBoQBkdn') ? { label: val(b, 'LblBoQBkdn') } : {}),
  }));
  const own = kid(award, 'OWN');
  const prj = kid(root, 'PrjInfo');
  const awardInfo = kid(award, 'AwardInfo');
  const info: GaebOrderInfo = {
    phase,
    version,
    file: fileName || undefined,
    boqId: boq.attrs.ID,
    name: val(boqInfo, 'Name'),
    label: val(boqInfo, 'LblBoQ'),
    projectName: val(prj, 'NamePrj'),
    projectLabel: val(prj, 'LblPrj'),
    projectId: val(prj, 'PrjID'),
    awardNo: val(own, 'AwardNo'),
    dpNo: val(own, 'DPNo'),
    currency: val(awardInfo, 'Cur') ?? val(prj, 'Cur'),
    currencyLabel: val(awardInfo, 'CurLbl') ?? val(prj, 'CurLbl'),
    bkdn,
  };
  if (info.currency && info.currency !== 'EUR') throw new UserError(`Das Leistungsverzeichnis ist in ${info.currency} – Angebote rechnet Kraken in Euro`, 400);

  const lines: GaebLine[] = [];
  let markups = 0;
  const note = (n: XNode, level: number, prefix = '') => {
    const desc = kid(n, 'Description');
    const full = [plainText(kid(desc, 'CompleteText', 'OutlineText')) || plainText(kid(desc, 'OutlineText')), plainText(kid(desc, 'CompleteText', 'DetailTxt'))]
      .filter(Boolean)
      .join('\n');
    const body = full || plainText(n);
    if (!body) return;
    const [first, ...rest] = body.split('\n');
    lines.push({
      displayType: 'note',
      level,
      positionNo: null,
      description: oneLine(`${prefix}${first}`),
      longText: rest.join('\n').trim() || null,
      quantity: 0,
      rounded: false,
      unit: null,
      unitPrice: null,
      optional: false,
      gaeb: { ...(n.attrs.ID ? { id: n.attrs.ID } : {}) },
    });
  };
  const item = (n: XNode, oz: string[], level: number) => {
    const rno = n.attrs.RNoPart ?? '';
    const desc = kid(n, 'Description');
    const short = plainText(kid(desc, 'CompleteText', 'OutlineText', 'OutlTxt', 'TextOutlTxt')) || plainText(kid(desc, 'CompleteText', 'OutlineText')) || plainText(kid(desc, 'OutlineText'));
    const long = plainText(kid(desc, 'CompleteText', 'DetailTxt'));
    const qtyRaw = val(n, 'Qty');
    const qty = Number(qtyRaw ?? 0) || 0;
    const rounded = Math.abs(Math.round(qty * 100) - qty * 100) > 1e-6;
    const up = val(n, 'UP');
    const provis = val(n, 'Provis');
    const alt = Number(val(n, 'ALNSerNo') ?? 0) > 0;
    const lumpSum = (val(n, 'LumpSumItem') ?? 'No') === 'Yes';
    const qtyTbd = (val(n, 'QtyTBD') ?? 'No') === 'Yes';
    const positionNo = [...oz, rno].filter(Boolean).join('.') + (n.attrs.RNoIndex ? n.attrs.RNoIndex : '');
    const shortLine = short || long.split('\n')[0] || `Position ${positionNo}`;
    lines.push({
      displayType: 'item',
      level,
      positionNo: positionNo.slice(0, 30) || null,
      description: oneLine(shortLine),
      longText: long && long !== shortLine ? long : null,
      quantity: Math.round(qty * 100) / 100,
      rounded,
      unit: val(n, 'QU') ?? null,
      unitPrice: up !== undefined && Number.isFinite(Number(up)) ? Number(up) : null,
      optional: provis === 'WithoutTotal' || alt,
      gaeb: {
        ...(n.attrs.ID ? { id: n.attrs.ID } : {}),
        rno,
        ...(n.attrs.RNoIndex ? { rnoIndex: n.attrs.RNoIndex } : {}),
        ...(rounded && qtyRaw ? { qty: qtyRaw } : {}),
        ...(provis ? { provis } : {}),
        ...(alt ? { alternative: true } : {}),
        ...(lumpSum ? { lumpSum } : {}),
        ...(qtyTbd ? { qtyTbd } : {}),
      },
    });
  };
  const body = (n: XNode, oz: string[], depth: number) => {
    for (const c of n.children) {
      if (c.name === 'BoQCtgy') {
        const rno = c.attrs.RNoPart ?? '';
        const path = rno ? [...oz, rno] : oz;
        const label = oneLine(plainText(kid(c, 'LblTx')));
        lines.push({
          displayType: 'section',
          level: Math.min(5, depth + 1),
          positionNo: path.join('.').slice(0, 30) || null,
          description: label || `Titel ${path.join('.')}`.trim(),
          longText: null,
          quantity: 0,
          rounded: false,
          unit: null,
          unitPrice: null,
          optional: false,
          gaeb: { ...(c.attrs.ID ? { id: c.attrs.ID } : {}), rno },
        });
        for (const b of kids(c, 'BoQBody')) body(b, path, depth + 1);
      } else if (c.name === 'Itemlist') {
        for (const e of c.children) {
          if (e.name === 'Item') item(e, oz, depth);
          else if (e.name === 'MarkupItem') {
            markups++;
            note(e, depth, 'Zuschlagsposition: ');
          } else if (e.name !== '#text' && kid(e, 'Description')) note(e, depth);
        }
      } else if (c.name === 'Item') item(c, oz, depth);
    }
  };
  const top = kid(boq, 'BoQBody');
  if (top) body(top, [], 0);
  if (!lines.some((l) => l.displayType === 'item')) throw new UserError('Das Leistungsverzeichnis enthält keine Positionen', 400);
  return { info, lines, markups };
}

/** Einheiten aus dem LV, wie sie in Leistungsverzeichnissen üblich sind, auf die Einheiten in Kraken abbilden */
const UNIT_ALIASES: Record<string, string> = {
  st: 'stk',
  stck: 'stk',
  'stück': 'stk',
  stueck: 'stk',
  std: 'h',
  stunde: 'h',
  m2: 'm²',
  qm: 'm²',
  m3: 'm³',
  cbm: 'm³',
  lfm: 'm',
  lfdm: 'm',
  lm: 'm',
  pa: 'psch',
  pau: 'psch',
  pausch: 'psch',
  pauschal: 'psch',
  ps: 'psch',
  to: 't',
  tg: 'tag',
  ltr: 'l',
};

export function unitMatcher(list: { id: number; symbol: string; name: string }[]) {
  const index = new Map<string, number>();
  for (const u of list) {
    index.set(u.name.toLowerCase(), u.id);
    index.set(u.symbol.toLowerCase(), u.id);
  }
  return (unit: string | null) => {
    if (!unit) return null;
    const k = unit.trim().toLowerCase().replace(/\.$/, '');
    return index.get(k) ?? index.get(UNIT_ALIASES[k] ?? '') ?? null;
  };
}

export interface GaebImportResult {
  phase: string;
  version: string;
  sections: number;
  items: number;
  notes: number;
  priced: number;
  markups: number;
  rounded: number;
  unknownUnits: string[];
}

/** Leistungsverzeichnis in ein Angebot (Entwurf) übernehmen; `replace` = vorhandene Positionen vorher löschen */
export async function importGaeb(tx: Tx, orderId: number, file: { name: string; data: Buffer }, opts: { replace: boolean; userId: number }): Promise<GaebImportResult> {
  const [order] = await tx.select().from(saleOrders).where(eq(saleOrders.id, orderId)).for('update');
  if (!order || order.state !== 'draft') throw new UserError('Ein Leistungsverzeichnis lässt sich nur in ein Angebot im Entwurf einlesen', 409);
  const doc = parseGaeb(file.data, file.name);
  const existing = await tx.select({ id: saleOrderLines.id }).from(saleOrderLines).where(eq(saleOrderLines.orderId, orderId)).limit(1);
  if (existing.length) {
    if (!opts.replace) throw new UserError('Das Angebot hat schon Positionen – zum Ersetzen „Vorhandene Positionen ersetzen“ ankreuzen', 409, { replace: 'Ankreuzen zum Ersetzen' });
    await tx.delete(saleOrderLines).where(eq(saleOrderLines.orderId, orderId));
  }
  const match = unitMatcher(await tx.select({ id: uoms.id, symbol: uoms.symbol, name: uoms.name }).from(uoms).where(eq(uoms.active, true)));
  const unknown = new Set<string>();
  const rows = doc.lines.map((l, i) => {
    const uomId = l.displayType === 'item' ? match(l.unit) : null;
    if (l.displayType === 'item' && l.unit && !uomId) unknown.add(l.unit);
    const item = l.displayType === 'item';
    return {
      orderId,
      sequence: (i + 1) * 10,
      displayType: l.displayType,
      level: l.level,
      positionNo: l.positionNo,
      description: l.description || '—',
      longText: l.longText,
      quantity: item ? l.quantity.toFixed(2) : '0',
      uomId,
      unitPrice: item && l.unitPrice !== null ? l.unitPrice.toFixed(2) : '0',
      optional: item && l.optional,
      gaeb: { ...l.gaeb, ...(item && l.unit && !uomId ? { qu: l.unit } : {}) },
      createdBy: opts.userId,
      updatedBy: opts.userId,
    };
  });
  for (let i = 0; i < rows.length; i += 200) await tx.insert(saleOrderLines).values(rows.slice(i, i + 200));
  await tx
    .update(saleOrders)
    .set({
      gaeb: doc.info,
      name: order.name || (doc.info.projectName ?? doc.info.label ?? doc.info.name ?? null)?.slice(0, 200) || null,
      billingMethod: 'measured',
      updatedBy: opts.userId,
      updatedAt: new Date(),
    })
    .where(eq(saleOrders.id, orderId));
  const count = (t: string) => doc.lines.filter((l) => l.displayType === t).length;
  return {
    phase: doc.info.phase,
    version: doc.info.version,
    sections: count('section'),
    items: count('item'),
    notes: count('note'),
    priced: doc.lines.filter((l) => l.displayType === 'item' && (l.unitPrice ?? 0) > 0).length,
    markups: doc.markups,
    rounded: doc.lines.filter((l) => l.rounded).length,
    unknownUnits: [...unknown],
  };
}

/* ───────────── Angebotsabgabe X84 ───────────── */

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const dec = (n: number, digits = 2) => (Math.round(n * 10 ** digits) / 10 ** digits).toFixed(digits);
const r2 = (n: number) => Math.round(n * 100) / 100;

const VERSIONS: Record<string, { ns: (dp: string) => string; versDate?: string }> = {
  '3.3': { ns: (dp) => `http://www.gaeb.de/GAEB_DA_XML/DA${dp}/3.3`, versDate: '2021-05' },
  '3.2': { ns: (dp) => `http://www.gaeb.de/GAEB_DA_XML/DA${dp}/3.2`, versDate: '2013-10' },
  '3.1': { ns: (dp) => `http://www.gaeb.de/GAEB_DA_XML/DA${dp}/3.1` },
  '3.0': { ns: () => 'http://www.gaeb.de/GAEB_DA_XML/200407' },
};

/** kleiner XML-Schreiber: Elemente in Schemareihenfolge, leere Werte entfallen */
class Xml {
  private out: string[] = ['<?xml version="1.0" encoding="UTF-8"?>'];
  private depth = 0;
  open(tag: string, attrs: Record<string, string | undefined> = {}) {
    const a = Object.entries(attrs)
      .filter(([, v]) => v !== undefined && v !== '')
      .map(([k, v]) => ` ${k}="${esc(v!)}"`)
      .join('');
    this.out.push(`${'  '.repeat(this.depth)}<${tag}${a}>`);
    this.depth++;
    return this;
  }
  close(tag: string) {
    this.depth--;
    this.out.push(`${'  '.repeat(this.depth)}</${tag}>`);
    return this;
  }
  leaf(tag: string, value: string | null | undefined) {
    if (value === null || value === undefined || value === '') return this;
    this.out.push(`${'  '.repeat(this.depth)}<${tag}>${esc(value)}</${tag}>`);
    return this;
  }
  toString() {
    return `${this.out.join('\n')}\n`;
  }
}

type ExportLine = typeof saleOrderLines.$inferSelect;

/** Gliederung für ein Angebot ohne eingelesenes LV: je Ebene so lang wie der längste OZ-Teil (kürzere mit Nullen aufgefüllt) */
function generatedBreakdown(rows: { segs: string[]; kind: 'section' | 'item'; depth: number }[], levels: number): GaebBreakdown[] {
  const bkdn: GaebBreakdown[] = [];
  for (let d = 0; d <= levels; d++) {
    const segs = rows.filter((x) => (d < levels ? x.kind === 'section' && x.depth === d : x.kind === 'item')).map((x) => x.segs[x.segs.length - 1] ?? '');
    bkdn.push({ type: d < levels ? 'BoQLevel' : 'Item', length: Math.max(1, ...segs.map((s) => s.length)), num: segs.every((s) => /^\d+$/.test(s)) });
  }
  return bkdn;
}

export async function exportX84(tx: Tx, orderId: number): Promise<{ name: string; data: Buffer; total: number; items: number }> {
  const [order] = await tx.select().from(saleOrders).where(eq(saleOrders.id, orderId));
  if (!order) throw new UserError('Angebot nicht gefunden', 404);
  const [company] = order.companyId ? await tx.select().from(companies).where(eq(companies.id, order.companyId)) : [];
  const lines: ExportLine[] = await tx
    .select()
    .from(saleOrderLines)
    .where(and(eq(saleOrderLines.orderId, orderId), eq(saleOrderLines.active, true)))
    .orderBy(asc(saleOrderLines.sequence), asc(saleOrderLines.id));
  // Hinweistexte gehören nicht ins Angebot (X84 enthält nur Preise und Summen)
  const lv = lvStructure(lines.filter((l) => l.displayType !== 'note'));
  const rows = lv.rows.filter((r) => r.kind !== 'sum');
  const itemRows = rows.filter((r) => r.kind === 'item');
  if (!itemRows.length) throw new UserError('Das Angebot hat keine Positionen', 400);
  const imported = order.gaeb;
  const levels = imported ? imported.bkdn.filter((b) => b.type === 'Lot' || b.type === 'BoQLevel').length : Math.max(...itemRows.map((r) => r.depth));
  const deep = rows.find((r) => r.kind === 'section' && r.depth >= levels);
  if (deep) throw new UserError(`Überschrift ${deep.oz} „${deep.line.description.slice(0, 60)}“ steht auf der Ebene der Positionen – in GAEB braucht jede Ebene Titel oder Positionen, nicht beides`, 400);
  const odd = itemRows.find((r) => r.depth !== levels);
  if (odd) {
    throw new UserError(
      `Position ${odd.oz} „${odd.line.description.slice(0, 60)}“ steht auf einer anderen Gliederungsebene als die übrigen – in GAEB stehen alle Positionen gleich tief unter Titeln (${levels === 0 ? 'hier: ohne Titel' : `hier: ${levels} Ebene(n)`})`,
      400,
    );
  }
  const segs = (oz: string) => oz.split('.').filter(Boolean);
  const bkdn = imported?.bkdn.length ? imported.bkdn : generatedBreakdown(rows.map((r) => ({ segs: segs(r.oz), kind: r.kind as 'section' | 'item', depth: r.depth })), levels);
  const lengthAt = (depth: number, kind: 'section' | 'item') => {
    const ctgy = bkdn.filter((b) => b.type === 'Lot' || b.type === 'BoQLevel');
    return kind === 'item' ? (bkdn.find((b) => b.type === 'Item')?.length ?? 4) : (ctgy[depth]?.length ?? 2);
  };
  const rno = (r: (typeof rows)[number]) => {
    const own = (r.line.gaeb as GaebLineInfo | null)?.rno;
    if (own) return own;
    const last = segs(r.oz).pop() ?? '';
    const len = lengthAt(r.depth, r.kind as 'section' | 'item');
    return /^\d+$/.test(last) ? last.padStart(len, '0') : last;
  };
  const ids = new Set<string>();
  const idOf = (prefix: string, own: string | undefined, fallback: number) => {
    let id = own && !ids.has(own) ? own : `KR-${prefix}${fallback}`;
    while (ids.has(id)) id = `${id}x`;
    ids.add(id);
    return id;
  };

  // Beträge wie die AVA-Software sie nachrechnet: Einheitspreis (nach Rabatt) mal Menge laut LV
  const priceOf = (l: ExportLine) => {
    const up = r2(Number(l.unitPrice) * (1 - Number(l.discount) / 100));
    const info = l.gaeb as GaebLineInfo | null;
    const exact = info?.qty !== undefined && r2(Number(info.qty)) === Number(l.quantity) ? Number(info.qty) : Number(l.quantity);
    return { up, it: r2(exact * up) };
  };

  const version = imported && VERSIONS[imported.version] ? imported.version : '3.3';
  const v = VERSIONS[version];
  const now = new Date();
  const local = (o: Intl.DateTimeFormatOptions) => now.toLocaleString('sv-SE', { timeZone: 'Europe/Berlin', ...o });
  const x = new Xml();
  x.open('GAEB', { xmlns: v.ns('84') });
  x.open('GAEBInfo').leaf('Version', version).leaf('VersDate', v.versDate).leaf('Date', local({ year: 'numeric', month: '2-digit', day: '2-digit' })).leaf('Time', local({ hour: '2-digit', minute: '2-digit', second: '2-digit' })).leaf('ProgSystem', 'Kraken ERP').leaf('ProgName', 'Kraken').close('GAEBInfo');
  x.open('PrjInfo')
    .leaf('NamePrj', (imported?.projectName ?? order.name ?? order.number ?? `Angebot ${order.id}`).slice(0, 60))
    .leaf('PrjID', imported?.projectId)
    .leaf('LblPrj', (imported?.projectLabel ?? (imported ? undefined : order.name ?? undefined))?.slice(0, 60))
    .close('PrjInfo');
  x.open('Award').leaf('DP', '84');
  x.open('AwardInfo').leaf('BoQID', imported?.boqId).leaf('Cur', 'EUR').leaf('CurLbl', imported?.currencyLabel ?? 'Euro').close('AwardInfo');
  x.open('CTR').open('Address');
  const name = company?.name ?? '';
  x.leaf('Name1', name.slice(0, 40)).leaf('Name2', name.slice(40, 80) || undefined);
  x.leaf('Street', company?.street ?? '-').leaf('PCode', company?.zip ?? '-').leaf('City', company?.city ?? '-').leaf('Country', company?.countryCode);
  x.leaf('Phone', company?.phone ?? undefined).leaf('Email', company?.email ?? undefined).leaf('VATID', company?.vatId ?? undefined);
  x.close('Address').leaf('DPNo', imported?.dpNo).leaf('AwardNo', imported?.awardNo).close('CTR');

  let total = 0;
  const items = rows.filter((r) => r.kind === 'item');
  for (const r of items) if (!r.line.optional) total = r2(total + priceOf(r.line).it);

  x.open('BoQ', { ID: idOf('B', imported?.boqId, order.id) });
  x.open('BoQInfo').leaf('Name', (imported?.name ?? order.number ?? `LV${order.id}`).slice(0, 20));
  for (const b of bkdn) {
    x.open('BoQBkdn').leaf('Type', b.type).leaf('LblBoQBkdn', b.label).leaf('Length', String(b.length)).leaf('Num', b.num ? 'Yes' : 'No').close('BoQBkdn');
  }
  x.open('Totals').leaf('Total', dec(total)).close('Totals');
  x.close('BoQInfo');

  // Baum schreiben: ein BoQBody enthält entweder Titel oder eine Positionsliste
  const sums = new Map<ExportLine, number>();
  let i = 0;
  const writeBody = (depth: number) => {
    const first = rows[i];
    if (!first || first.depth < depth) return;
    x.open('BoQBody');
    if (first.kind === 'item') {
      x.open('Itemlist');
      while (rows[i] && rows[i].depth === depth && rows[i].kind === 'item') {
        const r = rows[i++];
        const { up, it } = priceOf(r.line);
        const info = r.line.gaeb as GaebLineInfo | null;
        x.open('Item', { ID: idOf('I', info?.id, r.line.id), RNoPart: rno(r), RNoIndex: info?.rnoIndex });
        x.leaf('UP', dec(up)).leaf('IT', dec(it));
        x.close('Item');
      }
      x.close('Itemlist');
    } else {
      while (rows[i] && rows[i].depth === depth && rows[i].kind === 'section') {
        const r = rows[i++];
        const info = r.line.gaeb as GaebLineInfo | null;
        x.open('BoQCtgy', { ID: idOf('C', info?.id, r.line.id), RNoPart: rno(r) });
        const start = i;
        writeBody(depth + 1);
        let sum = 0;
        for (const s of rows.slice(start, i)) if (s.kind === 'item' && !s.line.optional) sum = r2(sum + priceOf(s.line).it);
        sums.set(r.line, sum);
        x.open('Totals').leaf('Total', dec(sum)).close('Totals');
        x.close('BoQCtgy');
      }
    }
    x.close('BoQBody');
  };
  writeBody(0);
  if (i < rows.length) {
    const r = rows[i];
    throw new UserError(`„${r.line.description.slice(0, 60)}“ (${r.oz}): Titel und Positionen sind auf einer Ebene gemischt – in GAEB enthält ein Titel entweder Untertitel oder Positionen`, 400);
  }
  x.close('BoQ').close('Award').close('GAEB');
  const file = `${(order.number ?? `Angebot_${order.id}`).replace(/[^\w.-]+/g, '_')}.X84`;
  return { name: file, data: Buffer.from(x.toString(), 'utf8'), total, items: items.length };
}

const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** Kurzbeschreibung des eingelesenen LV für Meldungen */
export function importSummary(r: GaebImportResult) {
  const parts = [n(r.items, 'Position', 'Positionen')];
  if (r.sections) parts.unshift(n(r.sections, 'Titel', 'Titel'));
  if (r.notes) parts.push(n(r.notes, 'Hinweistext', 'Hinweistexte'));
  const hints: string[] = [];
  if (r.priced) hints.push(`${n(r.priced, 'Position', 'Positionen')} mit Preis aus der Datei`);
  if (r.unknownUnits.length) hints.push(`Einheiten ohne Entsprechung in Kraken (stehen wie im LV im Angebot): ${r.unknownUnits.slice(0, 8).join(', ')}`);
  if (r.rounded) hints.push(`${n(r.rounded, 'Menge', 'Mengen')} auf zwei Nachkommastellen gerundet – die Angebotsabgabe (X84) rechnet mit der genauen Menge`);
  if (r.markups) hints.push(`${n(r.markups, 'Zuschlagsposition', 'Zuschlagspositionen')} als Hinweistext übernommen`);
  return { parts: parts.join(', '), hints };
}
