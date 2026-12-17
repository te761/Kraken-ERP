/**
 * iCalendar (RFC 5545) schreiben – nur das, was Kalender-Abos brauchen: VCALENDAR mit VEVENTs.
 * Zeitpunkte in UTC (…Z), ganztägige Termine als DATE mit Ende „bis ausschließlich“ (Folgetag); so braucht es keine
 * VTIMEZONE und Outlook, Google, Apple und Thunderbird zeigen die Zeiten in der Zone des Geräts richtig an.
 */
export interface IcsEvent {
  /** dauerhaft gleich für denselben Termin – sonst entstehen beim Abruf Dubletten */
  uid: string;
  /** Zeitpunkt (Date oder ISO-Text) bzw. bei allDay ein Datum JJJJ-MM-TT */
  start: Date | string;
  /** Zeitpunkt bzw. letzter Tag einschließlich (allDay); leer = 1 Stunde bzw. 1 Tag */
  end?: Date | string | null;
  allDay: boolean;
  summary: string;
  description?: string | null;
  location?: string | null;
  url?: string | null;
  status?: 'CONFIRMED' | 'TENTATIVE' | 'CANCELLED';
  /** Termin belegt keine Zeit (Fristen, Feiertage) */
  transparent?: boolean;
  categories?: string[];
  lastModified?: Date | string | null;
}

export interface IcsCalendar {
  name: string;
  description?: string;
  /** Abruf-Abstand als Hinweis an den Kalender (Minuten) */
  refreshMinutes?: number;
  events: IcsEvent[];
}

/** Text-Werte: Backslash, Semikolon, Komma und Zeilenumbrüche maskieren; Steuerzeichen entfernen */
export function escapeText(s: string): string {
  return s
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');
}

/** Zeilen über 75 Byte falten (CRLF + Leerzeichen), ohne ein UTF-8-Zeichen zu teilen */
export function fold(line: string): string {
  if (Buffer.byteLength(line, 'utf8') <= 75) return line;
  const out: string[] = [];
  let cur = '';
  let bytes = 0;
  let limit = 75;
  for (const ch of line) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (bytes + n > limit) {
      out.push(cur);
      cur = '';
      bytes = 0;
      limit = 74; // Folgezeilen beginnen mit dem Leerzeichen
    }
    cur += ch;
    bytes += n;
  }
  out.push(cur);
  return out.join('\r\n ');
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Zeitpunkt in UTC: 20261217T073000Z */
export function utcStamp(v: Date | string): string {
  const d = v instanceof Date ? v : new Date(v);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

/** Datum JJJJ-MM-TT → 20261217 (bei Date: Kalendertag in Berlin) */
function dateValue(v: Date | string): string {
  return dayOf(v).replace(/-/g, '');
}

function dayOf(v: Date | string): string {
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) && v.length <= 10) return v.slice(0, 10);
  return (v instanceof Date ? v : new Date(v)).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
}

/** Folgetag eines Datums JJJJ-MM-TT */
export function nextDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  const n = new Date(Date.UTC(y, m - 1, d + 1));
  return `${n.getUTCFullYear()}-${pad(n.getUTCMonth() + 1)}-${pad(n.getUTCDate())}`;
}

function eventLines(e: IcsEvent, stamp: string): string[] {
  // DTSTAMP = letzte Änderung (sonst Beginn der Stunde): gleiche Termine ergeben dieselbe Datei, der Kalender bekommt „unverändert“ (304)
  const lines = ['BEGIN:VEVENT', `UID:${escapeText(e.uid)}`, `DTSTAMP:${e.lastModified ? utcStamp(e.lastModified) : stamp}`];
  if (e.allDay) {
    const first = dayOf(e.start);
    let last = e.end ? dayOf(e.end) : first;
    if (last < first) last = first;
    lines.push(`DTSTART;VALUE=DATE:${dateValue(first)}`, `DTEND;VALUE=DATE:${dateValue(nextDay(last))}`);
  } else {
    const start = e.start instanceof Date ? e.start : new Date(e.start);
    let end = e.end ? (e.end instanceof Date ? e.end : new Date(e.end)) : new Date(start.getTime() + 3600_000);
    if (end <= start) end = new Date(start.getTime() + 3600_000);
    lines.push(`DTSTART:${utcStamp(start)}`, `DTEND:${utcStamp(end)}`);
  }
  lines.push(`SUMMARY:${escapeText(e.summary)}`);
  if (e.location) lines.push(`LOCATION:${escapeText(e.location)}`);
  if (e.description) lines.push(`DESCRIPTION:${escapeText(e.description)}`);
  // URL ist ein URI-Wert (nicht maskieren), Zeilenumbrüche hätten darin nichts zu suchen
  if (e.url && /^https?:\/\/[^\s]+$/.test(e.url)) lines.push(`URL:${e.url}`);
  if (e.categories?.length) lines.push(`CATEGORIES:${e.categories.map(escapeText).join(',')}`);
  if (e.status) lines.push(`STATUS:${e.status}`);
  lines.push(`TRANSP:${e.transparent ? 'TRANSPARENT' : 'OPAQUE'}`);
  if (e.lastModified) lines.push(`LAST-MODIFIED:${utcStamp(e.lastModified)}`);
  lines.push('END:VEVENT');
  return lines;
}

export function renderIcs(cal: IcsCalendar, now = new Date()): string {
  const hour = new Date(now);
  hour.setUTCMinutes(0, 0, 0);
  const stamp = utcStamp(hour);
  const refresh = Math.max(15, cal.refreshMinutes ?? 60);
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Kraken ERP//Kalender-Abo//DE',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeText(cal.name)}`,
    ...(cal.description ? [`X-WR-CALDESC:${escapeText(cal.description)}`] : []),
    'X-WR-TIMEZONE:Europe/Berlin',
    `REFRESH-INTERVAL;VALUE=DURATION:PT${refresh}M`,
    `X-PUBLISHED-TTL:PT${refresh}M`,
    ...cal.events.flatMap((e) => eventLines(e, stamp)),
    'END:VCALENDAR',
  ];
  return lines.map(fold).join('\r\n') + '\r\n';
}
