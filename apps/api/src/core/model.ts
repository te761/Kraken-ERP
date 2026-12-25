/**
 * Modell-Definitionen: ein Modell beschreibt einmal Tabelle, Felder, Beschriftungen und Logik.
 * Daraus entstehen automatisch API, Validierung, Rechte, Änderungsprotokoll und die Oberfläche
 * (Liste + Formular) – ähnlich wie Odoo-Modelle, nur explizit und typisiert.
 *
 * Neues Modell anlegen: Tabelle in db/schema.ts, Definition in models/*.ts, in models/index.ts registrieren,
 * `npm run db:generate` für die Migration.
 */
import type { SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import type { Tx } from '../db/client';

export type FieldType =
  | 'char'
  | 'text'
  | 'email'
  | 'phone'
  | 'url'
  | 'int'
  | 'money'
  | 'decimal'
  /** Dauer in Minuten, angezeigt als „8:09“ */
  | 'minutes'
  | 'bool'
  | 'date'
  | 'datetime'
  | 'selection'
  | 'multiselect'
  | 'many2one'
  | 'many2many'
  | 'one2many'
  | 'password'
  /** Geheimnis (z. B. Client-Secret): verschlüsselt in hashColumn, nie zurückgegeben */
  | 'secret'
  | 'signature'
  /** formatierter Text (Überschriften, Listen, Tabellen); bereinigt gespeichert */
  | 'html'
  | 'json';

export type Options = [value: string, label: string][];

export interface FieldDef {
  /** Eigenes Feld (custom_fields): Schlüssel im JSONB <tabelle>.custom – Spalte gibt es nicht */
  custom?: string;
  label: string;
  type: FieldType;
  required?: boolean;
  /** Nur anzeigen, nicht über die API schreibbar (z. B. berechnete Felder). */
  readonly?: boolean;
  help?: string;
  maxLength?: number;
  /** Auswahlwerte (selection / multiselect); als Funktion, wenn sie erst zur Laufzeit feststehen. */
  options?: Options | (() => Options);
  /** Zielmodell bei many2one / many2many / one2many. */
  relation?: string;
  /** one2many: Feld im Zielmodell, das hierher zeigt. */
  inverse?: string;
  /** many2many: Verknüpfungstabelle und ihre Spalten. */
  through?: { table: PgTable; from: string; to: string };
  /** password: Spalte, in die der Hash geschrieben wird; secret: Spalte für den verschlüsselten Wert. */
  hashColumn?: string;
  /** In der Listenansicht als Spalte zeigen. */
  list?: boolean;
  /** Bei der Schnellsuche berücksichtigen. */
  search?: boolean;
  /** Abschnitt im Formular. */
  group?: string;
  /** Feld nur zeigen, wenn ein anderes Feld einen Wert hat, z. B. { isCompany: false }; Liste = einer der Werte. */
  showIf?: Record<string, unknown>;
  /**
   * Vorschlag im Formular beim Anlegen, bei Datumsfeldern auch „heute“ oder „heute+7“ (web/src/format.ts, relativeDay). Nur
   * Oberfläche: API und Import müssen den Wert weiter selbst angeben. Eine Vorbelegung unter „Anpassen“ geht vor.
   */
  prefill?: string;
  /** Technisches Feld: nicht in Formular und Liste zeigen (z. B. von der Datenbank gepflegte Sperre). */
  hidden?: boolean;
  /** char: Vorschläge zum Auswählen, die Eingabe bleibt frei (z. B. vorhandene Menüs) */
  suggest?: () => string[];
  /** json: Eingabe-Baustein der Oberfläche, z. B. „formdata“ (Formular ausfüllen) oder „formschema“ (Vorlage bauen) */
  widget?: string;
  /**
   * many2one: Auswahl auf passende Datensätze einschränken, z. B. { orderId: 'measurementId.orderId' } =
   * nur Auftragspositionen des Auftrags, zu dem das Aufmaß gehört. Wert = Feld hier oder Feld.Feld im Verknüpften,
   * „=wert“ = fester Wert (z. B. { displayType: '=item' }: nur Positionen, keine Überschriften).
   * Nur Komfort in der Oberfläche – die Regel selbst prüft die Datenbank.
   */
  domain?: Record<string, string>;
  /** decimal: Nachkommastellen (Standard 2), z. B. 3 für Leistung in kW; money: bis zu so viele (z. B. 4 für Einkaufspreise je Meter) */
  digits?: number;
  /**
   * Nur mit diesem Recht (z. B. „employee.private“) lesen und schreiben; ohne das Recht liefert die API leer, Filter,
   * Sortierung, Suche, Verlauf, Auswertungen und Ereignisse blenden das Feld aus. `self` = Feld dieses Modells mit dem
   * Benutzer des Datensatzes: die Person sieht ihre eigenen Werte.
   */
  restricted?: { perm: string; self?: string };
}

/** Bedingung { feld: wert } bzw. { feld: [wert1, wert2] } gegen einen Datensatz prüfen. */
/**
 * Bedingung (visibleIf, showIf, readonlyIf): je Feld ein Wert, eine Liste erlaubter Werte oder `{ not: … }` (Wert bzw. Liste
 * ausgeschlossen, z. B. `{ retentionPercent: { not: null } }` = Feld gesetzt). `false` trifft auch leere Felder.
 */
export function matchesCondition(cond: Record<string, unknown> | undefined, row: Record<string, unknown>) {
  if (!cond) return true;
  return Object.entries(cond).every(([k, v]) => matchesValue(v, row[k]));
}
function matchesValue(v: unknown, value: unknown): boolean {
  if (Array.isArray(v)) return v.includes(value);
  if (v !== null && typeof v === 'object' && 'not' in v) return !matchesValue((v as { not: unknown }).not, value ?? null);
  if (v === null) return value === null || value === undefined;
  return (value ?? false) === v;
}

export interface UserContext {
  id: number;
  name: string;
  login: string;
  companyId: number;
  companyIds: number[];
  /**
   * Alle freigeschalteten Unternehmen, auch wenn die Oberfläche die Anzeige eingeschränkt hat („X-Kraken-Companies“).
   * Für Verweise und Anzeigenamen: wer zwei Unternehmen hat, darf auf beide verweisen, auch wenn gerade nur eines angezeigt wird.
   */
  allCompanyIds?: number[];
  permissions: Set<string>;
  /**
   * Herkunft einer Änderung, steht im Verlauf (Issue #10): bei Automatisierungen die Regel, bei Dienstzugängen
   * (API-Schlüssel) die Angabe im Kopf „X-Kraken-Source“
   */
  source?: string | null;
  /** Läuft im Auftrag einer Automatisierung: deren Nummer und Tiefe der Kette (Schutz vor Schleifen, siehe userTransaction) */
  automation?: { id: number; depth: number };
}

export interface HookContext {
  tx: Tx;
  user: UserContext;
  nextSequence: (code: string) => Promise<string>;
}

/** Kontext für Aktionen: schreibt am Datensatz vorbei an Sperren/Hooks, aber mit Verlauf. */
export interface ActionContext extends HookContext {
  set: (values: Record<string, unknown>) => Promise<void>;
  attach: (file: { name: string; mimeType: string; data: Buffer; purpose?: string }) => Promise<number>;
  note: (text: string) => Promise<void>;
}

/** Knopf am Datensatz, optional mit Eingabedialog (z. B. „Unterschreiben“, „Zuschnitt“). */
export interface ActionDef {
  key: string;
  label: string;
  /** Nur anzeigen/erlauben, wenn der Datensatz diese Werte hat, z. B. { state: 'draft' } */
  visibleIf?: Record<string, unknown>;
  /** Eingabefelder des Dialogs */
  input?: Record<string, FieldDef>;
  /** Sicherheitsabfrage vor dem Ausführen */
  confirm?: string;
  /** benötigtes Recht am Modell (Standard: write) */
  permission?: 'read' | 'write' | 'create' | 'delete';
  /** zusätzlich benötigtes Recht an einem anderen Modell, z. B. „vendor_bill.create“ für „Rechnung erfassen“ an der Bestellung */
  requires?: string;
  /** nur, wenn dieses Modul eingeschaltet ist (z. B. „Aufmaß anlegen“ am Auftrag) */
  module?: string;
  primary?: boolean;
  /** auch für mehrere in der Liste ausgewählte Datensätze auf einmal (jeder für sich; Eingaben gelten für alle) */
  bulk?: boolean;
  /** Vorbelegung des Dialogs aus dem Datensatz (z. B. Abrechnungsart des Auftrags) */
  defaults?: (record: Record<string, unknown>, ctx: HookContext) => Promise<Record<string, unknown>> | Record<string, unknown>;
  /** Rückgabe = Meldung für den Benutzer, optional mit Datensatz, der danach geöffnet wird */
  run: (record: Record<string, unknown>, input: Record<string, unknown>, ctx: ActionContext) => Promise<ActionResult | string | void>;
}

export interface ActionResult {
  message: string;
  open?: { model: string; id: number };
  /** eigene Seite der Oberfläche (z. B. /schulungen/termin/3) oder ein PDF der API (/api/…) */
  url?: string;
  /** Datei, die der Browser gleich herunterlädt (Anhang des Datensatzes) */
  download?: number;
}

/** Aktion ohne Datensatz, z. B. „DATEV-Export“ in der Liste; liefert optional eine Datei. */
export interface ListActionDef {
  key: string;
  label: string;
  input?: Record<string, FieldDef>;
  defaults?: () => Record<string, unknown>;
  /** benötigtes Recht am Modell (Standard: read) */
  permission?: 'read' | 'write' | 'create' | 'delete';
  /** Hinweis im Dialog vor dem Ausführen, passend zur Eingabe (z. B. noch ungeprüfte Tage); null = nichts zu sagen */
  hint?: (input: Record<string, unknown>, ctx: { tx: Tx; user: UserContext }) => Promise<{ text: string; link?: { to: string; label: string } } | null>;
  run: (input: Record<string, unknown>, ctx: HookContext) => Promise<{ message: string; file?: { name: string; mimeType: string; data: Buffer } }>;
}

export interface ModelDef {
  /** Technischer Name, z. B. "partner" – Teil der URL und der Rechte ("partner.read"). */
  name: string;
  label: string;
  labelPlural: string;
  /** App/Bereich im Menü, z. B. "Kontakte". */
  app: string;
  icon?: string;
  table: PgTable;
  fields: Record<string, FieldDef>;
  /** Feld, das als Anzeigename dient (in Verknüpfungen, Überschriften). */
  displayField: string;
  /** Standardsortierung, "-feld" für absteigend. */
  order?: string;
  /** Feld für die Mandantentrennung (company_id). */
  companyField?: string;
  /**
   * Mandantentrennung über den übergeordneten Datensatz (Positionen ohne eigenes company_id), z. B. 'invoiceId':
   * sichtbar ist eine Zeile nur, wenn ihr übergeordneter Datensatz sichtbar ist (dessen Unternehmen und Zeilenrechte).
   */
  companyVia?: string;
  /** Weitere Zeilenrechte (z. B. Tickets nur der eigenen Teams); gilt für Listen, Datensätze, Suche und Dashboards */
  rowAccess?: (user: UserContext) => SQL | undefined;
  /** Formularabschnitte in Reihenfolge. */
  groups?: { key: string; label: string }[];
  /** Nicht im Menü zeigen (z. B. Bankkonten, nur über Kontakt erreichbar). */
  hideInMenu?: boolean;
  /** Datensätze entstehen nur durch einen Ablauf (Upload, Abruf, Berechnung) – die Oberfläche bietet kein „Neu“ an */
  madeByFlow?: boolean;
  /** Dateiauswahl unter „Fotos und Dateien“ (accept-Attribut); null = jede Datei (z. B. DATANORM.001). Standard: Bilder, PDF, XML, GAEB */
  attachAccept?: string | null;
  actions?: ActionDef[];
  listActions?: ListActionDef[];
  /** Formular schreibgeschützt anzeigen, wenn der Datensatz diese Werte hat (z. B. { state: 'signed' } oder { state: ['posted', 'paid'] }). */
  readonlyIf?: Record<string, unknown>;
  /** Eigener Beleg statt Stammdatenblatt (z. B. Rechnung); gebuchte Belege liefert das Archiv. */
  pdfDocument?: (
    record: Record<string, unknown>,
    ctx: { tx: Tx; user: UserContext },
  ) => Promise<{ subject: string; recipient: string[]; info: [string, string][]; body: import('pdfmake/interfaces').Content[]; fileName: string; archived?: Buffer }>;
  /** Zusätzlicher Inhalt am Ende des PDFs (z. B. Unterschrift, Fotos). */
  pdfAppend?: (record: Record<string, unknown>, ctx: { tx: Tx }) => Promise<import('pdfmake/interfaces').Content[]>;
  /** Ansicht beim Öffnen aus dem Menü. */
  defaultView?: 'list' | 'kanban' | 'planning' | 'calendar' | 'org';
  /**
   * Kalender: Einträge ab Feld `start` (Datum oder Zeitpunkt), optional bis `end`.
   * `title` = Felder für die Beschriftung, `color` = gleichbleibende Farbe je Wert (z. B. Mitarbeiter),
   * `filter` = Auswahl oben (Verknüpfung, z. B. Mitarbeiter), `warn` = Eintrag hervorheben, wenn eines der
   * Werte gesetzt ist und `unless` nicht (z. B. Hinweise, die noch niemand geprüft hat); `empty` = wenn das Feld leer ist,
   * `overdue` = nur wenn der Termin vorbei ist (z. B. Wartung noch geplant, Datum überschritten), `label` = Wort dafür in der Liste.
   * `muted` = erledigte Einträge blass zeigen (z. B. Status erledigt/storniert), `holidays` = Feiertage zeigen.
   */
  calendar?: {
    start: string;
    end?: string;
    title: string[];
    color?: string;
    filter?: string;
    initial?: 'month' | 'week';
    warn?: { field: string; values?: string[]; unless?: string; empty?: boolean; overdue?: boolean; label?: string };
    muted?: { field: string; values?: string[] };
    holidays?: boolean;
  };
  /**
   * Kanban-Board: Spalten nach einer Verknüpfung (z. B. Phase), Karten zeigen die genannten Felder.
   * `date` = Datum unten auf der Karte, rot wenn vorbei (Standard deadline), `people` = Personen als Kürzel (Standard assigneeIds),
   * `doneIf` = Karte gilt als erledigt (dann nie rot), z. B. { state: ['won', 'lost'] }.
   */
  kanban?: { groupBy: string; fields: string[]; date?: string; people?: string; doneIf?: Record<string, unknown> };
  /**
   * Organigramm: Baum über die Verknüpfung `parent` auf dasselbe Modell (z. B. übergeordnete Abteilung).
   * `subtitle` = Feld unter dem Namen (z. B. Leitung), `members` = zugeordnete Datensätze je Knoten
   * (z. B. Mitarbeiter über `departmentId`, mit `subtitle` Stellenbezeichnung).
   */
  orgChart?: { parent: string; subtitle?: string; members?: { relation: string; inverse: string; subtitle?: string } };
  /** Anschrift für das Anschriftfeld im PDF (DIN 5008), z. B. Name, Straße, PLZ Ort. */
  pdfAddress?: (record: Record<string, unknown>) => (string | null | undefined)[];
  /** Speichern/Löschen ändert die Modellbeschreibung (z. B. eigene Felder) – die Oberfläche lädt sie dann neu */
  reloadsMeta?: boolean;
  hooks?: {
    beforeCreate?: (data: Record<string, unknown>, ctx: HookContext) => Promise<void> | void;
    beforeWrite?: (
      data: Record<string, unknown>,
      old: Record<string, unknown>,
      ctx: HookContext,
    ) => Promise<void> | void;
    afterCreate?: (record: Record<string, unknown>, ctx: HookContext) => Promise<void> | void;
    /** nach dem Speichern einer Änderung (gleiche Transaktion) */
    afterWrite?: (record: Record<string, unknown>, ctx: HookContext) => Promise<void> | void;
    /** nach dem Löschen (gleiche Transaktion) */
    afterDelete?: (old: Record<string, unknown>, ctx: HookContext) => Promise<void> | void;
  };
}

export function defineModel(def: ModelDef): ModelDef {
  return def;
}

export const TEXT_TYPES: FieldType[] = ['char', 'text', 'email', 'phone', 'url'];

/** Felder, die eine eigene Spalte in der Tabelle haben. */
export function isColumnField(f: FieldDef) {
  return !['one2many', 'many2many', 'password', 'secret', 'signature'].includes(f.type);
}

export function resolveOptions(f: FieldDef): Options {
  if (!f.options) return [];
  return typeof f.options === 'function' ? f.options() : f.options;
}
