import type { ModelDef } from './model';

/** Änderungen eines Verlaufseintrags: { feld: [alt, neu] } – aus der Datenbank als unknown */
type Changes = unknown;

/** Verknüpfungsfelder, bei denen ein Verlaufseintrag Nummern nennt: [Feld, verknüpftes Modell, Nummern] */
function relationChanges(def: ModelDef, changes: Changes): [string, string, number[]][] {
  const out: [string, string, number[]][] = [];
  for (const [key, pair] of Object.entries((changes ?? {}) as Record<string, unknown>)) {
    const f = def.fields[key];
    if (!f || !['many2one', 'many2many'].includes(f.type) || !Array.isArray(pair) || !f.relation) continue;
    out.push([key, f.relation, [...new Set((pair.flat() as unknown[]).filter((v): v is number => typeof v === 'number'))]]);
  }
  return out;
}

/** Alle Datensätze, deren Namen der Verlauf braucht – je Modell, über alle Einträge hinweg (eine Abfrage je Modell statt je Eintrag und Feld) */
export function relatedIds(def: ModelDef, entries: { changes: Changes }[]): Map<string, Set<number>> {
  const wanted = new Map<string, Set<number>>();
  for (const e of entries) {
    for (const [, model, ids] of relationChanges(def, e.changes)) {
      if (!wanted.has(model)) wanted.set(model, new Set());
      for (const id of ids) wanted.get(model)!.add(id);
    }
  }
  return wanted;
}

/** Namen für einen Eintrag: names.feld["5"] = "Muster GmbH" (nur gefundene Datensätze) */
export function namesFor(def: ModelDef, changes: Changes, lookup: Map<string, Map<number, string>>): Record<string, Record<string, string>> {
  const names: Record<string, Record<string, string>> = {};
  for (const [key, model, ids] of relationChanges(def, changes)) {
    const known = lookup.get(model);
    names[key] = Object.fromEntries(ids.filter((id) => known?.has(id)).map((id) => [String(id), known!.get(id)!]));
  }
  return names;
}
