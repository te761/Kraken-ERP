/**
 * Bereiche mit Ereignissen (Trigger „kraken_events“ an der Tabelle): nur dort lösen Anlegen, Ändern und Statuswechsel
 * eine Automatisierung aus. Zeitplan und Webformular gehen überall.
 */
import { getTableName, sql } from 'drizzle-orm';
import { allModels, isAreaModel } from '../core/registry';
import type { Tx } from '../db/client';
import { db } from '../db/client';

let models: Set<string> | null = null;

export async function loadEventModels(tx: Tx = db) {
  const res = await tx.execute(sql`
    SELECT DISTINCT c.relname AS t FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid
    WHERE g.tgname = 'kraken_events' AND NOT g.tgisinternal`);
  const tables = new Set(res.rows.map((r) => (r as { t: string }).t));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  models = new Set(allModels().filter((m) => tables.has(getTableName(m.table as any))).map((m) => m.name));
  return models;
}

/** null = noch nicht geladen (dann gilt jeder Bereich) */
export const eventModels = () => models;

/** eigene Bereiche (x_…) haben immer Ereignisse – die Datenbank legt den Trigger mit der Tabelle an (Migration 0180) */
export const hasEvents = (model: string) => !models || models.has(model) || isAreaModel(model);
