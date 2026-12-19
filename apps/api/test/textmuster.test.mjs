/**
 * Text zerlegen ohne Rechenzeit-Falle (Meldungen der Code-Prüfung, ohne Datenbank): Empfänger aus Mail-Kopfzeilen,
 * SQL-Kommentare der Dashboards, Kennung beim Paket-Export, HTML als reiner Text, Fehlermeldungen der Kommandozeile.
 * Die Ergebnisse müssen dieselben sein wie mit den früheren Suchmustern, nur ohne quadratische Laufzeit bei bösartigen
 * Eingaben (eine Mail-Kopfzeile mit 60 000 Zeichen ohne „@“ hielt den Server vorher fast zwei Sekunden an).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const req = createRequire(import.meta.url);
const { DrizzleQueryError } = req('drizzle-orm');
const { headerRecipients } = req('../dist/inbox/intake.js');
const { stripSqlComments } = req('../dist/dashboards/company-scope.js');
const { prepareSql } = req('../dist/dashboards/query.js');
const { slug } = req('../dist/packages/packages.controller.js');
const { htmlToText } = req('../dist/core/html.js');
const { errLine } = req('../dist/core/logsafe.js');

const ms = (f) => {
  const t = process.hrtime.bigint();
  f();
  return Number(process.hrtime.bigint() - t) / 1e6;
};
const mail = (...lines) => Buffer.from(lines.join('\r\n'), 'latin1');

test('Empfänger aus den Kopfzeilen: erste Adresse je Zeile, Groß-/Kleinschreibung egal, andere Kopfzeilen nicht', () => {
  const raw = mail(
    'From: Lieferant <rechnung@lieferant.example.com>',
    'To: "Muster GmbH" <rechnungen@example.com>, zweite@example.com',
    'delivered-to: eingang+bau@example.com',
    'X-Original-To: @kaputt ohne-at, spaeter@example.com',
    'Cc: kopie@example.com',
    'Subject: To: nicht@example.com',
    '',
    'Text',
  );
  assert.deepEqual(headerRecipients(raw), ['rechnungen@example.com', 'eingang+bau@example.com', 'spaeter@example.com']);
  assert.deepEqual(headerRecipients(mail('To: Muster GmbH', 'To: a@', 'To: @b')), [], 'ohne vollständige Adresse nichts');
  assert.deepEqual(headerRecipients(mail('To:x@y')), ['x@y'], 'auch ohne Leerzeichen nach dem Doppelpunkt');
});

test('Empfänger: wie das frühere Suchmuster, bei zufälligen Kopfzeilen', () => {
  const before = (raw) => [...raw.toString('latin1').matchAll(/^(?:To|Delivered-To|X-Original-To):.*?([\w.+-]+@[\w.-]+)/gim)].map((m) => m[1]);
  const parts = ['To:', 'to: ', 'Delivered-To:', 'X-Original-To:', '\n', '\r\n', '\r', 'a', '.', '+', '-', '@', ' ', '<', '>', 'b@c', ','];
  for (let i = 0; i < 20000; i++) {
    const raw = Buffer.from(Array.from({ length: 1 + (i % 25) }, () => parts[Math.floor(Math.random() * parts.length)]).join(''), 'latin1');
    assert.deepEqual(headerRecipients(raw), before(raw), JSON.stringify(raw.toString('latin1')));
  }
});

test('Empfänger: eine sehr lange Kopfzeile ohne „@“ kostet keine Rechenzeit', () => {
  const raw = mail('To: ' + 'a'.repeat(60000), 'Delivered-To: ' + 'b.'.repeat(1000) + '@' + '-'.repeat(1000), '');
  let out;
  const t = ms(() => (out = headerRecipients(raw)));
  assert.equal(out.length, 1);
  assert.ok(t < 100, `${t.toFixed(0)} ms`);
});

test('SQL-Kommentare: wie die früheren Suchmuster, auch bei vielen offenen „/*“ schnell', () => {
  const before = (t, l) => t.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, l);
  const parts = ['/', '*', '-', '\n', 'a', ' ', '/*', '*/', '--', ';', "'"];
  for (let i = 0; i < 20000; i++) {
    const t = Array.from({ length: i % 30 }, () => parts[Math.floor(Math.random() * parts.length)]).join('');
    for (const l of ['', ' ']) assert.equal(stripSqlComments(t, l), before(t, l), JSON.stringify(t));
  }
  assert.equal(stripSqlComments('SELECT 1 /* $__companies */ FROM t -- $__companies\nWHERE x'), 'SELECT 1   FROM t  \nWHERE x');
  assert.equal(stripSqlComments('/*/ a */b'), ' b', '„/*/“ ist noch kein Ende');
  assert.ok(ms(() => stripSqlComments('/* '.repeat(6666))) < 50);
  assert.ok(ms(() => stripSqlComments('-'.repeat(20000))) < 50);
});

test('SQL-Panel: Kommentare und ein Semikolon am Ende fallen weg, sonst unverändert', () => {
  const ctx = { from: '2026-01-01', to: '2026-12-31', interval: 'month', companies: [1], user: 1 };
  const p = prepareSql('-- Umsatz\nSELECT 1 AS n /* $__from */ ;  \n', ctx);
  assert.equal(p.text, 'SELECT * FROM (\nSELECT 1 AS n   \n) AS kraken_panel LIMIT $1::int', 'Platzhalter im Kommentar zählt nicht');
  assert.deepEqual(p.params, [5000]);
  assert.throws(() => prepareSql('/* SELECT */ DELETE FROM t', ctx), /SELECT oder WITH/);
});

test('Kennung beim Paket-Export: nur a–z, 0–9 und Bindestriche, ohne Rand-Bindestriche, schnell auch bei langen Eingaben', () => {
  assert.equal(slug('  Meine Einrichtung (Test) 2026!  '), 'meine-einrichtung-test-2026');
  assert.equal(slug('---a---'), 'a');
  assert.equal(slug('Ä'), '');
  assert.equal(slug('x'.repeat(100)).length, 60);
  assert.ok(ms(() => assert.equal(slug('a' + '-'.repeat(16000) + 'b'), 'a' + '-'.repeat(59))) < 50);
});

test('HTML als reiner Text: Zeichenreferenzen genau einmal aufgelöst, keine Skripte, Umbrüche nach Blöcken', () => {
  assert.equal(htmlToText('<p>A &amp;lt; B</p>'), 'A &lt; B', 'früher wurde daraus „A < B“');
  assert.equal(htmlToText('<p>x&nbsp;y<br>z</p><ul><li>1</li><li>2</li></ul>'), 'x y\nz\n1\n2');
  assert.equal(htmlToText('vor<script>alert(1)</script><style>p{}</style><!-- Notiz -->nach'), 'vornach');
  assert.equal(htmlToText('Maße < 2 m und > 1 m'), 'Maße < 2 m und > 1 m', 'Klartext bleibt erhalten');
  assert.equal(htmlToText('<h2>Titel</h2><p>a</p><p></p><p></p><p>b</p>'), 'Titel\na\n\nb');
  assert.equal(htmlToText(null), '');
});

test('Fehler auf der Kommandozeile: eigene Meldungen lesbar, Datenbankfehler ohne Parameter', () => {
  assert.equal(errLine(new Error('Odoo: Feld „x“ unbekannt')), 'Odoo: Feld „x“ unbekannt');
  const db = new DrizzleQueryError('insert into "users" ("email", "password_hash") values ($1, $2)', ['max@example.com', 'scrypt$geheim'], Object.assign(new Error('duplicate key value violates unique constraint "users_email_key"'), { code: '23505', constraint: 'users_email_key' }));
  const line = errLine(db);
  assert.doesNotMatch(line, /max@example\.com|geheim|\n/);
  assert.match(line, /23505/);
  assert.equal(errLine('Text'), 'Text');
});
