/**
 * Eigene Bereiche (wie Odoo Studio „neue App“): Administratoren legen unter Einstellungen einen Bereich an, z. B.
 * „Prüfberichte“ im Menü Projekte. Die Datenbank legt die Tabelle an (Migration 0179), core/areas.ts das Modell. Felder
 * kommen danach im Formular-Editor dazu („Felder und Formular einrichten“) – als eigene Felder.
 */
import { eq } from 'drizzle-orm';
import { customAreaRoles, customAreas } from '../db/schema';
import { defineModel, HookContext } from '../core/model';
import { allModels } from '../core/registry';
import { AREA_ICONS } from '../core/areas';
import { loadCustomizing } from '../core/customFields';
import { grantReader } from '../dashboards/reader';
import { forgetCompanyTables } from '../dashboards/company-scope';

/** vorhandene Menüs als Vorschlag – ein neuer Name legt ein neues Menü an */
const appNames = () => [...new Set(allModels().filter((m) => !m.hideInMenu).map((m) => m.app))].sort((a, b) => a.localeCompare(b, 'de'));

async function reload(ctx: HookContext) {
  await loadCustomizing(ctx.tx);
  forgetCompanyTables();
}

export const customAreaModel = defineModel({
  name: 'custom_area',
  label: 'Eigener Bereich',
  labelPlural: 'Eigene Bereiche',
  app: 'Einstellungen',
  icon: 'box',
  table: customAreas,
  displayField: 'labelPlural',
  order: 'labelPlural',
  reloadsMeta: true,
  groups: [
    { key: 'main', label: 'Bereich' },
    { key: 'features', label: 'Ausstattung' },
    { key: 'access', label: 'Zugriff' },
  ],
  fields: {
    labelPlural: { label: 'Name im Menü', type: 'char', required: true, maxLength: 100, list: true, search: true, group: 'main', help: 'Mehrzahl, z. B. „Prüfberichte“' },
    label: { label: 'Ein Datensatz heißt', type: 'char', required: true, maxLength: 100, list: true, group: 'main', help: 'Einzahl, z. B. „Prüfbericht“' },
    app: {
      label: 'Menü',
      type: 'char',
      required: true,
      maxLength: 60,
      list: true,
      group: 'main',
      suggest: appNames,
      help: 'Ein vorhandenes Menü (z. B. Projekte) oder ein neuer Name für ein eigenes Menü',
    },
    icon: { label: 'Symbol', type: 'selection', options: AREA_ICONS, group: 'main' },
    code: {
      label: 'Kürzel',
      type: 'char',
      maxLength: 40,
      group: 'main',
      // nur beim Anlegen (danach unveränderlich, steht im technischen Namen)
      showIf: { id: null },
      help: 'Leer = aus der Bezeichnung. Adresse und API: x_<Kürzel>. Später nicht änderbar.',
    },
    model: { label: 'Technischer Name', type: 'char', readonly: true, list: true, group: 'main', showIf: { id: { not: null } }, help: 'Adresse /m/<Name>, Feldnamen in API und Export' },
    nameLabel: {
      label: 'Name eines Datensatzes heißt',
      type: 'char',
      maxLength: 60,
      group: 'features',
      help: 'Pflichtfeld jedes Datensatzes, z. B. „Titel“ oder „Bezeichnung“ (Standard)',
    },
    numberPrefix: {
      label: 'Laufende Nummer mit Präfix',
      type: 'char',
      maxLength: 20,
      group: 'features',
      help: 'Z. B. „PB-“ ergibt PB-0001, PB-0002 …; leer = ohne Nummer. Zähler unter Einstellungen › Nummernkreise.',
    },
    stagesText: {
      label: 'Phasen',
      type: 'text',
      group: 'features',
      help: 'Eine Zeile je Phase, z. B. Offen, In Arbeit, Erledigt – dann öffnet der Bereich als Board zum Verschieben. Neue Datensätze starten in der ersten Phase, die letzte gilt als erledigt.',
    },
    withDate: { label: 'Mit Datum', type: 'bool', group: 'features', help: 'Mit Kalender; im Board wird ein überschrittenes Datum rot' },
    withUser: { label: 'Mit verantwortlicher Person', type: 'bool', group: 'features', help: 'Benutzer; im Board als Kürzel, im Kalender als Farbe und Auswahl' },
    roleIds: {
      label: 'Rollen mit Zugriff',
      type: 'many2many',
      relation: 'role',
      through: { table: customAreaRoles, from: 'areaId', to: 'roleId' },
      group: 'access',
      help: 'Diese Rollen dürfen lesen, anlegen und bearbeiten. Löschen und Feineres unter Einstellungen › Rollen; Administratoren dürfen immer alles.',
    },
    stages: { label: 'Phasen (gelesen)', type: 'json', readonly: true, hidden: true },
  },
  actions: [
    {
      key: 'fields',
      label: 'Felder und Formular einrichten',
      primary: true,
      run: async (r) => ({ message: 'Felder per „Neues Feld“ anlegen und anordnen – dann speichern', url: `/anpassen/${r.model}` }),
    },
    {
      key: 'open',
      label: 'Bereich öffnen',
      permission: 'read',
      run: async (r) => ({ message: '', url: `/m/${r.model}` }),
    },
  ],
  hooks: {
    async afterCreate(row, ctx) {
      const [a] = await ctx.tx.select({ model: customAreas.model }).from(customAreas).where(eq(customAreas.id, row.id as number));
      await grantReader(ctx.tx, a.model);
      await reload(ctx);
    },
    async afterWrite(_row, ctx) {
      await reload(ctx);
    },
    async afterDelete(_old, ctx) {
      await reload(ctx);
    },
  },
});
