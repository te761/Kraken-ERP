/**
 * Betrieb: Sicherung, Wiederherstellung, Aufbewahrung (scripts/backup.sh, restore.sh, drop-old-db.sh) gegen eine eigene kleine Datenbank,
 * ohne Docker (KRAKEN_DIRECT_DB). Der Docker-Weg verwendet dieselben Skripte mit docker compose exec.
 */
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';

const BASE = process.env.TEST_DATABASE_URL ?? 'postgres://erp:erp@localhost:5432/erp_test';
const ROOT = path.join(import.meta.dirname, '..', '..', '..');
const NAME = 'erp_ops_test';
const URL_ = BASE.replace(/\/[^/]*$/, `/${NAME}`);
const ADMIN = BASE.replace(/\/[^/]*$/, '/postgres');
let dir;

const run = (script, args = [], env = {}) =>
  spawnSync('bash', [path.join(ROOT, 'scripts', script), ...args], {
    env: { ...process.env, KRAKEN_DIRECT_DB: URL_, BACKUP_DIR: dir, ...env },
    encoding: 'utf8',
  });
const q = async (sql, url = URL_) => {
  const c = new pg.Client(url);
  await c.connect();
  try {
    return (await c.query(sql)).rows;
  } finally {
    await c.end();
  }
};
const backups = () => readdirSync(dir).filter((n) => /^\d{4}-\d\d-\d\d_\d{6}(-\d+)?$/.test(n)).sort();
const value = async () => (await q('SELECT v FROM thing ORDER BY id'))[0].v;

describe('Betrieb: Sicherung und Wiederherstellung', () => {
  before(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'kraken-backup-'));
    await q(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`, ADMIN);
    await q(`CREATE DATABASE ${NAME}`, ADMIN);
    await q(`CREATE TABLE backup_log (id serial primary key, at timestamptz not null default now(), kind varchar(10) not null, ok boolean not null default true, size_bytes bigint, location varchar(300), note text);
             CREATE TABLE thing (id serial primary key, v text); INSERT INTO thing (v) VALUES ('vorher')`);
  });
  after(async () => {
    rmSync(dir, { recursive: true, force: true });
    for (const r of await q(`SELECT datname FROM pg_database WHERE datname LIKE '${NAME}%'`, ADMIN)) await q(`DROP DATABASE "${r.datname}" WITH (FORCE)`, ADMIN);
  });

  test('Sicherung legt Dump, Prüfsummen und Protokoll an', async () => {
    const r = run('backup.sh', [], { KRAKEN_SKIP_NODERED: '1' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const [b] = backups();
    assert.ok(b);
    const files = readdirSync(path.join(dir, b));
    assert.ok(files.includes('db.dump') && files.includes('SHA256SUMS') && files.includes('INFO.txt'));
    const log = await q(`SELECT ok, kind, size_bytes FROM backup_log WHERE kind = 'backup'`);
    assert.equal(log.length, 1);
    assert.equal(log[0].ok, true);
    assert.ok(Number(log[0].size_bytes) > 0);
  });

  test('Wiederherstellung stellt den Stand her, sichert den jetzigen vorher und behält die alte Datenbank', async () => {
    const [b] = backups();
    await q(`UPDATE thing SET v = 'nachher'`);
    assert.equal(await value(), 'nachher');
    const r = run('restore.sh', [path.join(dir, b), '--yes'], { KRAKEN_SKIP_NODERED: '1' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(await value(), 'vorher');
    assert.equal(backups().length, 2, 'Sicherung des Stands vor der Wiederherstellung');
    const old = (await q(`SELECT datname FROM pg_database WHERE datname LIKE '${NAME}_old_%'`, ADMIN))[0];
    assert.ok(old, 'alte Datenbank bleibt');
    const oldUrl = BASE.replace(/\/[^/]*$/, `/${old.datname}`);
    assert.equal((await q('SELECT v FROM thing', oldUrl))[0].v, 'nachher');
    const bad = run('drop-old-db.sh', ['postgres']);
    assert.notEqual(bad.status, 0, 'nur von restore.sh angelegte Datenbanken');
    assert.equal(run('drop-old-db.sh', [old.datname]).status, 0);
    assert.equal((await q(`SELECT 1 FROM pg_database WHERE datname = '${old.datname}'`, ADMIN)).length, 0);
    const log = await q(`SELECT kind FROM backup_log ORDER BY id`);
    assert.ok(log.some((x) => x.kind === 'restore'));
  });

  test('Beschädigte oder unbrauchbare Sicherung wird abgelehnt, die Datenbank bleibt unverändert', async () => {
    await q(`UPDATE thing SET v = 'lebt'`);
    // Prüfsumme stimmt nicht
    const [b] = backups();
    const broken = path.join(dir, 'kaputt1');
    mkdirSync(broken);
    writeFileSync(path.join(broken, 'db.dump'), readFileSync(path.join(dir, b, 'db.dump')));
    writeFileSync(path.join(broken, 'SHA256SUMS'), '0'.repeat(64) + '  db.dump\n');
    let r = run('restore.sh', [broken, '--yes'], { KRAKEN_SKIP_NODERED: '1' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Prüfsummen/);
    assert.equal(await value(), 'lebt');
    // Prüfsumme stimmt, Inhalt ist kein Dump
    const junk = path.join(dir, 'kaputt2');
    mkdirSync(junk);
    writeFileSync(path.join(junk, 'db.dump'), 'kein dump');
    const sum = spawnSync('sha256sum', ['db.dump'], { cwd: junk, encoding: 'utf8' }).stdout;
    writeFileSync(path.join(junk, 'SHA256SUMS'), sum);
    r = run('restore.sh', [junk, '--yes'], { KRAKEN_SKIP_NODERED: '1' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /unverändert/);
    assert.equal(await value(), 'lebt');
    assert.equal((await q(`SELECT 1 FROM pg_database WHERE datname LIKE '${NAME}_restore_%'`, ADMIN)).length, 0, 'Zwischen-Datenbank wird entfernt');
    rmSync(broken, { recursive: true });
    rmSync(junk, { recursive: true });
  });

  test('Aufbewahrung entfernt alte Sicherungen, die neuesten bleiben; ein fehlgeschlagener Zweitkopie-Befehl gibt Exit 2', async () => {
    for (const d of ['2020-01-01_000000', '2020-01-02_000000', '2020-01-03_000000', '2020-01-04_000000']) mkdirSync(path.join(dir, d));
    const r = run('backup.sh', [], { KRAKEN_SKIP_NODERED: '1', BACKUP_KEEP_DAYS: '14', BACKUP_KEEP_MIN: '3' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const left = backups();
    assert.equal(left.filter((n) => n.startsWith('2020')).length, 0, 'alte Sicherungen entfernt');
    assert.ok(left.length >= 3);
    const before = backups().length;
    const r2 = run('backup.sh', [], { KRAKEN_SKIP_NODERED: '1', BACKUP_AFTER_CMD: 'false' });
    assert.equal(r2.status, 2, r2.stdout + r2.stderr);
    assert.equal(backups().length, before + 1, 'Sicherung bleibt liegen');
    const log = await q(`SELECT ok, note FROM backup_log ORDER BY id DESC LIMIT 1`);
    assert.equal(log[0].ok, false);
    assert.match(log[0].note, /zweiten Ort/);
  });

  test('Schlägt die Sicherung fehl (Datenbank nicht erreichbar), bleibt kein Rest liegen und der Exit-Code ist 1', () => {
    const before = backups().length;
    const r = spawnSync('bash', [path.join(ROOT, 'scripts', 'backup.sh')], {
      env: { ...process.env, KRAKEN_DIRECT_DB: BASE.replace(/\/[^/]*$/, '/gibt_es_nicht'), BACKUP_DIR: dir, KRAKEN_SKIP_NODERED: '1' },
      encoding: 'utf8',
    });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.equal(backups().length, before);
    assert.ok(!existsSync(path.join(dir, '.part')));
  });

  test('Zwei Sicherungen in derselben Sekunde überschreiben sich nicht', () => {
    const before = backups().length;
    const a = run('backup.sh', [], { KRAKEN_SKIP_NODERED: '1' });
    const b = run('backup.sh', [], { KRAKEN_SKIP_NODERED: '1' });
    assert.equal(a.status, 0, a.stderr);
    assert.equal(b.status, 0, b.stderr);
    assert.equal(backups().length, before + 2);
  });
});
