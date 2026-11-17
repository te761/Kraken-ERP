/**
 * Prozess-Editor ohne Programmierung (apps/nodered/hardening.js) – ohne Node-RED.
 * Geprüft wird außerdem, dass die mitgelieferten Abläufe keinen der ausgeblendeten Bausteine brauchen.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const NR = path.join(import.meta.dirname, '..', '..', 'nodered');
const { CODE_NODES, CODE_TYPES, allowCode, nodesExcludes, takeSecrets, excludedUsage, excludedUsageMessage } = createRequire(import.meta.url)(path.join(NR, 'hardening.js'));

test('Standard: Bausteine mit Code, Dateien und freien Netzverbindungen fehlen; NODERED_ALLOW_CODE=1 stellt sie bereit', () => {
  const ex = nodesExcludes({});
  for (const must of ['10-function.js', '90-exec.js', '10-file.js', '21-httprequest.js', '31-tcpin.js', 'node-red-node-email']) assert.ok(ex.includes(must), must);
  assert.equal(allowCode({}), false);
  assert.equal(allowCode({ NODERED_ALLOW_CODE: '0' }), false);
  assert.equal(allowCode({ NODERED_ALLOW_CODE: 'true' }), false, 'nur ausdrücklich „1“');
  assert.deepEqual(nodesExcludes({ NODERED_ALLOW_CODE: '1' }), []);
  assert.notEqual(nodesExcludes({}), CODE_NODES, 'Kopie, nicht die Liste selbst');
});

test('Geheimnisse verschwinden nach dem Lesen aus der Umgebung ($env(…) im change-Baustein gab sie sonst aus)', () => {
  const env = { NODERED_CREDENTIAL_SECRET: 'geheim', NODERED_ADMIN_PASSWORD: 'notfall', KRAKEN_URL: 'http://api:3000', NODERED_ADMIN_USER: 'notfall' };
  assert.deepEqual(takeSecrets(env), { credentialSecret: 'geheim', emergencyPassword: 'notfall' });
  assert.deepEqual(env, { KRAKEN_URL: 'http://api:3000', NODERED_ADMIN_USER: 'notfall' }, 'nur die Geheimnisse sind weg');
  assert.deepEqual(takeSecrets({}), { credentialSecret: undefined, emergencyPassword: undefined });
});

test('Mitgelieferte Abläufe brauchen keinen der ausgeblendeten Bausteine', () => {
  const dir = path.join(NR, 'node-red-contrib-kraken', 'examples');
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  assert.ok(files.length >= 19);
  const used = new Set();
  for (const f of files) for (const n of JSON.parse(readFileSync(path.join(dir, f), 'utf8'))) if (CODE_TYPES.includes(n.type)) used.add(`${n.type} in ${f}`);
  assert.deepEqual([...used], [], 'ein mitgelieferter Ablauf würde im Standard ohne seinen Baustein dastehen');
});

test('Gespeicherte Abläufe mit ausgeblendeten Bausteinen werden beim Start gemeldet (statt still auszufallen)', () => {
  const flows = [
    { id: 't1', type: 'tab', label: 'Wochenplan' }, { id: 't2', type: 'tab', label: 'Anfragen' },
    { id: 'a', type: 'function', z: 't1' }, { id: 'b', type: 'function', z: 't1' }, { id: 'c', type: 'exec', z: 't1' },
    { id: 'd', type: 'change', z: 't1' }, { id: 'e', type: 'http in', z: 't2' }, { id: 'f', type: 'e-mail', z: 't2' },
  ];
  const u = excludedUsage(flows, {});
  assert.deepEqual(u, { total: 4, types: { function: 2, exec: 1, 'e-mail': 1 }, tabs: ['Wochenplan', 'Anfragen'] });
  const m = excludedUsageMessage(u);
  assert.match(m, /function ×2, exec ×1, e-mail ×1/);
  assert.match(m, /Wochenplan, Anfragen/);
  assert.match(m, /NODERED_ALLOW_CODE=1/);
  assert.equal(excludedUsageMessage(excludedUsage([{ id: 'x', type: 'change' }], {})), null, 'nichts betroffen: keine Meldung');
  assert.equal(excludedUsage(flows, { NODERED_ALLOW_CODE: '1' }).total, 0, 'mit ALLOW_CODE nichts zu melden');
  assert.equal(excludedUsage(null, {}).total, 0, 'kaputte oder fehlende Datei stört nicht');
});
