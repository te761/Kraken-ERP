/**
 * Anmeldung am Prozess-Editor (Node-RED) mit dem Kraken-Konto.
 * Eigene Datei, damit sie ohne Node-RED geprüft werden kann (apps/api/test/nodered-auth.test.mjs).
 *
 * Rechte im Editor (Issue #8):
 *   Administrator („*“ in Kraken)  → alles, auch Webhooks freigeben (Recht „kraken.webhooks.approve“, siehe node-red-contrib-kraken/plugins)
 *   „prozesse.edit“                → Abläufe bearbeiten und übernehmen, aber keine Webhooks freigeben (['read', 'write']).
 *                                    Mit NODERED_ALLOW_CODE=1 nur noch ansehen: mit Code-Bausteinen entspricht Bearbeiten einem
 *                                    Serverzugang (Befehle im Container) – das bleibt Administratoren vorbehalten.
 *   „prozesse.view“                → nur ansehen
 *
 * Zwei-Faktor-Anmeldung: Wer sie in Kraken eingerichtet hat, gibt im Passwortfeld das Passwort und direkt dahinter den
 * sechsstelligen Code aus der App ein (z. B. „Geheim!2024 123456“; das Leerzeichen ist erlaubt, aber nicht nötig).
 *
 * Sitzungen werden regelmäßig bei Kraken nachgeprüft (`/api/auth/me` mit dem Token der Anmeldung): wird das Konto deaktiviert oder
 * verliert es das Recht, endet der Zugang nach spätestens `recheckMs` – nicht erst nach Ablauf der Sitzung (8 Stunden).
 */
'use strict';

/** bearbeiten ohne Freigaben: alle Rechte der Form „….read“/„….write“ von Node-RED, nicht aber „kraken.webhooks.approve“ */
const EDIT = Object.freeze(['read', 'write']);

const permissionsOf = (list, allowCode = false) => {
  const perms = new Set(list || []);
  if (perms.has('*')) return '*';
  if (perms.has('prozesse.edit') && !allowCode) return EDIT;
  return perms.has('prozesse.edit') || perms.has('prozesse.view') ? 'read' : null;
};

function createAuth({ krakenUrl, emergencyUser, emergencyPassword, bcrypt, allowCode = false, fetchImpl = fetch, now = Date.now, recheckMs = 60_000, log = console }) {
  const base = String(krakenUrl || 'http://api:3000').replace(/\/+$/, '');
  /** Benutzername → { username, permissions, token, checkedAt } */
  const known = new Map();
  const pending = new Map();
  const emergency =
    emergencyUser && emergencyPassword && bcrypt ? { username: emergencyUser, hash: bcrypt.hashSync(emergencyPassword, 10) } : null;

  async function krakenLogin(username, password) {
    const res = await fetchImpl(base + '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // zweiter Faktor: Node-RED hat nur ein Passwortfeld – Kraken liest den Code aus den letzten sechs Ziffern
      body: JSON.stringify({ login: username, password, codeInPassword: true }),
    });
    if (!res.ok) return null;
    const { token, user } = await res.json();
    const permissions = permissionsOf(user && user.permissions, allowCode);
    if (!permissions || !token) return null;
    return { username: user.login, permissions, token, checkedAt: now() };
  }

  /** Konto bei Kraken nachprüfen: 'ok' (ggf. neue Rechte), 'gone' (deaktiviert/Recht entzogen) oder 'unknown' (Kraken nicht erreichbar) */
  async function recheck(entry) {
    try {
      const res = await fetchImpl(base + '/api/auth/me', { headers: { authorization: 'Bearer ' + entry.token } });
      if (res.status === 401 || res.status === 403) return { state: 'gone' };
      if (!res.ok) return { state: 'unknown' };
      const me = await res.json();
      const permissions = permissionsOf(me.permissions, allowCode);
      return permissions ? { state: 'ok', permissions } : { state: 'gone' };
    } catch (err) {
      log.warn('Kraken nicht erreichbar (Sitzung nachprüfen):', err.message);
      return { state: 'unknown' };
    }
  }

  // Node-RED darf nur Name und Rechte sehen: ein Feld „token“ am Benutzer behandelt es als eigenes Zugriffstoken und umgeht die eigene Verwaltung
  const visible = (e) => ({ username: e.username, permissions: e.permissions });

  return {
    known,
    type: 'credentials',
    // nach 8 Stunden neu anmelden; Rechteentzug wirkt schon nach `recheckMs` (siehe users)
    sessionExpiryTime: 8 * 3600,
    async users(username) {
      if (emergency && username === emergency.username) return { username, permissions: '*' };
      const entry = known.get(username);
      if (!entry) return null;
      if (now() - entry.checkedAt < recheckMs) return visible(entry);
      // gleichzeitige Anfragen des Editors teilen sich eine Nachprüfung
      if (!pending.has(username)) {
        pending.set(
          username,
          recheck(entry).then((r) => {
            pending.delete(username);
            if (r.state === 'gone') {
              known.delete(username);
              return null;
            }
            // Kraken gerade nicht erreichbar (z. B. Neustart beim Update): Sitzung bleibt, nächste Anfrage prüft erneut
            if (r.state === 'ok') entry.permissions = r.permissions;
            if (r.state === 'ok') entry.checkedAt = now();
            return visible(entry);
          }),
        );
      }
      return pending.get(username);
    },
    async authenticate(username, password) {
      if (emergency && username === emergency.username) {
        return bcrypt.compareSync(password, emergency.hash) ? { username, permissions: '*' } : null;
      }
      try {
        const u = await krakenLogin(String(username || '').trim().toLowerCase(), password);
        if (u) known.set(u.username, u);
        return u && visible(u);
      } catch (err) {
        log.warn('Kraken-Anmeldung nicht erreichbar:', err.message);
        return null;
      }
    },
  };
}

module.exports = { createAuth, permissionsOf, EDIT };
