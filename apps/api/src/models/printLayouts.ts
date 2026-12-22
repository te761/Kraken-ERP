/**
 * Druckvorlagen (Einstellungen › Druckvorlagen): Briefbogen und Aufbau der Belege, eingerichtet mit Vorschau in der
 * Oberfläche (Feld „spec“). Wirkung und Prüfung siehe core/printLayout.ts.
 */
import { printLayouts } from '../db/schema';
import { UserError } from '../core/errors';
import { defineModel, type HookContext } from '../core/model';
import { checkSpec } from '../core/printLayout';

async function prepare(data: Record<string, unknown>, ctx: HookContext) {
  if (data.companyId && !(ctx.user.allCompanyIds ?? ctx.user.companyIds).includes(Number(data.companyId))) {
    throw new UserError('Kein Zugriff auf dieses Unternehmen', 403, { companyId: 'Nicht erlaubt' });
  }
  if ('spec' in data) data.spec = await checkSpec(ctx.tx, data.spec);
}

export const printLayoutModel = defineModel({
  name: 'print_layout',
  label: 'Druckvorlage',
  labelPlural: 'Druckvorlagen',
  app: 'Einstellungen',
  icon: 'file-text',
  table: printLayouts,
  displayField: 'name',
  order: 'name',
  groups: [
    { key: 'main', label: '' },
    { key: 'layout', label: 'Aussehen' },
  ],
  fields: {
    name: { label: 'Name', type: 'char', maxLength: 200, required: true, list: true, search: true, group: 'main' },
    companyId: {
      label: 'Unternehmen',
      type: 'many2one',
      relation: 'company',
      list: true,
      group: 'main',
      help: 'Leer = für alle Unternehmen ohne eigene Vorlage. Gebuchte Rechnungen bleiben, wie sie sind',
    },
    spec: { label: 'Vorlage', type: 'json', widget: 'printlayout', group: 'layout' },
    updatedAt: { label: 'Geändert', type: 'datetime', readonly: true, list: true, hidden: true },
  },
  hooks: {
    beforeCreate: (data, ctx) => prepare(data, ctx),
    beforeWrite: (data, _old, ctx) => prepare(data, ctx),
  },
});
