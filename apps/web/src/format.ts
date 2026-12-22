import type { FieldMeta, Rec } from './api';

const money = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' });
const dateFmt = new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
const dateTimeFmt = new Intl.DateTimeFormat('de-DE', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

/** Zahlenformate je Nachkommastellen einmal anlegen – je Tabellenzelle neu ist es der teuerste Teil langer Listen */
const decimals = new Map<number, Intl.NumberFormat>();
function decimalFmt(digits: number) {
  let f = decimals.get(digits);
  if (!f) decimals.set(digits, (f = new Intl.NumberFormat('de-DE', { maximumFractionDigits: digits })));
  return f;
}

export function formatDate(v: string) {
  const [y, m, d] = v.split('-').map(Number);
  return dateFmt.format(new Date(y, m - 1, d));
}

export function formatDateTime(v: string | Date) {
  return dateTimeFmt.format(new Date(v));
}

/** Farbe der Status-Pille: blau läuft, grün erledigt, orange wartet auf jemanden, rot abgelehnt/Fehler, grau beendet/Entwurf */
const TONES: Record<string, 'info' | 'ok' | 'warn' | 'danger' | 'muted'> = {
  open: 'info', active: 'info', sent: 'info', confirmed: 'info', processing: 'info', counting: 'info', planned: 'info', offer: 'info',
  repair: 'info', insurance: 'info', installed: 'info', available: 'info', progress: 'info',
  solved: 'ok', waiting: 'warn',
  won: 'ok', done: 'ok', signed: 'ok', approved: 'ok', invoiced: 'ok', posted: 'ok', paid: 'ok', matched: 'ok', assigned: 'ok',
  received: 'ok', closed: 'ok',
  notice: 'warn', submitted: 'warn', partial: 'warn', to_approve: 'warn', requested: 'warn', pending: 'warn', new: 'warn', reported: 'warn', paused: 'warn',
  lost: 'danger', rejected: 'danger', error: 'danger', failed: 'danger', scrap: 'danger',
};
export const stateTone = (value: unknown) => TONES[String(value)] ?? 'muted';

/** Wert eines Feldes als Text (Listen, Verlauf). */
export function formatValue(f: FieldMeta | undefined, value: unknown, display?: unknown): string {
  if (value === null || value === undefined || value === '') return '';
  if (!f) return typeof value === 'object' ? JSON.stringify(value) : String(value);
  switch (f.type) {
    case 'bool':
      return value ? 'Ja' : 'Nein';
    case 'money':
      // Einkaufspreise je Einheit mit bis zu 4 Nachkommastellen (0,4530 €/m)
      return f.digits && f.digits > 2
        ? Number(value).toLocaleString('de-DE', { style: 'currency', currency: 'EUR', minimumFractionDigits: 2, maximumFractionDigits: f.digits })
        : money.format(Number(value));
    case 'decimal':
      return decimalFmt(f.digits ?? 2).format(Number(value));
    case 'minutes':
      return formatMinutes(Number(value));
    case 'date':
      return formatDate(String(value));
    case 'datetime':
      return formatDateTime(String(value));
    case 'selection':
      return f.options?.find(([k]) => k === value)?.[1] ?? String(value);
    case 'multiselect':
      return (value as string[]).map((v) => f.options?.find(([k]) => k === v)?.[1] ?? v).join(', ');
    case 'many2one':
      return display !== undefined ? String(display) : `#${value}`;
    case 'password':
    case 'secret':
      return '••••••';
    case 'html':
      return String(value).replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
    default:
      return String(value);
  }
}

export function displayName(rec: Rec | undefined, displayField: string): string {
  if (!rec) return '';
  const v = rec[displayField];
  return v ? String(v) : `#${rec.id}`;
}

/** ISO-Zeitpunkt → Wert für <input type="datetime-local"> in Ortszeit. */
export function toLocalInput(v: unknown): string {
  if (!v) return '';
  const d = new Date(String(v));
  if (isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Wert aus <input type="datetime-local"> (Ortszeit) → ISO-Zeitpunkt. */
export function fromLocalInput(v: string): string | null {
  if (!v) return null;
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

/** Bedingung { feld: wert } bzw. { feld: [werte] } gegen Werte prüfen (wie der Server). */
/** wie matchesCondition in der API: Wert, Liste oder `{ not: … }` (z. B. `{ not: null }` = Feld gesetzt) */
export function matches(cond: Record<string, unknown> | undefined, values: Record<string, unknown> | undefined): boolean {
  if (!cond) return true;
  return Object.entries(cond).every(([k, v]) => matchesValue(v, values?.[k]));
}
function matchesValue(v: unknown, value: unknown): boolean {
  if (Array.isArray(v)) return v.includes(value);
  if (v !== null && typeof v === 'object' && 'not' in v) return !matchesValue((v as { not: unknown }).not, value ?? null);
  if (v === null) return value === null || value === undefined;
  return (value ?? false) === v;
}

/** Vorbelegung eines Datums: „heute“, „heute+7“, „heute-3“ → JJJJ-MM-TT (Ortszeit); sonst unverändert */
export function relativeDay(v: unknown): unknown {
  const m = typeof v === 'string' ? /^heute([+-]\d{1,4})?$/.exec(v) : null;
  if (!m) return v;
  const d = new Date();
  d.setDate(d.getDate() + Number(m[1] ?? 0));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Minuten als „8:09“, negativ „−1:30“ */
export function formatMinutes(m: number, signed = false): string {
  const neg = m < 0;
  const a = Math.abs(Math.round(m));
  const t = `${Math.floor(a / 60)}:${String(a % 60).padStart(2, '0')}`;
  return neg ? `−${t}` : signed && a > 0 ? `+${t}` : t;
}
