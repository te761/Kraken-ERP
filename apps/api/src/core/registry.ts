import { getTableColumns } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { isColumnField, ModelDef } from './model';

const models = new Map<string, ModelDef>();

export function registerModels(defs: ModelDef[]) {
  for (const def of defs) {
    if (models.has(def.name)) throw new Error(`Modell ${def.name} doppelt registriert`);
    models.set(def.name, def);
  }
  // Konsistenz prüfen, damit Tippfehler beim Start auffallen statt zur Laufzeit.
  for (const def of models.values()) {
    const cols = getTableColumns(def.table);
    for (const [key, f] of Object.entries(def.fields)) {
      if (isColumnField(f) && !cols[key]) throw new Error(`${def.name}.${key}: Spalte fehlt in der Tabelle`);
      if (['many2one', 'many2many', 'one2many'].includes(f.type) && !models.has(f.relation ?? '')) {
        throw new Error(`${def.name}.${key}: Zielmodell ${f.relation} unbekannt`);
      }
      if (f.type === 'password' && !cols[f.hashColumn ?? '']) throw new Error(`${def.name}.${key}: hashColumn fehlt`);
    }
    if (!cols[def.displayField]) throw new Error(`${def.name}: displayField ${def.displayField} fehlt`);
  }
}

export function getModel(name: string): ModelDef | undefined {
  return models.get(name);
}

export function allModels(): ModelDef[] {
  return [...models.values()];
}

export function columns(def: ModelDef): Record<string, PgColumn> {
  return getTableColumns(def.table) as Record<string, PgColumn>;
}

export const PERMISSION_ACTIONS = [
  ['read', 'Lesen'],
  ['create', 'Anlegen'],
  ['write', 'Bearbeiten'],
  ['delete', 'Löschen'],
] as const;

/** Alle vergebbaren Rechte, z. B. "partner.read" → "Kontakt: Lesen". */
/** Rechte, die an keinem Modell hängen (z. B. für den Prozess-Editor Node-RED) */
export const EXTRA_PERMISSIONS: [string, string][] = [
  ['prozesse.edit', 'Prozess-Editor (Node-RED): Abläufe bearbeiten und übernehmen'],
  ['prozesse.view', 'Prozess-Editor (Node-RED): Abläufe nur ansehen'],
  ['attendance.self', 'Zeiterfassung: selbst Kommen/Gehen buchen (App)'],
  ['attendance.kiosk', 'Zeiterfassung: Stempel-Terminal/Kiosk (RFID-Ausweise aller Mitarbeiter)'],
  ['leave.self', 'Abwesenheiten: selbst Urlaub beantragen und krank melden (App)'],
  ['leave.approve', 'Abwesenheiten: alle Anträge genehmigen (sonst nur die eigenen Mitarbeiter)'],
  ['notification.send', 'Benachrichtigungen an andere Benutzer senden (z. B. Node-RED)'],
];

export function permissionOptions(): [string, string][] {
  const opts: [string, string][] = [['*', 'Vollzugriff (Administrator)'], ...EXTRA_PERMISSIONS];
  for (const m of models.values()) {
    for (const [a, l] of PERMISSION_ACTIONS) opts.push([`${m.name}.${a}`, `${m.labelPlural}: ${l}`]);
  }
  return opts;
}

export function hasPermission(perms: Set<string>, model: string, action: string) {
  return perms.has('*') || perms.has(`${model}.*`) || perms.has(`${model}.${action}`);
}
