import { htmlToText } from './html';
import ExcelJS from 'exceljs';
import { FieldDef, ModelDef, resolveOptions } from './model';

type Row = Record<string, unknown> & { _display?: Record<string, unknown> };

/** Felder, die sich als Spalte exportieren lassen. */
export function exportableFields(def: ModelDef, keys?: string[]): [string, FieldDef][] {
  const all = Object.entries(def.fields).filter(([, f]) => !['one2many', 'many2many', 'password', 'secret'].includes(f.type));
  if (!keys?.length) return all.filter(([, f]) => f.list);
  const byKey = new Map(all);
  return keys.filter((k) => byKey.has(k)).map((k) => [k, byKey.get(k)!]);
}

/** Zeitpunkt als deutsche Uhrzeit: Excel kennt keine Zeitzone und zeigt sonst UTC (1 bzw. 2 Stunden zu früh) */
function berlinWallClock(at: Date): Date | null {
  if (Number.isNaN(at.getTime())) return null;
  return new Date(at.toLocaleString('sv-SE', { timeZone: 'Europe/Berlin' }).replace(' ', 'T') + 'Z');
}

/** Nachkommastellen eines Felds: mindestens 2, bei Einheitspreisen und Mengen so viele, wie das Feld speichert */
const digitsOf = (f: FieldDef) => Math.max(2, f.digits ?? 2);

/** Zellwert für Excel: Zahlen als Zahl, Datum als Datum, Auswahl als Klartext. */
function cellValue(f: FieldDef, key: string, row: Row): unknown {
  const v = row[key];
  if (v === null || v === undefined) return null;
  switch (f.type) {
    case 'money':
    case 'decimal':
      return Number(v);
    case 'minutes':
      // Excel-Zeitwert (Tage), angezeigt als [h]:mm
      return Number(v) / 1440;
    case 'bool':
      return v ? 'Ja' : 'Nein';
    case 'date': {
      const [y, m, d] = String(v).split('-').map(Number);
      return new Date(Date.UTC(y, m - 1, d));
    }
    case 'datetime':
      return berlinWallClock(new Date(String(v)));
    case 'selection':
      return resolveOptions(f).find(([k]) => k === v)?.[1] ?? v;
    case 'multiselect':
      return (v as string[]).map((x) => resolveOptions(f).find(([k]) => k === x)?.[1] ?? x).join(', ');
    case 'many2one':
      return row._display?.[key] ?? v;
    case 'html':
      return htmlToText(String(v));
    default:
      return v;
  }
}

export async function toXlsx(def: ModelDef, fields: [string, FieldDef][], rows: Row[]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  // „#“ zeigt weitere Stellen nur, wenn es sie gibt: 0,453 bleibt 0,453, 12,5 bleibt 12,50
  const numFmt = (f: FieldDef) => `#,##0.00${'#'.repeat(digitsOf(f) - 2)}`;
  wb.creator = 'Kraken';
  wb.created = new Date();
  const ws = wb.addWorksheet(def.labelPlural.slice(0, 31), { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = fields.map(([key, f]) => ({
    header: f.label,
    key,
    width: Math.min(Math.max(f.label.length + 2, f.type === 'text' ? 40 : 14), 60),
    style:
      f.type === 'money'
        ? { numFmt: `${numFmt(f)} "€"` }
        : f.type === 'decimal'
          ? { numFmt: numFmt(f) }
        : f.type === 'minutes'
          ? { numFmt: '[h]:mm' }
        : f.type === 'date'
          ? { numFmt: 'dd.mm.yyyy' }
          : f.type === 'datetime'
            ? { numFmt: 'dd.mm.yyyy hh:mm' }
            : {},
  }));
  for (const row of rows) {
    ws.addRow(Object.fromEntries(fields.map(([key, f]) => [key, cellValue(f, key, row)])));
  }
  ws.getRow(1).font = { bold: true };
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: Math.max(fields.length, 1) } };
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** CSV für deutsches Excel: Semikolon, Komma als Dezimalzeichen, UTF-8 mit BOM. */
export function toCsv(fields: [string, FieldDef][], rows: Row[]): Buffer {
  // Schutz vor Formel-Injektion: Texte, die Excel als Formel deuten würde, mit ' entschärfen.
  // Führendes +/- bleibt nur bei reinen Zahlen, Beträgen, Zeiten und Telefonnummern (Ziffern, Leerzeichen, ()./,:-).
  const defuse = (s: string) => (/^[=@\t\r]/.test(s) || (/^[+-]/.test(s) && !/^[+-][\d\s()./,:-]*$/.test(s)) ? `'${s}` : s);
  const esc = (raw: string) => {
    const s = defuse(raw);
    return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const fmt = (f: FieldDef, key: string, row: Row): string => {
    const v = cellValue(f, key, row);
    if (v === null || v === undefined) return '';
    if (f.type === 'money' || f.type === 'decimal') {
      // zwei Stellen immer, weitere nur, wenn sie etwas sagen
      const [whole, frac] = (v as number).toFixed(digitsOf(f)).split('.');
      return `${whole},${frac.slice(0, 2)}${frac.slice(2).replace(/0+$/, '')}`;
    }
    if (f.type === 'minutes') {
      const m = Math.round((v as number) * 1440);
      return `${m < 0 ? '-' : ''}${Math.floor(Math.abs(m) / 60)}:${String(Math.abs(m) % 60).padStart(2, '0')}`;
    }
    if (f.type === 'date') return (v as Date).toISOString().slice(0, 10).split('-').reverse().join('.');
    if (f.type === 'datetime') return (v as Date).toLocaleString('de-DE', { timeZone: 'UTC' }); // schon deutsche Uhrzeit (cellValue)
    return String(v);
  };
  const lines = [fields.map(([, f]) => esc(f.label)).join(';')];
  for (const row of rows) lines.push(fields.map(([key, f]) => esc(fmt(f, key, row))).join(';'));
  return Buffer.from('﻿' + lines.join('\r\n') + '\r\n', 'utf8');
}
