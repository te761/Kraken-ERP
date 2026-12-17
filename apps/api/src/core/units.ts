/**
 * Einheiten aus fremden Dateien (GAEB-Leistungsverzeichnis, Datanorm) auf die Einheiten in Kraken abbilden.
 * Gesucht wird nach Kürzel und Name ohne Groß-/Kleinschreibung und Schlusspunkt, dann über übliche Schreibweisen.
 */
const UNIT_ALIASES: Record<string, string> = {
  st: 'stk',
  stck: 'stk',
  'stück': 'stk',
  stueck: 'stk',
  std: 'h',
  stunde: 'h',
  m2: 'm²',
  qm: 'm²',
  m3: 'm³',
  cbm: 'm³',
  lfm: 'm',
  lfdm: 'm',
  lm: 'm',
  mtr: 'm',
  meter: 'm',
  pa: 'psch',
  pau: 'psch',
  pausch: 'psch',
  pauschal: 'psch',
  ps: 'psch',
  to: 't',
  tg: 'tag',
  ltr: 'l',
  lit: 'l',
};

/** Übliche Einheiten des Handels, die Kraken beim Anlegen neuer Produkte als Maßeinheit ergänzt (Kürzel → Name) */
export const TRADE_UNITS: Record<string, string> = {
  rol: 'Rolle',
  rl: 'Rolle',
  rolle: 'Rolle',
  ring: 'Ring',
  pak: 'Paket',
  pkt: 'Paket',
  pck: 'Packung',
  pg: 'Packung',
  satz: 'Satz',
  paar: 'Paar',
  pr: 'Paar',
  krt: 'Karton',
  ktn: 'Karton',
  beu: 'Beutel',
  btl: 'Beutel',
  dos: 'Dose',
  ds: 'Dose',
  eim: 'Eimer',
  sack: 'Sack',
  sa: 'Sack',
  bund: 'Bund',
  bd: 'Bund',
  ve: 'Verpackungseinheit',
  tub: 'Tube',
  fl: 'Flasche',
  kan: 'Kanister',
  tr: 'Trommel',
  set: 'Set',
  pal: 'Palette',
};

export const unitKey = (unit: string) => unit.trim().toLowerCase().replace(/\.$/, '');

export function unitMatcher(list: { id: number; symbol: string; name: string }[]) {
  const index = new Map<string, number>();
  for (const u of list) {
    index.set(u.name.toLowerCase(), u.id);
    index.set(u.symbol.toLowerCase(), u.id);
  }
  return (unit: string | null) => {
    if (!unit) return null;
    const k = unitKey(unit);
    return index.get(k) ?? index.get(UNIT_ALIASES[k] ?? '') ?? index.get((TRADE_UNITS[k] ?? '').toLowerCase()) ?? null;
  };
}
