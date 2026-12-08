/**
 * Freigabe öffentlicher Webhooks im Prozess-Editor (Issue #8) – ohne Node-RED: apps/nodered/node-red-contrib-kraken/plugins/webhooks-core.js.
 * Im echten Node-RED geprüft in nodered.test.mjs (403 vor der Freigabe, Antwort danach).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const { createGuard, scan } = createRequire(import.meta.url)(path.join(import.meta.dirname, '..', '..', 'nodered', 'node-red-contrib-kraken', 'plugins', 'webhooks-core.js'));

const flows = (extra = {}) => [
  { id: 't1', type: 'tab', label: 'Website' },
  { id: 'in', type: 'http in', z: 't1', url: 'anfrage', method: 'post', wires: [['ch']], x: 10, y: 10 },
  { id: 'ch', type: 'change', z: 't1', rules: [{ t: 'set', p: 'payload', to: 'a' }], wires: [['lo']], x: 20, y: 10, ...extra },
  { id: 'lo', type: 'link out', z: 't1', mode: 'link', links: ['li'], wires: [] },
  { id: 't2', type: 'tab', label: 'Anderer' },
  { id: 'li', type: 'link in', z: 't2', wires: [['out']] },
  { id: 'out', type: 'http response', z: 't2', wires: [] },
  { id: 'other', type: 'inject', z: 't2', wires: [[]] },
];
const quiet = { warn() {}, error() {} };

test('Scan: Webhooks mit Ablauf, Abläufe mit Anzahl; Lage im Editor zählt nicht als Änderung', () => {
  const a = scan(flows());
  assert.deepEqual(a.hooks.map((h) => [h.method, h.url, h.flow]), [['post', '/anfrage', 'Website']]);
  assert.deepEqual(a.tabs.map((t) => [t.label, t.nodes, t.webhooks]), [['Website', 3, 1], ['Anderer', 3, 0]]);
  assert.equal(scan(flows({ x: 500, y: 300 })).hooks[0].fingerprint, a.hooks[0].fingerprint);
  // Änderung hinter dem Endpunkt, auch über einen Link in einen anderen Ablauf
  assert.notEqual(scan(flows({ rules: [{ t: 'set', p: 'payload', to: 'b' }] })).hooks[0].fingerprint, a.hooks[0].fingerprint);
  const viaLink = flows().map((n) => (n.id === 'out' ? { ...n, statusCode: '500' } : n));
  assert.notEqual(scan(viaLink).hooks[0].fingerprint, a.hooks[0].fingerprint);
  // Unverbundenes ändert nichts
  const unrelated = flows().map((n) => (n.id === 'other' ? { ...n, repeat: '5' } : n));
  assert.equal(scan(unrelated).hooks[0].fingerprint, a.hooks[0].fingerprint);
});

test('Freigabe: neu = wartet, nach Freigabe erlaubt, nach Änderung erneut nötig; Update übernimmt Vorhandenes', () => {
  // erster Start nach dem Update mit vorhandenem Webhook: gilt als freigegeben
  const dir = mkdtempSync(path.join(tmpdir(), 'kr-hooks-'));
  let warned = '';
  const g = createGuard({ dir, log: { warn: (m) => (warned += m) } });
  assert.deepEqual(g.onFlows(flows()), []);
  assert.match(warned, /vorhandenen gelten als freigegeben/);
  assert.ok(g.allowed('in'));
  assert.equal(JSON.parse(readFileSync(g.file, 'utf8')).approved.in.by, 'bestehend beim Update');

  // neuer Webhook nach dem Update
  const more = [...flows(), { id: 'in2', type: 'http in', z: 't2', url: '/neu', method: 'get', wires: [['out']] }];
  const waiting = g.onFlows(more);
  assert.deepEqual(waiting.map((h) => h.url), ['/neu']);
  assert.ok(!g.allowed('in2'));
  assert.equal(g.list().webhooks.find((h) => h.id === 'in2').state, 'pending');
  assert.ok(g.approve('in2', 'chef@x'));
  assert.ok(g.allowed('in2'));
  assert.equal(g.list().webhooks.find((h) => h.id === 'in2').approvedBy, 'chef@x');
  assert.equal(g.approve('gibtsnicht', 'chef@x'), false);

  // Adresse geändert → neu freigeben
  g.onFlows(more.map((n) => (n.id === 'in2' ? { ...n, url: '/anders' } : n)));
  assert.ok(!g.allowed('in2'));
  assert.equal(g.list().webhooks.find((h) => h.id === 'in2').state, 'changed');
  // Ablauf hinter einem freigegebenen Webhook geändert → ebenso
  g.onFlows(flows({ rules: [{ t: 'set', p: 'payload', to: 'ganz anders' }] }));
  assert.ok(!g.allowed('in'));
  g.approve('in', 'chef@x');
  assert.ok(g.allowed('in'));
  g.revoke('in');
  assert.ok(!g.allowed('in'));

  // letzte Änderung
  g.recordChange('anna@x');
  assert.equal(g.list().lastChange.by, 'anna@x');

  // neu geladen (Neustart): Freigaben bleiben
  const g2 = createGuard({ dir, log: quiet });
  g2.onFlows(more);
  assert.ok(g2.allowed('in2'), 'Freigabe von /neu gilt wieder, sobald der Ablauf wieder so aussieht');
  assert.equal(g2.list().lastChange.by, 'anna@x');
});

test('Neue Installation: keine Datei, keine Webhooks → später angelegte warten auf Freigabe', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'kr-hooks-'));
  const g = createGuard({ dir, log: quiet });
  g.onFlows([]);
  assert.ok(existsSync(g.file));
  assert.equal(g.onFlows(flows()).length, 1);
  assert.ok(!g.allowed('in'));
  // kaputte Datei: nichts gilt als freigegeben
  const dir2 = mkdtempSync(path.join(tmpdir(), 'kr-hooks-'));
  require_write(path.join(dir2, 'kraken-webhooks.json'), '{kaputt');
  const g3 = createGuard({ dir: dir2, log: quiet });
  g3.onFlows(flows());
  assert.ok(!g3.allowed('in'));
});

function require_write(f, s) {
  createRequire(import.meta.url)('node:fs').writeFileSync(f, s);
}
