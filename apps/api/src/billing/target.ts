/**
 * TARGET2-Kalender (Bankarbeitstage für SEPA): kein Samstag/Sonntag, nicht Neujahr, Karfreitag, Ostermontag, 1. Mai,
 * 25. und 26. Dezember. Basislastschriften (CORE) müssen spätestens einen Bankarbeitstag vor dem Einzugstag bei der Bank sein.
 * Dieselben Regeln stehen in der Datenbank (kraken_target_day), damit auch Anbindungen, Automatisierungen und SQL nichts anderes erlauben.
 */

/** Ostersonntag (gregorianisch, Algorithmus nach Meeus/Jones/Butcher) als YYYY-MM-DD */
export function easterSunday(year: number): string {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

const utc = (d: string) => new Date(`${d}T12:00:00Z`);
const iso = (d: Date) => d.toISOString().slice(0, 10);
export const addDays = (d: string, n: number) => iso(new Date(utc(d).getTime() + n * 86_400_000));

export function isTargetDay(d: string): boolean {
  const wd = utc(d).getUTCDay();
  if (wd === 0 || wd === 6) return false;
  const md = d.slice(5);
  if (md === '01-01' || md === '05-01' || md === '12-25' || md === '12-26') return false;
  const easter = easterSunday(Number(d.slice(0, 4)));
  return d !== addDays(easter, -2) && d !== addDays(easter, 1);
}

/** der n-te Bankarbeitstag nach `d` (n = 0: `d` selbst, falls Bankarbeitstag, sonst der nächste) */
export function targetDayAfter(d: string, n: number): string {
  let x = d;
  if (n === 0) {
    while (!isTargetDay(x)) x = addDays(x, 1);
    return x;
  }
  for (let i = 0; i < n; ) {
    x = addDays(x, 1);
    if (isTargetDay(x)) i++;
  }
  return x;
}

/** frühester zulässiger Einzugstag, wenn heute eingereicht wird (CORE: ein Bankarbeitstag Vorlauf) */
export const earliestCollection = (today: string) => targetDayAfter(today, 1);

/** Mandat erlischt nach 36 Monaten ohne Einzug (bei nie genutztem Mandat ab Unterschrift) */
export function mandateExpired(lastUsed: string | null, signed: string, collection: string): boolean {
  const from = utc(lastUsed ?? signed);
  const limit = new Date(from);
  limit.setUTCMonth(limit.getUTCMonth() + 36);
  return utc(collection) > limit;
}
