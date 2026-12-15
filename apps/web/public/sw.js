/*
 * Kraken Service Worker: die App selbst (HTML, Skripte, Schriften, Bilder) startet auch ohne Netz.
 * Daten (/api) laufen nicht über diesen Speicher – die hält die App in IndexedDB (src/offline.ts).
 * Der Prozess-Editor (Node-RED unter /prozesse/, gleiche Herkunft) auch nicht: sonst landete seine Seite als Startseite
 * der App im Speicher und seine Schnittstellen (z. B. /prozesse/flows) kämen veraltet aus dem Speicher.
 */
// neuer Name verwirft beim Aktivieren die alten Speicher (v1 konnte die Seite des Prozess-Editors als Startseite enthalten)
const CACHE = 'kraken-shell-v2';

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(['/', '/favicon.svg'])).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

/** Antwort merken (ohne auf das Schreiben zu warten) */
const remember = (key, res) => {
  const copy = res.clone();
  caches.open(CACHE).then((c) => c.put(key, copy));
};

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/prozesse/')) return;

  // Seitenaufrufe: erst Netz, ohne Netz die gespeicherte Startseite (die App routet selbst).
  // Gemerkt wird nur eine echte Seite – keine Fehlerseite (z. B. 502, während die API neu startet).
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok && (res.headers.get('content-type') ?? '').includes('text/html')) remember('/', res);
          return res;
        })
        .catch(() => caches.match('/')),
    );
    return;
  }

  // Dateien mit Hash im Namen (/assets/) ändern sich nie: aus dem Speicher, sonst holen und merken
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ||
          fetch(req).then((res) => {
            if (res.ok) remember(req, res);
            return res;
          }),
      ),
    );
    return;
  }

  // übrige Dateien ohne Hash (Symbole, Manifest): erst Netz, damit Änderungen ankommen; ohne Netz aus dem Speicher
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) remember(req, res);
        return res;
      })
      .catch(() => caches.match(req).then((hit) => hit || Response.error())),
  );
});
