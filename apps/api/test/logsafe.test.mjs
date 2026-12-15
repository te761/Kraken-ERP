/** Protokoll ohne Datenwerte (Issue #12). Ohne Datenbank: echter DrizzleQueryError durch den echten ErrorFilter. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const req = createRequire(import.meta.url);
const { DrizzleQueryError } = req('drizzle-orm');
const { Logger } = req('@nestjs/common');
const { ErrorFilter } = req('../dist/core/errors.js');
const { errText, redact } = req('../dist/core/logsafe.js');
const { ldapTransportWarnings } = req('../dist/auth/sso.js');

const secret = 'cebc5c78deadbeefcafe';
const failing = () =>
  new DrizzleQueryError(
    'select "id", "user_id" from "api_keys" where ("api_keys"."key_hash" = $1 and "api_keys"."active" = $2)',
    [secret, true],
    Object.assign(new Error('could not read block 7 in file "base/16384/2619": read only 0 of 8192 bytes'), { code: 'XX001' }),
  );

test('fehlgeschlagene Abfrage: im Protokoll Anweisung und SQLSTATE, aber keine Parameter; Antwort mit Kennung', () => {
  const lines = [];
  Logger.overrideLogger({ log() {}, warn() {}, debug() {}, verbose() {}, error: (m) => lines.push(String(m)) });
  let status = 0;
  let body;
  const res = { status(s) { status = s; return this; }, json(b) { body = b; return this; } };
  new ErrorFilter().catch(failing(), { switchToHttp: () => ({ getResponse: () => res }) });
  Logger.overrideLogger(false);
  assert.equal(status, 500);
  assert.match(body.ref, /^[0-9a-f]{8}$/);
  const out = lines.join('\n');
  assert.ok(out.includes(`[${body.ref}]`), 'Kennung im Protokoll');
  assert.match(out, /select "id", "user_id" from "api_keys"/);
  assert.match(out, /XX001/);
  assert.ok(!out.includes(secret), out);
  assert.ok(!/params/i.test(out), out);
});

test('Werte in Meldungen werden geschwärzt, Namen von Tabellen und Bedingungen bleiben', () => {
  assert.equal(redact('invalid input syntax for type integer: "abc"'), 'invalid input syntax for type integer: "…"');
  assert.equal(redact('relation "users" does not exist'), 'relation "users" does not exist');
  assert.equal(redact('Key (login)=(max@firma.de) already exists'), 'Key (login)=(…) already exists');
  assert.equal(redact("value 'DE89370400440532013000' too long"), "value '…' too long");
  const t = errText(Object.assign(new Error('boom password=hunter2'), { code: 'E1' }));
  assert.ok(!t.includes('hunter2'), t);
});

test('LDAP: Hinweis bei unverschlüsselter Verbindung und ohne Zertifikatsprüfung', () => {
  assert.match(ldapTransportWarnings({ url: 'ldap://dc1', startTls: false, tlsVerify: true })[0], /Unverschlüsselte Verbindung/);
  assert.deepEqual(ldapTransportWarnings({ url: 'ldap://dc1', startTls: true, tlsVerify: true }), []);
  assert.deepEqual(ldapTransportWarnings({ url: 'ldaps://dc1', startTls: false, tlsVerify: true }), []);
  assert.match(ldapTransportWarnings({ url: 'ldaps://dc1', startTls: false, tlsVerify: false })[0], /Zertifikat/);
});

test('Mail-Ausgang: abgelehnter Empfänger – im Protokoll Art und SMTP-Code, aber weder Adresse noch Antworttext', async () => {
  const { SMTPServer } = req('smtp-server');
  const nodemailer = req('nodemailer');
  const { mailErrorKind } = req('../dist/notify/mailer.js');
  const address = 'erika.mustermann@example.com';
  // echter SMTP-Server, der den Empfänger ablehnt – so prüft der Test die Felder, die nodemailer wirklich setzt
  const server = new SMTPServer({
    authOptional: true,
    disabledCommands: ['STARTTLS'],
    logger: false,
    onRcptTo: (a, _s, cb) => cb(Object.assign(new Error(`<${a.address}>: Recipient address rejected: User unknown`), { responseCode: 550 })),
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const transport = nodemailer.createTransport({ host: '127.0.0.1', port: server.server.address().port, secure: false, ignoreTLS: true });
    const err = await transport.sendMail({ from: 'kraken@example.com', to: address, subject: 'x', text: 'x' }).then(() => null, (e) => e);
    assert.ok(err, 'Versand hätte scheitern müssen');
    assert.ok(String(err.message).includes(address), 'Voraussetzung: der Fehlertext nennt die Adresse');
    const kind = mailErrorKind(err);
    assert.match(kind, /SMTP 550/);
    assert.ok(!kind.includes('@') && !kind.includes('mustermann'), kind);
    assert.equal(mailErrorKind(new Error(`kaputt ${address}`)), 'Fehler');
    assert.equal(mailErrorKind(null), 'Fehler');
  } finally {
    await new Promise((r) => server.close(r));
  }
});
