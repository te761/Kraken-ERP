/**
 * Export (Excel, CSV): Nachkommastellen und Uhrzeiten. Ohne Datenbank, direkt an den Funktionen.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import ExcelJS from 'exceljs';

const { toCsv, toXlsx } = createRequire(import.meta.url)('../dist/core/export.js');
const fields = [
  ['price', { label: 'Einkaufspreis', type: 'money', digits: 4 }],
  ['total', { label: 'Summe', type: 'money' }],
  ['qty', { label: 'Menge', type: 'decimal', digits: 3 }],
  ['at', { label: 'Beginn', type: 'datetime' }],
];
const def = { labelPlural: 'Probe', fields: Object.fromEntries(fields) };
const rows = [
  { price: '0.4530', total: '12.50', qty: '1.125', at: '2026-07-01T06:30:00.000Z' },
  { price: '2.0000', total: '-3.00', qty: '7.000', at: new Date('2026-12-31T23:30:00.000Z') },
];

test('CSV: Einheitspreise und Mengen mit allen gespeicherten Stellen, mindestens zwei; Zeiten in deutscher Zeit', () => {
  const lines = toCsv(fields, rows).toString('utf8').slice(1).trim().split('\r\n');
  assert.equal(lines[1], '0,453;12,50;1,125;1.7.2026, 08:30:00');
  assert.equal(lines[2], '2,00;-3,00;7,00;1.1.2027, 00:30:00');
});

test('Excel: Zeiten zeigen die deutsche Uhrzeit (Sommer- und Winterzeit), Formate lassen alle Stellen zu', async () => {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await toXlsx(def, fields, rows));
  const ws = wb.worksheets[0];
  assert.equal(ws.getRow(2).getCell(4).value.toISOString(), '2026-07-01T08:30:00.000Z');
  assert.equal(ws.getRow(3).getCell(4).value.toISOString(), '2027-01-01T00:30:00.000Z');
  assert.equal(ws.getRow(2).getCell(1).value, 0.453);
  assert.equal(ws.getRow(2).getCell(1).numFmt, '#,##0.00## "€"');
  assert.equal(ws.getRow(2).getCell(2).numFmt, '#,##0.00 "€"');
  assert.equal(ws.getRow(2).getCell(3).numFmt, '#,##0.00#');
});
