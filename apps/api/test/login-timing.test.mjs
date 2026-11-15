/**
 * Anmeldung: ein unbekannter Anmeldename darf nicht merklich schneller abgelehnt werden als ein bekannter mit falschem Passwort –
 * sonst verrät die Antwortzeit, welche Konten es gibt (scrypt läuft nur, wenn es das Konto gibt). Ohne Datenbank: der Zugriff
 * auf die Datenbank wird durch feste Antworten ersetzt, der Rest ist der echte Anmeldeablauf.
 */
import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { db } = require('../dist/db/client.js');
const { AuthController } = require('../dist/auth/auth.js');
const { hashPassword } = require('../dist/auth/password.js');

/** db.select().from().where().orderBy() … – die erste Abfrage eines Anmeldeversuchs (Benutzer) liefert `rows`, jede weitere (Anmeldedienste) nichts */
let calls = 0;
const answerWith = (rows) => {
  db.select = () => {
    const mine = calls++ === 0 ? rows : [];
    const chain = new Proxy(function () {}, { get: (_, p) => (p === 'then' ? (ok) => ok(mine) : () => chain), apply: () => chain });
    return chain;
  };
};
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

async function timeLogins(label, rows, n = 5) {
  answerWith(rows);
  const ctl = new AuthController();
  const ms = [];
  for (let i = 0; i < n; i++) {
    calls = 0;
    const t = process.hrtime.bigint();
    await assert.rejects(ctl.login({ login: `${label}${i}@example.com`, password: 'falsch-falsch' }, { ip: `10.1.${label.length}.${i}` }), (e) => e.getStatus() === 401);
    ms.push(Number(process.hrtime.bigint() - t) / 1e6);
  }
  return median(ms);
}

test('Anmeldung: unbekannter Name und bekannter Name mit falschem Passwort brauchen ähnlich lange', async () => {
  const known = { id: 1, login: 'x', active: true, authProviderId: null, passwordHash: await hashPassword('richtiges-passwort') };
  const withAccount = await timeLogins('bekannt', [known]);
  const noAccount = await timeLogins('unbekannt', []);
  console.log(`# bekannt ${withAccount.toFixed(0)} ms, unbekannt ${noAccount.toFixed(0)} ms (Verhältnis ${(noAccount / withAccount).toFixed(2)})`);
  assert.ok(withAccount > 20, 'scrypt läuft beim bekannten Konto (sonst misst der Test nichts)');
  assert.ok(noAccount > withAccount * 0.6, `unbekannter Name zu schnell abgelehnt: ${noAccount.toFixed(0)} ms gegen ${withAccount.toFixed(0)} ms`);
  assert.ok(noAccount < withAccount * 2.5, 'und auch nicht auffällig langsamer');
});

test('Anmeldung: Konto ohne Kraken-Passwort (Single Sign-on) wird wie ein unbekanntes behandelt, ohne Hinweis auf das Konto', async () => {
  const sso = { id: 2, login: 'y', active: true, authProviderId: null, passwordHash: null };
  const known = { id: 1, login: 'x', active: true, authProviderId: null, passwordHash: await hashPassword('richtiges-passwort') };
  const a = await timeLogins('sso', [sso]);
  const b = await timeLogins('lokal', [known]);
  assert.ok(a > b * 0.6, `Konto ohne Passwort zu schnell: ${a.toFixed(0)} ms gegen ${b.toFixed(0)} ms`);
});
