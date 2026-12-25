/**
 * Zahlen in Eingabefeldern: Angezeigt und getippt wird deutsch („1.234,50“), gespeichert technisch („1234.50“).
 *
 * Gelesen wird so:
 * - Mit Komma ist das Komma das Dezimalzeichen, Punkte davor trennen Tausender.
 * - Ohne Komma trennt ein Punkt Tausender, wenn danach genau drei Ziffern stehen: „1.500“ ist 1500, nicht 1,5.
 * - Sonst gilt ein einzelner Punkt als Komma („12.5“), etwa von Tastaturen ohne Komma.
 * - Alles andere („1,234.50“, „12 Stk“) ist ungültig, damit nichts Falsches gespeichert wird.
 *
 * '' = leer, null = ungültig
 */
export function parseNumber(text: string): string | null {
  const t = text.replace(/[\s€%]/g, '').replace(/^−/, '-');
  if (!t) return '';
  let n = t;
  if (t.includes(',')) {
    if (!/^-?[\d.]*,\d*$/.test(t)) return null;
    n = t.replace(/\./g, '').replace(',', '.');
  } else if (/^-?[1-9]\d{0,2}(\.\d{3})+$/.test(t)) n = t.replace(/\./g, '');
  const m = /^(-?)(\d*)(?:\.(\d*))?$/.exec(n);
  if (!m || !(m[2] || m[3])) return null;
  return `${m[1]}${m[2].replace(/^0+(?=\d)/, '') || '0'}${m[3] ? `.${m[3]}` : ''}`;
}

/** Wie parseNumber, aber als Zahl; leer oder ungültig → NaN */
export function toNumber(text: string): number {
  const n = parseNumber(text);
  return n ? Number(n) : NaN;
}

/** Gespeicherter Wert → Anzeige im Feld. Gerundet wird nie: Zu viele Nachkommastellen sollen auffallen. */
export function showNumber(value: unknown, minDigits = 2, grouping = true): string {
  const s = value === null || value === undefined ? '' : String(value);
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) return s;
  const whole = grouping ? m[2].replace(/\B(?=(\d{3})+$)/g, '.') : m[2];
  const rest = (m[3] ?? '').replace(/0+$/, '').padEnd(minDigits, '0');
  return m[1] + whole + (rest ? `,${rest}` : '');
}
