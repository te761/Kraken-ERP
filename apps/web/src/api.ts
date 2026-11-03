const TOKEN_KEY = 'erp.token';

export function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setToken(token: string | null) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* Speicher nicht verfügbar (privates Fenster) – Anmeldung gilt dann nur bis zum Neuladen */
  }
  memoryToken = token;
}

let memoryToken: string | null = getToken();

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly fields?: Record<string, string>,
  ) {
    super(message);
  }
}

export async function api<T = unknown>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (memoryToken) headers.authorization = `Bearer ${memoryToken}`;
  const res = await fetch(`/api${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && path !== '/auth/login') {
      setToken(null);
      window.dispatchEvent(new Event('erp:logout'));
    }
    throw new ApiError(data.message ?? `Fehler ${res.status}`, res.status, data.fields);
  }
  return data as T;
}

/* ───────────── Typen der Metadaten ───────────── */

export type FieldType =
  | 'char' | 'text' | 'email' | 'phone' | 'url' | 'int' | 'money' | 'decimal' | 'bool' | 'date' | 'datetime'
  | 'selection' | 'multiselect' | 'many2one' | 'many2many' | 'one2many' | 'password';

export interface FieldMeta {
  key: string;
  label: string;
  type: FieldType;
  required: boolean;
  readonly: boolean;
  help?: string;
  maxLength?: number;
  options?: [string, string][];
  relation?: string;
  inverse?: string;
  list: boolean;
  search: boolean;
  group?: string;
  showIf?: Record<string, unknown>;
  default?: unknown;
}

export interface ModelMeta {
  name: string;
  label: string;
  labelPlural: string;
  app: string;
  icon?: string;
  displayField: string;
  hideInMenu: boolean;
  defaultView: 'list' | 'kanban' | 'planning';
  kanban?: { groupBy: string; fields: string[] };
  archivable: boolean;
  groups: { key: string; label: string }[];
  access: { read: boolean; create: boolean; write: boolean; delete: boolean };
  fields: FieldMeta[];
}

export interface Me {
  id: number;
  name: string;
  login: string;
  companyId: number;
  companies: { id: number; name: string }[];
  permissions: string[];
}

export type Rec = Record<string, unknown> & { id: number; active?: boolean; _display?: Record<string, unknown> };

export interface ListResult {
  items: Rec[];
  total: number;
}

export interface HistoryEntry {
  id: number;
  action: 'create' | 'write' | 'archive' | 'unarchive' | 'delete';
  changes: Record<string, unknown> | null;
  at: string;
  userName: string | null;
  names?: Record<string, Record<string, string>>;
}

/* ───────────── Dateien (Export, PDF) ───────────── */

async function fetchFile(path: string): Promise<{ blob: Blob; name: string }> {
  const res = await fetch(`/api${path}`, { headers: memoryToken ? { authorization: `Bearer ${memoryToken}` } : {} });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new ApiError(data.message ?? `Fehler ${res.status}`, res.status);
  }
  const cd = res.headers.get('content-disposition') ?? '';
  const star = /filename\*=UTF-8''([^;]+)/i.exec(cd)?.[1];
  const plain = /filename="([^"]+)"/i.exec(cd)?.[1];
  return { blob: await res.blob(), name: star ? decodeURIComponent(star) : (plain ?? 'download') };
}

/** Datei herunterladen (mit Anmeldung, daher nicht über einen einfachen Link). */
export async function download(path: string) {
  const { blob, name } = await fetchFile(path);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** PDF in neuem Tab öffnen. Das Fenster wird sofort geöffnet, damit kein Popup-Blocker greift. */
export async function openPdf(path: string) {
  const win = window.open('', '_blank');
  try {
    const { blob } = await fetchFile(path);
    const url = URL.createObjectURL(blob);
    if (win) win.location.href = url;
    else window.location.href = url;
  } catch (err) {
    win?.close();
    throw err;
  }
}
