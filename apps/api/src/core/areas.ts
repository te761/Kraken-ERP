/**
 * Eigene Bereiche (wie Odoo Studio „neue App“): Administratoren legen z. B. „Prüfberichte“ an – mit Liste, Formular,
 * Rechten, Verlauf, Notizen, Dateien, Suche, Export, PDF, Automatisierungen und Dashboards wie jeder feste Bereich.
 *
 * Die Datenbank legt je Bereich die Tabelle x_<kürzel> mit festen Spalten an (Migration 0180); hier entstehen daraus zur
 * Laufzeit Drizzle-Tabelle und Modell. Alle weiteren Felder sind eigene Felder (custom_fields) und kommen wie bei festen
 * Bereichen über applyCustomFields dazu. Neu geladen wird beim Start, nach jeder Änderung und über LISTEN (customFields.ts).
 */
import { asc } from 'drizzle-orm';
import { boolean, date, integer, jsonb, pgTable, serial, timestamp, varchar } from 'drizzle-orm/pg-core';
import { db, Tx } from '../db/client';
import { customAreas } from '../db/schema';
import { defineModel, FieldDef, ModelDef, Options } from './model';
import { setAreaModels } from './registry';
import { forgetTerms } from './terms';
import { listColumns } from './views';

export interface AreaRow {
  code: string;
  model: string;
  label: string;
  labelPlural: string;
  app: string;
  icon: string | null;
  nameLabel: string;
  numberPrefix: string | null;
  stages: [string, string][] | null;
  withDate: boolean;
  withUser: boolean;
}

/** Symbole zur Auswahl (Namen wie in der Oberfläche, components/AppIcon.tsx) */
export const AREA_ICONS: Options = [
  ['box', 'Paket'],
  ['clipboard', 'Klemmbrett'],
  ['check', 'Checkliste'],
  ['file-text', 'Dokument'],
  ['folder', 'Ordner'],
  ['calendar', 'Kalender'],
  ['wrench', 'Werkzeug'],
  ['hardhat', 'Bauhelm'],
  ['truck', 'Fahrzeug'],
  ['building', 'Gebäude'],
  ['users', 'Personen'],
  ['tag', 'Etikett'],
  ['shield', 'Schild'],
  ['alert', 'Warnung'],
  ['heart', 'Gesundheit'],
  ['plug', 'Strom'],
  ['ruler', 'Lineal'],
  ['book', 'Buch'],
  ['zap', 'Blitz'],
  ['list', 'Liste'],
  ['map', 'Karte'],
];

/** Tabelle eines Bereichs – dieselben Spalten wie in custom_area_created() (Migration 0180) */
function areaTable(model: string, firstStage: string | undefined) {
  const stage = varchar('stage', { length: 60 });
  return pgTable(model, {
    id: serial('id').primaryKey(),
    companyId: integer('company_id'),
    name: varchar('name', { length: 200 }).notNull(),
    number: varchar('number', { length: 40 }),
    // Vorbelegung nur für die Oberfläche (die Datenbank setzt die erste Phase ohnehin)
    stage: firstStage ? stage.default(firstStage) : stage,
    date: date('date'),
    userId: integer('user_id'),
    active: boolean('active').notNull().default(true),
    custom: jsonb('custom').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: integer('created_by'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    updatedBy: integer('updated_by'),
  });
}

/** Modell eines Bereichs aus seiner Einrichtung */
export function areaModel(a: AreaRow): ModelDef {
  const stages = a.stages?.length ? a.stages : null;
  const fields: Record<string, FieldDef> = {};
  if (a.numberPrefix) fields.number = { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' };
  fields.name = { label: a.nameLabel, type: 'char', required: true, maxLength: 200, list: true, search: true, group: 'main' };
  if (stages) fields.stage = { label: 'Phase', type: 'selection', options: stages, list: true, group: 'main' };
  if (a.withDate) fields.date = { label: 'Datum', type: 'date', list: true, group: 'main' };
  if (a.withUser) fields.userId = { label: 'Verantwortlich', type: 'many2one', relation: 'user', list: true, group: 'main' };
  fields.companyId = { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' };

  const def: ModelDef = defineModel({
    name: a.model,
    label: a.label,
    labelPlural: a.labelPlural,
    app: a.app,
    icon: a.icon ?? 'box',
    table: areaTable(a.model, stages?.[0][0]),
    displayField: 'name',
    order: '-id',
    companyField: 'companyId',
    groups: [{ key: 'main', label: '' }],
    fields,
    defaultView: stages ? 'kanban' : 'list',
    kanban: stages
      ? {
          groupBy: 'stage',
          // Karten zeigen, was in der Liste steht (auch angepasst) – ohne Name und Phase
          get fields() {
            return listColumns(def)
              .filter((k) => k !== 'name' && k !== 'stage')
              .slice(0, 4);
          },
          date: a.withDate ? 'date' : undefined,
          people: a.withUser ? 'userId' : undefined,
        }
      : undefined,
    calendar: a.withDate
      ? { start: 'date', title: a.numberPrefix ? ['number', 'name'] : ['name'], color: a.withUser ? 'userId' : undefined, filter: a.withUser ? 'userId' : undefined }
      : undefined,
    hooks: a.numberPrefix
      ? {
          async beforeCreate(data, ctx) {
            data.number = await ctx.nextSequence(a.model);
          },
        }
      : undefined,
  });
  return def;
}

/** Bereiche aus der Datenbank als Modelle registrieren; danach eigene Felder, Bezeichnungen und Ansichten neu anwenden */
export const readAreas = async (tx: Tx = db) => (await tx.select().from(customAreas).orderBy(asc(customAreas.id))) as AreaRow[];

export function applyAreas(rows: AreaRow[]) {
  // gemerkte Standardbezeichnungen gehören zum alten Modellobjekt
  forgetTerms((key) => key.startsWith('x_'));
  setAreaModels(rows.map(areaModel));
}
