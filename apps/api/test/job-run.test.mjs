/**
 * Die regelmäßigen Aufgaben wirklich ausführen (runAttendanceJobs wie im Betrieb, eigene Datenbank, gestellte Uhr):
 * alles ab 6 Uhr läuft, nichts schlägt fehl, die Erinnerung an ungeprüfte Tage kommt einmal.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import pg from 'pg';

const BASE = process.env.TEST_DATABASE_URL ?? 'postgres://erp:erp@localhost:5432/erp_test';
const NAME = 'erp_jobs_test';
const URL_ = BASE.replace(/\/[^/]*$/, `/${NAME}`);
const ADMIN = BASE.replace(/\/[^/]*$/, '/postgres');
const dist = (p) => JSON.stringify(path.join(import.meta.dirname, '..', 'dist', p));

const q = async (sql, params, url = URL_) => {
  const c = new pg.Client(url);
  await c.connect();
  try {
    return (await c.query(sql, params)).rows;
  } finally {
    await c.end();
  }
};
const node = (code) => {
  const r = spawnSync(process.execPath, ['-e', `(async () => { ${code} })().catch((e) => { console.error(e); process.exit(1); });`], {
    env: { ...process.env, DATABASE_URL: URL_, ADMIN_PASSWORD: 'test-admin-1' },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(r.status, 0, r.stderr);
};
/** ein Lauf um diese Uhrzeit (Uhr des Servers; die Datenbank behält ihre) */
const runAt = (at) =>
  node(`
    require('node:test').mock.timers.enable({ apis: ['Date'], now: Date.parse(${JSON.stringify(at)}) });
    const { pool } = require(${dist('db/client.js')});
    await require(${dist('attendance/jobs.js')}).runAttendanceJobs();
    await pool.end();`);
const reminders = () => q(`SELECT title, url FROM notifications WHERE topic = 'attendance.review'`);
const jobs = async () => (await q('SELECT job FROM job_runs ORDER BY job')).map((r) => r.job);

before(async () => {
  await q(`DROP DATABASE IF EXISTS ${NAME}`, [], ADMIN);
  await q(`CREATE DATABASE ${NAME}`, [], ADMIN);
  node(`
    const { pool, runMigrations } = require(${dist('db/client.js')});
    await runMigrations();
    await require(${dist('db/seed.js')}).seed();
    await pool.end();`);
  const [e] = await q(`INSERT INTO employees (first_name, last_name, weekly_hours, company_id) VALUES ('Test', 'Person', 40, (SELECT min(id) FROM companies)) RETURNING id`);
  await q(`INSERT INTO attendances (employee_id, check_in, check_out, source, check_out_source, auto_closed) VALUES ($1, '2025-08-05T08:00:00+02:00', '2025-08-05T16:30:00+02:00', 'app', 'auto', true)`, [e.id]);
});
after(() => q(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`, [], ADMIN));

test('Vor 6 Uhr keine Erinnerungen, danach laufen alle Aufgaben fehlerfrei und jede Erinnerung kommt einmal', async () => {
  await runAt('2025-08-28T05:30:00+02:00');
  assert.ok((await jobs()).includes('attendance_auto_close'));
  assert.ok(!(await jobs()).includes('attendance_review_remind'));

  await runAt('2025-08-28T06:05:00+02:00');
  const ran = await jobs();
  for (const j of ['attendance_review_remind', 'task_deadline_reminders', 'fleet_remind', 'lms_reminders', 'reorder_refresh', 'contracts', 'privacy_remind', 'directory_sync']) assert.ok(ran.includes(j), j);
  assert.deepEqual(await q('SELECT job, error FROM job_runs WHERE error IS NOT NULL'), []);
  const once = [{ title: 'Vor dem Lohnexport: ein Tag ist noch nicht geprüft', url: '/zeiten/pruefen?monat=2025-08' }];
  assert.deepEqual(await reminders(), once);

  await runAt('2025-08-28T06:20:00+02:00');
  await runAt('2025-08-29T08:00:00+02:00');
  assert.deepEqual(await reminders(), once);
});
