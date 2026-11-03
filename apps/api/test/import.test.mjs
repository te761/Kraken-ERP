/**
 * Tests für den Odoo-Import: CSV-Demodaten und Live-API (gegen einen nachgebauten Odoo-Server).
 * Setzt die Testdatenbank zurück und ruft den Import wie im Betrieb über die Kommandozeile auf.
 */
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const DB = process.env.TEST_DATABASE_URL ?? 'postgres://erp:erp@localhost:5432/erp_test';
const CLI = path.join(import.meta.dirname, '..', 'dist', 'importer', 'cli.js');
const DEMO = path.join(import.meta.dirname, '..', 'demo', 'odoo-export');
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

describe('Import aus CSV (Demodaten)', () => {
  before(resetDb);

  test('erster Lauf legt alles an, meldet nur die fehlerhafte IBAN', async () => {
    const r = await runImport(['--demo']);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(counts(r.out, 'Kontakte'), [44, 0, 0, 0]);
    assert.deepEqual(counts(r.out, 'Mitarbeiter'), [21, 0, 0, 0]);
    assert.deepEqual(counts(r.out, 'Produkte'), [30, 0, 0, 0]);
    assert.deepEqual(counts(r.out, 'Bankkonten'), [4, 0, 0, 1]);
    assert.deepEqual(counts(r.out, 'Fahrzeuge'), [9, 0, 0, 0]);
    assert.deepEqual(counts(r.out, 'Aufgabenphasen'), [7, 0, 0, 0]);
    assert.deepEqual(counts(r.out, 'Projekte'), [6, 0, 0, 0]);
    assert.deepEqual(counts(r.out, 'Aufgaben'), [30, 0, 0, 0]);
    assert.deepEqual(counts(r.out, 'Einsätze'), [145, 0, 0, 0]);
    assert.match(r.out, /Ungültige IBAN/);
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
    assert.equal(t.grid_operator, 'Rheinruhr Netz GmbH');
    assert.equal(t.nvp_status, 'approved');
    assert.equal(t.allocated_hours, '9.00');
    const people = await q(`select e.full_name from task_assignees a join employees e on e.id = a.employee_id where a.task_id = $1 order by 1`, [t.id]);
    assert.deepEqual(people.map((p) => p.full_name), ['Andreas Kowalski', 'Mehmet Yılmaz', 'Tim Neumann'], 'Odoo-Benutzer → Mitarbeiter');
    assert.equal((await q(`select nvp_status from tasks where voucher_number = 'GVL-26-021'`))[0].nvp_status, 'rejected');

    // Aufgabe ohne Kunden in Odoo → Auftraggeber des Projekts
    const [noOwner] = await q(`select o.name from tasks t join partners o on o.id = t.partner_id where t.name = 'Rohrgraben DN 150 Abschnitt 2'`);
    assert.equal(noOwner.name, 'Stadtwerke Emscherstadt AG');

    // Fahrzeugname ohne Kennzeichen, Art erkannt
    const v = Object.fromEntries((await q('select license_plate, name, type from vehicles')).map((x) => [x.license_plate ?? x.name, x]));
    assert.equal(v['MU-NB 401'].name, 'Volkswagen Crafter Montage 1');
    assert.equal(v['MU-NB 450'].type, 'truck');
    assert.equal(v['Kubota KX057 Minibagger'].type, 'excavator');

    // Einsätze liegen in der aktuellen Woche, 7–16 Uhr Ortszeit
    const [a] = await q(`select to_char(start at time zone 'Europe/Berlin', 'HH24:MI') s, to_char("end" at time zone 'Europe/Berlin', 'HH24:MI') e,
      date_trunc('week', start at time zone 'Europe/Berlin')::date = date_trunc('week', now() at time zone 'Europe/Berlin')::date as this_week, label
      from assignments where note = 'Kolonne A' order by start limit 1`);
    assert.deepEqual(a, { s: '07:00', e: '16:00', this_week: true, label: 'RRN Los 3' });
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
    const r = await runImport(['--demo']);
    assert.deepEqual(counts(r.out, 'Kontakte'), [0, 0, 44, 0]);
    assert.deepEqual(counts(r.out, 'Mitarbeiter'), [0, 0, 21, 0]);
    assert.deepEqual(counts(r.out, 'Aufgaben'), [0, 0, 30, 0]);
    assert.deepEqual(counts(r.out, 'Einsätze'), [0, 0, 145, 0]);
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

  test('fehlender Ordner bricht mit verständlicher Meldung ab', async () => {
    const r = await runImport(['--csv', '/gibt/es/nicht']);
    assert.equal(r.code, 2);
    assert.match(r.out, /Ordner .* nicht gefunden/);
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
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { message: `Methode ${method} unbekannt` } }));
      });
    });
    await new Promise((r) => server.listen(0, r));
    url = `http://localhost:${server.address().port}`;
  });
  after(() => server.close());

  const env = (key) => ({ ODOO_URL: url, ODOO_DB: 'firma', ODOO_USER: 'import@firma.de', ODOO_API_KEY: key });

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
    assert.ok(!empReads[0].args[6].fields.includes('x_studio_weekly_hours'), 'nicht vorhandene Felder werden nicht angefragt');
    assert.equal(empReads[0].args[6].context.active_test, false, 'auch archivierte Datensätze');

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
    const r = await runImport(['--odoo'], env('richtig'));
    assert.deepEqual(counts(r.out, 'Kontakte'), [0, 0, 2, 0]);
    assert.deepEqual(counts(r.out, 'Mitarbeiter'), [0, 0, 503, 0]);
  });
});
