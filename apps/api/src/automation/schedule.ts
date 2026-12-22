/**
 * Zeitplan der Automatisierungen: nächster Lauf nach deutscher Zeit (Sommer-/Winterzeit).
 *  hour     jede Stunde zur Minute der Uhrzeit (07:15 → xx:15)
 *  day      täglich zur Uhrzeit
 *  workday  Montag bis Freitag zur Uhrzeit
 *  week     am Wochentag (1 = Montag … 7 = Sonntag) zur Uhrzeit
 *  month    am Tag im Monat (in kürzeren Monaten der letzte Tag) zur Uhrzeit
 */
import type { Schedule } from './spec';

const TZ = 'Europe/Berlin';
const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** Wanduhr in Berlin: Jahr, Monat (1–12), Tag, Stunde, Minute */
function wall(d: Date) {
  const p = Object.fromEntries(fmt.formatToParts(d).map((x) => [x.type, x.value]));
  return { y: Number(p.year), mo: Number(p.month), d: Number(p.day), h: Number(p.hour), mi: Number(p.minute) };
}

/** Zeitpunkt zu einer Berliner Uhrzeit (in der Lücke der Zeitumstellung: eine Stunde später) */
export function fromBerlin(y: number, mo: number, d: number, h: number, mi: number): Date {
  const want = Date.UTC(y, mo - 1, d, h, mi);
  let t = want - 3600_000;
  for (let i = 0; i < 3; i++) {
    const w = wall(new Date(t));
    t += want - Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi);
  }
  return new Date(t);
}

/** Nächster Lauf strikt nach `after` */
export function nextRun(s: Schedule, after: Date = new Date()): Date {
  const [hh, mm] = s.time.split(':').map(Number);
  if (s.every === 'hour') {
    const t = new Date(after.getTime());
    // Stundenwechsel sind in UTC und Berlin gleich (volle Stunden Versatz)
    t.setUTCMinutes(mm, 0, 0);
    if (t.getTime() <= after.getTime()) t.setUTCHours(t.getUTCHours() + 1);
    return t;
  }
  const start = wall(after);
  for (let i = 0; i < 400; i++) {
    const day = new Date(Date.UTC(start.y, start.mo - 1, start.d + i));
    const y = day.getUTCFullYear();
    const mo = day.getUTCMonth() + 1;
    const d = day.getUTCDate();
    const wd = day.getUTCDay() || 7; // 1 = Montag … 7 = Sonntag
    let ok = true;
    if (s.every === 'workday') ok = wd <= 5;
    else if (s.every === 'week') ok = wd === s.weekday;
    else if (s.every === 'month') {
      const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
      ok = d === Math.min(s.day, last);
    }
    if (!ok) continue;
    const t = fromBerlin(y, mo, d, hh, mm);
    if (t.getTime() > after.getTime()) return t;
  }
  throw new Error('Zeitplan ohne nächsten Lauf');
}

const WD = ['', 'montags', 'dienstags', 'mittwochs', 'donnerstags', 'freitags', 'samstags', 'sonntags'];

/** Zeitplan lesbar, z. B. „werktags um 07:00“ */
export function describeSchedule(s: Schedule): string {
  switch (s.every) {
    case 'hour':
      return `stündlich zur Minute ${s.time.slice(3)}`;
    case 'day':
      return `täglich um ${s.time}`;
    case 'workday':
      return `werktags (Mo–Fr) um ${s.time}`;
    case 'week':
      return `${WD[s.weekday]} um ${s.time}`;
    case 'month':
      return `monatlich am ${s.day}. um ${s.time}`;
  }
}
