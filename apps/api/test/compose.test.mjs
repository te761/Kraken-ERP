/**
 * docker-compose.yml: Netze und Härtung der Dienste. Nur die API erreicht die Datenbank.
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

test('Netze: Datenbank nur im internen Netz, das Web erreicht sie nicht', () => {
  assert.deepEqual(Object.keys(services).sort(), ['api', 'db', 'gotenberg', 'web']);
  assert.match(text, /\n  back:\n    internal: true/, 'das Netz zur Datenbank hat keinen Zugang nach außen');
  assert.deepEqual(nets('db'), ['back']);
  assert.deepEqual(nets('api').sort(), ['back', 'docconv', 'front']);
  assert.deepEqual(nets('web'), ['front'], 'web nur im Netz „front“');
});

test('Dokumentenwandlung (Gotenberg): eigenes internes Netz nur mit der API, ohne Linux-Rechte (Issue #11)', () => {
  assert.match(text, /\n  docconv:\n    internal: true/, 'kein Zugang nach außen');
  assert.deepEqual(nets('gotenberg'), ['docconv']);
  for (const s of ['db', 'web']) assert.ok(!nets(s).includes('docconv'), `${s} erreicht die Dokumentenwandlung nicht`);
  assert.match(services.gotenberg, /cap_drop: \[ALL\]/);
  assert.match(services.gotenberg, /no-new-privileges:true/);
});

test('Abbilder auf einen festen Stand gepinnt (Digest), auch in den Dockerfiles (Issue #11)', () => {
  for (const s of ['db', 'gotenberg']) assert.match(services[s], /image: [^\s]+@sha256:[0-9a-f]{64}/, s);
  for (const app of ['api', 'web']) {
    const df = readFileSync(path.join(import.meta.dirname, '..', '..', app, 'Dockerfile'), 'utf8');
    for (const line of df.split('\n').filter((l) => /^FROM /.test(l))) assert.match(line, /^FROM [^\s]+@sha256:[0-9a-f]{64}( AS \w+)?$/, `${app}: ${line}`);
  }
});

test('Kein Prozess-Editor mehr: weder Dienst noch Volume noch Schlüssel (Automatisierungen laufen in der API)', () => {
  const raw = readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'docker-compose.yml'), 'utf8');
  assert.doesNotMatch(raw, /nodered|NODERED/i);
  const env = readFileSync(path.join(import.meta.dirname, '..', '..', '..', '.env.example'), 'utf8');
  assert.doesNotMatch(env, /NODERED/);
});
