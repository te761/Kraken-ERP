/**
 * Service Worker der Weboberfläche (apps/web/public/sw.js) – ohne Browser: das Skript läuft in einer nachgebauten
 * Worker-Umgebung (self, caches, fetch). Hintergrund: Der Prozess-Editor (Node-RED) liegt unter /prozesse/ auf derselben
 * Herkunft. Die erste Fassung merkte sich beim Öffnen des Editors dessen Seite als Startseite der App und lieferte seine
 * Schnittstellen (z. B. /prozesse/flows) danach veraltet aus dem Speicher.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const source = readFileSync(path.join(import.meta.dirname, '..', '..', 'web', 'public', 'sw.js'), 'utf8');
const ORIGIN = 'https://kraken.example.com';

/** sw.js in einer frischen Umgebung laden; `net` beantwortet Anfragen ans Netz (null = kein Netz) */
function worker(net) {
  const handlers = {};
  const stores = new Map();
  const store = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const m = stores.get(name);
    const key = (r) => new URL(typeof r === 'string' ? r : r.url, ORIGIN).href;
    return {
      put: async (r, res) => void m.set(key(r), res),
      match: async (r) => m.get(key(r)),
      addAll: async (urls) => {
        for (const u of urls) m.set(key(u), new Response(`cached ${u}`, { headers: { 'content-type': 'text/html' } }));
      },
    };
  };
  const caches = {
    open: async (name) => store(name),
    keys: async () => [...stores.keys()],
    delete: async (name) => stores.delete(name),
    match: async (r) => {
      for (const name of stores.keys()) {
        const hit = await store(name).match(r);
        if (hit) return hit;
      }
      return undefined;
    },
  };
  const self = {
    location: new URL(ORIGIN),
    addEventListener: (type, fn) => (handlers[type] = fn),
    skipWaiting: async () => undefined,
    clients: { claim: async () => undefined },
  };
  const fetchFn = async (req) => {
    const res = net(new URL(req.url).pathname);
    if (!res) throw new TypeError('Failed to fetch');
    return res;
  };
  vm.runInNewContext(source, { self, caches, fetch: fetchFn, URL, Response, Promise, console });
  /** Anfrage stellen: Antwort des Service Workers oder null, wenn er sie dem Browser überlässt */
  const request = async (pathname, mode = 'cors') => {
    let answer = null;
    const event = { request: { url: `${ORIGIN}${pathname}`, method: 'GET', mode }, respondWith: (p) => (answer = p) };
    handlers.fetch(event);
    // Merken läuft ohne await im Hintergrund – kurz warten, bis es erledigt ist
    const res = answer ? await answer : null;
    await new Promise((r) => setTimeout(r, 0));
    return res;
  };
  const cached = async (pathname) => {
    const hit = await caches.match(`${ORIGIN}${pathname}`);
    return hit ? hit.clone().text() : null;
  };
  return { handlers, caches, stores, request, cached };
}

const html = (body, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html' } });

test('Service Worker: Prozess-Editor (/prozesse/) und API laufen am Speicher vorbei', async () => {
  let rev = 0;
  const w = worker((p) => (p === '/prozesse/flows' ? new Response(JSON.stringify({ rev: ++rev })) : p === '/prozesse/' ? html('NODE-RED') : html('APP')));
  await w.handlers.install({ waitUntil: () => undefined });
  assert.equal(await w.request('/prozesse/', 'navigate'), null, 'Seite des Editors geht direkt an den Browser');
  assert.equal(await w.request('/prozesse/flows'), null);
  assert.equal(await w.request('/api/models/partner'), null);
  assert.equal(await w.cached('/prozesse/flows'), null);
  assert.doesNotMatch((await w.cached('/')) ?? '', /NODE-RED/, 'Startseite der App bleibt die App');
});

test('Service Worker: Startseite nur aus einer echten Seite, ohne Netz aus dem Speicher', async () => {
  let net = (p) => (p === '/kaputt' ? html('BAD GATEWAY', 502) : html('APP'));
  const w = worker((p) => net(p));
  await w.handlers.install({ waitUntil: () => undefined });
  await w.request('/m/partner', 'navigate');
  assert.equal(await w.cached('/'), 'APP');
  const bad = await w.request('/kaputt', 'navigate');
  assert.equal(bad.status, 502, 'Fehlerseite wird angezeigt …');
  assert.equal(await w.cached('/'), 'APP', '… aber nicht als Startseite gemerkt');
  net = () => null;
  assert.equal(await (await w.request('/m/invoice', 'navigate')).text(), 'APP', 'ohne Netz: gespeicherte Startseite');
});

test('Service Worker: /assets/ aus dem Speicher, übrige Dateien erst aus dem Netz; alter Speicher wird verworfen', async () => {
  let version = 1;
  let online = true;
  const w = worker((p) => (online ? new Response(`${p} v${version}`) : null));
  // Speicher der ersten Fassung (konnte die Seite des Editors enthalten)
  await (await w.caches.open('kraken-shell-v1')).put(`${ORIGIN}/`, html('NODE-RED'));
  let done;
  await w.handlers.activate({ waitUntil: (p) => (done = p) });
  await done;
  assert.deepEqual(await w.caches.keys(), [], 'alter Speicher entfernt');

  assert.equal(await (await w.request('/assets/index-abc123.js')).text(), '/assets/index-abc123.js v1');
  version = 2;
  assert.equal(await (await w.request('/assets/index-abc123.js')).text(), '/assets/index-abc123.js v1', 'Datei mit Hash: aus dem Speicher');
  assert.equal(await (await w.request('/favicon.svg')).text(), '/favicon.svg v2', 'ohne Hash: aus dem Netz');
  version = 3;
  online = false;
  assert.equal(await (await w.request('/favicon.svg')).text(), '/favicon.svg v2', 'ohne Netz: zuletzt gemerkte Fassung');
  assert.equal((await w.request('/icon-192.png')).type, 'error', 'nie gesehen und kein Netz: Netzfehler');
});
