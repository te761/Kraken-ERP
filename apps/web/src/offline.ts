/**
 * Offline-Betrieb für den Außendienst (Keller, Funkloch):
 *  - Lesen: jede erfolgreiche GET-Antwort landet im Zwischenspeicher (IndexedDB); ohne Netz wird sie von dort geliefert.
 *  - Schreiben: Änderungen an Formularen und Bautagesberichten gehen ohne Netz in eine Warteschlange und werden
 *    der Reihe nach übertragen, sobald wieder Netz da ist. Abschließen und Unterschreiben brauchen Netz (Sperre im Server).
 * Hand geschrieben, ohne Zusatzbibliothek.
 */

const DB = 'kraken-offline';
const STORE_CACHE = 'cache';
const STORE_QUEUE = 'queue';

/** Diese Änderungen dürfen offline vorgemerkt werden */
const QUEUEABLE = /^\/models\/(form_entry|work_report|work_report_line)\/\d+$/;

export interface QueuedChange {
  id?: number;
  method: 'PATCH';
  path: string;
  body: unknown;
  at: string;
  error?: string;
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(STORE_CACHE);
      req.result.createObjectStore(STORE_QUEUE, { keyPath: 'id', autoIncrement: true });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const r = fn(t.objectStore(store));
    t.oncomplete = () => resolve(r.result);
    t.onerror = () => reject(t.error);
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

export const cachePut = (path: string, data: unknown) => safe(() => tx(STORE_CACHE, 'readwrite', (s) => s.put(data, path)).then(() => undefined), undefined);
export const cacheGet = <T>(path: string) => safe(() => tx<T | undefined>(STORE_CACHE, 'readonly', (s) => s.get(path) as IDBRequest<T | undefined>), undefined);

export const queueList = () => safe(() => tx<QueuedChange[]>(STORE_QUEUE, 'readonly', (s) => s.getAll() as IDBRequest<QueuedChange[]>), []);
const queueAdd = (c: QueuedChange) => tx(STORE_QUEUE, 'readwrite', (s) => s.add(c));
const queueDelete = (id: number) => tx(STORE_QUEUE, 'readwrite', (s) => s.delete(id));
const queuePut = (c: QueuedChange) => tx(STORE_QUEUE, 'readwrite', (s) => s.put(c));

export function canQueue(method: string, path: string) {
  return method === 'PATCH' && QUEUEABLE.test(path);
}

/** Netzfehler (kein Server erreichbar) – nicht: der Server hat mit einem Fehler geantwortet */
export function isNetworkError(err: unknown) {
  return err instanceof TypeError || !navigator.onLine;
}

/** Änderung vormerken und eine vorläufige Antwort aus dem Zwischenspeicher bauen */
export async function enqueue(path: string, body: unknown): Promise<Record<string, unknown>> {
  await queueAdd({ method: 'PATCH', path, body, at: new Date().toISOString() });
  const cached = ((await cacheGet<Record<string, unknown>>(path)) ?? {}) as Record<string, unknown>;
  const merged = { ...cached, ...(body as Record<string, unknown>), _offline: true };
  await cachePut(path, merged);
  notify();
  return merged;
}

/** Warteschlange der Reihe nach übertragen; send = der eigentliche Netzaufruf */
let running = false;
/** Vorgemerkte Änderungen senden; Ergebnis: wie viele übertragen wurden (0 = nichts zu tun) */
export async function flushQueue(send: (method: string, path: string, body: unknown) => Promise<unknown>): Promise<number> {
  if (running || !navigator.onLine) return 0;
  running = true;
  let sent = 0;
  try {
    for (const c of await queueList()) {
      if (c.error) continue;
      try {
        const res = await send(c.method, c.path, c.body);
        await cachePut(c.path, res);
        await queueDelete(c.id!);
        sent++;
      } catch (err) {
        if (isNetworkError(err)) break; // wieder offline – später weiter
        await queuePut({ ...c, error: (err as Error).message }); // vom Server abgelehnt: zeigen, nicht endlos wiederholen
      }
      notify();
    }
  } finally {
    running = false;
    notify();
  }
  return sent;
}

export async function dropFailed(id: number) {
  await safe(() => queueDelete(id), undefined);
  notify();
}

function notify() {
  window.dispatchEvent(new Event('kraken:queue'));
}
