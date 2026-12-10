/**
 * Demodaten laden (fiktiver Netzbau-Betrieb) – ohne Odoo: Grunddaten aus demo/base.json, darauf der Rundgang für alle Bereiche.
 *
 *   node dist/demo/cli.js                 Grunddaten und Rundgang
 *   node dist/demo/cli.js --no-showcase   nur die Grunddaten
 *   node dist/demo/cli.js --force         auch auf einer Datenbank mit eigenen Daten (legt erfundene Kunden daneben an)
 *
 * In Docker:  docker compose exec api node dist/demo/cli.js
 * Ein zweiter Lauf legt nichts doppelt an: Grunddaten und Rundgang werden übersprungen, wenn sie schon da sind.
 */
import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { db, pool, runMigrations } from '../db/client';
import { seed } from '../db/seed';
import { registerAllModels } from '../models';
import { loadCustomFields } from '../core/customFields';
import type { UserContext } from '../core/model';
import { errText } from '../core/logsafe';
import { DemoBase, DemoBaseFile, DEMO_BASE_FILE } from './base';
import { DEMO_PASSWORD, SHOWCASE_MARKER, Showcase } from './showcase';
import { demoBlockedBy } from './guard';

const flag = (name: string) => process.argv.includes(`--${name}`);

async function adminContext(): Promise<UserContext> {
  const [main] = (await db.execute(sql`SELECT id FROM companies ORDER BY id LIMIT 1`)).rows;
  const [admin] = (
    await db.execute(
      sql`SELECT id, name, login FROM users WHERE id IN (SELECT user_id FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE r.name = 'Administrator') ORDER BY id LIMIT 1`,
    )
  ).rows;
  const companies = (await db.execute(sql`SELECT id FROM companies`)).rows.map((r) => Number(r.id));
  return { id: Number(admin.id), name: String(admin.name), login: String(admin.login), companyId: Number(main.id), companyIds: companies, permissions: new Set(['*']) };
}

async function main() {
  const data: DemoBaseFile = JSON.parse(readFileSync(DEMO_BASE_FILE, 'utf8'));
  registerAllModels();
  await runMigrations();
  await seed();
  await loadCustomFields();

  // Grunddaten schon geladen? Erkennbar am ersten Kontakt der Demo (ohne Odoo-Herkunft – sonst stammt er aus einem Import)
  const firstPartner = data.models.find((m) => m.model === 'partner')!.rows[0].name as string;
  const hasBase = (await pool.query('SELECT 1 FROM partners WHERE name = $1 AND odoo_ref IS NULL', [firstPartner])).rowCount! > 0;
  const hasShowcase = (await pool.query('SELECT 1 FROM users WHERE login = $1', [SHOWCASE_MARKER])).rowCount! > 0;

  // nie neben echten Daten – außer mit --force
  if (!hasBase && !hasShowcase && !flag('force')) {
    const { rows } = await pool.query(
      `SELECT (SELECT count(*) FROM partners)::int AS partners, (SELECT count(*) FROM employees)::int AS employees,
              (SELECT count(*) FROM projects)::int AS projects, (SELECT count(*) FROM products)::int AS products`,
    );
    const blocked = demoBlockedBy(rows[0]);
    if (blocked) {
      console.error(`\n${blocked}`);
      await pool.end();
      process.exit(2);
    }
  }

  const admin = await adminContext();
  let failed = false;
  if (hasBase) console.log('Grunddaten der Demo sind schon geladen – übersprungen.');
  else {
    const r = await new DemoBase(admin, data).run();
    console.log('\nGrunddaten der Demo\n');
    for (const [model, n] of Object.entries(r.created)) console.log(`  ${model.padEnd(24)} ${n}`);
    for (const e of r.errors) console.log(`  ✗ ${e}`);
    failed ||= r.errors.length > 0;
  }

  if (!flag('no-showcase')) {
    const show = await new Showcase().run();
    if (!show) console.log('\nRundgang-Demodaten sind schon geladen – übersprungen.');
    else {
      console.log('\nDemodaten für alle Bereiche\n');
      for (const s of show.sections) console.log(`  ${s.ok ? '✓' : '✗'} ${s.name.padEnd(42)} ${s.info}`);
      console.log(`\nDemo-Benutzer (Passwort für alle: ${DEMO_PASSWORD}):`);
      for (const u of show.users) console.log(`  ${u.login.padEnd(32)} ${u.name.padEnd(28)} ${u.role}`);
      failed ||= show.sections.some((s) => !s.ok);
    }
  }
  await pool.end();
  process.exit(failed && flag('strict') ? 1 : 0);
}

main().catch(async (err) => {
  // ohne Datenwerte: drizzle hängt an „Failed query“ die Parameter an (Passwort- und Schlüssel-Hashes der Demo-Benutzer)
  console.error(`\nDemodaten abgebrochen: ${errText(err)}`);
  await pool.end().catch(() => undefined);
  process.exit(2);
});
