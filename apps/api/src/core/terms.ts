/**
 * Eigene Bezeichnungen: ein Betrieb nennt Dinge anders („Aufmaß“ → „Leistungsnachweis“, Feld „Frist“ → „Fertig bis“).
 * Gespeichert in terms; beim Start, nach jeder Änderung und über LISTEN (wie eigene Felder) in die Modelle übernommen.
 * Die Originale bleiben gemerkt – eine gelöschte Bezeichnung stellt den Standard wieder her.
 */
import { db, Tx } from '../db/client';
import { terms } from '../db/schema';
import { allModels, getModel } from './registry';

const originals = new Map<string, { label: string; labelPlural?: string }>();

export const readTerms = (tx: Tx = db) => tx.select().from(terms);

export async function loadTerms(tx: Tx = db) {
  applyTerms(await readTerms(tx));
}

export function applyTerms(rows: { model: string; field: string | null; label: string; labelPlural: string | null }[]) {
  // erst alles auf den Standard zurück
  for (const m of allModels()) {
    const o = originals.get(m.name);
    if (o) {
      m.label = o.label;
      m.labelPlural = o.labelPlural!;
    }
    for (const [k, f] of Object.entries(m.fields)) {
      const fo = originals.get(`${m.name}.${k}`);
      if (fo && !f.custom) f.label = fo.label;
    }
  }
  for (const r of rows) {
    const m = getModel(r.model);
    if (!m) continue;
    if (!r.field) {
      if (!originals.has(m.name)) originals.set(m.name, { label: m.label, labelPlural: m.labelPlural });
      m.label = r.label;
      m.labelPlural = r.labelPlural || r.label;
      continue;
    }
    const f = m.fields[r.field];
    if (!f || f.custom) continue;
    if (!originals.has(`${m.name}.${r.field}`)) originals.set(`${m.name}.${r.field}`, { label: f.label });
    f.label = r.label;
  }
}

/** Gemerkte Standardbezeichnungen vergessen (eigene Bereiche: das Modell wird beim Neuladen neu gebaut) */
export function forgetTerms(match: (key: string) => boolean) {
  for (const key of [...originals.keys()]) if (match(key)) originals.delete(key);
}

/** Standardbezeichnung (für die Anzeige „statt …“) */
export function originalLabel(model: string, field?: string | null) {
  const m = getModel(model);
  if (!m) return null;
  if (!field) return originals.get(model)?.label ?? m.label;
  return originals.get(`${model}.${field}`)?.label ?? m.fields[field]?.label ?? null;
}
