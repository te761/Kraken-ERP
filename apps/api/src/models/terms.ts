/**
 * Eigene Bezeichnungen (Einstellungen): Bereiche und Felder umbenennen, ohne Code – z. B. „Aufmaß“ → „Leistungsnachweis“.
 * Gilt überall: Menü, Listen, Formulare, Export, PDF-Überschriften, Automatisierungen.
 */
import { terms } from '../db/schema';
import { defineModel, Options } from '../core/model';
import { allModels, getModel } from '../core/registry';
import { UserError } from '../core/errors';
import { loadTerms, originalLabel } from '../core/terms';

const areas = (): Options =>
  allModels()
    .filter((m) => m.name !== 'term')
    .map((m) => [m.name, `${originalLabel(m.name) ?? m.label} (${m.app})`] as [string, string])
    .sort((a, b) => a[1].localeCompare(b[1], 'de'));

function check(data: Record<string, unknown>, old: Record<string, unknown> = {}) {
  const model = (data.model ?? old.model) as string;
  const m = getModel(model);
  if (!m) throw new UserError('Unbekannter Bereich', 400, { model: 'Unbekannt' });
  if (typeof data.field === 'string') data.field = data.field.trim() || null;
  const field = (data.field === undefined ? old.field : data.field) as string | null;
  if (field) {
    // Feld über den technischen Namen oder seine Bezeichnung finden (z. B. „Menge“)
    const want = field.toLowerCase();
    const key = m.fields[field] ? field : Object.keys(m.fields).find((k) => [originalLabel(model, k), m.fields[k].label].some((l) => l?.toLowerCase() === want));
    if (!key) throw new UserError(`„${field}“ ist kein Feld von ${m.labelPlural} – Bezeichnung oder technischen Namen angeben (siehe Dashboards › Datenmodell)`, 400, { field: 'Unbekanntes Feld' });
    if (m.fields[key].custom) throw new UserError('Eigene Felder benennt man direkt unter Einstellungen › Eigene Felder um', 400, { field: 'Eigenes Feld' });
    data.field = key;
  }
}

export const termModel = defineModel({
  name: 'term',
  label: 'Eigene Bezeichnung',
  labelPlural: 'Eigene Bezeichnungen',
  app: 'Einstellungen',
  icon: 'edit',
  table: terms,
  displayField: 'label',
  order: 'model',
  reloadsMeta: true,
  fields: {
    model: { label: 'Bereich', type: 'selection', required: true, list: true, options: areas, help: 'z. B. Aufmaße' },
    field: { label: 'Feld', type: 'char', maxLength: 60, list: true, help: 'Leer = den Bereich selbst umbenennen. Sonst Bezeichnung des Feldes (z. B. „Frist“) oder technischer Name' },
    label: { label: 'Neue Bezeichnung', type: 'char', required: true, maxLength: 120, list: true, search: true },
    labelPlural: { label: 'Mehrzahl', type: 'char', maxLength: 120, list: true, help: 'Nur für Bereiche, z. B. „Leistungsnachweise“ (Menü, Listen)' },
  },
  hooks: {
    beforeCreate(data) {
      check(data);
    },
    beforeWrite(data, old) {
      check(data, old);
    },
    async afterCreate(_r, ctx) {
      await loadTerms(ctx.tx);
    },
    async afterWrite(_r, ctx) {
      await loadTerms(ctx.tx);
    },
    async afterDelete(_r, ctx) {
      await loadTerms(ctx.tx);
    },
  },
});
