import type { ListParams } from './records.service';

/**
 * Abfrageparameter (?a=1&b=2) immer als einfache Texte.
 * Express liefert bei einem wiederholten Schlüssel (`?q=a&q=b`, `?ids=1&ids=2`) eine Liste – die Controller rechnen aber mit Text
 * (`q.trim()`, `ids.split(',')` …) und antworteten dann mit „Interner Fehler“ (500). Hier: wiederholte Schlüssel werden mit Komma
 * verbunden (wie bisher `String(['a','b'])` bei Filtern), eckige Klammern sind einfach Teil des Namens und bleiben wirkungslos.
 */
export function parseQuery(search: string): Record<string, string> {
  const merged = new Map<string, string>();
  for (const [k, v] of new URLSearchParams(search)) merged.set(k, merged.has(k) ? `${merged.get(k)},${v}` : v);
  // fromEntries legt auch einen Schlüssel „__proto__“ als gewöhnlichen Eintrag an, ohne den Prototyp zu ändern
  return Object.fromEntries(merged);
}

/** Listenparameter aus den Abfrageparametern: `f.feld=wert` = Filter, dazu q, active, sort, offset (limit setzt der Aufrufer) */
export function listParams(query: Record<string, string | undefined>): Omit<ListParams, 'limit'> {
  const filters: Record<string, string> = {};
  for (const [k, v] of Object.entries(query)) if (k.startsWith('f.')) filters[k.slice(2)] = String(v);
  const active = query.active === 'false' || query.active === 'all' ? query.active : 'true';
  return { q: query.q, filters, active, sort: query.sort, offset: Math.max(Number(query.offset) || 0, 0) };
}
