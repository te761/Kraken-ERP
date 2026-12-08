/**
 * SQL-Panels (ohne Datenbank): Felder mit Feldrecht (`restricted`, z. B. Privatdaten der Mitarbeiter) sind in Listen,
 * Filtern, Verlauf und Ereignissen nur mit dem Recht sichtbar – die Nur-Lese-Anmeldung der Dashboards darf ihre Spalten
 * deshalb gar nicht lesen. Sonst sähe sie jede/r mit „dashboard.sql“ und alle, denen ein solches Dashboard geteilt ist.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { getTableColumns } = require('drizzle-orm');
const { registerAllModels } = require('../dist/models');
const { allModels, tableOf } = require('../dist/core/registry');
const { HIDDEN_COLUMNS, HIDDEN_TABLES, READABLE_TABLES } = require('../dist/dashboards/access');

registerAllModels();

test('jede Spalte mit Feldrecht ist für SQL-Panels gesperrt', () => {
  const open = [];
  for (const def of allModels()) {
    const table = tableOf(def);
    if (HIDDEN_TABLES.includes(table) || !READABLE_TABLES.includes(table)) continue;
    const cols = getTableColumns(def.table);
    for (const [key, f] of Object.entries(def.fields)) {
      if (!f.restricted || f.custom) continue;
      const column = cols[key]?.name;
      if (column && !(HIDDEN_COLUMNS[table] ?? []).includes(column)) open.push(`${table}.${column} (${def.name}.${key}, Recht ${f.restricted.perm})`);
    }
  }
  assert.deepEqual(open, [], 'in src/dashboards/access.ts unter HIDDEN_COLUMNS eintragen');
});
