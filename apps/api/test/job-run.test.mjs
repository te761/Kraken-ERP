/**
 * Die regelmäßigen Aufgaben wirklich ausführen (runAttendanceJobs wie im Betrieb, eigene Datenbank, gestellte Uhr):
 * alles ab 6 Uhr läuft, nichts schlägt fehl, die Erinnerung an ungeprüfte Tage kommt einmal. Dazu der Wächter (jobwatch.ts):
 * Was ausbleibt oder fehlschlägt, wird den Administratoren einmal gemeldet.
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
const DIST = path.join(import.meta.dirname, '..', 'dist');

const q = async (sql, params, url = URL_) => {
  const c = new pg.Client(url);
  await c.connect();
  try {
    return (await c.query(sql, params)).rows;
  } finally {
    await c.end();
  }
};
/** festes Programm in eigenem Prozess; Werte nur über die Umgebung, nicht im Programmtext */
const node = (code, env = {}) => {
  const r = spawnSync(process.execPath, ['-e', code], {
    env: { ...process.env, ...env, DIST, DATABASE_URL: URL_, ADMIN_PASSWORD: 'test-admin-1' },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(r.status, 0, r.stderr);
};
/** ein Lauf um diese Uhrzeit (Uhr des Servers; die Datenbank behält ihre) */
const runAt = (at) =>
  node(
    `require('node:test').mock.timers.enable({ apis: ['Date'], now: Date.parse(process.env.RUN_AT) });
    const { pool } = require(process.env.DIST + '/db/client.js');
    require(process.env.DIST + '/attendance/jobs.js').runAttendanceJobs().then(() => pool.end());`,
    { RUN_AT: at },
  );
const reminders = () => q(`SELECT title, url FROM notifications WHERE topic = 'attendance.review'`);
const jobs = async () => (await q('SELECT job FROM job_runs ORDER BY job')).map((r) => r.job);

before(async () => {
  await q(`DROP DATABASE IF EXISTS ${NAME}`, [], ADMIN);
  await q(`CREATE DATABASE ${NAME}`, [], ADMIN);
  node(`
    const { pool, runMigrations } = require(process.env.DIST + '/db/client.js');
    runMigrations()
      .then(() => require(process.env.DIST + '/db/seed.js').seed())
      .then(() => pool.end());`);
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

/** ein Durchgang des Wächters mit allen Aufgaben des Betriebs */
const watch = () =>
  node(`
    const { pool } = require(process.env.DIST + '/db/client.js');
    const { JOBS } = require(process.env.DIST + '/attendance/jobs.js');
    require(process.env.DIST + '/core/modules.js').loadModules()
      .then(() => require(process.env.DIST + '/attendance/jobwatch.js').watchJobs(JOBS))
      .then(() => pool.end());`);
const alarms = () => q(`SELECT title, body, url FROM notifications WHERE topic = 'system.jobs' ORDER BY id`);
/** Uhr der Datenbank lässt sich nicht stellen: dafür die Zeiten verschieben */
const age = (hours, where = 'true') =>
  q(`UPDATE job_runs SET ok_at = ok_at - make_interval(hours => $1), failed_at = failed_at - make_interval(hours => $1), expected_since = expected_since - make_interval(hours => $1), notified_at = notified_at - make_interval(hours => $1) WHERE ${where}`, [hours]);

test('Wächter: meldet ausgebliebene, nie gelaufene und fehlgeschlagene Aufgaben einmal, nach einer Pause des Servers nichts', async () => {
  await watch();
  assert.deepEqual(await alarms(), [], 'alles gerade gelaufen');
  const known = await q(`SELECT count(*)::int AS n FROM job_runs WHERE expected_since IS NOT NULL`);
  assert.ok(known[0].n >= 20, 'alle Aufgaben werden überwacht');

  // 25 Stunden sind noch in Ordnung (Zeitumstellung), 27 nicht mehr
  await age(25, `job = 'fleet_remind'`);
  await watch();
  assert.deepEqual(await alarms(), []);
  await age(2, `job = 'fleet_remind'`);
  await q(`UPDATE job_runs SET ok_at = NULL, last_day = NULL, expected_since = now() - interval '27 hours' WHERE job = 'contracts'`);
  await q(`UPDATE job_runs SET failed_at = now(), error = 'kaputt' WHERE job = 'lms_reminders'`);
  await watch();
  await watch();
  const [a, ...more] = await alarms();
  assert.equal(more.length, 0, 'nur einmal');
  assert.equal(a.title, '3 regelmäßige Aufgaben gestört');
  assert.equal(a.url, '/einstellungen/system');
  assert.match(a.body, /Erinnerung: Fuhrpark: zuletzt gelaufen am \d\d\.\d\d\./);
  assert.match(a.body, /Serviceverträge \(Laufzeiten, Rechnungen, Termine\): noch nie gelaufen/);
  assert.match(a.body, /Erinnerung: Schulungen: zuletzt fehlgeschlagen/);

  // hält die Störung an, nach einer Woche noch einmal
  await age(24 * 8, `job = 'fleet_remind'`);
  await watch();
  assert.deepEqual((await alarms()).map((x) => x.title), ['3 regelmäßige Aufgaben gestört', 'Regelmäßige Aufgabe gestört: Erinnerung: Fuhrpark']);

  // Modul aus: nicht mehr überwacht; wieder ein: die Frist beginnt neu
  await q(`UPDATE job_runs SET notified_at = NULL WHERE job = 'fleet_remind'`);
  await q(`INSERT INTO modules (code, active) VALUES ('fleet', false) ON CONFLICT (code) DO UPDATE SET active = false`);
  await watch();
  await q(`UPDATE modules SET active = true WHERE code = 'fleet'`);
  await watch();
  assert.equal((await alarms()).length, 2);

  // Server drei Tage aus (auch der Wächter): erst wieder Zeit zum Laufen geben
  await q(`UPDATE job_runs SET failed_at = NULL, error = NULL, notified_at = NULL`);
  await age(72);
  await watch();
  assert.equal((await alarms()).length, 2);
});

test('Der Server startet Aufgaben und Wächter getrennt', () => {
  node(`
    const real = { setTimeout, setInterval };
    const planned = [];
    globalThis.setTimeout = (f, ms) => (planned.push(['einmal', ms, f]), { unref() {} });
    globalThis.setInterval = (f, ms) => (planned.push(['immer', ms, f]), { unref() {} });
    const { pool } = require(process.env.DIST + '/db/client.js');
    require(process.env.DIST + '/attendance/jobs.js').startAttendanceJobs();
    Object.assign(globalThis, real);
    require('node:assert/strict').deepEqual(planned.map(([k, ms]) => k + ' ' + ms / 1000), ['einmal 10', 'immer 900', 'einmal 60', 'immer 900']);
    // der zweite Takt ist der Wächter: er gibt ein neues Lebenszeichen, auch wenn der Lauf gesperrt ist
    (async () => {
      const c = await pool.connect();
      await c.query('SELECT pg_advisory_lock(7310001)');
      await c.query("UPDATE job_runs SET ok_at = NULL WHERE job = 'jobwatch'");
      planned[0][2]();
      planned[3][2]();
      for (let i = 0; i < 100; i++) {
        if ((await c.query("SELECT 1 FROM job_runs WHERE job = 'jobwatch' AND ok_at IS NOT NULL")).rows.length) process.exit(0);
        await new Promise((r) => setTimeout(r, 50));
      }
      console.error('kein Lebenszeichen');
      process.exit(1);
    })();`);
});
