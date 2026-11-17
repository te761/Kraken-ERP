/**
 * docker-compose.yml: der Prozess-Editor (Node-RED) erlaubt Befehle im Container und darf die Datenbank nicht erreichen.
 * Ohne Datenbank und ohne Docker: die Datei wird nur gelesen.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const text = readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'docker-compose.yml'), 'utf8').replace(/^\s*#.*$/gm, '');
const servicesPart = text.slice(text.indexOf('\nservices:'), text.indexOf('\nvolumes:'));
const services = Object.fromEntries([...servicesPart.matchAll(/^  ([a-z]+):\n((?:    .*\n|\n)*)/gm)].map((m) => [m[1], m[2]]));
const nets = (name) => (/networks: \[([^\]]*)\]/.exec(services[name])?.[1] ?? '').split(',').map((s) => s.trim()).filter(Boolean);

test('Netze: Datenbank nur im internen Netz, Prozess-Editor erreicht sie nicht', () => {
  assert.deepEqual(Object.keys(services).sort(), ['api', 'db', 'gotenberg', 'nodered', 'web']);
  assert.match(text, /\n  back:\n    internal: true/, 'das Netz zur Datenbank hat keinen Zugang nach außen');
  assert.deepEqual(nets('db'), ['back']);
  assert.deepEqual(nets('api').sort(), ['back', 'front']);
  for (const s of ['nodered', 'web', 'gotenberg']) assert.deepEqual(nets(s), ['front'], `${s} nur im Netz „front“`);
});

test('Prozess-Editor: keine Linux-Rechte, kein Rechtegewinn, begrenzte Prozesse, kein veröffentlichter Port', () => {
  const n = services.nodered;
  assert.match(n, /cap_drop: \[ALL\]/);
  assert.match(n, /no-new-privileges:true/);
  assert.match(n, /pids_limit: \d+/);
  assert.ok(!/^    ports:/m.test(n), 'Node-RED ist nur über den Web-Container (/prozesse/) erreichbar');
});
