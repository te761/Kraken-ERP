/**
 * Nachschlagetabellen statt fester Listen im Code: Geräte-Arten und Steuerhinweise.
 * Einträge kommen aus Vorlagenpaketen oder werden in den Einstellungen angelegt.
 */
import { deviceKinds, taxNotes } from '../db/schema';
import { defineModel } from '../core/model';

export const deviceKindModel = defineModel({
  name: 'device_kind',
  label: 'Geräte-Art',
  labelPlural: 'Geräte-Arten',
  app: 'Einstellungen',
  icon: 'box',
  table: deviceKinds,
  displayField: 'name',
  order: 'sequence',
  fields: {
    name: { label: 'Name', type: 'char', required: true, maxLength: 100, list: true, search: true },
    sumPower: {
      label: 'Leistung zusammenzählen',
      type: 'bool',
      list: true,
      help: 'Die Nennleistung eingebauter Geräte dieser Art ergibt am Projekt die „installierte Leistung“',
    },
    sequence: { label: 'Reihenfolge', type: 'int', list: true },
  },
});

export const taxNoteModel = defineModel({
  name: 'tax_note',
  label: 'Steuerhinweis',
  labelPlural: 'Steuerhinweise',
  app: 'Einstellungen',
  icon: 'receipt',
  table: taxNotes,
  displayField: 'name',
  order: 'name',
  fields: {
    name: { label: 'Name', type: 'char', required: true, maxLength: 100, list: true, search: true },
    rate: {
      label: 'Gilt für Steuersatz',
      type: 'selection',
      required: true,
      list: true,
      options: [
        ['19', '19 %'],
        ['7', '7 %'],
        ['0', '0 %'],
      ],
    },
    invoiceNote: { label: 'Text auf der Rechnung', type: 'text', required: true, help: 'Steht unter den Positionen, sobald eine Position mit diesem Hinweis auf der Rechnung ist' },
  },
});
