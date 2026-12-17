/**
 * Tests für den Odoo-Import: CSV-Testdaten (test/fixtures/odoo-export, fiktive Odoo-Installation) und Live-API (gegen einen
 * nachgebauten Odoo-Server). Dazu die Demodaten (node dist/demo/cli.js), die ohne Odoo auskommen.
 * Setzt die Testdatenbank zurück und ruft den Import wie im Betrieb über die Kommandozeile auf.
 */
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const DB = process.env.TEST_DATABASE_URL ?? 'postgres://erp:erp@localhost:5432/erp_test';
const CLI = path.join(import.meta.dirname, '..', 'dist', 'importer', 'cli.js');
const DEMO_CLI = path.join(import.meta.dirname, '..', 'dist', 'demo', 'cli.js');
const DEMO = path.join(import.meta.dirname, 'fixtures', 'odoo-export');
const deDay = (iso) => iso.split('-').reverse().join('.');
let client;

async function resetDb() {
  await client.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public; DROP SCHEMA IF EXISTS drizzle CASCADE;');
}

/** Import wie im Betrieb als eigener Prozess starten (asynchron, damit der nachgebaute Odoo-Server antworten kann). */
function runImport(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, DATABASE_URL: DB, COMPANY_NAME: 'Testfirma GmbH', ...env },
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
  });
}

/** Zeile der Berichtstabelle als Zahlen: [neu, geändert, gleich, Fehler] */
function counts(out, label) {
  const line = out.split('\n').find((l) => new RegExp(`^${label}\\s{2,}\\d`).test(l));
  assert.ok(line, `Zeile "${label}" fehlt im Bericht:\n${out}`);
  return line.slice(label.length).trim().split(/\s+/).map(Number);
}

const q = async (sql, params) => (await client.query(sql, params)).rows;

before(async () => {
  client = new pg.Client(DB);
  await client.connect();
});
after(() => client.end());

describe('Import aus CSV (Testdaten)', () => {
  before(resetDb);

  test('erster Lauf legt alles an, meldet nur die fehlerhafte IBAN', async () => {
    // Vorlagenpaket mit eigenen Feldern vorher installieren; die Studio-Felder dazu stehen in test/fixtures/odoo-export/mapping.json
    const r = await runImport(['--csv', DEMO, '--package', 'energie-netzbau']);
    assert.match(r.out, /Vorlagenpaket energie-netzbau installiert \(aussendienst-basis, energie-netzbau\)/);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(counts(r.out, 'Kontakte'), [44, 0, 0, 0]);
    assert.deepEqual(counts(r.out, 'Mitarbeiter'), [21, 0, 0, 0]);
    assert.deepEqual(counts(r.out, 'Produkte'), [31, 0, 0, 0]);
    assert.deepEqual(counts(r.out, 'Bankkonten'), [4, 0, 0, 1]);
    assert.deepEqual(counts(r.out, 'Fahrzeuge'), [9, 0, 0, 0]);
    assert.deepEqual(counts(r.out, 'Aufgabenphasen'), [7, 0, 0, 0]);
    assert.deepEqual(counts(r.out, 'Projekte'), [6, 0, 0, 0]);
    assert.deepEqual(counts(r.out, 'Aufgaben'), [30, 0, 0, 0]);
    assert.deepEqual(counts(r.out, 'Einsätze'), [145, 0, 0, 0]);
    assert.deepEqual(counts(r.out, 'Wartungstermine'), [7, 0, 0, 0]);
    assert.deepEqual(counts(r.out, 'Unfallberichte'), [2, 0, 0, 0]);
    assert.deepEqual(counts(r.out, 'Begehungen'), [2, 0, 0, 0]);
    assert.deepEqual(counts(r.out, 'Feststellungen'), [5, 0, 0, 0]);
    assert.deepEqual(counts(r.out, 'Personenschäden'), [3, 0, 0, 0]);
    assert.deepEqual(counts(r.out, 'Vorsorge'), [4, 0, 0, 0]);
    // Hauptlager und zwei Fahrzeuglager übernommen, acht Orte neu; 13 Bestände gebucht, einer (negativ) bleibt 0
    assert.deepEqual(counts(r.out, 'Lagerorte'), [8, 3, 0, 0]);
    assert.deepEqual(counts(r.out, 'Bestand'), [13, 0, 1, 0]);
    assert.deepEqual(counts(r.out, 'Kabelstücke'), [3, 0, 0, 0]);
    assert.match(r.out, /Ungültige IBAN/);
  });

  test('Lager: Odoo-Lager wird Lager › Regal › Fach, Fahrzeugorte werden Fahrzeuglager', async () => {
    const locs = Object.fromEntries((await q('select id, complete_name, code, barcode, kind, active, vehicle_id from stock_locations')).map((l) => [l.complete_name, l]));
    // mitgeliefertes Hauptlager übernommen statt ein zweites angelegt
    assert.equal((await q(`select count(*)::int n from stock_locations where kind = 'internal' and parent_id is null and code = 'LAGER'`))[0].n, 0);
    assert.equal(locs['Musterstadt'].code, 'MSTD');
    assert.equal(locs['Musterstadt'].barcode, 'MSTD-LAGER');
    assert.equal(locs['Musterstadt / Regal A / A-01'].barcode, 'MSTD-A01');
    assert.match(locs['Musterstadt / Regal B'].barcode, /^LP-\d{5}$/);
    assert.equal(locs['Musterstadt / Container alt'].active, false);
    assert.equal(locs['MSTD – Eingang'].kind, 'internal');
    assert.ok(!Object.keys(locs).some((n) => /Physische|Virtuelle|Transit|Kunden|Inventurkorrektur/.test(n)), 'Sicht- und virtuelle Orte werden nicht angelegt');
    assert.ok(locs['Fahrzeug MU-NB 401'].vehicle_id);
    assert.equal((await q(`select count(*)::int n from stock_locations where vehicle_id is not null`))[0].n, 9);
  });

  test('Lager: Bestand als Buchung gegen Inventurdifferenz, Lose zusammengefasst, Kabelstücke mit Protokoll', async () => {
    const stock = async (code, loc) =>
      Number((await q(`select q.quantity from stock_quants q join products p on p.id = q.product_id join stock_locations l on l.id = q.location_id where p.default_code = $1 and l.complete_name = $2`, [code, loc]))[0]?.quantity ?? 0);
    assert.equal(await stock('PE32G', 'Musterstadt / Regal A / A-01'), 300);
    assert.equal(await stock('PE32G', 'Musterstadt'), 120);
    assert.equal(await stock('ESM32', 'Musterstadt / Regal B / B-01'), 100, 'Variante ohne Zuordnung über [Referenz] gefunden');
    assert.equal(await stock('NAYY4150', 'Musterstadt / Kabellager'), 1103);
    assert.equal(await stock('GS10', 'Fahrzeug MU-NB 401'), 4);
    assert.equal(await stock('EST6332', 'Fahrzeug MU-NB 402'), 0);
    const [p] = await q(`select qty_on_hand, track_pieces, pieces_length, pieces_deviation from products where default_code = 'PE32G'`);
    assert.equal(p.qty_on_hand, '420.000');
    const [moves] = await q(`select count(*)::int n, bool_and(state = 'done') ok, bool_and(reference like 'Übernahme aus Odoo%') ref from stock_moves`);
    assert.deepEqual(moves, { n: 13, ok: true, ref: true });
    const [cable] = await q(`select track_pieces, pieces_length, pieces_deviation from products where default_code = 'NAYY4150'`);
    assert.deepEqual(cable, { track_pieces: true, pieces_length: '1103.00', pieces_deviation: '0.000' });
    const pieces = await q(`select number, remaining_length, state, lot, note from cable_pieces order by number`);
    assert.deepEqual(pieces.map((x) => [x.number, x.remaining_length, x.state]), [['KP-00038', '0.00', 'used'], ['KP-00041', '853.00', 'available'], ['KP-00042', '250.00', 'available']]);
    assert.equal(pieces[1].lot, 'Trommel 2026-118');
    assert.ok(pieces[1].note.includes(`Zuschnitte in Odoo:\n- ${deDay('2026-10-28')}: 85 m (HA Ginsterweg 3)`), pieces[1].note);
    assert.equal((await q(`select count(*)::int n from cable_cuts`))[0].n, 0, 'Odoo-Zuschnitte buchen keinen Verbrauch nach');
    assert.equal((await q(`select next_number from sequences where code = 'cable_piece'`))[0].next_number, 43);
  });

  test('Daten sind richtig abgebildet', async () => {
    const [netz] = await q(`select * from partners where name = 'Rheinruhr Netz GmbH'`);
    assert.equal(netz.ref, 'K-1001');
    assert.equal(netz.debitor_number, 10001);
    assert.equal(netz.payment_term_days, 30);
    assert.equal(netz.country_code, 'DE');
    assert.match(netz.notes, /^Rahmenvertrag Hausanschlüsse Gas\/Wasser 2025–2027\.\nAufmaße/);
    const kids = await q(`select name from partners where parent_id = $1 order by id`, [netz.id]);
    assert.equal(kids.length, 3);
    const [emp] = await q(`select * from employees where personnel_number = '0998'`);
    assert.equal(emp.active, false);
    assert.equal(emp.private_house_number, '5');
    const [prod] = await q(`select p.type, u.symbol from products p join uoms u on u.id = p.uom_id where default_code = 'SAND02'`);
    assert.deepEqual(prod, { type: 'storable', symbol: 't' });
    const [hist] = await q(`select u.name from audit_log a join users u on u.id = a.user_id where a.model = 'partner' limit 1`);
    assert.equal(hist.name, 'Odoo-Import');
  });

  test('Projekte, Aufgaben und Einsatzplanung sind richtig abgebildet', async () => {
    // Odoo-Phasen ersetzen die mitgelieferten Standardphasen
    const stages = await q('select name from task_stages where active order by sequence');
    assert.deepEqual(stages.map((s) => s.name), ['Neu', 'Vorbereitung / NVP', 'Geplant', 'In Ausführung', 'Fertig gemeldet', 'Abgerechnet', 'Storniert']);
    assert.deepEqual((await q(`select closed, folded from task_stages where name = 'Abgerechnet' and active`))[0], { closed: true, folded: true });

    const [t] = await q(`select t.*, p.name as project, s.name as stage, o.name as owner from tasks t
      join projects p on p.id = t.project_id join task_stages s on s.id = t.stage_id left join partners o on o.id = t.partner_id
      where t.voucher_number = 'HA-2026-0313'`);
    assert.equal(t.stage, 'In Ausführung');
    assert.equal(t.owner, 'Familie Özdemir');
    assert.equal(t.site_street, 'Ginsterweg 11', 'Baustelle = Adresse des Anschlussnehmers');
    // Studio-Felder landen in den eigenen Feldern des Pakets
    assert.equal(t.custom.netzbetreiber, 'Rheinruhr Netz GmbH');
    assert.equal(t.custom.nvp_genehmigt, true);
    assert.equal(t.allocated_hours, '9.00');
    const people = await q(`select e.full_name from task_assignees a join employees e on e.id = a.employee_id where a.task_id = $1 order by 1`, [t.id]);
    assert.deepEqual(people.map((p) => p.full_name), ['Andreas Kowalski', 'Mehmet Yılmaz', 'Tim Neumann'], 'Odoo-Benutzer → Mitarbeiter');
    assert.equal((await q(`select custom from tasks where voucher_number = 'GVL-26-021'`))[0].custom.nvp_abgelehnt, true);

    // Aufgabe ohne Kunden in Odoo → Auftraggeber des Projekts
    const [noOwner] = await q(`select o.name from tasks t join partners o on o.id = t.partner_id where t.name = 'Rohrgraben DN 150 Abschnitt 2'`);
    assert.equal(noOwner.name, 'Stadtwerke Emscherstadt AG');

    // Fahrzeugname ohne Kennzeichen, Art erkannt
    const v = Object.fromEntries((await q('select license_plate, name, type from vehicles')).map((x) => [x.license_plate ?? x.name, x]));
    assert.equal(v['MU-NB 401'].name, 'Volkswagen Crafter Montage 1');
    assert.equal(v['MU-NB 450'].type, 'truck');
    assert.equal(v['Kubota KX057 Minibagger'].type, 'excavator');

    // Einsätze wie in Odoo (Woche ab 2. November 2026), 7–16 Uhr Ortszeit
    const [a] = await q(`select to_char(start at time zone 'Europe/Berlin', 'HH24:MI') s, to_char("end" at time zone 'Europe/Berlin', 'HH24:MI') e,
      to_char(date_trunc('week', start at time zone 'Europe/Berlin'), 'YYYY-MM-DD') week, label
      from assignments where note = 'Kolonne A' order by start limit 1`);
    assert.deepEqual(a, { s: '07:00', e: '16:00', week: '2026-11-02', label: 'RRN Los 3' });
  });

  test('Studio-Objekte: Wartung, Unfälle, Begehungen, Personenschäden, Vorsorge', async () => {
    const m = await q(`select v.name, m.state, m.done_date::text, m.next_id, m.maintenance_type from vehicle_maintenances m join vehicles v on v.id = m.vehicle_id order by m.id`);
    assert.equal(m.length, 7);
    // erledigter Termin aus Odoo: Datum übernommen, kein zusätzlicher Folgetermin (den hat Odoo schon)
    assert.equal(m[0].state, 'done');
    assert.equal(m[0].next_id, null);
    assert.equal(m[2].maintenance_type, 'hu');
    assert.equal(m[3].state, 'planned'); // „Überfällig“ ist in Kraken ein Filter, kein Status
    const tags = await q(`select count(*)::int n from vehicle_maintenance_tags`);
    assert.equal(tags[0].n, 5);
    const [acc] = await q(`select * from vehicle_accidents where name = 'Rangierschaden am Bauhof'`);
    assert.equal(acc.accident_type, 'parking');
    assert.equal(acc.state, 'repair');
    assert.match(acc.number, /^UB-/);
    const insp = await q(`select number, finding_count, open_findings from inspections order by date desc`);
    assert.deepEqual(insp[0], { number: 'BEG-2026-014', finding_count: 4, open_findings: 3 });
    const f = await q(`select f.name, s.name stage, f.closed_at::text, f.rating from findings f join finding_stages s on s.id = f.stage_id order by f.id`);
    assert.equal(f[0].rating, 'danger');
    assert.equal(f[0].closed_at, '2026-10-30');
    // in Odoo erledigt, aber ohne Maßnahme → letzte offene Phase, mit Hinweis
    assert.equal(f[2].stage, 'Kontrolle');
    assert.equal(f[2].closed_at, null);
    // mitgelieferte Phasen sind ausgeblendet, Odoo-Phasen aktiv
    const st = await q(`select name from finding_stages where active order by sequence`);
    assert.deepEqual(st.map((x) => x.name), ['Neu', 'In Bearbeitung', 'Kontrolle', 'Erledigt']);
    // Körperteile gleichen Namens werden übernommen statt verdoppelt
    assert.equal((await q(`select count(*)::int n from body_parts where name = 'Hand'`))[0].n, 1);
    const inj = await q(`select i.incident_type, i.traffic_accident, i.ppe_status, (select count(*)::int from injury_body_parts b where b.injury_id = i.id) parts from injuries i order by i.occurred_at desc`);
    assert.deepEqual(inj[0], { incident_type: 'work', traffic_accident: false, ppe_status: 'partial', parts: 2 });
    assert.equal(inj[2].incident_type, 'commute');
    assert.equal(inj[2].traffic_accident, true);
    const hc = await q(`select kind, check_type, accepted from health_checks order by id`);
    assert.deepEqual(hc.map((x) => [x.kind, x.check_type, x.accepted]), [
      ['mandatory', 'noise', true],
      ['offer', 'driving', true],
      ['mandatory', 'respiratory', true],
      ['offer', 'heights', false],
    ]);
  });

  test('Hinweise nennen Anpassungen und nicht übernommene Dateien', async () => {
    const r = await runImport(['--csv', DEMO]);
    assert.match(r.out, /Hinweise/);
    assert.match(r.out, /Feuerlöscher im Baucontainer abgelaufen.*Kontrolle/);
    assert.match(r.out, /Nachweisdatei/);
    assert.deepEqual(counts(r.out, 'Wartungstermine'), [0, 0, 7, 0]);
    assert.deepEqual(counts(r.out, 'Feststellungen'), [0, 0, 5, 0]);
    assert.deepEqual(counts(r.out, 'Personenschäden'), [0, 0, 3, 0]);
  });

  test('Nummernkreise laufen hinter den Odoo-Nummern weiter', async () => {
    const seq = Object.fromEntries((await q('select code, next_number, padding from sequences')).map((s) => [s.code, s]));
    assert.equal(seq.debitor.next_number, 10010);
    assert.equal(seq.creditor.next_number, 70007);
    assert.equal(seq.employee.next_number, 1021);
    assert.equal(seq.employee.padding, 4);
  });

  test('zweiter Lauf ändert nichts und schreibt keinen Verlauf', async () => {
    const before = (await q('select count(*)::int n from audit_log'))[0].n;
    const r = await runImport(['--csv', DEMO]);
    assert.deepEqual(counts(r.out, 'Kontakte'), [0, 0, 44, 0]);
    assert.deepEqual(counts(r.out, 'Mitarbeiter'), [0, 0, 21, 0]);
    assert.deepEqual(counts(r.out, 'Aufgaben'), [0, 0, 30, 0]);
    assert.deepEqual(counts(r.out, 'Einsätze'), [0, 0, 145, 0]);
    assert.deepEqual(counts(r.out, 'Lagerorte'), [0, 0, 11, 0]);
    assert.deepEqual(counts(r.out, 'Bestand'), [0, 0, 14, 0]);
    assert.deepEqual(counts(r.out, 'Kabelstücke'), [0, 0, 3, 0]);
    assert.equal((await q('select count(*)::int n from stock_moves'))[0].n, 13);
    assert.equal((await q('select count(*)::int n from audit_log'))[0].n, before);
  });

  test('Änderungen in Odoo werden übernommen, im ERP vergebene Nummern bleiben', async () => {
    const [person] = await q(`select ref from partners where name = 'Sabine Lorenz'`);
    assert.match(person.ref, /^K\d{6}$/, 'Ansprechpartner ohne Odoo-Nummer bekommt eine ERP-Nummer');

    const dir = mkdtempSync(path.join(tmpdir(), 'odoo-'));
    cpSync(DEMO, dir, { recursive: true });
    const file = path.join(dir, 'res.partner.csv');
    writeFileSync(file, readFileSync(file, 'utf8').replace('+49 201 4410-0,', '+49 201 4410-999,'));
    const r = await runImport(['--csv', dir]);
    assert.deepEqual(counts(r.out, 'Kontakte'), [0, 1, 43, 0]);

    const [netz] = await q(`select id, phone from partners where name = 'Rheinruhr Netz GmbH'`);
    assert.equal(netz.phone, '+49 201 4410-999');
    const [h] = await q(`select changes from audit_log where model = 'partner' and record_id = $1 and action = 'write'`, [netz.id]);
    assert.deepEqual(h.changes.phone, ['+49 201 4410-0', '+49 201 4410-999']);
    assert.equal((await q(`select ref from partners where name = 'Sabine Lorenz'`))[0].ref, person.ref);
  });

  test('Bestand: geänderte Odoo-Mengen werden als Differenz gebucht, weggefallene auf 0', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'odoo-'));
    cpSync(DEMO, dir, { recursive: true });
    const file = path.join(dir, 'stock.quant.csv');
    const lines = readFileSync(file, 'utf8').split('\n');
    writeFileSync(
      file,
      lines
        .filter((l) => !l.startsWith('__export__.stock_quant_10_'))
        .map((l) => (l.startsWith('__export__.stock_quant_1_') ? l.replace(',MSTD/Lager/Regal A/A-01,300,', ',MSTD/Lager/Regal A/A-01,280,') : l))
        .join('\n'),
    );
    const r = await runImport(['--csv', dir]);
    assert.deepEqual(counts(r.out, 'Bestand'), [0, 2, 12, 0]);
    const moves = await q(`select p.default_code, m.quantity, f.kind from_kind, t.kind to_kind from stock_moves m join products p on p.id = m.product_id
      join stock_locations f on f.id = m.from_location_id join stock_locations t on t.id = m.to_location_id order by m.id desc limit 2`);
    assert.deepEqual(moves.map((m) => [m.default_code, m.quantity, m.to_kind]).sort(), [['PE32G', '20.000', 'inventory'], ['WBG', '500.000', 'inventory']]);
  });

  test('fehlender Ordner bricht mit verständlicher Meldung ab', async () => {
    const r = await runImport(['--csv', '/gibt/es/nicht']);
    assert.equal(r.code, 2);
    assert.match(r.out, /Ordner .* nicht gefunden/);
  });
});

describe('Issue #6: Zahlungsbedingung mit Skonto, Steuer ohne Satz, deutsches Zahlenformat, Umstellung abgeschlossen', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'odoo-6-'));
  before(async () => {
    await resetDb();
    cpSync(DEMO, dir, { recursive: true });
    // Zahlungsbedingung mit Namen (Spalte wie im Odoo-Export), Preis im Excel-Format, Produkt ohne Steuer
    const pf = path.join(dir, 'res.partner.csv');
    const pl = readFileSync(pf, 'utf8').replace(/\n$/, '').split('\n');
    writeFileSync(pf, pl.map((l, i) => (i === 0 ? `${l},property_payment_term_id` : l.includes(',Rheinruhr Netz GmbH,') ? `${l},"10 Tage 2 % Skonto, 30 Tage netto"` : `${l},`)).join('\n') + '\n');
    const tf = path.join(dir, 'product.template.csv');
    writeFileSync(
      tf,
      readFileSync(tf, 'utf8')
        .split('\n')
        .map((l) => (l.startsWith('__export__.product_template_1_') ? l.replace(',4.80,2.15,', ',"1.234,56","1.000",') : l.startsWith('__export__.product_template_2_') ? l.replace(',account.1_tax_ust_19_skr03,', ',,') : l))
        .join('\n'),
    );
  });

  test('Ziel aus „netto“, Skonto übernommen; Hinweis bei Steuer ohne Satz; „1.234,56“ wird 1234,56', async () => {
    const r = await runImport(['--csv', dir]);
    assert.equal(r.code, 0, r.out);
    const [p] = await q(`select payment_term_days, skonto_days, skonto_percent from partners where name = 'Rheinruhr Netz GmbH'`);
    assert.deepEqual([p.payment_term_days, p.skonto_days, p.skonto_percent], [30, 10, '2.00']);
    assert.match(r.out, /Zahlungsbedingung „10 Tage 2 % Skonto, 30 Tage netto“: Ziel 30 Tage, Skonto 2 % binnen 10 Tagen/);
    // die übrigen Bedingungen (nur externe Kennung, eine Frist) ohne Hinweis
    assert.equal((await q(`select payment_term_days from partners where odoo_ref = '__export__.res_partner_101_cf915980'`))[0].payment_term_days, 30);
    assert.doesNotMatch(r.out, /Zahlungsbedingung „account\./);
    const prods = await q(`select default_code, sale_price, cost_price, tax_rate from products where default_code in ('PE32G', 'PE40G') order by 1`);
    assert.deepEqual(prods.map((x) => [x.default_code, x.sale_price, x.cost_price, x.tax_rate]), [['PE32G', '1234.56', '1.0000', '19'], ['PE40G', '6.20', '2.9500', '19']]);
    assert.match(r.out, /Produkt „PE 100-RC Rohr da40 SDR11 gelb \(Gas\)“: in Odoo ohne Steuer – mit 19 % übernommen, bitte prüfen/);
  });

  test('Umstellung abgeschlossen: Import nur mit --force, geänderte Datensätze werden genannt; wieder aufheben', async () => {
    let st = await runImport(['--status']);
    assert.equal(st.code, 0, st.out);
    assert.match(st.out, /Umstellung abgeschlossen: nein/);
    assert.match(st.out, /Seit dem Import in Kraken geändert: 0/);
    // in Kraken weitergearbeitet
    const [admin] = await q(`select id from users where login <> 'odoo-import@system.local' order by id limit 1`);
    await q(`update partners set phone = '0201 999', updated_by = $1 where name = 'Rheinruhr Netz GmbH'`, [admin.id]);
    st = await runImport(['--cutover-done', 'Start in Kraken']);
    assert.equal(st.code, 0, st.out);
    assert.match(st.out, /Umstellung abgeschlossen: .*\(Start in Kraken\) – Import nur noch mit --force/);
    assert.match(st.out, /Seit dem Import in Kraken geändert: 1 \(Kontakte 1\)/);
    const blocked = await runImport(['--csv', dir]);
    assert.equal(blocked.code, 3, blocked.out);
    assert.match(blocked.out, /Umstellung auf Kraken ist abgeschlossen .*Start in Kraken.*betroffen wären 1 seit dem Import in Kraken geänderte Datensätze \(Kontakte 1\).*Nur mit --force/);
    assert.equal((await q(`select phone from partners where name = 'Rheinruhr Netz GmbH'`))[0].phone, '0201 999', 'nichts überschrieben');
    const forced = await runImport(['--csv', dir, '--force']);
    assert.equal(forced.code, 0, forced.out);
    assert.match(forced.out, /Import trotz abgeschlossener Umstellung \(--force\)/);
    assert.match(forced.out, /1 Datensätze waren seit dem letzten Import in Kraken geändert und wurden mit dem Odoo-Stand überschrieben.*\(Kontakte 1\)/);
    assert.equal((await q(`select phone from partners where name = 'Rheinruhr Netz GmbH'`))[0].phone, '+49 201 4410-0');
    st = await runImport(['--cutover-reopen']);
    assert.match(st.out, /Umstellung abgeschlossen: nein/);
    assert.match(st.out, /Letzter Import: +\d/);
    assert.equal((await runImport(['--csv', dir])).code, 0);
  });
});

describe('Bericht nur für den Benutzer lesbar', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bericht-'));
  const report = path.join(dir, 'bericht.json');
  before(resetDb);

  test('Berichtsdatei mit Rechten 600, auch wenn sie schon für alle lesbar war', async () => {
    writeFileSync(report, '{}', { mode: 0o644 });
    const first = await runImport(['--csv', DEMO, '--report', report]);
    assert.equal(first.code, 0, first.out);
    assert.equal(statSync(report).mode & 0o777, 0o600, 'Bericht enthält Namen: nur für den Benutzer');
    assert.ok(JSON.parse(readFileSync(report, 'utf8')).models);
  });

  test('--demo gibt es im Odoo-Import nicht mehr: Hinweis auf den eigenen Befehl', async () => {
    const r = await runImport(['--demo']);
    assert.equal(r.code, 2);
    assert.match(r.out, /node dist\/demo\/cli\.js/);
  });
});

/** Demodaten wie im Betrieb als eigener Prozess laden */
function runDemo(args = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [DEMO_CLI, ...args], { env: { ...process.env, DATABASE_URL: DB, COMPANY_NAME: 'Testfirma GmbH' } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
  });
}

describe('Demodaten ohne Odoo: nur auf einer Datenbank ohne eigene Daten (oder mit --force)', () => {
  before(resetDb);

  test('Grunddaten nativ: keine Odoo-Herkunft, Termine in der aktuellen Woche, Kraken vergibt die Nummern; zweiter Lauf überspringt', async () => {
    const r = await runDemo(['--no-showcase']);
    assert.equal(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /✗/, r.out);
    const n = async (t, w = 'true') => (await q(`select count(*)::int n from ${t} where ${w}`))[0].n;
    assert.equal(await n('partners'), 44);
    assert.equal(await n('employees'), 21);
    assert.equal(await n('tasks'), 30);
    assert.equal(await n('assignments'), 145);
    assert.equal(await n('injuries'), 3);
    for (const t of ['partners', 'employees', 'products', 'projects', 'tasks', 'assignments', 'stock_locations', 'cable_pieces']) {
      assert.equal(await n(t, 'odoo_ref is not null'), 0, `${t} ohne Odoo-Herkunft`);
    }
    assert.equal(await n('odoo_import_state'), 0, 'kein Odoo-Import gelaufen');
    assert.equal(await n('task_stages', 'not active'), 0, 'Standardphasen bleiben');
    // Plantafel zeigt die aktuelle Woche
    const monday = new Date();
    monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
    const mon = monday.toLocaleDateString('sv-SE');
    assert.ok((await n('assignments', `start::date >= '${mon}'::date and start::date < '${mon}'::date + 14`)) === 145);
    // Bestand und Nummernkreise
    assert.equal((await q(`select sum(quantity)::int s from stock_quants`))[0].s, 5031);
    assert.deepEqual((await q(`select number from tasks order by id limit 1`))[0], { number: 'A-00001' });
    const seq = Object.fromEntries((await q(`select code, next_number from sequences where code in ('debitor','creditor','employee')`)).map((x) => [x.code, Number(x.next_number)]));
    assert.ok(seq.debitor > 10001 && seq.creditor > 70001 && seq.employee > 1020, JSON.stringify(seq));
    const again = await runDemo(['--no-showcase']);
    assert.equal(again.code, 0, again.out);
    assert.match(again.out, /Grunddaten der Demo sind schon geladen – übersprungen/);
    assert.equal(await n('partners'), 44);
  });

  test('eigene Daten (hier aus dem Odoo-Import): bricht ab, ohne etwas anzulegen', async () => {
    await resetDb();
    assert.equal((await runImport(['--csv', DEMO])).code, 0);
    const before = (await q(`select count(*)::int n from partners`))[0].n;
    const r = await runDemo(['--no-showcase']);
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /enthält schon eigene Daten \(44 Kontakte, 21 Mitarbeiter/);
    assert.match(r.out, /--force/);
    assert.equal((await q(`select count(*)::int n from partners`))[0].n, before, 'nichts angelegt');
  });
});

describe('Demodaten für alle Bereiche (Rundgang)', () => {
  before(resetDb);

  test('Demodaten laden alle Bereiche ohne Fehler, Demo-Benutzer können sich anmelden; zweiter Lauf überspringt alles', async () => {
    const r = await runDemo();
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Demodaten für alle Bereiche/);
    assert.doesNotMatch(r.out, /✗/, r.out);
    assert.ok((r.out.match(/✓/g) ?? []).length >= 17, r.out);
    assert.match(r.out, /Passwort für alle: Demo-Kraken-2026/);
    // je Bereich etwas da
    const n = async (t, w = 'true') => (await q(`select count(*)::int n from ${t} where ${w}`))[0].n;
    assert.ok((await n('invoices', `state = 'paid'`)) >= 2);
    assert.ok((await n('invoices', `dunning_level > 0`)) >= 1);
    assert.ok((await n('leads', `state = 'won'`)) >= 1);
    assert.ok((await n('service_contracts', `state = 'active'`)) >= 2);
    assert.ok((await n('debit_runs', `state = 'done'`)) >= 1);
    assert.ok((await n('purchase_orders')) >= 2);
    assert.ok((await n('vendor_bills', `state = 'paid'`)) >= 1);
    assert.ok((await n('attendances')) > 300);
    assert.ok((await n('attendance_days', `'auto' = any(flags)`)) >= 1);
    assert.ok((await n('leaves', `state = 'approved'`)) >= 4);
    assert.ok((await n('expenses', `state = 'approved'`)) >= 2);
    assert.ok((await n('vehicle_fuelings')) >= 20);
    assert.ok((await n('tickets')) >= 4);
    assert.ok((await n('qm_documents', `state = 'valid'`)) >= 2);
    assert.ok((await n('lms_completions')) >= 5);
    assert.ok((await n('work_outputs', `state = 'approved'`)) >= 10);
    assert.ok((await n('work_reports', `state = 'signed'`)) >= 1);
    assert.ok((await n('payroll_exports')) >= 1);
    assert.ok((await n('bank_statement_lines', `state = 'matched'`)) >= 1);
    assert.equal(await n('users', `login like '%@demo.kraken'`), 10);
    // zweiter Lauf: Grunddaten und Rundgang übersprungen (kein Abbruch wegen „eigener Daten“)
    const again = await runDemo();
    assert.equal(again.code, 0, again.out);
    assert.match(again.out, /Rundgang-Demodaten sind schon geladen – übersprungen/);
  });
});

describe('Import live aus Odoo (nachgebauter Odoo-Server)', () => {
  let server;
  let url;
  const calls = [];

  // Kleine Odoo-Datenbank im Format der JSON-RPC-Schnittstelle
  const DATA = {
    'res.country': { fields: { code: { type: 'char' } }, rows: [{ id: 57, code: 'DE' }, { id: 12, code: 'AT' }] },
    'res.partner': {
      fields: {
        name: { type: 'char' }, is_company: { type: 'boolean' }, parent_id: { type: 'many2one', relation: 'res.partner' },
        ref: { type: 'char' }, city: { type: 'char' }, country_id: { type: 'many2one', relation: 'res.country' },
        customer_rank: { type: 'integer' }, supplier_rank: { type: 'integer' }, email: { type: 'char' },
        l10n_de_datev_identifier_customer: { type: 'integer' }, active: { type: 'boolean' },
      },
      rows: [
        { id: 7, name: 'Alpennetz GmbH', is_company: true, parent_id: false, ref: 'K-9', city: 'Wien', country_id: [12, 'Österreich'], customer_rank: 2, supplier_rank: 0, email: false, l10n_de_datev_identifier_customer: 12000, active: true },
        { id: 8, name: 'Eva Gruber', is_company: false, parent_id: [7, 'Alpennetz GmbH'], ref: false, city: false, country_id: false, customer_rank: 0, supplier_rank: 0, email: 'eva@example.at', l10n_de_datev_identifier_customer: false, active: true },
      ],
    },
    'hr.employee': {
      fields: { name: { type: 'char' }, x_studio_personnel_number: { type: 'char' }, private_street: { type: 'char' }, active: { type: 'boolean' } },
      rows: Array.from({ length: 503 }, (_, i) => ({ id: i + 1, name: `Person Nummer${i + 1}`, x_studio_personnel_number: String(5000 + i), private_street: 'Ringstraße 12a', active: true })),
    },
  };

  const PDF = Buffer.from('%PDF-1.4 Testdatei').toString('base64');
  DATA['ir.attachment'] = {
    fields: { name: { type: 'char' }, res_model: { type: 'char' }, res_id: { type: 'integer' }, mimetype: { type: 'char' }, type: { type: 'selection' }, file_size: { type: 'integer' }, datas: { type: 'binary' }, create_date: { type: 'datetime' } },
    rows: [
      { id: 1, name: 'Vertrag.pdf', res_model: 'res.partner', res_id: 7, mimetype: 'application/pdf', type: 'binary', file_size: 18, datas: PDF, create_date: '2025-03-04 09:30:00' },
      { id: 2, name: 'Foto.jpg', res_model: 'res.partner', res_id: 8, mimetype: 'image/jpeg', type: 'binary', file_size: 18, datas: PDF, create_date: '2025-03-05 10:00:00' },
      { id: 3, name: 'Webseite', res_model: 'res.partner', res_id: 7, mimetype: false, type: 'url', file_size: 0, datas: false, create_date: '2025-03-05 10:00:00' },
      { id: 4, name: 'bundle.css', res_model: false, res_id: 0, mimetype: 'text/css', type: 'binary', file_size: 18, datas: PDF, create_date: '2025-03-05 10:00:00' },
      { id: 5, name: 'Rechnung.pdf', res_model: 'account.move', res_id: 3, mimetype: 'application/pdf', type: 'binary', file_size: 18, datas: PDF, create_date: '2025-03-05 10:00:00' },
      // 20 MB laut Odoo: über der Grenze von 15 MB – der Inhalt darf gar nicht erst angefordert werden
      { id: 6, name: 'Riesig.pdf', res_model: 'res.partner', res_id: 7, mimetype: 'application/pdf', type: 'binary', file_size: 20_000_000, datas: PDF, create_date: '2025-03-05 10:00:00' },
    ],
  };
  DATA['mail.message'] = {
    fields: { model: { type: 'char' }, res_id: { type: 'integer' }, body: { type: 'html' }, message_type: { type: 'selection' }, author_id: { type: 'many2one', relation: 'res.partner' }, date: { type: 'datetime' }, subject: { type: 'char' } },
    rows: [
      { id: 1, model: 'res.partner', res_id: 7, body: '<p>Rückruf vereinbart.<br/>Zahlung &amp; Skonto besprochen</p>', message_type: 'comment', author_id: [8, 'Eva Gruber'], date: '2025-04-01 08:15:00', subject: false },
      { id: 2, model: 'res.partner', res_id: 7, body: '', message_type: 'notification', author_id: false, date: '2025-04-01 08:16:00', subject: false },
      { id: 3, model: 'res.partner', res_id: 7, body: '<p>Name geändert</p>', message_type: 'notification', author_id: false, date: '2025-04-01 08:17:00', subject: false },
      { id: 4, model: 'sale.order', res_id: 2, body: '<p>Angebot</p>', message_type: 'comment', author_id: false, date: '2025-04-02 08:00:00', subject: false },
    ],
  };

  before(async () => {
    await resetDb();
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const { params } = JSON.parse(body);
        calls.push(params);
        const reply = (result) => res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
        if (params.service === 'common') return reply(params.args[2] === 'richtig' ? 2 : false);
        const [, , , model, method, args, kwargs] = params.args;
        const m = DATA[model];
        if (!m) return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { message: 'Odoo Server Error', data: { message: `Object ${model} doesn't exist` } } }));
        if (method === 'fields_get') return reply(m.fields);
        if (method === 'search_read') {
          const fields = kwargs.fields;
          const unknown = fields.filter((f) => f !== 'id' && !m.fields[f]);
          if (unknown.length) return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { message: `Invalid field ${unknown[0]}` } }));
          const page = m.rows.slice(kwargs.offset ?? 0, (kwargs.offset ?? 0) + (kwargs.limit ?? 1e9));
          return reply(page.map((r) => Object.fromEntries([['id', r.id], ...fields.map((f) => [f, r[f]])])));
        }
        if (method === 'read') {
          const fields = kwargs.fields;
          return reply(m.rows.filter((r) => args[0].includes(r.id)).map((r) => Object.fromEntries([['id', r.id], ...fields.map((f) => [f, r[f]])])));
        }
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { message: `Methode ${method} unbekannt` } }));
      });
    });
    await new Promise((r) => server.listen(0, r));
    url = `http://localhost:${server.address().port}`;
  });
  after(() => server.close());

  // Zuordnung der eigenen Felder (Wochenstunden gibt es in dieser Odoo-Datenbank nicht)
  const mappingFile = path.join(mkdtempSync(path.join(tmpdir(), 'zuordnung-')), 'zuordnung.json');
  writeFileSync(mappingFile, JSON.stringify({ fields: { employee: { personnelNumber: 'x_studio_personnel_number', weeklyHours: 'x_studio_weekly_hours' } } }));
  const env = (key) => ({ ODOO_URL: url, ODOO_DB: 'firma', ODOO_USER: 'import@firma.de', ODOO_API_KEY: key, ODOO_MAPPING: mappingFile });

  test('falscher API-Schlüssel bricht ab', async () => {
    const r = await runImport(['--odoo'], env('falsch'));
    assert.equal(r.code, 2);
    assert.match(r.out, /Anmeldung bei Odoo fehlgeschlagen/);
  });

  test('liest seitenweise, nur vorhandene Felder, fehlende Module werden übersprungen', async () => {
    calls.length = 0;
    const r = await runImport(['--odoo'], env('richtig'));
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(counts(r.out, 'Kontakte'), [2, 0, 0, 0]);
    assert.deepEqual(counts(r.out, 'Mitarbeiter'), [503, 0, 0, 0]);

    const empReads = calls.filter((c) => c.args?.[3] === 'hr.employee' && c.args[4] === 'search_read');
    assert.deepEqual(empReads.map((c) => c.args[6].offset), [0, 500], 'zwei Seiten à 500');
    assert.ok(empReads[0].args[6].fields.includes('x_studio_personnel_number'), 'zugeordnetes Feld wird gelesen');
    assert.ok(!empReads[0].args[6].fields.includes('x_studio_weekly_hours'), 'nicht vorhandene Felder werden nicht angefragt');
    assert.equal(empReads[0].args[6].context.active_test, false, 'auch archivierte Datensätze');

    // Anhänge: erst die Angaben ohne Inhalt; Inhalt nur je Datei, die gebraucht wird (nicht URL-Verweise, nicht zu große, nicht fremde Modelle)
    const attSearch = calls.filter((c) => c.args?.[3] === 'ir.attachment' && c.args[4] === 'search_read');
    assert.ok(attSearch.every((c) => !c.args[6].fields.includes('datas') && c.args[6].fields.includes('file_size')), 'Seitenabfrage ohne Dateiinhalt');
    const attRead = calls.filter((c) => c.args?.[3] === 'ir.attachment' && c.args[4] === 'read').map((c) => c.args[5][0][0]).sort();
    assert.deepEqual(attRead, [1, 2], 'Inhalt nur der zwei übernommenen Dateien – die 20-MB-Datei (6) wird nicht heruntergeladen');
    assert.match(r.out, /Anhang „Riesig\.pdf“ .* ist größer als 15 MB – nicht übernommen/);
    const [wien] = await q(`select * from partners where odoo_ref = 'res.partner,7'`);
    assert.equal(wien.country_code, 'AT');
    assert.equal(wien.debitor_number, 12000);
    assert.equal(wien.email, null, 'Odoo liefert false für leere Felder');
    const [eva] = await q(`select parent_id from partners where odoo_ref = 'res.partner,8'`);
    assert.equal(eva.parent_id, wien.id);
    const [e] = await q(`select private_street, private_house_number from employees where personnel_number = '5000'`);
    assert.deepEqual(e, { private_street: 'Ringstraße', private_house_number: '12a' });
  });

  test('erneuter Lauf: alles unverändert', async () => {
    calls.length = 0;
    const r = await runImport(['--odoo'], env('richtig'));
    assert.equal(calls.filter((c) => c.args?.[3] === 'ir.attachment' && c.args[4] === 'read').length, 0, 'schon übernommene Dateien werden nicht erneut geladen');
    assert.deepEqual(counts(r.out, 'Kontakte'), [0, 0, 2, 0]);
    assert.deepEqual(counts(r.out, 'Mitarbeiter'), [0, 0, 503, 0]);
    assert.deepEqual(counts(r.out, 'Anhänge'), [0, 0, 2, 0]);
    assert.deepEqual(counts(r.out, 'Notizen'), [0, 0, 1, 0]);
    assert.equal((await q(`select count(*)::int n from attachments`))[0].n, 2, 'nichts doppelt');
    assert.equal((await q(`select count(*)::int n from messages where odoo_ref is not null`))[0].n, 1);
  });

  test('Anhänge und Notizen kommen an den richtigen Datensatz, Systemmeldungen und Fremdes bleiben draußen', async () => {
    const files = await q(`select a.name, a.model, a.mime_type, a.size, a.created_at, a.odoo_ref, convert_from(a.data, 'UTF8') content, p.name partner
      from attachments a join partners p on p.id = a.record_id order by a.id`);
    assert.equal(files.length, 2, 'URL-Verweis, Assets und fremde Modelle werden nicht übernommen');
    assert.deepEqual(files.map((f) => [f.name, f.model, f.partner, f.mime_type]), [
      ['Vertrag.pdf', 'partner', 'Alpennetz GmbH', 'application/pdf'],
      ['Foto.jpg', 'partner', 'Eva Gruber', 'image/jpeg'],
    ]);
    assert.equal(files[0].content, '%PDF-1.4 Testdatei', 'Inhalt unverändert');
    assert.equal(files[0].size, 18);
    assert.equal(files[0].created_at.toISOString(), '2025-03-04T09:30:00.000Z', 'Datum aus Odoo');
    const notes = await q(`select body, model, created_at from messages where odoo_ref is not null`);
    assert.equal(notes.length, 1);
    assert.match(notes[0].body, /^Eva Gruber, 01\.04\.2025: Rückruf vereinbart\.\nZahlung & Skonto besprochen$/);
    assert.equal(notes[0].model, 'partner');
  });
});
