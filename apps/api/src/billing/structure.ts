/**
 * Gliederung eines Angebots: Überschriften (Titel, Lose, Untertitel), Positionen und Hinweistexte in der Reihenfolge der
 * Auftragspositionen. Liefert je Zeile die Ordnungszahl (aus dem Leistungsverzeichnis oder fortlaufend: Titel 1, Position
 * 1.1, 1.2 …), die Tiefe und nach jedem Titel eine Zwischensumme. Gebraucht vom Angebots-PDF, der LV-Seite und dem
 * GAEB-Export – alle zählen gleich.
 */

export interface LvLine {
  displayType: string;
  level: number;
  positionNo: string | null;
  optional: boolean;
  subtotal: string | null;
}

export interface LvRow<L extends LvLine> {
  kind: 'section' | 'item' | 'note' | 'sum';
  line: L;
  /** Ordnungszahl (Hinweistexte: leer) */
  oz: string;
  /** Zahl der umschließenden Titel */
  depth: number;
  /** Titel und Zwischensumme: Summe der festen Positionen darunter */
  sum?: number;
}

export interface LvStructure<L extends LvLine> {
  rows: LvRow<L>[];
  /** oberste Titel mit Summe – für die Zusammenstellung */
  top: { line: L; oz: string; sum: number }[];
  /** Gibt es Überschriften oder Ordnungszahlen? Sonst bleibt das Angebot eine einfache Liste */
  structured: boolean;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

interface Open<L extends LvLine> {
  oz: string;
  level: number;
  children: number;
  sum: number;
  header?: LvRow<L>;
}

export function lvStructure<L extends LvLine>(lines: L[]): LvStructure<L> {
  const rows: LvRow<L>[] = [];
  const top: LvStructure<L>['top'] = [];
  const root: Open<L> = { oz: '', level: 0, children: 0, sum: 0 };
  const stack: Open<L>[] = [];
  const next = (parent: Open<L>) => {
    parent.children++;
    return parent.oz ? `${parent.oz}.${parent.children}` : String(parent.children);
  };
  const close = () => {
    const s = stack.pop()!;
    s.sum = r2(s.sum);
    s.header!.sum = s.sum;
    rows.push({ kind: 'sum', line: s.header!.line, oz: s.oz, depth: stack.length, sum: s.sum });
    if (!stack.length) top.push({ line: s.header!.line, oz: s.oz, sum: s.sum });
  };
  for (const line of lines) {
    const parent = () => stack[stack.length - 1] ?? root;
    if (line.displayType === 'section') {
      const level = Math.min(5, Math.max(1, line.level || 1));
      while (stack.length && stack[stack.length - 1].level >= level) close();
      const generated = next(parent());
      const oz = line.positionNo?.trim() || generated;
      const header: LvRow<L> = { kind: 'section', line, oz, depth: stack.length, sum: 0 };
      rows.push(header);
      stack.push({ oz, level, children: 0, sum: 0, header });
    } else if (line.displayType === 'note') {
      rows.push({ kind: 'note', line, oz: line.positionNo?.trim() ?? '', depth: stack.length });
    } else {
      const generated = next(parent());
      rows.push({ kind: 'item', line, oz: line.positionNo?.trim() || generated, depth: stack.length });
      if (!line.optional) for (const s of stack) s.sum += Number(line.subtotal ?? 0);
    }
  }
  while (stack.length) close();
  return { rows, top, structured: lines.some((l) => l.displayType === 'section' || !!l.positionNo?.trim()) };
}
