import { getTableColumns, getTableName, sql, SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { FieldDef, isColumnField, ModelDef } from './model';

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
      if ((f.type === 'password' || f.type === 'secret') && !cols[f.hashColumn ?? '']) throw new Error(`${def.name}.${key}: hashColumn fehlt`);
    }
    if (!cols[def.displayField]) throw new Error(`${def.name}: displayField ${def.displayField} fehlt`);
    if (def.companyVia) {
      const via = def.fields[def.companyVia];
      if (def.companyField) throw new Error(`${def.name}: companyField und companyVia schließen sich aus`);
      if (via?.type !== 'many2one' || !cols[def.companyVia]) throw new Error(`${def.name}: companyVia ${def.companyVia} ist kein many2one-Feld`);
    }
  }
}

export function getModel(name: string): ModelDef | undefined {
  return models.get(name);
}

export function allModels(): ModelDef[] {
  return [...models.values()];
}

/**
 * Spalten eines Modells; eigene Felder erscheinen als Ausdruck auf das JSONB (custom->>'kürzel'),
 * damit Lesen, Filtern, Suchen und Sortieren wie bei echten Spalten funktionieren.
 */
export function columns(def: ModelDef): Record<string, PgColumn> {
  const cols = getTableColumns(def.table) as Record<string, PgColumn>;
  if (!cols.custom) return cols;
  const out: Record<string, PgColumn | SQL> = { ...cols };
  for (const [key, f] of Object.entries(def.fields)) if (f.custom) out[key] = customExpr(cols.custom, f);
  return out as Record<string, PgColumn>;
}

function customExpr(col: PgColumn, f: FieldDef): SQL {
  const v = sql`(${col} ->> ${sql.raw(`'${f.custom}'`)})`;
  switch (f.type) {
    case 'int':
    case 'many2one':
      return sql`${v}::int`;
    case 'decimal':
    case 'money':
      return sql`${v}::numeric`;
    case 'bool':
      return sql`${v}::boolean`;
    case 'datetime':
      return sql`${v}::timestamptz`;
    default:
      return v; // Text, Datum (JJJJ-MM-TT sortiert als Text richtig), Auswahl
  }
}

/* ───────────── Eigene Felder (custom_fields) ───────────── */

/** Kann dieses Modell eigene Felder haben? (Tabelle mit Spalte custom) */
export const supportsCustomFields = (def: ModelDef) => !!getTableColumns(def.table).custom;
export const tableOf = (def: ModelDef) => getTableName(def.table);

export interface CustomFieldRow {
  model: string;
  code: string;
  label: string;
  type: string;
  options: [string, string][] | null;
  relation: string | null;
  digits: number | null;
  required: boolean;
  inList: boolean;
  searchable: boolean;
  section: string | null;
  sequence: number;
  help: string | null;
  active: boolean;
  id: number;
}

const base = new Map<string, Pick<ModelDef, 'fields' | 'groups'>>();
const slug = (t: string) =>
  t
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');

/** Eigene Felder in die Modelle einhängen (beim Start und nach jeder Änderung an custom_fields) */
export function applyCustomFields(rows: CustomFieldRow[]) {
  for (const def of models.values()) {
    if (!supportsCustomFields(def)) continue;
    if (!base.has(def.name)) base.set(def.name, { fields: def.fields, groups: def.groups });
    const b = base.get(def.name)!;
    const mine = rows.filter((r) => r.model === def.name && r.active && models.has(r.relation ?? def.name)).sort((x, y) => x.sequence - y.sequence || x.id - y.id);
    if (!mine.length) {
      def.fields = b.fields;
      def.groups = b.groups;
      continue;
    }
    const fields: Record<string, FieldDef> = { ...b.fields };
    // ohne Abschnitte: die festen Felder bleiben vorn ohne Überschrift
    const groups = [...(b.groups?.length ? b.groups : [{ key: 'main', label: '' }])];
    for (const r of mine) {
      const group = r.section ? `x_${slug(r.section)}` : 'x_more';
      if (!groups.some((g) => g.key === group)) groups.push({ key: group, label: r.section ?? 'Weitere Angaben' });
      fields[`x_${r.code}`] = {
        label: r.label,
        type: r.type as FieldDef['type'],
        required: r.required,
        list: r.inList,
        search: r.searchable,
        help: r.help ?? undefined,
        options: r.options ?? undefined,
        relation: r.relation ?? undefined,
        digits: r.digits ?? undefined,
        group,
        custom: r.code,
      };
    }
    def.fields = fields;
    def.groups = groups;
  }
}

export const PERMISSION_ACTIONS = [
  ['read', 'Lesen'],
  ['create', 'Anlegen'],
  ['write', 'Bearbeiten'],
  ['delete', 'Löschen'],
] as const;

/** Rechte, die an keinem Modell hängen (z. B. für den Prozess-Editor Node-RED) */
export const EXTRA_PERMISSIONS: [string, string][] = [
  ['employee.private', 'Mitarbeiter: Privatdaten sehen und ändern (Anschrift, Geburtsdatum, Notizen, Ausweisnummer, Entlohnung, Urlaubsanspruch und -rest, Überstunden-Saldo) – alle anderen sehen nur ihre eigenen'],
  ['notes.write', 'Notizen: an alle lesbaren Datensätze Notizen schreiben, auch ohne Bearbeiten-Recht (z. B. Dienstzugang Node-RED) – nicht an gesperrte'],
  ['prozesse.edit', 'Prozess-Editor (Node-RED): Abläufe bearbeiten und übernehmen – die Abläufe handeln mit dem Dienstzugang von Kraken; neue öffentliche Webhooks gibt ein Administrator frei. Mit NODERED_ALLOW_CODE=1 wirkt das Recht nur noch wie „ansehen“ (Bearbeiten mit Code-Bausteinen = Serverzugang, nur Administratoren)'],
  ['prozesse.view', 'Prozess-Editor (Node-RED): Abläufe nur ansehen'],
  ['attendance.self', 'Zeiterfassung: selbst Kommen/Gehen buchen (App)'],
  ['attendance.kiosk', 'Zeiterfassung: Stempel-Terminal/Kiosk (RFID-Ausweise aller Mitarbeiter)'],
  ['leave.self', 'Abwesenheiten: selbst Urlaub beantragen und krank melden (App)'],
  ['leave.approve', 'Abwesenheiten: alle Anträge genehmigen (sonst nur die eigenen Mitarbeiter)'],
  ['fleet.self', 'Fuhrpark: selbst Tankungen und Kilometerstand melden (App)'],
  ['expense.self', 'Spesen: selbst Verpflegung, Fahrten und Belege eintragen und einreichen (App)'],
  ['payout.approve', 'Lohn: Überstundenauszahlungen genehmigen'],
  ['performance.self', 'Leistungsvorgaben: eigene Tagesleistung eintragen'],
  ['performance.approve', 'Leistungsvorgaben: Tagesleistung und Bonus freigeben'],
  ['sale_order.costing', 'Angebote: Kalkulation sehen und bearbeiten (Mittellohn, Einzelkosten, Zuschläge, kalkulierter Preis, Deckungsbeitrag, Preisblätter)'],
  ['project.costing', 'Projekte: Nachkalkulation sehen (Erlöse, Kosten und Ergebnis je Projekt) und Kostensätze je Stunde an Mitarbeitern und Unternehmen pflegen'],
  ['expense.approve', 'Spesen: alle Spesen prüfen (sonst nur die der eigenen Projekte und Mitarbeiter)'],
  ['notification.send', 'Benachrichtigungen an andere Benutzer senden (z. B. Node-RED)'],
  ['mail.send', 'E-Mails zu Datensätzen versenden, auch an Kunden und Lieferanten (z. B. Node-RED)'],
  ['lms.self', 'Meine Schulungen: eigene fällige Schulungen machen, Nachweise ansehen und hochladen'],
  ['qm.read', 'QM-Handbuch: gültige Dokumente lesen und Kenntnisnahme bestätigen, Prozesslandkarte ansehen'],
  ['ticket.self', 'Tickets: eigene Anliegen an interne Teams melden (Meine Tickets, z. B. IT)'],
  ['ticket.manage', 'Tickets: alle Tickets aller Teams sehen (sonst nur eigene Teams und Tickets ohne Team)'],
  ['dashboard.create', 'Dashboards: eigene anlegen und teilen'],
  ['dashboard.manage', 'Dashboards: Übersichten der Apps und alle geteilten ändern'],
  ['dashboard.sql', 'Dashboards: SQL-Abfragen schreiben und Datenmodell ansehen (nur lesend)'],
  ['equipment.all', 'Arbeitsmittel: alle sehen (sonst nur die eigenen und die im eigenen Fahrzeug)'],
  ['privacy.manage', 'Datenschutz: Datenauskünfte erstellen (alle Daten einer Person), Personen anonymisieren, Löschvorschläge und Protokoll sehen'],
];

/** Alle vergebbaren Rechte, z. B. "partner.read" → "Kontakt: Lesen". */
export function permissionOptions(): [string, string][] {
  const opts: [string, string][] = [['*', 'Vollzugriff (Administrator)'], ...EXTRA_PERMISSIONS];
  for (const m of models.values()) {
    for (const [a, l] of PERMISSION_ACTIONS) opts.push([`${m.name}.${a}`, `${m.labelPlural}: ${l}`]);
  }
  return opts;
}

/** Darf der Benutzer dieses Feld sehen? (Feldrecht, siehe FieldDef.restricted; die Ausnahme „eigener Datensatz“ gilt je Zeile) */
export function canSeeField(user: { permissions: Set<string> }, f: FieldDef): boolean {
  return !f.restricted || user.permissions.has('*') || user.permissions.has(f.restricted.perm);
}

export function hasPermission(perms: Set<string>, model: string, action: string) {
  return perms.has('*') || perms.has(`${model}.*`) || perms.has(`${model}.${action}`);
}
