/**
 * Eigene Felder (wie Odoo Studio): Administratoren legen in der Oberfläche Felder an Bereichen an
 * (z. B. eine Kundennummer des Auftraggebers an Aufgaben). Sie erscheinen in Formular, Liste, Suche, Filter, Export, API und Automatisierungen.
 * Werte stehen im JSONB <tabelle>.custom; Prüfung in der Datenbank (Migration 0044).
 */
import { customFields } from '../db/schema';
import { defineModel, Options } from '../core/model';
import { allModels, getModel, supportsCustomFields, tableOf } from '../core/registry';
import { UserError } from '../core/errors';
import { loadCustomFields } from '../core/customFields';

const areas = (): Options =>
  allModels()
    .filter(supportsCustomFields)
    .map((m) => [m.name, m.labelPlural === m.app ? m.labelPlural : `${m.labelPlural} (${m.app})`] as [string, string])
    .sort((a, b) => a[1].localeCompare(b[1], 'de'));

const targets = (): Options =>
  allModels()
    .filter((m) => m.name !== 'custom_field')
    .map((m) => [m.name, m.label === m.app ? m.label : `${m.label} (${m.app})`] as [string, string])
    .sort((a, b) => a[1].localeCompare(b[1], 'de'));

export const CUSTOM_FIELD_TYPES: Options = [
  ['char', 'Text (eine Zeile)'],
  ['text', 'Text (mehrere Zeilen)'],
  ['int', 'Ganze Zahl'],
  ['decimal', 'Zahl mit Nachkommastellen'],
  ['money', 'Betrag (€)'],
  ['date', 'Datum'],
  ['datetime', 'Datum und Uhrzeit'],
  ['bool', 'Ja/Nein'],
  ['selection', 'Auswahl'],
  ['many2one', 'Verweis auf einen Datensatz'],
  ['email', 'E-Mail'],
  ['phone', 'Telefon'],
  ['url', 'Internetadresse'],
];

export const customFieldModel = defineModel({
  name: 'custom_field',
  label: 'Eigenes Feld',
  labelPlural: 'Eigene Felder',
  app: 'Einstellungen',
  icon: 'columns',
  table: customFields,
  displayField: 'label',
  order: 'model',
  reloadsMeta: true,
  groups: [
    { key: 'main', label: 'Feld' },
    { key: 'show', label: 'Anzeige' },
    { key: 'more', label: 'Erkennen und Übernehmen' },
  ],
  fields: {
    model: { label: 'Bereich', type: 'selection', required: true, list: true, options: areas, group: 'main', help: 'Wo das Feld erscheint, z. B. Aufgaben' },
    label: { label: 'Bezeichnung', type: 'char', required: true, maxLength: 100, list: true, search: true, group: 'main' },
    code: {
      label: 'Kürzel',
      type: 'char',
      maxLength: 40,
      list: true,
      search: true,
      group: 'main',
      help: 'Leer = aus der Bezeichnung. In API und Export heißt das Feld x_<Kürzel>. Später nicht änderbar.',
    },
    type: { label: 'Typ', type: 'selection', required: true, list: true, options: CUSTOM_FIELD_TYPES, group: 'main', help: 'Später nicht änderbar' },
    optionsText: {
      label: 'Auswahlwerte',
      type: 'text',
      group: 'main',
      showIf: { type: 'selection' },
      help: 'Eine Zeile je Wert: „Offen“ oder „offen=Offen“ (Wert=Bezeichnung)',
    },
    relation: { label: 'Verweist auf', type: 'selection', options: targets, group: 'main', showIf: { type: 'many2one' } },
    digits: { label: 'Nachkommastellen', type: 'int', group: 'main', showIf: { type: 'decimal' } },
    required: { label: 'Pflichtfeld', type: 'bool', list: true, group: 'main' },
    help: { label: 'Hilfetext', type: 'char', maxLength: 300, group: 'main' },
    section: { label: 'Abschnitt im Formular', type: 'char', maxLength: 100, list: true, group: 'show', help: 'Felder mit gleichem Abschnitt stehen zusammen; leer = „Weitere Angaben“' },
    sequence: { label: 'Reihenfolge', type: 'int', group: 'show' },
    inList: { label: 'In der Liste zeigen', type: 'bool', group: 'show' },
    searchable: { label: 'In der Suche', type: 'bool', group: 'show' },
    reference: {
      label: 'Nummer zum Zuordnen von Belegen',
      type: 'bool',
      group: 'more',
      help: 'Steht diese Nummer auf einem hochgeladenen Beleg (z. B. Aufmaßblatt), wird er diesem Datensatz zugeordnet',
    },
    options: { label: 'Auswahlwerte (gelesen)', type: 'json', readonly: true, hidden: true },
    tableName: { label: 'Tabelle', type: 'char', readonly: true, hidden: true },
    relationTable: { label: 'Tabelle des Ziels', type: 'char', readonly: true, hidden: true },
    showOnTarget: {
      label: 'Beim verknüpften Datensatz als Liste zeigen',
      type: 'bool',
      group: 'show',
      showIf: { type: 'many2one' },
      help: 'Z. B. Feld „Projekt“ an Prüfberichten: am Projekt erscheint die Liste seiner Prüfberichte',
    },
    importKey: { label: 'Feld beim Import', type: 'char', maxLength: 100, group: 'more', help: 'Name des Feldes in der Fremd-Software, z. B. ein x_studio_…-Feld aus Odoo (die Zuordnungsdatei des Imports kann ihn für einen Lauf überschreiben)' },
  },
  hooks: {
    async beforeCreate(data) {
      const m = getModel(String(data.model));
      if (!m || !supportsCustomFields(m)) throw new UserError('In diesem Bereich gibt es keine eigenen Felder', 400, { model: 'Anderen Bereich wählen' });
      data.tableName = tableOf(m);
      relationTable(data);
    },
    async beforeWrite(data) {
      if ('relation' in data) relationTable(data);
    },
    async afterCreate(_data, ctx) {
      await loadCustomFields(ctx.tx);
    },
    async afterWrite(_data, ctx) {
      await loadCustomFields(ctx.tx);
    },
    async afterDelete(_old, ctx) {
      await loadCustomFields(ctx.tx);
    },
  },
});

function relationTable(data: Record<string, unknown>) {
  if (!data.relation) {
    data.relationTable = null;
    return;
  }
  const t = getModel(String(data.relation));
  if (!t) throw new UserError('Unbekanntes Ziel', 400, { relation: 'Bitte wählen' });
  data.relationTable = tableOf(t);
}
