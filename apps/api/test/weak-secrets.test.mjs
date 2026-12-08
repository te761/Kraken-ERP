/**
 * Beispielwerte und zu kurze Zugangsdaten werden in Produktion nicht angenommen (Issue #6) – API, Seed-Regel und Node-RED.
 * Ohne Datenbank: die Prüfung läuft beim Laden der Konfiguration bzw. von settings.js.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { weakSecretProblem, passwordOfUrl, productionSecretProblems } = require('../dist/core/weak.js');
const nr = require('../../nodered/hardening.js');

const GOOD = {
  JWT_SECRET: 'Xk9mQ2vLp7nR4tYw8Bc3Zd6Hf1Ja5Ue0',
  SECRET_KEY: 'Qa4Ws8Ed2Rf6Tg0Yh3Uj7Ik1Ol5Pm9Nb',
  DATABASE_URL: 'postgres://erp:Rt7%24kLm92xQv@db:5432/erp',
};

test('Beispielwerte, kurze und eintönige Werte sind unsicher, echte nicht', () => {
  for (const bad of ['bitte-aendern', 'bitte-aendern-mindestens-32-zeichen-lang', 'admin1234', 'Admin1234', 'changeme', 'dev-secret-bitte-in-produktion-aendern', 'password', 'erp', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'kurz']) {
    assert.ok(weakSecretProblem(bad, 12), bad);
  }
  assert.equal(weakSecretProblem('', 12), 'ist leer');
  assert.equal(weakSecretProblem('Xk9mQ2vLp7nR', 12), null);
  assert.equal(weakSecretProblem('Mein-Firmenname-2026-lang', 12), null, 'keine falschen Treffer bei Wörtern im Passwort');
});

test('Datenbank-Passwort wird aus der URL gelesen (auch mit Sonderzeichen)', () => {
  assert.equal(passwordOfUrl('postgres://erp:Rt7%24kLm92xQv@db:5432/erp'), 'Rt7$kLm92xQv');
  assert.equal(passwordOfUrl('postgres://erp@db/erp'), null);
});

test('Produktion: gute Werte bestehen, Beispielwerte aus .env.example fallen auf (JWT bei jedem Start, Rest beim ersten Start)', () => {
  assert.deepEqual(productionSecretProblems(GOOD), { jwt: [], stored: [] });
  const example = productionSecretProblems({
    JWT_SECRET: 'bitte-aendern-mindestens-32-zeichen-lang',
    DATABASE_URL: 'postgres://erp:bitte-aendern@db:5432/erp',
    SECRET_KEY: '',
  });
  assert.equal(example.jwt.length, 1);
  assert.match(example.jwt[0], /JWT_SECRET/);
  assert.equal(example.stored.length, 2, 'leerer SECRET_KEY fällt beim ersten Start auf (sonst hinge er am JWT_SECRET)');
  assert.match(example.stored[0], /SECRET_KEY ist leer/);
  assert.match(example.stored[1], /POSTGRES_PASSWORD/);
  assert.ok(productionSecretProblems({ ...GOOD, SECRET_KEY: 'zu-kurz' }).stored.some((p) => p.startsWith('SECRET_KEY')), 'gesetzter Schlüssel wird geprüft');
});

const load = (env) =>
  spawnSync(process.execPath, ['-e', "require('./dist/config.js')"], { cwd: new URL('..', import.meta.url).pathname, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });

test('Start in Produktion mit Beispiel-JWT_SECRET bricht ab – mit klarer Meldung; mit guten Werten oder ALLOW_WEAK_SECRETS nicht', () => {
  const bad = load({ NODE_ENV: 'production', JWT_SECRET: 'bitte-aendern-mindestens-32-zeichen-lang', DATABASE_URL: 'postgres://erp:Rt7%24kLm92xQv@db/erp' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /Unsichere Zugangsdaten in Produktion/);
  assert.match(bad.stderr, /JWT_SECRET/);
  assert.equal(load({ NODE_ENV: 'production', ...GOOD }).status, 0);
  // Datenbank-Passwort und Schlüssel bricht erst der Seed beim ersten Start ab; laufende Installationen werden nicht ausgesperrt
  assert.equal(load({ NODE_ENV: 'production', ...GOOD, DATABASE_URL: 'postgres://erp:bitte-aendern@db/erp' }).status, 0);
  const allowed = load({ NODE_ENV: 'production', JWT_SECRET: 'bitte-aendern-mindestens-32-zeichen-lang', DATABASE_URL: 'postgres://erp:Rt7%24kLm92xQv@db/erp', ALLOW_WEAK_SECRETS: '1' });
  assert.equal(allowed.status, 0);
  assert.match(allowed.stderr, /ALLOW_WEAK_SECRETS=1/);
  // Entwicklung (nicht Produktion): Standardwerte bleiben möglich
  assert.equal(load({ NODE_ENV: 'development' }).status, 0);
});

test('Erster Start: ADMIN_PASSWORD wird in Produktion geprüft (Seed)', () => {
  const seed = readFileSync(new URL('../src/db/seed.ts', import.meta.url), 'utf8');
  assert.match(seed, /weakSecretProblem\(config\.seed\.adminPassword, 12\)/);
  assert.match(seed, /config\.isProduction && problems\.length && !weakAllowed\(\)/);
  assert.match(seed, /productionSecretProblems\(process\.env\)\.stored/);
  assert.match(seed, /n > 0 && config\.isProduction[\s\S]*Bei laufendem Betrieb nicht erzwungen/, 'laufende Installationen: nur Warnung');
});

test('Node-RED: Schlüssel beim ersten Start, Notzugang immer; laufende Installation nur Warnung', () => {
  const ok = 'Qw3rty-Zx9-Lm4-Pp8-Vb2-Nk7-Hs5-Jt6';
  const bad = 'bitte-aendern-mindestens-32-zeichen-lang';
  const env = (e) => ({ NODE_ENV: 'production', ...e });
  assert.deepEqual(nr.secretProblems(env({ NODERED_CREDENTIAL_SECRET: ok }), false), { errors: [], warnings: [] });
  assert.equal(nr.secretProblems(env({ NODERED_CREDENTIAL_SECRET: bad }), false).errors.length, 1, 'erster Start: Abbruch');
  const existing = nr.secretProblems(env({ NODERED_CREDENTIAL_SECRET: bad }), true);
  assert.deepEqual([existing.errors.length, existing.warnings.length], [0, 1], 'laufende Installation: Warnung');
  assert.equal(nr.secretProblems(env({ NODERED_CREDENTIAL_SECRET: ok, NODERED_ADMIN_PASSWORD: 'kurz' }), true).errors.length, 1, 'Notzugang immer');
  assert.deepEqual(nr.secretProblems(env({ NODERED_CREDENTIAL_SECRET: ok, NODERED_ADMIN_PASSWORD: '' }), false), { errors: [], warnings: [] }, 'Notzugang ist optional');
  assert.deepEqual(nr.secretProblems({ NODERED_CREDENTIAL_SECRET: 'x' }, false), { errors: [], warnings: [] }, 'außerhalb der Produktion nicht geprüft');
  const settings = readFileSync(new URL('../../nodered/settings.js', import.meta.url), 'utf8');
  assert.match(settings, /flows_cred\.json/);
  assert.match(settings, /errors\.length && process\.env\.ALLOW_WEAK_SECRETS !== '1'/);
});
