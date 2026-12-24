/**
 * Sicherung und Wiederherstellung einer echten Kraken-Datenbank (alle Migrationen, Dateien), nicht nur einer kleinen Probetabelle:
 * Kommt alles unverändert zurück, und arbeitet der Server danach weiter – auch auf einem anderen Datenbankserver,
 * dessen Transaktions-IDs wieder vorn beginnen (events/rebase.ts)?
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';

const BASE = process.env.TEST_DATABASE_URL ?? 'postgres://erp:erp@localhost:5432/erp_test';
const NAME = 'erp_restore_test';
const at = (db) => BASE.replace(/\/[^/]*$/, `/${db}`);
const ROOT = path.join(import.meta.dirname, '..', '..', '..');
const PORT = 3877;
const API = `http://127.0.0.1:${PORT}/api`;
const dir = mkdtempSync(path.join(tmpdir(), 'kraken-restore-'));
let server;

const q = async (sql, params, db = NAME) => {
  const c = new pg.Client(at(db));
  await c.connect();
  try {
    return (await c.query(sql, params)).rows;
  } finally {
    await c.end();
  }
};
const script = (name, ...args) => spawnSync('bash', [path.join(ROOT, 'scripts', name), ...args], { env: { ...process.env, KRAKEN_DIRECT_DB: at(NAME), BACKUP_DIR: dir, BACKUP_AFTER_CMD: '' }, encoding: 'utf8' });
const backups = () => readdirSync(dir).sort();
const dropAll = async () => {
  for (const r of await q(`SELECT datname FROM pg_database WHERE datname LIKE '${NAME}%'`, [], 'postgres')) await q(`DROP DATABASE "${r.datname}" WITH (FORCE)`, [], 'postgres');
};
async function start() {
  let log = '';
  server = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'dist', 'main.js')], {
    env: { ...process.env, PORT: String(PORT), DATABASE_URL: at(NAME), ADMIN_PASSWORD: 'test-admin-1', DISABLE_JOBS: '1', DISABLE_MAILER: '1', INBOX_SMTP_PORT: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const s of [server.stdout, server.stderr]) s.on('data', (d) => (log += d));
  for (let i = 0; i < 300; i++) {
    if (server.exitCode !== null) break;
    if (await fetch(`${API}/health`).then((r) => r.ok, () => false)) {
      const { token } = await (await fetch(`${API}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ login: 'admin@example.com', password: 'test-admin-1' }) })).json();
      return async (method, url, body) => {
        const r = await fetch(API + url, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
        const data = await r.json();
        assert.ok(r.ok, JSON.stringify(data));
        return data;
      };
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('API startet nicht:\n' + log);
}
async function stop() {
  if (!server || server.exitCode !== null) return;
  const gone = new Promise((r) => server.once('exit', r));
  server.kill('SIGKILL');
  await gone;
}
const until = async (what, f) => {
  for (let i = 0; i < 200; i++) {
    if (await f()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(`${what}: nicht eingetreten`);
};
const noteCount = async (id) => (await q(`SELECT 1 FROM messages WHERE model = 'partner' AND record_id = $1 AND body LIKE '%Regel lief%'`, [id])).length;

/** Inhalt aller Tabellen (außer dem Betriebsprotokoll), Zählerstände, Funktionen, Trigger, Indizes */
async function fingerprint() {
  const out = {};
  for (const { t } of await q(`SELECT format('%I.%I', nspname, relname) AS t FROM pg_class c JOIN pg_namespace n ON n.oid = relnamespace WHERE relkind = 'r' AND nspname IN ('public', 'drizzle') AND relname <> 'backup_log'`)) {
    out[t] = (await q(`SELECT count(*) || ' ' || coalesce(md5(string_agg(md5(t::text), '' ORDER BY md5(t::text))), '') AS h FROM ${t} t`))[0].h;
  }
  const list = async (key, sql) => (out[key] = (await q(sql)).map((r) => r.v).sort());
  await list('Zähler', `SELECT sequencename || ' ' || coalesce(last_value, 0) AS v FROM pg_sequences WHERE sequencename <> 'backup_log_id_seq'`);
  await list('Funktionen', `SELECT p.oid::regprocedure || ' ' || md5(prosrc) AS v FROM pg_proc p WHERE pronamespace = 'public'::regnamespace`);
  await list('Trigger', `SELECT tgrelid::regclass || ' ' || tgname || ' ' || tgenabled::text AS v FROM pg_trigger WHERE NOT tgisinternal`);
  await list('Indizes', `SELECT indexrelid::regclass || ' ' || indisvalid AS v FROM pg_index i JOIN pg_class c ON c.oid = indexrelid WHERE relnamespace = 'public'::regnamespace`);
  await list('Regeln', `SELECT conrelid::regclass || ' ' || conname || ' ' || convalidated AS v FROM pg_constraint WHERE connamespace = 'public'::regnamespace`);
  return out;
}

before(async () => {
  await dropAll();
  await q(`CREATE DATABASE ${NAME}`, [], 'postgres');
});
after(async () => {
  await stop();
  rmSync(dir, { recursive: true, force: true });
  await dropAll();
});

test('Echte Datenbank: alles kommt unverändert zurück, Automatisierungen und Anbindungen laufen auch auf einem neuen Server weiter', async () => {
  let api = await start();
  await api('POST', '/models/automation', { enabled: true, name: 'Prüfregel', trigger: 'created', model: 'partner', spec: { actions: [{ type: 'note', text: 'Regel lief' }] } });
  const first = (await api('POST', '/models/partner', { name: 'Vor der Sicherung GmbH', isCustomer: true })).id;
  await until('Regel vor der Sicherung', () => noteCount(first));
  const photo = randomBytes(300_000);
  await q(`INSERT INTO attachments (model, record_id, name, mime_type, size, data) VALUES ('partner', $1, 'foto.jpg', 'image/jpeg', $2, $3)`, [first, photo.length, photo]);
  const { cursor } = await api('GET', '/events');
  await stop();

  // wie auf einem alten Server mit vielen Transaktionen; eine Änderung hat die Regel noch nicht gesehen
  const [{ id: unseen }] = await q(`INSERT INTO partners (name, is_customer) VALUES ('Noch ungelesen GmbH', true) RETURNING id`);
  const OLD = 5_000_000_000n;
  await q(`UPDATE events SET xact_id = (xact_id::text::bigint + $1::bigint)::text::xid8`, [String(OLD)]);
  await q(`UPDATE automation_cursor SET xact_id = (xact_id::text::bigint + $1::bigint)::text::xid8`, [String(OLD)]);
  const [x, id] = cursor.split(':');
  const oldCursor = `${BigInt(x) + OLD}:${id}`;

  const before_ = await fingerprint();
  assert.ok(Object.keys(before_).length > 200);
  let r = script('backup.sh');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const [saved] = backups();
  await q(`DELETE FROM attachments`);
  await q(`UPDATE partners SET name = 'nach der Sicherung'`);

  // währenddessen verbindet sich die laufende API immer wieder neu
  const busy = spawn('bash', ['-c', 'while :; do psql "$U" -XAtqc "select pg_sleep(0.2)" >/dev/null 2>&1; done'], { env: { ...process.env, U: at(NAME) }, stdio: 'ignore' });
  try {
    r = script('restore.sh', path.join(dir, saved), '--yes');
  } finally {
    busy.kill();
  }
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /API neu starten/);
  assert.deepEqual(await fingerprint(), before_);
  assert.ok((await q(`SELECT data FROM attachments WHERE name = 'foto.jpg'`))[0].data.equals(photo));

  api = await start();
  await until('Regel für die ungelesene Änderung', () => noteCount(unseen));
  const later = (await api('POST', '/models/partner', { name: 'Nach dem Umzug GmbH', isCustomer: true })).id;
  await until('Regel für eine neue Änderung', () => noteCount(later));
  assert.deepEqual([await noteCount(first), await noteCount(unseen), await noteCount(later)], [1, 1, 1], 'nichts doppelt');
  // eine Anbindung fragt mit ihrem alten Stand weiter
  const seen = (await api('GET', `/events?after=${oldCursor}&models=partner`)).events.filter((e) => e.op === 'create' || e.op === 'insert' || e.op === 'created').map((e) => e.recordId);
  assert.deepEqual(seen, [unseen, later]);
  // ein weiterer Neustart stellt nichts mehr um
  const stand = await q(`SELECT xact_id, id FROM events ORDER BY id`);
  await stop();
  await start();
  assert.deepEqual((await q(`SELECT xact_id, id FROM events ORDER BY id`)).slice(0, stand.length), stand);
  await stop();
});

test('Beschädigte Datenbank: Sicherung vorher lässt sich überspringen, die alte Datenbank bleibt; unbekannte Angaben ändern nichts', async () => {
  const [saved] = backups();
  const count = backups().length;
  let r = script('restore.sh', path.join(dir, saved), '--jes');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Unbekannte Angabe/);
  r = script('restore.sh', path.join(dir, saved), '--skip-backup', '--yes');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(backups().length, count, 'keine weitere Sicherung');
  const old = await q(`SELECT datallowconn FROM pg_database WHERE datname LIKE '${NAME}_old_%'`, [], 'postgres');
  assert.deepEqual(old.map((x) => x.datallowconn), [true, true]);
});
