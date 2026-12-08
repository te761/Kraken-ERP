/**
 * Node-RED für Kraken. Alle Werte kommen aus der Umgebung (docker-compose.yml / .env).
 *  Anmeldung am Editor mit dem Kraken-Konto (siehe unten); KRAKEN_URL = Adresse der API
 *  NODERED_CREDENTIAL_SECRET – verschlüsselt gespeicherte Zugangsdaten wie den Kraken-API-Schlüssel (Pflicht)
 * Der Editor läuft unter /prozesse/ (über den Web-Container erreichbar).
 */
const path = require('node:path');
const bcrypt = require('bcryptjs');

const need = (name) => {
  const v = process.env[name];
  if (!v) throw new Error(`Umgebungsvariable ${name} fehlt (siehe .env.example)`);
  return v;
};

/**
 * Anmeldung am Editor mit dem Kraken-Konto (Ablauf: auth.js). Das Recht kommt aus den Kraken-Rollen:
 *   Administrator → bearbeiten, übernehmen und öffentliche Webhooks freigeben
 *   „prozesse.edit“ (Rolle „Prozessverantwortliche“) → bearbeiten und übernehmen (mit NODERED_ALLOW_CODE=1 nur ansehen)
 *   „prozesse.view“ → nur ansehen
 * Notzugang ohne Kraken: NODERED_ADMIN_USER / NODERED_ADMIN_PASSWORD (optional).
 */
const { createAuth } = require('./auth');
const { allowCode, excludedUsage, excludedUsageMessage, nodesExcludes, secretProblems, takeSecrets } = require('./hardening');
// Geheimnisse lesen und aus der Umgebung entfernen (sonst gibt sie $env(…) in einem change-Baustein aus) – siehe hardening.js
need('NODERED_CREDENTIAL_SECRET');
{
  // erster Start = es gibt noch keine verschlüsselten Zugangsdaten (flows_cred.json) im Datenverzeichnis
  const at = process.argv.findIndex((a) => a === '--userDir' || a === '-u');
  const dir = at >= 0 ? process.argv[at + 1] : '/data';
  const existing = require('node:fs').existsSync(require('node:path').join(dir, 'flows_cred.json'));
  const { errors, warnings } = secretProblems(process.env, existing);
  if (errors.length && process.env.ALLOW_WEAK_SECRETS !== '1') {
    throw new Error(`Unsichere Zugangsdaten in Produktion – bitte in .env setzen (siehe .env.example):\n- ${errors.join('\n- ')}\n(Nur für einen Test: ALLOW_WEAK_SECRETS=1)`);
  }
  for (const w of [...errors, ...warnings]) console.warn('[Kraken] Schwache Zugangsdaten: ' + w + (existing ? ' (bei laufendem Betrieb nicht erzwungen – Wechsel macht gespeicherte Zugangsdaten unlesbar, bitte planen)' : ''));
}
const secrets = takeSecrets();
// Beim Start: gespeicherte Abläufe mit ausgeblendeten Bausteinen melden (sie würden sonst still ausfallen)
try {
  const argv = process.argv;
  const at = argv.findIndex((a) => a === '--userDir' || a === '-u');
  const userDir = at >= 0 ? argv[at + 1] : '/data';
  const file = path.join(userDir, 'flows.json');
  if (require('node:fs').existsSync(file)) {
    const message = excludedUsageMessage(excludedUsage(JSON.parse(require('node:fs').readFileSync(file, 'utf8'))));
    if (message) console.warn('[Kraken] ' + message);
  }
} catch (err) {
  console.warn('[Kraken] Gespeicherte Abläufe konnten nicht geprüft werden:', err.message);
}
const adminAuth = createAuth({
  krakenUrl: process.env.KRAKEN_URL,
  emergencyUser: process.env.NODERED_ADMIN_USER,
  emergencyPassword: secrets.emergencyPassword,
  bcrypt,
  allowCode: allowCode(),
});

module.exports = {
  uiPort: Number(process.env.PORT || 1880),
  httpAdminRoot: '/prozesse',
  // eigene HTTP-Endpunkte aus Flows (z. B. Webhooks) unter /prozesse/hook/…
  httpNodeRoot: '/prozesse/hook',
  flowFile: 'flows.json',
  flowFilePretty: true,
  credentialSecret: secrets.credentialSecret,

  adminAuth,

  // Kontext (z. B. der Lesestand der Kraken-Ereignisse) überlebt Neustarts
  contextStorage: {
    default: { module: 'localfilesystem', config: { flushInterval: 5 } },
    memory: { module: 'memory' },
  },

  // Ohne Programmierung (Standard): Bausteine mit Code, Dateien und freien Netzverbindungen fehlen (NODERED_ALLOW_CODE=1 stellt sie bereit)
  nodesExcludes: nodesExcludes(),

  // Keine nachinstallierten npm-Module aus Function-Bausteinen und keine Paletten-Installation im Betrieb:
  // was läuft, steht im Image und ist geprüft.
  functionExternalModules: false,
  externalModules: { palette: { allowInstall: false }, modules: { allowInstall: false } },

  logging: { console: { level: 'info', metrics: false, audit: false } },
  diagnostics: { enabled: false },
  telemetry: { enabled: false },
  runtimeState: { enabled: false },

  editorTheme: {
    page: { title: 'Kraken · Prozesse', favicon: path.join(__dirname, 'theme', 'kraken.svg') },
    header: { title: 'Kraken · Prozesse', image: path.join(__dirname, 'theme', 'kraken.svg') },
    login: { image: path.join(__dirname, 'theme', 'kraken.svg') },
    palette: { categories: ['Kraken', 'common', 'function', 'network', 'sequence', 'parser', 'storage', 'social'] },
    projects: { enabled: false },
    tours: false,
    codeEditor: { lib: 'monaco' },
  },
};
