/**
 * Datenbank-Verbindung: bricht der Server eine ruhende Verbindung ab (Neustart, Wartung), darf der API-Prozess nicht enden.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import pg from 'pg';

const URL_ = process.env.TEST_DATABASE_URL ?? 'postgres://erp:erp@localhost:5432/erp_test';
const CLIENT = path.join(import.meta.dirname, '..', 'dist', 'db', 'client.js');

test('abgebrochene Verbindung im Pool beendet den Prozess nicht, die nächste Abfrage läuft', () => {
  const code = `
    const { pool } = require(${JSON.stringify(CLIENT)});
    const pg = require(${JSON.stringify(path.join(import.meta.dirname, '..', 'node_modules', 'pg'))});
    (async () => {
      const { rows } = await pool.query("SELECT pg_backend_pid() AS pid, current_setting('jit') AS jit, current_setting('TimeZone') AS tz");
      const other = new pg.Client(process.env.DATABASE_URL);
      await other.connect();
      await other.query('SELECT pg_terminate_backend($1)', [rows[0].pid]);
      await other.end();
      await new Promise((r) => setTimeout(r, 300));
      const again = await pool.query('SELECT 1 AS one');
      console.log(JSON.stringify({ ...rows[0], pid: undefined, one: again.rows[0].one }));
      await pool.end();
    })();`;
  const r = spawnSync(process.execPath, ['-e', code], { env: { ...process.env, DATABASE_URL: URL_ }, encoding: 'utf8', timeout: 20_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.trim().split('\n').at(-1)), { jit: 'off', tz: 'Europe/Berlin', one: 1 });
  assert.match(r.stderr, /Datenbank-Verbindung unterbrochen/);
});

test('Suche in eigenen Feldern: Vorauswahl über den Index nur, wenn JSON den Begriff nicht maskiert', async () => {
  const { createRequire } = await import('node:module');
  const { customPrefilter } = createRequire(import.meta.url)('../dist/search/search.js');
  const col = {};
  assert.ok(customPrefilter(col, 'Müller'));
  assert.equal(customPrefilter(col, 'a"b'), undefined);
  assert.equal(customPrefilter(col, '50\\%'), undefined);
  assert.equal(customPrefilter(undefined, 'Müller'), undefined);
  // Grundlage: der JSONB-Text enthält jeden Wert so, wie ->> ihn liefert
  const c = new pg.Client(URL_);
  await c.connect();
  try {
    const { rows } = await c.query(`SELECT custom::text ILIKE '%ÄÖ/ß%' AS a, custom::text ILIKE '%1.50%' AS b, custom::text ILIKE '%'||(custom->>'l')||'%' AS c
      FROM (SELECT '{"t":"x äö/ß","n":1.50,"l":["a","b c"]}'::jsonb AS custom) x`);
    assert.deepEqual(rows[0], { a: true, b: true, c: true });
  } finally {
    await c.end();
  }
});
