/**
 * SMTP-Empfang (Rechnungseingang/Kundendienst) gegen Überlastung – ohne Datenbank: der Empfang wird mit Ersatz-Bausteinen betrieben,
 * die Verbindung ist echtes TCP. Geprüft werden die Grenzen, die ein einzelner Rechner im Netz sonst umgehen könnte.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createRequire } from 'node:module';

const { createSmtpServer, limitsFromEnv } = createRequire(import.meta.url)('../dist/inbox/smtp.js');

const servers = [];
after(() => Promise.all(servers.map((s) => new Promise((r) => s.close(r)))));

function fakeDeps(over = {}) {
  const d = { stored: [], queued: [], backlogNow: 0, usedToday: 0, known: (a) => a.endsWith('@firma.example') };
  Object.assign(d, {
    acceptsRecipient: async (a) => d.known(a),
    storeMail: async (raw, env) => { d.stored.push({ raw, env }); return { id: d.stored.length, duplicate: false }; },
    queueMessage: async (id) => { d.queued.push(id); },
    backlog: () => d.backlogNow,
    bytesLastDay: async () => d.usedToday,
    ...over,
  });
  return d;
}

async function start(deps, limits = {}, env = {}) {
  const server = createSmtpServer(deps, { ...limitsFromEnv({}), ...limits }, env);
  servers.push(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return server.server.address().port;
}

/** Eine SMTP-Sitzung: jede Zeile abschicken, die Antwort (letzte Zeile mit Code) abwarten. Erste Antwort = Begrüßung. */
function talk(port, commands, { chunked = false } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    const replies = [];
    let buf = '';
    let i = 0;
    const send = async () => {
      if (i >= commands.length) return sock.end();
      const c = commands[i++];
      if (typeof c === 'function') await c(sock);
      else sock.write(c + '\r\n');
    };
    sock.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (/^\d{3} /.test(line)) {
          replies.push(line);
          void send();
        }
      }
    });
    sock.on('close', () => resolve(replies));
    sock.on('error', reject);
    setTimeout(() => { sock.destroy(); resolve(replies); }, 20_000).unref();
  });
}

const mail = (to = 'rechnung@firma.example') => ['EHLO test', 'MAIL FROM:<lieferant@example.org>', `RCPT TO:<${to}>`, 'DATA', 'Subject: x\r\n\r\nHallo Welt\r\n.', 'QUIT'];
const codes = (r) => r.map((l) => l.slice(0, 3));

test('Normale Mail: gespeichert, bestätigt, zur Verarbeitung eingereiht', async () => {
  const deps = fakeDeps();
  const r = await talk(await start(deps), mail());
  assert.deepEqual(codes(r).slice(0, 6), ['220', '250', '250', '250', '354', '250'], r.join('\n'));
  assert.match(r[5], /Gespeichert \(#1\)/);
  assert.equal(deps.stored.length, 1);
  assert.match(deps.stored[0].raw.toString(), /Hallo Welt/);
  assert.deepEqual(deps.stored[0].env, { from: 'lieferant@example.org', to: ['rechnung@firma.example'] });
  assert.deepEqual(deps.queued, [1]);
});

test('Unbekannter Empfänger wird abgelehnt (550), Datenbankfehler ist vorübergehend (451)', async () => {
  const r = await talk(await start(fakeDeps()), mail('fremd@andere.example'));
  assert.equal(codes(r)[3], '550');
  const down = await talk(await start(fakeDeps({ acceptsRecipient: async () => { throw new Error('db'); } })), mail());
  assert.equal(codes(down)[3], '451');
});

test('Zu große Mail: nur bis zur Grenze im Speicher, nichts gespeichert, 552 – auch wenn der Absender die Grenze ignoriert', async () => {
  const deps = fakeDeps();
  const MB = 1024 * 1024;
  const port = await start(deps, { maxSize: 2 * MB });
  if (global.gc) global.gc();
  const rss0 = process.memoryUsage.rss();
  let peak = rss0;
  const flood = async (sock) => {
    const chunk = Buffer.alloc(MB, 'A');
    chunk.write('\r\n', chunk.length - 2);
    // 250 MB gegen eine Grenze von 2 MB. Gemessen wird der ganze Testprozess – auch die sendende Seite puffert hier –, daher
    // eine großzügige Schranke: Wer die ganze Mail sammelt, wächst um mindestens die gesendeten 250 MB.
    for (let i = 0; i < 250; i++) {
      if (!sock.write(chunk)) await new Promise((r) => sock.once('drain', r));
      peak = Math.max(peak, process.memoryUsage.rss());
    }
    sock.write('\r\n.\r\n');
  };
  const r = await talk(port, ['EHLO test', 'MAIL FROM:<a@example.org>', 'RCPT TO:<rechnung@firma.example>', 'DATA', flood, 'QUIT']);
  assert.ok(r.some((l) => /^552 /.test(l)), r.join('\n'));
  assert.equal(deps.stored.length, 0, 'nichts gespeichert');
  assert.deepEqual(deps.queued, []);
  const growth = (peak - rss0) / MB;
  assert.ok(growth < 120, `Speicher wuchs um ${growth.toFixed(0)} MB (vorher: so viel wie gesendet, hier 250 MB)`);
});

test('Mails je Minute und Rechner begrenzt: danach 451 „später erneut“', async () => {
  const deps = fakeDeps();
  const port = await start(deps, { perMinute: 3 });
  const r = await talk(port, ['EHLO test', ...Array.from({ length: 5 }, () => ['MAIL FROM:<a@example.org>', 'RSET']).flat(), 'QUIT']);
  const mailFrom = r.filter((_, i) => i >= 2 && (i - 2) % 2 === 0).map((l) => l.slice(0, 3)).slice(0, 5);
  assert.deepEqual(mailFrom, ['250', '250', '250', '451', '451'], r.join('\n'));
});

test('Stau bei der Verarbeitung und Tagesgrenze: 452, solange es nicht weitergeht', async () => {
  const busy = fakeDeps();
  busy.backlogNow = 50;
  const a = await talk(await start(busy, { maxBacklog: 50 }), mail());
  assert.equal(codes(a)[2], '452');
  assert.match(a[2], /ausgelastet/);
  const full = fakeDeps();
  full.usedToday = 5 * 1024 * 1024;
  const b = await talk(await start(full, { dailyBytes: 5 * 1024 * 1024 }), mail());
  assert.equal(codes(b)[2], '452');
  assert.match(b[2], /Tagesgrenze/);
  const err = await talk(await start(fakeDeps({ bytesLastDay: async () => { throw new Error('db'); } })), mail());
  assert.equal(codes(err)[2], '451', 'Datenbankfehler: vorübergehend, nichts annehmen');
  assert.equal(busy.stored.length + full.stored.length, 0);
});

test('Gleichzeitige Verbindungen begrenzt', async () => {
  const port = await start(fakeDeps(), { maxClients: 2 });
  const socks = await Promise.all(Array.from({ length: 6 }, () => new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    s.once('data', (d) => resolve({ s, first: String(d).slice(0, 3) }));
    s.on('error', () => resolve({ s, first: 'ERR' }));
  })));
  const ok = socks.filter((x) => x.first === '220').length;
  socks.forEach((x) => x.s.destroy());
  assert.ok(ok >= 1 && ok <= 2, `${ok} Verbindungen angenommen`);
  assert.ok(socks.some((x) => x.first === '421'), 'die übrigen bekommen 421');
});

test('Nur erlaubte Rechner (INBOX_SMTP_ALLOW)', async () => {
  const r = await talk(await start(fakeDeps(), {}, { INBOX_SMTP_ALLOW: '203.0.113.0/24' }), ['QUIT']);
  assert.equal(r[0].slice(0, 3), '554');
  const ok = await talk(await start(fakeDeps(), {}, { INBOX_SMTP_ALLOW: '127.0.0.0/8' }), ['QUIT']);
  assert.equal(ok[0].slice(0, 3), '220');
});

test('Anmeldung: falsche Zugangsdaten werden gezählt, danach gesperrt; richtige gehen vorher durch', async () => {
  const env = { INBOX_SMTP_USER: 'relay', INBOX_SMTP_PASSWORD: 'geheim-passwort' };
  const plain = (u, p) => `AUTH PLAIN ${Buffer.from(`\0${u}\0${p}`).toString('base64')}`;
  const port = await start(fakeDeps(), { authFailures: 3 }, env);
  const good = await talk(port, ['EHLO test', plain('relay', 'geheim-passwort'), 'QUIT']);
  assert.equal(good[2].slice(0, 3), '235');
  const bad = await talk(port, ['EHLO test', plain('relay', 'falsch1'), plain('relay', 'falsch2'), plain('relay', 'falsch3'), plain('relay', 'falsch4'), 'QUIT']);
  assert.deepEqual(codes(bad).slice(2, 6), ['535', '535', '535', '454'], bad.join('\n'));
  const after = await talk(port, ['EHLO test', plain('relay', 'geheim-passwort'), 'QUIT']);
  assert.equal(after[2].slice(0, 3), '454', 'gesperrt – auch mit dem richtigen Passwort (10 Minuten)');
  // ohne Zugangsdaten in der Umgebung gibt es kein AUTH
  const open = await talk(await start(fakeDeps()), ['EHLO test', 'QUIT']);
  assert.ok(!open.join('\n').includes('AUTH'));
});

test('Grenzen aus der Umgebung, mit sinnvollen Vorgaben', () => {
  assert.deepEqual(limitsFromEnv({}), { maxSize: 30 * 1024 * 1024, maxClients: 10, perMinute: 120, maxBacklog: 50, dailyBytes: 3000 * 1024 * 1024, authFailures: 10 });
  const l = limitsFromEnv({ INBOX_SMTP_MAX_CLIENTS: '3', INBOX_SMTP_RATE: '20', INBOX_SMTP_BACKLOG: '5', INBOX_SMTP_DAILY_MB: '100' });
  assert.deepEqual([l.maxClients, l.perMinute, l.maxBacklog, l.dailyBytes], [3, 20, 5, 100 * 1024 * 1024]);
  assert.equal(limitsFromEnv({ INBOX_SMTP_RATE: 'abc', INBOX_SMTP_MAX_CLIENTS: '' }).perMinute, 120, 'ungültig oder leer: Vorgabe');
});
