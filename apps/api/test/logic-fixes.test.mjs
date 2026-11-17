/**
 * Korrekturen aus der Logik-Prüfung (Issues #14, #16, #24, #25). Ohne Datenbank: Mahnabstand als reine Funktion,
 * die übrigen Regeln als Prüfung am Quelltext der Migration bzw. der Dateien (der Lauf gegen die Datenbank steht in api.test.mjs).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const { dunningGapDays, nextDunningOn, dunningTooSoon } = createRequire(import.meta.url)('../dist/billing/dunning.js');
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('Mahnabstand: Standard 7 Tage, einstellbar, ungültige Werte fallen auf 7', () => {
  assert.equal(dunningGapDays({}), 7);
  assert.equal(dunningGapDays({ DUNNING_GAP_DAYS: '14' }), 14);
  assert.equal(dunningGapDays({ DUNNING_GAP_DAYS: '0' }), 0);
  assert.equal(dunningGapDays({ DUNNING_GAP_DAYS: 'x' }), 7);
  assert.equal(dunningGapDays({ DUNNING_GAP_DAYS: '-3' }), 7);
  assert.equal(dunningGapDays({ DUNNING_GAP_DAYS: '1000' }), 7);
});

test('Mahnabstand: dieselbe Woche gesperrt, danach frei', () => {
  assert.equal(nextDunningOn(null, 7), null);
  assert.equal(nextDunningOn('2026-03-01', 7), '2026-03-08');
  assert.equal(nextDunningOn('2026-02-25', 7), '2026-03-04', 'über den Monatswechsel');
  assert.match(dunningTooSoon('2026-03-01', '2026-03-01', 7), /ab dem 08\.03\.2026/);
  assert.match(dunningTooSoon('2026-03-01', '2026-03-07', 7), /ab dem 08\.03\.2026/);
  assert.equal(dunningTooSoon('2026-03-01', '2026-03-08', 7), null);
  assert.equal(dunningTooSoon(null, '2026-03-01', 7), null, 'noch nie gemahnt');
  assert.equal(dunningTooSoon('2026-03-01', '2026-03-01', 0), null, 'Sperre abgeschaltet');
});

test('Mahnen prüft den Abstand erst ab der zweiten Stufe', () => {
  const s = src('src/models/billing.ts');
  assert.match(s, /level > 0 \? dunningTooSoon\(record\.dunnedAt/);
});

test('Preisanpassung läuft vor der Rechnungserstellung und unter Sperre', () => {
  const s = src('src/contracts/contracts.ts');
  const job = s.slice(s.indexOf('export async function runContractJobs'));
  assert.ok(job.indexOf('pg_advisory_xact_lock') > -1 && job.indexOf('pg_advisory_xact_lock') < job.indexOf('service_contracts_daily'));
  assert.ok(job.indexOf('priceAdjustOn') < job.indexOf('invoiceContract('), 'Anpassung vor der Rechnung');
});

test('Meine Tickets: Datei nur, wenn der Anfragende sie selbst angelegt hat (wie in der Liste)', () => {
  const s = src('src/helpdesk/mine.ts');
  const file = s.slice(s.indexOf("@Get(':id/files/:fid')"));
  assert.match(file, /eq\(attachments\.createdBy, user\.id\)/);
  const list = s.slice(s.indexOf("@Get(':id')"), s.indexOf("@Post(':id/messages')"));
  assert.match(list, /eq\(attachments\.createdBy, user\.id\)/);
});

test('Migration 0121: Selbstfreigabe, Vertragsende nach letzter Rechnung, Wareneingang vor „bestellt“', () => {
  const m = src('drizzle/0121_logic_fixes.sql');
  assert.match(m, /e\.user_id = NEW\.approved_by/);
  assert.match(m, /next_invoice_on IS NULL OR end_date < current_date - 60/);
  assert.match(m, /NEW\.state = 'sent' AND OLD\.state IS DISTINCT FROM 'sent' THEN\s+PERFORM purchase_receipt_refresh\(NEW\.id\)/);
  const j = JSON.parse(src('drizzle/meta/_journal.json'));
  assert.equal(j.entries.at(-1).tag, '0121_logic_fixes');
});

test('Monatsfreigabe überspringt die eigene Leistung', () => {
  assert.match(src('src/models/performance.ts'), /employee_id NOT IN \(SELECT e\.id FROM employees e WHERE e\.user_id = \$\{ctx\.user\.id\}\)/);
});
