/**
 * Odoo-Import von der Kommandozeile.
 *
 *   Aus CSV-Exporten:   node dist/importer/cli.js --csv ./odoo-export
 *   Live aus Odoo:      ODOO_URL=https://firma.odoo.com ODOO_DB=firma ODOO_USER=import@firma.de ODOO_API_KEY=… \
 *                       node dist/importer/cli.js --odoo
 *   Demodaten laden:    node dist/importer/cli.js --demo   (mit allen Bereichen; nur Odoo-Teil: --demo --no-showcase)
 *
 * In Docker:            docker compose exec api node dist/importer/cli.js --demo
 * Der Bericht wird ausgegeben und zusätzlich als JSON gespeichert (--report datei.json).
 * Vorlagenpaket vorher installieren (z. B. eigene Felder mit Importfeld): --package <paket>
 * Zuordnung der eigenen Odoo-Felder und Studio-Modelle: --mapping datei.json (oder ODOO_MAPPING, oder mapping.json im
 * CSV-Ordner) – siehe docs/odoo-mapping.example.json. Ohne Zuordnung werden nur Odoo-Standardfelder übernommen.
 *
 * Umstellung abgeschlossen:   node dist/importer/cli.js --cutover-done ["Vermerk"]   (danach nur noch mit --force)
 * wieder aufheben:            node dist/importer/cli.js --cutover-reopen
 * Stand anzeigen:             node dist/importer/cli.js --status
 */
import 'reflect-metadata';
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pool, runMigrations } from '../db/client';
import { seed } from '../db/seed';
import { registerAllModels } from '../models';
import { loadCustomFields } from '../core/customFields';
import { installPackage } from '../packages/packages';
import { demoBlockedBy } from './limits';
import { EMPTY_MAPPING, loadMapping } from './mapping';
import { CutoverError, ImportReport, OdooImport, changedSinceImport, importState, setCutover } from './run';
import { CsvSource, OdooApiSource, Source } from './source';
import { DEMO_PASSWORD, SHOWCASE_MARKER, Showcase } from '../demo/showcase';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return undefined;
  const next = process.argv[i + 1];
  return next && !next.startsWith('--') ? next : '';
}

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Umgebungsvariable ${name} fehlt`);
  return v;
}

export function printReport(r: ImportReport) {
  const labels: Record<string, string> = {
    uom: 'Maßeinheiten',
    product_category: 'Produktkategorien',
    partner: 'Kontakte',
    partner_bank: 'Bankkonten',
    department: 'Abteilungen',
    employee: 'Mitarbeiter',
    product: 'Produkte',
    vehicle: 'Fahrzeuge',
    task_stage: 'Aufgabenphasen',
    project: 'Projekte',
    task: 'Aufgaben',
    assignment: 'Einsätze',
    maintenance_tag: 'Wartungs-Stichw.',
    vehicle_maintenance: 'Wartungstermine',
    vehicle_accident: 'Unfallberichte',
    inspection: 'Begehungen',
    finding_stage: 'Phasen Feststell.',
    finding: 'Feststellungen',
    body_part: 'Körperteile',
    injury_stage: 'Phasen Personensch.',
    injury: 'Personenschäden',
    health_check: 'Vorsorge',
    stock_location: 'Lagerorte',
    stock_quant: 'Bestand',
    cable_piece: 'Kabelstücke',
    attachment: 'Anhänge',
    message: 'Notizen',
  };
  console.log(`\nOdoo-Import aus ${r.source}\n`);
  console.log('Bereich'.padEnd(20) + 'neu'.padStart(6) + 'geändert'.padStart(10) + 'gleich'.padStart(8) + 'Fehler'.padStart(8));
  for (const [model, s] of Object.entries(r.models)) {
    console.log(
      (labels[model] ?? model).padEnd(20) +
        String(s.created).padStart(6) +
        String(s.updated).padStart(10) +
        String(s.unchanged).padStart(8) +
        String(s.failed).padStart(8),
    );
  }
  if (r.warnings.length) {
    console.log(`\nHinweise (${r.warnings.length}):`);
    for (const w of r.warnings) console.log(`  ${w}`);
  }
  if (r.errors.length) {
    console.log(`\nNicht übernommen (${r.errors.length}):`);
    for (const e of r.errors) console.log(`  ${e.model} – ${e.name}: ${e.message}`);
  }
}

/** --cutover-done / --cutover-reopen / --status: Stand des Imports, ohne etwas zu importieren */
async function cutoverCommand(): Promise<boolean> {
  const done = arg('cutover-done');
  const reopen = arg('cutover-reopen') !== undefined;
  const status = arg('status') !== undefined;
  if (done === undefined && !reopen && !status) return false;
  registerAllModels();
  await runMigrations();
  if (done !== undefined) await setCutover(true, done || null);
  if (reopen) await setCutover(false);
  const st = await importState();
  const changed = await changedSinceImport();
  const day = (d: Date | null) => (d ? d.toLocaleString('de-DE', { timeZone: 'Europe/Berlin' }) : '—');
  console.log(`Letzter Import:          ${day(st.lastRunAt)}`);
  console.log(`Umstellung abgeschlossen: ${st.cutoverAt ? `${day(st.cutoverAt)}${st.cutoverNote ? ` (${st.cutoverNote})` : ''} – Import nur noch mit --force` : 'nein'}`);
  const total = changed.reduce((a, c) => a + c.count, 0);
  console.log(`Seit dem Import in Kraken geändert: ${total}${total ? ` (${changed.map((c) => `${c.label} ${c.count}`).join(', ')}) – ein erneuter Import setzt sie auf den Odoo-Stand` : ''}`);
  await pool.end();
  return true;
}

async function main() {
  if (await cutoverCommand()) return;
  let source: Source;
  let csvDir: string | null = null;
  if (arg('demo') !== undefined) source = new CsvSource((csvDir = path.join(__dirname, '..', '..', 'demo', 'odoo-export')));
  else if (arg('csv')) source = new CsvSource((csvDir = path.resolve(arg('csv')!)));
  else if (arg('odoo') !== undefined) {
    source = new OdooApiSource({
      url: need('ODOO_URL'),
      db: need('ODOO_DB'),
      user: need('ODOO_USER'),
      apiKey: need('ODOO_API_KEY'),
      allowHttp: process.env.ODOO_ALLOW_HTTP === '1',
      timeoutMs: Number(process.env.ODOO_TIMEOUT_MS) || undefined,
    });
  } else {
    console.log('Aufruf: --demo [--no-showcase] | --csv <ordner> | --odoo (mit ODOO_URL, ODOO_DB, ODOO_USER, ODOO_API_KEY)   [--mapping zuordnung.json] [--report bericht.json] [--strict] [--package <vorlagenpaket>] [--force]\n        --cutover-done ["Vermerk"] | --cutover-reopen | --status');
    process.exit(2);
  }

  // Zuordnung: --mapping, sonst ODOO_MAPPING, sonst mapping.json im CSV-Ordner (die Demodaten bringen ihre mit)
  const mappingFile = arg('mapping') || process.env.ODOO_MAPPING || (csvDir && existsSync(path.join(csvDir, 'mapping.json')) ? path.join(csvDir, 'mapping.json') : '');
  const mapping = mappingFile ? loadMapping(path.resolve(mappingFile)) : EMPTY_MAPPING;
  console.log(mappingFile ? `Zuordnung: ${mappingFile}` : 'Ohne Zuordnungsdatei: nur Odoo-Standardfelder, keine Studio-Modelle (siehe docs/odoo-mapping.example.json)');

  registerAllModels();
  await runMigrations();
  await seed();
  // Demodaten legen erfundene Kunden, Mitarbeiter und Bankkonten an: nie neben echten Daten (ohne Odoo-Herkunft) – außer mit --force
  // (eine Datenbank, in der die Rundgang-Demodaten schon stehen, ist eine Demo-Datenbank: erneutes Laden ist erlaubt)
  const isDemoDb = (await pool.query('SELECT 1 FROM users WHERE login = $1', [SHOWCASE_MARKER])).rowCount! > 0;
  if (arg('demo') !== undefined && arg('force') === undefined && !isDemoDb) {
    const { rows } = await pool.query(
      `SELECT (SELECT count(*) FROM partners WHERE odoo_ref IS NULL)::int AS partners, (SELECT count(*) FROM employees WHERE odoo_ref IS NULL)::int AS employees,
              (SELECT count(*) FROM projects WHERE odoo_ref IS NULL)::int AS projects, (SELECT count(*) FROM products WHERE odoo_ref IS NULL)::int AS products`,
    );
    const blocked = demoBlockedBy(rows[0]);
    if (blocked) {
      console.error(`\n${blocked}`);
      await pool.end();
      process.exit(2);
    }
  }
  for (const code of process.argv.flatMap((a, i) => (a === '--package' && process.argv[i + 1] ? [process.argv[i + 1]] : []))) {
    const r = await installPackage(code, null);
    console.log(`Vorlagenpaket ${code} installiert (${r.installed.join(', ')})`);
  }
  await loadCustomFields();
  const job = new OdooImport(source, mapping, { force: arg('force') !== undefined });
  // Demodaten: Termine in die aktuelle Woche legen, damit Plantafel und Board sofort etwas zeigen
  if (arg('demo') !== undefined) job.setDemoAnchor('2026-11-02');
  const report = await job.run();
  printReport(report);
  // Demodaten für alle übrigen Bereiche (Vertrieb, Faktura, Zeiterfassung, QM, Schulungen …)
  if (arg('demo') !== undefined && arg('no-showcase') === undefined) {
    const show = await new Showcase().run();
    if (!show) console.log('\nRundgang-Demodaten sind schon geladen – übersprungen.');
    else {
      console.log('\nDemodaten für alle Bereiche\n');
      for (const s of show.sections) console.log(`  ${s.ok ? '✓' : '✗'} ${s.name.padEnd(42)} ${s.info}`);
      console.log(`\nDemo-Benutzer (Passwort für alle: ${DEMO_PASSWORD}):`);
      for (const u of show.users) console.log(`  ${u.login.padEnd(32)} ${u.name.padEnd(28)} ${u.role}`);
      if (show.sections.some((s) => !s.ok)) report.errors.push({ model: 'demo', name: 'Rundgang', message: 'Nicht alle Bereiche geladen' } as any);
    }
  }
  const file = arg('report');
  if (file) {
    // enthält Namen von Datensätzen: nur für den Benutzer lesbar (auch wenn die Datei schon mit anderen Rechten existierte)
    writeFileSync(file, JSON.stringify(report, null, 2), { mode: 0o600 });
    chmodSync(file, 0o600);
  }
  await pool.end();
  // Exit-Code 1 nur mit --strict, damit einzelne Datenfehler einen Lauf nicht als gescheitert markieren
  process.exit(report.errors.length && arg('strict') !== undefined ? 1 : 0);
}

main().catch(async (err) => {
  console.error(`\nImport abgebrochen: ${err instanceof Error ? err.message : err}`);
  await pool.end().catch(() => undefined);
  // 3 = nach der Umstellung gesperrt (für Skripte und alte Cronjobs unterscheidbar)
  process.exit(err instanceof CutoverError ? 3 : 2);
});
