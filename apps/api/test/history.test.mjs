/**
 * Verlauf eines Datensatzes: Namen verknüpfter Datensätze werden gesammelt geladen (eine Abfrage je Modell),
 * liefern aber dasselbe wie vorher die Abfrage je Eintrag und Feld. Ohne Datenbank.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { relatedIds, namesFor } = createRequire(import.meta.url)('../dist/core/history.js');

const def = {
  fields: {
    name: { type: 'char' },
    partnerId: { type: 'many2one', relation: 'partner' },
    managerId: { type: 'many2one', relation: 'employee' },
    tagIds: { type: 'many2many', relation: 'tag' },
    note: { type: 'text' },
  },
};
const DB = { partner: new Map([[1, 'Muster GmbH'], [2, 'Beispiel AG'], [3, 'Dritte KG']]), employee: new Map([[7, 'Eva']]), tag: new Map([[10, 'wichtig'], [11, 'neu']]) };

/** der frühere Ablauf: je Eintrag und Feld eine Abfrage (hier gezählt) */
async function before(entries) {
  let queries = 0;
  const out = [];
  for (const e of entries) {
    const names = {};
    for (const [key, pair] of Object.entries(e.changes ?? {})) {
      const f = def.fields[key];
      if (!f || !['many2one', 'many2many'].includes(f.type) || !Array.isArray(pair)) continue;
      const ids = pair.flat().filter((v) => typeof v === 'number');
      queries++;
      const found = [...new Set(ids)].filter((id) => DB[f.relation].has(id)).map((id) => ({ id, name: DB[f.relation].get(id) }));
      names[key] = Object.fromEntries(found.map((d) => [String(d.id), d.name]));
    }
    out.push(names);
  }
  return { out, queries };
}
/** der neue Ablauf: je Modell eine Abfrage */
function after(entries) {
  const wanted = relatedIds(def, entries);
  const lookup = new Map();
  let queries = 0;
  for (const [model, ids] of wanted) {
    queries++;
    lookup.set(model, new Map([...ids].filter((id) => DB[model].has(id)).map((id) => [id, DB[model].get(id)])));
  }
  return { out: entries.map((e) => namesFor(def, e.changes, lookup)), queries };
}

test('Verlauf: gleiche Namen wie vorher, aber eine Abfrage je Modell statt je Eintrag und Feld', async () => {
  const entries = [
    { changes: { partnerId: [1, 2], name: ['a', 'b'] } },
    { changes: { partnerId: [2, 3], managerId: [null, 7], tagIds: [[10], [10, 11]] } },
    { changes: { partnerId: [null, 99] } }, // gelöschter/unbekannter Datensatz: nicht dabei
    { changes: null },
    { changes: { note: ['x', 'y'], tagIds: 'kein-paar' } },
    ...Array.from({ length: 150 }, (_, i) => ({ changes: { partnerId: [1 + (i % 3), 1 + ((i + 1) % 3)], managerId: [7, null] } })),
  ];
  const b = await before(entries);
  const a = after(entries);
  assert.deepEqual(a.out, b.out, 'Ergebnis unverändert');
  assert.ok(b.queries > 300, `vorher viele Abfragen (${b.queries})`);
  assert.equal(a.queries, 3, 'jetzt: partner, employee, tag');
  assert.deepEqual(a.out[0], { partnerId: { 1: 'Muster GmbH', 2: 'Beispiel AG' } });
  assert.deepEqual(a.out[2], { partnerId: {} });
  assert.deepEqual(a.out[3], {});
});

test('Verlauf: unbekannte Felder und Nicht-Verknüpfungen lösen keine Abfrage aus', () => {
  const wanted = relatedIds(def, [{ changes: { name: ['a', 'b'], note: ['x', 'y'], gibtEsNicht: [1, 2] } }, { changes: undefined }]);
  assert.equal(wanted.size, 0);
});
