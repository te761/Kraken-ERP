/** Dashboards: Typen wie auf dem Server (apps/api/src/dashboards/query.ts) und Formatierung */

export type Range = '7d' | '30d' | '90d' | 'mtd' | 'qtd' | 'ytd' | '12m' | 'lastyear' | 'all';
export const RANGES: [Range, string][] = [
  ['7d', 'Letzte 7 Tage'],
  ['30d', 'Letzte 30 Tage'],
  ['90d', 'Letzte 90 Tage'],
  ['mtd', 'Dieser Monat'],
  ['qtd', 'Dieses Quartal'],
  ['ytd', 'Dieses Jahr'],
  ['12m', 'Letzte 12 Monate'],
  ['lastyear', 'Letztes Jahr'],
  ['all', 'Gesamt'],
];

export type PanelType = 'stat' | 'line' | 'bar' | 'pie' | 'table' | 'list';
export const PANEL_TYPES: [PanelType, string][] = [
  ['stat', 'Kennzahl'],
  ['line', 'Linie'],
  ['bar', 'Balken'],
  ['pie', 'Ring (Anteile)'],
  ['table', 'Tabelle'],
  ['list', 'Liste von Datensätzen'],
];

export interface ModelQuery {
  model: string;
  measure: 'count' | 'sum' | 'avg' | 'min' | 'max';
  field?: string;
  groupBy?: string;
  dateField?: string;
  interval?: 'auto' | 'day' | 'week' | 'month' | 'quarter' | 'year';
  filter?: string;
  limit?: number;
  sort?: 'asc' | 'desc';
  ignoreRange?: boolean;
}

export interface PanelOptions {
  unit?: 'number' | 'money' | 'percent' | 'hours';
  compare?: boolean;
  link?: string;
  stacked?: boolean;
  lowerIsBetter?: boolean;
  description?: string;
  /** SQL-Panel zeigt bewusst alle Unternehmen (ohne $__companies) */
  allCompanies?: boolean;
}

export interface Panel {
  id: string;
  title: string;
  type: PanelType;
  x: number;
  y: number;
  w: number;
  h: number;
  source: 'model' | 'sql';
  model?: ModelQuery;
  sql?: string;
  options: PanelOptions;
}

export interface Dashboard {
  id: number;
  name: string;
  description: string | null;
  app: string | null;
  appDefault: boolean;
  visibility: 'private' | 'roles' | 'all';
  roleIds: number[];
  timeRange: Range;
  panels: Panel[];
  /** Panels, die wegen fehlender Leserechte weggelassen sind */
  hiddenPanels?: number;
  canEdit: boolean;
  mine: boolean;
}

export interface DashboardSummary {
  id: number;
  name: string;
  description: string | null;
  app: string | null;
  appDefault: boolean;
  visibility: 'private' | 'roles' | 'all';
  owner: string | null;
  mine: boolean;
  canEdit: boolean;
  panels: number;
}

export interface DashboardList {
  items: DashboardSummary[];
  can: { create: boolean; sql: boolean; manage: boolean };
  roles: { id: number; name: string }[];
}

export interface QueryResult {
  columns: { key: string; label: string; type: 'text' | 'number' | 'date' | 'datetime' | 'bool' }[];
  rows: unknown[][];
  previous?: number | null;
  links?: { model: string; ids: number[] };
  /** Geschäftsbereich gewählt, dieser Bereich kennt keinen – Panel zeigt alles */
  areaIgnored?: boolean;
  /** SQL-Panel ohne Einschränkung auf die eigenen Unternehmen (bei mehreren Unternehmen) */
  allCompanies?: boolean;
}

const nf = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 2 });
const nfShort = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 1, notation: 'compact' });
const money = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 });
const moneyCents = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' });

/** Wert mit Einheit; short = für Achsen */
export function formatNumber(v: unknown, unit: PanelOptions['unit'] = 'number', short = false): string {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  switch (unit) {
    case 'money':
      return short && Math.abs(n) >= 10000 ? `${nfShort.format(n)} €` : Math.abs(n) >= 1000 ? money.format(n) : moneyCents.format(n);
    case 'hours':
      return `${short ? nfShort.format(n) : nf.format(Math.round(n * 10) / 10)} h`;
    case 'percent':
      return `${nf.format(n)} %`;
    default:
      return short ? nfShort.format(n) : nf.format(n);
  }
}

const MONTHS = ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez'];
/** Achsenbeschriftung für Zeitpunkte: Monatsanfänge als „Nov 26“, sonst „16.11.“ */
export function formatBucket(v: unknown, all: unknown[]): string {
  const s = String(v ?? '');
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (!m) return s;
  const monthly = all.every((x) => /^\d{4}-\d{2}-01/.test(String(x)));
  return monthly ? `${MONTHS[Number(m[2]) - 1]} ${m[1].slice(2)}` : `${m[3]}.${m[2]}.`;
}

export function formatCell(v: unknown, type: QueryResult['columns'][number]['type'], unit?: PanelOptions['unit']): string {
  if (v === null || v === undefined || v === '') return '—';
  if (type === 'number') return formatNumber(v, unit);
  if (type === 'bool') return v ? 'Ja' : 'Nein';
  const s = String(v);
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(s);
  if (m && (type === 'date' || type === 'datetime')) {
    if (type === 'datetime' && m[4]) return new Date(s).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    return `${m[3]}.${m[2]}.${m[1]}`;
  }
  return s;
}

/** Farben der Reihen: feste Reihenfolge, geprüft (Farbschwäche, Kontrast) für hell und dunkel */
export const SERIES_LIGHT = ['#2563eb', '#ea580c', '#0d9488', '#7c3aed', '#d97706', '#db2777', '#0284c7', '#65a30d'];
export const SERIES_DARK = ['#3b82f6', '#ea580c', '#0d9488', '#8b5cf6', '#d97706', '#db2777', '#0284c7', '#65a30d'];

export const newPanelId = (panels: Panel[]) => {
  let i = panels.length + 1;
  while (panels.some((p) => p.id === `p${i}`)) i++;
  return `p${i}`;
};
