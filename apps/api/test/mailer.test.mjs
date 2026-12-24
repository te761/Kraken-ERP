/**
 * E-Mail-Versand gegen einen Mailserver, der ablehnt, abbricht, stillsteht oder ausfällt: Alles geht genau einmal hinaus,
 * und wenn etwas nicht ankommt, erfährt es jemand.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import pg from 'pg';
import { SMTPServer } from 'smtp-server';

const BASE = process.env.TEST_DATABASE_URL ?? 'postgres://erp:erp@localhost:5432/erp_test';
const NAME = 'erp_mail_test';
const ADMIN = BASE.replace(/\/[^/]*$/, '/postgres');
const PORT = 3879;
const SMTP = 2597;
Object.assign(process.env, {
  DATABASE_URL: BASE.replace(/\/[^/]*$/, `/${NAME}`), ADMIN_PASSWORD: 'test-admin-1', MAIL_SMTP_HOST: '127.0.0.1', MAIL_SMTP_PORT: String(SMTP),
  MAIL_SMTP_USER: '', MAIL_SMTP_SECURE: '', MAIL_FROM: 'Kraken <kraken@firma.example>', APP_URL: '',
});
const req = createRequire(import.meta.url);
let pool, mailer, smtp, me, service;

/** angenommene E-Mails und Verhalten des Mailservers */
let got = [];
let onMailFrom, onData;
const fail = (code, text) => Object.assign(new Error(text), { responseCode: code });
const up = () => {
  smtp = new SMTPServer({
    authOptional: true, disabledCommands: ['STARTTLS'], logger: false, closeTimeout: 100,
    onMailFrom: (a, s, cb) => cb(onMailFrom?.()),
    onRcptTo: (a, s, cb) => cb(a.address.startsWith('unbekannt') ? fail(550, `<${a.address}> User unknown`) : a.address.startsWith('spaeter') ? fail(451, 'Greylisted') : undefined),
    onData(stream, s, cb) {
      let raw = '';
      stream.on('data', (d) => (raw += d));
      stream.on('end', async () => {
        const mail = { to: s.envelope.rcptTo.map((r) => r.address), id: /^Message-ID: (.*)$/im.exec(raw)?.[1], subject: /^Subject: (.*)$/im.exec(raw)?.[1], files: [...raw.matchAll(/filename=(\S+)/g)].map((m) => m[1]) };
        if (onData && (await onData(mail, s)) === false) return;
        got.push(mail);
        cb();
      });
    },
  });
  smtp.on('error', () => {});
  return new Promise((r) => smtp.listen(SMTP, '127.0.0.1', r));
};
const down = () => new Promise((r) => smtp.close(r));

const q = async (s, p) => (await pool.query(s, p)).rows;
const mail = async (to, { files = [], subject = 'Beleg', by = me } = {}) =>
  (await q(`INSERT INTO mail_outbox (recipients, subject, body, attachment_ids, model, record_id, created_by) VALUES ($1, $2, 'Text', $3, 'partner', 1, $4) RETURNING id`, [to, subject, files, by]))[0].id;
const row = async (id) => (await q('SELECT state, attempts, last_error, round(extract(epoch FROM next_attempt_at - now()) / 60)::int AS wait FROM mail_outbox WHERE id = $1', [id]))[0];
const due = () => q(`UPDATE mail_outbox SET next_attempt_at = now() WHERE state = 'pending'`);
const told = (topic) => q('SELECT user_id, title, body FROM notifications WHERE topic = $1 ORDER BY id', [topic]);
const notes = async () => (await q(`SELECT body FROM messages WHERE model = 'partner' AND record_id = 1 ORDER BY id`)).map((r) => r.body);

before(async () => {
  const c = new pg.Client(ADMIN);
  await c.connect();
  await c.query(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`);
  await c.query(`CREATE DATABASE ${NAME}`);
  await c.end();
  const client = req('../dist/db/client.js');
  pool = client.pool;
  await client.runMigrations();
  await req('../dist/db/seed.js').seed();
  mailer = req('../dist/notify/mailer.js');
  me = (await q('SELECT min(id) AS id FROM users'))[0].id;
  service = (await q(`INSERT INTO users (login, name, company_id) SELECT 'dienst@system.local', 'Anbindung', company_id FROM users WHERE id = $1 RETURNING id`, [me]))[0].id;
  await q(`INSERT INTO api_keys (user_id, name, prefix, key_hash) VALUES ($1, 'x', 'x', 'x')`, [service]);
  await up();
});
beforeEach(async () => {
  got = [];
  onMailFrom = onData = undefined;
  await q('DELETE FROM mail_outbox');
  await q('DELETE FROM notifications');
  await q('DELETE FROM messages');
});
after(async () => {
  smtp.close();
  await pool.end();
  const c = new pg.Client(ADMIN);
  await c.connect();
  await c.query(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`);
  await c.end();
});

test('Mailserver fällt mittendrin aus: Alles wartet ohne verlorene Versuche und geht danach genau einmal hinaus', async () => {
  const ids = [];
  for (let i = 0; i < 6; i++) ids.push(await mail('kunde@x.example', { subject: `Rechnung ${i}` }));
  // nach drei E-Mails ist der Server weg
  onData = async () => void (got.length === 2 && setTimeout(() => smtp.close(), 0));
  await mailer.processOutbox();
  onData = undefined;
  assert.equal(got.length, 3);
  for (let i = 0; i < 12; i++) {
    await due();
    await mailer.processOutbox();
  }
  assert.deepEqual((await Promise.all(ids.map(row))).map((r) => r.state + r.attempts), ['sent1', 'sent1', 'sent1', 'pending0', 'pending0', 'pending0']);
  assert.deepEqual(await told('system.mail'), [], 'eine kurze Störung meldet Kraken noch nicht');

  // eine Stunde später erfahren es die Administratoren, einmal
  await q(`UPDATE mail_server SET down_since = now() - interval '2 hours'`);
  await due();
  await mailer.processOutbox();
  await due();
  await mailer.processOutbox();
  assert.deepEqual((await told('system.mail')).map((n) => n.user_id), [me]);

  await up();
  await due();
  await mailer.processOutbox();
  assert.deepEqual(got.map((m) => m.subject), [0, 1, 2, 3, 4, 5].map((i) => `Rechnung ${i}`));
  assert.equal(new Set(got.map((m) => m.id)).size, 6);
  assert.equal((await q('SELECT down_since FROM mail_server'))[0].down_since, null);
});

test('Bleibt der Mailserver über fünf Tage weg, gibt Kraken auf und meldet es', async () => {
  await down();
  const id = await mail('kunde@x.example');
  await q(`UPDATE mail_outbox SET created_at = now() - interval '4 days'`);
  await mailer.processOutbox();
  assert.equal((await row(id)).state, 'pending');
  await q(`UPDATE mail_outbox SET created_at = now() - interval '6 days', next_attempt_at = now()`);
  await mailer.processOutbox();
  assert.equal((await row(id)).state, 'failed');
  assert.equal((await told('mail_failed')).length, 1);
  await up();
});

test('Absender oder Anmeldung abgelehnt: betrifft alle, also warten', async () => {
  onMailFrom = () => fail(550, 'Sender not allowed');
  const id = await mail('kunde@x.example');
  await mailer.processOutbox();
  const r = await row(id);
  assert.deepEqual([r.state, r.attempts, r.wait], ['pending', 0, 5]);
  onMailFrom = undefined;
  await due();
  await mailer.processOutbox();
  assert.equal((await row(id)).state, 'sent');
});

test('Unbekannte Adresse: sofort gemeldet statt nach Stunden; bei zwei Empfängern steht da, wer sie nicht bekommen hat', async () => {
  const a = await mail('unbekannt@x.example');
  const b = await mail('kunde@x.example, unbekannt@x.example', { by: service });
  await mailer.processOutbox();
  assert.equal((await row(a)).state, 'failed');
  assert.match((await row(a)).last_error, /User unknown/);
  assert.equal((await row(b)).state, 'sent');
  assert.match((await row(b)).last_error, /^Nicht zugestellt an unbekannt@x\.example: .*User unknown/);
  assert.deepEqual(got.map((m) => m.to), [['kunde@x.example']]);
  const n = await told('mail_failed');
  // die zweite kam von einem Dienstzugang: das liest dort niemand, also an die Administratoren
  assert.deepEqual(n.map((x) => x.user_id), [me, me]);
  assert.match(n[1].body, /^An unbekannt@x\.example: /);
  assert.ok((await notes()).some((t) => /gesendet an kunde@x\.example: /.test(t)));
});

test('Vorläufige Absage: neue Versuche über gut einen Tag, dann Meldung', async () => {
  const id = await mail('spaeter@x.example');
  const waits = [];
  for (let i = 0; i < 20 && (await row(id)).state === 'pending'; i++) {
    await mailer.processOutbox();
    waits.push((await row(id)).wait);
    await due();
  }
  assert.deepEqual(waits.slice(0, -1), [5, 15, 60, 240, 480, 720]);
  assert.equal((await row(id)).state, 'failed');
  assert.equal((await told('mail_failed')).length, 1);
});

test('Fehlt ein Anhang, geht nichts ohne ihn hinaus', async () => {
  const [{ id: file }] = await q(`INSERT INTO attachments (model, record_id, name, mime_type, size, data) VALUES ('partner', 1, 'rechnung.pdf', 'application/pdf', 1, 'x') RETURNING id`);
  const ok = await mail('kunde@x.example', { files: [file] });
  const bad = await mail('kunde@x.example', { files: [file, 999999] });
  await mailer.processOutbox();
  assert.deepEqual([(await row(ok)).state, (await row(bad)).state], ['sent', 'failed']);
  assert.deepEqual(got.map((m) => m.files), [['rechnung.pdf']]);
  assert.match((await told('mail_failed'))[0].body, /Anhang/);
});

test('Störung der Datenbank nach dem Senden: kein zweites Mal', async () => {
  await q(`CREATE FUNCTION boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Störung'; END $$`);
  await q('CREATE TRIGGER boom BEFORE INSERT ON messages FOR EACH ROW EXECUTE FUNCTION boom()');
  const id = await mail('kunde@x.example');
  // auch das Ergebnis selbst lässt sich erst beim nächsten Versuch eintragen
  await q('CREATE SEQUENCE tries');
  await q(`CREATE FUNCTION boom_once() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF nextval('tries') = 1 THEN RAISE EXCEPTION 'Störung'; END IF; RETURN NEW; END $$`);
  await q(`CREATE TRIGGER boom_once BEFORE UPDATE ON mail_outbox FOR EACH ROW WHEN (NEW.state = 'sent') EXECUTE FUNCTION boom_once()`);
  for (let i = 0; i < 3; i++) {
    await mailer.processOutbox();
    await due();
  }
  assert.equal(got.length, 1);
  assert.equal((await row(id)).state, 'sent');
  await q('DROP FUNCTION boom, boom_once CASCADE');
});

test('Eine E-Mail, an der der Mailserver scheitert, hält die anderen nicht auf und wird nicht endlos wiederholt', async () => {
  let tries = 0;
  onData = async (m, s) => {
    if (m.subject !== 'Gift') return;
    tries++;
    for (const c of smtp.connections) if (c.session === s || c.id === s.id) c._socket.destroy();
    return false;
  };
  const bad = await mail('kunde@x.example', { subject: 'Gift' });
  const good = await mail('kunde@x.example', { subject: 'Gut' });
  await mailer.processOutbox();
  assert.deepEqual([(await row(bad)).attempts, (await row(good)).state], [1, 'sent']);
  for (let i = 0; i < 20; i++) {
    await due();
    await mailer.processOutbox();
  }
  assert.equal((await row(bad)).state, 'failed');
  assert.equal(tries, 7);
});

test('Benachrichtigungen warten genauso auf den Mailserver', async () => {
  await down();
  await q(`UPDATE users SET notify_channel = 'both' WHERE id = $1`, [me]);
  await q(`SELECT kraken_notify(ARRAY[$1::int], 'Hallo', NULL, NULL, 'x', NULL, NULL)`, [me]);
  for (let i = 0; i < 8; i++) {
    await q(`UPDATE notifications SET email_next_at = now()`);
    await mailer.processMailQueue();
  }
  const [n] = await q('SELECT email_state, email_attempts FROM notifications');
  assert.deepEqual(n, { email_state: 'pending', email_attempts: 0 });
  await up();
  await q(`UPDATE notifications SET email_next_at = now()`);
  await mailer.processMailQueue();
  assert.equal(got.length, 1);
  await q(`UPDATE users SET notify_channel = 'app' WHERE id = $1`, [me]);
});

test('Neustart mitten im Senden: Die laufende E-Mail geht zu Ende; nach einem Absturz trägt die Wiederholung dieselbe Kennung', async () => {
  const start = () => spawn(process.execPath, [path.join(import.meta.dirname, '..', 'dist', 'main.js')], { env: { ...process.env, PORT: String(PORT), DISABLE_JOBS: '1', INBOX_SMTP_PORT: '' }, stdio: 'ignore' });
  /** Server starten; sobald der Mailserver den Inhalt hat, aber noch nicht bestätigt, das Signal schicken */
  const interrupt = async (signal) => {
    const server = start();
    const gone = new Promise((r) => server.once('exit', r));
    await new Promise((resolve) => {
      onData = async () => {
        server.kill(signal);
        resolve();
        await new Promise((r) => setTimeout(r, 1500));
      };
    });
    await gone;
    onData = undefined;
    await new Promise((r) => setTimeout(r, 1700));
  };
  const a = await mail('kunde@x.example');
  const b = await mail('kunde@x.example');
  await interrupt('SIGTERM');
  assert.deepEqual([(await row(a)).state, (await row(b)).state, got.length], ['sent', 'pending', 1], 'fertig gesendet, keine neue angefangen');

  got = [];
  await q('DELETE FROM mail_outbox WHERE id = $1', [a]);
  await interrupt('SIGKILL');
  assert.equal((await row(b)).state, 'pending');
  await due();
  await mailer.processOutbox();
  assert.deepEqual([(await row(b)).state, got.length, new Set(got.map((m) => m.id)).size], ['sent', 2, 1]);
});
