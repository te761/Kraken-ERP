/**
 * Anmeldung am Prozess-Editor (apps/nodered/auth.js) – ohne Node-RED und ohne Kraken: Kraken und Uhr sind Ersatz.
 * Vorher: Rechte wurden bei der Anmeldung gemerkt und galten bis zum Ablauf der Sitzung (8 Stunden), auch nach Deaktivierung des Kontos.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';

const { createAuth, permissionsOf } = createRequire(import.meta.url)(path.join(import.meta.dirname, '..', '..', 'nodered', 'auth.js'));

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
  assert.equal(permissionsOf(['prozesse.edit']), '*');
  assert.equal(permissionsOf(['prozesse.view']), 'read');
  assert.equal(permissionsOf(['partner.read']), null);
  assert.equal(permissionsOf(undefined), null);
});

test('Anmeldung: Name wird normalisiert, falsches Passwort und Konto ohne Prozess-Recht abgewiesen', async () => {
  const w = world();
  w.accounts['bob@x'] = { pw: 'pw', permissions: ['partner.read'], active: true };
  const a = w.auth();
  const u = await a.authenticate('  Anna@X ', 'pw');
  assert.deepEqual(u, { username: 'anna@x', permissions: '*' }, 'Node-RED sieht nur Name und Rechte (ein „token“-Feld würde es als eigenes Zugriffstoken verwenden)');
  w.t += 61_000;
  assert.deepEqual(await a.users('anna@x'), { username: 'anna@x', permissions: '*' });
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
