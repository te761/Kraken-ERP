/**
 * Regelmäßige Aufgaben (#23): Nachholen der „keine Anwesenheit“-Tage, eigene Transaktion je Schritt.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const { missingDays } = createRequire(import.meta.url)('../dist/attendance/jobdays.js');
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('Fehlende Tage: erster Lauf nur gestern, danach alle Tage seit dem letzten Lauf, höchstens 31 zurück', () => {
  assert.deepEqual(missingDays(null, '2026-11-19'), ['2026-11-18']);
  assert.deepEqual(missingDays('2026-11-19', '2026-11-19'), []);
  assert.deepEqual(missingDays('2026-11-18', '2026-11-19'), ['2026-11-18']);
  // drei Tage nicht gelaufen
  assert.deepEqual(missingDays('2026-11-15', '2026-11-19'), ['2026-11-15', '2026-11-16', '2026-11-17', '2026-11-18']);
  // über den Monatswechsel und die Zeitumstellung
  assert.deepEqual(missingDays('2026-10-24', '2026-10-27'), ['2026-10-24', '2026-10-25', '2026-10-26']);
  // lange aus: höchstens 31 Tage
  const long = missingDays('2026-01-01', '2026-11-19');
  assert.equal(long.length, 31);
  assert.equal(long[0], '2026-10-19');
  assert.equal(long.at(-1), '2026-11-18');
});

test('Jeder Schritt in eigener Transaktion, Merker in der Datenbank, Sperre über alle Schritte', () => {
  const s = src('src/attendance/jobs.ts');
  assert.doesNotMatch(s, /let last\w+ = ''/, 'keine Merker im Speicher');
  assert.match(s, /pg_try_advisory_lock\(\$1\)/);
  assert.match(s, /pg_advisory_unlock/);
  assert.match(s, /INSERT INTO job_runs/);
  for (const j of ['attendance_auto_close', 'attendance_mark_missing', 'leave_refresh_all', 'fleet_remind', 'contracts']) assert.match(s, new RegExp(`runJob\\('${j}'`), j);
  const m = src('drizzle/0138_job_runs.sql');
  assert.match(m, /IF r\.target > 0 THEN/);
  assert.doesNotMatch(m, /480/);
});
