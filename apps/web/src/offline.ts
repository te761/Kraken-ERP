/**
 * Offline-Betrieb für den Außendienst (Keller, Funkloch):
 *  - Lesen: jede erfolgreiche GET-Antwort landet im Zwischenspeicher (IndexedDB); ohne Netz wird sie von dort geliefert.
 *  - Schreiben: Änderungen an Formularen und Bautagesberichten gehen ohne Netz in eine Warteschlange und werden
 *    der Reihe nach übertragen, sobald wieder Netz da ist, ebenso Fotos und Dateien an jedem Datensatz. Abschließen und
 *    Unterschreiben brauchen Netz (Sperre im Server).
 *  - Kommen/Gehen: nur, wenn das Unternehmen es eingeschaltet hat, mit der Uhrzeit des Handys (pages/MyDay.tsx).
 *  - Entwürfe: noch nicht gespeicherte Eingaben eines Formulars bleiben auf dem Gerät, bis sie gespeichert oder verworfen sind.
 *  - Jede Vormerkung trägt eine Anfragenummer: Kam sie schon an und ging nur die Antwort verloren, führt der Server sie nicht
 *    noch einmal aus (apps/api/src/core/requestOnce.ts).
 *  - Beides gehört der angemeldeten Person (Benutzer-ID im Schlüssel bzw. im Eintrag): Nach einem Wechsel der Person auf
 *    demselben Gerät liest niemand die Daten der Person davor, und vorgemerkte Änderungen gehen nur unter der Anmeldung
 *    hinaus, unter der sie entstanden sind. Abmelden löscht den Zwischenspeicher (siehe clearOffline).
 * Hand geschrieben, ohne Zusatzbibliothek.
 */

const DB = 'kraken-offline';
const STORE_CACHE = 'cache';
const STORE_QUEUE = 'queue';
const STORE_DRAFTS = 'drafts';

/** Diese Änderungen dürfen offline vorgemerkt werden */
const QUEUEABLE = /^\/models\/(form_entry|work_report|work_report_line)\/\d+$/;
const UPLOAD = /^\/models\/\w+\/\d+\/attachments$/;

export interface QueuedChange {
  id?: number;
  method: 'PATCH' | 'POST';
  path: string;
  body: unknown;
  at: string;
  error?: string;
  /** Benutzer-ID der Person, die die Änderung gemacht hat */
  owner?: string;
  /** Schlüssel im Zwischenspeicher (mit Unternehmensauswahl, wie beim Lesen); ältere Einträge: der Pfad */
  cacheKey?: string;
  /** Stand des Datensatzes (updatedAt), auf dem die Änderung beruht – der Server lehnt ab, wenn er inzwischen anders ist */
  baseUpdatedAt?: string;
  /** Anfragenummer des ersten Versuchs */
  requestId?: string;
}

/** Kein Server erreichbar (fetch selbst ist gescheitert) – im Unterschied zu Programmfehlern und Serverantworten */
export class NetworkError extends Error {
  constructor(cause?: unknown) {
    super('Keine Verbindung');
    this.name = 'NetworkError';
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

/* ───────────── Wem gehört der Speicher? ───────────── */

const OWNER_KEY = 'erp.offlineOwner';
/** angemeldete Person; bleibt über das Neuladen erhalten, damit die App auch ohne Netz startet */
let owner: string | null = (() => {
  try {
    return localStorage.getItem(OWNER_KEY);
  } catch {
    return null;
  }
})();

/** Nach Anmeldung bzw. /auth/me mit der Benutzer-ID aufrufen, beim Abmelden mit null */
export function setOfflineOwner(id: number | null) {
  owner = id === null ? null : String(id);
  try {
    if (owner) localStorage.setItem(OWNER_KEY, owner);
    else localStorage.removeItem(OWNER_KEY);
  } catch {
    /* nur bis zum Neuladen */
  }
  notify();
}

const ownKey = (path: string) => (owner ? `u${owner}:${path}` : null);

/** eine Verbindung für alle Zugriffe (früher je gelesener oder gespeicherter Antwort eine neue, die offen blieb) */
let connection: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  connection ??= connect().catch((err) => {
    connection = null;
    throw err;
  });
  return connection;
}

function connect(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 3);
    req.onupgradeneeded = (ev) => {
      req.result.createObjectStore(STORE_DRAFTS);
      if (ev.oldVersion === 2) return;
      if (ev.oldVersion < 1) {
        req.result.createObjectStore(STORE_CACHE);
        req.result.createObjectStore(STORE_QUEUE, { keyPath: 'id', autoIncrement: true });
        return;
      }
      // Version 1 kannte keine Person: Zwischenspeicher verwerfen, alte Vormerkungen nicht mehr automatisch senden
      const t = req.transaction!;
      t.objectStore(STORE_CACHE).clear();
      const q = t.objectStore(STORE_QUEUE).openCursor();
      q.onsuccess = () => {
        const c = q.result;
        if (!c) return;
        c.update({ ...(c.value as QueuedChange), error: 'vor einem Update vorgemerkt – bitte prüfen und neu eingeben' });
        c.continue();
      };
    };
    req.onsuccess = () => {
      const db = req.result;
      // vom Browser geschlossen bzw. ein anderer Tab will den Speicher umbauen: beim nächsten Zugriff neu verbinden
      db.onclose = () => (connection = null);
      db.onversionchange = () => {
        db.close();
        connection = null;
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return new Promise((resolve, reject) => {
    let t: IDBTransaction;
    try {
      t = db.transaction(store, mode);
    } catch (err) {
      connection = null; // Verbindung unbrauchbar
      throw err;
    }
    const r = fn(t.objectStore(store));
    t.oncomplete = () => resolve(r.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

/** Speicher kann in privaten Fenstern fehlen – dann eben ohne Offline-Hilfe */
async function safe<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await fn();
  } catch {
    return fallback;
  }
}

export const cachePut = (path: string, data: unknown) => {
  const k = ownKey(path);
  return k ? safe(() => tx(STORE_CACHE, 'readwrite', (s) => s.put(data, k)).then(() => undefined), undefined) : Promise.resolve(undefined);
};
/** So lange wartet eine Seite höchstens darauf, dass das Gelesene auf dem Gerät liegt */
const PUT_WAIT_MS = 1_000;
/**
 * Ablegen und darauf warten: Was zu sehen ist, soll auch ohne Netz wieder da sein – sonst fehlte es, wenn gleich danach neu
 * geladen wird oder das Handy die App beendet. Hängt der Speicher, geht es nach kurzer Zeit ohne ihn weiter.
 */
export async function cacheKeep(path: string, data: unknown): Promise<void> {
  let timer: number | undefined;
  await Promise.race([cachePut(path, data), new Promise<void>((resolve) => (timer = window.setTimeout(resolve, PUT_WAIT_MS)))]);
  window.clearTimeout(timer);
}
export const cacheGet = <T>(path: string) => {
  const k = ownKey(path);
  return k ? safe(() => tx<T | undefined>(STORE_CACHE, 'readonly', (s) => s.get(k) as IDBRequest<T | undefined>), undefined) : Promise.resolve(undefined);
};

/** Vormerkungen der angemeldeten Person (Einträge anderer Personen bleiben liegen, bis diese sich wieder anmelden) */
const allQueued = () => safe(() => tx<QueuedChange[]>(STORE_QUEUE, 'readonly', (s) => s.getAll() as IDBRequest<QueuedChange[]>), []);
export const queueList = async () => (owner ? (await allQueued()).filter((c) => c.owner === owner || (!c.owner && !!c.error)) : []);

/** Wie viele Änderungen der angemeldeten Person noch nicht übertragen sind */
export const pendingCount = async () => (await queueList()).filter((c) => !c.error).length;

/**
 * Beim Abmelden: Zwischenspeicher immer leeren (er enthält die gelesenen Daten). Mit keepQueue (Sitzung nur abgelaufen)
 * bleiben die eigenen Vormerkungen und Entwürfe, damit nach erneuter Anmeldung nichts verloren geht; sonst werden auch sie gelöscht.
 */
export async function clearOffline(opts: { keepQueue?: boolean } = {}) {
  await safe(() => tx(STORE_CACHE, 'readwrite', (s) => s.clear()).then(() => undefined), undefined);
  if (!opts.keepQueue && owner) {
    for (const c of await queueList()) if (c.id !== undefined) await safe(() => queueDelete(c.id!), undefined);
    const mine = IDBKeyRange.bound(`u${owner}:`, `u${owner}:\uffff`);
    await safe(() => tx(STORE_DRAFTS, 'readwrite', (st) => st.delete(mine)).then(() => undefined), undefined);
  }
  notify();
}
const queueAdd = (c: QueuedChange) => tx(STORE_QUEUE, 'readwrite', (s) => s.add(c));
const queueDelete = (id: number) => tx(STORE_QUEUE, 'readwrite', (s) => s.delete(id));
const queuePut = (c: QueuedChange) => tx(STORE_QUEUE, 'readwrite', (s) => s.put(c));

export function canQueue(method: string, path: string) {
  return (method === 'PATCH' && QUEUEABLE.test(path)) || (method === 'POST' && UPLOAD.test(path));
}

/**
 * Netzfehler (kein Server erreichbar) – nicht: der Server hat mit einem Fehler geantwortet, und nicht: ein
 * Programmfehler (früher galt jeder TypeError als „kein Netz“ und legte die Änderung still in die Warteschlange).
 */
export function isNetworkError(err: unknown) {
  return err instanceof NetworkError;
}

/** Der Server ist nicht erreichbar oder startet gerade neu, oder die Anmeldung ist abgelaufen: später noch einmal, nicht aufgeben */
const RETRY_LATER = new Set([401, 408, 429, 502, 503, 504]);
const statusOf = (err: unknown) => (err as { status?: number } | null)?.status;
/** kein Server erreichbar: kein Netz (auch als ApiError mit Status 0), oder der Webserver davor meldet, dass die API gerade nicht antwortet */
export const isUnreachable = (err: unknown) => isNetworkError(err) || [0, 502, 503, 504].includes(statusOf(err) ?? -1);

/** wartende Vormerkungen zu einem Datensatz (/models/work_report/5), samt Fotos */
export const waitingFor = async (record: string) => (await queueList()).filter((c) => !c.error && (c.path === record || c.path.startsWith(`${record}/`)));

/**
 * Änderung vormerken und eine vorläufige Antwort aus dem Zwischenspeicher bauen. key = Schlüssel, unter dem der Datensatz
 * gelesen wird (mit Unternehmensauswahl) – sonst sähe man offline die eigene Änderung nicht.
 */
export async function enqueue(method: 'PATCH' | 'POST', path: string, body: unknown, key: string, requestId: string): Promise<Record<string, unknown>> {
  if (!owner) throw new NetworkError('offline ohne Anmeldung');
  const at = new Date().toISOString();
  if (method === 'POST') {
    await queueAdd({ method, path, body, at, owner, requestId });
    notify();
    return { _offline: true };
  }
  const cached = ((await cacheGet<Record<string, unknown>>(key)) ?? {}) as Record<string, unknown>;
  // Stand, auf dem die Änderung beruht: der zuletzt vom Server gelesene (eine frühere Vormerkung ändert ihn nicht)
  const earlier = (await queueList()).find((c) => !c.error && c.path === path);
  const base = earlier ? earlier.baseUpdatedAt : typeof cached.updatedAt === 'string' ? cached.updatedAt : undefined;
  await queueAdd({ method, path, body, at, owner, cacheKey: key, baseUpdatedAt: base, requestId });
  const merged = { ...cached, ...(body as Record<string, unknown>), _offline: true };
  await cachePut(key, merged);
  notify();
  return merged;
}

type Send = (method: string, path: string, body: unknown, headers: Record<string, string>) => Promise<unknown>;
let running: Promise<number> | null = null;

/**
 * Warteschlange der Reihe nach übertragen; send = der eigentliche Netzaufruf. Ergebnis: wie viele übertragen wurden (0 = nichts zu
 * tun). Läuft schon eine Übertragung, wird auf sie gewartet.
 */
export function flushQueue(send: Send): Promise<number> {
  if (running) return running;
  if (!navigator.onLine) return Promise.resolve(0);
  running = transfer(send).finally(() => {
    running = null;
    notify();
  });
  return running;
}

async function transfer(send: Send): Promise<number> {
  let sent = 0;
  /** nach einer übertragenen Vormerkung: neuer Stand des Datensatzes für die nächsten zum selben Pfad */
  const after = new Map<string, string>();
  for (const c of await queueList()) {
    if (c.error || c.owner !== owner) continue;
    try {
      const base = after.get(c.path) ?? c.baseUpdatedAt;
      const res = await send(c.method, c.path, c.body, {
        ...(base ? { 'x-kraken-base-updated-at': base } : {}),
        ...(c.requestId ? { 'x-kraken-request-id': c.requestId } : {}),
      });
      const now = (res as { updatedAt?: unknown } | null)?.updatedAt;
      if (typeof now === 'string') after.set(c.path, now);
      if (c.method === 'PATCH') await cachePut(c.cacheKey ?? c.path, res);
      await queueDelete(c.id!);
      sent++;
    } catch (err) {
      if (isNetworkError(err) || RETRY_LATER.has(statusOf(err) ?? 0)) break; // später weiter, Reihenfolge bleibt
      // 409 = inzwischen anderswo geändert: wie jede Ablehnung zeigen, die Person entscheidet
      await queuePut({ ...c, error: (err as Error).message }); // vom Server abgelehnt: zeigen, nicht endlos wiederholen
    }
    notify();
  }
  return sent;
}

/* ───────────── Entwürfe: Eingaben, die noch nicht gespeichert sind ───────────── */

export interface FormDraft {
  draft: Record<string, unknown>;
  display: Record<string, unknown>;
  at: string;
  /** Stand des Datensatzes, zu dem die Eingaben gehören */
  updatedAt?: string;
  /** Anlegen schon versucht, Ausgang unbekannt: Anfragenummer und was geschickt wurde */
  attempt?: { id: string; body: Record<string, unknown> };
}
const DRAFT_DAYS = 14;

/** false = ließ sich nicht ablegen (privates Fenster, Speicher voll) */
export const draftPut = (key: string, d: FormDraft): Promise<boolean> => {
  const k = ownKey(key);
  return k ? safe(() => tx(STORE_DRAFTS, 'readwrite', (s) => s.put(d, k)).then(() => true), false) : Promise.resolve(false);
};
export const draftDelete = (key: string): Promise<void> => {
  const k = ownKey(key);
  return k ? safe(() => tx(STORE_DRAFTS, 'readwrite', (s) => s.delete(k)).then(() => undefined), undefined) : Promise.resolve();
};
export async function draftGet(key: string): Promise<FormDraft | undefined> {
  const k = ownKey(key);
  const d = k ? await safe(() => tx<FormDraft | undefined>(STORE_DRAFTS, 'readonly', (s) => s.get(k) as IDBRequest<FormDraft | undefined>), undefined) : undefined;
  if (d && Date.now() - Date.parse(d.at) > DRAFT_DAYS * 86_400_000) {
    await draftDelete(key);
    return undefined;
  }
  return d;
}

/** abgelehnte Vormerkung noch einmal versuchen */
export async function retryFailed(id: number) {
  const c = (await queueList()).find((x) => x.id === id);
  if (c) await safe(() => queuePut({ ...c, error: undefined }), undefined);
  notify();
}

export async function dropFailed(id: number) {
  await safe(() => queueDelete(id), undefined);
  notify();
}

function notify() {
  window.dispatchEvent(new Event('kraken:queue'));
}
