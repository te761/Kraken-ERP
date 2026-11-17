/**
 * Anmeldung über Verzeichnisdienste und SCORM-Speichern – ohne Datenbank (der Datenbankzugriff wird durch feste Antworten ersetzt).
 * Vorher: Fehlertexte der Verzeichnisse mit internen Adressen gingen an Nicht-Angemeldete; „email_verified = false“ wurde ignoriert;
 * die Liste offener Anmeldungen wuchs ohne Grenze; ein Speichern konnte bis zum Anfragelimit (25 MB) schreiben.
 */
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { db } = require('../dist/db/client.js');
const { identityEmail, publicMessage, rememberPending, MAX_PENDING_LOGINS, ldapLogin } = require('../dist/auth/sso.js');
const { UserError } = require('../dist/core/errors.js');
const { cleanCmi, MAX_CMI_CHARS } = require('../dist/lms/scorm.js');

test('Fehler für die Anmeldeseite: Benutzermeldungen bleiben, interne Fehlertexte nicht', () => {
  assert.equal(publicMessage(new UserError('Kein Zugang zu Kraken: Sie sind in keiner freigegebenen Gruppe.', 403), 'ersatz'), 'Kein Zugang zu Kraken: Sie sind in keiner freigegebenen Gruppe.');
  const secret = 'connect ECONNREFUSED 10.20.30.40:636 (CN=svc-kraken,OU=Dienste,DC=firma,DC=local)';
  for (const e of [new Error(secret), Object.assign(new Error(secret), { code: 'ECONNREFUSED' }), secret, null]) {
    const m = publicMessage(e, 'Anmeldung nicht möglich');
    assert.equal(m, 'Anmeldung nicht möglich');
    assert.ok(!/10\.20|ECONNREFUSED|svc-kraken/.test(m));
  }
});

test('LDAP nicht erreichbar: die Meldung nennt weder Adresse noch Port noch Fehlertext', async () => {
  const closed = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const provider = { id: 1, name: 'Firmen-AD', kind: 'ldap', active: true, url: `ldap://127.0.0.1:${closed}`, baseDn: 'DC=firma,DC=local', directory: 'ad', tlsVerify: true, startTls: false, bindDn: null, bindPasswordEnc: null, userFilter: null, nestedGroups: false, emailDomains: null, sequence: 1 };
  db.select = () => { const chain = new Proxy(function () {}, { get: (_, p) => (p === 'then' ? (ok) => ok([provider]) : () => chain), apply: () => chain }); return chain; };
  const err = await ldapLogin('anna@firma.de', 'pw').then(() => null, (e) => e);
  assert.ok(err instanceof UserError, String(err));
  assert.equal(err.getStatus(), 503);
  const text = JSON.stringify(err.getResponse());
  assert.match(text, /Firmen-AD/);
  assert.match(text, /gerade nicht erreichbar/);
  assert.ok(!text.includes('127.0.0.1') && !text.includes(String(closed)) && !/ECONNREFUSED/.test(text), `Meldung verrät Einzelheiten: ${text}`);
});

test('E-Mail aus den Ansprüchen: ungeprüfte Adresse verknüpft keine Konten', () => {
  assert.equal(identityEmail({ email: 'Anna@Firma.de' }, null), 'anna@firma.de');
  assert.equal(identityEmail({ email: 'anna@firma.de', email_verified: true }, null), 'anna@firma.de');
  assert.equal(identityEmail({ email: 'anna@firma.de' }, null), 'anna@firma.de', 'ohne email_verified (z. B. Entra): wie bisher');
  for (const v of [false, 'false']) {
    assert.equal(identityEmail({ email: 'chef@firma.de', email_verified: v }, 'chef@firma.de'), null, 'weder email noch preferred_username');
    assert.equal(identityEmail({ email: 'chef@firma.de', email_verified: v, upn: 'Chef@Firma.de' }, null), 'chef@firma.de', 'upn (Entra) bleibt');
  }
  assert.equal(identityEmail({}, 'anna@firma.de'), 'anna@firma.de', 'Anmeldename mit @ als Ersatz wie bisher');
  assert.equal(identityEmail({}, 'anna'), null);
});

test('Offene Anmeldungen: begrenzt, abgelaufene fliegen zuerst raus, sonst die ältesten', () => {
  const map = new Map();
  const mk = (until) => ({ providerId: 1, verifier: 'v', nonce: 'n', until });
  for (let i = 0; i < 20; i++) rememberPending(map, `s${i}`, mk(Date.now() + 600_000), 10);
  assert.equal(map.size, 10);
  assert.deepEqual([...map.keys()].slice(0, 2), ['s10', 's11'], 'die ältesten wurden verdrängt');
  assert.ok(map.has('s19'));
  const m2 = new Map();
  rememberPending(m2, 'alt', mk(1), 10, 1000);
  rememberPending(m2, 'neu', mk(2000), 10, 1500);
  assert.deepEqual([...m2.keys()], ['neu'], 'abgelaufene entfernt');
  assert.equal(MAX_PENDING_LOGINS, 5000);
  const big = new Map();
  for (let i = 0; i < MAX_PENDING_LOGINS + 3000; i++) rememberPending(big, `x${i}`, mk(Date.now() + 600_000));
  assert.equal(big.size, MAX_PENDING_LOGINS, 'Speicher bleibt begrenzt');
});

test('SCORM Speichern: übliche Daten gehen durch, übergroße werden abgelehnt', () => {
  const normal = { 'cmi.core.lesson_status': 'incomplete', 'cmi.suspend_data': 'x'.repeat(60_000), 'cmi.core.score.raw': '55', 'cmi.core.entry': null, 'cmi.objects': { ignoriert: 1 }, kein_cmi: 'ignoriert' };
  const out = cleanCmi(normal);
  assert.deepEqual(Object.keys(out).sort(), ['cmi.core.entry', 'cmi.core.lesson_status', 'cmi.core.score.raw', 'cmi.suspend_data']);
  // viele Interaktionen eines langen Tests (Hunderte Schlüssel) bleiben weit unter der Grenze
  const quiz = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`cmi.interactions.${i}.student_response`, 'a,b,c,d']));
  assert.equal(Object.keys(cleanCmi(quiz)).length, 2000);
  // 20 MB in einem Aufruf (300 × 70 000 Zeichen) war bis zum Anfragelimit erlaubt
  const big = {};
  for (let i = 0; i < 300; i++) big[`cmi.suspend_data.k${i}`] = 'x'.repeat(70_000);
  assert.throws(() => cleanCmi(big), (e) => e instanceof UserError && e.getStatus() === 413 && /1 MB/.test(JSON.stringify(e.getResponse())));
  assert.equal(MAX_CMI_CHARS, 1024 * 1024);
  assert.throws(() => cleanCmi([]), /Ungültige SCORM-Daten/);
});
