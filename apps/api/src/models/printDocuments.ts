/**
 * Dokumentvorlagen (Einstellungen › Dokumentvorlagen): eigene PDF-Dokumente je Bereich, z. B. ein Prüfbericht. Aufbau, Prüfung
 * und Druck siehe core/printDocument.ts; ob eine Automatisierung das Dokument noch braucht, prüft die Datenbank (Migration 0183).
 */
import { printDocuments } from '../db/schema';
import { UserError } from '../core/errors';
import { defineModel, type HookContext, type Options } from '../core/model';
import { loadDocuments } from '../core/documentCache';
import { checkDocument, suggestDocument } from '../core/printDocument';
import { allModels, getModel } from '../core/registry';

/** Bereiche mit Formular; Einstellungen haben nichts zu drucken */
const areas = (): Options =>
  allModels()
    .filter((m) => m.app !== 'Einstellungen')
    .map((m) => [m.name, m.labelPlural === m.app ? m.labelPlural : `${m.labelPlural} (${m.app})`] as [string, string])
    .sort((a, b) => a[1].localeCompare(b[1], 'de'));

function check(m: Record<string, unknown>, data: Record<string, unknown>) {
  const def = m.model ? getModel(String(m.model)) : undefined;
  if (!def || def.app === 'Einstellungen') throw new UserError('Bereich fehlt', 400, { model: 'Bitte wählen' });
  const spec = m.spec as Record<string, unknown> | null | undefined;
  data.spec = spec && Object.keys(spec).length ? checkDocument(def, spec) : suggestDocument(def);
}

const reload = (_row: unknown, ctx: HookContext) => loadDocuments(ctx.tx);

export const printDocumentModel = defineModel({
  name: 'print_document',
  label: 'Dokumentvorlage',
  labelPlural: 'Dokumentvorlagen',
  app: 'Einstellungen',
  icon: 'file-text',
  table: printDocuments,
  displayField: 'name',
  order: 'name',
  reloadsMeta: true,
  groups: [
    { key: 'main', label: '' },
    { key: 'layout', label: 'Aufbau' },
  ],
  fields: {
    name: { label: 'Name', type: 'char', maxLength: 100, required: true, list: true, search: true, group: 'main', help: 'Steht am Knopf „Drucken“, z. B. „Prüfbericht“' },
    model: { label: 'Bereich', type: 'selection', options: areas, required: true, list: true, group: 'main', help: 'Wo das Dokument gedruckt wird – auch eigene Bereiche' },
    sequence: { label: 'Reihenfolge', type: 'int', group: 'main' },
    spec: { label: 'Aufbau', type: 'json', widget: 'printdocument', group: 'layout' },
    updatedAt: { label: 'Geändert', type: 'datetime', readonly: true, list: true, hidden: true },
  },
  hooks: {
    async beforeCreate(data) {
      check(data, data);
    },
    async beforeWrite(data, old) {
      if ('model' in data || 'spec' in data) check({ ...old, ...data }, data);
    },
    afterCreate: reload,
    afterWrite: reload,
    afterDelete: reload,
  },
});
