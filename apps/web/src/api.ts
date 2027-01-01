import { cacheGet, cacheKeep, canQueue, enqueue, flushQueue, isNetworkError, isUnreachable, NetworkError, waitingFor } from './offline';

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

/* ───────────── Unternehmen (bei mehreren Firmen) ───────────── */

const COMPANY_KEY = 'erp.company';
/** Zahl = nur dieses Unternehmen anzeigen und darin anlegen; 'all' = alle freigeschalteten Unternehmen */
export type CompanySelection = number | 'all';

export function getCompanySelection(): CompanySelection {
  try {
    const v = localStorage.getItem(COMPANY_KEY);
    return v && v !== 'all' && Number.isInteger(Number(v)) ? Number(v) : 'all';
  } catch {
    return 'all';
  }
}

let companySelection: CompanySelection = getCompanySelection();

export function setCompanySelection(sel: CompanySelection) {
  companySelection = sel;
  try {
    localStorage.setItem(COMPANY_KEY, String(sel));
  } catch {
    /* nur bis zum Neuladen */
  }
}

/** Anmeldung und Unternehmensauswahl für jede Anfrage */
export function authHeaders(): Record<string, string> {
  const h: Record<string, string> = {};
  if (memoryToken) h.authorization = `Bearer ${memoryToken}`;
  if (companySelection !== 'all') {
    h['x-kraken-company'] = String(companySelection);
    h['x-kraken-companies'] = String(companySelection);
  }
  return h;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly fields?: Record<string, string>,
  ) {
    super(message);
  }
}

/** Anfragenummer; crypto.randomUUID gibt es nur über HTTPS, die Zufallszahlen auch im Firmennetz ohne */
export const newRequestId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

/**
 * Schreibende Anfragen, deren Ausgang unbekannt ist (keine Antwort): Wird dieselbe kurz darauf noch einmal geschickt, trägt sie
 * dieselbe Nummer, und der Server führt sie nicht zweimal aus (z. B. „Antrag senden“ im Funkloch zweimal getippt).
 */
const unanswered = new Map<string, { id: string; until: number }>();
const SAME_REQUEST_MS = 2 * 60_000;

/** Zeitgrenzen, wo es ohne Antwort weitergeht (Zwischenspeicher, Warteschlange) – ein Balken Empfang hängt sonst endlos */
const SLOW_READ_MS = 8_000;
/** … und wenn die Verbindung gerade schon als schlecht erkannt ist */
const SLOW_AGAIN_MS = 2_000;
let slowNow = false;
function setSlow(slow: boolean) {
  slowNow = slow;
  window.dispatchEvent(new CustomEvent('kraken:slow', { detail: slow }));
}
const SLOW_WRITE_MS = 25_000;
const SLOW_UPLOAD_MS = 90_000;
/** Seiten, die ohne schnelle Antwort mit dem zuletzt Gelesenen starten dürfen (keine Auswertungen und Listen) */
const START_FROM_CACHE = /^\/(auth\/me|meta|attendance\/self|models\/\w+\/\d+)$/;

/** Wer angemeldet ist, hängt nicht vom gewählten Unternehmen ab */
const ME = '/auth/me';

/** Kommt lange keine Antwort und ist etwas gespeichert, damit weitermachen; sonst weiter warten */
async function readOrCached<T>(path: string, key: string): Promise<{ data: T; fresh: boolean }> {
  const net = apiDirect<T>(path).then((data) => ({ data, fresh: true }));
  if (!START_FROM_CACHE.test(path)) return net;
  let timer: number | undefined;
  const slow = new Promise<{ data: T; fresh: boolean }>((resolve) => {
    timer = window.setTimeout(async () => {
      const data = await cacheGet<T>(key);
      if (data !== undefined) {
        setSlow(true);
        resolve({ data, fresh: false });
      }
    }, slowNow ? SLOW_AGAIN_MS : SLOW_READ_MS);
  });
  net.catch(() => undefined); // nach dem Weitermachen aus dem Speicher ist der Ausgang egal
  return Promise.race([net, slow]).finally(() => window.clearTimeout(timer));
}

/**
 * Aufruf der API mit Offline-Hilfe: Antworten auf GET werden zwischengespeichert und ohne Netz von dort geliefert;
 * Änderungen an Formularen/Berichten sowie Fotos werden ohne Netz vorgemerkt (offline.ts).
 * requestId: nur, wenn der Aufrufer die Nummer selbst über mehrere Versuche behält.
 * baseUpdatedAt: Stand, den die Person gesehen hat – ist der Datensatz inzwischen anders, lehnt der Server ab (409).
 */
export async function api<T = unknown>(path: string, opts: { method?: string; body?: unknown; requestId?: string; baseUpdatedAt?: string } = {}): Promise<T> {
  const method = opts.method ?? 'GET';
  // Zwischenspeicher je Unternehmensauswahl, damit nach dem Umschalten nichts Fremdes erscheint
  const key = companySelection === 'all' || path === ME ? path : `@${companySelection}${path}`;
  if (method === 'GET') {
    try {
      const { data, fresh } = await readOrCached<T>(path, key);
      if (fresh) await cacheKeep(key, data);
      return data;
    } catch (err) {
      if (!isNetworkError(err)) throw err;
      const cached = await cacheGet<T>(key);
      if (cached !== undefined) return cached;
      throw noConnection();
    }
  }

  const queue = canQueue(method, path);
  const same = `${method} ${key} ${JSON.stringify(opts.body)}`;
  const known = unanswered.get(same);
  unanswered.delete(same);
  const requestId = opts.requestId ?? (known && known.until > Date.now() ? known.id : newRequestId());
  const later = async () => {
    try {
      return (await enqueue(method as 'PATCH' | 'POST', path, opts.body, key, requestId)) as T;
    } catch {
      throw noConnection();
    }
  };
  // Frühere Änderungen am selben Datensatz warten noch: hinten anstellen, sonst überholt diese sie
  if (queue && method === 'PATCH' && (await waitingFor(path)).length) {
    const res = await later();
    void transferNow();
    return res;
  }
  try {
    const timeout = queue ? (method === 'POST' ? SLOW_UPLOAD_MS : SLOW_WRITE_MS) : path.startsWith('/attendance/self') ? SLOW_WRITE_MS : /^\/(leave|expenses|fleet\/self)\//.test(path) ? SLOW_UPLOAD_MS : undefined;
    const data = await apiDirect<T>(path, { method, body: opts.body, headers: { 'x-kraken-request-id': requestId, ...(opts.baseUpdatedAt ? { 'x-kraken-base-updated-at': opts.baseUpdatedAt } : {}) }, timeout });
    if (queue && method === 'PATCH') await cacheKeep(key, data);
    return data;
  } catch (err) {
    if (!isUnreachable(err)) throw err;
    if (queue) return later();
    for (const [k, v] of unanswered) if (v.until < Date.now()) unanswered.delete(k);
    unanswered.set(same, { id: requestId, until: Date.now() + SAME_REQUEST_MS });
    throw isNetworkError(err) ? noConnection() : err;
  }
}

const noConnection = () => new ApiError('Keine Verbindung – das geht erst wieder mit Netz', 0);

/** Vorgemerktes jetzt übertragen; Ergebnis: Anzahl. sent-at: Der Server erkennt daran, ob die Uhr des Handys falsch geht (Stempeln) */
export const transferNow = () => flushQueue((method, path, body, headers) => apiDirect(path, { method, body, headers: { ...headers, 'x-kraken-sent-at': new Date().toISOString() }, timeout: SLOW_UPLOAD_MS }));

/** Vor Unterschreiben, Abschließen usw.: erst alles Vorgemerkte zu diesem Datensatz übertragen – danach ist er gesperrt */
export async function transferBefore(record: string) {
  if (!(await waitingFor(record)).length) return;
  await transferNow();
  const n = (await waitingFor(record)).length;
  if (n) throw new ApiError(`Keine Verbindung – ${n === 1 ? 'eine Änderung oder ein Foto wartet' : `${n} Änderungen oder Fotos warten`} noch auf Übertragung. Das muss vorher ankommen.`, 0);
}

/** Meldung zu einer Fehlerseite des Webservers, z. B. während eines Updates */
const failed = (status: number) => ([502, 503, 504].includes(status) ? 'Der Server antwortet gerade nicht – bitte gleich noch einmal versuchen' : `Fehler ${status}`);

/** Direkter Netzaufruf ohne Zwischenspeicher; timeout in ms = danach gilt der Server als nicht erreichbar */
export async function apiDirect<T = unknown>(path: string, opts: { method?: string; body?: unknown; headers?: Record<string, string>; timeout?: number } = {}): Promise<T> {
  const headers: Record<string, string> = { ...authHeaders(), ...opts.headers };
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const abort = opts.timeout ? new AbortController() : undefined;
  const timer = abort && window.setTimeout(() => abort.abort(), opts.timeout);
  let res: Response;
  let text = '';
  try {
    res = await fetch(`/api${path}`, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: abort?.signal,
    });
    // auch mittendrin abgebrochen heißt „kein Netz“ – sonst gälte eine halbe Antwort als leerer Erfolg
    if (res.status !== 204) text = await res.text();
  } catch (err) {
    // nur hier heißt ein Fehler „kein Netz“ – alles danach ist eine Antwort des Servers oder ein Programmfehler
    throw new NetworkError(err);
  } finally {
    window.clearTimeout(timer);
  }
  if (slowNow) setSlow(false);
  if (res.status === 204) return undefined as T;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let data: any = {};
  try {
    if (text) data = JSON.parse(text);
  } catch {
    /* keine JSON-Antwort, z. B. Fehlerseite des Webservers */
  }
  if (!res.ok) {
    // nur abmelden, wenn die abgelehnte Anmeldung noch die aktuelle ist – sonst beendet eine späte Antwort auf eine alte
    // Anfrage die gerade begonnene Sitzung (neu angemeldet, Passwort geändert)
    if (res.status === 401 && path !== '/auth/login' && headers.authorization === (memoryToken ? `Bearer ${memoryToken}` : undefined)) {
      setToken(null);
      window.dispatchEvent(new Event('erp:logout'));
    }
    throw new ApiError(data.message ?? failed(res.status), res.status, data.fields);
  }
  return data as T;
}

/* ───────────── Typen der Metadaten ───────────── */

export type FieldType =
  | 'char' | 'text' | 'email' | 'phone' | 'url' | 'int' | 'money' | 'decimal' | 'minutes' | 'bool' | 'date' | 'datetime'
  | 'selection' | 'multiselect' | 'many2one' | 'many2many' | 'one2many' | 'password' | 'secret' | 'signature' | 'html' | 'json';

export interface FieldMeta {
  key: string;
  label: string;
  type: FieldType;
  required: boolean;
  readonly: boolean;
  help?: string;
  maxLength?: number;
  options?: [string, string][];
  /** char: Vorschläge zum Auswählen, Eingabe bleibt frei */
  suggestions?: string[];
  relation?: string;
  inverse?: string;
  list: boolean;
  search: boolean;
  group?: string;
  showIf?: Record<string, unknown>;
  hidden?: boolean;
  widget?: string;
  /** Auswahl einschränken: Zielfeld = Wert aus diesem Datensatz (field) bzw. aus dem verknüpften (via) */
  domain?: { target: string; field: string; via?: { model: string; field: string }; value?: string }[];
  /** decimal: Nachkommastellen */
  digits?: number;
  /** Feldrecht: ohne canSee sind die Werte leer (außer in der eigenen Zeile, `self` = Feld mit dem Benutzer des Datensatzes) */
  restricted?: { canSee: boolean; self?: string };
  /** Vorbelegung beim Anlegen; Datum auch „heute“, „heute+7“ (siehe relativeDay) */
  default?: unknown;
  /** „Formular anpassen“: im Formular ausgeblendet (Werte, Liste und Export bleiben) */
  formHidden?: boolean;
  /** „Formular anpassen“: nur zeigen, wenn … (zusätzlich zu showIf) */
  viewIf?: Record<string, unknown>;
}

export interface ModelMeta {
  name: string;
  label: string;
  labelPlural: string;
  app: string;
  icon?: string;
  displayField: string;
  hideInMenu: boolean;
  defaultView: 'list' | 'kanban' | 'planning' | 'calendar' | 'org';
  /** Speichern ändert die Modellbeschreibung (eigene Felder) */
  reloadsMeta?: boolean;
  /** Dateiauswahl unter „Fotos und Dateien“; '' = jede Datei, fehlt = Standard */
  attachAccept?: string;
  /** beim Anlegen auf Dubletten prüfen (Kontakte, Leads) */
  duplicateCheck?: boolean;
  kanban?: { groupBy: string; fields: string[]; date?: string; people?: string; doneIf?: Record<string, unknown> };
  orgChart?: { parent: string; subtitle?: string; members?: { relation: string; inverse: string; subtitle?: string } };
  calendar?: {
    start: string;
    end?: string;
    title: string[];
    color?: string;
    filter?: string;
    initial?: 'month' | 'week';
    warn?: { field: string; values?: string[]; unless?: string; empty?: boolean; overdue?: boolean; label?: string };
    muted?: { field: string; values?: string[] };
    holidays?: boolean;
  };
  /** Dokumentvorlagen des Bereichs (Knopf „Drucken“) */
  documents?: { id: number; name: string }[];
  actions: ActionMeta[];
  listActions: ActionMeta[];
  readonlyIf?: Record<string, unknown>;
  archivable: boolean;
  groups: { key: string; label: string }[];
  access: { read: boolean; create: boolean; write: boolean; delete: boolean; note?: boolean };
  fields: FieldMeta[];
  /** Spalten der Liste in Reihenfolge („Liste anpassen“ oder Standard des Bereichs) */
  listColumns?: string[];
  /** Standardsortierung aus „Liste anpassen“ (ohne Sortierung in der Adresse) */
  defaultSort?: string;
}

/** Datei aus einer Aktion (Base64) im Browser speichern */
export function saveFile(file: { name: string; mimeType: string; base64: string }) {
  const bytes = Uint8Array.from(atob(file.base64), (c) => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: file.mimeType }));
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export interface ActionMeta {
  key: string;
  label: string;
  visibleIf?: Record<string, unknown>;
  confirm?: string;
  primary: boolean;
  /** auch für mehrere ausgewählte Datensätze in der Liste */
  bulk?: boolean;
  hasDefaults?: boolean;
  /** Hinweis passend zur Eingabe vom Server (nur Aktionen der Liste) */
  hasHint?: boolean;
  /** Freigaberegel am Knopf: das Formular zeigt die Freigabe-Leiste */
  approval?: boolean;
  input: FieldMeta[];
}

export interface AttachmentMeta {
  id: number;
  name: string;
  mimeType: string;
  size: number;
  purpose: string | null;
  createdAt: string;
  userName: string | null;
}

export interface Me {
  id: number;
  name: string;
  login: string;
  employeeId: number | null;
  companyId: number;
  companies: { id: number; name: string }[];
  permissions: string[];
  /** eingeschaltete optionale Module */
  modules: string[];
}

export type Rec = Record<string, unknown> & { id: number; active?: boolean; _display?: Record<string, unknown> };

export interface ListResult {
  items: Rec[];
  total: number;
}

export interface HistoryEntry {
  id: number;
  action: 'create' | 'write' | 'archive' | 'unarchive' | 'delete' | 'note' | 'action' | 'attach' | 'detach';
  changes: Record<string, unknown> | null;
  at: string;
  userName: string | null;
  /** Herkunft: Automatisierung („Automatisierung „Name““) oder Angabe eines Dienstzugangs (X-Kraken-Source) */
  source?: string | null;
  names?: Record<string, Record<string, string>>;
}

/* ───────────── Dateien (Export, PDF) ───────────── */

async function fetchFile(path: string, body?: unknown): Promise<{ blob: Blob; name: string }> {
  const res = await fetch(
    `/api${path}`,
    body === undefined ? { headers: authHeaders() } : { method: 'POST', headers: { ...authHeaders(), 'content-type': 'application/json' }, body: JSON.stringify(body) },
  );
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new ApiError(data.message ?? failed(res.status), res.status);
  }
  const cd = res.headers.get('content-disposition') ?? '';
  const star = /filename\*=UTF-8''([^;]+)/i.exec(cd)?.[1];
  const plain = /filename="([^"]+)"/i.exec(cd)?.[1];
  return { blob: await res.blob(), name: star ? decodeURIComponent(star) : (plain ?? 'download') };
}

/** Datei herunterladen (mit Anmeldung, daher nicht über einen einfachen Link); mit `body` als POST (z. B. Datenauskunft). */
export async function download(path: string, body?: unknown) {
  const { blob, name } = await fetchFile(path, body);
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

/** Datei als Base64 lesen; Fotos werden auf max. 1600 px verkleinert (spart mobiles Datenvolumen). */
export async function fileToUpload(file: File): Promise<{ name: string; mimeType: string; data: string }> {
  if (/^image\/(jpeg|png|webp)$/.test(file.type)) {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    if (scale < 1 || file.type !== 'image/png') {
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(bitmap.width * scale);
      canvas.height = Math.round(bitmap.height * scale);
      canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
      return { name: file.name.replace(/\.\w+$/, '') + '.jpg', mimeType: 'image/jpeg', data: dataUrl.split(',')[1] };
    }
  }
  const buf = new Uint8Array(await file.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return { name: file.name, mimeType: file.type || 'application/octet-stream', data: btoa(bin) };
}

/** Geschützte Datei (mit Anmeldung) als Objekt-URL, z. B. für Vorschaubilder. */
export async function fileUrl(path: string): Promise<string> {
  const res = await fetch(`/api${path}`, { headers: authHeaders() });
  if (!res.ok) throw new ApiError(`Fehler ${res.status}`, res.status);
  return URL.createObjectURL(await res.blob());
}
