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
const { CODE_NODES, allowCode, nodesExcludes, takeSecrets } = createRequire(import.meta.url)(path.join(NR, 'hardening.js'));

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

/** Baustein-Typen, die zu den ausgeblendeten Dateien/Paketen gehören */
const EXCLUDED_TYPES = new Set([
  'function', 'exec', 'file', 'file in', 'watch', 'http request', 'tcp in', 'tcp out', 'tcp request', 'udp in', 'udp out',
  'websocket in', 'websocket out', 'websocket-listener', 'websocket-client', 'mqtt in', 'mqtt out', 'mqtt-broker', 'tls-config', 'http proxy',
  'e-mail', 'e-mail in',
]);

test('Mitgelieferte Abläufe brauchen keinen der ausgeblendeten Bausteine', () => {
  const dir = path.join(NR, 'node-red-contrib-kraken', 'examples');
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  assert.ok(files.length >= 19);
  const used = new Set();
  for (const f of files) for (const n of JSON.parse(readFileSync(path.join(dir, f), 'utf8'))) if (EXCLUDED_TYPES.has(n.type)) used.add(`${n.type} in ${f}`);
  assert.deepEqual([...used], [], 'ein mitgelieferter Ablauf würde im Standard ohne seinen Baustein dastehen');
});
