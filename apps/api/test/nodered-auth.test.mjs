/**
 * Anmeldung am Prozess-Editor (apps/nodered/auth.js) – ohne Node-RED und ohne Kraken: Kraken und Uhr sind Ersatz.
 * Vorher: Rechte wurden bei der Anmeldung gemerkt und galten bis zum Ablauf der Sitzung (8 Stunden), auch nach Deaktivierung des Kontos.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';

const { createAuth, permissionsOf, EDIT } = createRequire(import.meta.url)(path.join(import.meta.dirname, '..', '..', 'nodered', 'auth.js'));

function world() {
  const w = { t: 1_000_000, calls: { login: 0, me: 0 }, accounts: { 'anna@x': { pw: 'pw', permissions: ['prozesse.edit'], active: true } }, down: false };
  const json = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
  w.fetch = async (url, init = {}) => {
    if (w.down) throw new Error('ECONNREFUSED');
    if (url.endsWith('/api/auth/login')) {
      w.calls.login++;
      const { login, password } = JSON.parse(init.body);
      const a = w.accounts[login];
      return a && a.active && a.pw === password ? json(200, { token: 'tok-' + login, user: { login, permissions: a.permissions } }) : json(401, {});
    }
    if (url.endsWith('/api/auth/me')) {
      w.calls.me++;
      const login = String(init.headers.authorization).replace('Bearer tok-', '');
      const a = w.accounts[login];
      return a && a.active ? json(200, { login, permissions: a.permissions }) : json(401, {});
    }
    return json(404, {});
  };
  w.auth = (extra = {}) => createAuth({ krakenUrl: 'http://kraken', fetchImpl: w.fetch, now: () => w.t, log: { warn() {} }, ...extra });
  return w;
}

test('Rechte aus Kraken: bearbeiten, ansehen, sonst kein Zugang', () => {
  assert.equal(permissionsOf(['*']), '*');
  assert.deepEqual(permissionsOf(['prozesse.edit']), ['read', 'write'], 'bearbeiten, aber keine Webhooks freigeben');
  assert.equal(permissionsOf(['prozesse.edit'], true), 'read', 'mit Code-Bausteinen nur ansehen – Bearbeiten wäre ein Serverzugang');
  assert.equal(permissionsOf(['*'], true), '*');
  assert.equal(permissionsOf(['prozesse.view']), 'read');
  assert.equal(permissionsOf(['partner.read']), null);
  assert.equal(permissionsOf(undefined), null);
});

test('Anmeldung: Name wird normalisiert, falsches Passwort und Konto ohne Prozess-Recht abgewiesen', async () => {
  const w = world();
  w.accounts['bob@x'] = { pw: 'pw', permissions: ['partner.read'], active: true };
  const a = w.auth();
  const u = await a.authenticate('  Anna@X ', 'pw');
  assert.deepEqual(u, { username: 'anna@x', permissions: EDIT }, 'Node-RED sieht nur Name und Rechte (ein „token“-Feld würde es als eigenes Zugriffstoken verwenden)');
  w.t += 61_000;
  assert.deepEqual(await a.users('anna@x'), { username: 'anna@x', permissions: EDIT });
  assert.equal(await a.authenticate('anna@x', 'falsch'), null);
  assert.equal(await a.authenticate('bob@x', 'pw'), null);
});

test('Sitzung: wird bis zur Nachprüfung zugelassen, dann bei Kraken geprüft', async () => {
  const w = world();
  const a = w.auth();
  await a.authenticate('anna@x', 'pw');
  w.t += 30_000;
  assert.equal((await a.users('anna@x')).username, 'anna@x');
  assert.equal(w.calls.me, 0, 'innerhalb von 60 s keine Nachfrage');
  w.t += 31_000;
  assert.ok(await a.users('anna@x'));
  assert.equal(w.calls.me, 1);
  assert.ok(await a.users('anna@x'));
  assert.equal(w.calls.me, 1, 'danach wieder gemerkt');
});

test('Konto deaktiviert: Zugang endet bei der nächsten Nachprüfung (vorher erst nach 8 Stunden)', async () => {
  const w = world();
  const a = w.auth();
  await a.authenticate('anna@x', 'pw');
  w.accounts['anna@x'].active = false;
  w.t += 61_000;
  assert.equal(await a.users('anna@x'), null);
  assert.equal(a.known.has('anna@x'), false);
  assert.equal(await a.authenticate('anna@x', 'pw'), null, 'neuer Login ebenfalls abgewiesen');
});

test('Recht entzogen oder herabgestuft: wirkt nach der Nachprüfung', async () => {
  const w = world();
  const a = w.auth();
  await a.authenticate('anna@x', 'pw');
  w.accounts['anna@x'].permissions = ['prozesse.view'];
  w.t += 61_000;
  assert.equal((await a.users('anna@x')).permissions, 'read', 'vom Bearbeiten zum Ansehen');
  w.accounts['anna@x'].permissions = ['partner.read'];
  w.t += 61_000;
  assert.equal(await a.users('anna@x'), null, 'ohne Prozess-Recht: kein Zugang');
});

test('Kraken nicht erreichbar (z. B. Update): Sitzung bleibt, wird bei der nächsten Anfrage erneut geprüft', async () => {
  const w = world();
  const a = w.auth();
  await a.authenticate('anna@x', 'pw');
  w.down = true;
  w.t += 61_000;
  assert.ok(await a.users('anna@x'), 'nicht mitten im Bearbeiten ausgesperrt');
  w.accounts['anna@x'].active = false;
  w.down = false;
  assert.equal(await a.users('anna@x'), null, 'sobald Kraken wieder antwortet, gilt der Entzug');
});

test('Gleichzeitige Anfragen des Editors teilen sich eine Nachprüfung', async () => {
  const w = world();
  const a = w.auth();
  await a.authenticate('anna@x', 'pw');
  w.t += 61_000;
  const r = await Promise.all(Array.from({ length: 20 }, () => a.users('anna@x')));
  assert.ok(r.every(Boolean));
  assert.equal(w.calls.me, 1);
});

test('Notfall-Konto bleibt unabhängig von Kraken', async () => {
  const w = world();
  w.down = true;
  const bcrypt = { hashSync: (p) => 'h:' + p, compareSync: (p, h) => h === 'h:' + p };
  const a = w.auth({ emergencyUser: 'notfall', emergencyPassword: 'geheim', bcrypt });
  assert.equal((await a.authenticate('notfall', 'geheim')).permissions, '*');
  assert.equal(await a.authenticate('notfall', 'falsch'), null);
  w.t += 10 * 3600_000;
  assert.equal((await a.users('notfall')).permissions, '*');
  assert.equal(w.calls.me, 0);
  assert.equal(await a.users('unbekannt'), null);
});

test('Mit NODERED_ALLOW_CODE=1 bearbeiten nur Administratoren; Node-RED prüft „Webhooks freigeben“ nur für sie (Issue #8)', async () => {
  const { hasPermission } = createRequire(import.meta.url)(path.join(import.meta.dirname, '..', '..', 'nodered', 'node_modules', '@node-red', 'editor-api', 'lib', 'auth', 'permissions.js'));
  const w = world();
  w.accounts['chef@x'] = { pw: 'pw', permissions: ['*'], active: true };
  const a = w.auth({ allowCode: true });
  assert.deepEqual(await a.authenticate('anna@x', 'pw'), { username: 'anna@x', permissions: 'read' });
  assert.deepEqual(await a.authenticate('chef@x', 'pw'), { username: 'chef@x', permissions: '*' });
  // Nachprüfung nutzt dieselbe Regel
  w.t += 61_000;
  assert.equal((await a.users('anna@x')).permissions, 'read');
  // Rechte so, wie Node-RED sie prüft
  for (const p of ['flows.write', 'nodes.write', 'flows.read', 'context.write', 'inject.write']) assert.ok(hasPermission(EDIT, p), p);
  assert.ok(!hasPermission(EDIT, 'kraken.webhooks.approve'));
  assert.ok(hasPermission('*', 'kraken.webhooks.approve'));
  assert.ok(!hasPermission('read', 'flows.write'));
});

test('Zwei-Faktor: Code hinter dem Passwort wird an Kraken weitergereicht, ohne Code kein Zugang', async () => {
  const w = world();
  const bodies = [];
  const base = w.fetch;
  // Kraken-Ersatz mit zweitem Faktor: richtiges Passwort ohne Code → { twoFactor: 'code' } (200, aber kein Token)
  w.fetch = async (url, init = {}) => {
    if (url.endsWith('/api/auth/login')) {
      const b = JSON.parse(init.body);
      bodies.push(b);
      if (b.login === 'anna@x') {
        const ok = b.codeInPassword && b.password === 'pw 123456';
        return { status: 200, ok: true, json: async () => (ok ? { token: 'tok-anna@x', user: { login: 'anna@x', permissions: ['prozesse.view'] } } : { twoFactor: 'code' }) };
      }
    }
    return base(url, init);
  };
  const a = w.auth();
  assert.equal(await a.authenticate('anna@x', 'pw'), null, 'ohne Code kein Zugang (keine Ausnahme)');
  assert.deepEqual(await a.authenticate('anna@x', 'pw 123456'), { username: 'anna@x', permissions: 'read' });
  assert.ok(bodies.every((b) => b.codeInPassword === true), 'Kraken trennt den Code ab – nur wenn das Konto einen zweiten Faktor hat');
});
