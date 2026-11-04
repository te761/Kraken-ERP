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
 * Anmeldung am Editor mit dem Kraken-Konto. Das Recht kommt aus den Kraken-Rollen:
 *   „prozesse.edit“ (Rolle „Prozessverantwortliche“) oder Administrator → bearbeiten und übernehmen
 *   „prozesse.view“ → nur ansehen
 * Notzugang ohne Kraken: NODERED_ADMIN_USER / NODERED_ADMIN_PASSWORD (optional).
 */
const KRAKEN_URL = (process.env.KRAKEN_URL || 'http://api:3000').replace(/\/+$/, '');
const known = new Map();
const emergency =
  process.env.NODERED_ADMIN_PASSWORD && process.env.NODERED_ADMIN_USER
    ? { username: process.env.NODERED_ADMIN_USER, hash: bcrypt.hashSync(process.env.NODERED_ADMIN_PASSWORD, 10) }
    : null;

async function krakenLogin(username, password) {
  const login = await fetch(KRAKEN_URL + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ login: username, password }),
  });
  if (!login.ok) return null;
  const { token, user } = await login.json();
  const perms = new Set(user.permissions || []);
  const permissions = perms.has('*') || perms.has('prozesse.edit') ? '*' : perms.has('prozesse.view') ? 'read' : null;
  if (!permissions || !token) return null;
  return { username: user.login, permissions };
}

const adminAuth = {
  type: 'credentials',
  // nach 8 Stunden neu anmelden – entzogene Rechte wirken spätestens dann
  sessionExpiryTime: 8 * 3600,
  async users(username) {
    if (emergency && username === emergency.username) return { username, permissions: '*' };
    return known.get(username) || null;
  },
  async authenticate(username, password) {
    if (emergency && username === emergency.username) {
      return bcrypt.compareSync(password, emergency.hash) ? { username, permissions: '*' } : null;
    }
    try {
      const u = await krakenLogin(String(username || '').trim().toLowerCase(), password);
      if (u) known.set(u.username, u);
      return u;
    } catch (err) {
      console.warn('Kraken-Anmeldung nicht erreichbar:', err.message);
      return null;
    }
  },
};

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
