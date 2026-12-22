/**
 * Formulare und Listen anpassen (wie Odoo Studio): je Bereich Aufbau des Formulars und Spalten der Liste, eingerichtet in
 * der Oberfläche („Anpassen“ an jedem Formular und jeder Liste). Wirkung siehe core/views.ts.
 * Neue Bezeichnungen von Feldern landen bei den eigenen Bezeichnungen (feste Felder) bzw. am eigenen Feld – so gelten sie
 * überall (Export, PDF, Automatisierungen), nicht nur im Formular.
 */
import { and, eq } from 'drizzle-orm';
import { customFields, terms, viewSettings } from '../db/schema';
import { defineModel, type HookContext, type ModelDef, type Options } from '../core/model';
import { allModels, getModel } from '../core/registry';
import { UserError } from '../core/errors';
import { checkLayout, loadViews } from '../core/views';
import { loadTerms, originalLabel } from '../core/terms';
import { loadCustomFields } from '../core/customFields';

type Row = Record<string, unknown>;

const areas = (): Options =>
  allModels()
    .filter((m) => m.name !== 'view_setting')
    .map((m) => [m.name, m.labelPlural === m.app ? m.labelPlural : `${m.labelPlural} (${m.app})`] as [string, string])
    .sort((a, b) => a[1].localeCompare(b[1], 'de'));

async function prepare(data: Row, old: Row | undefined, ctx: HookContext) {
  const model = String(data.model ?? old?.model ?? '');
  if (old && 'model' in data && data.model !== old.model) throw new UserError('Der Bereich lässt sich nicht ändern – bitte für den anderen Bereich neu anpassen', 400, { model: 'Nicht änderbar' });
  const def = getModel(model);
  if (!def || model === 'view_setting') throw new UserError('Unbekannter Bereich', 400, { model: 'Bitte wählen' });
  // Geändertes streng prüfen; Unverändertes nur bereinigen (z. B. ein Feld, das es seit einem Update nicht mehr gibt)
  const changed = await checkLayout(def, data.form, data.list, ctx.tx);
  const kept = await checkLayout(def, 'form' in data ? undefined : old?.form, 'list' in data ? undefined : old?.list, ctx.tx, true);
  data.form = 'form' in data ? changed.form : kept.form;
  data.list = 'list' in data ? changed.list : kept.list;
  data.name = def.labelPlural;
  if (Object.keys(changed.labels).length) await rename(def, changed.labels, ctx);
}

/** Bezeichnungen: feste Felder als eigene Bezeichnung (Standard = löschen), eigene Felder direkt */
async function rename(def: ModelDef, labels: Record<string, string>, ctx: HookContext) {
  const can = (p: string) => ctx.user.permissions.has('*') || ctx.user.permissions.has(p);
  let terms_ = false;
  let custom = false;
  for (const [k, label] of Object.entries(labels)) {
    const f = def.fields[k];
    if (f.custom) {
      if (!can('custom_field.write')) throw new UserError(`„${f.label}“ umbenennen: dafür fehlt das Recht „Eigene Felder: Bearbeiten“`, 403);
      await ctx.tx
        .update(customFields)
        .set({ label, updatedBy: ctx.user.id, updatedAt: new Date() })
        .where(and(eq(customFields.model, def.name), eq(customFields.code, f.custom)));
      custom = true;
      continue;
    }
    if (!can('term.create') || !can('term.write') || !can('term.delete')) throw new UserError(`„${f.label}“ umbenennen: dafür fehlt das Recht „Eigene Bezeichnungen“`, 403);
    await ctx.tx.delete(terms).where(and(eq(terms.model, def.name), eq(terms.field, k)));
    if (label !== originalLabel(def.name, k)) await ctx.tx.insert(terms).values({ model: def.name, field: k, label, createdBy: ctx.user.id, updatedBy: ctx.user.id });
    terms_ = true;
  }
  if (custom) await loadCustomFields(ctx.tx);
  if (terms_) await loadTerms(ctx.tx);
}

export const viewSettingModel = defineModel({
  name: 'view_setting',
  label: 'Angepasstes Formular',
  labelPlural: 'Formulare und Listen',
  app: 'Einstellungen',
  icon: 'layout',
  table: viewSettings,
  displayField: 'name',
  order: 'name',
  reloadsMeta: true,
  groups: [
    { key: 'main', label: '' },
    { key: 'form', label: 'Formular' },
    { key: 'list', label: 'Liste' },
  ],
  fields: {
    model: {
      label: 'Bereich',
      type: 'selection',
      required: true,
      list: true,
      options: areas,
      group: 'main',
      help: 'Am einfachsten über „Anpassen“ oben im Formular oder in der Liste des Bereichs',
    },
    name: { label: 'Bezeichnung', type: 'char', readonly: true, search: true, group: 'main', hidden: true },
    form: { label: 'Formular', type: 'json', widget: 'formlayout', group: 'form' },
    list: { label: 'Liste', type: 'json', widget: 'listlayout', group: 'list' },
    updatedAt: { label: 'Geändert', type: 'datetime', readonly: true, list: true },
  },
  hooks: {
    async beforeCreate(data, ctx) {
      await prepare(data, undefined, ctx);
    },
    async beforeWrite(data, old, ctx) {
      await prepare(data, old, ctx);
    },
    async afterCreate(_r, ctx) {
      await loadViews(ctx.tx);
    },
    async afterWrite(_r, ctx) {
      await loadViews(ctx.tx);
    },
    async afterDelete(_r, ctx) {
      await loadViews(ctx.tx);
    },
  },
});
