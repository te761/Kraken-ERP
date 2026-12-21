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

/** Eigener Bereich (custom_areas, core/areas.ts): Modell und Tabelle heißen x_<kürzel> */
export const isAreaModel = (name: string) => name.startsWith('x_');

/** Eigene Bereiche ersetzen (beim Start und nach jeder Änderung an custom_areas) – feste Modelle bleiben */
export function setAreaModels(defs: ModelDef[]) {
  for (const name of [...models.keys()]) if (isAreaModel(name)) models.delete(name);
  for (const def of defs) {
    if (!isAreaModel(def.name) || models.has(def.name)) throw new Error(`Eigener Bereich ${def.name} ungültig oder doppelt`);
    models.set(def.name, def);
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
  /** many2one: beim verknüpften Datensatz als Liste zeigen */
  showOnTarget?: boolean;
  id: number;
}

/** Felder und Abschnitte ohne eigene Felder – je Modellobjekt (eigene Bereiche werden beim Neuladen neu gebaut) */
const base = new WeakMap<ModelDef, Pick<ModelDef, 'fields' | 'groups'>>();
const slug = (t: string) =>
  t
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');

/**
 * Eigene Felder in die Modelle einhängen (beim Start und nach jeder Änderung an custom_fields). Verweisfelder mit
 * „beim verknüpften Datensatz zeigen“ erscheinen dort als Liste (one2many), z. B. Prüfberichte am Projekt.
 */
export function applyCustomFields(rows: CustomFieldRow[]) {
  const live = rows.filter((r) => r.active && models.has(r.relation ?? r.model)).sort((x, y) => x.sequence - y.sequence || x.id - y.id);
  for (const def of models.values()) {
    if (!base.has(def)) base.set(def, { fields: def.fields, groups: def.groups });
    const b = base.get(def)!;
    const mine = supportsCustomFields(def) ? live.filter((r) => r.model === def.name) : [];
    const back = live.filter((r) => r.showOnTarget && r.type === 'many2one' && r.relation === def.name && models.has(r.model) && supportsCustomFields(models.get(r.model)!));
    if (!mine.length && !back.length) {
      def.fields = b.fields;
      def.groups = b.groups;
      continue;
    }
    const fields: Record<string, FieldDef> = { ...b.fields };
    // ohne Abschnitte: die festen Felder bleiben vorn ohne Überschrift
    const groups = [...(b.groups?.length ? b.groups : [{ key: 'main', label: '' }])];
    for (const r of mine) {
      // eigene Bereiche: Felder ohne Abschnitt stehen bei Name und Nummer (dort gibt es nur eigene Felder)
      const group = r.section ? `x_${slug(r.section)}` : isAreaModel(def.name) ? groups[0].key : 'x_more';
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
    for (const r of back) {
      const source = models.get(r.model)!;
      // zwei Verweise aus demselben Bereich (z. B. Prüfer und Vertretung): Feld dazuschreiben
      const twice = back.filter((x) => x.model === r.model).length > 1;
      const key = `rel_${r.model}_${r.code}`;
      const label = twice ? `${source.labelPlural} (${r.label})` : source.labelPlural;
      groups.push({ key, label });
      fields[key] = { label, type: 'one2many', relation: r.model, inverse: `x_${r.code}`, group: key };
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

/** Rechte, die an keinem Modell hängen (z. B. Benachrichtigungen senden – auch für Automatisierungen) */
export const EXTRA_PERMISSIONS: [string, string][] = [
  ['employee.private', 'Mitarbeiter: Privatdaten sehen und ändern (Anschrift, Geburtsdatum, Notizen, Ausweisnummer, Entlohnung, Urlaubsanspruch und -rest, Überstunden-Saldo) – alle anderen sehen nur ihre eigenen'],
  ['notes.write', 'Notizen: an alle lesbaren Datensätze Notizen schreiben, auch ohne Bearbeiten-Recht (z. B. Automatisierungen, Dienstzugang einer Anbindung) – nicht an gesperrte'],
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
  ['notification.send', 'Benachrichtigungen an andere Benutzer senden (z. B. Automatisierungen, Anbindungen über die API)'],
  ['mail.send', 'E-Mails zu Datensätzen versenden, auch an Kunden und Lieferanten (z. B. Automatisierungen, Anbindungen über die API)'],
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
