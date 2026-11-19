/**
 * Kartenabrechnungen (DKV, Shell, UTA, Aral …) als CSV einlesen.
 * Die Anbieter liefern unterschiedliche Spalten; erkannt werden sie über gängige Überschriften
 * (Datum, Karte/Kartennummer, Kennzeichen, Menge, Betrag brutto, Kilometerstand, Produkt, Station, Belegnummer).
 * Trennzeichen (; , Tab), deutsche Zahlen (1.234,56) und Datumsformate (TT.MM.JJJJ, JJJJ-MM-TT) werden erkannt.
 */

export type StatementRow = { line: number; day: string | null; cardNumber: string | null; plate: string | null; liters: number | null; amount: number | null; km: number | null; fuel: string | null; station: string | null; ref: string | null };

const norm = (h: string) => h.toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss').replace(/[^a-z0-9]/g, '');

/** je Feld: Überschriften in Reihenfolge der Vorliebe (normalisiert) */
const ALIASES: Record<string, string[]> = {
  day: ['datum', 'belegdatum', 'tankdatum', 'transaktionsdatum', 'buchungsdatum', 'lieferdatum', 'date', 'datumuhrzeit', 'datumzeit'],
  card: ['kartennummer', 'kartennr', 'karte', 'kartenno', 'cardnumber', 'card', 'pan', 'kartenid'],
  plate: ['kennzeichen', 'amtlkennzeichen', 'kfzkennzeichen', 'kfz', 'plate', 'licenseplate', 'fahrzeug'],
  liters: ['menge', 'liter', 'litermenge', 'tankmenge', 'kraftstoffmenge', 'quantity', 'volume', 'kwh', 'mengeliter'],
  amount: ['bruttobetrag', 'betragbrutto', 'brutto', 'gesamtbetrag', 'rechnungsbetrag', 'umsatzbrutto', 'betrag', 'amount', 'total', 'umsatz'],
  km: ['kilometerstand', 'kmstand', 'kmstandfahrzeug', 'kilometer', 'odometer', 'kmstandtacho', 'tachostand'],
  fuel: ['produkt', 'kraftstoff', 'kraftstoffart', 'artikel', 'artikelbezeichnung', 'warengruppe', 'product', 'sorte'],
  station: ['tankstelle', 'stationsname', 'station', 'nametankstelle', 'akzeptanzstelle', 'ort', 'standort'],
  ref: ['belegnummer', 'belegnr', 'transaktionsnummer', 'transaktionsid', 'transaktionsnr', 'beleg', 'lieferscheinnummer', 'lieferschein', 'referenz', 'reference', 'buchungsnummer'],
};

export function splitCsv(text: string): string[][] {
  const t = text.replace(/^﻿/, '');
  const first = t.split(/\r?\n/).find((l) => l.trim() !== '') ?? '';
  const count = (c: string) => first.split(c).length - 1;
  const delim = [';', '\t', ','].reduce((best, c) => (count(c) > count(best) ? c : best), ';');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (quoted) {
      if (ch === '"' && t[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delim) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && t[i + 1] === '\n') i++;
      row.push(cell);
      cell = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  return rows;
}

export function parseNumber(v: string | undefined): number | null {
  if (v === undefined) return null;
  let s = v.replace(/[^\d.,\-]/g, '');
  if (!s || s === '-') return null;
  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  if (lastComma >= 0 && lastDot >= 0) s = lastComma > lastDot ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if (lastComma >= 0) s = s.replace(',', '.');
  else if (lastDot >= 0 && (s.match(/\./g) ?? []).length > 1) s = s.replace(/\./g, '');
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export function parseDay(v: string | undefined): string | null {
  if (!v) return null;
  const s = v.trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return valid(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4}|\d{2})/);
  if (m) return valid(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[2], +m[1]);
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return valid(+m[3], +m[2], +m[1]);
  return null;
}

function valid(y: number, mo: number, d: number): string | null {
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return dt.toISOString().slice(0, 10);
}

export function fuelOf(v: string | null | undefined): string | null {
  if (!v) return null;
  const s = v.toLowerCase();
  if (/diesel|\bdt\b|hvo|b7/.test(s)) return 'diesel';
  if (/strom|elektr|lade|kwh|\bev\b/.test(s)) return 'electric';
  if (/super|benzin|e10|e5|unleaded|ultimate|v-power|gasoline|petrol|98|95/.test(s)) return 'petrol';
  if (/lpg|autogas/.test(s)) return 'lpg';
  return null;
}

export function parseCardStatement(csv: string): {
  rows: StatementRow[];
  columns: Record<string, string>;
  skipped: number;
  /** Zeilen ohne Kraftstoff (AdBlue, Maut, Wäsche, Öl …) – nicht als Tankung übernommen */
  nonFuel: { count: number; products: string[] };
  problem?: string;
} {
  const nonFuel = { count: 0, products: [] as string[] };
  const all = splitCsv(csv);
  if (all.length < 2) return { rows: [], columns: {}, skipped: 0, nonFuel, problem: 'Die Datei enthält keine Zeilen' };
  // Kopfzeile: die erste Zeile, in der mindestens Datum und Menge oder Betrag erkannt werden
  let headerAt = -1;
  let map: Record<string, number> = {};
  const names: Record<string, string> = {};
  for (let i = 0; i < Math.min(all.length, 15); i++) {
    const heads = all[i].map(norm);
    const m: Record<string, number> = {};
    const nm: Record<string, string> = {};
    for (const [field, list] of Object.entries(ALIASES)) {
      for (const a of list) {
        const idx = heads.indexOf(a);
        if (idx >= 0) {
          m[field] = idx;
          nm[field] = all[i][idx].trim();
          break;
        }
      }
    }
    if (m.day !== undefined && (m.liters !== undefined || m.amount !== undefined)) {
      headerAt = i;
      map = m;
      Object.assign(names, nm);
      break;
    }
  }
  if (headerAt < 0) return { rows: [], columns: {}, skipped: 0, nonFuel, problem: 'Die Spalten Datum, Menge und Betrag wurden nicht erkannt – bitte die Überschriftenzeile prüfen' };
  if (map.liters === undefined || map.amount === undefined) return { rows: [], columns: names, skipped: 0, nonFuel, problem: 'Es fehlt die Spalte Menge oder Betrag' };
  if (map.card === undefined && map.plate === undefined) return { rows: [], columns: names, skipped: 0, nonFuel, problem: 'Es fehlt die Spalte Karte oder Kennzeichen, um Tankungen einem Fahrzeug zuzuordnen' };
  const get = (r: string[], f: string) => (map[f] === undefined ? undefined : r[map[f]]);
  const rows: StatementRow[] = [];
  let skipped = 0;
  for (let i = headerAt + 1; i < all.length; i++) {
    const r = all[i];
    // Summen- und Leerzeilen überspringen
    if (!parseDay(get(r, 'day')) && parseNumber(get(r, 'liters')) === null && parseNumber(get(r, 'amount')) === null) {
      skipped++;
      continue;
    }
    const product = get(r, 'fuel')?.trim() ?? '';
    const productFuel = fuelOf(product);
    // Produktspalte vorhanden, aber kein Kraftstoff (Issue #18): AdBlue, Maut, Wäsche, Öl, Shop – nicht als Tankung zählen
    if (map.fuel !== undefined && product && !productFuel) {
      nonFuel.count++;
      if (nonFuel.products.length < 10 && !nonFuel.products.includes(product)) nonFuel.products.push(product);
      continue;
    }
    rows.push({
      line: i + 1,
      day: parseDay(get(r, 'day')),
      cardNumber: get(r, 'card')?.trim() || null,
      plate: get(r, 'plate')?.trim() || null,
      liters: parseNumber(get(r, 'liters')),
      amount: parseNumber(get(r, 'amount')),
      km: ((k) => (k !== null && k > 0 ? Math.round(k) : null))(parseNumber(get(r, 'km'))),
      fuel: productFuel,
      station: get(r, 'station')?.trim() || null,
      ref: get(r, 'ref')?.trim() || null,
    });
  }
  return { rows, columns: names, skipped, nonFuel };
}
