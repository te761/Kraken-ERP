/**
 * Posteingang mit schwierigen E-Mails (eigene Datenbank): Nichts hält die folgenden E-Mails auf, nichts wird doppelt abgelegt, und
 * wenn sich eine nicht verarbeiten lässt, erfährt es jemand.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const BASE = process.env.TEST_DATABASE_URL ?? 'postgres://erp:erp@localhost:5432/erp_test';
const NAME = 'erp_inbox_test';
const ADMIN = BASE.replace(/\/[^/]*$/, '/postgres');
Object.assign(process.env, { DATABASE_URL: BASE.replace(/\/[^/]*$/, `/${NAME}`), ADMIN_PASSWORD: 'test-admin-1', MAIL_SMTP_HOST: '', MAIL_FROM: 'Kraken <kraken@firma.example>', INBOX_REQUESTER_FROM_SENDER: '0' });
const req = createRequire(import.meta.url);
let pool, intake, clerk;

const INVOICES = 'rechnung@firma.example';
const SERVICE = 'service@firma.example';
const q = async (s, p) => (await pool.query(s, p)).rows;
let n = 0;
const b64 = (b) => Buffer.from(b).toString('base64').replace(/.{76}/g, '$&\r\n');
/** E-Mail mit Anhängen [name, typ, inhalt] */
const eml = ({ id = `<m${++n}@lieferant.example>`, subject = 'Rechnung', text = 'Anbei.', html, files = [], from = 'Lieferant <re@lieferant.example>' } = {}) =>
  Buffer.from(
    [
      `From: ${from}`, `To: ${INVOICES}`, `Subject: ${subject}`, `Message-ID: ${id}`, 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary=GRENZE', '',
      '--GRENZE', html ? 'Content-Type: text/html; charset=utf-8' : 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', b64(html ?? text),
      ...files.flatMap(([name, type, data]) => ['--GRENZE', `Content-Type: ${type}; name="${name}"`, `Content-Disposition: attachment; filename="${name}"`, 'Content-Transfer-Encoding: base64', '', b64(data)]),
      '--GRENZE--', '',
    ].join('\r\n'),
  );
const objects = (objs) => {
  let out = '%PDF-1.4\n';
  const at = objs.map((o, i) => { const p = out.length; out += `${i + 1} 0 obj${o}endobj\n`; return p; });
  const xref = out.length;
  return Buffer.from(out + `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((p) => String(p).padStart(10, '0') + ' 00000 n \n').join('')}trailer<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`, 'latin1');
};
const stream = (dict, body) => `<<${dict}/Length ${body.length}>>stream\n${body}\nendstream`;
const FONT = '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>';
const head = (res) => ['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>', `<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Contents 4 0 R/Resources<<${res}>>>>`];
/** kleines PDF mit Text */
const pdf = (lines) => objects([...head('/Font<</F1 5 0 R>>'), stream('', `BT /F1 11 Tf 50 780 Td 14 TL ${lines.map((l) => `(${l.replace(/[()\\]/g, '\\$&')}) Tj T*`).join(' ')} ET`), FONT]);
/** 2 KB, aber zehn Millionen Aufrufe: jede Ebene zeichnet die nächste zehnmal */
const bomb = (depth) =>
  objects([...head('/XObject<</X 6 0 R>>'), stream('', '/X Do'), FONT, ...Array.from({ length: depth }, (_, i) => {
    const last = i === depth - 1;
    return stream(`/Type/XObject/Subtype/Form/BBox[0 0 595 842]/Resources<</Font<</F1 5 0 R>>${last ? '' : `/XObject<</X ${7 + i} 0 R>>`}>>`, last ? 'BT /F1 11 Tf 50 700 Td (abc) Tj ET' : '/X Do '.repeat(10));
  })]);
const bill = (no) => pdf(['Lieferant GmbH, Musterweg 1, 12345 Musterstadt', `Rechnungsnummer: ${no}`, 'Rechnungsdatum: 05.08.2025', 'Nettobetrag 100,00 EUR', 'zzgl. 19 % USt 19,00 EUR', 'Rechnungsbetrag 119,00 EUR']);
const BROKEN = Buffer.from('%PDF-1.4\nkaputt');

const deliver = async (raw, to = INVOICES) => {
  const r = await intake.storeMail(raw, { from: 're@lieferant.example', to: [to] });
  if (!r.duplicate) await intake.queueMessage(r.id).catch(() => undefined);
  return r;
};
const state = async (id) => (await q('SELECT state, note, attempts, subject FROM inbox_messages WHERE id = $1', [id]))[0];
const bills = async () => (await q('SELECT vendor_ref FROM vendor_bills ORDER BY id')).map((r) => r.vendor_ref);
const told = () => q(`SELECT user_id, title, body, url FROM notifications WHERE topic = 'inbox.problem' ORDER BY id`);

before(async () => {
  const c = new pg.Client(ADMIN);
  await c.connect();
  await c.query(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`);
  await c.query(`CREATE DATABASE ${NAME}`);
  await c.end();
  const client = req('../dist/db/client.js');
  pool = client.pool;
  // eine gewollte Störung beendet auch ruhende Verbindungen
  pool.on('error', () => {});
  await client.runMigrations();
  await req('../dist/db/seed.js').seed();
  req('../dist/models/index.js').registerAllModels();
  await req('../dist/core/modules.js').loadModules();
  await q('UPDATE companies SET invoice_inbox = $1, support_inbox = $2', [INVOICES, SERVICE]);
  clerk = (await q(`INSERT INTO users (login, name, company_id) SELECT 'buchhaltung@firma.example', 'Buchhaltung', min(id) FROM companies RETURNING id`))[0].id;
  await q(`WITH r AS (INSERT INTO roles (name, permissions) VALUES ('Rechnungsprüfung', '{vendor_bill.read,vendor_bill.write}') RETURNING id) INSERT INTO user_roles (user_id, role_id) SELECT $1, id FROM r`, [clerk]);
  intake = req('../dist/inbox/intake.js');
});
beforeEach(async () => {
  await q('TRUNCATE inbox_messages, vendor_bills, tickets, notifications CASCADE');
});
after(async () => {
  await req('../dist/inbox/reader.js').stopOcr();
  await pool.end();
  const c = new pg.Client(ADMIN);
  await c.connect();
  await c.query(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`);
  await c.end();
});

test('Kaputte E-Mails und Anhänge halten die folgenden nicht auf', async () => {
  const nested = Array.from({ length: 300 }, (_, i) => `Content-Type: multipart/mixed; boundary=b${i}\r\n\r\n--b${i}\r\n`).join('');
  const bad = [Buffer.from('gar keine E-Mail'), Buffer.from(`Subject: tief\r\n${nested}`), Buffer.concat([Buffer.from('Subject: \0\xff\r\n\r\n', 'latin1'), Buffer.alloc(5000)]), eml({ files: [['r.pdf', 'application/pdf', BROKEN]] })];
  const jobs = bad.map((b) => deliver(b));
  await Promise.all([...jobs, deliver(eml({ files: [['gut.pdf', 'application/pdf', bill('RE-1')]] }))]);
  assert.deepEqual(await bills(), ['RE-1']);
  assert.equal((await q(`SELECT 1 FROM inbox_messages WHERE state = 'new'`)).length, 0);
});

test('Nicht verarbeitete Rechnungsmail: Wer Eingangsrechnungen bearbeitet, bekommt eine Nachricht – belanglose Post nicht', async () => {
  const a = await deliver(eml({ subject: 'Rechnung 4711', files: [['r.pdf', 'application/pdf', BROKEN]] }));
  const b = await deliver(eml({ subject: 'Unterlagen', files: [['Rechnung.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'PK…']] }));
  await deliver(eml({ subject: 'Ihre Rechnung steht bereit', text: 'Zum Herunterladen bitte anmelden.' }));
  await deliver(eml({ subject: 'Danke', text: 'Vielen Dank und schöne Feiertage!' }));
  assert.equal((await state(a.id)).state, 'error');
  assert.equal((await state(b.id)).state, 'ignored');
  const t = await told();
  assert.deepEqual(t.map((x) => x.user_id), [clerk, clerk, clerk]);
  assert.match(t[0].title, /Rechnung 4711/);
  assert.equal(t[0].url, `/m/inbox_message/${a.id}`);
  assert.doesNotMatch(t[0].body, /Failed query|insert into/i);
});

test('Zwei Rechnungen in einer E-Mail, eine nicht lesbar: steht als Fehler da und wird gemeldet', async () => {
  const { id } = await deliver(eml({ files: [['a.pdf', 'application/pdf', bill('RE-2')], ['b.pdf', 'application/pdf', BROKEN]] }));
  const s = await state(id);
  assert.deepEqual(await bills(), ['RE-2']);
  assert.equal(s.state, 'error');
  assert.match(s.note, /a\.pdf: .* angelegt\nb\.pdf: Fehler/);
  assert.equal((await told()).length, 1);
});

test('Störung der Datenbank während der Verarbeitung: von selbst nachgeholt, ohne Neustart, nichts doppelt', async () => {
  await q(`CREATE SEQUENCE hits`);
  await q(`CREATE FUNCTION cut() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF nextval('hits') = 1 THEN PERFORM pg_terminate_backend(pg_backend_pid()); END IF; RETURN NEW; END $$`);
  await q(`CREATE TRIGGER cut BEFORE INSERT ON vendor_bill_lines FOR EACH ROW EXECUTE FUNCTION cut()`);
  const { id } = await deliver(eml({ files: [['a.pdf', 'application/pdf', bill('RE-3')]] }));
  await q('DROP FUNCTION cut CASCADE');
  assert.equal((await state(id)).state, 'new', 'noch kein Fehler');
  assert.equal((await told()).length, 0);
  await q(`UPDATE inbox_messages SET updated_at = now() - interval '11 minutes'`);
  await intake.retryPending();
  await intake.inboxIdle();
  assert.equal((await state(id)).state, 'done');
  assert.deepEqual(await bills(), ['RE-3']);
});

test('Datenbank bricht eine Verbindung mitten in einer Transaktion ab: Fehler statt Absturz', async () => {
  const { db } = req('../dist/db/client.js');
  await assert.rejects(
    db.transaction(async (tx) => {
      const { rows } = await tx.execute('SELECT pg_backend_pid() AS pid');
      await q('SELECT pg_terminate_backend($1)', [rows[0].pid]);
      await sleep(100);
      await tx.execute('SELECT 1');
    }),
  );
  assert.equal((await q('SELECT 1 AS a'))[0].a, 1);
});

test('Ticket: Neustart nach dem Anlegen, doppeltes Einreihen – trotzdem nur ein Ticket', async () => {
  // das Ergebnis lässt sich nicht eintragen: dann darf es das Ticket auch noch nicht geben
  await q(`CREATE FUNCTION no() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION USING ERRCODE = '57P01', MESSAGE = 'Störung'; END $$`);
  await q(`CREATE TRIGGER no BEFORE UPDATE ON inbox_messages FOR EACH ROW WHEN (NEW.state <> 'new') EXECUTE FUNCTION no()`);
  const { id } = await deliver(eml({ subject: 'Heizung kalt' }), SERVICE);
  await q('DROP FUNCTION no CASCADE');
  await intake.resumePending();
  await Promise.all([intake.queueMessage(id), intake.queueMessage(id)]);
  assert.equal((await q('SELECT 1 FROM tickets')).length, 1);
  assert.equal((await state(id)).state, 'done');
});

test('Gleiche Message-ID: Wiederholung wird erkannt, eine andere E-Mail oder ein weiterer Empfänger geht nicht verloren', async () => {
  const id = '<immer-gleich@lieferant.example>';
  const first = eml({ id, files: [['a.pdf', 'application/pdf', bill('RE-4')]] });
  assert.equal((await deliver(first)).duplicate, false);
  // derselbe Inhalt, vom Mailserver noch einmal geschickt (andere Kopfzeilen)
  assert.equal((await deliver(Buffer.concat([Buffer.from('Received: from mx\r\n'), first]))).duplicate, true);
  assert.equal((await deliver(eml({ id, files: [['b.pdf', 'application/pdf', bill('RE-5')]] }))).duplicate, false);
  assert.equal((await deliver(first, SERVICE)).duplicate, false);
  assert.equal((await deliver(first, SERVICE)).duplicate, true);
  assert.deepEqual(await bills(), ['RE-4', 'RE-5']);
  assert.equal((await q('SELECT 1 FROM tickets')).length, 1);
});

test('Ticket aus einer reinen HTML-E-Mail enthält den Text; Nullzeichen stören nicht', async () => {
  await deliver(eml({ subject: 'Nur HTML', html: '<p>Die <b>Pumpe</b> ist defekt.</p><p>Bitte melden.</p>' }), SERVICE);
  await deliver(eml({ subject: 'Null', text: 'vor\0nach' }), SERVICE);
  const t = await q('SELECT name, description FROM tickets ORDER BY id');
  assert.match(t[0].description, /Die Pumpe ist defekt\.\s+Bitte melden\./);
  assert.equal(t[1].description, 'vornach');
});

test('HTML neben einem Anhang (ohne Textfassung): Text steht im Ticket', async () => {
  await deliver(eml({ html: '<p>Größe <b>DN 50</b></p>', files: [['plan.pdf', 'application/pdf', BROKEN]] }), SERVICE);
  assert.match((await q('SELECT description FROM tickets'))[0].description, /Größe DN 50/);
});

test('Präpariertes PDF: Server bleibt ansprechbar, die nächste Rechnung wird gelesen', async () => {
  let worst = 0;
  let last = performance.now();
  const beat = setInterval(() => { worst = Math.max(worst, performance.now() - last); last = performance.now(); }, 20);
  const bad = deliver(eml({ files: [['b.pdf', 'application/pdf', bomb(8)]] }));
  const good = deliver(eml({ files: [['g.pdf', 'application/pdf', bill('RE-9')]] }));
  const { id } = await bad;
  await good;
  clearInterval(beat);
  assert.equal((await state(id)).state, 'error');
  assert.deepEqual(await bills(), ['RE-9']);
  assert.ok(worst < 1500, `höchstens ${Math.round(worst)} ms blockiert`);
});

test('PDF, das endlos rechnet: nach der Zeitgrenze geht es weiter', async () => {
  process.env.PDF_TIMEOUT_MS = '1';
  const { id } = await deliver(eml({ files: [['b.pdf', 'application/pdf', bomb(6)]] }));
  delete process.env.PDF_TIMEOUT_MS;
  assert.match((await state(id)).note, /dauerte zu lange/);
});

test('Eigene Benachrichtigung läuft ins Postfach zurück: keine neue Nachricht (kein Kreislauf)', async () => {
  await deliver(eml({ from: 'Kraken <kraken@firma.example>', subject: 'E-Mail ohne lesbaren Beleg: Rechnung' }));
  assert.equal((await told()).length, 0);
});

test('Nach drei Abbrüchen wird aufgegeben und gemeldet', async () => {
  const { id } = await intake.storeMail(eml({ files: [['a.pdf', 'application/pdf', bill('RE-8')]] }), { to: [INVOICES] });
  await q('UPDATE inbox_messages SET attempts = 3');
  await intake.resumePending();
  assert.equal((await state(id)).state, 'error');
  assert.equal((await told()).length, 1);
});

test('Server mitten in der Verarbeitung abgeschossen: der nächste Start holt sie nach, auch ohne SMTP-Empfang', async () => {
  await q(`CREATE FUNCTION slow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(60); RETURN NEW; END $$`);
  await q(`CREATE TRIGGER slow BEFORE INSERT ON vendor_bill_lines FOR EACH ROW EXECUTE FUNCTION slow()`);
  const a = await intake.storeMail(eml({ files: [['a.pdf', 'application/pdf', bill('RE-6')]] }), { to: [INVOICES] });
  const b = await intake.storeMail(eml({ files: [['b.pdf', 'application/pdf', bill('RE-7')]] }), { to: [INVOICES] });
  const start = () => spawn(process.execPath, [fileURLToPath(new URL('../dist/main.js', import.meta.url))], { cwd: path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), env: { ...process.env, PORT: '3881', JWT_SECRET: 'x'.repeat(40), DISABLE_JOBS: '1', DISABLE_MAILER: '1', INBOX_SMTP_PORT: '' }, stdio: 'ignore' });
  const until = async (check, what) => {
    for (const end = Date.now() + 30_000; Date.now() < end; await sleep(100)) if (await check()) return;
    assert.fail(`nicht eingetreten: ${what}`);
  };
  const sleeping = () => q(`SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'PgSleep'`);
  let server = start();
  try {
    await until(async () => (await sleeping()).length, 'Verarbeitung läuft');
    server.kill('SIGKILL');
    for (const { pid } of await sleeping()) await q('SELECT pg_terminate_backend($1)', [pid]);
    await q('DROP FUNCTION slow CASCADE');
    assert.deepEqual([(await state(a.id)).state, await bills()], ['new', []]);
    server = start();
    await until(async () => (await state(b.id)).state === 'done', 'nachgeholt');
    assert.deepEqual([(await state(a.id)).state, await bills()], ['done', ['RE-6', 'RE-7']]);
  } finally {
    server.kill('SIGKILL');
  }
});
