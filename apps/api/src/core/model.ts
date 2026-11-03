/**
 * Modell-Definitionen: ein Modell beschreibt einmal Tabelle, Felder, Beschriftungen und Logik.
 * Daraus entstehen automatisch API, Validierung, Rechte, Änderungsprotokoll und die Oberfläche
 * (Liste + Formular) – ähnlich wie Odoo-Modelle, nur explizit und typisiert.
 *
 * Neues Modell anlegen: Tabelle in db/schema.ts, Definition in models/*.ts, in models/index.ts registrieren,
 * `npm run db:generate` für die Migration.
 */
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
  | 'bool'
  | 'date'
  | 'datetime'
  | 'selection'
  | 'multiselect'
  | 'many2one'
  | 'many2many'
  | 'one2many'
  | 'password';

export type Options = [value: string, label: string][];

export interface FieldDef {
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
  /** password: Spalte, in die der Hash geschrieben wird. */
  hashColumn?: string;
  /** In der Listenansicht als Spalte zeigen. */
  list?: boolean;
  /** Bei der Schnellsuche berücksichtigen. */
  search?: boolean;
  /** Abschnitt im Formular. */
  group?: string;
  /** Feld nur zeigen, wenn ein anderes Feld einen Wert hat, z. B. { isCompany: false }. */
  showIf?: Record<string, unknown>;
}

export interface UserContext {
  id: number;
  name: string;
  login: string;
  companyId: number;
  companyIds: number[];
  permissions: Set<string>;
}

export interface HookContext {
  tx: Tx;
  user: UserContext;
  nextSequence: (code: string) => Promise<string>;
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
  /** Formularabschnitte in Reihenfolge. */
  groups?: { key: string; label: string }[];
  /** Nicht im Menü zeigen (z. B. Bankkonten, nur über Kontakt erreichbar). */
  hideInMenu?: boolean;
  /** Ansicht beim Öffnen aus dem Menü. */
  defaultView?: 'list' | 'kanban' | 'planning';
  /** Kanban-Board: Spalten nach einer Verknüpfung (z. B. Phase), Karten zeigen die genannten Felder. */
  kanban?: { groupBy: string; fields: string[] };
  /** Anschrift für das Anschriftfeld im PDF (DIN 5008), z. B. Name, Straße, PLZ Ort. */
  pdfAddress?: (record: Record<string, unknown>) => (string | null | undefined)[];
  hooks?: {
    beforeCreate?: (data: Record<string, unknown>, ctx: HookContext) => Promise<void> | void;
    beforeWrite?: (
      data: Record<string, unknown>,
      old: Record<string, unknown>,
      ctx: HookContext,
    ) => Promise<void> | void;
    afterCreate?: (record: Record<string, unknown>, ctx: HookContext) => Promise<void> | void;
  };
}

export function defineModel(def: ModelDef): ModelDef {
  return def;
}

export const TEXT_TYPES: FieldType[] = ['char', 'text', 'email', 'phone', 'url'];

/** Felder, die eine eigene Spalte in der Tabelle haben. */
export function isColumnField(f: FieldDef) {
  return !['one2many', 'many2many', 'password'].includes(f.type);
}

export function resolveOptions(f: FieldDef): Options {
  if (!f.options) return [];
  return typeof f.options === 'function' ? f.options() : f.options;
}
