/**
 * Datanorm 4 lesen und als Lieferantenartikel übernehmen.
 *
 * Eine Lieferung des Großhändlers besteht aus mehreren Dateien, einzeln oder als ZIP:
 *  DATANORM.001 …  Artikel: A (Kurztexte, Preis, Einheit, Rabattgruppe), B (Matchcode, EAN, Warengruppe, VPE),
 *                  T (Langtexte über einen Schlüssel), D (Langtext je Artikel)
 *  DATPREIS.001 …  P: neue Preise, je Zeile bis zu drei Artikel mit bis zu drei Rabatten
 *  DATANORM.WRG    S: Haupt- und Warengruppen mit Namen
 *  DATANORM.RAB    R: Rabattgruppen mit Rabatt (Konditionen)
 * Jede Datei beginnt mit dem Vorlaufsatz V (feste Breite: Datum TTMMJJ, drei Infotexte, Version, Währung); die übrigen
 * Sätze sind durch Semikolon getrennt. Zeichensatz ist meist DOS (CP850), manchmal Windows-1252 oder UTF-8.
 * Preise stehen ohne Komma mit zwei Nachkommastellen, je Preiseinheit (1, 10, 100, 1000). Rabatt und Zuschlag in %
 * mit zwei, Multiplikator mit drei Nachkommastellen; mehrere Rabatte werden nacheinander abgezogen.
 *
 * Datanorm 3 (feste Breite), Datanorm 5 und Fremdwährungen lehnt Kraken mit Meldung ab.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Tx } from '../db/client';
import { attachments, datanormImports, products, supplierDiscounts, supplierItems, uoms } from '../db/schema';
import { UserError } from '../core/errors';
import { TRADE_UNITS, unitKey, unitMatcher } from '../core/units';
import { ZipFile } from '../lms/zipfile';

/** Höchstens so viele Artikel je Lieferung – größere Kataloge bitte nach Warengruppen aufteilen lassen */
export const MAX_ARTICLES = 300_000;
/** entpackt höchstens so viel je Lieferung */
const MAX_BYTES = 400 * 1024 * 1024;

/* ───────────── Zeichensatz ───────────── */

const CP850 =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜø£Ø×ƒáíóúñÑªº¿®¬½¼¡«»░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐└┴┬├─┼ãÃ╚╔╩╦╠═╬¤ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀ÓßÔÒõÕµþÞÚÛÙýÝ¯´­±‗¾¶§÷¸°¨·¹³²■ ';

type Charset = 'cp850' | 'windows-1252' | 'utf-8';

/** Zeichensatz an den Umlauten erkennen: UTF-8, sonst CP850 (DOS) oder Windows-1252 – je nachdem, wo mehr Umlaute liegen */
export function detectCharset(buf: Buffer): Charset {
  const sample = buf.subarray(0, 4 * 1024 * 1024);
  let high = false;
  for (const b of sample) if (b >= 0x80) { high = true; break; }
  if (!high) return 'cp850';
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(sample.subarray(0, lastLineEnd(sample)));
    return 'utf-8';
  } catch {
    /* kein UTF-8 */
  }
  const dos = new Set([0x84, 0x94, 0x81, 0xe1, 0x8e, 0x99, 0x9a, 0x82]); // ä ö ü ß Ä Ö Ü é
  const win = new Set([0xe4, 0xf6, 0xfc, 0xdf, 0xc4, 0xd6, 0xdc, 0xe9]);
  let d = 0;
  let w = 0;
  for (const b of sample) {
    if (dos.has(b)) d++;
    if (win.has(b)) w++;
  }
  return w > d ? 'windows-1252' : 'cp850';
}

function lastLineEnd(buf: Buffer) {
  const i = buf.lastIndexOf(0x0a);
  return i < 0 ? buf.length : i + 1;
}

function lineDecoder(charset: Charset) {
  if (charset === 'cp850') {
    return (buf: Buffer) => buf.toString('latin1').replace(/[\x80-\xff]/g, (c) => CP850[c.charCodeAt(0) - 0x80]);
  }
  const dec = new TextDecoder(charset);
  return (buf: Buffer) => dec.decode(buf);
}

/** Zeilen einer Datei, ohne Zeilenende, Leerzeilen und DOS-Dateiende (Strg-Z) */
function* lines(buf: Buffer): Generator<string> {
  const decode = lineDecoder(detectCharset(buf));
  let start = 0;
  while (start < buf.length) {
    let end = buf.indexOf(0x0a, start);
    if (end < 0) end = buf.length;
    let stop = end;
    while (stop > start && (buf[stop - 1] === 0x0d || buf[stop - 1] === 0x1a)) stop--;
    if (stop > start && buf[start] !== 0x1a) yield decode(buf.subarray(start, stop));
    start = end + 1;
  }
}

/* ───────────── Sätze ───────────── */

export interface DatanormHeader {
  date: string | null;
  info: string;
  version: string;
  currency: string;
}

export interface DatanormArticle {
  code: string;
  action: 'N' | 'A' | 'L';
  name: string;
  longTextKey: string;
  uom: string;
  priceUnit: 1 | 10 | 100 | 1000;
  listPrice: number | null;
  netPrice: number | null;
  /** Rabatt des Artikels in % aus dem Preissatz; null = Rabattgruppe */
  itemDiscount: number | null;
  discountGroup: string;
  mainGroup: string;
  productGroup: string;
  matchcode: string;
  ean: string;
  packQty: number | null;
  dimText: string[];
}

export interface DatanormPrice {
  list: number | null;
  net: number | null;
  discount: number | null;
}

export interface DatanormData {
  header: DatanormHeader | null;
  files: string[];
  articles: Map<string, DatanormArticle>;
  prices: Map<string, DatanormPrice>;
  texts: Map<string, string[]>;
  discounts: Map<string, { name: string; discount: number }>;
  groups: Map<string, string>;
  /** Sätze anderer Art (z. B. Z, X) – werden übergangen */
  skipped: number;
}

const PRICE_UNITS: Record<string, 1 | 10 | 100 | 1000> = { '0': 1, '': 1, '1': 10, '2': 100, '3': 1000 };

/** Preis ohne Komma mit zwei Nachkommastellen („12345“ = 123,45); manche Dateien schreiben ihn mit Komma */
function price(raw: string | undefined): number | null {
  const s = (raw ?? '').trim();
  if (!s) return null;
  const v = /[.,]/.test(s) ? Number(s.replace(/\./g, '').replace(',', '.')) : Number(s) / 100;
  return Number.isFinite(v) && v > 0 ? Math.round(v * 100) / 100 : null;
}

/**
 * Rabattkennzeichen und Wert in einen Faktor auf den Preis:
 * 1 = Rabatt in % (2 Nachkommastellen), 2 = Multiplikator (3 Nachkommastellen), 3 = Teuerungszuschlag in % (2 Nachkommastellen).
 * 0 oder leer = Rabatt der Rabattgruppe (kein eigener Faktor).
 */
function discountFactor(kind: string | undefined, raw: string | undefined): number | null {
  const k = (kind ?? '').trim();
  const v = Number((raw ?? '').trim().replace(',', '.'));
  if (!['1', '2', '3'].includes(k) || !(raw ?? '').trim() || !Number.isFinite(v)) return null;
  const hasComma = /[.,]/.test((raw ?? '').trim());
  if (k === '1') return 1 - (hasComma ? v : v / 100) / 100;
  if (k === '2') return hasComma ? v : v / 1000;
  return 1 + (hasComma ? v : v / 100) / 100;
}

const asPercent = (factor: number) => Math.round((1 - factor) * 100 * 100000) / 100000;

function header(line: string): DatanormHeader {
  if (line.startsWith('V;')) {
    throw new UserError('Die Datei ist im Format Datanorm 5 – Kraken liest Datanorm 4. Bitte beim Lieferanten Datanorm 4 anfordern; das liefert jeder Großhändler.', 400);
  }
  // feste Breite: Version an Stelle 124–125, Währung 126–128; gekürzte Vorlaufsätze enden zumindest mit „04EUR“
  const fixed = line.length >= 125 && /^\d{2}$/.test(line.slice(123, 125));
  const tail = fixed ? null : /(\d{2})([A-Z]{3})\s*$/.exec(line);
  const version = fixed ? line.slice(123, 125) : (tail?.[1] ?? '');
  if (version && version !== '04') {
    throw new UserError(`Die Datei ist im Format Datanorm ${Number(version)} – Kraken liest Datanorm 4. Bitte beim Lieferanten Datanorm 4 anfordern.`, 400);
  }
  const currency = (fixed ? line.slice(125, 128).trim() : tail?.[2]) || 'EUR';
  if (currency !== 'EUR') throw new UserError(`Die Preise der Datei sind in ${currency} – Kraken übernimmt nur Euro-Preise`, 400);
  const d = /^V\s?(\d{2})(\d{2})(\d{2})/.exec(line);
  const year = d ? Number(d[3]) : 0;
  const date = d ? `${year < 80 ? 2000 + year : 1900 + year}-${d[2]}-${d[1]}` : null;
  const body = line.slice(8, fixed ? 123 : tail ? tail.index : undefined);
  const info = [body.slice(0, 40), body.slice(40, 80), body.slice(80)].map((t) => t.trim()).filter(Boolean).join(' · ');
  return { date: date && !Number.isNaN(Date.parse(date)) ? date : null, info: info.slice(0, 300), version: version || '04', currency };
}

/** Langtextzeilen ab Feld `from`: Gruppen aus Zeilennummer, Kennzeichen, Text */
function textLines(f: string[], from: number): { n: number; text: string }[] {
  const out: { n: number; text: string }[] = [];
  let i = from;
  while (i < f.length) {
    const no = (f[i] ?? '').trim();
    if (/^\d+$/.test(no)) {
      const text = (f[i + 2] ?? '').trimEnd();
      out.push({ n: Number(no), text });
      i += 3;
    } else {
      if ((f[i] ?? '').trim()) out.push({ n: out.length ? out[out.length - 1].n : 0, text: f[i].trimEnd() });
      i++;
    }
  }
  return out;
}

/** Alle Dateien einer Lieferung lesen. Reihenfolge der Dateien egal – zusammengeführt wird danach. */
export function parseDatanorm(files: { name: string; data: Buffer }[]): DatanormData {
  const r: DatanormData = { header: null, files: [], articles: new Map(), prices: new Map(), texts: new Map(), discounts: new Map(), groups: new Map(), skipped: 0 };
  const textParts = new Map<string, { n: number; text: string }[]>();
  const dimParts = new Map<string, { n: number; text: string }[]>();
  for (const file of files) {
    let first = true;
    let records = 0;
    for (const line of lines(file.data)) {
      const kind = line[0];
      if (first) {
        first = false;
        if (kind === 'V') {
          const h = header(line);
          // die Artikeldatei bestimmt Datum und Infotext der Lieferung
          if (!r.header || /^datanorm\.\d{3}$/i.test(file.name.split('/').pop() ?? '')) r.header = h;
          continue;
        }
        if (!/^[ABPTDRSZX];/.test(line)) {
          if (/^[A-Z]/.test(line) && line.length >= 100 && !line.includes(';')) {
            throw new UserError(`${file.name}: Datanorm 3 (feste Satzlänge) wird nicht unterstützt – bitte beim Lieferanten Datanorm 4 anfordern`, 400);
          }
          // Beipackdateien im ZIP übergehen; eine einzeln angehängte Datei muss Datanorm sein
          if (file.name.includes('/')) break;
          throw new UserError(`${file.name} ist keine Datanorm-Datei`, 400);
        }
      }
      const f = line.split(';');
      records++;
      switch (kind) {
        case 'A': {
          const code = (f[2] ?? '').trim();
          if (!code) break;
          const action = (f[1] ?? 'N').trim().toUpperCase();
          const k1 = (f[4] ?? '').trim();
          const k2 = (f[5] ?? '').trim();
          const textFlag = (f[3] ?? '').trim();
          const p = price(f[9]);
          const pk = (f[6] ?? '').trim();
          const prev = r.articles.get(code);
          r.articles.set(code, {
            ...(prev ?? { matchcode: '', ean: '', productGroup: '', packQty: null, dimText: [] }),
            code,
            action: action === 'L' ? 'L' : action === 'A' ? 'A' : 'N',
            name: (textFlag[1] === '1' || !k2 ? k1 : `${k1} ${k2}`).slice(0, 200),
            longTextKey: (f[12] ?? '').trim(),
            uom: (f[8] ?? '').trim().slice(0, 10),
            priceUnit: PRICE_UNITS[(f[7] ?? '').trim()] ?? 1,
            // Preiskennzeichen 1 (oder leer) = Listenpreis, 2 = Nettopreis
            listPrice: pk === '1' || pk === '' ? p : null,
            netPrice: pk === '2' ? p : null,
            itemDiscount: null,
            discountGroup: (f[10] ?? '').trim().slice(0, 20),
            mainGroup: (f[11] ?? '').trim().slice(0, 10),
          });
          break;
        }
        case 'B': {
          const code = (f[2] ?? '').trim();
          const a = r.articles.get(code);
          if (!a) break;
          a.matchcode = (f[3] ?? '').trim().slice(0, 30);
          const ean = (f[9] ?? '').trim();
          a.ean = /^\d{8,14}$/.test(ean) && !/^0+$/.test(ean) ? ean : '';
          a.productGroup = (f[11] ?? '').trim().slice(0, 20);
          const vpe = Number((f[13] ?? '').trim().replace(',', '.'));
          a.packQty = Number.isFinite(vpe) && vpe > 0 ? vpe : null;
          break;
        }
        case 'T': {
          const key = (f[2] ?? '').trim();
          if (!key) break;
          const list = textParts.get(key) ?? [];
          list.push(...textLines(f, 3));
          textParts.set(key, list);
          break;
        }
        case 'D': {
          const code = (f[2] ?? '').trim();
          if (!code) break;
          const list = dimParts.get(code) ?? [];
          list.push(...textLines(f, 3));
          dimParts.set(code, list);
          break;
        }
        case 'P': {
          // je Artikel: Nummer, Preiskennzeichen, Preis, dreimal Rabattkennzeichen und Wert
          for (let i = 2; i + 2 < f.length; i += 9) {
            const code = (f[i] ?? '').trim();
            if (!code) continue;
            const p = price(f[i + 2]);
            if (p == null) continue;
            let factor: number | null = null;
            for (let k = 0; k < 3; k++) {
              const x = discountFactor(f[i + 3 + 2 * k], f[i + 4 + 2 * k]);
              if (x != null) factor = (factor ?? 1) * x;
            }
            // Preiskennzeichen 1 = Listenpreis (brutto), 2 = Nettopreis; andere (Werkspreis) übergehen
            const kind = (f[i + 1] ?? '').trim();
            if (kind !== '1' && kind !== '2') continue;
            const entry = r.prices.get(code) ?? { list: null, net: null, discount: null };
            if (kind === '2') entry.net = Math.round(p * (factor ?? 1) * 10000) / 10000;
            else {
              entry.list = p;
              entry.discount = factor == null ? null : asPercent(factor);
            }
            r.prices.set(code, entry);
          }
          break;
        }
        case 'R': {
          const code = (f[2] ?? '').trim();
          const factor = discountFactor(f[3], f[4]);
          if (code && factor != null) r.discounts.set(code.slice(0, 20), { name: (f[5] ?? '').trim().slice(0, 100), discount: asPercent(factor) });
          break;
        }
        case 'S': {
          const main = (f[2] ?? '').trim();
          const mainName = (f[3] ?? '').trim();
          const group = (f[4] ?? '').trim();
          const groupName = (f[5] ?? '').trim();
          if (main && mainName) r.groups.set(`${main}|`, mainName);
          if (group && groupName) {
            r.groups.set(`${main}|${group}`, groupName);
            if (!r.groups.has(`|${group}`)) r.groups.set(`|${group}`, groupName);
          }
          break;
        }
        default:
          r.skipped++;
      }
      if (r.articles.size > MAX_ARTICLES) {
        throw new UserError(`Mehr als ${MAX_ARTICLES.toLocaleString('de-DE')} Artikel in einer Lieferung – bitte beim Lieferanten nach Warengruppen aufgeteilt anfordern`, 413);
      }
    }
    if (records) r.files.push(file.name);
  }
  if (!r.files.length) throw new UserError('Keine Datanorm-Sätze gefunden – bitte die Dateien des Lieferanten (z. B. DATANORM.001, DATPREIS.001 oder das ZIP) anhängen', 400);
  const join = (parts: { n: number; text: string }[]) =>
    parts
      .sort((a, b) => a.n - b.n)
      .map((p) => p.text)
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  for (const [key, parts] of textParts) r.texts.set(key, [join(parts)]);
  for (const [code, parts] of dimParts) {
    const a = r.articles.get(code);
    if (a) a.dimText = [join(parts)];
  }
  // Preissätze auf die Artikel dieser Lieferung legen; der Rest ändert schon vorhandene Artikel
  for (const [code, p] of r.prices) {
    const a = r.articles.get(code);
    if (!a) continue;
    if (p.list != null) {
      a.listPrice = p.list;
      a.itemDiscount = p.discount;
      if (p.net == null) a.netPrice = null;
    }
    if (p.net != null) a.netPrice = p.net;
    r.prices.delete(code);
  }
  return r;
}

/* ───────────── Dateien der Lieferung ───────────── */

const ZIP = /\.zip$/i;
/** übergangen: Bilder, PDF und Datenblätter, die manche Lieferanten mitpacken */
const NOT_DATANORM = /\.(pdf|jpe?g|png|gif|tiff?|bmp|docx?|xlsx?|txt|htm|html|xml|csv)$/i;

/** Anhänge des Imports lesen und ZIP-Archive entpacken */
export async function deliveryFiles(tx: Tx, importId: number) {
  const list = await tx
    .select({ id: attachments.id, name: attachments.name })
    .from(attachments)
    .where(and(eq(attachments.model, 'datanorm_import'), eq(attachments.recordId, importId)))
    .orderBy(attachments.id);
  const out: { name: string; data: Buffer }[] = [];
  let total = 0;
  const add = (name: string, data: Buffer) => {
    total += data.length;
    if (total > MAX_BYTES) throw new UserError(`Die Lieferung ist entpackt größer als ${MAX_BYTES / 1024 / 1024} MB – bitte aufgeteilt anfordern`, 413);
    out.push({ name, data });
  };
  for (const a of list) {
    if (NOT_DATANORM.test(a.name)) continue;
    const [row] = await tx.select({ data: attachments.data }).from(attachments).where(eq(attachments.id, a.id));
    const data = Buffer.from(row.data);
    if (ZIP.test(a.name) || data.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
      for (const e of await unzip(data)) if (!NOT_DATANORM.test(e.name)) add(`${a.name}/${e.name}`, e.data);
    } else add(a.name, data);
  }
  if (!out.length) throw new UserError('Bitte zuerst die Datanorm-Dateien des Lieferanten (z. B. DATANORM.001 oder das ZIP) unter „Fotos und Dateien“ hinzufügen', 400);
  return out;
}

async function unzip(data: Buffer) {
  const dir = await mkdtemp(join(tmpdir(), 'kraken-datanorm-'));
  const path = join(dir, 'lieferung.zip');
  try {
    await writeFile(path, data);
    const zip = await ZipFile.open(path, 200).catch(() => {
      throw new UserError('Das ZIP-Archiv lässt sich nicht lesen', 400);
    });
    try {
      const out: { name: string; data: Buffer }[] = [];
      let total = 0;
      for (const e of zip.entries) {
        if (e.name.endsWith('/') || /(^|\/)(__MACOSX|\.)/.test(e.name)) continue;
        total += e.originalSize;
        if (total > MAX_BYTES) throw new UserError(`Die Lieferung ist entpackt größer als ${MAX_BYTES / 1024 / 1024} MB – bitte aufgeteilt anfordern`, 413);
        if (ZIP.test(e.name)) throw new UserError('ZIP-Archive im ZIP-Archiv bitte vorher entpacken', 400);
        out.push({ name: e.name, data: await zip.read(e) });
      }
      return out;
    } finally {
      await zip.close();
    }
  } catch (err) {
    if (err instanceof UserError) throw err;
    throw new UserError('Das ZIP-Archiv lässt sich nicht entpacken', 400);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/* ───────────── Übernehmen ───────────── */

export interface DatanormResult {
  articles: number;
  created: number;
  changed: number;
  deleted: number;
  prices: number;
  unknownPrices: number;
  discounts: number;
  linked: number;
  products: number;
  listOnly: number;
  missingGroups: string[];
  newUnits: string[];
}

const CHUNK = 500;

/** Lieferung einlesen: Rabattgruppen, Artikel, Preise; danach per EAN verknüpfen und optional Produkte anlegen */
export async function importDatanorm(tx: Tx, importId: number, userId: number): Promise<DatanormResult> {
  const [imp] = await tx.select().from(datanormImports).where(eq(datanormImports.id, importId));
  if (imp.state !== 'draft') throw new UserError('Der Datanorm-Import ist schon eingelesen', 409);
  const data = parseDatanorm(await deliveryFiles(tx, importId));
  const partnerId = imp.partnerId;
  const validFrom = data.header?.date ?? null;

  // Rabattgruppen zuerst: die Datenbank rechnet die Artikelpreise beim Speichern mit dem Rabatt der Gruppe
  for (const [code, d] of data.discounts) {
    await tx
      .insert(supplierDiscounts)
      .values({ partnerId, code, name: d.name || null, discount: String(d.discount), createdBy: userId, updatedBy: userId })
      .onConflictDoUpdate({
        target: [supplierDiscounts.partnerId, supplierDiscounts.code],
        set: { discount: String(d.discount), name: sql`coalesce(excluded.name, supplier_discounts.name)`, active: true, updatedBy: userId, updatedAt: new Date() },
      });
  }

  const groupName = (a: DatanormArticle) => {
    const main = data.groups.get(`${a.mainGroup}|`);
    const group = a.productGroup ? (data.groups.get(`${a.mainGroup}|${a.productGroup}`) ?? data.groups.get(`|${a.productGroup}`)) : undefined;
    return [main, group].filter(Boolean).join(' › ').slice(0, 200) || null;
  };
  const num = (v: number | null) => (v == null ? null : String(v));

  let created = 0;
  let changed = 0;
  const live = [...data.articles.values()].filter((a) => a.action !== 'L');
  const removed = [...data.articles.values()].filter((a) => a.action === 'L').map((a) => a.code);
  for (let i = 0; i < live.length; i += CHUNK) {
    const rows = live.slice(i, i + CHUNK).map((a) => ({
      partnerId,
      code: a.code,
      name: a.name || a.code,
      longText: [a.longTextKey ? data.texts.get(a.longTextKey)?.[0] : '', a.dimText[0]].filter(Boolean).join('\n\n') || null,
      uom: a.uom || null,
      priceUnit: a.priceUnit,
      listPrice: num(a.listPrice),
      netPrice: num(a.netPrice),
      itemDiscount: num(a.itemDiscount),
      discountGroup: a.discountGroup || null,
      ean: a.ean || null,
      matchcode: a.matchcode || null,
      mainGroup: a.mainGroup || null,
      productGroup: a.productGroup || null,
      groupName: groupName(a),
      packQty: num(a.packQty),
      validFrom,
      source: 'datanorm',
      importId,
      active: true,
      createdBy: userId,
      updatedBy: userId,
    }));
    // ohne Preis in dieser Lieferung bleibt der bisherige Preis
    const keep = sql`excluded.list_price IS NULL AND excluded.net_price IS NULL`;
    const res = await tx
      .insert(supplierItems)
      .values(rows)
      .onConflictDoUpdate({
        target: [supplierItems.partnerId, supplierItems.code],
        set: {
          name: sql`excluded.name`,
          longText: sql`coalesce(excluded.long_text, supplier_items.long_text)`,
          uom: sql`excluded.uom`,
          priceUnit: sql`excluded.price_unit`,
          listPrice: sql`CASE WHEN ${keep} THEN supplier_items.list_price ELSE excluded.list_price END`,
          netPrice: sql`CASE WHEN ${keep} THEN supplier_items.net_price ELSE excluded.net_price END`,
          itemDiscount: sql`CASE WHEN ${keep} THEN supplier_items.item_discount ELSE excluded.item_discount END`,
          discountGroup: sql`excluded.discount_group`,
          ean: sql`coalesce(excluded.ean, supplier_items.ean)`,
          matchcode: sql`excluded.matchcode`,
          mainGroup: sql`excluded.main_group`,
          productGroup: sql`excluded.product_group`,
          groupName: sql`coalesce(excluded.group_name, supplier_items.group_name)`,
          packQty: sql`excluded.pack_qty`,
          validFrom: sql`excluded.valid_from`,
          source: 'datanorm',
          importId,
          active: true,
          updatedBy: userId,
          updatedAt: new Date(),
        },
      })
      .returning({ inserted: sql<boolean>`(xmax = 0)` });
    for (const r of res) r.inserted ? created++ : changed++;
  }

  let deleted = 0;
  for (let i = 0; i < removed.length; i += CHUNK) {
    const res = await tx
      .update(supplierItems)
      .set({ active: false, importId, updatedBy: userId, updatedAt: new Date() })
      .where(and(eq(supplierItems.partnerId, partnerId), inArray(supplierItems.code, removed.slice(i, i + CHUNK)), eq(supplierItems.active, true)))
      .returning({ id: supplierItems.id });
    deleted += res.length;
  }

  // Preise für Artikel, die schon in Kraken sind (DATPREIS ohne Artikeldatei)
  const priceOnly = [...data.prices.entries()];
  let repriced = 0;
  for (let i = 0; i < priceOnly.length; i += CHUNK) {
    const values = sql.join(
      priceOnly.slice(i, i + CHUNK).map(([code, p]) => sql`(${code}, ${num(p.list)}::numeric, ${num(p.net)}::numeric, ${num(p.discount)}::numeric)`),
      sql`, `,
    );
    const res = await tx.execute(sql`
      UPDATE supplier_items si SET
        list_price = coalesce(v.list, si.list_price),
        net_price = CASE WHEN v.net IS NOT NULL THEN v.net WHEN v.list IS NOT NULL THEN NULL ELSE si.net_price END,
        item_discount = CASE WHEN v.list IS NOT NULL THEN v.disc ELSE si.item_discount END,
        valid_from = coalesce(${validFrom}::date, si.valid_from),
        import_id = ${importId}, updated_by = ${userId}, updated_at = now()
      FROM (VALUES ${values}) AS v(code, list, net, disc)
      WHERE si.partner_id = ${partnerId} AND si.code = v.code
      RETURNING si.id`);
    repriced += res.rows.length;
  }
  const pricedInDelivery = live.filter((a) => a.listPrice != null || a.netPrice != null).length;

  // per EAN mit vorhandenen Produkten verknüpfen (Barcode des Produkts = EAN des Lieferanten)
  const linkRes = await tx.execute(sql`
    UPDATE supplier_items si SET product_id = p.id
    FROM products p
    WHERE si.import_id = ${importId} AND si.partner_id = ${partnerId} AND si.product_id IS NULL AND si.active
      AND si.ean IS NOT NULL AND p.barcode = si.ean AND p.active
    RETURNING si.id`);
  const linked = linkRes.rows.length;

  let made = { products: 0, newUnits: [] as string[] };
  if (imp.createProducts) {
    const ids = await tx
      .select({ id: supplierItems.id })
      .from(supplierItems)
      .where(and(eq(supplierItems.importId, importId), isNull(supplierItems.productId), eq(supplierItems.active, true)));
    made = await createProducts(tx, ids.map((r) => r.id), { type: imp.productType, categoryId: imp.categoryId, markup: imp.markup == null ? null : Number(imp.markup), userId });
  }

  // Artikel ohne Rabatt: Listenpreis, weil die Rabattgruppe fehlt
  const listOnly = await tx.execute(sql`
    SELECT discount_group AS code, count(*)::int AS n FROM supplier_items
    WHERE import_id = ${importId} AND active AND price_basis = 'list'
    GROUP BY discount_group ORDER BY count(*) DESC`);
  const groups = listOnly.rows as { code: string | null; n: number }[];

  const result: DatanormResult = {
    articles: data.articles.size,
    created,
    changed,
    deleted,
    prices: pricedInDelivery + repriced,
    unknownPrices: priceOnly.length - repriced,
    discounts: data.discounts.size,
    linked,
    products: made.products,
    listOnly: groups.reduce((s, g) => s + g.n, 0),
    missingGroups: groups.filter((g) => g.code).map((g) => g.code!),
    newUnits: made.newUnits,
  };
  await tx
    .update(datanormImports)
    .set({
      state: 'done',
      fileDate: data.header?.date ?? null,
      info: data.header?.info || null,
      version: data.header?.version ?? '04',
      files: data.files.join(', ').slice(0, 500),
      articleCount: result.articles,
      newCount: created,
      changedCount: changed,
      deletedCount: deleted,
      priceCount: result.prices,
      discountCount: result.discounts,
      linkedCount: linked,
      productCount: made.products,
      listOnlyCount: result.listOnly,
      importedAt: new Date(),
      updatedBy: userId,
      updatedAt: new Date(),
    })
    .where(eq(datanormImports.id, importId));
  return result;
}

const n = (v: number, one: string, many: string) => `${v.toLocaleString('de-DE')} ${v === 1 ? one : many}`;

export function datanormSummary(r: DatanormResult) {
  const parts = [
    // reine Preisdatei: nur die Preise nennen
    r.articles || !r.prices ? n(r.articles, 'Artikel', 'Artikel') : '',
    r.created ? `${r.created.toLocaleString('de-DE')} neu` : '',
    r.changed ? `${r.changed.toLocaleString('de-DE')} aktualisiert` : '',
    r.deleted ? `${r.deleted.toLocaleString('de-DE')} entfallen` : '',
    r.prices ? n(r.prices, 'Preis', 'Preise') : '',
    r.discounts ? n(r.discounts, 'Rabattgruppe', 'Rabattgruppen') : '',
    r.linked ? `${n(r.linked, 'Artikel', 'Artikel')} per EAN mit Produkten verknüpft` : '',
    r.products ? `${n(r.products, 'Produkt', 'Produkte')} angelegt` : '',
  ].filter(Boolean);
  const hints: string[] = [];
  if (r.listOnly) {
    const groups = r.missingGroups.slice(0, 8).join(', ');
    const word = r.missingGroups.length === 1 ? 'Rabattgruppe' : 'Rabattgruppen';
    hints.push(`${n(r.listOnly, 'Artikel steht', 'Artikel stehen')} ohne Rabatt zum Listenpreis${groups ? ` – Rabatt für die ${word} ${groups}${r.missingGroups.length > 8 ? ' …' : ''} beim Lieferanten eintragen` : ''}`);
  }
  if (r.unknownPrices) hints.push(`${n(r.unknownPrices, 'Preis', 'Preise')} für Artikel, die es noch nicht gibt, übergangen – zuerst die Artikeldatei einlesen`);
  if (r.newUnits.length) hints.push(`neue Maßeinheiten: ${r.newUnits.join(', ')}`);
  return { parts: parts.join(', '), hints };
}

/* ───────────── Produkte aus Lieferantenartikeln ───────────── */

interface ProductOptions {
  type: string;
  categoryId: number | null;
  /** Aufschlag in % auf den Einkaufspreis; null = Listenpreis als Verkaufspreis */
  markup: number | null;
  userId: number;
}

/** Für Lieferantenartikel ohne Produkt je ein Produkt anlegen und verknüpfen (Einheit des Lieferanten, EAN als Barcode) */
export async function createProducts(tx: Tx, itemIds: number[], opts: ProductOptions) {
  const newUnits: string[] = [];
  if (!itemIds.length) return { products: 0, newUnits };
  const unitList = await tx.select({ id: uoms.id, symbol: uoms.symbol, name: uoms.name }).from(uoms).where(eq(uoms.active, true));
  let match = unitMatcher(unitList);
  const stk = match('Stk');
  let made = 0;
  for (let i = 0; i < itemIds.length; i += CHUNK) {
    const items = await tx
      .select()
      .from(supplierItems)
      .where(and(inArray(supplierItems.id, itemIds.slice(i, i + CHUNK)), isNull(supplierItems.productId)));
    if (!items.length) continue;
    // fehlende Einheiten des Lieferanten als Maßeinheit anlegen (Rolle, Ring, Karton …)
    for (const it of items) {
      if (!it.uom || match(it.uom)) continue;
      const symbol = it.uom.trim().replace(/\.$/, '').slice(0, 10);
      if (!symbol) continue;
      const name = TRADE_UNITS[unitKey(symbol)] ?? symbol;
      const existing = await tx.select({ id: uoms.id, active: uoms.active }).from(uoms).where(sql`lower(${uoms.symbol}) = lower(${symbol})`);
      if (existing.length) {
        if (!existing[0].active) await tx.update(uoms).set({ active: true }).where(eq(uoms.id, existing[0].id));
        unitList.push({ id: existing[0].id, symbol, name });
      } else {
        const [u] = await tx.insert(uoms).values({ name, symbol, createdBy: opts.userId, updatedBy: opts.userId }).returning({ id: uoms.id });
        unitList.push({ id: u.id, symbol, name });
        newUnits.push(symbol);
      }
      match = unitMatcher(unitList);
    }
    // EAN als Barcode nur, wenn noch kein anderes Produkt ihn hat (Barcodes sind eindeutig)
    const eans = [...new Set(items.map((it) => it.ean).filter((e): e is string => !!e))];
    const taken = new Set(
      eans.length ? (await tx.select({ b: products.barcode }).from(products).where(inArray(products.barcode, eans))).map((r) => r.b) : [],
    );
    const ids = (await tx.execute(sql`SELECT nextval(pg_get_serial_sequence('products', 'id'))::int AS id FROM generate_series(1, ${items.length})`)).rows as { id: number }[];
    const rows = items.map((it, k) => {
      const barcode = it.ean && !taken.has(it.ean) ? it.ean : null;
      if (barcode) taken.add(barcode);
      const cost = it.price == null ? 0 : Number(it.price);
      const list = it.listPrice == null ? null : Number(it.listPrice) / it.priceUnit;
      const sale = opts.markup != null ? cost * (1 + opts.markup / 100) : (list ?? 0);
      return {
        id: ids[k].id,
        name: (it.name || it.code || 'Artikel').slice(0, 200),
        defaultCode: it.code ? it.code.slice(0, 50) : null,
        barcode,
        type: opts.type,
        categoryId: opts.categoryId,
        uomId: match(it.uom) ?? stk ?? unitList[0].id,
        salePrice: (Math.round(sale * 100) / 100).toFixed(2),
        costPrice: cost.toFixed(4),
        taxRate: '19',
        supplierId: it.partnerId,
        canBeSold: true,
        canBePurchased: true,
        description: it.longText,
        createdBy: opts.userId,
        updatedBy: opts.userId,
      };
    });
    await tx.insert(products).values(rows);
    await tx.execute(sql`
      UPDATE supplier_items si SET product_id = v.pid, updated_by = ${opts.userId}, updated_at = now()
      FROM (VALUES ${sql.join(
        items.map((it, k) => sql`(${it.id}::int, ${ids[k].id}::int)`),
        sql`, `,
      )}) AS v(sid, pid)
      WHERE si.id = v.sid`);
    made += items.length;
  }
  return { products: made, newUnits };
}

/* ───────────── Einkauf ───────────── */

/** Bester Lieferantenpreis eines Produkts – beim angegebenen Lieferanten oder bei irgendeinem (Reihenfolge, dann Preis) */
export async function bestSupplierItem(tx: Tx, productId: number, partnerId?: number | null) {
  const [it] = await tx
    .select({ id: supplierItems.id, partnerId: supplierItems.partnerId, code: supplierItems.code, price: supplierItems.price, minQty: supplierItems.minQty, packQty: supplierItems.packQty })
    .from(supplierItems)
    .where(and(eq(supplierItems.productId, productId), eq(supplierItems.active, true), partnerId ? eq(supplierItems.partnerId, partnerId) : sql`${supplierItems.price} IS NOT NULL`))
    .orderBy(supplierItems.sequence, sql`${supplierItems.price} NULLS LAST`, supplierItems.id)
    .limit(1);
  return it ?? null;
}
