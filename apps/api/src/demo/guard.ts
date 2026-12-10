/** Demodaten nie neben echten Daten: Zählung eigener Datensätze vor dem Laden (src/demo/cli.ts) */
export interface OwnData {
  partners: number;
  employees: number;
  projects: number;
  products: number;
}

/** Hinweistext, wenn die Datenbank schon eigene Daten enthält; sonst null */
export function demoBlockedBy(own: OwnData): string | null {
  const parts = [
    [own.partners, 'Kontakte'],
    [own.employees, 'Mitarbeiter'],
    [own.projects, 'Projekte'],
    [own.products, 'Produkte'],
  ].filter(([n]) => Number(n) > 0).map(([n, l]) => `${n} ${l}`);
  return parts.length
    ? `Abbruch: Die Datenbank enthält schon eigene Daten (${parts.join(', ')}). Die Demodaten würden erfundene Kunden, Mitarbeiter und Bankkonten daneben anlegen. Mit --force trotzdem laden.`
    : null;
}
