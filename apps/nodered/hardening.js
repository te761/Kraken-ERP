/**
 * Prozess-Editor ohne Programmierung (Standard). Die Function-Bausteine von Node-RED sind keine Sicherheitsgrenze: wer Abläufe
 * bearbeitet, kann damit Befehle im Container ausführen. Deshalb sind im Standard alle Bausteine ausgeblendet, die Code ausführen,
 * Dateien lesen/schreiben oder beliebige Verbindungen aufbauen – die mitgelieferten Abläufe brauchen keinen davon (change, switch,
 * template, Kraken-Bausteine, http in/response). `NODERED_ALLOW_CODE=1` stellt sie wieder bereit; das Recht „Prozesse bearbeiten“
 * ist dann einem Serverzugang gleichzusetzen.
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

module.exports = { CODE_NODES, allowCode, nodesExcludes, takeSecrets };
