/**
 * Zuordnung der Odoo-Felder für den Import.
 *
 * Standardfelder von Odoo (res.partner, hr.employee, project.task …) kennt der Import selbst. Was in jeder
 * Odoo-Installation anders heißt, steht in einer Zuordnungsdatei (JSON):
 *
 *  - `models`: eigene Modelle aus Odoo Studio (z. B. Einsatzplanung, Unfallberichte) → Odoo-Modellname.
 *    Ein Bereich ohne Eintrag wird übersprungen.
 *  - `fields`: je Bereich die Odoo-Felder (meist x_studio_…), z. B. `"employee": { "weeklyHours": "x_studio_stunden" }`.
 *    Für Studio-Modelle sind die Felder vorbelegt, die Odoo Studio selbst anlegt (x_name, x_active, x_studio_sequence …).
 *  - `customFields`: „Feld beim Import“ eigener Felder in Kraken, z. B. `"task.kostenstelle": "x_studio_cost_center"`
 *    (überschreibt den Wert in den Einstellungen für diesen Lauf).
 *
 * Laden: `--mapping datei.json`, Umgebungsvariable `ODOO_MAPPING` oder `mapping.json` im CSV-Ordner.
 * Vorlage mit allen Schlüsseln: docs/odoo-mapping.example.json
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** Bereiche mit eigenem Studio-Modell */
export const STUDIO_MODELS = [
  'assignment',
  'maintenanceTag',
  'maintenance',
  'accident',
  'inspection',
  'findingStage',
  'finding',
  'bodyPart',
  'injuryStage',
  'injury',
  'healthCheck',
] as const;
export type StudioModel = (typeof STUDIO_MODELS)[number];

/** Alle Bereiche und ihre Felder (Schlüssel → Bedeutung) – zugleich die Prüfliste für Zuordnungsdateien */
export const MAPPING_FIELDS: Record<string, Record<string, string>> = {
  employee: {
    personnelNumber: 'Personalnummer (sonst registration_number)',
    entryDate: 'Eintrittsdatum (sonst first_contract_date)',
    firstEntryDate: 'Ersteintritt, falls abweichend',
    weeklyHours: 'Wochenstunden (unter 35 → Teilzeit)',
  },
  project: { digitalMeasurements: 'Digitales Aufmaß (Ja/Nein)' },
  task: {
    voucherNumber: 'Belegnummer',
    region: 'Region',
    coordinates: 'Koordinaten',
    visitMinutes: 'Besuchsdauer in Minuten',
    arrivalWindowHours: 'Ankunftsfenster in Stunden',
    department: 'Zuständige Abteilung (Verknüpfung)',
  },
  assignment: {
    name: 'Name', employee: 'Mitarbeiter', project: 'Projekt', vehicle: 'Fahrzeug', date: 'Datum (ganzer Tag)',
    start: 'Beginn', stop: 'Ende', label: 'Bezeichnung', active: 'Aktiv',
  },
  maintenanceTag: { name: 'Name', color: 'Farbe' },
  maintenance: {
    name: 'Name', vehicle: 'Fahrzeug', type: 'Wartungstyp', plannedDate: 'Geplant am', start: 'Beginn (statt „Geplant am“)',
    doneOn: 'Erledigt am', intervalDays: 'Intervall in Tagen', status: 'Status', partner: 'Werkstatt', tags: 'Stichwörter', active: 'Aktiv',
  },
  accident: {
    name: 'Name', date: 'Datum', location: 'Ort', vehicle: 'Fahrzeug', type: 'Art des Unfalls', ownFault: 'Eigenverschulden',
    thirdPartyFault: 'Fremdverschulden', totalLoss: 'Totalschaden', value: 'Schadenshöhe', partner: 'Gegner/Versicherung',
    supervisor: 'Vorgesetzte(r)', state: 'Status', notes: 'Notizen (HTML)', notesText: 'Notizen (Text)', active: 'Aktiv',
  },
  inspection: {
    name: 'Name', number: 'Begehungsnummer', date: 'Datum', start: 'Beginn (statt Datum)', area: 'Bereich', department: 'Abteilung',
    project: 'Projekt', company: 'Unternehmen', active: 'Aktiv',
  },
  findingStage: { name: 'Name', sequence: 'Reihenfolge', fold: 'Eingeklappt', foldAlt: 'Eingeklappt (anderes Feld)', active: 'Aktiv' },
  finding: {
    name: 'Name', inspection: 'Begehung', inspectionAlt: 'Begehung (zweites Feld)', description: 'Beschreibung', rating: 'Bewertung',
    actionNeed: 'Handlungsbedarf', recommendedMeasures: 'Empfohlene Maßnahmen', implementedMeasures: 'Umgesetzte Maßnahmen',
    deadline: 'Frist', priority: 'Priorität', stage: 'Phase', checkedOn: 'Wirksamkeit kontrolliert am', sequence: 'Reihenfolge', active: 'Aktiv',
  },
  bodyPart: { name: 'Name', sequence: 'Reihenfolge', active: 'Aktiv' },
  injuryStage: { name: 'Name', sequence: 'Reihenfolge', fold: 'Eingeklappt', foldAlt: 'Eingeklappt (anderes Feld)', active: 'Aktiv' },
  injury: {
    name: 'Name', employee: 'Betroffene(r) Mitarbeiter(in)', department: 'Abteilung', project: 'Projekt', company: 'Unternehmen',
    incidentType: 'Vorfallart', occurredAt: 'Unfallzeitpunkt', reportedOn: 'Gemeldet am', location: 'Unfallort', course: 'Unfallhergang',
    cause: 'Unfallursache', injuryDescription: 'Verletzung', bodyParts: 'Verletzte Körperteile', firstAid: 'Erste-Hilfe-Maßnahme',
    firstAider: 'Ersthelfer(in)', dressingMaterial: 'Verbrauchtes Verbandmaterial', witnesses: 'Augenzeugen', ppeStatus: 'PSA-Status',
    ppeWorn: 'Getragene PSA', firstNoticeBy: 'Erste Kenntnisnahme durch', immediateMeasures: 'Sofortmaßnahmen', reasons: 'Gründe',
    improvements: 'Maßnahmen zur Verbesserung', trafficAccident: 'Verkehrsunfall (Ja/Nein)', violence: 'Gewaltereignis (Ja/Nein)',
    policeStation: 'Polizeidienststelle', policeFileNumber: 'Polizeiliches Aktenzeichen', travelStart: 'Startort der Dienstreise',
    travelDestination: 'Zielort der Dienstreise', transport: 'Verkehrsmittel', routeDeviation: 'Abweichung vom direkten Weg',
    deviationReason: 'Begründung der Abweichung', priority: 'Priorität (Stern)', priorityText: 'Priorität (Auswahl)', stage: 'Phase', active: 'Aktiv',
  },
  healthCheck: {
    name: 'Name', employee: 'Mitarbeiter', kind: 'Vorsorge (Pflicht/Angebot/Wunsch)', checkType: 'Vorsorgeart', offeredOn: 'Angeboten am',
    accepted: 'Angebot angenommen', acceptedOn: 'Angenommen am', proofFile: 'Nachweisdatei (Dateiname)', active: 'Aktiv',
  },
};

/** Felder, die Odoo Studio in jedem neuen Modell selbst anlegt – gelten, solange die Zuordnung nichts anderes sagt */
const STUDIO_DEFAULTS: Record<string, string> = {
  name: 'x_name',
  active: 'x_active',
  color: 'x_color',
  sequence: 'x_studio_sequence',
  fold: 'x_studio_fold',
  foldAlt: 'x_fold',
  stage: 'x_studio_stage_id',
  priority: 'x_studio_priority',
  partner: 'x_studio_partner_id',
  notes: 'x_studio_notes',
  value: 'x_studio_value',
  company: 'x_studio_company_id',
  date: 'x_studio_date',
  start: 'x_studio_date_start',
  stop: 'x_studio_date_stop',
  tags: 'x_studio_tag_ids',
};

export interface OdooMapping {
  models: Partial<Record<StudioModel, string>>;
  fields: Record<string, Record<string, string>>;
  customFields: Record<string, string>;
}

export const EMPTY_MAPPING: OdooMapping = { models: {}, fields: {}, customFields: {} };

const NAME = /^[a-z_][a-z0-9_.]*$/i;

/** Zuordnung prüfen – Tippfehler in Schlüsseln fallen sofort auf statt still nichts zu übernehmen */
export function parseMapping(raw: unknown, source = 'Zuordnung'): OdooMapping {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${source}: erwartet ein JSON-Objekt`);
  const o = raw as Record<string, unknown>;
  const unknownTop = Object.keys(o).filter((k) => !['models', 'fields', 'customFields', '$comment'].includes(k));
  if (unknownTop.length) throw new Error(`${source}: unbekannte Angabe ${unknownTop.join(', ')} (erlaubt: models, fields, customFields)`);
  const obj = (v: unknown, what: string): Record<string, string> => {
    if (v === undefined) return {};
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${source}: ${what} muss ein Objekt sein`);
    const out: Record<string, string> = {};
    for (const [k, val] of Object.entries(v)) {
      if (k === '$comment') continue;
      if (val === null || val === '') continue; // leer = nicht übernehmen
      if (typeof val !== 'string' || !NAME.test(val)) throw new Error(`${source}: ${what}.${k} ist kein gültiger Odoo-Name`);
      out[k] = val;
    }
    return out;
  };
  const models = obj(o.models, 'models');
  const badModels = Object.keys(models).filter((k) => !(STUDIO_MODELS as readonly string[]).includes(k));
  if (badModels.length) throw new Error(`${source}: unbekannte(r) Bereich(e) in models: ${badModels.join(', ')} (erlaubt: ${STUDIO_MODELS.join(', ')})`);
  const fields: Record<string, Record<string, string>> = {};
  const rawFields = o.fields === undefined ? {} : o.fields;
  if (!rawFields || typeof rawFields !== 'object' || Array.isArray(rawFields)) throw new Error(`${source}: fields muss ein Objekt sein`);
  for (const [section, f] of Object.entries(rawFields as Record<string, unknown>)) {
    if (section === '$comment') continue;
    const known = MAPPING_FIELDS[section];
    if (!known) throw new Error(`${source}: unbekannter Bereich fields.${section} (erlaubt: ${Object.keys(MAPPING_FIELDS).join(', ')})`);
    const parsed = obj(f, `fields.${section}`);
    const bad = Object.keys(parsed).filter((k) => !(k in known));
    if (bad.length) throw new Error(`${source}: unbekannte(s) Feld(er) in fields.${section}: ${bad.join(', ')} (erlaubt: ${Object.keys(known).join(', ')})`);
    fields[section] = parsed;
  }
  const customFields = obj(o.customFields, 'customFields');
  const badCustom = Object.keys(customFields).filter((k) => !/^[a-z_]+\.[a-z0-9_]+$/.test(k));
  if (badCustom.length) throw new Error(`${source}: customFields erwartet „modell.code“, nicht ${badCustom.join(', ')}`);
  return { models, fields, customFields };
}

export function loadMapping(file: string): OdooMapping {
  if (!existsSync(file)) throw new Error(`Zuordnungsdatei ${file} nicht gefunden`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`Zuordnungsdatei ${file}: kein gültiges JSON (${(e as Error).message})`);
  }
  return parseMapping(raw, path.basename(file));
}

/** Odoo-Felder eines Bereichs: Zuordnung, bei Studio-Modellen ergänzt um die Felder, die Studio selbst anlegt */
export function sectionFields(mapping: OdooMapping, section: string): Record<string, string> {
  const known = MAPPING_FIELDS[section] ?? {};
  const studio = (STUDIO_MODELS as readonly string[]).includes(section);
  const out: Record<string, string> = {};
  for (const key of Object.keys(known)) {
    const v = mapping.fields[section]?.[key] ?? (studio ? STUDIO_DEFAULTS[key] : undefined);
    if (v) out[key] = v;
  }
  return out;
}
