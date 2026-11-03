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

export function formatDate(v: string) {
  const [y, m, d] = v.split('-').map(Number);
  return dateFmt.format(new Date(y, m - 1, d));
}

export function formatDateTime(v: string | Date) {
  return dateTimeFmt.format(new Date(v));
}

/** Wert eines Feldes als Text (Listen, Verlauf). */
export function formatValue(f: FieldMeta | undefined, value: unknown, display?: unknown): string {
  if (value === null || value === undefined || value === '') return '';
  if (!f) return typeof value === 'object' ? JSON.stringify(value) : String(value);
  switch (f.type) {
    case 'bool':
      return value ? 'Ja' : 'Nein';
    case 'money':
      return money.format(Number(value));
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
      return '••••••';
    default:
      return String(value);
  }
}

export function displayName(rec: Rec | undefined, displayField: string): string {
  if (!rec) return '';
  const v = rec[displayField];
  return v ? String(v) : `#${rec.id}`;
}
