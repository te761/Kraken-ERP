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
 *   „prozesse.edit“ (Rolle „Prozessverantwortliche“) oder Administrator → bearbeiten und übernehmen
 *   „prozesse.view“ → nur ansehen
 * Notzugang ohne Kraken: NODERED_ADMIN_USER / NODERED_ADMIN_PASSWORD (optional).
 */
const { createAuth } = require('./auth');
const adminAuth = createAuth({
  krakenUrl: process.env.KRAKEN_URL,
  emergencyUser: process.env.NODERED_ADMIN_USER,
  emergencyPassword: process.env.NODERED_ADMIN_PASSWORD,
  bcrypt,
});

module.exports = {
  uiPort: Number(process.env.PORT || 1880),
  httpAdminRoot: '/prozesse',
  // eigene HTTP-Endpunkte aus Flows (z. B. Webhooks) unter /prozesse/hook/…
  httpNodeRoot: '/prozesse/hook',
  flowFile: 'flows.json',
  flowFilePretty: true,
  credentialSecret: need('NODERED_CREDENTIAL_SECRET'),

  adminAuth,

  // Kontext (z. B. der Lesestand der Kraken-Ereignisse) überlebt Neustarts
  contextStorage: {
    default: { module: 'localfilesystem', config: { flushInterval: 5 } },
    memory: { module: 'memory' },
  },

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
