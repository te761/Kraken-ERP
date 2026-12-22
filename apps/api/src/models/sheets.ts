/**
 * Aufmaßblätter (gescannte Vordrucke des Auftraggebers). Hochladen, Prüfansicht und Übernahme ins Aufmaß:
 * Seite „Aufmaßblätter“ und src/billing/sheets.controller.ts. Zuordnung Aufgabe → Projekt → Auftrag macht die Datenbank.
 */
import { defineModel, Options } from '../core/model';
import { measurementSheets } from '../db/schema';
import { queueSheet } from '../billing/sheets';

export const SHEET_STATES: Options = [
  ['processing', 'Wird gelesen'],
  ['new', 'Nicht zugeordnet'],
  ['assigned', 'Zugeordnet'],
  ['done', 'Übernommen'],
  ['ignored', 'Aussortiert'],
  ['error', 'Nicht lesbar'],
];

export const measurementSheetModel = defineModel({
  name: 'measurement_sheet',
  madeByFlow: true,
  label: 'Aufmaßblatt',
  labelPlural: 'Aufmaßblätter',
  app: 'Faktura',
  icon: 'scan',
  table: measurementSheets,
  displayField: 'number',
  order: '-id',
  companyField: 'companyId',
  readonlyIf: { state: ['done', 'processing'] },
  groups: [
    { key: 'main', label: 'Aufmaßblatt' },
    { key: 'read', label: 'Erkannt' },
  ],
  fields: {
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    state: { label: 'Status', type: 'selection', options: SHEET_STATES, readonly: true, list: true, group: 'main' },
    fileName: { label: 'Datei', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    taskId: { label: 'Aufgabe / Beleg', type: 'many2one', relation: 'task', list: true, group: 'main', help: 'Auftrag und Kunde folgen aus dem Projekt der Aufgabe' },
    voucherNumber: { label: 'Belegnummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    orderId: { label: 'Auftrag', type: 'many2one', relation: 'sale_order', list: true, group: 'main' },
    partnerId: { label: 'Kunde', type: 'many2one', relation: 'partner', readonly: true, list: true, group: 'main' },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', readonly: true, group: 'main' },
    measurementId: { label: 'Aufmaß', type: 'many2one', relation: 'measurement', readonly: true, list: true, group: 'main' },
    note: { label: 'Bemerkung', type: 'text', group: 'main' },
    matchNote: { label: 'Zuordnung', type: 'char', readonly: true, list: true, group: 'read' },
    confidence: { label: 'Sicherheit der Texterkennung (%)', type: 'int', readonly: true, group: 'read' },
    ocrText: { label: 'Gelesener Text', type: 'text', readonly: true, group: 'read' },
    createdAt: { label: 'Hochgeladen', type: 'datetime', readonly: true, list: true, group: 'read' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  actions: [
    {
      key: 'ignore',
      label: 'Aussortieren',
      visibleIf: { state: ['new', 'assigned', 'error'] },
      input: { reason: { label: 'Grund', type: 'char', maxLength: 200, help: 'z. B. Deckblatt, leere Seite, doppelt' } },
      async run(_record, input, ctx) {
        await ctx.set({ state: 'ignored' });
        await ctx.note(`Aussortiert${input.reason ? `: ${input.reason}` : ''}.`);
        return 'Aussortiert';
      },
    },
    {
      key: 'restore',
      label: 'Wieder aufnehmen',
      visibleIf: { state: 'ignored' },
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'new' });
        return 'Wieder offen';
      },
    },
    {
      key: 'reread',
      label: 'Neu lesen',
      visibleIf: { state: ['new', 'assigned', 'error'] },
      async run(record, _input, ctx) {
        await ctx.set({ state: 'processing', taskId: null, orderId: null, projectId: null, partnerId: null });
        // nach dem Speichern lesen (eigene Verbindung, wartet nicht auf diese Anfrage)
        setTimeout(() => queueSheet(record.id as number), 200);
        return 'Wird neu gelesen';
      },
    },
  ],
});
