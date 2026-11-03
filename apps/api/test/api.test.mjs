/**
 * API-Tests gegen eine echte PostgreSQL-Datenbank.
 * Setzt die Datenbank TEST_DATABASE_URL zurück, startet die gebaute API und prüft die Kernfunktionen.
 * Aufruf: npm test (baut vorher)
 */
import { spawn } from 'node:child_process';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import pg from 'pg';

const DB = process.env.TEST_DATABASE_URL ?? 'postgres://erp:erp@localhost:5432/erp_test';
const PORT = 3999;
const BASE = `http://localhost:${PORT}/api`;
let server;
let admin;

async function call(token, method, url, body) {
  const res = await fetch(BASE + url, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = res.status === 204 ? null : await res.json();
  return { status: res.status, data };
}
const as = (token) => ({
  get: (u) => call(token, 'GET', u),
  post: (u, b) => call(token, 'POST', u, b),
  patch: (u, b) => call(token, 'PATCH', u, b),
  del: (u) => call(token, 'DELETE', u),
});

async function login(l, p) {
  const r = await call(null, 'POST', '/auth/login', { login: l, password: p });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return as(r.data.token);
}

before(async () => {
  const c = new pg.Client(DB);
  await c.connect();
  await c.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public; DROP SCHEMA IF EXISTS drizzle CASCADE;');
  await c.end();
  server = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'dist', 'main.js')], {
    env: { ...process.env, PORT: String(PORT), DATABASE_URL: DB, ADMIN_PASSWORD: 'test-admin-1', COMPANY_NAME: 'Testfirma GmbH' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stdout.on('data', (d) => (log += d));
  server.stderr.on('data', (d) => (log += d));
  // Serverfehler bei Bedarf sichtbar machen: DEBUG_API=1 npm test
  if (process.env.DEBUG_API) for (const s of [server.stdout, server.stderr]) s.on('data', (d) => process.stderr.write(d));
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${BASE}/health`)).ok) break;
    } catch {}
    if (server.exitCode !== null) throw new Error('API startet nicht:\n' + log);
    await new Promise((r) => setTimeout(r, 100));
  }
  admin = await login('admin@example.com', 'test-admin-1');
});

after(() => server?.kill());

describe('Anmeldung', () => {
  test('falsches Passwort wird abgelehnt', async () => {
    const r = await call(null, 'POST', '/auth/login', { login: 'admin@example.com', password: 'falsch' });
    assert.equal(r.status, 401);
  });
  test('ohne Token kein Zugriff', async () => {
    assert.equal((await call(null, 'GET', '/models/partner')).status, 401);
    assert.equal((await call('kaputt.token.x', 'GET', '/models/partner')).status, 401);
  });
  test('/auth/me liefert Rechte und Unternehmen', async () => {
    const r = await admin.get('/auth/me');
    assert.deepEqual(r.data.permissions, ['*']);
    assert.equal(r.data.companies[0].name, 'Testfirma GmbH');
  });
});

describe('Kontakte', () => {
  test('Anlegen vergibt Kontaktnummer und DATEV-Debitor', async () => {
    const r = await admin.post('/models/partner', { name: 'Nordnetz GmbH', isCustomer: true, email: ' Info@Nordnetz.Example ' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.ref, 'K000001');
    assert.equal(r.data.debitorNumber, 10000);
    assert.equal(r.data.creditorNumber, null);
    assert.equal(r.data.email, 'info@nordnetz.example');
    assert.equal(r.data.isCompany, true);
  });

  test('Lieferant werden vergibt nachträglich Kreditorennummer', async () => {
    const { data: p } = await admin.post('/models/partner', { name: 'Rohrhandel Beispiel KG' });
    assert.equal(p.creditorNumber, null);
    const r = await admin.patch(`/models/partner/${p.id}`, { isSupplier: true });
    assert.equal(r.data.creditorNumber, 70000);
  });

  test('Validierung meldet Fehler je Feld', async () => {
    const r = await admin.post('/models/partner', { email: 'keine-mail', paymentTermDays: 'abc', unbekannt: 1 });
    assert.equal(r.status, 400);
    assert.equal(r.data.fields.name, 'Pflichtfeld');
    assert.ok(r.data.fields.email);
    assert.ok(r.data.fields.paymentTermDays);
    assert.ok(r.data.fields.unbekannt);
  });

  test('Ansprechpartner, Filter und Anzeigenamen', async () => {
    const { data: firm } = await admin.post('/models/partner', { name: 'Stadtwerke Beispielstadt AG' });
    const { data: person } = await admin.post('/models/partner', { name: 'Anna Köhler', parentId: firm.id });
    assert.equal(person.isCompany, false);
    assert.equal(person._display.parentId, 'Stadtwerke Beispielstadt AG');
    const list = await admin.get(`/models/partner?f.parentId=${firm.id}`);
    assert.deepEqual(list.data.items.map((p) => p.name), ['Anna Köhler']);
    const self = await admin.patch(`/models/partner/${firm.id}`, { parentId: firm.id });
    assert.equal(self.status, 400);
  });

  test('Suche ist unabhängig von Groß-/Kleinschreibung und behandelt % wörtlich', async () => {
    assert.equal((await admin.get('/models/partner?q=nordNETZ')).data.total, 1);
    assert.equal((await admin.get('/models/partner?q=%25')).data.total, 0);
  });

  test('Sortierung und Seiten', async () => {
    const r = await admin.get('/models/partner?sort=-name&limit=2');
    assert.equal(r.data.items.length, 2);
    assert.ok(r.data.total >= 4);
    assert.ok(r.data.items[0].name.localeCompare(r.data.items[1].name, 'de') >= 0);
  });

  test('IBAN wird geprüft und normalisiert', async () => {
    const { data: p } = await admin.post('/models/partner', { name: 'Bankkunde' });
    const bad = await admin.post('/models/partner_bank', { partnerId: p.id, iban: 'DE89 3704 0044 0532 0130 01' });
    assert.equal(bad.status, 400);
    const ok = await admin.post('/models/partner_bank', { partnerId: p.id, iban: 'de89 3704 0044 0532 0130 00', bic: 'cobadeffxxx' });
    assert.equal(ok.status, 201, JSON.stringify(ok.data));
    assert.equal(ok.data.iban, 'DE89370400440532013000');
    assert.equal(ok.data.bic, 'COBADEFFXXX');
  });

  test('Verlauf zeigt Änderungen mit Namen von Verknüpfungen', async () => {
    const { data: a } = await admin.post('/models/partner', { name: 'Firma A' });
    const { data: b } = await admin.post('/models/partner', { name: 'Person B', parentId: a.id });
    await admin.patch(`/models/partner/${b.id}`, { phone: '0201 123', parentId: null });
    await admin.patch(`/models/partner/${b.id}`, { phone: '0201 123' }); // keine Änderung → kein Eintrag
    const h = await admin.get(`/models/partner/${b.id}/history`);
    assert.deepEqual(h.data.map((e) => e.action), ['write', 'create']);
    assert.deepEqual(h.data[0].changes.phone, [null, '0201 123']);
    assert.deepEqual(h.data[0].changes.parentId, [a.id, null]);
    assert.equal(h.data[0].names.parentId[String(a.id)], 'Firma A');
    assert.equal(h.data[0].userName, 'Administrator');
  });

  test('Archivieren blendet aus, Löschen mit Verweisen wird verhindert', async () => {
    const { data: firm } = await admin.post('/models/partner', { name: 'Altkunde GmbH' });
    await admin.post('/models/partner', { name: 'Kontakt Alt', parentId: firm.id });
    const del = await admin.del(`/models/partner/${firm.id}`);
    assert.equal(del.status, 409);
    await admin.patch(`/models/partner/${firm.id}`, { active: false });
    assert.equal((await admin.get('/models/partner?q=Altkunde')).data.total, 0);
    assert.equal((await admin.get('/models/partner?q=Altkunde&active=false')).data.total, 1);
    const h = await admin.get(`/models/partner/${firm.id}/history`);
    assert.equal(h.data[0].action, 'archive');
  });

  test('Nummernkreis vergibt bei paralleler Anlage keine Nummer doppelt', async () => {
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => admin.post('/models/partner', { name: `Parallel ${i}`, isCustomer: true })));
    const refs = results.map((r) => r.data.ref);
    const debitors = results.map((r) => r.data.debitorNumber);
    assert.equal(new Set(refs).size, 20);
    assert.equal(new Set(debitors).size, 20);
  });
});

describe('Mitarbeiter und Produkte', () => {
  test('Mitarbeiter: Personalnummer, Name, Datumsprüfung', async () => {
    const { data: dep } = await admin.post('/models/department', { name: 'Tiefbau', costCenter: '4100' });
    const r = await admin.post('/models/employee', { firstName: 'Mehmet', lastName: 'Yilmaz', departmentId: dep.id, entryDate: '2019-04-01' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.personnelNumber, '00001');
    assert.equal(r.data.fullName, 'Mehmet Yilmaz');
    assert.equal(r.data._display.departmentId, 'Tiefbau');
    const bad = await admin.patch(`/models/employee/${r.data.id}`, { exitDate: '2018-01-01' });
    assert.equal(bad.status, 400);
    assert.ok(bad.data.fields.exitDate);
    const dup = await admin.post('/models/employee', { lastName: 'Doppelt', personnelNumber: '00001' });
    assert.equal(dup.status, 409);
  });

  test('Produkt: Standardwerte und Beträge', async () => {
    const { data: units } = await admin.get('/models/uom?q=Stk');
    const r = await admin.post('/models/product', { name: 'Hauseinführung', uomId: units.items[0].id, salePrice: '189,5' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.salePrice, '189.50');
    assert.equal(r.data.costPrice, '0.00');
    assert.equal(r.data.taxRate, '19');
    assert.equal(r.data.type, 'consu');
    assert.equal(r.data.canBeSold, true);
    const bad = await admin.patch(`/models/product/${r.data.id}`, { salePrice: '1.234' });
    assert.equal(bad.status, 400);
    const cleared = await admin.patch(`/models/product/${r.data.id}`, { salePrice: null });
    assert.equal(cleared.data.salePrice, '0.00');
  });
});

describe('Rechte und Unternehmen', () => {
  let reader;
  let readerId;

  before(async () => {
    const { data: roles } = await admin.get('/models/role?q=Nur Lesen');
    const r = await admin.post('/models/user', {
      name: 'Lea Leser',
      login: 'lea@example.com',
      password: 'lesen1234',
      companyId: 1,
      roleIds: [roles.items[0].id],
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.password, undefined);
    assert.equal(r.data.passwordHash, undefined);
    assert.equal(r.data._display.roleIds[0].name, 'Nur Lesen');
    readerId = r.data.id;
    reader = await login('lea@example.com', 'lesen1234');
  });

  test('Leserolle darf lesen, aber nicht schreiben', async () => {
    assert.equal((await reader.get('/models/partner')).status, 200);
    assert.equal((await reader.post('/models/partner', { name: 'X' })).status, 403);
    assert.equal((await reader.patch('/models/partner/1', { name: 'X' })).status, 403);
    assert.equal((await reader.get('/models/user')).status, 403);
  });

  test('Menü enthält nur erlaubte Modelle', async () => {
    const meta = (await reader.get('/meta')).data;
    const names = meta.map((m) => m.name);
    assert.ok(names.includes('partner'));
    assert.ok(!names.includes('role'));
    assert.equal(meta.find((m) => m.name === 'partner').access.create, false);
  });

  test('Rechteänderung wirkt sofort', async () => {
    const { data: roles } = await admin.get('/models/role?q=Stammdatenpflege');
    await admin.patch(`/models/user/${readerId}`, { roleIds: [roles.items[0].id] });
    assert.equal((await reader.post('/models/partner', { name: 'Jetzt erlaubt' })).status, 201);
  });

  test('Daten anderer Unternehmen bleiben unsichtbar', async () => {
    const { data: comp } = await admin.post('/models/company', { name: 'Tochter GmbH', countryCode: 'DE', currency: 'EUR' });
    assert.equal(comp.name, 'Tochter GmbH');
    const { data: secret } = await admin.post('/models/partner', { name: 'Nur Tochter', companyId: comp.id });
    const { data: shared } = await admin.post('/models/partner', { name: 'Für alle', companyId: null });
    assert.equal((await reader.get(`/models/partner/${secret.id}`)).status, 404);
    assert.equal((await reader.get('/models/partner?q=Nur Tochter')).data.total, 0);
    assert.equal((await reader.get(`/models/partner/${shared.id}`)).status, 200);
    const steal = await reader.post('/models/partner', { name: 'Fremd', companyId: comp.id });
    assert.equal(steal.status, 403);
  });

  test('Passwort ändern und Selbst-Archivierung verhindern', async () => {
    await admin.patch(`/models/user/${readerId}`, { password: 'neues-passwort' });
    await login('lea@example.com', 'neues-passwort');
    const me = (await admin.get('/auth/me')).data;
    assert.equal((await admin.patch(`/models/user/${me.id}`, { active: false })).status, 400);
    const h = await admin.get(`/models/user/${readerId}/history`);
    assert.deepEqual(h.data[0].changes.password, ['***', '***']);
  });

  test('archivierter Benutzer verliert sofort den Zugang', async () => {
    await admin.patch(`/models/user/${readerId}`, { active: false });
    assert.equal((await reader.get('/models/partner')).status, 401);
  });
});

describe('Export, Massenaktionen, PDF', () => {
  async function file(url) {
    const r = await fetch(BASE + url, { headers: { authorization: `Bearer ${adminToken}` } });
    return { status: r.status, type: r.headers.get('content-type'), disposition: r.headers.get('content-disposition'), buf: Buffer.from(await r.arrayBuffer()) };
  }
  let adminToken;
  before(async () => {
    adminToken = (await call(null, 'POST', '/auth/login', { login: 'admin@example.com', password: 'test-admin-1' })).data.token;
    await admin.post('/models/partner', { name: 'Export Müller GmbH', isCustomer: true, city: 'Essen', paymentTermDays: 14 });
    await admin.post('/models/partner', { name: '=HYPERLINK("http://x")', city: 'Bochum', phone: '+49 201 1' });
  });

  test('Excel-Export mit gewählten Spalten, Filtern und deutschem Dateinamen', async () => {
    const r = await file('/models/partner/export?q=Export&columns=name,city,isCustomer,paymentTermDays');
    assert.equal(r.status, 200);
    assert.match(r.type, /spreadsheetml/);
    assert.match(r.disposition, /filename\*=UTF-8''Kontakte_/);
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(r.buf);
    const rows = [];
    wb.worksheets[0].eachRow((row) => rows.push(row.values.slice(1)));
    assert.deepEqual(rows[0], ['Name', 'Ort', 'Kunde', 'Zahlungsziel (Tage)']);
    assert.deepEqual(rows.slice(1), [['Export Müller GmbH', 'Essen', 'Ja', 14]]);
  });

  test('CSV für deutsches Excel, Formeln entschärft, Telefonnummer bleibt', async () => {
    const r = await file('/models/partner/export?format=csv&q=HYPERLINK&columns=name,phone');
    const text = r.buf.toString('utf8');
    assert.ok(text.startsWith('﻿'), 'BOM für Umlaute in Excel');
    const [head, line] = text.slice(1).trim().split('\r\n');
    assert.equal(head, 'Name;Telefon');
    assert.equal(line, `"'=HYPERLINK(""http://x"")";+49 201 1`);
  });

  test('Export nur ausgewählter Datensätze', async () => {
    const { data } = await admin.get('/models/partner?q=Export');
    const r = await file(`/models/partner/export?format=csv&columns=name&ids=${data.items[0].id}`);
    assert.equal(r.buf.toString('utf8').trim().split('\r\n').length, 2);
  });

  test('Massenaktionen: archivieren, wiederherstellen, löschen mit Teilfehlern', async () => {
    const { data: a } = await admin.post('/models/partner', { name: 'Bulk A' });
    const { data: b } = await admin.post('/models/partner', { name: 'Bulk B' });
    await admin.post('/models/partner', { name: 'Bulk B Kontakt', parentId: b.id });
    let r = await admin.post('/models/partner/bulk', { ids: [a.id, b.id], action: 'archive' });
    assert.deepEqual(r.data, { done: 2, errors: [] });
    assert.equal((await admin.get(`/models/partner/${a.id}`)).data.active, false);
    r = await admin.post('/models/partner/bulk', { ids: [a.id, b.id], action: 'unarchive' });
    assert.equal(r.data.done, 2);
    r = await admin.post('/models/partner/bulk', { ids: [a.id, b.id], action: 'delete' });
    assert.equal(r.data.done, 1);
    assert.deepEqual(r.data.errors.map((e) => e.id), [b.id]);
    assert.equal((await admin.get(`/models/partner/${a.id}`)).status, 404);
    assert.equal((await admin.post('/models/partner/bulk', { ids: [], action: 'archive' })).status, 400);
  });

  test('PDF-Stammdatenblatt', async () => {
    await admin.patch('/models/company/1', { street: 'Musterstraße 1', zip: '45127', city: 'Essen', iban: 'DE89 3704 0044 0532 0130 00' });
    const { data } = await admin.get('/models/partner?q=Export');
    const r = await file(`/models/partner/${data.items[0].id}/pdf`);
    assert.equal(r.status, 200);
    assert.equal(r.type, 'application/pdf');
    assert.equal(r.buf.subarray(0, 5).toString(), '%PDF-');
    assert.ok(r.buf.length > 2000);
    assert.equal((await file('/models/partner/999999/pdf')).status, 404);
    const bad = await admin.patch('/models/company/1', { iban: 'DE00 1234' });
    assert.equal(bad.status, 400);
  });
});

describe('Projekte, Aufgaben, Einsatzplanung', () => {
  let partnerId, projectId, empA, empB, vehicleId;
  before(async () => {
    partnerId = (await admin.post('/models/partner', { name: 'Netz AG', street: 'Netzweg 1', zip: '45127', city: 'Essen' })).data.id;
    empA = (await admin.post('/models/employee', { firstName: 'Anna', lastName: 'Planer' })).data.id;
    empB = (await admin.post('/models/employee', { firstName: 'Bernd', lastName: 'Bau' })).data.id;
    vehicleId = (await admin.post('/models/vehicle', { name: 'Crafter', licensePlate: 'mu-nb 1', type: 'van' })).data.id;
  });

  test('Fahrzeug: Kennzeichen in Großbuchstaben, Pflichtfelder', async () => {
    assert.equal((await admin.get(`/models/vehicle/${vehicleId}`)).data.licensePlate, 'MU-NB 1');
    assert.equal((await admin.post('/models/vehicle', { name: 'X', licensePlate: 'MU-NB 1', type: 'van' })).status, 409);
  });

  test('Projekt: Kurzbezeichnung optional und eindeutig, Datumsprüfung', async () => {
    const r = await admin.post('/models/project', { name: 'HA Gas Los 1', code: 'LOS1', partnerId, state: 'active' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    projectId = r.data.id;
    assert.equal((await admin.post('/models/project', { name: 'Ohne Kürzel', state: 'active' })).data.code, null);
    assert.equal((await admin.post('/models/project', { name: 'Doppelt', code: 'LOS1', state: 'active' })).status, 409);
    assert.equal((await admin.patch(`/models/project/${projectId}`, { startDate: '2026-05-01', endDate: '2026-04-01' })).status, 400);
  });

  test('Aufgabe: Nummer, Startphase, Kunde und Baustelle vom Projekt', async () => {
    const r = await admin.post('/models/task', { name: 'HA Birkenweg 4', projectId, assigneeIds: [empB, empA, empB], allocatedHours: '6,5' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.match(r.data.number, /^A-\d{5}$/);
    assert.equal(r.data._display.stageId, 'Neu');
    assert.equal(r.data.partnerId, partnerId);
    assert.equal(r.data.siteStreet, 'Netzweg 1');
    assert.equal(r.data.allocatedHours, '6.50');
    assert.deepEqual(r.data.assigneeIds, [empA, empB].sort((a, b) => a - b));
    // gleiche Personen in anderer Reihenfolge sind keine Änderung
    await admin.patch(`/models/task/${r.data.id}`, { assigneeIds: [empB, empA] });
    const h = await admin.get(`/models/task/${r.data.id}/history`);
    assert.deepEqual(h.data.map((e) => e.action), ['create']);
    assert.equal((await admin.patch(`/models/task/${r.data.id}`, { parentId: r.data.id })).status, 400);
    assert.equal(
      (await admin.patch(`/models/task/${r.data.id}`, { plannedStart: '2026-11-04T08:00:00Z', plannedEnd: '2026-11-04T07:00:00Z' })).status,
      400,
    );
  });

  test('Liste liefert Ausführende nur auf Anfrage mit', async () => {
    const plain = await admin.get(`/models/task?f.projectId=${projectId}`);
    assert.equal(plain.data.items[0].assigneeIds, undefined);
    const withPeople = await admin.get(`/models/task?f.projectId=${projectId}&include=assigneeIds`);
    assert.deepEqual(withPeople.data.items[0]._display.assigneeIds.map((p) => p.name).sort(), ['Anna Planer', 'Bernd Bau']);
  });

  test('Einsatz: Label vom Projekt, Projekt von der Aufgabe, Zeiten geprüft', async () => {
    const { data: task } = await admin.get(`/models/task?f.projectId=${projectId}`);
    const r = await admin.post('/models/assignment', {
      employeeId: empA,
      taskId: task.items[0].id,
      vehicleId,
      start: '2026-11-04T06:00:00Z',
      end: '2026-11-04T15:00:00Z',
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.projectId, projectId);
    assert.equal(r.data.label, 'LOS1');
    assert.match(r.data.number, /^E-\d{5}$/);
    const bad = await admin.post('/models/assignment', { employeeId: empA, start: '2026-11-04T15:00:00Z', end: '2026-11-04T06:00:00Z' });
    assert.equal(bad.status, 400);
    assert.ok(bad.data.fields.end);

    // Projektwechsel: automatisches Label folgt, eigenes Label bleibt
    const other = (await admin.post('/models/project', { name: 'Glasfaser', code: 'GF', state: 'active' })).data.id;
    assert.equal((await admin.patch(`/models/assignment/${r.data.id}`, { projectId: other })).data.label, 'GF');
    await admin.patch(`/models/assignment/${r.data.id}`, { label: 'Kolonne A' });
    assert.equal((await admin.patch(`/models/assignment/${r.data.id}`, { projectId })).data.label, 'Kolonne A');
  });

  test('Zeitraumfilter für die Plantafel', async () => {
    await admin.post('/models/assignment', { employeeId: empB, start: '2026-11-10T06:00:00Z', end: '2026-11-10T15:00:00Z' });
    const week = await admin.get('/models/assignment?f.start__lt=2026-11-09T00:00:00Z&f.end__gt=2026-11-02T00:00:00Z');
    assert.equal(week.data.total, 1);
    const both = await admin.get('/models/assignment?f.start__lt=2026-11-16T00:00:00Z&f.end__gt=2026-11-02T00:00:00Z');
    assert.equal(both.data.total, 2);
    assert.equal((await admin.get('/models/assignment?f.start__lt=kaputt')).status, 400);
    assert.equal((await admin.get('/models/assignment?f.label__lt=x')).status, 400);
  });

  test('Rolle Disposition: plant, aber pflegt keine Kontakte', async () => {
    const { data: roles } = await admin.get('/models/role?q=Disposition');
    await admin.post('/models/user', { name: 'Dora Dispo', login: 'dora@example.com', password: 'dispo1234', companyId: 1, roleIds: [roles.items[0].id] });
    const dora = await login('dora@example.com', 'dispo1234');
    const created = await dora.post('/models/assignment', { employeeId: empB, start: '2026-11-11T06:00:00Z', end: '2026-11-11T15:00:00Z' });
    assert.equal(created.status, 201);
    assert.equal((await dora.del(`/models/assignment/${created.data.id}`)).status, 204);
    assert.equal((await dora.post('/models/partner', { name: 'X' })).status, 403);
    assert.equal((await dora.get('/models/partner')).status, 200);
    const meta = (await dora.get('/meta')).data.find((m) => m.name === 'assignment');
    assert.equal(meta.defaultView, 'planning');
  });
});

describe('Außendienst: Bautagesbericht, Anhänge, Notizen, Aktionen', () => {
  let taskId, reportId, token;
  // gültiges 1×1-PNG
  const SIG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  before(async () => {
    token = (await call(null, 'POST', '/auth/login', { login: 'admin@example.com', password: 'test-admin-1' })).data.token;
    const p = (await admin.post('/models/project', { name: 'Bericht-Projekt', state: 'active' })).data.id;
    taskId = (await admin.post('/models/task', { name: 'HA Teststraße 1', projectId: p })).data.id;
  });

  test('Bericht: Nummer, Projekt von der Aufgabe, Zeitprüfung', async () => {
    const bad = await admin.post('/models/work_report', { taskId, date: '2026-11-04', workStart: '7 Uhr' });
    assert.equal(bad.status, 400);
    const r = await admin.post('/models/work_report', { taskId, date: '2026-11-04', workStart: '07:00', workEnd: '15:30' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    reportId = r.data.id;
    assert.match(r.data.number, /^BTB-\d{5}$/);
    assert.equal(r.data._display.projectId, 'Bericht-Projekt');
    assert.equal(r.data.state, 'draft');
    const line = await admin.post('/models/work_report_line', { reportId, description: 'Kopfloch', quantity: '2' });
    assert.equal(line.status, 201);
  });

  test('Notizen und Anhänge erscheinen im Verlauf; HTML wird nur heruntergeladen', async () => {
    assert.equal((await admin.post(`/models/work_report/${reportId}/notes`, { text: '  ' })).status, 400);
    await admin.post(`/models/work_report/${reportId}/notes`, { text: 'Wurzeln im Graben' });
    const up = await admin.post(`/models/work_report/${reportId}/attachments`, {
      name: 'foto.png', mimeType: 'image/png', data: Buffer.from('bild').toString('base64'),
    });
    assert.equal(up.status, 201);
    const evil = await admin.post(`/models/work_report/${reportId}/attachments`, {
      name: 'x.html', mimeType: 'text/html', data: Buffer.from('<script>alert(1)</script>').toString('base64'),
    });
    const res = await fetch(`${BASE}/attachments/${evil.data.id}`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.headers.get('content-type'), 'application/octet-stream');
    assert.match(res.headers.get('content-disposition'), /^attachment/);
    const img = await fetch(`${BASE}/attachments/${up.data.id}`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(img.headers.get('content-type'), 'image/png');
    const h = (await admin.get(`/models/work_report/${reportId}/history`)).data;
    assert.ok(h.some((e) => e.action === 'note' && e.changes.body === 'Wurzeln im Graben'));
    assert.equal(h.filter((e) => e.action === 'attach').length, 2);
  });

  test('Unterschreiben: erst mit Arbeiten, danach gesperrt', async () => {
    const meta = (await admin.get('/meta')).data.find((m) => m.name === 'work_report');
    assert.deepEqual(meta.actions[0].input.map((f) => f.type), ['char', 'signature']);
    assert.deepEqual(meta.readonlyIf, { state: 'signed' });

    let r = await admin.post(`/models/work_report/${reportId}/actions/sign`, { signedBy: 'Bauüberwachung', signature: SIG });
    assert.equal(r.status, 400);
    assert.ok(r.data.fields.activities);
    r = await admin.post(`/models/work_report/${reportId}/actions/sign`, { signedBy: 'Bauüberwachung', signature: 'kaputt' });
    assert.equal(r.status, 400);
    // abgeschnittenes PNG wird abgelehnt (wäre im PDF nicht darstellbar)
    await admin.patch(`/models/work_report/${reportId}`, { activities: 'HA Gas hergestellt' });
    r = await admin.post(`/models/work_report/${reportId}/actions/sign`, { signedBy: 'X', signature: SIG.slice(0, 60) });
    assert.equal(r.status, 400);

    r = await admin.post(`/models/work_report/${reportId}/actions/sign`, { signedBy: 'Bauüberwachung', signature: SIG });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.record.state, 'signed');
    assert.equal(r.data.record.signedBy, 'Bauüberwachung');

    assert.equal((await admin.patch(`/models/work_report/${reportId}`, { obstacles: 'x' })).status, 409);
    assert.equal((await admin.post('/models/work_report_line', { reportId, description: 'Nachtrag', quantity: 1 })).status, 409);
    assert.equal((await admin.post(`/models/work_report/${reportId}/actions/sign`, { signedBy: 'X', signature: SIG })).status, 409);

    // gesperrt: keine Fotos mehr, nichts löschen
    assert.equal((await admin.post(`/models/work_report/${reportId}/attachments`, { name: 'spät.jpg', mimeType: 'image/jpeg', data: 'YQ==' })).status, 409);
    assert.equal((await admin.del(`/models/work_report/${reportId}`)).status, 409);
    const files = (await admin.get(`/models/work_report/${reportId}/attachments`)).data;
    const sig = files.find((f) => f.purpose === 'signature');
    assert.ok(sig);
    assert.equal((await admin.del(`/attachments/${sig.id}`)).status, 409);
    const photo = files.find((f) => f.name === 'foto.png');
    assert.equal((await admin.del(`/attachments/${photo.id}`)).status, 409);
    // PDF trotz kaputter „foto.png“ (siehe oben) – die Datei wird einfach nicht eingebettet
    const pdf = await fetch(`${BASE}/models/work_report/${reportId}/pdf`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(pdf.status, 200);
  });

  test('Monteur: schreibt Berichte, aber keine Aufgaben; Leser darf keine Dateien hochladen', async () => {
    const { data: roles } = await admin.get('/models/role?q=Monteur');
    await admin.post('/models/user', { name: 'Max Monteur', login: 'max@example.com', password: 'monteur123', companyId: 1, roleIds: [roles.items[0].id] });
    const max = await login('max@example.com', 'monteur123');
    assert.equal((await max.post('/models/work_report', { taskId, date: '2026-11-05' })).status, 201);
    assert.equal((await max.patch(`/models/task/${taskId}`, { name: 'x' })).status, 403);
    const { data: reader } = await admin.get('/models/role?q=Nur Lesen');
    await admin.post('/models/user', { name: 'Lisa Leser', login: 'lisa@example.com', password: 'leser1234', companyId: 1, roleIds: [reader.items[0].id] });
    const lisa = await login('lisa@example.com', 'leser1234');
    const up = await lisa.post(`/models/partner/1/attachments`, { name: 'a.txt', mimeType: 'text/plain', data: 'YQ==' });
    assert.equal(up.status, 403);
  });
});
