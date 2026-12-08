/**
 * Prozess-Editor ohne Programmierung (Standard). Die Function-Bausteine von Node-RED sind keine Sicherheitsgrenze: wer Abläufe
 * bearbeitet, kann damit Befehle im Container ausführen. Deshalb sind im Standard alle Bausteine ausgeblendet, die Code ausführen,
 * Dateien lesen/schreiben oder beliebige Verbindungen aufbauen – die mitgelieferten Abläufe brauchen keinen davon (change, switch,
 * template, Kraken-Bausteine, http in/response). `NODERED_ALLOW_CODE=1` stellt sie wieder bereit; Bearbeiten ist dann einem
 * Serverzugang gleichzusetzen und bleibt Administratoren vorbehalten (auth.js).
 * Außerdem verschwinden die Geheimnisse nach dem Lesen aus der Umgebung: der JSONata-Ausdruck $env("NODERED_CREDENTIAL_SECRET") in
 * einem change-Baustein gab sie sonst im Klartext aus.
 */
'use strict';

/** Kern-Bausteine (Dateinamen) und Pakete (Verzeichnisnamen), die im Standard fehlen */
const CODE_NODES = [
  '10-function.js', // Function: JavaScript (Ausbruch aus dem Sandkasten möglich)
  '90-exec.js', // Befehle im Container ausführen
  '10-file.js', // Dateien lesen/schreiben (u. a. gespeicherte Zugangsdaten)
  '23-watch.js',
  '21-httprequest.js', // beliebige Webaufrufe aus dem Container (interne Dienste)
  '31-tcpin.js',
  '32-udp.js',
  '22-websocket.js',
  '10-mqtt.js',
  '05-tls.js',
  '06-httpproxy.js',
  'node-red-node-email', // E-Mail-Baustein: Anhänge aus Dateien, eigene ältere Mail-Bibliotheken
];

/** Baustein-Typen, die zu den ausgeblendeten Dateien und Paketen gehören */
const CODE_TYPES = [
  'function', 'exec', 'file', 'file in', 'watch', 'http request', 'tcp in', 'tcp out', 'tcp request', 'udp in', 'udp out',
  'websocket in', 'websocket out', 'websocket-listener', 'websocket-client', 'mqtt in', 'mqtt out', 'mqtt-broker', 'tls-config', 'http proxy',
  'e-mail', 'e-mail in',
];

const allowCode = (env = process.env) => env.NODERED_ALLOW_CODE === '1';

/** nodesExcludes für settings.js */
const nodesExcludes = (env = process.env) => (allowCode(env) ? [] : [...CODE_NODES]);

/** Geheimnisse einmal lesen und aus der Umgebung entfernen; gibt die gelesenen Werte zurück */
function takeSecrets(env = process.env) {
  const out = { credentialSecret: env.NODERED_CREDENTIAL_SECRET, emergencyPassword: env.NODERED_ADMIN_PASSWORD };
  delete env.NODERED_CREDENTIAL_SECRET;
  delete env.NODERED_ADMIN_PASSWORD;
  return out;
}

/**
 * Gespeicherte Abläufe, die ausgeblendete Bausteine benutzen: Typ → Anzahl (und Namen der betroffenen Abläufe).
 * Solche Abläufe laufen im Standard nicht mehr – das soll beim Start sichtbar sein, nicht erst durch einen stillen Ausfall.
 */
function excludedUsage(flows, env = process.env) {
  if (allowCode(env) || !Array.isArray(flows)) return { total: 0, types: {}, tabs: [] };
  const excluded = new Set(CODE_TYPES);
  const tabName = new Map(flows.filter((n) => n && n.type === 'tab').map((t) => [t.id, t.label || t.id]));
  const types = {};
  const tabs = new Set();
  let total = 0;
  for (const n of flows) {
    if (!n || !excluded.has(n.type)) continue;
    total++;
    types[n.type] = (types[n.type] || 0) + 1;
    if (n.z) tabs.add(tabName.get(n.z) || n.z);
  }
  return { total, types, tabs: [...tabs] };
}

/** Warntext für das Protokoll; null, wenn nichts betroffen ist */
function excludedUsageMessage(usage) {
  if (!usage.total) return null;
  const list = Object.entries(usage.types).map(([t, n]) => `${t} ×${n}`).join(', ');
  return (
    `Gespeicherte Abläufe nutzen Bausteine, die im Prozess-Editor ohne Programmierung fehlen (${list}; Ablauf/Abläufe: ${usage.tabs.join(', ') || '–'}). ` +
    'Diese Bausteine laufen nicht mehr. Entweder die Abläufe ohne sie umbauen (change/switch/template und Kraken-Bausteine) oder ' +
    'NODERED_ALLOW_CODE=1 in .env setzen (dann bearbeiten nur noch Administratoren, siehe docs/betrieb.md).'
  );
}


/**
 * Zugangsdaten aus der Beispieldatei oder zu kurz: In Produktion startet Node-RED damit nicht (gleiche Regel wie die API,
 * apps/api/src/core/weak.ts). Mit ALLOW_WEAK_SECRETS=1 lässt es sich für einen Test ausdrücklich abschalten.
 */
const PLACEHOLDER = /bitte-?aendern|bitte-?ändern|change-?me|changeit|dev-secret|admin-?1234|admin-?123\b|^(password|passwort|erp|admin|root|test|secret|geheim|kraken)\d*$/i;
function weakSecretProblem(value, min) {
  const v = value || '';
  if (!v) return 'ist leer';
  if (PLACEHOLDER.test(v)) return 'ist der Beispielwert aus .env.example (oder ein bekanntes Standardpasswort)';
  if (v.length < min) return `ist zu kurz (mindestens ${min} Zeichen)`;
  if (new Set(v).size < 5) return 'besteht fast nur aus gleichen Zeichen';
  return null;
}
/**
 * Probleme der Umgebung, nur in Produktion. `errors` brechen den Start ab, `warnings` stehen nur im Protokoll:
 * Das Schlüsselwort für gespeicherte Zugangsdaten (NODERED_CREDENTIAL_SECRET) lässt sich bei laufendem Betrieb nicht einfach
 * wechseln (die gespeicherten Zugangsdaten wären danach unlesbar) – dort bricht Node-RED nur beim ersten Start ab (`existing` = false).
 */
function secretProblems(env, existing) {
  if (env.NODE_ENV !== 'production') return { errors: [], warnings: [] };
  const errors = [];
  const warnings = [];
  const p = weakSecretProblem(env.NODERED_CREDENTIAL_SECRET, 32);
  if (p) (existing ? warnings : errors).push(`NODERED_CREDENTIAL_SECRET ${p}`);
  if (env.NODERED_ADMIN_PASSWORD) {
    const q = weakSecretProblem(env.NODERED_ADMIN_PASSWORD, 12);
    if (q) errors.push(`NODERED_ADMIN_PASSWORD ${q}`);
  }
  return { errors, warnings };
}

module.exports = { weakSecretProblem, secretProblems, CODE_NODES, CODE_TYPES, allowCode, nodesExcludes, takeSecrets, excludedUsage, excludedUsageMessage };
