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
import net from 'node:net';
import httpModule from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const DB = process.env.TEST_DATABASE_URL ?? 'postgres://erp:erp@localhost:5432/erp_test';
const PORT = 3999;
const BASE = `http://localhost:${PORT}/api`;
const SMTP_PORT = 2599;
// Mail-Ausgang: ein lokaler SMTP-Server fängt die Benachrichtigungen auf
const OUT_SMTP_PORT = 2598;
const outbox = [];
let outSmtp;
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
  put: (u, b) => call(token, 'PUT', u, b),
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
  const { SMTPServer } = createRequire(import.meta.url)('smtp-server');
  const { simpleParser } = createRequire(import.meta.url)('mailparser');
  outSmtp = new SMTPServer({
    authOptional: true,
    disabledCommands: ['STARTTLS'],
    logger: false,
    onData(stream, session, cb) {
      simpleParser(stream).then((m) => {
        outbox.push({ to: session.envelope.rcptTo.map((r) => r.address), subject: m.subject, text: m.text, html: m.html, replyTo: m.replyTo?.text, from: m.from?.text, attachments: (m.attachments ?? []).map((a) => ({ name: a.filename, type: a.contentType, data: a.content })) });
        cb();
      }, cb);
    },
  });
  await new Promise((r) => outSmtp.listen(OUT_SMTP_PORT, '127.0.0.1', r));
  server = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'dist', 'main.js')], {
    env: { ...process.env, PORT: String(PORT), DATABASE_URL: DB, ADMIN_PASSWORD: 'test-admin-1', COMPANY_NAME: 'Testfirma GmbH', INBOX_SMTP_PORT: String(SMTP_PORT), DISABLE_JOBS: '1',
      MAIL_SMTP_HOST: '127.0.0.1', MAIL_SMTP_PORT: String(OUT_SMTP_PORT), MAIL_FROM: 'Kraken Test <kraken@test.example>', APP_URL: 'https://kraken.test',
      // freie Empfänger (POST /mail) nur an Bekannte und an die Test-Domain (Issue #5)
      MAIL_RECIPIENTS: 'known', MAIL_ALLOWED_DOMAINS: 'empfaenger.example',
      // Microsoft Graph im Test: der kleine OIDC-Anbieter aus dem Test „Verzeichnisdienste“
      GRAPH_URL: 'http://127.0.0.1:3898',
      // Karte: kleiner Ersatz für den Adressdienst (Test „Karte“)
      MAP_GEOCODER_URL: 'http://127.0.0.1:3893/search', MAP_GEOCODER_CONTACT: 'test@example.com',
      // Word → PDF im Test: kleiner Ersatz für Gotenberg (Test „QM-Dokumentenlenkung“)
      GOTENBERG_URL: 'http://127.0.0.1:3894' },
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
  // eine neue Installation ist branchenneutral – die Tests arbeiten mit den Vorlagenpaketen
  const pk = await admin.post('/packages/energie-netzbau/install');
  if (pk.status !== 201 && pk.status !== 200) throw new Error('Vorlagenpaket: ' + JSON.stringify(pk.data));
});

after(() => {
  server?.kill();
  outSmtp?.close();
});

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
    assert.equal(r.data.costPrice, '0.0000', 'Einkaufspreis mit 4 Nachkommastellen (Preise je Meter)');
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

  test('Doppelter Wert (Issue #7): 409 mit markiertem Feld, aber ohne den vorhandenen Wert, Tabelle oder Bedingung', async () => {
    const r = await admin.post('/models/user', { name: 'Doppelt', login: 'lea@example.com', password: 'doppelt1234', companyId: 1 });
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.equal(r.data.message, 'Dieser Wert ist bereits vergeben');
    assert.ok(r.data.fields?.login, JSON.stringify(r.data));
    const text = JSON.stringify(r.data);
    for (const leak of ['lea@example.com', 'users', 'Key (', 'detail', '_uq', '_unique']) assert.ok(!text.includes(leak), `${leak} in ${text}`);
  });

  test('Sitzungen beenden (Issue #3): Abmelden, überall abmelden, Passwort ändern, Admin-Aktion, Archivieren', async () => {
    const { data: roles } = await admin.get('/models/role?q=Nur Lesen');
    const u = (await admin.post('/models/user', { name: 'Sina Sitzung', login: 'sitzung@example.com', password: 'sitzung1234', companyId: 1, roleIds: [roles.items[0].id] })).data;
    const tokenOf = async (pw = 'sitzung1234') => {
      const r = await call(null, 'POST', '/auth/login', { login: 'sitzung@example.com', password: pw });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      return r.data.token;
    };
    const me = async (t) => (await call(t, 'GET', '/auth/me')).status;

    // 1. Abmelden beendet genau diese Sitzung – auch für eine Kopie des Tokens; andere Geräte bleiben angemeldet
    const a = await tokenOf();
    const b = await tokenOf();
    assert.notEqual(a, b);
    assert.equal((await call(a, 'POST', '/auth/logout', {})).status, 200);
    assert.equal(await me(a), 401, 'abgemeldet');
    assert.equal(await me(b), 200, 'anderes Gerät noch angemeldet');

    // 2. überall abmelden
    const c = await tokenOf();
    assert.equal((await call(b, 'POST', '/auth/logout', { everywhere: true })).data.everywhere, true);
    assert.equal(await me(b), 401);
    assert.equal(await me(c), 401, 'alle Geräte');
    const d = await tokenOf();
    assert.equal(await me(d), 200, 'neue Anmeldung geht');

    // 3. Passwort geändert: alte Sitzung ungültig, neue Anmeldung mit neuem Passwort geht
    assert.equal((await admin.patch(`/models/user/${u.id}`, { password: 'neues-pw-5678' })).status, 200);
    assert.equal(await me(d), 401, 'Token von vor der Passwortänderung');
    const e = await tokenOf('neues-pw-5678');
    assert.equal(await me(e), 200);
    // andere Änderungen am Benutzer (Name) beenden keine Sitzung
    assert.equal((await admin.patch(`/models/user/${u.id}`, { name: 'Sina S.' })).status, 200);
    assert.equal(await me(e), 200);

    // 4. Admin: „Überall abmelden“
    assert.equal((await admin.post(`/models/user/${u.id}/actions/endSessions`, {})).status, 200);
    assert.equal(await me(e), 401);

    // 5. archivieren und wieder aktivieren: alte Sitzungen bleiben ungültig
    const f = await tokenOf('neues-pw-5678');
    assert.equal((await admin.patch(`/models/user/${u.id}`, { active: false })).status, 200);
    assert.equal(await me(f), 401);
    assert.equal((await admin.patch(`/models/user/${u.id}`, { active: true })).status, 200);
    assert.equal(await me(f), 401, 'nach dem Reaktivieren nicht wieder gültig');
    assert.equal(await me(await tokenOf('neues-pw-5678')), 200);

    // ohne Anmeldung kein Abmelden; abgelaufene Einträge werden aufgeräumt
    assert.equal((await call(null, 'POST', '/auth/logout', {})).status, 401);
  });

  test('Herkunft im Verlauf (Issue #10): nur bei Dienstzugängen übernommen, lesbar gemacht', async () => {
    const bot = (await admin.post('/models/user', { name: 'Dienst Herkunft', login: 'dienst.herkunft@example.com', password: 'dienst-1234', companyId: 1 })).data;
    await admin.patch(`/models/user/${bot.id}`, { roleIds: (await admin.get('/models/role?q=Prozesse')).data.items.map((r) => r.id) });
    const key = /(kr_[A-Za-z0-9_-]+)/.exec((await admin.post(`/models/user/${bot.id}/actions/apiKey`, { name: 'Test' })).data.message)[1];
    const send = (token, src, body) => fetch(`${BASE}/models/lead`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-kraken-source': src }, body: JSON.stringify(body) }).then((r) => r.json());
    const viaKey = await send(key, encodeURIComponent('Ablauf Website · Anfrage → Lead (n1)\u0007'), { name: 'Lead über Ablauf', contactName: 'Frau Web' });
    assert.ok(viaKey.id, JSON.stringify(viaKey));
    let h = (await admin.get(`/models/lead/${viaKey.id}/history`)).data.find((e) => e.action === 'create');
    assert.equal(h.source, 'Ablauf Website · Anfrage → Lead (n1)');
    // angemeldete Personen können keine Herkunft vortäuschen
    const tok = (await call(null, 'POST', '/auth/login', { login: 'admin@example.com', password: 'test-admin-1' })).data.token;
    const viaUser = await send(tok, 'Ablauf Fake', { name: 'Lead von Hand', contactName: 'Herr Hand' });
    h = (await admin.get(`/models/lead/${viaUser.id}/history`)).data.find((e) => e.action === 'create');
    assert.equal(h.source, null);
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
    // Anhänge: die Datei am fremden Datensatz bleibt verborgen (geprüft, bevor der Inhalt geladen wird), die sichtbare kommt vollständig
    const note = (text) => ({ name: 'notiz.txt', mimeType: 'text/plain', data: Buffer.from(text).toString('base64') });
    const hidden = await admin.post(`/models/partner/${secret.id}/attachments`, note('nur Tochter'));
    const visible = await admin.post(`/models/partner/${shared.id}/attachments`, note('für alle'));
    assert.equal(hidden.status, 201);
    assert.equal((await reader.get(`/attachments/${hidden.data.id}`)).status, 404);
    assert.equal((await reader.get(`/attachments/${hidden.data.id}/view`)).status, 404);
    assert.equal((await reader.get('/attachments/2147483000')).status, 404);
    const tok = (await call(null, 'POST', '/auth/login', { login: 'lea@example.com', password: 'lesen1234' })).data.token;
    const res = await fetch(`${BASE}/attachments/${visible.data.id}`, { headers: { authorization: `Bearer ${tok}` } });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'für alle');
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

  test('CSV: Vorzeichen mit Ziffer und Formel wird entschärft, Beträge und Telefonnummern bleiben', async () => {
    await admin.post('/models/partner', { name: "+1+cmd|' /C calc'!A0 DDE", phone: '-2+3' });
    await admin.post('/models/partner', { name: 'DDE Telefon', phone: '+49 (201) 123-45' });
    const r = await file('/models/partner/export?format=csv&q=DDE&columns=name,phone');
    const lines = r.buf.toString('utf8').slice(1).trim().split('\r\n').slice(1).sort();
    assert.deepEqual(lines, [`'+1+cmd|' /C calc'!A0 DDE;'-2+3`, 'DDE Telefon;+49 (201) 123-45']);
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

  test('Massenaktionen in einer Transaktion: Fehler vorn nimmt nur diesen Datensatz zurück, Verlauf stimmt (Audit P6)', async () => {
    const { data: used } = await admin.post('/models/partner', { name: 'Bulk Vorn' });
    await admin.post('/models/partner', { name: 'Bulk Vorn Kontakt', parentId: used.id });
    const { data: free } = await admin.post('/models/partner', { name: 'Bulk Hinten' });
    const r = await admin.post('/models/partner/bulk', { ids: [used.id, free.id, 999999], action: 'delete' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.done, 1);
    assert.deepEqual(r.data.errors.map((e) => e.id), [used.id, 999999]);
    assert.equal(r.data.errors[0].message, 'Wird noch verwendet');
    assert.equal((await admin.get(`/models/partner/${used.id}`)).status, 200, 'bleibt');
    assert.equal((await admin.get(`/models/partner/${free.id}`)).status, 404, 'gelöscht');
    const c = new pg.Client(DB);
    await c.connect();
    const log = (await c.query(`SELECT record_id, action FROM audit_log WHERE model = 'partner' AND action = 'delete' AND record_id = ANY($1)`, [[used.id, free.id]])).rows;
    await c.end();
    assert.deepEqual(log.map((x) => x.record_id), [free.id], 'Verlauf nur für den gelöschten');
  });

  test('Gesamtzahl der Liste stimmt auf jeder Seite, auch ohne eigene Zählung (Audit P6)', async () => {
    for (const n of [1, 2, 3]) await admin.post('/models/partner', { name: `Seitenzahl ${n}` });
    const page = async (q) => (await admin.get(`/models/partner?q=Seitenzahl&sort=name${q}`)).data;
    assert.deepEqual([await page('&limit=2&offset=0'), await page('&limit=2&offset=2'), await page('&limit=2&offset=4'), await page('&limit=10')].map((d) => [d.items.length, d.total]), [[2, 3], [1, 3], [0, 3], [3, 3]]);
    assert.deepEqual([(await page('&limit=3')).total, (await admin.get('/models/partner?q=GibtEsNicht')).data.total], [3, 0]);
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

    // gesperrt: keine Fotos und keine Notizen mehr, nichts löschen
    assert.equal((await admin.post(`/models/work_report/${reportId}/notes`, { text: 'nachträglich' })).status, 409);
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

describe('Sperre unterschriebener Berichte in der Datenbank', () => {
  test('Zeilen eines unterschriebenen Berichts: gesperrt, auch bei direktem SQL', async () => {
    const { data } = await admin.get('/models/work_report?f.state=signed&limit=1');
    const reportId = data.items[0].id;
    const lines = (await admin.get(`/models/work_report_line?f.reportId=${reportId}`)).data.items;
    assert.ok(lines.length > 0);
    assert.equal(lines[0].locked, true);
    assert.equal((await admin.del(`/models/work_report_line/${lines[0].id}`)).status, 409);
    assert.equal((await admin.patch(`/models/work_report_line/${lines[0].id}`, { quantity: '99' })).status, 409);
    const c = new pg.Client(DB);
    await c.connect();
    await assert.rejects(c.query('DELETE FROM work_report_lines WHERE id = $1', [lines[0].id]), /unterschrieben/);
    await assert.rejects(c.query("UPDATE work_reports SET activities = 'geändert' WHERE id = $1", [reportId]), /gesperrt/);
    await assert.rejects(c.query('DELETE FROM work_report_crew WHERE report_id = $1', [reportId]).then(() => c.query('INSERT INTO work_report_crew VALUES ($1, 1)', [reportId])), /gesperrt|violates/);
    await c.end();
  });
});

describe('Faktura: Auftrag → Aufmaß → Rechnung', () => {
  const SIG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const YEAR = new Date().getFullYear();
  let token, customer, other, projectId, orderId, haLine, measurementId, dpId, invId, uomStk, uomM;
  const pdfOf = async (id) => fetch(`${BASE}/models/invoice/${id}/pdf`, { headers: { authorization: `Bearer ${token}` } });
  const xmlOf = async (id) => {
    const files = (await admin.get(`/models/invoice/${id}/attachments`)).data;
    const x = files.find((f) => f.purpose === 'xrechnung');
    return (await fetch(`${BASE}/attachments/${x.id}`, { headers: { authorization: `Bearer ${token}` } })).text();
  };
  const act = (model, id, key, body = {}) => admin.post(`/models/${model}/${id}/actions/${key}`, body);

  before(async () => {
    token = (await call(null, 'POST', '/auth/login', { login: 'admin@example.com', password: 'test-admin-1' })).data.token;
    await admin.patch('/models/company/1', { email: 'rechnung@test.example', phone: '0231 123', vatId: 'DE123456789', iban: 'DE89370400440532013000', street: 'Industriestr. 5', zip: '44147', city: 'Dortmund' });
    customer = (await admin.post('/models/partner', { name: 'Netzbetreiber Test AG', isCustomer: true, street: 'Werkstr. 1', zip: '44135', city: 'Dortmund', email: 'eingang@nb.example', paymentTermDays: 30 })).data.id;
    other = (await admin.post('/models/partner', { name: 'Anderer Kunde', isCustomer: true })).data.id;
    const uoms = (await admin.get('/models/uom?limit=50')).data.items;
    uomStk = uoms.find((u) => u.symbol === 'Stk').id;
    uomM = uoms.find((u) => u.symbol === 'm').id;
    const ha = (await admin.post('/models/product', { name: 'Hausanschluss Gas', type: 'service', uomId: uomStk, salePrice: '850', taxRate: '19' })).data.id;
    const graben = (await admin.post('/models/product', { name: 'Graben ausheben', type: 'service', uomId: uomM, salePrice: '45', taxRate: '19' })).data.id;
    projectId = (await admin.post('/models/project', { name: 'HA-Programm Nord', partnerId: customer, state: 'active' })).data.id;
    const task = (await admin.post('/models/task', { name: 'HA Lindenweg 3', projectId, voucherNumber: '4711' })).data.id;
    const rep = (await admin.post('/models/work_report', { taskId: task, date: '2026-11-02', activities: 'HA hergestellt' })).data.id;
    await admin.post('/models/work_report_line', { reportId: rep, productId: ha, quantity: '1' });
    await admin.post('/models/work_report_line', { reportId: rep, productId: graben, quantity: '12.5' });
    await admin.post('/models/work_report_line', { reportId: rep, description: 'Zusätzliche Wurzelarbeiten', quantity: '2' });
    assert.equal((await act('work_report', rep, 'sign', { signedBy: 'Bauleitung', signature: SIG })).status, 200);

    const o = await admin.post('/models/sale_order', { name: 'Rahmenvertrag HA 2026', partnerId: customer, projectId, customerRef: 'PO-998877' });
    assert.equal(o.status, 201, JSON.stringify(o.data));
    orderId = o.data.id;
    assert.match(o.data.number, /^AU-\d{5}$/);
    assert.equal(o.data.paymentTermDays, 30);
    haLine = (await admin.post('/models/sale_order_line', { orderId, productId: ha, quantity: '10' })).data;
    assert.equal(haLine.unitPrice, '850.00');
    assert.equal(haLine.description, 'Hausanschluss Gas');
    await admin.post('/models/sale_order_line', { orderId, productId: graben, quantity: '100' });
  });

  test('Auftrag: Summe aus der Datenbank, beauftragen', async () => {
    let o = (await admin.get(`/models/sale_order/${orderId}`)).data;
    assert.equal(o.amountUntaxed, '13000.00');
    const meta = (await admin.get('/meta')).data.find((m) => m.name === 'sale_order');
    const inv = meta.actions.find((a) => a.key === 'invoice');
    assert.ok(inv.hasDefaults);
    assert.deepEqual(inv.input.find((f) => f.key === 'dpValue').showIf, { invoiceType: 'down_payment' });
    const r = await act('sale_order', orderId, 'confirm');
    assert.equal(r.status, 200);
    assert.equal(r.data.record.state, 'confirmed');
    const d = (await admin.get(`/models/sale_order/${orderId}/actions/invoice/defaults`)).data;
    assert.equal(d.basis, 'measured');
  });

  test('Aufmaß aus dem unterschriebenen Bericht, Prüfung, Freigabe sperrt', async () => {
    const r = await act('sale_order', orderId, 'measure', {});
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.open.model, 'measurement');
    measurementId = r.data.open.id;
    assert.match(r.data.message, /3 Positionen.*1 davon ohne/);
    const lines = (await admin.get(`/models/measurement_line?f.measurementId=${measurementId}`)).data.items;
    assert.equal(lines.length, 3);
    const extra = lines.find((l) => !l.orderLineId);
    assert.equal(extra.include, false);
    assert.equal(lines.find((l) => l.orderLineId === haLine.id).voucherNumber, '4711');
    let m = (await admin.get(`/models/measurement/${measurementId}`)).data;
    assert.equal(m.amountUntaxed, '1412.50');
    // zweimal übernehmen bringt nichts doppelt
    assert.match((await act('measurement', measurementId, 'fetch')).data.message, /Keine neuen/);
    // ohne Prüfung keine Freigabe
    assert.equal((await act('measurement', measurementId, 'approve')).status, 409);
    assert.equal((await act('measurement', measurementId, 'submit')).status, 200);
    const rej = await act('measurement', measurementId, 'reject', { rejectReason: 'Menge Graben prüfen' });
    assert.equal(rej.data.record.state, 'rejected');
    await act('measurement', measurementId, 'submit');
    const ok = await act('measurement', measurementId, 'approve');
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal(ok.data.record.state, 'approved');
    assert.equal((await admin.patch(`/models/measurement_line/${extra.id}`, { include: true })).status, 409);
    assert.equal((await admin.del(`/models/measurement/${measurementId}`)).status, 409);
    const ol = (await admin.get(`/models/sale_order_line/${haLine.id}`)).data;
    assert.equal(ol.qtyMeasured, '1.00');
  });

  test('Abschlagsrechnung 10 %: Entwurf ohne Nummer, Buchen vergibt Nummer und archiviert', async () => {
    const r = await act('sale_order', orderId, 'invoice', { invoiceType: 'down_payment', dpMode: 'percent', dpValue: '10' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    dpId = r.data.open.id;
    let inv = (await admin.get(`/models/invoice/${dpId}`)).data;
    assert.equal(inv.number, null);
    assert.equal(inv.displayName, `Entwurf #${dpId}`);
    assert.equal(inv.amountUntaxed, '1300.00');
    assert.equal(inv.amountTax, '247.00');
    assert.equal(inv.amountTotal, '1547.00');
    assert.equal(inv.customerRef, 'PO-998877');
    assert.equal((await pdfOf(dpId)).status, 200);
    // zu hoher Abschlag
    assert.equal((await act('sale_order', orderId, 'invoice', { invoiceType: 'down_payment', dpMode: 'amount', dpValue: '20000' })).status, 400);

    const p = await act('invoice', dpId, 'post');
    assert.equal(p.status, 200, JSON.stringify(p.data));
    inv = p.data.record;
    assert.equal(inv.number, `RE-${YEAR}-00001`);
    assert.equal(inv.state, 'posted');
    assert.ok(inv.dueDate);
    const files = (await admin.get(`/models/invoice/${dpId}/attachments`)).data;
    assert.deepEqual(files.map((f) => f.purpose).sort(), ['invoice_pdf', 'xrechnung']);
    const xml = await xmlOf(dpId);
    assert.match(xml, /<ram:TypeCode>875<\/ram:TypeCode>/);
    assert.match(xml, /<ram:GrandTotalAmount>1547.00<\/ram:GrandTotalAmount>/);
    assert.match(xml, /<ram:IssuerAssignedID>PO-998877<\/ram:IssuerAssignedID>/);
  });

  test('Gebuchte Rechnung ist unveränderbar (GoBD) – auch per SQL', async () => {
    assert.equal((await admin.patch(`/models/invoice/${dpId}`, { footerText: 'x' })).status, 409);
    assert.equal((await admin.del(`/models/invoice/${dpId}`)).status, 409);
    const line = (await admin.get(`/models/invoice_line?f.invoiceId=${dpId}`)).data.items[0];
    assert.equal(line.locked, true);
    assert.equal((await admin.patch(`/models/invoice_line/${line.id}`, { unitPrice: '1' })).status, 409);
    const files = (await admin.get(`/models/invoice/${dpId}/attachments`)).data;
    assert.equal((await admin.del(`/attachments/${files[0].id}`)).status, 409);
    const c = new pg.Client(DB);
    await c.connect();
    await assert.rejects(c.query('UPDATE invoices SET amount_total = 1 WHERE id = $1', [dpId]), /gebucht/);
    await assert.rejects(c.query("UPDATE invoices SET number = 'RE-X' WHERE id = $1", [dpId]), /gebucht/);
    await assert.rejects(c.query('DELETE FROM invoice_lines WHERE invoice_id = $1', [dpId]), /gesperrt/);
    await assert.rejects(c.query("DELETE FROM attachments WHERE model = 'invoice' AND record_id = $1", [dpId]), /Archivierte/);
    await c.end();
  });

  test('Rechnung nach Aufmaß je Beleg; Entwürfe verbrauchen keine Nummern', async () => {
    // Sammelrechnung nur je Kunde
    const o2 = (await admin.post('/models/sale_order', { partnerId: other })).data.id;
    let r = await act('sale_order', orderId, 'invoice', { invoiceType: 'standard', basis: 'measured', extraOrderIds: [o2] });
    assert.equal(r.status, 400);

    const tmp = (await act('sale_order', orderId, 'invoice', { invoiceType: 'standard', basis: 'measured' })).data.open.id;
    assert.equal((await admin.del(`/models/invoice/${tmp}`)).status, 204);

    r = await act('sale_order', orderId, 'invoice', { invoiceType: 'standard', basis: 'measured', layout: 'voucher' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    invId = r.data.open.id;
    const lines = (await admin.get(`/models/invoice_line?f.invoiceId=${invId}`)).data.items;
    assert.equal(lines.length, 2);
    assert.ok(lines.every((l) => /Beleg 4711/.test(l.description)));
    const p = (await act('invoice', invId, 'post')).data.record;
    assert.equal(p.number, `RE-${YEAR}-00002`);
    assert.equal(p.amountUntaxed, '1412.50');
    assert.equal(p.serviceStart, '2026-11-02');
    assert.equal((await admin.get(`/models/measurement/${measurementId}`)).data.state, 'invoiced');
    assert.equal((await admin.get(`/models/sale_order_line/${haLine.id}`)).data.qtyInvoiced, '1.00');
    // dasselbe Aufmaß nicht noch einmal
    assert.equal((await act('sale_order', orderId, 'invoice', { invoiceType: 'standard', basis: 'measured' })).status, 400);
    const o = (await admin.get(`/models/sale_order/${orderId}`)).data;
    assert.equal(o.amountInvoiced, '2712.50');
  });

  test('Storno per Gutschrift gibt das Aufmaß wieder frei', async () => {
    const r = await act('invoice', invId, 'reverse');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.record.state, 'cancelled');
    const cn = (await admin.get(`/models/invoice/${r.data.open.id}`)).data;
    assert.equal(cn.kind, 'credit_note');
    assert.equal(cn.number, `GS-${YEAR}-00001`);
    assert.equal(cn.amountTotal, '1680.88');
    assert.match(await xmlOf(cn.id), /<ram:TypeCode>381<\/ram:TypeCode>[\s\S]*RE-\d{4}-00002/);
    assert.equal((await admin.get(`/models/measurement/${measurementId}`)).data.state, 'approved');
    assert.equal((await admin.get(`/models/sale_order_line/${haLine.id}`)).data.qtyInvoiced, '0.00');
    assert.equal((await act('invoice', invId, 'reverse')).status, 409);
  });

  test('Schlussrechnung zieht den Abschlag ab; Abschlag danach nicht mehr stornierbar', async () => {
    const r = await act('sale_order', orderId, 'invoice', { invoiceType: 'final', basis: 'measured' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const id = r.data.open.id;
    const lines = (await admin.get(`/models/invoice_line?f.invoiceId=${id}`)).data.items;
    const ded = lines.find((l) => l.deductsInvoiceId === dpId);
    assert.ok(ded);
    assert.equal(ded.subtotal, '-1300.00');
    const p = (await act('invoice', id, 'post')).data.record;
    assert.equal(p.number, `RE-${YEAR}-00003`);
    assert.equal(p.amountUntaxed, '112.50');
    assert.match(await xmlOf(id), /<ram:TypeCode>877<\/ram:TypeCode>/);
    assert.equal((await act('invoice', dpId, 'reverse')).status, 409);
    assert.equal((await pdfOf(id)).headers.get('content-type'), 'application/pdf');
  });

  test('Pauschal nach Auftrag, § 13b ohne Steuer, Zahlung erfassen', async () => {
    await admin.patch(`/models/partner/${other}`, { reverseCharge: true, email: 'a@b.example' });
    const o = (await admin.post('/models/sale_order', { partnerId: other, billingMethod: 'ordered' })).data.id;
    await admin.post('/models/sale_order_line', { orderId: o, description: 'Pauschale Netzumbau', quantity: '1', unitPrice: '5000' });
    await act('sale_order', o, 'confirm');
    const id = (await act('sale_order', o, 'invoice', { invoiceType: 'standard', basis: 'ordered' })).data.open.id;
    const inv = (await admin.get(`/models/invoice/${id}`)).data;
    assert.equal(inv.reverseCharge, true);
    assert.equal(inv.amountTax, '0.00');
    assert.equal(inv.amountTotal, '5000.00');
    // Anschrift und (bei § 13b) USt-IdNr. des Kunden sind Pflicht
    const blocked = await act('invoice', id, 'post');
    assert.equal(blocked.status, 409);
    assert.match(blocked.data.message, /Anschrift von Anderer Kunde ist unvollständig.*§ 13b: Die USt-IdNr\./);
    await admin.patch(`/models/partner/${other}`, { vatId: 'DE999999999', street: 'Ring 5', zip: '44787', city: 'Bochum' });
    assert.equal((await act('invoice', id, 'post')).status, 200);
    assert.match(await xmlOf(id), /<ram:CategoryCode>AE<\/ram:CategoryCode>/);
    assert.match((await act('sale_order', o, 'invoice', { invoiceType: 'standard', basis: 'ordered' })).data.message, /nichts mehr/);
    const paid = await act('invoice', id, 'pay', { date: '2026-11-20', amount: '5000', rest: 'open' });
    assert.equal(paid.status, 200, JSON.stringify(paid.data));
    assert.equal(paid.data.record.state, 'paid');
    assert.equal(paid.data.record.paidAt, '2026-11-20');
    assert.equal(paid.data.record.amountResidual, '0.00');
  });

  test('Logikprüfung 2, Punkte 2 und 3: Abschlag wird immer abgezogen; Guthaben aus der Schlussrechnung bleibt als Erstattung offen', async () => {
    const o = (await admin.post('/models/sale_order', { partnerId: customer, billingMethod: 'ordered', name: 'Pauschalauftrag mit Abschlag' })).data.id;
    await admin.post('/models/sale_order_line', { orderId: o, description: 'Pauschale Leitungsbau', quantity: '1', unitPrice: '10000' });
    assert.equal((await act('sale_order', o, 'confirm')).status, 200);
    const dp = (await act('sale_order', o, 'invoice', { invoiceType: 'down_payment', dpMode: 'percent', dpValue: '50' })).data.open.id;
    const dpInv = (await act('invoice', dp, 'post')).data.record;
    assert.equal(dpInv.amountTotal, '5950.00');
    assert.equal((await act('invoice', dp, 'pay', { date: '2026-11-20', amount: '5950', rest: 'open' })).data.record.state, 'paid');

    // alles mit einer normalen Rechnung abgerechnet: Hinweis, dass der Abschlag noch offen ist
    let r = await act('sale_order', o, 'invoice', { invoiceType: 'standard', basis: 'ordered' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, new RegExp(`Achtung: der Abschlag ${dpInv.number} ist noch nicht verrechnet.*Schlussrechnung`));
    const std = r.data.open.id;
    assert.match(JSON.stringify((await admin.get(`/models/invoice/${std}/history`)).data), /Abschlag .* noch nicht verrechnet/);
    const stdInv = (await act('invoice', std, 'post')).data.record;
    assert.equal(stdInv.amountTotal, '11900.00', 'die normale Rechnung zieht nichts ab');
    await act('invoice', std, 'pay', { date: '2026-11-25', amount: '11900', rest: 'open' });

    // Abschließen geht erst, wenn der Abschlag verrechnet ist
    r = await act('sale_order', o, 'done');
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.match(r.data.message, new RegExp(`Der Abschlag ${dpInv.number} ist noch nicht verrechnet – bitte zuerst die Schlussrechnung`));

    // Schlussrechnung nur mit dem Abzug: Guthaben des Kunden
    r = await act('sale_order', o, 'invoice', { invoiceType: 'final', basis: 'ordered' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /Guthaben des Kunden 5\.950,00\s€, nach dem Buchen offen als Erstattung/);
    const fin = r.data.open.id;
    const lines = (await admin.get(`/models/invoice_line?f.invoiceId=${fin}`)).data.items;
    assert.equal(lines.length, 1);
    assert.equal(lines[0].deductsInvoiceId, dp);
    const p = await act('invoice', fin, 'post');
    assert.equal(p.status, 200, JSON.stringify(p.data));
    let finInv = p.data.record;
    assert.equal(finInv.amountTotal, '-5950.00');
    assert.equal(finInv.state, 'posted', 'nicht „bezahlt“: die Erstattung steht aus');
    assert.equal(finInv.amountResidual, '5950.00');
    // Beleg sagt, dass erstattet wird; keine Mahnung
    const text = await pdfText(Buffer.from(await (await pdfOf(fin)).arrayBuffer()));
    assert.match(text, /Guthaben\s+zu\s+Ihren\s+Gunsten/);
    assert.match(await xmlOf(fin), /Guthaben zu Ihren Gunsten/);
    r = await act('invoice', fin, 'dun');
    assert.equal(r.status, 409);
    assert.match(r.data.message, /Guthaben des Kunden/);
    // im Bankabgleich eine Erstattung (Abbuchung), keine Forderung
    const out = (await admin.get(`/bank/open-items?kind=out&q=${encodeURIComponent(finInv.number)}`)).data.items;
    assert.ok(out.some((i) => i.model === 'invoice' && i.id === fin && i.amount === 5950), JSON.stringify(out));
    const inc = (await admin.get(`/bank/open-items?kind=in&q=${encodeURIComponent(finInv.number)}`)).data.items;
    // höchstens zum Verrechnen mit einer Rechnung (Logikprüfung 2, Punkt 6)
    assert.ok(!inc.some((i) => i.id === fin && !i.net), JSON.stringify(inc));
    // Auszahlung an den Kunden erfassen
    r = await act('invoice', fin, 'pay', { date: '2026-12-01', amount: '5950', rest: 'open' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /Erstattet/);
    finInv = r.data.record;
    assert.equal(finInv.state, 'paid');
    assert.equal(finInv.amountResidual, '0.00');

    r = await act('sale_order', o, 'done');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const order = (await admin.get(`/models/sale_order/${o}`)).data;
    assert.equal(order.state, 'done');
    assert.equal(order.amountInvoiced, '10000.00', 'Abschlag zählt nicht doppelt');
  });

  test('Logikprüfung 2, Punkt 4: Aufmaß und Auftragsmenge zählen gegeneinander – nichts doppelt berechnet', async () => {
    const o = (await admin.post('/models/sale_order', { partnerId: customer, billingMethod: 'measured', name: 'Gemischte Abrechnung' })).data.id;
    const kabel = (await admin.post('/models/sale_order_line', { orderId: o, description: 'Kabel verlegen', quantity: '100', unitPrice: '10', uomId: uomM })).data;
    const pausch = (await admin.post('/models/sale_order_line', { orderId: o, description: 'Baustelleneinrichtung', quantity: '1', unitPrice: '500', uomId: uomStk })).data;
    assert.equal((await act('sale_order', o, 'confirm')).status, 200);
    // zweiter Auftrag für den Fall „Entwurf, danach Aufmaß“
    const o2 = (await admin.post('/models/sale_order', { partnerId: customer, billingMethod: 'measured', name: 'Gemischte Abrechnung 2' })).data.id;
    const rohr = (await admin.post('/models/sale_order_line', { orderId: o2, description: 'Schutzrohr', quantity: '10', unitPrice: '20', uomId: uomM })).data;
    assert.equal((await act('sale_order', o2, 'confirm')).status, 200);
    const sheet = async (lines, order = o) => {
      const m = (await admin.post('/models/measurement', { orderId: order })).data;
      assert.ok(m.id, JSON.stringify(m));
      for (const [ol, qty] of lines) {
        const r = await admin.post('/models/measurement_line', { measurementId: m.id, orderLineId: ol.id, quantity: String(qty), include: true });
        assert.equal(r.status, 201, JSON.stringify(r.data));
      }
      assert.equal((await act('measurement', m.id, 'submit')).status, 200);
      const ok = await act('measurement', m.id, 'approve');
      assert.equal(ok.status, 200, JSON.stringify(ok.data));
      return (await admin.get(`/models/measurement/${m.id}`)).data;
    };
    const lineQty = async (inv, ol) => (await admin.get(`/models/invoice_line?f.invoiceId=${inv}`)).data.items.filter((l) => l.orderLineId === ol.id).map((l) => l.quantity);

    // 60 m im freigegebenen Aufmaß: nach Auftragsmenge nur noch die 40 m, die das Aufmaß nicht abdeckt
    const m1 = await sheet([[kabel, 60]]);
    let r = await act('sale_order', o, 'invoice', { invoiceType: 'standard', basis: 'ordered' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const direct = r.data.open.id;
    assert.deepEqual(await lineQty(direct, kabel), ['40.00']);
    assert.deepEqual(await lineQty(direct, pausch), ['1.00']);
    assert.equal((await act('invoice', direct, 'post')).status, 200);
    // dann das Aufmaß: zusammen genau die Auftragsmenge
    r = await act('sale_order', o, 'invoice', { invoiceType: 'standard', basis: 'measured' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const viaSheet = r.data.open.id;
    assert.deepEqual(await lineQty(viaSheet, kabel), ['60.00']);
    assert.equal((await act('invoice', viaSheet, 'post')).status, 200, 'gebucht');
    assert.equal((await admin.get(`/models/sale_order_line/${kabel.id}`)).data.qtyInvoiced, '100.00');
    assert.equal((await admin.get(`/models/measurement/${m1.id}`)).data.state, 'invoiced');

    // umgekehrt: Pauschale schon nach Auftragsmenge berechnet – ein Aufmaß dazu berechnete sie doppelt
    const m2 = await sheet([[pausch, 1]]);
    r = await act('sale_order', o, 'invoice', { invoiceType: 'standard', basis: 'measured' });
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.match(r.data.message, new RegExp(`„Baustelleneinrichtung“ ist \\(auch\\) nach Auftragsmenge abgerechnet .*${m2.number}.*doppelt`));
    assert.equal((await act('measurement', m2.id, 'reopen')).status, 200, 'Freigabe zurücknehmen');
    await admin.del(`/models/measurement/${m2.id}`);

    // Datenbank: Entwurf nach Auftragsmenge, danach ein Aufmaß freigegeben – Buchen des Entwurfs wird abgelehnt
    r = await act('sale_order', o2, 'invoice', { invoiceType: 'standard', basis: 'ordered' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const late = r.data.open.id;
    assert.deepEqual(await lineQty(late, rohr), ['10.00']);
    const m3 = await sheet([[rohr, 4]], o2);
    r = await act('invoice', late, 'post');
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.match(r.data.message, new RegExp(`„Schutzrohr“ – 4 stehen im freigegebenen Aufmaß ${m3.number}.*höchstens noch 6 offen, diese Rechnung hat 10`));
    // Entwurf neu: nur der Rest; mit dem Aufmaß zusammen die Auftragsmenge
    assert.equal((await admin.del(`/models/invoice/${late}`)).status, 204, 'Entwurf gelöscht');
    r = await act('sale_order', o2, 'invoice', { invoiceType: 'standard', basis: 'ordered' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(await lineQty(r.data.open.id, rohr), ['6.00']);
    assert.equal((await act('invoice', r.data.open.id, 'post')).status, 200);
    // jetzt deckt das Aufmaß den Rest: nach Auftragsmenge kommt nichts mehr, der Hinweis nennt das Aufmaß
    r = await act('sale_order', o2, 'invoice', { invoiceType: 'standard', basis: 'ordered' });
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.match(r.data.message, new RegExp(`freigegebenen, noch nicht abgerechneten Aufmaßen \\(${m3.number}\\)`));
    r = await act('sale_order', o2, 'invoice', { invoiceType: 'standard', basis: 'measured' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal((await act('invoice', r.data.open.id, 'post')).status, 200);
    assert.equal((await admin.get(`/models/sale_order_line/${rohr.id}`)).data.qtyInvoiced, '10.00');
    // nichts mehr offen – auch nicht nach Auftragsmenge
    assert.match((await act('sale_order', o2, 'invoice', { invoiceType: 'standard', basis: 'ordered' })).data.message, /nichts mehr/);
  });

  test('Logikprüfung 2, Punkt 12: freigegebene Aufmaße lassen sich nicht archivieren, archivierte nicht freigeben; Storno holt ein archiviertes zurück', async () => {
    const o = (await admin.post('/models/sale_order', { partnerId: customer, billingMethod: 'measured', name: 'Archiv und Aufmaß' })).data.id;
    const ol = (await admin.post('/models/sale_order_line', { orderId: o, description: 'Hausanschluss Strom', quantity: '5', unitPrice: '700', uomId: uomStk })).data;
    assert.equal((await act('sale_order', o, 'confirm')).status, 200);
    const m = (await admin.post('/models/measurement', { orderId: o })).data;
    assert.equal((await admin.post('/models/measurement_line', { measurementId: m.id, orderLineId: ol.id, quantity: '2', include: true })).status, 201);
    assert.equal((await act('measurement', m.id, 'submit')).status, 200);
    assert.equal((await act('measurement', m.id, 'approve')).status, 200);
    // freigegeben archivieren: abgelehnt – es würde sonst trotzdem abgerechnet
    let r = await admin.patch(`/models/measurement/${m.id}`, { active: false });
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.match(r.data.message, new RegExp(`${m.number} ist freigegeben und würde weiter abgerechnet – zum Archivieren bitte zuerst die Freigabe zurücknehmen`));
    // Freigabe zurücknehmen, dann archivieren
    assert.equal((await act('measurement', m.id, 'reopen')).status, 200);
    assert.equal((await admin.patch(`/models/measurement/${m.id}`, { active: false })).status, 200);
    assert.equal((await admin.get(`/models/sale_order_line/${ol.id}`)).data.qtyMeasured, '0.00');
    // archiviert freigeben geht nicht
    assert.equal((await act('measurement', m.id, 'submit')).status, 200);
    r = await act('measurement', m.id, 'approve');
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.match(r.data.message, /ist archiviert – bitte erst wiederherstellen, dann freigeben/);
    r = await act('sale_order', o, 'invoice', { invoiceType: 'standard', basis: 'measured' });
    assert.notEqual(r.status, 200, 'nichts abzurechnen');
    // wiederhergestellt: freigeben und abrechnen
    assert.equal((await admin.patch(`/models/measurement/${m.id}`, { active: true })).status, 200);
    assert.equal((await act('measurement', m.id, 'approve')).status, 200);
    r = await act('sale_order', o, 'invoice', { invoiceType: 'standard', basis: 'measured' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const inv = r.data.open.id;
    assert.equal((await act('invoice', inv, 'post')).status, 200);
    assert.equal((await admin.get(`/models/measurement/${m.id}`)).data.state, 'invoiced');
    // abgerechnet archivieren ist erlaubt (es ist berechnet); nach Storno der Rechnung ist es wieder aktiv und freigegeben
    assert.equal((await admin.patch(`/models/measurement/${m.id}`, { active: false })).status, 200);
    assert.equal((await act('invoice', inv, 'reverse')).status, 200);
    const back = (await admin.get(`/models/measurement/${m.id}`)).data;
    assert.deepEqual([back.state, back.active], ['approved', true]);
    assert.equal((await admin.get(`/models/sale_order_line/${ol.id}`)).data.qtyMeasured, '2.00');
    // auch per SQL nicht
    const c = new pg.Client(DB);
    await c.connect();
    try {
      await assert.rejects(c.query(`UPDATE measurements SET active = false WHERE id = $1`, [m.id]), /würde weiter abgerechnet/);
    } finally {
      await c.end();
    }
  });

  test('Faktura-Rolle sieht Rechnungen, Monteur nicht', async () => {
    const { data: roles } = await admin.get('/models/role?q=Faktura');
    await admin.post('/models/user', { name: 'Fiona Faktura', login: 'fiona@example.com', password: 'faktura123', companyId: 1, roleIds: [roles.items[0].id] });
    const fiona = await login('fiona@example.com', 'faktura123');
    assert.equal((await fiona.get('/models/invoice')).status, 200);
    const max = await login('max@example.com', 'monteur123');
    assert.equal((await max.get('/models/invoice')).status, 403);
  });
});

describe('Faktura: Angebot, ZUGFeRD, Mahnung, DATEV', () => {
  let token, customer, orderId;
  const act = (model, id, key, body = {}) => admin.post(`/models/${model}/${id}/actions/${key}`, body);
  const raw = async (url) => Buffer.from(await (await fetch(BASE + url, { headers: { authorization: `Bearer ${token}` } })).arrayBuffer());
  before(async () => {
    token = (await call(null, 'POST', '/auth/login', { login: 'admin@example.com', password: 'test-admin-1' })).data.token;
    customer = (await admin.post('/models/partner', { name: 'Stadtwerke Muster', isCustomer: true, street: 'Am Rathaus 1', zip: '45000', city: 'Musterstadt', email: 're@sw.example', paymentTermDays: 14 })).data.id;
  });

  test('Angebot → versendet → beauftragt, PDF als Angebot', async () => {
    orderId = (await admin.post('/models/sale_order', { partnerId: customer, billingMethod: 'ordered', name: 'Netzumbau Ost' })).data.id;
    await admin.post('/models/sale_order_line', { orderId, description: 'Pauschale Umbau', quantity: '1', unitPrice: '2000' });
    const sent = await act('sale_order', orderId, 'send');
    assert.equal(sent.status, 200, JSON.stringify(sent.data));
    assert.equal(sent.data.record.state, 'sent');
    assert.ok(sent.data.record.validUntil);
    const pdf = await fetch(`${BASE}/models/sale_order/${orderId}/pdf`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(pdf.status, 200);
    assert.match(pdf.headers.get('content-disposition'), /Angebot_AU-/);
    assert.equal((await act('sale_order', orderId, 'confirm')).data.record.state, 'confirmed');
  });

  test('Gebuchte Rechnung ist ZUGFeRD (PDF/A-3 mit eingebetteter XRechnung)', async () => {
    const inv = (await act('sale_order', orderId, 'invoice', { invoiceType: 'standard', basis: 'ordered', invoiceDate: '2026-01-10' })).data.open.id;
    const p = await act('invoice', inv, 'post');
    assert.equal(p.status, 200, JSON.stringify(p.data));
    assert.equal(p.data.record.dueDate, '2026-01-24');
    const pdf = (await raw(`/models/invoice/${inv}/pdf`)).toString('latin1');
    assert.match(pdf, /xrechnung\.xml/);
    assert.match(pdf, /AFRelationship \/Alternative/);
    assert.match(pdf, /Barlow/);
  });

  test('Mahnen: drei Stufen mit Schreiben, danach Schluss; Rechnung bleibt gesperrt', async () => {
    const { data } = await admin.get(`/models/invoice?f.orderId=${orderId}`);
    const id = data.items[0].id;
    const pgc = new pg.Client({ connectionString: DB });
    await pgc.connect();
    try {
      for (const level of [1, 2, 3]) {
        const r = await act('invoice', id, 'dun');
        assert.equal(r.status, 200, JSON.stringify(r.data));
        assert.equal(r.data.record.dunningLevel, level);
        assert.ok(r.data.download);
        if (level < 3) {
          // die Frist des Schreibens läuft noch: nächste Stufe erst nach 7 Tagen
          const early = await act('invoice', id, 'dun');
          assert.equal(early.status, 409);
          assert.match(early.data.message, /Frist des letzten Schreibens/);
          await pgc.query(`UPDATE invoices SET dunned_at = current_date - 7 WHERE id = $1`, [id]);
        }
      }
    } finally {
      await pgc.end();
    }
    assert.equal((await act('invoice', id, 'dun')).status, 409);
    const files = (await admin.get(`/models/invoice/${id}/attachments`)).data;
    assert.equal(files.filter((f) => f.purpose === 'dunning').length, 3);
    assert.equal((await admin.patch(`/models/invoice/${id}`, { footerText: 'x' })).status, 409);

    // Mahngebühren (Logik-Prüfung 2026): verlangt werden 0 + 5 + 10 €, die letzte Mahnung nennt die bisherigen mit
    const dunned = (await admin.get(`/models/invoice/${id}`)).data;
    assert.equal(Number(dunned.dunningFees), 15);
    const last = files.filter((f) => f.purpose === 'dunning').sort((x, y) => y.id - x.id)[0];
    const tok = (await call(null, 'POST', '/auth/login', { login: 'admin@example.com', password: 'test-admin-1' })).data.token;
    const text = (await pdfText(Buffer.from(await (await fetch(`${BASE}/attachments/${last.id}`, { headers: { authorization: `Bearer ${tok}` } })).arrayBuffer()))).replace(/\s+/g, ' ');
    assert.match(text, /Mahngebühren bisher 5,00/);
    const open = (Number(dunned.amountResidual) + 15).toLocaleString('de-DE', { minimumFractionDigits: 2 });
    assert.ok(text.includes(open), `Offener Betrag ${open} in: ${text}`);
    // Verzugszinsen: 9 Prozentpunkte nur ohne Verbraucher (§ 288 Abs. 2 BGB), sonst 5
    const partner = (await admin.get(`/models/partner/${dunned.partnerId}`)).data;
    assert.match(text, partner.isCompany || partner.parentId ? /9 Prozentpunkten .*§ 288 Abs\. 2 BGB/ : /5 Prozentpunkten .*§ 288 Abs\. 1 BGB/);
    // mehr als Rest + offene Gebühren: abgelehnt; Rest + Gebühren: bezahlt, die Gebühr steht an der Zahlung
    const due = Number(dunned.amountResidual) + 15;
    const TODAY = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
    let p = await act('invoice', id, 'pay', { date: TODAY, amount: (due + 1).toFixed(2), rest: 'open' });
    assert.equal(p.status, 409, JSON.stringify(p.data));
    p = await act('invoice', id, 'pay', { date: TODAY, amount: due.toFixed(2), rest: 'open' });
    assert.equal(p.status, 200, JSON.stringify(p.data));
    const paid = (await admin.get(`/models/invoice/${id}`)).data;
    assert.equal(paid.state, 'paid');
    assert.equal(Number(paid.dunningFeesPaid), 15);
    const pay = (await admin.get(`/models/invoice_payment?f.invoiceId=${id}&sort=-id`)).data.items[0];
    assert.equal(Number(pay.fee), 15);
    assert.equal(Number(pay.amount), Number(dunned.amountResidual));
    // noch nicht fällige Rechnung kann nicht gemahnt werden
    const fresh = (await admin.get('/models/invoice?f.state=posted&sort=-id&limit=50')).data.items.find((i) => i.dueDate > '2026-11-03' && i.kind === 'invoice');
    if (fresh) assert.equal((await act('invoice', fresh.id, 'dun')).status, 409);
  });

  test('DATEV-Export als Buchungsstapel', async () => {
    await admin.patch('/models/company/1', { datevConsultantNumber: '1234567', datevClientNumber: '10001' });
    const meta = (await admin.get('/meta')).data.find((m) => m.name === 'invoice');
    assert.equal(meta.listActions[0].key, 'datev');
    const bad = await admin.post('/models/invoice/list-actions/datev', { from: '2026-12-01', to: '2026-01-01' });
    assert.equal(bad.status, 400);
    const r = await admin.post('/models/invoice/list-actions/datev', { from: '2026-01-01', to: '2026-12-31' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const csv = Buffer.from(r.data.file.base64, 'base64').toString('latin1').split('\r\n');
    assert.match(csv[0], /^"EXTF";700;21;"Buchungsstapel";13;/);
    assert.match(csv[0], /;1234567;10001;20260101;4;20260101;20261231;/);
    assert.match(csv[1], /"Umsatz \(ohne Soll\/Haben-Kz\)"/);
    // Januar-Rechnung über 2000 € + 19 % = 2380,00 an Debitor, Erlöskonto 8400
    assert.ok(csv.some((l) => /^2380,00;"S";"EUR";;;;\d+;8400;;1001;/.test(l)), csv.join('\n'));
    // Gutschrift (Storno) erscheint im Haben, § 13b auf 8337
    assert.ok(csv.some((l) => /;"H";/.test(l)));
    assert.ok(csv.some((l) => /;8337;/.test(l)));
  });
});

describe('Außendienst-Formulare (Baukasten)', () => {
  const SIG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  let token, taskId, lmra, entryId;
  const act = (model, id, key, body = {}) => admin.post(`/models/${model}/${id}/actions/${key}`, body);
  before(async () => {
    token = (await call(null, 'POST', '/auth/login', { login: 'admin@example.com', password: 'test-admin-1' })).data.token;
    const p = (await admin.post('/models/project', { name: 'Formular-Projekt', state: 'active' })).data.id;
    taskId = (await admin.post('/models/task', { name: 'HA Formularweg 1', projectId: p, voucherNumber: 'B-123', siteStreet: 'Formularweg 1', siteZip: '45000', siteCity: 'Musterstadt' })).data.id;
  });

  test('Startvorlagen sind angelegt, Aufbau abrufbar', async () => {
    const t = (await admin.get('/forms/templates')).data;
    assert.deepEqual(t.map((x) => x.code), ['hausanschlusskontrolle', 'netzbetreiber-beleg', 'psa-pruefung', 'lmra', 'uebergabe-fahrzeug', 'wartungsprotokoll']);
    lmra = t.find((x) => x.code === 'lmra');
    const s = (await admin.get(`/forms/schema/${lmra.id}`)).data;
    assert.equal(s.schema.sections[0].fields.length, 8);
    assert.equal((await admin.get('/forms/field-types')).data.length, 11);
  });

  test('Entwurf: lückenhaft erlaubt, Vorbelegung aus der Aufgabe, falsche Werte abgelehnt', async () => {
    const hak = (await admin.get('/forms/templates')).data.find((x) => x.code === 'netzbetreiber-beleg');
    const r = await admin.post('/models/form_entry', { templateId: hak.id, taskId, data: { sichtpruefung: 'nio' } });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.match(r.data.number, /^FB-\d{5}$/);
    assert.equal(r.data.data.belegnummer, 'B-123');
    assert.equal(r.data.data.strasse, 'Formularweg 1');
    assert.equal(r.data.issueCount, 1);
    assert.equal(r.data._display.projectId, 'Formular-Projekt');
    const bad = await admin.patch(`/models/form_entry/${r.data.id}`, { data: { sichtpruefung: 'super', erfunden: 1 } });
    assert.equal(bad.status, 400);
    assert.ok(bad.data.fields['data.sichtpruefung']);
    assert.ok(bad.data.fields['data.erfunden']);
    // ohne Aufgabe geht ein Aufgaben-Formular nicht
    assert.equal((await admin.post('/models/form_entry', { templateId: hak.id, data: {} })).status, 400);
  });

  test('Abschließen erst mit Pflichtfeldern, danach gesperrt (auch per SQL)', async () => {
    entryId = (await admin.post('/models/form_entry', { templateId: lmra.id, taskId, data: { f1: 'Ja' } })).data.id;
    let r = await act('form_entry', entryId, 'complete');
    assert.equal(r.status, 400);
    assert.ok(r.data.fields['data.f2']);
    assert.ok(r.data.fields['data.unterschrift']);
    const data = { f1: 'Ja', f2: 'Ja', f3: 'Ja', f4: 'Ja', f5: 'Nein', f6: 'Ja', f7: 'Ja', f8: 'Ja', ergebnis: 'Erst nach Maßnahmen beginnen', massnahmen: 'PSA nachgeholt', unterschrift: SIG };
    r = await admin.patch(`/models/form_entry/${entryId}`, { data });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.issueCount, 1);
    r = await act('form_entry', entryId, 'complete');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.record.state, 'done');
    assert.equal((await admin.patch(`/models/form_entry/${entryId}`, { data: { ...data, massnahmen: 'x' } })).status, 409);
    assert.equal((await admin.del(`/models/form_entry/${entryId}`)).status, 409);
    assert.equal((await admin.post(`/models/form_entry/${entryId}/attachments`, { name: 'a.jpg', mimeType: 'image/jpeg', data: 'YQ==' })).status, 409);
    const c = new pg.Client(DB);
    await c.connect();
    await assert.rejects(c.query(`UPDATE form_entries SET data = '{}' WHERE id = $1`, [entryId]), /abgeschlossen/);
    // Suche im Inhalt über den GIN-Index
    const { rows } = await c.query(`SELECT id FROM form_entries WHERE data @> '{"f5":"Nein"}'`);
    assert.ok(rows.some((x) => x.id === entryId));
    await c.end();
    const pdf = await fetch(`${BASE}/models/form_entry/${entryId}/pdf`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(pdf.status, 200);
  });

  test('Vorlage ändern = neue Version; alte Einträge behalten ihren Aufbau', async () => {
    const tpl = (await admin.get(`/models/form_template/${lmra.id}`)).data;
    const schema = structuredClone(tpl.schema);
    schema.sections[0].fields.push({ key: 'f9', label: 'Ist der Notruf bekannt?', type: 'select', options: ['Ja', 'Nein'] });
    const r = await admin.patch(`/models/form_template/${lmra.id}`, { schema });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.version, 2);
    const old = (await admin.get(`/models/form_entry/${entryId}`)).data;
    assert.equal(old.templateVersion, 1);
    const s1 = (await admin.get(`/forms/schema/${lmra.id}?version=1`)).data;
    assert.equal(s1.schema.sections[0].fields.length, 8);
    const fresh = (await admin.post('/models/form_entry', { templateId: lmra.id, taskId, data: { f9: 'Ja' } })).data;
    assert.equal(fresh.templateVersion, 2);
    // ungültiger Aufbau wird abgelehnt
    const bad = await admin.patch(`/models/form_template/${lmra.id}`, { schema: { sections: [{ key: 'a', title: 'A', fields: [{ key: 'x', label: 'X', type: 'select' }] }] } });
    assert.equal(bad.status, 400);
  });

  test('Übergabeprotokoll braucht ein Fahrzeug', async () => {
    const t = (await admin.get('/forms/templates')).data.find((x) => x.code === 'uebergabe-fahrzeug');
    assert.equal((await admin.post('/models/form_entry', { templateId: t.id, data: {} })).status, 400);
    const v = (await admin.post('/models/vehicle', { name: 'Crafter 1', type: 'van', licensePlate: 'e-kr 100' })).data.id;
    const r = await admin.post('/models/form_entry', { templateId: t.id, vehicleId: v, data: { vorgang: 'Ausgabe', kilometerstand: 12345 } });
    assert.equal(r.status, 201, JSON.stringify(r.data));
  });
});

describe('Leistungen aus Formularen ins Aufmaß', () => {
  let orderId, taskId, projectId, beleg, counted, entryA, entryB;
  const act = (model, id, key, body = {}) => admin.post(`/models/${model}/${id}/actions/${key}`, body);
  const linesOf = async (mid) => (await admin.get(`/models/measurement_line?f.measurementId=${mid}&limit=100`)).data.items;

  before(async () => {
    const uoms = (await admin.get('/models/uom?limit=50')).data.items;
    const stk = uoms.find((u) => u.symbol === 'Stk').id;
    const customer = (await admin.post('/models/partner', { name: 'Gasnetz Kunde GmbH', isCustomer: true, street: 'Am Netz 2', zip: '45000', city: 'Musterstadt' })).data.id;
    const pruefung = (await admin.post('/models/product', { name: 'Hausanschlussprüfung', defaultCode: '99000010', type: 'service', uomId: stk, salePrice: '95', taxRate: '19' })).data.id;
    await admin.post('/models/product', { name: 'Fehlfahrt', defaultCode: '99000300', type: 'service', uomId: stk, salePrice: '40', taxRate: '19' });
    projectId = (await admin.post('/models/project', { name: 'Prüfprogramm Gas', partnerId: customer, state: 'active' })).data.id;
    taskId = (await admin.post('/models/task', { name: 'HAP Birkenweg 7', projectId, voucherNumber: 'T-77' })).data.id;
    orderId = (await admin.post('/models/sale_order', { name: 'HA-Prüfungen 2026', partnerId: customer, projectId })).data.id;
    await admin.post('/models/sale_order_line', { orderId, productId: pruefung, quantity: '500' });
    assert.equal((await act('sale_order', orderId, 'confirm')).status, 200);
    beleg = (await admin.get('/forms/templates')).data.find((x) => x.code === 'netzbetreiber-beleg');
  });

  test('Startvorlage: Positionen sind als Leistungen gekoppelt, Belegnummer markiert', async () => {
    const s = (await admin.get(`/forms/schema/${beleg.id}`)).data.schema;
    const fields = s.sections.flatMap((x) => x.fields);
    assert.equal(fields.find((f) => f.key === 'p99000010').productCode, '99000010');
    assert.equal(fields.find((f) => f.key === 'belegnummer').voucher, true);
    assert.equal(fields.filter((f) => f.productCode).length, 14);
  });

  test('Leistung nur an Häkchen oder Zahl, höchstens eine Belegnummer', async () => {
    const bad1 = await admin.post('/models/form_template', {
      name: 'Falsch 1',
      code: 'falsch-1',
      appliesTo: 'task',
      schema: { sections: [{ key: 'a', title: 'A', fields: [{ key: 'x', label: 'X', type: 'text', productCode: '1' }] }] },
    });
    assert.equal(bad1.status, 400);
    const bad2 = await admin.post('/models/form_template', {
      name: 'Falsch 2',
      code: 'falsch-2',
      appliesTo: 'task',
      schema: { sections: [{ key: 'a', title: 'A', fields: [{ key: 'x', label: 'X', type: 'text', voucher: true }, { key: 'y', label: 'Y', type: 'text', voucher: true }] }] },
    });
    assert.equal(bad2.status, 400);
  });

  test('Abgeschlossener Beleg wird Aufmaßposition, Entwürfe nicht, nichts doppelt', async () => {
    const SIG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const base = { belegnummer: 'NB-555', datumAufnahme: '2026-11-03', monteur: 'Mehmet', p99000010: true, p99000300: true, p99000120: true, p99000020: false };
    let r = await admin.post('/models/form_entry', { templateId: beleg.id, taskId, date: '2026-11-03', data: base });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    entryA = r.data.id;
    r = await act('form_entry', entryA, 'complete');
    if (r.status !== 200) {
      // weitere Pflichtfelder der Vorlage füllen
      const fill = {};
      for (const k of Object.keys(r.data.fields ?? {}).filter((x) => x.startsWith('data.'))) fill[k.slice(5)] = null;
      const s = (await admin.get(`/forms/schema/${beleg.id}`)).data.schema.sections.flatMap((x) => x.fields);
      for (const k of Object.keys(fill)) {
        const f = s.find((x) => x.key === k);
        fill[k] = f.type === 'select' ? f.options[0] : f.type === 'check' ? 'io' : f.type === 'signature' ? SIG : f.type === 'date' ? '2026-11-03' : 'x';
      }
      assert.equal((await admin.patch(`/models/form_entry/${entryA}`, { data: { ...base, ...fill } })).status, 200);
      r = await act('form_entry', entryA, 'complete');
    }
    assert.equal(r.status, 200, JSON.stringify(r.data));
    // ein Entwurf mit Häkchen zählt nicht
    await admin.post('/models/form_entry', { templateId: beleg.id, taskId, data: { p99000010: true } });

    const m = await act('sale_order', orderId, 'measure', {});
    assert.equal(m.status, 200, JSON.stringify(m.data));
    assert.match(m.data.message, /3 Positionen.*3 aus Formularen.*2 davon ohne/);
    const mid = m.data.open.id;
    const lines = await linesOf(mid);
    assert.equal(lines.length, 3);
    const hap = lines.find((l) => l.formFieldKey === 'p99000010');
    assert.equal(hap.include, true);
    assert.equal(hap.quantity, '1.00');
    assert.equal(hap.unitPrice, '95.00');
    assert.equal(hap.voucherNumber, 'NB-555');
    assert.equal(hap.formEntryId, entryA);
    assert.equal(hap.taskId, taskId);
    // Produkt vorhanden, aber nicht im Auftrag → nicht berechnet
    const fehl = lines.find((l) => l.formFieldKey === 'p99000300');
    assert.equal(fehl.include, false);
    assert.equal(fehl.description, 'Fehlfahrt');
    // kein Produkt mit der Nummer → Beschriftung des Felds
    const plakette = lines.find((l) => l.formFieldKey === 'p99000120');
    assert.equal(plakette.productId, null);
    assert.match(plakette.description, /Plakette/);
    const meas = (await admin.get(`/models/measurement/${mid}`)).data;
    assert.equal(meas.amountUntaxed, '95.00');
    assert.equal(meas.periodStart, '2026-11-03');
    assert.match((await act('measurement', mid, 'fetch')).data.message, /Keine neuen/);
    // Datenbank verhindert doppelte Übernahme auch direkt
    const c = new pg.Client(DB);
    await c.connect();
    await assert.rejects(
      c.query(`INSERT INTO measurement_lines (measurement_id, description, quantity, unit_price, form_entry_id, form_field_key) VALUES ($1, 'x', 1, 0, $2, 'p99000010')`, [mid, entryA]),
      /measurement_lines_form_uq/,
    );
    const { rows } = await c.query(`SELECT field_key, quantity::text FROM form_entry_services($1)`, [entryA]);
    assert.deepEqual(rows.map((x) => x.field_key), ['p99000010', 'p99000120', 'p99000300']);
    await c.end();
  });

  test('Zahl als Menge; nachträglich gekoppelte Leistung gilt auch für schon abgeschlossene Formulare', async () => {
    const schema = { sections: [{ key: 'a', title: 'Prüfungen', fields: [{ key: 'anzahl', label: 'Anzahl Hausanschlussprüfungen', type: 'number' }, { key: 'beleg', label: 'Beleg', type: 'text' }] }] };
    counted = (await admin.post('/models/form_template', { name: 'Sammelprüfung', code: 'sammelpruefung', appliesTo: 'task', schema })).data;
    assert.ok(counted.id);
    entryB = (await admin.post('/models/form_entry', { templateId: counted.id, taskId, date: '2026-11-04', data: { anzahl: 2.5, beleg: 'SAM-1' } })).data.id;
    assert.equal((await act('form_entry', entryB, 'complete')).status, 200);
    const m = await act('sale_order', orderId, 'measure', {});
    assert.match(m.data.message, /keine neuen/i);
    const mid = m.data.open.id;
    // jetzt erst die Leistung und die Belegnummer koppeln
    schema.sections[0].fields[0].productCode = '99000010';
    schema.sections[0].fields[1].voucher = true;
    assert.equal((await admin.patch(`/models/form_template/${counted.id}`, { schema })).status, 200);
    const r = await act('measurement', mid, 'fetch');
    assert.match(r.data.message, /1 Positionen übernommen \(1 aus Formularen\)/);
    const [line] = await linesOf(mid);
    assert.equal(line.quantity, '2.50');
    assert.equal(line.voucherNumber, 'SAM-1');
    assert.equal(line.include, true);
    assert.equal((await admin.get(`/models/measurement/${mid}`)).data.amountUntaxed, '237.50');
  });
});

describe('Fuhrpark: Wartungstermine und Unfallberichte', () => {
  let vehicleId, tagId;
  const act = (model, id, key, body = {}) => admin.post(`/models/${model}/${id}/actions/${key}`, body);
  before(async () => {
    vehicleId = (await admin.post('/models/vehicle', { name: 'Crafter Wartung', type: 'van', licensePlate: 'do-kr 7' })).data.id;
    tagId = (await admin.post('/models/maintenance_tag', { name: 'Vertragswerkstatt' })).data.id;
  });

  test('Erledigt legt den Folgetermin an (Trigger), Stichwörter wandern mit', async () => {
    const r = await admin.post('/models/vehicle_maintenance', { name: 'HU/AU Crafter', vehicleId, maintenanceType: 'hu', plannedDate: '2026-10-20', tagIds: [tagId] });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.intervalDays, 730);
    assert.equal(r.data.state, 'planned');
    assert.equal(r.data.companyId, 1);
    // überfällig = geplant und Datum vorbei
    const overdue = (await admin.get(`/models/vehicle_maintenance?f.state=planned&f.plannedDate__lt=2026-11-01`)).data;
    assert.ok(overdue.items.some((x) => x.id === r.data.id));
    assert.equal((await act('vehicle_maintenance', r.data.id, 'done', { doneDate: '2999-01-01' })).status, 400);
    const d = await act('vehicle_maintenance', r.data.id, 'done', { doneDate: '2026-10-22' });
    assert.equal(d.status, 200, JSON.stringify(d.data));
    assert.match(d.data.message, /Folgetermin am 21\.10\.2028/);
    const next = (await admin.get(`/models/vehicle_maintenance/${d.data.open.id}?include=tagIds`)).data;
    assert.equal(next.plannedDate, '2028-10-21'); // 730 Tage, 2028 ist ein Schaltjahr
    assert.equal(next.state, 'planned');
    assert.equal(next.intervalDays, 730);
    const old = (await admin.get(`/models/vehicle_maintenance/${r.data.id}`)).data;
    assert.equal(old.nextId, next.id);
    assert.equal(old.doneDate, '2026-10-22');
    // erledigt = gesperrt
    assert.equal((await admin.patch(`/models/vehicle_maintenance/${r.data.id}`, { name: 'x' })).status, 409);
    const c = new pg.Client(DB);
    await c.connect();
    const { rows } = await c.query('SELECT tag_id FROM vehicle_maintenance_tags WHERE maintenance_id = $1', [next.id]);
    assert.deepEqual(rows.map((x) => x.tag_id), [tagId]);
    await assert.rejects(c.query(`UPDATE vehicle_maintenances SET interval_days = 0 WHERE id = $1`, [next.id]), /interval_ck/);
    await c.end();
  });

  test('Ohne Intervall kein Folgetermin; Absagen', async () => {
    const r = await admin.post('/models/vehicle_maintenance', { name: 'Reifen', vehicleId, maintenanceType: 'tires', plannedDate: '2026-11-10' });
    assert.equal(r.data.intervalDays, null);
    const d = await act('vehicle_maintenance', r.data.id, 'done', { doneDate: '2026-11-02' });
    assert.equal(d.data.message, 'Erledigt');
    const x = await admin.post('/models/vehicle_maintenance', { name: 'Ölwechsel', vehicleId, maintenanceType: 'oil', plannedDate: '2026-12-01', intervalDays: 180 });
    assert.equal((await act('vehicle_maintenance', x.data.id, 'cancel')).data.record.state, 'cancelled');
    assert.equal((await admin.get(`/models/vehicle_maintenance/${x.data.id}`)).data.nextId, null);
  });

  test('Unfallbericht: Nummer, Unternehmen vom Fahrzeug, kein negativer Schaden', async () => {
    const r = await admin.post('/models/vehicle_accident', { name: 'Parkrempler Bauhof', vehicleId, date: '2026-11-03', accidentType: 'parking', ownFault: true, damageValue: '850', state: 'reported' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.match(r.data.number, /^UB-\d{5}$/);
    assert.equal(r.data.companyId, 1);
    const bad = await admin.patch(`/models/vehicle_accident/${r.data.id}`, { damageValue: '-5' });
    assert.equal(bad.status, 400);
    const v = (await admin.get(`/models/vehicle_accident?f.vehicleId=${vehicleId}`)).data;
    assert.equal(v.total, 1);
  });
});

describe('Arbeitssicherheit', () => {
  let inspectionId, stages, employeeId;
  before(async () => {
    stages = (await admin.get('/models/finding_stage?limit=20')).data.items;
    const dep = (await admin.post('/models/department', { name: 'Tiefbau Sicherheit' })).data.id;
    employeeId = (await admin.post('/models/employee', { firstName: 'Sven', lastName: 'Sicher', departmentId: dep })).data.id;
  });

  test('Begehung mit Feststellungen: Zähler und Abschlussregeln aus der Datenbank', async () => {
    const i = await admin.post('/models/inspection', { name: 'Baustelle Ginsterweg', date: '2026-11-03', area: 'site', participants: 'Bauleitung, SiFa' });
    assert.equal(i.status, 201, JSON.stringify(i.data));
    assert.match(i.data.number, /^BG-\d{5}$/);
    inspectionId = i.data.id;
    const f1 = (await admin.post('/models/finding', { inspectionId, name: 'Graben ohne Verbau', rating: 'danger', recommendedMeasures: 'Verbau einbringen', deadline: '2026-11-04' })).data;
    assert.equal(f1.stageId, stages[0].id);
    assert.equal(f1.priority, '1');
    assert.equal(f1.companyId, 1);
    const f2 = (await admin.post('/models/finding', { inspectionId, name: 'Absperrung vorbildlich', rating: 'ok' })).data;
    let insp = (await admin.get(`/models/inspection/${inspectionId}`)).data;
    assert.equal(insp.findingCount, 2);
    assert.equal(insp.openFindings, 2);
    const closed = stages.find((s) => s.closed);
    // gefährlicher Mangel: erst Maßnahme, dann Wirksamkeitskontrolle
    let r = await admin.patch(`/models/finding/${f1.id}`, { stageId: closed.id });
    assert.equal(r.status, 400);
    assert.ok(r.data.fields.implementedMeasures);
    r = await admin.patch(`/models/finding/${f1.id}`, { stageId: closed.id, implementedMeasures: 'Verbauplatten gesetzt' });
    assert.equal(r.status, 400);
    assert.ok(r.data.fields.effectivenessCheckedAt);
    r = await admin.patch(`/models/finding/${f1.id}`, { stageId: closed.id, implementedMeasures: 'Verbauplatten gesetzt', effectivenessCheckedAt: '2026-11-04' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.ok(r.data.closedAt);
    assert.equal((await admin.patch(`/models/finding/${f2.id}`, { stageId: closed.id })).status, 200);
    insp = (await admin.get(`/models/inspection/${inspectionId}`)).data;
    assert.equal(insp.openFindings, 0);
    // zurück in eine offene Phase
    await admin.patch(`/models/finding/${f2.id}`, { stageId: stages[1].id });
    insp = (await admin.get(`/models/inspection/${inspectionId}`)).data;
    assert.equal(insp.openFindings, 1);
    assert.equal((await admin.get(`/models/finding/${f2.id}`)).data.closedAt, null);
    const pdf = await fetch(`${BASE}/models/inspection/${inspectionId}/pdf`, { headers: { authorization: `Bearer ${(await call(null, 'POST', '/auth/login', { login: 'admin@example.com', password: 'test-admin-1' })).data.token}` } });
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  });

  test('Personenschaden: Nummer, Phase, Abteilung vom Mitarbeiter, Hinweis Unfallanzeige', async () => {
    const parts = (await admin.get('/models/body_part?limit=50')).data.items;
    const hand = parts.find((p) => p.name === 'Hand').id;
    const r = await admin.post('/models/injury', {
      name: 'Schnittverletzung beim Kabelschälen',
      incidentType: 'work',
      occurredAt: '2026-11-02T09:30:00Z',
      employeeId,
      bodyPartIds: [hand],
      daysOff: 2,
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.match(r.data.number, /^PS-\d{5}$/);
    assert.ok(r.data.stageId);
    assert.ok(r.data.departmentId);
    assert.equal(r.data.bgReportRequired, false);
    const u = await admin.patch(`/models/injury/${r.data.id}`, { daysOff: 5 });
    assert.equal(u.data.bgReportRequired, true);
    const future = await admin.post('/models/injury', { name: 'x', incidentType: 'work', occurredAt: '2999-01-01T00:00:00Z' });
    assert.equal(future.status, 400);
    assert.ok(future.data.fields.occurredAt);
  });

  test('Vorsorge: Pflichtvorsorge gilt als angenommen, Fälligkeit nach Durchführung', async () => {
    const r = await admin.post('/models/health_check', { employeeId, kind: 'mandatory', checkType: 'noise', doneOn: '2026-01-15', nextDue: '2029-01-15' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.accepted, true);
    assert.equal(r.data.name, 'Lärm');
    assert.equal(r.data.companyId, 1);
    assert.equal((await admin.patch(`/models/health_check/${r.data.id}`, { nextDue: '2025-01-01' })).status, 400);
    const emp = (await admin.get('/meta')).data.find((m) => m.name === 'employee');
    assert.ok(emp.fields.some((f) => f.key === 'healthCheckIds'));
  });

  test('Rechte: Monteur meldet Fahrzeugschäden, sieht aber keine Personenschäden und keine Vorsorge', async () => {
    const m = await login('max@example.com', 'monteur123');
    assert.equal((await m.get('/models/vehicle_accident?limit=1')).status, 200);
    assert.equal((await m.get('/models/injury?limit=1')).status, 403);
    assert.equal((await m.get('/models/health_check?limit=1')).status, 403);
    const { data: roles } = await admin.get('/models/role?q=Arbeitssicherheit');
    assert.equal(roles.total, 1);
    await admin.post('/models/user', { name: 'Sina Sicherheit', login: 'sina@example.com', password: 'sifa12345', companyId: 1, roleIds: [roles.items[0].id] });
    const s = await login('sina@example.com', 'sifa12345');
    assert.equal((await s.get('/models/injury?limit=1')).status, 200);
    assert.equal((await s.get('/models/invoice?limit=1')).status, 403);
  });
});

describe('Ereignisse und API-Schlüssel (Node-RED)', () => {
  let key, bot, cursor;
  const act = (model, id, key_, body = {}) => admin.post(`/models/${model}/${id}/actions/${key_}`, body);
  before(async () => {
    const { data: roles } = await admin.get('/models/role?q=Node-RED');
    assert.equal(roles.total, 1);
    const u = (await admin.post('/models/user', { name: 'Node-RED', login: 'nodered@system.local', password: 'egal-lang-1234', companyId: 1, roleIds: [roles.items[0].id] })).data;
    const r = await act('user', u.id, 'apiKey', { name: 'Node-RED' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    key = /(kr_[A-Za-z0-9_-]+)/.exec(r.data.message)[1];
    bot = as(key);
    const keys = (await admin.get(`/models/api_key?f.userId=${u.id}`)).data.items;
    assert.equal(keys.length, 1);
    assert.equal(keys[0].prefix, key.slice(0, 10));
  });

  test('Schlüssel meldet an; ohne „after“ gibt es nur den Stand ab jetzt', async () => {
    const r = await bot.get('/events');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data.events, []);
    assert.match(r.data.cursor, /^\d+:\d+$/);
    cursor = r.data.cursor;
    assert.equal((await call('kr_falsch', 'GET', '/events')).status, 401);
    const models = (await bot.get('/events/models')).data;
    assert.ok(models.find((m) => m.name === 'vehicle_maintenance').states.length >= 3);
    assert.ok(!models.some((m) => m.name === 'injury'));
  });

  test('Anlegen, Ändern, Statuswechsel erscheinen der Reihe nach, mit geänderten Feldern', async () => {
    const p = (await admin.post('/models/partner', { name: 'Ereignis GmbH', isCompany: true })).data;
    await admin.patch(`/models/partner/${p.id}`, { city: 'Dortmund' });
    let r = await bot.get(`/events?after=${cursor}&models=partner`);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const mine = r.data.events.filter((e) => e.recordId === p.id);
    assert.deepEqual(mine.map((e) => e.op), ['created', 'updated']);
    assert.equal(mine[0].data.name, 'Ereignis GmbH');
    assert.ok(mine[1].changed.includes('city'));
    assert.equal(mine[1].data.isCompany, true); // Spaltennamen wie in der API
    cursor = r.data.cursor;
    // Statuswechsel mit Folgetermin aus dem Trigger
    const v = (await admin.post('/models/vehicle', { name: 'Ereignis-Bus', type: 'van' })).data.id;
    const m = (await admin.post('/models/vehicle_maintenance', { name: 'UVV', vehicleId: v, maintenanceType: 'uvv', plannedDate: '2026-10-01' })).data;
    await act('vehicle_maintenance', m.id, 'done', { doneDate: '2026-10-02' });
    r = await bot.get(`/events?after=${cursor}&models=vehicle_maintenance`);
    const st = r.data.events.find((e) => e.recordId === m.id && e.stateTo === 'done');
    assert.equal(st.stateFrom, 'planned');
    assert.ok(r.data.events.some((e) => e.op === 'created' && e.recordId !== m.id), 'Folgetermin als eigenes Ereignis');
    cursor = r.data.cursor;
  });

  test('Long-Polling wartet und wird bei neuem Ereignis sofort geweckt', async () => {
    const t0 = Date.now();
    const waiting = bot.get(`/events?after=${cursor}&wait=10&models=partner`);
    setTimeout(() => admin.post('/models/partner', { name: 'Geweckt AG', isCompany: true }), 400);
    const r = await waiting;
    assert.equal(r.data.events[0].data.name, 'Geweckt AG');
    assert.ok(Date.now() - t0 < 4000, `zu langsam: ${Date.now() - t0} ms`);
    cursor = r.data.cursor;
  });

  test('Laufende Transaktion: spätere Ereignisse warten, nichts geht verloren', async () => {
    const c = new pg.Client(DB);
    await c.connect();
    let r;
    try {
      await c.query('BEGIN');
      await c.query(`INSERT INTO partners (name, is_company) VALUES ('Langsam KG', true)`);
      await admin.post('/models/partner', { name: 'Schnell OHG', isCompany: true });
      r = await bot.get(`/events?after=${cursor}&models=partner`);
      assert.ok(!r.data.events.some((e) => e.data.name === 'Schnell OHG'), 'darf erst nach der älteren Transaktion kommen');
      await c.query('COMMIT');
    } finally {
      await c.end();
    }
    r = await bot.get(`/events?after=${r.data.cursor}&models=partner`);
    assert.deepEqual(r.data.events.map((e) => e.data.name).sort(), ['Langsam KG', 'Schnell OHG']);
    cursor = r.data.cursor;
  });

  test('Rückstand seitenweise: jedes Ereignis genau einmal, in Reihenfolge, dazwischen andere Modelle', async () => {
    const names = [];
    for (let i = 1; i <= 7; i++) {
      names.push(`Seite ${i} GmbH`);
      await admin.post('/models/partner', { name: names.at(-1), isCompany: true });
      // Ereignisse anderer Modelle dazwischen: zählen nicht zum Limit, dürfen den Cursor aber nicht aufhalten
      await admin.post('/models/vehicle', { name: `Seitenbus ${i}`, type: 'van' });
    }
    const got = [];
    let pages = 0;
    for (;;) {
      const r = await bot.get(`/events?after=${cursor}&models=partner&limit=3`);
      assert.equal(r.status, 200, JSON.stringify(r.data));
      assert.ok(r.data.events.length <= 3);
      got.push(...r.data.events.map((e) => e.data.name));
      cursor = r.data.cursor;
      if (++pages > 10 || !r.data.events.length) break;
    }
    assert.deepEqual(got, names);
    assert.equal(pages, 4, '3 + 3 + 1, dann leer');
    // am Ende bleibt der Cursor stehen
    const again = await bot.get(`/events?after=${cursor}&models=partner`);
    assert.deepEqual(again.data.events, []);
    assert.equal(again.data.cursor, cursor);
  });

  test('Rechte: keine Gesundheitsdaten, große Werte nicht im Ereignis, gesperrter Schlüssel', async () => {
    assert.equal((await bot.get(`/events?after=${cursor}&models=injury`)).status, 403);
    await admin.post('/models/injury', { name: 'Ereignistest', incidentType: 'near_miss', occurredAt: '2026-11-01T08:00:00Z' });
    let r = await bot.get(`/events?after=${cursor}`);
    assert.ok(!r.data.events.some((e) => e.model === 'injury'));
    const adminEvents = (await admin.get(`/events?after=${cursor}&models=injury`)).data.events;
    assert.equal(adminEvents.length, 1);
    // Notiz schreiben darf der Dienst (Leserecht + „notes.write“), wer nur lesen darf, nicht
    const p = (await admin.get('/models/partner?q=Geweckt')).data.items[0];
    assert.equal((await bot.post(`/models/partner/${p.id}/notes`, { text: 'Von Node-RED' })).status, 201);
    const readRole = (await admin.post('/models/role', { name: 'Nur Kontakte lesen', permissions: ['partner.read'] })).data;
    assert.ok(readRole.id, JSON.stringify(readRole));
    await admin.post('/models/user', { name: 'Leser Notiz', login: 'leser.notiz@example.com', password: 'leser-notiz-1234', companyId: 1, roleIds: [readRole.id] });
    const reader = await login('leser.notiz@example.com', 'leser-notiz-1234');
    assert.equal((await reader.post(`/models/partner/${p.id}/notes`, { text: 'Nur Leserecht' })).status, 403);
    assert.equal((await reader.get('/meta')).data.find((m) => m.name === 'partner').access.note, false);
    assert.equal((await bot.patch(`/models/partner/${p.id}`, { city: 'x' })).status, 403);
    // Formular mit Unterschrift: Inhalt (groß) bleibt draußen
    const sig = 'data:image/png;base64,' + 'A'.repeat(3000);
    const c = new pg.Client(DB);
    await c.connect();
    const before = (await c.query('select max(id) m from events')).rows[0].m;
    await c.query(`UPDATE form_entries SET data = jsonb_build_object('unterschrift', $1::text) WHERE id = (SELECT min(id) FROM form_entries WHERE state = 'draft')`, [sig]);
    const ev = (await c.query('select data from events where id > $1 and model = $2', [before, 'form_entry'])).rows;
    await c.end();
    assert.ok(ev.length >= 1);
    assert.ok(!('data' in ev[0].data));
    const u = (await admin.get('/models/user?q=nodered')).data.items[0];
    await act('user', u.id, 'revokeKeys');
    assert.equal((await bot.get('/events')).status, 401);
  });
});

describe('Einkauf und Lager (Stufe 6)', () => {
  let supplier, rohr, armatur, kabel, main, site, inventory, vehicleLoc, erik, bea, request, po, taskId;
  const act = (who, model, id, key, body = {}) => who.post(`/models/${model}/${id}/actions/${key}`, body);
  const lineOf = async (who, reqId, productId) => (await who.get(`/models/material_request_line?f.requestId=${reqId}`)).data.items.find((l) => l.productId === productId);
  const qty = async (product, location) => {
    const r = (await admin.get(`/models/stock_quant?f.productId=${product}&f.locationId=${location}`)).data.items[0];
    return r ? Number(r.quantity) : 0;
  };

  before(async () => {
    await admin.patch('/models/company/1', { purchaseApprovalThreshold: '500' });
    supplier = (await admin.post('/models/partner', { name: 'Rohrhandel Ruhr GmbH', isCompany: true, isSupplier: true })).data.id;
    const uoms = (await admin.get('/models/uom?limit=50')).data.items;
    const m = uoms.find((u) => u.symbol === 'm').id;
    const stk = uoms.find((u) => u.symbol === 'Stk').id;
    rohr = (await admin.post('/models/product', { name: 'PE-Rohr 32 mm', type: 'storable', uomId: m, costPrice: '2.50', supplierId: supplier })).data.id;
    armatur = (await admin.post('/models/product', { name: 'Hauseinführung Gas', type: 'storable', uomId: stk, costPrice: '180', supplierId: supplier })).data.id;
    kabel = (await admin.post('/models/product', { name: 'NAYY 4x150', type: 'storable', uomId: m, costPrice: '4', trackPieces: true })).data.id;
    const locs = (await admin.get('/models/stock_location?limit=100')).data.items;
    main = locs.find((l) => l.code === 'LAGER').id;
    site = locs.find((l) => l.kind === 'site').id;
    inventory = locs.find((l) => l.kind === 'inventory').id;
    const v = (await admin.post('/models/vehicle', { name: 'Lager-Bus', type: 'van', licensePlate: 'e-lg 1' })).data.id;
    vehicleLoc = (await admin.get(`/models/stock_location?f.vehicleId=${v}`)).data.items[0];
    assert.equal(vehicleLoc.name, 'Fahrzeug E-LG 1');
    vehicleLoc = vehicleLoc.id;
    const roles = (await admin.get('/models/role?limit=50')).data.items;
    const role = (n) => roles.find((r) => r.name === n).id;
    await admin.post('/models/user', { name: 'Erik Einkauf', login: 'erik@example.com', password: 'einkauf123', companyId: 1, roleIds: [role('Einkauf'), role('Lager')], approvalLimit: '5000' });
    await admin.post('/models/user', { name: 'Bea Bauleitung', login: 'bea@example.com', password: 'bauleitung1', companyId: 1, roleIds: [role('Disposition')], approvalLimit: '300' });
    erik = await login('erik@example.com', 'einkauf123');
    bea = await login('bea@example.com', 'bauleitung1');
    const p = (await admin.post('/models/project', { name: 'Lager-Projekt', state: 'active' })).data.id;
    taskId = (await admin.post('/models/task', { name: 'HA Lagerweg 1', projectId: p })).data.id;
  });

  test('Bestand nur über Bewegungen, nie negativ, gebuchte Bewegungen unveränderlich', async () => {
    const mv = (await erik.post('/models/stock_move', { reference: 'Anfangsbestand', productId: rohr, quantity: '100', fromLocationId: inventory, toLocationId: main })).data;
    assert.equal(mv.state, 'draft');
    assert.equal((await act(erik, 'stock_move', mv.id, 'book')).status, 200);
    assert.equal(await qty(rohr, main), 100);
    assert.equal((await admin.get(`/models/product/${rohr}`)).data.qtyOnHand, '100.000');
    const too = (await erik.post('/models/stock_move', { productId: rohr, quantity: '150', fromLocationId: main, toLocationId: site })).data;
    const r = await act(erik, 'stock_move', too.id, 'book');
    assert.equal(r.status, 400);
    assert.match(r.data.message, /Nicht genug Bestand.*verfügbar 100/);
    assert.equal((await erik.patch(`/models/stock_move/${mv.id}`, { quantity: '90' })).status, 409);
    assert.equal((await admin.del(`/models/stock_move/${mv.id}`)).status, 409);
    // nicht gebuchte Bewegung verwerfen (geplante Bewegungen gelten als reserviert)
    assert.equal((await act(erik, 'stock_move', too.id, 'discard')).data.record.state, 'cancelled');
    assert.equal((await erik.post('/models/stock_quant', { productId: rohr, locationId: main, quantity: '5' })).status, 403);
    assert.equal((await admin.post('/models/stock_quant', { productId: rohr, locationId: main, quantity: '5' })).status, 400);
    const c = new pg.Client(DB);
    await c.connect();
    await assert.rejects(c.query(`UPDATE stock_moves SET quantity = 1 WHERE id = $1`, [mv.id]), /unveränderlich/);
    await c.end();
  });

  test('Materialanforderung ab 500 €: Freigabe mit Vier-Augen-Prinzip und Freigabegrenze', async () => {
    request = (await bea.post('/models/material_request', { name: 'HA Lagerweg 1', taskId, locationId: vehicleLoc, neededBy: '2026-11-20' })).data;
    assert.match(request.number, /^MA-\d{5}$/);
    await bea.post('/models/material_request_line', { requestId: request.id, productId: rohr, quantity: '80' });
    await bea.post('/models/material_request_line', { requestId: request.id, productId: armatur, quantity: '3' });
    let r = (await bea.get(`/models/material_request/${request.id}`)).data;
    assert.equal(r.amountEstimated, '740.00');
    assert.equal(r.sourceLocationId, main);
    assert.equal((await act(bea, 'material_request', request.id, 'submit')).data.record.state, 'to_approve');
    // eigene Anforderung nicht selbst freigeben
    let a = await act(bea, 'material_request', request.id, 'approve');
    assert.equal(a.status, 400);
    assert.match(a.data.message, /Vier-Augen/);
    // Positionen nach dem Anfordern gesperrt
    const l = await lineOf(bea, request.id, rohr);
    assert.equal((await bea.patch(`/models/material_request_line/${l.id}`, { quantity: '1' })).status, 409);
    a = await act(erik, 'material_request', request.id, 'approve');
    assert.equal(a.status, 200, JSON.stringify(a.data));
    r = (await admin.get(`/models/material_request/${request.id}`)).data;
    assert.equal(r.state, 'approved');
    assert.equal(r._display.approvedBy, 'Erik Einkauf');
    // kleine Anforderung (unter 500 €) ist sofort freigegeben
    const small = (await bea.post('/models/material_request', { name: 'Kleinkram', locationId: vehicleLoc })).data;
    await bea.post('/models/material_request_line', { requestId: small.id, productId: rohr, quantity: '4' });
    assert.equal((await act(bea, 'material_request', small.id, 'submit')).data.record.state, 'approved');
  });

  test('Beschaffen: aus dem Lager kommissionieren, Rest bestellen; Lieferstatus aus ausdrücklichen Verknüpfungen', async () => {
    const r = await act(bea, 'material_request', request.id, 'procure');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /1 aus dem Lager kommissioniert; 1 in Bestellung BE-\d{5}/);
    assert.equal((await lineOf(admin, request.id, rohr)).deliveryState, 'ready');
    let arm = await lineOf(admin, request.id, armatur);
    assert.equal(arm.deliveryState, 'requested');
    po = (await admin.get(`/models/purchase_order?f.partnerId=${supplier}`)).data.items[0];
    assert.equal(po.state, 'draft');
    assert.equal(po.amountUntaxed, '540.00');
    // zweimal beschaffen bestellt nichts doppelt
    assert.match((await act(bea, 'material_request', request.id, 'procure')).data.message, /Nichts zu beschaffen/);
    assert.equal((await admin.get(`/models/purchase_order_line?f.orderId=${po.id}`)).data.total, 1);
  });

  test('Bestellung: Freigabe ab 500 €, Grenze und Sperre; Bestellen, Teil- und Restlieferung', async () => {
    assert.equal((await act(erik, 'purchase_order', po.id, 'submit')).data.record.state, 'to_approve');
    assert.equal((await lineOf(admin, request.id, armatur)).deliveryState, 'awaiting_approval');
    // Bea hat die Bestellung ausgelöst (Beschaffen) – darf sie nicht freigeben
    let a = await act(bea, 'purchase_order', po.id, 'approve');
    assert.equal(a.status, 403); // ohne Schreibrecht auf Bestellungen
    a = await act(erik, 'purchase_order', po.id, 'approve');
    assert.equal(a.status, 200, JSON.stringify(a.data));
    const line = (await admin.get(`/models/purchase_order_line?f.orderId=${po.id}`)).data.items[0];
    assert.equal((await erik.patch(`/models/purchase_order_line/${line.id}`, { quantity: '10' })).status, 409);
    assert.equal((await act(erik, 'purchase_order', po.id, 'send', { expectedDate: '2026-11-15', supplierRef: 'AB-4711' })).status, 200);
    let arm = await lineOf(admin, request.id, armatur);
    assert.equal(arm.deliveryState, 'ordered');
    assert.equal(arm.expectedDate, '2026-11-15');
    const pdf = await fetch(`${BASE}/models/purchase_order/${po.id}/pdf`, { headers: { authorization: `Bearer ${(await call(null, 'POST', '/auth/login', { login: 'erik@example.com', password: 'einkauf123' })).data.token}` } });
    assert.equal(pdf.status, 200);
    // Teillieferung: 1 von 3
    assert.equal((await erik.patch(`/models/purchase_order_line/${line.id}`, { receiveNow: '1' })).status, 200);
    let rcv = await act(erik, 'purchase_order', po.id, 'receive', { mode: 'marked', reference: 'LS-1' });
    assert.equal(rcv.status, 200, JSON.stringify(rcv.data));
    let o = (await admin.get(`/models/purchase_order/${po.id}`)).data;
    assert.equal(o.receiptState, 'partial');
    assert.equal(o.state, 'sent');
    assert.equal(await qty(armatur, main), 1);
    assert.equal((await lineOf(admin, request.id, armatur)).deliveryState, 'partial');
    rcv = await act(erik, 'purchase_order', po.id, 'receive', { mode: 'all' });
    o = (await admin.get(`/models/purchase_order/${po.id}`)).data;
    assert.equal(o.state, 'received');
    assert.equal(o.receiptState, 'full');
    assert.equal(await qty(armatur, main), 3);
    assert.equal((await lineOf(admin, request.id, armatur)).deliveryState, 'in_stock');
  });

  test('Kommissionieren, abholbereit, Ausgeben ans Fahrzeug – Anforderung erledigt', async () => {
    assert.match((await act(bea, 'material_request', request.id, 'procure')).data.message, /1 aus dem Lager kommissioniert/);
    let r = (await admin.get(`/models/material_request/${request.id}`)).data;
    assert.equal(r.readyForPickup, true);
    assert.equal((await act(bea, 'material_request', request.id, 'issue')).status, 200);
    r = (await admin.get(`/models/material_request/${request.id}`)).data;
    assert.equal(r.state, 'done');
    assert.equal((await lineOf(admin, request.id, rohr)).deliveryState, 'delivered');
    assert.equal(await qty(rohr, vehicleLoc), 80);
    assert.equal(await qty(armatur, vehicleLoc), 3);
    assert.equal(await qty(rohr, main), 20);
    const ev = (await admin.get('/events?after=0:0&models=purchase_order&limit=500')).data.events;
    assert.ok(ev.some((e) => e.stateTo === 'received'));
  });

  test('Kabelstücke: Zuschnitt mit Protokoll und Lagerbuchung, Ausschuss, Abweichung zum Bestand', async () => {
    const mv = (await erik.post('/models/stock_move', { reference: 'Trommel', productId: kabel, quantity: '500', fromLocationId: inventory, toLocationId: main })).data;
    await act(erik, 'stock_move', mv.id, 'book');
    const piece = (await erik.post('/models/cable_piece', { productId: kabel, locationId: main, originalLength: '500', lot: 'T-77' })).data;
    assert.match(piece.number, /^KP-\d{5}$/);
    assert.equal(piece.remainingLength, '500.00');
    // ohne Häkchen am Produkt keine Kabelstücke
    assert.equal((await erik.post('/models/cable_piece', { productId: rohr, originalLength: '10' })).status, 400);
    let r = await act(erik, 'cable_piece', piece.id, 'cut', { length: '120', taskId, reference: 'HA Lagerweg 1' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /Rest 380 m/);
    assert.equal((await act(erik, 'cable_piece', piece.id, 'cut', { length: '400' })).status, 400);
    assert.equal(await qty(kabel, main), 380);
    let p = (await admin.get(`/models/product/${kabel}`)).data;
    assert.equal(p.piecesLength, '380.00');
    assert.equal(p.piecesDeviation, '0.000');
    const cuts = (await admin.get(`/models/cable_cut?f.pieceId=${piece.id}`)).data.items;
    assert.equal(cuts.length, 1);
    const c = new pg.Client(DB);
    await c.connect();
    await assert.rejects(c.query('UPDATE cable_cuts SET length = 1 WHERE id = $1', [cuts[0].id]), /unveränderlich/);
    await c.end();
    await act(erik, 'cable_piece', piece.id, 'scrap');
    p = (await admin.get(`/models/product/${kabel}`)).data;
    assert.equal(p.piecesLength, '0.00');
    assert.equal(p.piecesDeviation, '380.000');
  });
});

describe('Mehrere Unternehmen', () => {
  let c2, token;
  const callAs = async (method, url, body, headers = {}) => {
    const res = await fetch(BASE + url, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: res.status === 204 ? null : await res.json() };
  };
  const in2 = (method, url, body) => callAs(method, url, body, { 'x-kraken-company': String(c2), 'x-kraken-companies': String(c2) });
  const in1 = (method, url, body) => callAs(method, url, body, { 'x-kraken-company': '1', 'x-kraken-companies': '1' });

  before(async () => {
    token = (await call(null, 'POST', '/auth/login', { login: 'admin@example.com', password: 'test-admin-1' })).data.token;
    const r = await admin.post('/models/company', { name: 'Zweite Netz GmbH', numberPrefix: 'ZN', city: 'Dortmund', street: 'Hafenstr. 2', zip: '44147' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    c2 = r.data.id;
  });

  test('Eigene lückenlose Rechnungsnummern je Unternehmen', async () => {
    const customer = (await in2('POST', '/models/partner', { name: 'Kunde der Zweiten', isCustomer: true, street: 'Weg 1', zip: '44137', city: 'Dortmund' })).data;
    assert.equal(customer.companyId, c2);
    const o = (await in2('POST', '/models/sale_order', { name: 'Kleinauftrag', partnerId: customer.id, billingMethod: 'ordered' })).data;
    assert.equal(o.companyId, c2);
    await in2('POST', '/models/sale_order_line', { orderId: o.id, description: 'Pauschale', quantity: '1', unitPrice: '100' });
    assert.equal((await in2('POST', `/models/sale_order/${o.id}/actions/confirm`, {})).status, 200);
    const inv = await in2('POST', `/models/sale_order/${o.id}/actions/invoice`, { invoiceType: 'standard', basis: 'ordered' });
    assert.equal(inv.status, 200, JSON.stringify(inv.data));
    // ohne Pflichtangaben des Unternehmens (§ 14 UStG, XRechnung) kein Buchen
    const blocked = await in2('POST', `/models/invoice/${inv.data.open.id}/actions/post`, {});
    assert.equal(blocked.status, 409);
    assert.match(blocked.data.message, /fehlt: .*USt-IdNr\. oder Steuernummer.*Telefon.*E-Mail.*IBAN/);
    await admin.patch(`/models/company/${c2}`, { street: 'Netzweg 2', zip: '44135', city: 'Dortmund', taxNumber: '315/5702/0815', phone: '0231 9876', email: 'faktura@zweite.example', iban: 'DE02120300000000202051' });
    // nur Steuernummer reicht für § 14, die E-Rechnung braucht USt-IdNr. oder Handelsregister
    assert.match((await in2('POST', `/models/invoice/${inv.data.open.id}/actions/post`, {})).data.message, /Handelsregisternummer/);
    await admin.patch(`/models/company/${c2}`, { registerCourt: 'Amtsgericht Dortmund', registerNumber: 'HRB 12345' });
    const posted = await in2('POST', `/models/invoice/${inv.data.open.id}/actions/post`, {});
    assert.equal(posted.status, 200, JSON.stringify(posted.data));
    const year = new Date().getFullYear();
    assert.equal(posted.data.record.number, `RE-ZN-${year}-00001`);
    const seq = (await admin.get(`/models/sequence?q=Zweite`)).data.items;
    assert.ok(seq.some((s) => s.code === `invoice_c${c2}_${year}`));
  });

  test('Umschalten: Listen zeigen nur das gewählte Unternehmen, neue Datensätze landen dort', async () => {
    const only2 = (await in2('GET', '/models/sale_order?limit=100')).data.items;
    assert.ok(only2.length >= 1 && only2.every((x) => x.companyId === c2));
    const only1 = (await in1('GET', '/models/sale_order?limit=100')).data.items;
    assert.ok(only1.every((x) => x.companyId === 1));
    // fremde Unternehmen lassen sich nicht erzwingen
    const forged = await callAs('GET', '/models/sale_order?limit=100', null, { 'x-kraken-companies': '999' });
    assert.equal(forged.status, 200);
    assert.ok(forged.data.items.some((x) => x.companyId === c2) && forged.data.items.some((x) => x.companyId === 1));
  });

  test('Bankkonten folgen dem Kontakt; Lager und Anforderungen bleiben im Unternehmen', async () => {
    const p = (await in2('POST', '/models/partner', { name: 'Lieferant Zwei', isSupplier: true })).data;
    const b = (await in2('POST', '/models/partner_bank', { partnerId: p.id, iban: 'DE89370400440532013000' })).data;
    assert.equal(b.companyId, c2);
    assert.ok(!(await in1('GET', '/models/partner_bank?limit=100')).data.items.some((x) => x.id === b.id));
    const loc2 = (await in2('POST', '/models/stock_location', { name: 'Lager Zwei', kind: 'internal' })).data;
    assert.equal(loc2.companyId, c2);
    const main = (await admin.get('/models/stock_location?f.code=LAGER')).data.items[0].id;
    const prod = (await admin.get('/models/product?q=PE-Rohr 32')).data.items[0].id;
    const mv = await admin.post('/models/stock_move', { productId: prod, quantity: '1', fromLocationId: main, toLocationId: loc2.id });
    assert.equal(mv.status, 400, JSON.stringify(mv.data));
    assert.match(mv.data.message, /zwischen Unternehmen/);
    const req = await in2('POST', '/models/material_request', { name: 'Gemischt', locationId: loc2.id, sourceLocationId: main });
    assert.equal(req.status, 400);
    const ok = (await in2('POST', '/models/material_request', { name: 'Zwei', locationId: loc2.id })).data;
    assert.equal(ok.sourceLocationId, loc2.id);
  });

  test('Positionen und Verweise bleiben im Unternehmen (Audit S1/S2)', async () => {
    // Daten des zweiten Unternehmens
    const secret = (await in2('POST', '/models/partner', { name: 'Geheimkunde Zwei', isCustomer: true })).data;
    const inv = (await in2('POST', '/models/invoice', { partnerId: secret.id })).data;
    assert.equal(inv.companyId, c2);
    const line = (await in2('POST', '/models/invoice_line', { invoiceId: inv.id, description: 'Geheime Position', quantity: '1', unitPrice: '999' })).data;
    const emp = (await in2('POST', '/models/employee', { firstName: 'Geheim', lastName: 'Zweiter' })).data;
    assert.equal(emp.companyId, c2);

    // jemand, der nur zum ersten Unternehmen gehört
    const role = (await admin.post('/models/role', {
      name: 'Faktura Unternehmen 1 (Test)',
      permissions: ['invoice.read', 'invoice.write', 'invoice_line.read', 'invoice_line.create', 'invoice_line.write', 'invoice_line.delete', 'task.read', 'task.create', 'task.write', 'partner.read', 'employee.read'],
    })).data;
    const u = await admin.post('/models/user', { name: 'Nur Eins', login: 'nur.eins@example.com', password: 'nur-eins-1234', companyId: 1, roleIds: [role.id] });
    assert.equal(u.status, 201, JSON.stringify(u.data));
    const one = await login('nur.eins@example.com', 'nur-eins-1234');

    // S1: Positionen fremder Belege weder lesen noch ändern noch anlegen
    assert.equal((await one.get(`/models/invoice/${inv.id}`)).status, 404);
    assert.ok(!(await one.get('/models/invoice_line?limit=2000')).data.items.some((x) => x.id === line.id), 'fremde Position in der Liste');
    assert.equal((await one.get(`/models/invoice_line/${line.id}`)).status, 404);
    assert.equal((await one.get(`/models/invoice_line?f.invoiceId=${inv.id}`)).data.total, 0);
    assert.equal((await one.patch(`/models/invoice_line/${line.id}`, { description: 'geändert' })).status, 404);
    assert.equal((await one.del(`/models/invoice_line/${line.id}`)).status, 404);
    const injected = await one.post('/models/invoice_line', { invoiceId: inv.id, description: 'eingeschleust', quantity: '1', unitPrice: '1' });
    assert.equal(injected.status, 400, JSON.stringify(injected.data));
    assert.ok(injected.data.fields?.invoiceId);
    assert.equal((await admin.get(`/models/invoice_line?f.invoiceId=${inv.id}`)).data.total, 1, 'nichts an die fremde Rechnung gehängt');

    // S2: Verweise auf fremde Datensätze werden abgelehnt – gleiche Meldung wie für nicht vorhandene, ohne Namen
    const byRef = await one.post('/models/task', { name: 'Test', priority: '0', partnerId: secret.id });
    const missing = await one.post('/models/task', { name: 'Test', priority: '0', partnerId: 999999 });
    assert.equal(byRef.status, 400, JSON.stringify(byRef.data));
    assert.deepEqual(byRef.data, missing.data, 'fremd und nicht vorhanden sind nicht zu unterscheiden');
    assert.ok(!JSON.stringify(byRef.data).includes('Geheimkunde'));
    assert.equal((await one.post('/models/task', { name: 'Test', priority: '0', assigneeIds: [emp.id] })).status, 400, 'many2many');
    const mine = (await one.post('/models/task', { name: 'Eigene Aufgabe', priority: '0' })).data;
    assert.equal((await one.patch(`/models/task/${mine.id}`, { partnerId: secret.id })).status, 400);

    // Bestehende Verweise (z. B. von jemandem mit beiden Unternehmen gesetzt) zeigen keinen fremden Namen,
    // bleiben aber erhalten, wenn andere Felder geändert werden
    assert.equal((await admin.patch(`/models/task/${mine.id}`, { partnerId: secret.id, assigneeIds: [emp.id] })).status, 200);
    const seen = (await one.get(`/models/task/${mine.id}`)).data;
    assert.equal(seen.partnerId, secret.id);
    assert.equal(seen._display.partnerId, `#${secret.id}`);
    assert.deepEqual(seen._display.assigneeIds, [{ id: emp.id, name: `#${emp.id}` }]);
    const listed = (await one.get(`/models/task?f.id=${mine.id}&include=assigneeIds`)).data.items[0];
    assert.equal(listed._display.partnerId, `#${secret.id}`);
    assert.deepEqual(listed._display.assigneeIds, [{ id: emp.id, name: `#${emp.id}` }]);
    assert.ok(!JSON.stringify((await one.get(`/models/task/${mine.id}/history`)).data).includes('Geheim'), 'Namen im Verlauf');
    const kept = await one.patch(`/models/task/${mine.id}`, { name: 'Umbenannt', partnerId: secret.id, assigneeIds: [emp.id] });
    assert.equal(kept.status, 200, JSON.stringify(kept.data));

    // Wer beide Unternehmen hat, darf weiter verweisen – auch wenn die Oberfläche gerade nur eines zeigt
    const cross = await in1('POST', '/models/task', { name: 'Quer', priority: '0', partnerId: secret.id });
    assert.equal(cross.status, 201, JSON.stringify(cross.data));
    assert.equal(cross.data._display.partnerId, 'Geheimkunde Zwei');
  });

  test('Ereignisse: nur zu Datensätzen, die man auch in der Liste sähe (Audit S5)', async () => {
    const start = (await admin.get('/events')).data.cursor;
    // Fassung eines QM-Dokuments des zweiten Unternehmens (Ereignis ohne eigenes Unternehmen, Unternehmen über das Dokument)
    const type = (await admin.get('/models/qm_doc_type?limit=1')).data.items[0];
    const doc = (await in2('POST', '/models/qm_document', { title: 'Geheimes Verfahren', typeId: type.id })).data;
    assert.ok(doc.id, JSON.stringify(doc));
    // Ticket in einem Team, dem der Leser nicht angehört, und eines ohne Team – danach das Team-Ticket gelöscht
    const team = (await admin.post('/models/ticket_team', { name: 'Geschlossenes Team (S5)', internal: true })).data;
    assert.ok(team.id, JSON.stringify(team));
    const hidden = (await admin.post('/models/ticket', { name: 'Team-Ticket S5', teamId: team.id, requesterId: 1, priority: '1', channel: 'phone' })).data;
    const open = (await admin.post('/models/ticket', { name: 'Offenes Ticket S5', requesterId: 1, priority: '1', channel: 'phone' })).data;
    assert.ok(hidden.id && open.id, JSON.stringify([hidden, open]));
    const c = new pg.Client(DB);
    await c.connect();
    await c.query('DELETE FROM tickets WHERE id = $1', [hidden.id]);
    await c.end();

    const role = (await admin.post('/models/role', { name: 'Ereignisse lesen (S5)', permissions: ['ticket.read', 'qm_doc_version.read', 'qm_doc_version.write', 'qm_document.read'] })).data;
    assert.equal((await admin.post('/models/user', { name: 'Ereignis Eins', login: 'ereignis.eins@example.com', password: 'ereignis-eins-1234', companyId: 1, roleIds: [role.id] })).status, 201);
    const one = await login('ereignis.eins@example.com', 'ereignis-eins-1234');
    const feed = async (who, models) => {
      const r = await who.get(`/events?after=${start}&models=${models}&limit=500`);
      assert.equal(r.status, 200, JSON.stringify(r.data));
      return r.data.events;
    };

    const tickets = await feed(one, 'ticket');
    assert.ok(tickets.some((e) => e.recordId === open.id), 'Ticket ohne Team sichtbar');
    assert.ok(!tickets.some((e) => e.recordId === hidden.id), 'Ticket eines fremden Teams – auch das Löschen – unsichtbar');
    assert.deepEqual((await feed(admin, 'ticket')).filter((e) => e.recordId === hidden.id).map((e) => e.op), ['created', 'deleted']);

    assert.ok(!(await feed(one, 'qm_doc_version')).some((e) => e.data.documentId === doc.id), 'Fassung eines fremden Unternehmens');
    const own = await callAs('GET', `/events?after=${start}&models=qm_doc_version&limit=500`, null, { 'x-kraken-company': String(c2), 'x-kraken-companies': String(c2) });
    assert.ok(own.data.events.some((e) => e.data.documentId === doc.id), 'im eigenen Unternehmen sichtbar');
    const narrowed = await callAs('GET', `/events?after=${start}&models=qm_doc_version&limit=500`, null, { 'x-kraken-company': '1', 'x-kraken-companies': '1' });
    assert.ok(!narrowed.data.events.some((e) => e.data.documentId === doc.id), 'Auswahl der Unternehmen gilt auch hier');
    // aufräumen: spätere Tests zählen Teams und Tickets
    const db = new pg.Client(DB);
    await db.connect();
    await db.query('DELETE FROM tickets WHERE id = $1', [open.id]);
    await db.query('DELETE FROM ticket_teams WHERE id = $1', [team.id]);
    await db.end();
  });

  test('Ereignisse: alte Daten, die nicht mehr zum Spaltentyp passen, legen den Abruf nicht lahm', async () => {
    const start = (await admin.get('/events')).data.cursor;
    const role = (await admin.post('/models/role', { name: 'Ereignisse lesen (alte Daten)', permissions: ['ticket.read'] })).data;
    assert.equal((await admin.post('/models/user', { name: 'Ereignis Zwei', login: 'ereignis.zwei@example.com', password: 'ereignis-zwei-1234', companyId: 1, roleIds: [role.id] })).status, 201);
    const two = await login('ereignis.zwei@example.com', 'ereignis-zwei-1234');
    // wie nach einer Migration, die den Typ einer Spalte ändert: der gespeicherte Wert lässt sich nicht mehr umwandeln
    const db = new pg.Client(DB);
    await db.connect();
    await db.query(`INSERT INTO events (model, record_id, op, data, company_id) VALUES ('ticket', 999999, 'updated', '{"id": 999999, "team_id": "kein Team", "company_id": 1}', 1)`);
    const t = (await admin.post('/models/ticket', { name: 'Ticket nach altem Ereignis', requesterId: 1, priority: '1', channel: 'phone' })).data;
    assert.ok(t.id, JSON.stringify(t));
    const r = await two.get(`/events?after=${start}&models=ticket&limit=500`);
    // aufräumen: spätere Tests zählen Tickets
    await db.query('DELETE FROM tickets WHERE id = $1', [t.id]);
    await db.query(`DELETE FROM events WHERE model = 'ticket' AND record_id = 999999`);
    await db.end();
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.ok(r.data.events.some((e) => e.recordId === t.id), 'neue Ereignisse kommen weiter an');
    assert.ok(!r.data.events.some((e) => e.recordId === 999999), 'das unlesbare bleibt verborgen');
  });
});

describe('Lagerplätze, Scannen und Inventur', () => {
  let main, site, invLoc, regal, fach1, fach2, muffe, rohr, lager, monteur, vehicleLoc;
  const act = (who, model, id, key, body = {}) => who.post(`/models/${model}/${id}/actions/${key}`, body);
  const qty = async (product, location) => {
    const r = (await admin.get(`/models/stock_quant?f.productId=${product}&f.locationId=${location}`)).data.items[0];
    return r ? Number(r.quantity) : 0;
  };
  const book = async (productId, quantity, from, to) => {
    const m = (await admin.post('/models/stock_move', { reference: 'Test', productId, quantity, fromLocationId: from, toLocationId: to })).data;
    const r = await act(admin, 'stock_move', m.id, 'book');
    assert.equal(r.status, 200, JSON.stringify(r.data));
  };

  before(async () => {
    const locs = (await admin.get('/models/stock_location?limit=200')).data.items;
    main = locs.find((l) => l.code === 'LAGER');
    site = locs.find((l) => l.kind === 'site').id;
    invLoc = locs.find((l) => l.kind === 'inventory').id;
    const stk = (await admin.get('/models/uom?limit=50')).data.items.find((u) => u.symbol === 'Stk').id;
    muffe = (await admin.post('/models/product', { name: 'E-Muffe da40', defaultCode: 'EM40', barcode: '4012345678901', type: 'storable', uomId: stk, costPrice: '3' })).data.id;
    rohr = (await admin.post('/models/product', { name: 'Schutzrohr DN 50', defaultCode: 'SR50', type: 'storable', uomId: stk, costPrice: '1' })).data.id;
    const roles = (await admin.get('/models/role?limit=50')).data.items;
    const role = (n) => roles.find((r) => r.name === n).id;
    await admin.post('/models/user', { name: 'Lara Lager', login: 'lara@example.com', password: 'lager-1234', companyId: 1, roleIds: [role('Lager')] });
    await admin.post('/models/user', { name: 'Tom Monteur', login: 'tom@example.com', password: 'monteur-123', companyId: 1, roleIds: [role('Monteur')] });
    lager = await login('lara@example.com', 'lager-1234');
    monteur = await login('tom@example.com', 'monteur-123');
    const v = (await admin.post('/models/vehicle', { name: 'Scan-Bus', type: 'van', licensePlate: 'E-SC 77' })).data.id;
    vehicleLoc = (await admin.get(`/models/stock_location?f.vehicleId=${v}`)).data.items[0].id;
  });

  test('Lager › Regal › Fach: Pfad, Etikett-Code, Art vom Lager, keine Kreise', async () => {
    regal = (await lager.post('/models/stock_location', { name: 'Regal R', parentId: main.id })).data;
    assert.equal(regal.kind, 'internal');
    assert.equal(regal.completeName, `${main.name} / Regal R`);
    assert.match(regal.barcode, /^LP-\d{5}$/);
    fach1 = (await lager.post('/models/stock_location', { name: 'Fach R-01', parentId: regal.id })).data;
    fach2 = (await lager.post('/models/stock_location', { name: 'Fach R-02', parentId: regal.id, barcode: 'R-02' })).data;
    assert.equal(fach1.completeName, `${main.name} / Regal R / Fach R-01`);
    assert.equal(fach2.barcode, 'R-02');
    // Umbenennen zieht den Pfad aller Plätze darunter nach
    await lager.patch(`/models/stock_location/${regal.id}`, { name: 'Regal Rohre' });
    assert.equal((await lager.get(`/models/stock_location/${fach1.id}`)).data.completeName, `${main.name} / Regal Rohre / Fach R-01`);
    const cycle = await lager.patch(`/models/stock_location/${main.id}`, { parentId: fach1.id });
    assert.equal(cycle.status, 400);
    assert.ok(cycle.data.fields.parentId);
    const wrongKind = await lager.post('/models/stock_location', { name: 'Ausschuss-Fach', parentId: regal.id, kind: 'scrap' });
    assert.equal(wrongKind.status, 400);
    assert.ok(wrongKind.data.fields.kind);
  });

  test('Bestand im Fach zählt zum Lager; Etiketten als PDF', async () => {
    await book(muffe, '40', invLoc, fach1.id);
    await book(muffe, '10', invLoc, main.id);
    const quants = (await lager.get(`/models/stock_quant?f.warehouseId=${main.id}&f.productId=${muffe}`)).data.items;
    assert.equal(quants.reduce((s, q) => s + Number(q.quantity), 0), 50);
    assert.ok(quants.every((q) => q.warehouseId === main.id));
    const r = await act(lager, 'stock_location', regal.id, 'labels', { withChildren: true, skip: 2 });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /^3 Etiketten/);
    const pdf = await fetch(`${BASE}/attachments/${r.data.download}`, { headers: { authorization: `Bearer ${(await call(null, 'POST', '/auth/login', { login: 'lara@example.com', password: 'lager-1234' })).data.token}` } });
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 4).toString(), '%PDF');
    const p = await act(admin, 'product', rohr, 'labels', { count: 5 });
    assert.match(p.data.message, /^5 Etiketten/);
  });

  test('Scannen löst Etikett, Barcode, Artikelnummer und Kennzeichen auf', async () => {
    let s = await monteur.get(`/scan?code=${fach1.barcode.toLowerCase()}`);
    assert.equal(s.status, 200, JSON.stringify(s.data));
    assert.equal(s.data.model, 'stock_location');
    assert.equal(s.data.id, fach1.id);
    assert.deepEqual(s.data.stock.map((x) => [x.productId, Number(x.quantity)]), [[muffe, 40]]);
    s = await monteur.get('/scan?code=4012345678901');
    assert.equal(s.data.model, 'product');
    assert.equal(s.data.stock.length, 2);
    assert.equal((await monteur.get('/scan?code=sr50')).data.id, rohr);
    s = await monteur.get(`/scan?code=${encodeURIComponent('esc-77')}`);
    assert.equal(s.data.id, vehicleLoc);
    // Regal zeigt den Bestand aller Fächer
    assert.equal((await monteur.get(`/scan?code=${regal.barcode}`)).data.stock.length, 1);
    const none = await monteur.get('/scan?code=GIBTSNICHT');
    assert.equal(none.status, 404);
    assert.match(none.data.message, /nichts gefunden/);
  });

  test('Entnahme per Scan bucht in einem Schritt; Bestand und Rechte werden geprüft', async () => {
    const ok = await monteur.post('/scan/move', { productId: muffe, quantity: '12,5', fromLocationId: fach1.id, toLocationId: vehicleLoc, reference: 'Umlagerung (Scan)' });
    assert.equal(ok.status, 201, JSON.stringify(ok.data));
    assert.equal(await qty(muffe, fach1.id), 27.5);
    assert.equal(await qty(muffe, vehicleLoc), 12.5);
    const mv = (await admin.get(`/models/stock_move/${ok.data.id}`)).data;
    assert.equal(mv.state, 'done');
    assert.equal(mv.reference, 'Umlagerung (Scan)');
    const tooMuch = await monteur.post('/scan/move', { productId: muffe, quantity: '100', fromLocationId: vehicleLoc, toLocationId: site });
    assert.equal(tooMuch.status, 400);
    assert.match(tooMuch.data.message, /Nicht genug Bestand/);
    assert.equal((await monteur.post('/scan/move', { productId: muffe, quantity: '1', fromLocationId: site, toLocationId: site })).status, 400);
    assert.ok((await monteur.post('/scan/move', { productId: muffe, quantity: 'viel', fromLocationId: vehicleLoc, toLocationId: site })).data.fields.quantity);
    // Zählen darf der Monteur nicht
    assert.equal((await monteur.post('/scan/count', { inventoryId: 1, locationId: fach1.id, productId: muffe, countedQty: '1' })).status, 403);
  });

  test('Anforderung kommissioniert aus den Fächern des Quelllagers', async () => {
    const r = (await admin.post('/models/material_request', { name: 'Aus dem Fach', locationId: vehicleLoc, sourceLocationId: main.id })).data;
    await admin.post('/models/material_request_line', { requestId: r.id, productId: muffe, quantity: '30' });
    let line = (await admin.get(`/models/material_request_line?f.requestId=${r.id}`)).data.items[0];
    assert.equal((await act(admin, 'material_request', r.id, 'submit')).status, 200);
    line = (await admin.get(`/models/material_request_line/${line.id}`)).data;
    assert.equal(line.deliveryState, 'in_stock');
    const p = await act(admin, 'material_request', r.id, 'procure');
    assert.equal(p.status, 200, JSON.stringify(p.data));
    const moves = (await admin.get(`/models/stock_move?f.requestLineId=${line.id}`)).data.items;
    // erst das volle Fach (27,5), den Rest aus dem Lager selbst
    assert.deepEqual(moves.map((m) => [m.fromLocationId, Number(m.quantity)]).sort((a, b) => b[1] - a[1]), [[fach1.id, 27.5], [main.id, 2.5]]);
    assert.equal((await admin.get(`/models/material_request_line/${line.id}`)).data.deliveryState, 'ready');
    for (const m of moves) await act(admin, 'stock_move', m.id, 'discard');
  });

  test('Inventur: Zählliste aus dem Bereich, Zählen per Scan, Differenzen buchen, danach gesperrt', async () => {
    await book(rohr, '8', invLoc, fach2.id);
    const inv = (await lager.post('/models/stock_inventory', { name: 'Regal Rohre', locationId: regal.id })).data;
    assert.match(inv.number, /^INV-\d{5}$/);
    // vor dem Start wird nicht gezählt
    assert.equal((await lager.post('/scan/count', { inventoryId: inv.id, locationId: fach1.id, productId: muffe, countedQty: '1' })).status, 409);
    const s = await act(lager, 'stock_inventory', inv.id, 'start');
    assert.match(s.data.message, /2 Positionen/);
    let lines = (await lager.get(`/models/stock_inventory_line?f.inventoryId=${inv.id}`)).data.items;
    assert.deepEqual(lines.map((l) => [l.locationId, l.productId, Number(l.expectedQty)]).sort((a, b) => a[0] - b[0]), [[fach1.id, muffe, 27.5], [fach2.id, rohr, 8]]);
    // gezählt: im Fach 1 nur 25 Muffen, in Fach 2 ein Fund, der nicht in der Liste stand; Fach 2 Rohre nicht gezählt
    const c1 = await lager.post('/scan/count', { inventoryId: inv.id, locationId: fach1.id, productId: muffe, countedQty: '24' });
    assert.equal(c1.status, 200, JSON.stringify(c1.data));
    await lager.post('/scan/count', { inventoryId: inv.id, locationId: fach1.id, productId: muffe, countedQty: '25' });
    const found = await lager.post('/scan/count', { inventoryId: inv.id, locationId: fach2.id, productId: muffe, countedQty: '3' });
    assert.equal(found.data.expectedQty, '0.000');
    assert.equal(found.data.difference, '3.000');
    // Plätze außerhalb des Bereichs werden abgelehnt
    assert.equal((await lager.post('/scan/count', { inventoryId: inv.id, locationId: vehicleLoc, productId: muffe, countedQty: '1' })).status, 400);
    lines = (await lager.get(`/models/stock_inventory_line?f.inventoryId=${inv.id}`)).data.items;
    assert.equal(lines.length, 3);
    assert.equal(lines.find((l) => l.locationId === fach1.id)._display.countedBy, 'Lara Lager');
    const done = await act(lager, 'stock_inventory', inv.id, 'apply', { zeroUncounted: false });
    assert.equal(done.status, 200, JSON.stringify(done.data));
    assert.match(done.data.message, /2 Differenzen/);
    assert.equal(await qty(muffe, fach1.id), 25);
    assert.equal(await qty(muffe, fach2.id), 3);
    assert.equal(await qty(rohr, fach2.id), 8);
    const moves = (await admin.get(`/models/stock_move?q=${inv.number}`)).data.items;
    assert.ok(moves.every((m) => m.state === 'done' && (m.fromLocationId === invLoc || m.toLocationId === invLoc)));
    assert.equal((await lager.get(`/models/stock_inventory/${inv.id}`)).data.state, 'done');
    assert.equal((await lager.post('/scan/count', { inventoryId: inv.id, locationId: fach1.id, productId: muffe, countedQty: '1' })).status, 409);
    assert.equal((await lager.patch(`/models/stock_inventory/${inv.id}`, { name: 'anders' })).status, 409);
    assert.equal((await admin.del(`/models/stock_inventory/${inv.id}`)).status, 409);
  });
});

describe('Eingangsrechnungen', () => {
  let supplier, rohr, armatur, po, petra, felix, lines, cat;
  const act = (who, model, id, key, body = {}) => who.post(`/models/${model}/${id}/actions/${key}`, body);
  const bill = async (id) => (await admin.get(`/models/vendor_bill/${id}`)).data;

  before(async () => {
    await admin.patch('/models/company/1', { purchaseApprovalThreshold: '500' });
    supplier = (await admin.post('/models/partner', { name: 'Armaturen Westfalen KG', isCompany: true, isSupplier: true, paymentTermDays: 14 })).data;
    assert.ok(supplier.creditorNumber);
    const uoms = (await admin.get('/models/uom?limit=50')).data.items;
    cat = (await admin.post('/models/product_category', { name: 'Armaturen (Test)', expenseAccount: '3410' })).data.id;
    rohr = (await admin.post('/models/product', { name: 'Schutzrohr DN 110', type: 'storable', uomId: uoms.find((u) => u.symbol === 'm').id, costPrice: '2.50' })).data.id;
    armatur = (await admin.post('/models/product', { name: 'Hausanschlussarmatur', type: 'storable', categoryId: cat, uomId: uoms.find((u) => u.symbol === 'Stk').id, costPrice: '180' })).data.id;
    const roles = (await admin.get('/models/role?limit=50')).data.items;
    const role = (n) => roles.find((r) => r.name === n).id;
    await admin.post('/models/user', { name: 'Petra Prüfung', login: 'petra@example.com', password: 'einkauf-123', companyId: 1, roleIds: [role('Einkauf')], approvalLimit: '5000' });
    await admin.post('/models/user', { name: 'Felix Faktura', login: 'felix@example.com', password: 'faktura-123', companyId: 1, roleIds: [role('Faktura')] });
    petra = await login('petra@example.com', 'einkauf-123');
    felix = await login('felix@example.com', 'faktura-123');
    // Bestellung (430 € netto, unter der Freigabeschwelle), bestellt, teilweise geliefert
    po = (await petra.post('/models/purchase_order', { partnerId: supplier.id })).data;
    await petra.post('/models/purchase_order_line', { orderId: po.id, productId: rohr, quantity: '100', unitPrice: '2.50' });
    await petra.post('/models/purchase_order_line', { orderId: po.id, productId: armatur, quantity: '1', unitPrice: '180' });
    assert.equal((await act(petra, 'purchase_order', po.id, 'submit')).data.record.state, 'approved');
    assert.equal((await act(petra, 'purchase_order', po.id, 'send')).status, 200);
    lines = (await petra.get(`/models/purchase_order_line?f.orderId=${po.id}`)).data.items;
    await petra.patch(`/models/purchase_order_line/${lines.find((l) => l.productId === rohr).id}`, { receiveNow: '60' });
    await petra.patch(`/models/purchase_order_line/${lines.find((l) => l.productId === armatur).id}`, { receiveNow: '1' });
    assert.equal((await act(petra, 'purchase_order', po.id, 'receive', { mode: 'marked' })).status, 200);
  });

  test('Rechnung aus der Bestellung: nur Geliefertes, Fälligkeit, Konto aus der Kategorie, Betrag', async () => {
    const r = await act(felix, 'purchase_order', po.id, 'bill', { vendorRef: 'AW-2026-0815', invoiceDate: '2026-11-02' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /^ER-\d{5} erfasst – 2 Positionen/);
    const b = await bill(r.data.open.id);
    assert.equal(b.state, 'draft');
    assert.equal(b.dueDate, '2026-11-16', 'Zahlungsziel 14 Tage');
    assert.equal(b.amountUntaxed, '330.00'); // 60 m × 2,50 + 1 × 180
    assert.equal(b.amountTax, '62.70');
    assert.equal(b.amountTotal, '392.70');
    assert.equal(b.matchState, 'ok');
    const bl = (await felix.get(`/models/vendor_bill_line?f.billId=${b.id}`)).data.items;
    assert.equal(bl.find((l) => l.productId === armatur).account, '3410');
    assert.equal(bl.find((l) => l.productId === rohr).account, null);
    const o = (await admin.get(`/models/purchase_order/${po.id}`)).data;
    assert.equal(o.billState, 'partial');
    assert.equal((await admin.get(`/models/purchase_order_line/${lines.find((l) => l.productId === rohr).id}`)).data.qtyBilled, '60.000');
  });

  test('Doppelt erfasst wird erkannt', async () => {
    const dup = await felix.post('/models/vendor_bill', { partnerId: supplier.id, vendorRef: ' aw-2026-0815 ', invoiceDate: '2026-11-02' });
    assert.equal(dup.status, 409);
    assert.match(dup.data.message, /schon als ER-\d{5} erfasst/);
    assert.ok(dup.data.fields.vendorRef);
  });

  test('Abweichung: mehr berechnet als geliefert und anderer Preis – Freigabe nur mit Begründung', async () => {
    const b = (await felix.get(`/models/vendor_bill?f.purchaseOrderId=${po.id}`)).data.items[0];
    const bl = (await felix.get(`/models/vendor_bill_line?f.billId=${b.id}`)).data.items;
    const rl = bl.find((l) => l.productId === rohr);
    assert.equal((await felix.patch(`/models/vendor_bill_line/${rl.id}`, { quantity: '80', unitPrice: '2.60' })).status, 200);
    await felix.post('/models/vendor_bill_line', { billId: b.id, description: 'Frachtpauschale', quantity: '1', unitPrice: '25', taxRate: '19' });
    let x = await bill(b.id);
    assert.equal(x.matchState, 'deviation');
    assert.match(x.matchNotes, /insgesamt 80 m berechnet, aber erst 60 m geliefert/);
    assert.match(x.matchNotes, /Preis 2,60 € statt 2,50 € laut BE-/);
    assert.match(x.matchNotes, /„Frachtpauschale“ steht nicht in der Bestellung/);
    const no = await act(petra, 'vendor_bill', b.id, 'approve', {});
    assert.equal(no.status, 400);
    assert.ok(no.data.fields.deviationNote);
    // Rest wird geliefert → die Mengenabweichung verschwindet von selbst
    await petra.patch(`/models/purchase_order_line/${rl.purchaseLineId}`, { receiveNow: '40' });
    await act(petra, 'purchase_order', po.id, 'receive', { mode: 'marked' });
    x = await bill(b.id);
    assert.doesNotMatch(x.matchNotes, /geliefert/);
    assert.match(x.matchNotes, /Preis 2,60/);
    // Freigabe mit Begründung; über 500 € netto nicht durch die Person, die erfasst hat
    assert.equal(x.amountUntaxed, '413.00'); // 80 × 2,60 + 180 + 25
    const ok = await act(petra, 'vendor_bill', b.id, 'approve', { deviationNote: 'Preiserhöhung und Fracht laut Mail vom 30.10. vereinbart' });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    x = await bill(b.id);
    assert.equal(x.state, 'approved');
    assert.equal(x._display.approvedBy, 'Petra Prüfung');
    // gesperrt
    assert.equal((await felix.patch(`/models/vendor_bill/${b.id}`, { vendorRef: 'X' })).status, 409);
    assert.equal((await felix.post('/models/vendor_bill_line', { billId: b.id, description: 'Nachtrag', quantity: '1', unitPrice: '1' })).status, 409);
    assert.equal((await felix.del(`/models/vendor_bill/${b.id}`)).status, 409);
  });

  test('Freigabegrenze und Vier-Augen-Prinzip ab der Schwelle', async () => {
    const big = (await petra.post('/models/vendor_bill', { partnerId: supplier.id, vendorRef: 'AW-2026-0900', invoiceDate: '2026-11-03' })).data;
    await petra.post('/models/vendor_bill_line', { billId: big.id, description: 'Montagematerial', quantity: '1', unitPrice: '800' });
    assert.equal((await bill(big.id)).matchState, 'none');
    let r = await act(petra, 'vendor_bill', big.id, 'approve', {});
    assert.equal(r.status, 400);
    assert.match(r.data.message, /Vier-Augen/);
    r = await act(felix, 'vendor_bill', big.id, 'approve', {});
    assert.equal(r.status, 400);
    assert.match(r.data.message, /Freigabegrenze/);
    r = await act(admin, 'vendor_bill', big.id, 'approve', {});
    assert.equal(r.status, 200, JSON.stringify(r.data));
    // bezahlt und zurück
    assert.equal((await act(felix, 'vendor_bill', big.id, 'pay', { paidAt: '2026-11-05' })).data.record.paidAt, '2026-11-05');
    assert.equal((await act(felix, 'vendor_bill', big.id, 'unpay')).data.record.paidAt, null);
    // stornierte Rechnung gibt die Nummer frei
    const small = (await felix.post('/models/vendor_bill', { partnerId: supplier.id, vendorRef: 'AW-STORNO', invoiceDate: '2026-11-03' })).data;
    assert.equal((await act(felix, 'vendor_bill', small.id, 'cancel', { reason: 'falscher Lieferant' })).status, 200);
    assert.equal((await felix.post('/models/vendor_bill', { partnerId: supplier.id, vendorRef: 'AW-STORNO', invoiceDate: '2026-11-03' })).status, 201);
  });

  test('§ 13b ohne Umsatzsteuer; DATEV-Export mit Kreditor und Aufwandskonten', async () => {
    const sub = (await admin.post('/models/partner', { name: 'Tiefbau Sub GmbH', isCompany: true, isSupplier: true, reverseCharge: true })).data;
    const rc = (await felix.post('/models/vendor_bill', { partnerId: sub.id, vendorRef: 'TS-77', invoiceDate: '2026-11-04' })).data;
    assert.equal(rc.reverseCharge, true);
    await felix.post('/models/vendor_bill_line', { billId: rc.id, description: 'Spülbohrung 40 m', quantity: '40', unitPrice: '10' });
    let x = await bill(rc.id);
    assert.deepEqual([x.amountUntaxed, x.amountTax, x.amountTotal], ['400.00', '0.00', '400.00']);
    assert.equal((await act(petra, 'vendor_bill', rc.id, 'approve', {})).status, 200);
    const res = await felix.post('/models/vendor_bill/list-actions/datev', { from: '2026-11-01', to: '2026-11-30' });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    const raw = Buffer.from(res.data.file.base64, 'base64');
    assert.ok(raw.includes(Buffer.from([0x96])), 'Gedankenstrich als Windows-1252');
    const csv = raw.toString('latin1').replace(/\x96/g, '–');
    const rows = csv.split('\r\n');
    assert.match(rows[0], /^"EXTF";700;21;"Buchungsstapel"/);
    assert.match(rows[0], /"Eingangsrechnungen 01\.11\.2026–30\.11\.2026"/);
    const body = rows.slice(2).filter(Boolean);
    const cred = String(supplier.creditorNumber);
    assert.ok(body.some((l) => l.startsWith(`214,20;"H";"EUR";;;;${cred};3410;;0211;"AW-2026-0815";"161126"`)), body.join("\n")); // Armatur 180 € + 19 % auf ihr Kategorie-Konto
    assert.ok(body.some((l) => l.startsWith(`277,27;"H";"EUR";;;;${cred};3400;`)), "Rohr und Fracht (233 €) auf Wareneingang 19 %");
    assert.ok(body.some((l) => l.startsWith(`400,00;"H";"EUR";;;;${sub.creditorNumber};3120;`)), '§ 13b auf Bauleistungen');
    assert.ok(!body.some((l) => l.includes('AW-STORNO')), 'Entwürfe und Stornos nicht exportiert');
    // Logikprüfung 6: nach der Übergabe nicht mehr zurück in die Prüfung (sonst hätte das Steuerbüro die alten Beträge)
    const back = await act(petra, 'vendor_bill', rc.id, 'reset');
    assert.equal(back.status, 409, JSON.stringify(back.data));
    assert.match(back.data.message, /an DATEV übergeben.*Gutschrift des Lieferanten/);
    const raw2 = await admin.post(`/models/vendor_bill/${rc.id}/actions/reset`, {});
    assert.equal(raw2.status, 409);
  });

  test('DATEV-Export: Zeilenumbrüche und Steuerzeichen in Texten teilen keine Buchungszeile', async () => {
    const odd = (await admin.post('/models/partner', { name: 'Umbruch\r\nHandel\tGmbH', isCompany: true, isSupplier: true })).data;
    assert.ok(odd.id, JSON.stringify(odd));
    const ref = 'UB-1\r\n9999,00;"S";"EUR";;;;1600;3400';
    const b = (await felix.post('/models/vendor_bill', { partnerId: odd.id, vendorRef: ref, invoiceDate: '2026-12-02' })).data;
    assert.equal(b.vendorRef, ref, 'Text bleibt in Kraken unverändert');
    await felix.post('/models/vendor_bill_line', { billId: b.id, description: 'Kleinteile', quantity: '1', unitPrice: '50' });
    assert.equal((await act(petra, 'vendor_bill', b.id, 'approve', {})).status, 200);
    const res = await felix.post('/models/vendor_bill/list-actions/datev', { from: '2026-12-01', to: '2026-12-31' });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    const csv = Buffer.from(res.data.file.base64, 'base64').toString('latin1');
    assert.doesNotMatch(csv, /\r(?!\n)|(?<!\r)\n|[\x00-\x09\x0b\x0c\x0e-\x1f]/, 'nur CRLF als Zeilenende, sonst keine Steuerzeichen');
    const body = csv.split('\r\n').slice(2).filter(Boolean);
    assert.equal(body.length, 1, body.join('\n'));
    assert.ok(body[0].startsWith(`59,50;"H";"EUR";;;;${odd.creditorNumber};`), body[0]);
    assert.ok(body[0].includes(';"UB-1 9999,00;""S"";""EUR"";;;;1600;3400";'), 'Belegfeld 1 in einer Zeile');
    assert.match(body[0], / Umbruch Handel GmbH"$/, 'Buchungstext in einer Zeile');
  });
});

/** Text eines PDFs (PDFium, wie in der API) */
async function pdfText(buf) {
  const { PDFiumLibrary } = createRequire(import.meta.url)('@hyzyla/pdfium');
  const lib = await PDFiumLibrary.init();
  const doc = await lib.loadDocument(new Uint8Array(buf));
  const text = [...Array(doc.getPageCount()).keys()].map((i) => doc.getPage(i).getText()).join('\n');
  doc.destroy();
  lib.destroy();
  return text.replace(/\s+/g, ' ');
}

describe('Rechnungseingang per E-Mail, Einlesen und Weiterberechnung', () => {
  const FIX = path.join(import.meta.dirname, 'fixtures');
  const INBOX = 'eingangsrechnungen@testfirma.example';
  let westfalen, po, poLine, project, order, mailNo = 0;
  const act = (who, model, id, key, body = {}) => who.post(`/models/${model}/${id}/actions/${key}`, body);

  /** Minimaler SMTP-Client (wie der Mailserver der Firma beim Relay) */
  function smtpSend({ from = 'rechnung@westfalen-rohr.example', to = INBOX, raw }) {
    return new Promise((resolve, reject) => {
      const sock = net.connect(SMTP_PORT, '127.0.0.1');
      const steps = [`EHLO mail.testfirma.example`, `MAIL FROM:<${from}>`, `RCPT TO:<${to}>`, 'DATA', null, 'QUIT'];
      const replies = [];
      let buf = '';
      sock.on('data', (d) => {
        buf += d.toString();
        let i;
        while ((i = buf.indexOf('\r\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (/^\d{3}-/.test(line)) continue; // Folgezeilen (EHLO)
          replies.push(line);
          const code = Number(line.slice(0, 3));
          if (code >= 400) {
            sock.end('QUIT\r\n');
            return resolve(replies);
          }
          const next = steps.shift();
          if (next === undefined) return;
          if (next === null) sock.write(raw.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..') + '\r\n.\r\n');
          else sock.write(next + '\r\n');
        }
      });
      sock.on('end', () => resolve(replies));
      sock.on('error', reject);
    });
  }
  function mime(subject, files, { messageId } = {}) {
    const b = 'grenze' + Math.random().toString(16).slice(2);
    const parts = files.map(
      (f) => `--${b}\nContent-Type: ${f.type}; name="${f.name}"\nContent-Disposition: attachment; filename="${f.name}"\nContent-Transfer-Encoding: base64\n\n${f.data.toString('base64').replace(/.{76}/g, '$&\n')}\n`,
    );
    return [
      `From: Westfalen Rohr <rechnung@westfalen-rohr.example>`,
      `To: ${INBOX}`,
      `Subject: ${subject}`,
      `Message-ID: <${messageId ?? `m${++mailNo}-${Date.now()}@westfalen-rohr.example`}>`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/mixed; boundary="${b}"`,
      '',
      `--${b}\nContent-Type: text/plain; charset=utf-8\n\nAnbei unsere Rechnung.\n`,
      ...parts,
      `--${b}--`,
    ].join('\n');
  }
  const file = (name, type, replace) => {
    let data = readFileSync(path.join(FIX, name));
    if (replace) data = Buffer.from(data.toString('utf8').replace('{{BE}}', replace));
    return { name, type, data };
  };
  async function processed(subject) {
    for (let i = 0; i < 200; i++) {
      const m = (await admin.get(`/models/inbox_message?q=${encodeURIComponent(subject)}`)).data.items[0];
      if (m && m.state !== 'new') return m;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`E-Mail „${subject}“ wurde nicht verarbeitet`);
  }
  const billOf = async (ref) => (await admin.get(`/models/vendor_bill?q=${encodeURIComponent(ref)}`)).data.items[0];

  before(async () => {
    await admin.patch('/models/company/1', { invoiceInbox: INBOX, rebillMarkup: '10' });
    westfalen = (await admin.post('/models/partner', { name: 'Westfalen Rohr & Armatur GmbH', isCompany: true, isSupplier: true, vatId: 'DE811234567', paymentTermDays: 14 })).data;
    const m = (await admin.get('/models/uom?limit=50')).data.items.find((u) => u.symbol === 'm').id;
    po = (await admin.post('/models/purchase_order', { partnerId: westfalen.id })).data;
    poLine = (await admin.post('/models/purchase_order_line', { orderId: po.id, description: 'PE-Rohr da32 gelb', quantity: '100', unitPrice: '2.50', uomId: m })).data;
    await act(admin, 'purchase_order', po.id, 'submit');
    await act(admin, 'purchase_order', po.id, 'send');
    await admin.patch(`/models/purchase_order_line/${poLine.id}`, { receiveNow: '60' });
    await act(admin, 'purchase_order', po.id, 'receive', { mode: 'marked' });
    // Kunde, Projekt und Auftrag für die Weiterberechnung
    const customer = (await admin.post('/models/partner', { name: 'Stadtwerke Musterhausen', isCompany: true, isCustomer: true, street: 'Markt 1', zip: '59174', city: 'Kamen' })).data;
    project = (await admin.post('/models/project', { name: 'HA-Programm Kamen', partnerId: customer.id, state: 'active' })).data;
    order = (await admin.post('/models/sale_order', { name: 'HA Kamen', partnerId: customer.id, projectId: project.id, billingMethod: 'ordered' })).data;
    await admin.post('/models/sale_order_line', { orderId: order.id, description: 'Hausanschluss Gas', quantity: '1', unitPrice: '1500' });
    assert.equal((await act(admin, 'sale_order', order.id, 'confirm')).status, 200);
  });

  test('SMTP: nur die Rechnungsadresse wird angenommen', async () => {
    const r = await smtpSend({ to: 'chef@testfirma.example', raw: mime('falsch', []) });
    assert.match(r.at(-1), /^550 .*Unbekannter Empfänger/);
  });

  test('XRechnung per E-Mail: Lieferant über USt-IdNr., Bestellung, Positionen, Abgleich', async () => {
    const r = await smtpSend({ raw: mime('Rechnung WRA-2026-4800', [file('xrechnung-cii.xml', 'application/xml', po.number)]) });
    assert.match(r.find((l) => l.startsWith('250 Gespeichert')) ?? '', /Gespeichert/, r.join('\n'));
    const msg = await processed('WRA-2026-4800');
    assert.equal(msg.state, 'done', msg.note);
    const b = await billOf('WRA-2026-4800');
    assert.equal(b.partnerId, westfalen.id);
    assert.equal(b.purchaseOrderId, po.id);
    assert.equal(b.source, 'email');
    assert.equal(b.invoiceDate, '2026-11-04');
    assert.equal(b.dueDate, '2026-11-18');
    assert.deepEqual([b.amountUntaxed, b.amountTotal, b.documentTotal], ['170.00', '202.30', '202.30']);
    const full = (await admin.get(`/models/vendor_bill/${b.id}`)).data;
    assert.match(full.intakeNotes, /E-Rechnung \(XRechnung\)/);
    assert.match(full.intakeNotes, /erkannt über USt-IdNr\./);
    assert.equal(full.matchState, 'deviation');
    assert.match(full.matchNotes, /„Frachtpauschale“ steht nicht in der Bestellung/);
    assert.doesNotMatch(full.matchNotes, /Summe laut Beleg/);
    const lines = (await admin.get(`/models/vendor_bill_line?f.billId=${b.id}`)).data.items;
    assert.equal(lines.find((l) => l.description === 'PE-Rohr da32 gelb').purchaseLineId, poLine.id);
    const files = (await admin.get(`/models/vendor_bill/${b.id}/attachments`)).data;
    assert.equal(files[0].name, 'xrechnung-cii.xml');
    // lesbare Ansicht der XRechnung als PDF
    const token = (await call(null, 'POST', '/auth/login', { login: 'admin@example.com', password: 'test-admin-1' })).data.token;
    const view = await fetch(`${BASE}/attachments/${files[0].id}/view`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(view.status, 200);
    assert.equal(view.headers.get('content-type'), 'application/pdf');
    assert.match(view.headers.get('content-disposition'), /xrechnung-cii-Ansicht\.pdf/);
    const viewText = await pdfText(Buffer.from(await view.arrayBuffer()));
    for (const want of ['Rechnung WRA-2026-4800', 'Westfalen Rohr & Armatur GmbH', 'Industriestraße 40', 'Sabine Brandt', 'Frachtpauschale', '60 m', '202,30 €', 'DORTDE33XXX', 'Zahlbar innerhalb von 14 Tagen', 'Lieferung frei Baustelle', 'Rechtlich maßgeblich ist die XML-Datei']) {
      assert.ok(viewText.includes(want), `„${want}“ fehlt in der Ansicht:\n${viewText}`);
    }
    // Original-E-Mail bleibt als .eml am Posteingang
    assert.equal((await admin.get(`/models/inbox_message/${msg.id}/attachments`)).data[0].name, 'original.eml');
  });

  test('Gescanntes PDF: Texterkennung findet Nummer, Datum, Summen und Lieferant', async () => {
    await smtpSend({ raw: mime('Scan 4799', [file('rechnung-scan.pdf', 'application/pdf')]) });
    const msg = await processed('Scan 4799');
    assert.equal(msg.state, 'done', msg.note);
    const b = await billOf('WRA-2026-4799');
    assert.ok(b, msg.note);
    const full = (await admin.get(`/models/vendor_bill/${b.id}`)).data;
    assert.match(full.intakeNotes, /Texterkennung \(Scan\/Foto\), Sicherheit \d+ %/);
    assert.equal(full.partnerId, westfalen.id);
    assert.equal(full.invoiceDate, '2026-11-04');
    assert.equal(full.dueDate, '2026-11-18', 'zahlbar innerhalb von 14 Tagen');
    assert.deepEqual([full.amountUntaxed, full.amountTotal, full.documentTotal], ['100.00', '119.00', '119.00']);
    assert.equal(full.matchState, 'none');
  });

  test('Doppelt: gleiche E-Mail, gleicher Beleg, schon erfasste Rechnungsnummer', async () => {
    const raw = mime('Doppelt 1', [file('rechnung-text.pdf', 'application/pdf')], { messageId: 'fest-1@westfalen-rohr.example' });
    await smtpSend({ raw });
    const first = await processed('Doppelt 1');
    assert.match(first.note, /ER-\d{5} angelegt/);
    const again = await smtpSend({ raw });
    assert.ok(again.some((l) => /^250 Schon erhalten/.test(l)), again.join('\n'));
    await smtpSend({ raw: mime('Doppelt 2', [file('rechnung-text.pdf', 'application/pdf')]) });
    assert.match((await processed('Doppelt 2')).note, /derselbe Beleg ist schon erfasst/);
    assert.equal((await admin.get('/models/vendor_bill?q=WRA-2026-4711')).data.items.length, 1);
    await smtpSend({ raw: mime('Ohne Anhang', []) });
    assert.equal((await processed('Ohne Anhang')).state, 'ignored');
  });

  test('Unlesbare oder präparierte Anhänge bringen den Server nicht zum Absturz; Versuche werden gezählt', async () => {
    const { PNG } = createRequire(import.meta.url)('pngjs');
    const { zlib } = { zlib: createRequire(import.meta.url)('node:zlib') };
    // 1) gültiger PNG-Kopf, beschädigte Daten: erreicht die Texterkennung (früher: nicht abgefangener Fehler beendete den ganzen Server)
    const noise = new PNG({ width: 150, height: 150 });
    // Rauschen, das sich nicht zusammendrücken lässt (xorshift, immer dieselbe Folge)
    let x = 123456789;
    for (let i = 0; i < noise.data.length; i++) {
      x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
      noise.data[i] = x & 0xff;
    }
    const corrupt = Buffer.from(PNG.sync.write(noise));
    corrupt.fill(0x41, 60, corrupt.length - 20);
    assert.ok(corrupt.length > 30_000, 'groß genug, um nicht als Signatur-Bild übergangen zu werden');
    // 2) beliebige Bytes als „Foto“
    const garbage = Buffer.from('kein Bild '.repeat(5000));
    // 3) PNG, das 40 000 × 40 000 Pixel ankündigt (winzige Datei, Dekompressionsbombe)
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(40000, 0);
    ihdr.writeUInt32BE(40000, 4);
    ihdr[8] = 8;
    const chunk = (type, data) => {
      const b = Buffer.alloc(12 + data.length);
      b.writeUInt32BE(data.length, 0);
      b.write(type, 4, 'latin1');
      data.copy(b, 8);
      b.writeUInt32BE(zlib.crc32(Buffer.concat([Buffer.from(type, 'latin1'), data])) >>> 0, 8 + data.length);
      return b;
    };
    const bomb = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.alloc(200_000), { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
    const padded = Buffer.concat([bomb, Buffer.alloc(40_000)]);
    const raw = mime('Kaputte Anhänge', [
      { name: 'scan.png', type: 'image/png', data: corrupt },
      { name: 'foto.jpg', type: 'image/jpeg', data: garbage },
      { name: 'riesig.png', type: 'image/png', data: padded },
    ]);
    await smtpSend({ raw });
    const m = await processed('Kaputte Anhänge');
    assert.equal(m.state, 'error', m.note);
    assert.match(m.note, /Fehler/);
    assert.match(m.note, /nicht erkannt|zu groß|nicht lesbar|read image/i);
    const db = new pg.Client(DB);
    await db.connect();
    const attempts = async () => Number((await db.query('SELECT attempts FROM inbox_messages WHERE id = $1', [m.id])).rows[0].attempts);
    assert.equal(await attempts(), 1, 'der Versuch wird einmal gezählt (vor der Verarbeitung), nicht doppelt');
    // der Server lebt und verarbeitet weiter: normale Rechnung danach
    assert.equal((await admin.get('/models/partner?limit=1')).status, 200);
    await smtpSend({ raw: mime('Nach dem Absturzversuch', [file('rechnung-text.pdf', 'application/pdf')]) });
    assert.equal((await processed('Nach dem Absturzversuch')).state, 'done');
    // erneut verarbeiten zählt als weiterer Versuch
    const again = await admin.post('/inbox/messages/reprocess', { id: m.id });
    assert.equal(again.status, 201, JSON.stringify(again.data));
    assert.equal(await attempts(), 2);
    await db.end();
  });

  test('Über die API (z. B. Node-RED/IMAP): UBL mit § 13b, unbekannter Lieferant bis zur Freigabe nachtragen', async () => {
    const raw = mime('HB 0412', [file('xrechnung-ubl.xml', 'application/xml')]).replace(/\r?\n/g, '\r\n');
    const r = await admin.post('/inbox/messages?wait=1', { raw: Buffer.from(raw).toString('base64') });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.state, 'done', r.data.note);
    const b = (await admin.get(`/models/vendor_bill/${(await billOf('HB-2026-0412')).id}`)).data;
    assert.equal(b.partnerId, null);
    assert.match(b.intakeNotes, /„HB Bohrtechnik GmbH“ ist nicht als Kontakt angelegt/);
    assert.equal(b.reverseCharge, true);
    assert.deepEqual([b.amountTax, b.amountTotal, b.documentTotal], ['0.00', '1824.00', '1824.00']);
    const no = await act(admin, 'vendor_bill', b.id, 'approve', {});
    assert.equal(no.status, 400);
    assert.ok(no.data.fields.partnerId);
    const hb = (await admin.post('/models/partner', { name: 'HB Bohrtechnik GmbH', isCompany: true, isSupplier: true })).data;
    assert.equal((await admin.patch(`/models/vendor_bill/${b.id}`, { partnerId: hb.id })).status, 200);
  });

  test('Beleg einlesen: PDF an eine leere Rechnung hängen, Felder werden gefüllt', async () => {
    const b = (await admin.post('/models/vendor_bill', {})).data;
    assert.match(b.number, /^ER-\d{5}$/);
    const pdf = readFileSync(path.join(FIX, 'zugferd.pdf'));
    await admin.post(`/models/vendor_bill/${b.id}/attachments`, { name: 'zugferd.pdf', mimeType: 'application/pdf', data: pdf.toString('base64') });
    const r = await act(admin, 'vendor_bill', b.id, 'read');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const full = (await admin.get(`/models/vendor_bill/${b.id}`)).data;
    assert.equal(full.vendorRef, 'WRA-2026-5000');
    assert.equal(full.partnerId, westfalen.id);
    assert.equal(full.source, 'upload');
    assert.match(full.intakeNotes, /ZUGFeRD/);
    assert.equal((await admin.get(`/models/vendor_bill_line?f.billId=${b.id}`)).data.items.length, 2);
    assert.equal((await admin.get(`/models/vendor_bill/${b.id}/attachments`)).data.length, 1, 'Datei nur einmal');
    // ein PDF ist keine XML-E-Rechnung → keine Ansicht nötig
    const pdfFile = (await admin.get(`/models/vendor_bill/${b.id}/attachments`)).data[0];
    assert.equal((await admin.get(`/attachments/${pdfFile.id}/view`)).status, 415);
  });

  test('Weiterberechnung: Fremdkosten mit Zuschlag in die Kundenrechnung, Storno gibt sie frei', async () => {
    const b = await billOf('HB-2026-0412');
    const [line] = (await admin.get(`/models/vendor_bill_line?f.billId=${b.id}`)).data.items;
    const noProject = await admin.patch(`/models/vendor_bill_line/${line.id}`, { rebill: true });
    assert.equal(noProject.status, 400);
    assert.ok(noProject.data.fields.projectId);
    assert.equal((await admin.patch(`/models/vendor_bill_line/${line.id}`, { rebill: true, projectId: project.id })).status, 200);
    // noch nicht freigegeben → nicht weiterberechnet
    let inv = await act(admin, 'sale_order', order.id, 'invoice', { invoiceType: 'standard', basis: 'ordered', rebill: true });
    assert.equal(inv.status, 200, JSON.stringify(inv.data));
    let lines = (await admin.get(`/models/invoice_line?f.invoiceId=${inv.data.open.id}`)).data.items;
    assert.equal(lines.length, 1);
    await admin.del(`/models/invoice/${inv.data.open.id}`);
    // freigeben (anderer Benutzer als „Posteingang“, § 13b: netto 1824 € → über der Schwelle, Admin ohne Grenze)
    assert.equal((await act(admin, 'vendor_bill', b.id, 'approve', {})).status, 200);
    inv = await act(admin, 'sale_order', order.id, 'invoice', { invoiceType: 'standard', basis: 'ordered', rebill: true });
    assert.equal(inv.status, 200, JSON.stringify(inv.data));
    lines = (await admin.get(`/models/invoice_line?f.invoiceId=${inv.data.open.id}`)).data.items;
    const rl = lines.find((l) => l.vendorBillLineId === line.id);
    assert.ok(rl, JSON.stringify(lines));
    assert.match(rl.description, /^Spülbohrung bis da63, HA Ginsterweg 3–11 \(Fremdleistung\/Material, Beleg vom 28\.10\.2026\)$/);
    assert.deepEqual([rl.quantity, rl.unitPrice, rl.taxRate], ['48.00', '41.80', '19']);
    assert.equal((await admin.get(`/models/vendor_bill_line/${line.id}`)).data.rebillInvoiceId, inv.data.open.id);
    // nicht doppelt: weder die Kosten noch die Auftragsmengen kommen in einen zweiten Entwurf (Issue #20)
    const again = await act(admin, 'sale_order', order.id, 'invoice', { invoiceType: 'standard', basis: 'ordered', rebill: true });
    assert.equal(again.status, 409, JSON.stringify(again.data));
    assert.match(again.data.message, /schon in einem Rechnungsentwurf/);
    // nach dem Weiterberechnen gesperrt
    assert.equal((await admin.patch(`/models/vendor_bill_line/${line.id}`, { rebillMarkup: '0' })).status, 409);
    // buchen, stornieren → Kosten wieder offen
    assert.equal((await act(admin, 'invoice', inv.data.open.id, 'post')).status, 200);
    assert.equal((await act(admin, 'invoice', inv.data.open.id, 'reverse')).status, 200);
    assert.equal((await admin.get(`/models/vendor_bill_line/${line.id}`)).data.rebillInvoiceId, null);
    // eigener Zuschlag je Position
    assert.equal((await admin.patch(`/models/vendor_bill_line/${line.id}`, { rebillMarkup: '0' })).status, 200);
    inv = await act(admin, 'sale_order', order.id, 'invoice', { invoiceType: 'standard', basis: 'ordered' });
    assert.equal(inv.status, 200, JSON.stringify(inv.data));
    lines = (await admin.get(`/models/invoice_line?f.invoiceId=${inv.data.open.id}`)).data.items;
    assert.equal(lines.find((l) => l.vendorBillLineId === line.id).unitPrice, '38.00');
    // Logikprüfung 10: Handlingsfee nur auf die eigenen Positionen, nicht auf die weiterberechneten Kosten (Zuschlag auf den Zuschlag)
    // Entwurf mit weiterberechneten Kosten lässt sich löschen, die Kosten werden wieder frei
    assert.ok((await admin.del(`/models/invoice/${inv.data.open.id}`)).status < 300);
    assert.equal((await admin.get(`/models/vendor_bill_line/${line.id}`)).data.rebillInvoiceId, null);
    assert.equal((await admin.patch(`/models/sale_order/${order.id}`, { handlingFeePercent: '10' })).status, 200);
    inv = await act(admin, 'sale_order', order.id, 'invoice', { invoiceType: 'standard', basis: 'ordered' });
    assert.equal(inv.status, 200, JSON.stringify(inv.data));
    lines = (await admin.get(`/models/invoice_line?f.invoiceId=${inv.data.open.id}`)).data.items;
    const own = lines.filter((l) => l.orderLineId).reduce((s, l) => s + Number(l.subtotal), 0);
    const feeLine = lines.find((l) => /Handlingsfee/.test(l.description));
    assert.ok(feeLine && own > 0, JSON.stringify(lines));
    assert.equal(Number(feeLine.unitPrice), Math.round(own * 10) / 100, 'nur auf die Auftragspositionen');
    // Logikprüfung 11: „berechnet“ am Auftrag zählt nur die Auftragspositionen, nicht Fremdkosten und Handlingsfee
    assert.equal((await act(admin, 'invoice', inv.data.open.id, 'post')).status, 200);
    const o = (await admin.get(`/models/sale_order/${order.id}`)).data;
    assert.equal(Number(o.amountInvoiced), Math.round(own * 100) / 100);
    assert.equal((await act(admin, 'sale_order', order.id, 'cancel')).status, 409, 'berechnet → nicht stornierbar');
    await act(admin, 'invoice', inv.data.open.id, 'reverse');
    await admin.patch(`/models/sale_order/${order.id}`, { handlingFeePercent: '0' });
  });
});

describe('Zeiterfassung: Kommen/Gehen, Pausen nach ArbZG, Feiertage, Hinweise, Kiosk', () => {
  let emp, kioskEmp, terminal, monteurEmp, monteur, pgc;
  const act = (who, model, id, key, body = {}) => who.post(`/models/${model}/${id}/actions/${key}`, body);
  const add = (employeeId, from, to, note = 'Nachtrag Test') => admin.post('/models/attendance', { employeeId, checkIn: from, checkOut: to, note });
  const day = async (employeeId, d) => (await admin.get(`/models/attendance_day?f.employeeId=${employeeId}&f.day__gte=${d}&f.day__lte=${d}`)).data.items[0];

  before(async () => {
    pgc = new pg.Client(DB);
    await pgc.connect();
    await admin.patch('/models/company/1', { holidayState: 'NW', attendanceEarlyHour: 7, attendanceAutoCloseHours: 12 });
    emp = (await admin.post('/models/employee', { firstName: 'Zeit', lastName: 'Tester', weeklyHours: '40', workDays: '12345', entryDate: '2026-01-01' })).data;
    kioskEmp = (await admin.post('/models/employee', { firstName: 'Mehmet', lastName: 'Kiosk', weeklyHours: '40', badge: ' 0004 718 345 ' })).data;
    // Terminal-Benutzer mit API-Schlüssel (wie am Kiosk-Tablet)
    const roles = (await admin.get('/models/role?limit=50')).data.items;
    const role = (n) => roles.find((r) => r.name === n).id;
    const u = (await admin.post('/models/user', { name: 'Terminal Halle', login: 'terminal@example.com', password: 'terminal-123', companyId: 1, roleIds: [role('Zeiterfassung (Terminal)')] })).data;
    const key = (await act(admin, 'user', u.id, 'apiKey', { name: 'Kiosk Halle' })).data.message.match(/kr_[A-Za-z0-9_-]+/)[0];
    terminal = as(key);
    const mu = (await admin.post('/models/user', { name: 'Tim Monteur', login: 'tim@example.com', password: 'monteur-123', companyId: 1, roleIds: [role('Monteur')] })).data;
    monteurEmp = (await admin.post('/models/employee', { firstName: 'Tim', lastName: 'Monteur', weeklyHours: '40', userId: mu.id })).data;
    monteur = await login('tim@example.com', 'monteur-123');
  });
  after(() => pgc.end());

  test('Ausweisnummer wird vereinheitlicht und ist eindeutig', async () => {
    assert.equal(kioskEmp.badge, '4718345');
    const dup = await admin.post('/models/employee', { lastName: 'Doppelt', badge: '4718345' });
    assert.equal(dup.status, 409);
  });

  test('Tagesübersicht: Pausenabzug nach ArbZG (gekappt), gestempelte Pausen, Hinweise, Feiertag, Saldo', async () => {
    // Woche ab Montag, 26.10.2026 (Winterzeit, +01:00)
    for (const [a, b] of [
      ['2026-10-26T06:45:00+01:00', '2026-10-26T16:15:00+01:00'], // 9:30 gestempelt → 45 min Pause abgezogen
      ['2026-10-27T07:00:00+01:00', '2026-10-27T11:00:00+01:00'],
      ['2026-10-27T11:30:00+01:00', '2026-10-27T15:40:00+01:00'], // 30 min Pause gestempelt → nichts abziehen
      ['2026-10-28T07:00:00+01:00', '2026-10-28T13:10:00+01:00'], // 6:10 → nur 10 min abziehen
      ['2026-10-30T11:00:00+01:00', '2026-10-30T22:30:00+01:00'], // über 10 Stunden
      ['2026-10-31T07:00:00+01:00', '2026-10-31T09:00:00+01:00'], // Samstag, Ruhezeit nur 8:30
      ['2026-11-01T09:00:00+01:00', '2026-11-01T11:00:00+01:00'], // Sonntag und Allerheiligen (NRW)
    ]) {
      const r = await add(emp.id, a, b);
      assert.equal(r.status, 201, JSON.stringify(r.data));
    }
    await pgc.query(`SELECT attendance_mark_missing('2026-10-29')`);
    const mon = await day(emp.id, '2026-10-26');
    assert.deepEqual([mon.workedMinutes, mon.deductedMinutes, mon.netMinutes, mon.targetMinutes, mon.balanceMinutes], [570, 45, 525, 480, 45]);
    assert.deepEqual(mon.flags.sort(), ['break_deducted', 'early']);
    const tue = await day(emp.id, '2026-10-27');
    assert.deepEqual([tue.workedMinutes, tue.breakMinutes, tue.deductedMinutes, tue.netMinutes, tue.flags], [490, 30, 0, 490, []]);
    const wed = await day(emp.id, '2026-10-28');
    assert.deepEqual([wed.deductedMinutes, wed.netMinutes, wed.balanceMinutes], [10, 360, -120]);
    const thu = await day(emp.id, '2026-10-29');
    assert.deepEqual([thu.netMinutes, thu.balanceMinutes, thu.flags], [0, -480, ['missing']]);
    const fri = await day(emp.id, '2026-10-30');
    assert.ok(fri.flags.includes('over10h'));
    const sat = await day(emp.id, '2026-10-31');
    assert.deepEqual([sat.targetMinutes, sat.flags], [0, ['rest']]);
    const sun = await day(emp.id, '2026-11-01');
    assert.equal(sun.holiday, 'Allerheiligen');
    assert.deepEqual(sun.flags, ['sunday_holiday']);
    // Saldo: 45 + 10 − 120 − 480 + 165 + 120 + 120
    assert.equal((await admin.get(`/models/employee/${emp.id}`)).data.overtimeMinutes, -140);
  });

  test('Regeln: keine Überschneidung, Begründung bei Nachträgen, nichts in der Zukunft, höchstens 16 Stunden', async () => {
    const overlap = await add(emp.id, '2026-10-26T10:00:00+01:00', '2026-10-26T11:00:00+01:00');
    assert.equal(overlap.status, 409);
    assert.match(overlap.data.message, /überschneiden/);
    const noNote = await admin.post('/models/attendance', { employeeId: emp.id, checkIn: '2026-10-20T07:00:00+02:00', checkOut: '2026-10-20T15:00:00+02:00' });
    assert.equal(noNote.status, 400);
    assert.ok(noNote.data.fields.note);
    const future = await add(emp.id, new Date(Date.now() + 3600_000).toISOString(), null);
    assert.equal(future.status, 400);
    assert.equal((await add(emp.id, '2026-10-21T05:00:00+02:00', '2026-10-21T22:00:00+02:00')).status, 400);
    // Korrektur verlangt Begründung und rechnet den Tag neu
    const row = (await admin.get(`/models/attendance?f.employeeId=${emp.id}&f.checkIn__gte=2026-10-28T00:00:00Z&f.checkIn__lt=2026-10-29T00:00:00Z`)).data.items[0];
    assert.equal((await admin.patch(`/models/attendance/${row.id}`, { checkOut: '2026-10-28T15:00:00+01:00' })).status, 400);
    assert.equal((await admin.patch(`/models/attendance/${row.id}`, { checkOut: '2026-10-28T15:30:00+01:00', note: 'Gehen vergessen, laut Bautagesbericht' })).status, 200);
    assert.equal((await day(emp.id, '2026-10-28')).netMinutes, 480); // 8:30 − 30
  });

  test('Kiosk: Ausweis an den Leser – Kommen, doppelt gehalten zählt nicht, Gehen, unbekannter Ausweis', async () => {
    assert.equal((await monteur.post('/attendance/badge', { badge: '4718345' })).status, 403);
    const unknown = await terminal.post('/attendance/badge', { badge: '999 000' });
    assert.deepEqual(unknown.data, { status: 'unknown', badge: '999000' });
    const inn = await terminal.post('/attendance/badge', { badge: '0004718345' });
    assert.equal(inn.status, 200, JSON.stringify(inn.data));
    assert.equal(inn.data.status, 'in');
    assert.equal(inn.data.name, 'Mehmet Kiosk');
    assert.equal((await terminal.post('/attendance/badge', { badge: '4718345' })).data.status, 'ignored');
    // zwei Stunden später gehen
    await pgc.query(`UPDATE attendances SET check_in = now() - interval '2 hours' WHERE employee_id = $1 AND check_out IS NULL`, [kioskEmp.id]);
    const out = await terminal.post('/attendance/badge', { badge: '4718345' });
    assert.equal(out.data.status, 'out');
    // die Anwesenheit zählt zum Tag des Kommens – kurz nach Mitternacht war das gestern
    const [hh, mm] = new Date().toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin', hour12: false }).split(':').map(Number);
    const expected = hh * 60 + mm >= 121 ? 120 : 0;
    assert.ok(Math.abs(out.data.todayMinutes - expected) <= 1, JSON.stringify(out.data));
    const a = (await admin.get(`/models/attendance?f.employeeId=${kioskEmp.id}`)).data.items[0];
    assert.deepEqual([a.source, a.checkOutSource], ['kiosk', 'kiosk']);
    assert.equal((await terminal.get('/attendance/kiosk')).data.company, 'Testfirma GmbH');
  });

  test('Terminal mit Zwischenspeicher: Uhrzeit wird übernommen, Reihenfolge und Zukunft geprüft', async () => {
    // letzte Buchung: Gehen vor einer Stunde
    await pgc.query(`UPDATE attendances SET check_in = now() - interval '3 hours', check_out = now() - interval '1 hour' WHERE employee_id = $1`, [kioskEmp.id]);
    const t1 = new Date(Date.now() - 90 * 60_000).toISOString();
    assert.equal((await terminal.post('/attendance/badge', { badge: '4718345', at: t1, device: 'Terminal Tor 2' })).status, 409, 'liegt vor dem letzten Gehen');
    const t2 = new Date(Date.now() - 10 * 60_000).toISOString();
    const r = await terminal.post('/attendance/badge', { badge: '4718345', at: t2, device: 'Terminal Tor 2' });
    assert.equal(r.data.status, 'in');
    const a = (await admin.get(`/models/attendance?f.employeeId=${kioskEmp.id}&sort=-checkIn`)).data.items[0];
    assert.deepEqual([a.source, a.device, new Date(a.checkIn).toISOString()], ['terminal', 'Terminal Tor 2', t2]);
    assert.equal((await terminal.post('/attendance/badge', { badge: '4718345', at: new Date(Date.now() + 3600_000).toISOString() })).status, 400);
  });

  test('Kiosk-Schutz (Issue #4): Nachsenden höchstens 72 Stunden zurück; Durchprobieren von Ausweisen sperrt den Kiosk', async () => {
    // Nachsenden: 4 Tage zurück wird abgelehnt (früher bis 7 Tage)
    let r = await terminal.post('/attendance/badge', { badge: '4718345', at: new Date(Date.now() - 4 * 86_400_000).toISOString(), device: 'Terminal Tor 2' });
    assert.equal(r.status, 400);
    assert.match(r.data.message, /älter als 72 Stunden/);
    // bis zu zehn unbekannte Nummern je Minute sind normal (Fehllesungen), die elfte sperrt; der vorige Test hat in
    // dieser Minute schon eine unbekannte Nummer gelesen – also gibt es hier 9 oder 10 Antworten „unbekannt“, dann 429
    let answered = 0;
    for (let i = 0; i < 20; i++) {
      r = await terminal.post('/attendance/badge', { badge: `7770${String(i).padStart(2, '0')}`, device: 'Eingang' });
      if (r.status === 429) break;
      assert.equal(r.data.status, 'unknown', `Versuch ${i}`);
      answered++;
    }
    assert.ok(answered >= 9 && answered <= 11, `${answered} unbekannte Nummern bis zur Sperre`);
    // jetzt gesperrt – auch für bekannte Ausweise (der Kiosk merkt sie sich und sendet später)
    r = await terminal.post('/attendance/badge', { badge: '4718345', device: 'Eingang' });
    assert.equal(r.status, 429, JSON.stringify(r.data));
    assert.match(r.data.message, /Zu viele unbekannte Ausweise – dieser Kiosk ist bis \d\d:\d\d Uhr gesperrt/);
    const n = await pgc.query(`SELECT title, body FROM notifications WHERE topic = 'attendance.kiosk_locked' ORDER BY id DESC LIMIT 1`);
    assert.ok(n.rows[0], 'Administratoren benachrichtigt');
    assert.match(n.rows[0].body, /Eingang.*neuen API-Schlüssel erzeugen/);
    // Hinweis: die Sperre gilt 5 Minuten auch für 127.0.0.1 – danach bucht in dieser Testdatei kein Kiosk mehr
  });

  test('Abmelden vergessen: wird automatisch beendet und zur Prüfung markiert', async () => {
    await pgc.query(`DELETE FROM attendances WHERE employee_id = $1 AND check_out IS NOT NULL`, [kioskEmp.id]);
    await pgc.query(`UPDATE attendances SET check_in = now() - interval '13 hours' WHERE employee_id = $1 AND check_out IS NULL`, [kioskEmp.id]);
    const { rows } = await pgc.query(`SELECT attendance_auto_close() AS n`);
    assert.equal(rows[0].n, 1);
    const a = (await admin.get(`/models/attendance?f.employeeId=${kioskEmp.id}&sort=-checkIn`)).data.items[0];
    assert.equal(a.autoClosed, true);
    assert.equal(a.checkOutSource, 'auto');
    const d = (await admin.get(`/models/attendance_day?f.employeeId=${kioskEmp.id}&sort=-day`)).data.items.find((x) => x.flags.includes('auto'));
    assert.ok(d, 'Hinweis „automatisch beendet“');
    // Korrektur hebt die Markierung auf
    assert.equal((await admin.patch(`/models/attendance/${a.id}`, { checkOut: new Date(new Date(a.checkIn).getTime() + 8 * 3600_000).toISOString(), note: 'Laut Vorarbeiter 8 Std.' })).data.autoClosed, false);
  });

  test('Kalender: Beschreibung in den Metadaten, Feiertage des Unternehmens, Zeitraum-Filter', async () => {
    const meta = (await admin.get('/meta')).data;
    const day = meta.find((m) => m.name === 'attendance_day');
    assert.equal(day.calendar.start, 'day');
    assert.equal(day.calendar.filter, 'employeeId');
    // Kalender auch in den anderen Bereichen; jede Beschreibung verweist auf echte Felder
    const withCal = meta.filter((m) => m.calendar);
    for (const n of ['vehicle_maintenance', 'finding', 'task', 'project', 'invoice', 'vendor_bill', 'purchase_order', 'assignment']) {
      assert.ok(withCal.some((m) => m.name === n), n);
    }
    for (const m of withCal) {
      const keys = new Set(['id', ...m.fields.map((f) => f.key)]);
      for (const k of [m.calendar.start, m.calendar.end, m.calendar.color, m.calendar.filter, m.calendar.warn?.field, m.calendar.warn?.unless, m.calendar.muted?.field, ...m.calendar.title].filter(Boolean)) {
        assert.ok(keys.has(k), `${m.name}: Feld ${k} fehlt`);
      }
      assert.ok(['date', 'datetime'].includes(m.fields.find((f) => f.key === m.calendar.start).type), m.name);
    }
    const h = await monteur.get('/attendance/holidays?from=2026-12-20&to=2027-01-02');
    assert.equal(h.status, 200);
    assert.deepEqual(h.data.items.map((x) => x.day), ['2026-12-25', '2026-12-26', '2027-01-01']);
    assert.equal((await admin.get('/attendance/holidays?from=2026-12-20')).status, 400);
    // so fragt der Kalender eine Woche ab
    const r = await admin.get(`/models/attendance_day?f.employeeId=${emp.id}&f.day__gte=2026-10-26&f.day__lt=2026-11-02&f.flags=over10h,missing&limit=2000`);
    assert.deepEqual(r.data.items.map((x) => x.day).sort(), ['2026-10-29', '2026-10-30']);
  });

  test('App: Monteur bucht selbst Kommen/Gehen und sieht Tag und Saldo', async () => {
    let s = await monteur.get('/attendance/self');
    assert.equal(s.status, 200, JSON.stringify(s.data));
    assert.equal(s.data.openSince, null);
    const r = await monteur.post('/attendance/self', {});
    assert.equal(r.data.status, 'in');
    s = await monteur.get('/attendance/self');
    assert.ok(s.data.openSince);
    assert.equal(typeof s.data.todayNetMinutes, 'number');
    // laufender Tag: noch keine Differenz, Hinweis „nicht abgemeldet“
    const today = s.data.days[0];
    assert.equal(today.balanceMinutes, 0);
    assert.ok(today.flags.includes('open'));
    const a = (await admin.get(`/models/attendance?f.employeeId=${monteurEmp.id}`)).data.items[0];
    assert.equal(a.source, 'app');
    // Monteure ändern keine Zeiten
    assert.equal((await monteur.patch(`/models/attendance/${a.id}`, { checkIn: '2026-10-20T07:00:00+02:00', note: 'x' })).status, 403);
  });

  test('Nach automatischer Abmeldung am selben Tag: Kommen mit deutlichem Hinweis; freier Tag ohne angenommene 8 Stunden', async () => {
    await pgc.query(`DELETE FROM attendances WHERE employee_id = $1`, [monteurEmp.id]);
    await pgc.query(
      `INSERT INTO attendances (employee_id, check_in, check_out, source, check_out_source, auto_closed) VALUES ($1, now() - interval '30 minutes', now() - interval '20 minutes', 'app', 'auto', true)`,
      [monteurEmp.id],
    );
    let r = await monteur.post('/attendance/self', {});
    assert.equal(r.data.status, 'in');
    assert.ok(r.data.autoClosedAt, JSON.stringify(r.data));
    assert.ok(Math.abs(new Date(r.data.autoClosedAt).getTime() - (Date.now() - 20 * 60_000)) < 120_000);
    // normales Kommen ohne Autoabmeldung: kein Hinweis
    await pgc.query(`DELETE FROM attendances WHERE employee_id = $1`, [monteurEmp.id]);
    r = await monteur.post('/attendance/self', {});
    assert.equal(r.data.status, 'in');
    assert.equal(r.data.autoClosedAt, undefined);
    // Sonntag (Soll 0) vergessen abzumelden: 1 Minute statt 8,5 Stunden
    await pgc.query(`DELETE FROM attendances WHERE employee_id = $1`, [monteurEmp.id]);
    await pgc.query(`INSERT INTO attendances (employee_id, check_in, source) VALUES ($1, '2026-11-01T09:00:00+01:00', 'app')`, [monteurEmp.id]);
    await pgc.query(`SELECT attendance_auto_close()`);
    const a = (await pgc.query(`SELECT extract(epoch FROM check_out - check_in)::int AS s, auto_closed FROM attendances WHERE employee_id = $1`, [monteurEmp.id])).rows[0];
    assert.deepEqual(a, { s: 60, auto_closed: true });
    // Werktag (Mo 02.11.) bleibt bei Soll + Pause
    await pgc.query(`DELETE FROM attendances WHERE employee_id = $1`, [monteurEmp.id]);
    await pgc.query(`INSERT INTO attendances (employee_id, check_in, source) VALUES ($1, '2026-11-02T07:00:00+01:00', 'app')`, [monteurEmp.id]);
    await pgc.query(`SELECT attendance_auto_close()`);
    const b = (await pgc.query(`SELECT extract(epoch FROM check_out - check_in)::int / 60 AS m, d.target_minutes AS t FROM attendances a JOIN attendance_days d ON d.employee_id = a.employee_id AND d.day = '2026-11-02' WHERE a.employee_id = $1`, [monteurEmp.id])).rows[0];
    assert.ok(b.t > 0 && b.m > b.t, JSON.stringify(b));
    await pgc.query(`DELETE FROM attendances WHERE employee_id = $1`, [monteurEmp.id]);
  });

  test('Logikprüfung 2, Punkt 7: automatisch beendet nur bis zum Soll des Tages – schon gearbeitete Stunden zählen mit', async () => {
    const q = (text, params = []) => pgc.query(text, params);
    const id = monteurEmp.id;
    await q(`DELETE FROM attendances WHERE employee_id = $1`, [id]);
    const dayOf = async (day) => (await q(`SELECT worked_minutes, deducted_minutes, net_minutes, target_minutes, balance_minutes, flags FROM attendance_days WHERE employee_id = $1 AND day = $2`, [id, day])).rows[0];
    const lastMinutes = async () => (await q(`SELECT extract(epoch FROM check_out - check_in)::int / 60 AS m FROM attendances WHERE employee_id = $1 ORDER BY check_in DESC LIMIT 1`, [id])).rows[0].m;
    const stamps = async (day, closed, openAt) => {
      for (const [from, to] of closed) await q(`INSERT INTO attendances (employee_id, check_in, check_out, source) VALUES ($1, $2, $3, 'app')`, [id, `${day}T${from}:00+01:00`, `${day}T${to}:00+01:00`]);
      await q(`INSERT INTO attendances (employee_id, check_in, source) VALUES ($1, $2, 'app')`, [id, `${day}T${openAt}:00+01:00`]);
      await q(`SELECT attendance_auto_close()`);
      assert.equal((await q(`SELECT count(*)::int AS n FROM attendances WHERE employee_id = $1 AND check_out IS NULL`, [id])).rows[0].n, 0, 'beendet');
      return dayOf(day);
    };
    // vormittags 4 Stunden, nach 30 Minuten Pause wieder gekommen, nicht gegangen: nur der Rest bis zum Soll (bisher das ganze Soll obendrauf)
    let d = await stamps('2026-11-09', [['08:00', '12:00']], '12:30');
    assert.ok(d.target_minutes > 240, JSON.stringify(d));
    assert.deepEqual([d.net_minutes, d.balance_minutes], [d.target_minutes, 0], JSON.stringify(d));
    assert.ok(d.flags.includes('auto'), 'bleibt zur Prüfung markiert');
    assert.equal(await lastMinutes(), d.worked_minutes - 240);
    // ohne Pause dazwischen: die Pflichtpause wird abgezogen, trotzdem genau das Soll
    d = await stamps('2026-11-10', [['07:00', '13:00']], '13:05');
    assert.deepEqual([d.net_minutes, d.balance_minutes], [d.target_minutes, 0], JSON.stringify(d));
    assert.ok(d.deducted_minutes > 0, JSON.stringify(d));
    // Soll schon erreicht: 1 Minute, keine weiteren Überstunden
    d = await stamps('2026-11-11', [['06:00', '15:00']], '15:30');
    assert.equal(await lastMinutes(), 1);
    assert.equal(d.worked_minutes, 541);
    await q(`DELETE FROM attendances WHERE employee_id = $1`, [id]);
  });
});

describe('Abwesenheiten: Urlaub beantragen und genehmigen, Krankmeldung, Urlaubskonto, Tagesübersicht', () => {
  let pgc, roles, chef, worker, personal, ownHr, workerEmp, chefEmp, hrEmp, tina, types;
  const act = (who, model, id, key, body = {}) => who.post(`/models/${model}/${id}/actions/${key}`, body);
  const berlin = (d) => d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  const addDays = (iso, n) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const today = berlin(new Date());
  // nächster Montag, mindestens 14 Tage hin (keine Feiertage in NRW in dieser Woche angenommen → unten geprüft)
  const nextMonday = (() => { let d = addDays(today, 14); while (new Date(`${d}T12:00:00Z`).getUTCDay() !== 1) d = addDays(d, 1); return d; })();

  before(async () => {
    pgc = new pg.Client(DB);
    await pgc.connect();
    roles = (await admin.get('/models/role?limit=50')).data.items;
    const role = (n) => roles.find((r) => r.name === n).id;
    const mkUser = async (name, login, roleName) => (await admin.post('/models/user', { name, login, password: 'geheim-1234', companyId: 1, roleIds: [role(roleName)] })).data;
    const uChef = await mkUser('Vera Vorgesetzt', 'vera.leave@example.com', 'Disposition');
    const uWorker = await mkUser('Max Monteur', 'max.leave@example.com', 'Monteur');
    const uHr = await mkUser('Paula Personal', 'paula.leave@example.com', 'Personal');
    chefEmp = (await admin.post('/models/employee', { firstName: 'Vera', lastName: 'Vorgesetzt', weeklyHours: '40', userId: uChef.id, entryDate: '2020-01-01' })).data;
    workerEmp = (await admin.post('/models/employee', { firstName: 'Max', lastName: 'Monteur', weeklyHours: '40', userId: uWorker.id, managerId: chefEmp.id, entryDate: '2020-01-01' })).data;
    hrEmp = (await admin.post('/models/employee', { firstName: 'Paula', lastName: 'Personal', weeklyHours: '40', userId: uHr.id, entryDate: '2020-01-01' })).data;
    tina = (await admin.post('/models/employee', { firstName: 'Tina', lastName: 'Eintritt', weeklyHours: '40', entryDate: '2025-04-15' })).data;
    chef = await login('vera.leave@example.com', 'geheim-1234');
    worker = await login('max.leave@example.com', 'geheim-1234');
    personal = await login('paula.leave@example.com', 'geheim-1234');
    types = Object.fromEntries((await admin.get('/models/leave_type?limit=50')).data.items.map((t) => [t.kind, t.id]));
  });
  after(() => pgc.end());

  test('Urlaubskonto: Anspruch im Eintrittsjahr, Übertrag verfällt nach dem 31. März (nur nach Hinweis), soweit nicht genommen', async () => {
    const a = await admin.post('/models/leave', { employeeId: tina.id, typeId: types.vacation, dateFrom: '2025-08-04', dateTo: '2025-08-15' });
    assert.equal(a.status, 201, JSON.stringify(a.data));
    assert.deepEqual([Number(a.data.days), a.data.state, a.data.name], [10, 'requested', 'Urlaub 04.08.–15.08.2025']);
    assert.equal((await act(admin, 'leave', a.data.id, 'approve')).status, 200);
    const b = await admin.post('/models/leave', { employeeId: tina.id, typeId: types.vacation, dateFrom: '2026-02-02', dateTo: '2026-02-06' });
    await act(admin, 'leave', b.data.id, 'approve');
    const { rows: [y25] } = await pgc.query('SELECT * FROM leave_vacation_balance($1, 2025)', [tina.id]);
    assert.deepEqual([Number(y25.entitlement), Number(y25.taken), Number(y25.remaining)], [20, 10, 10]); // Eintritt 15.04. → Wartezeit im Jahr erfüllt: voller gesetzlicher Urlaub (8/12 von 30 wären auch 20)
    const y26 = async () => (await pgc.query('SELECT * FROM leave_vacation_balance($1, 2026)', [tina.id])).rows[0];
    // ohne Hinweis des Arbeitgebers verfällt nichts (BAG 9 AZR 541/15)
    assert.deepEqual([Number((await y26()).carried), Number((await y26()).expired), Number((await y26()).remaining)], [10, 0, 35]);
    // Hinweis nach dem Stichtag gilt nicht mehr für 2025, einer in der Zukunft gar nicht
    let n = await admin.post('/models/vacation_notice', { employeeId: tina.id, year: 2025, notifiedOn: '2026-04-01' });
    assert.equal(n.status, 400, JSON.stringify(n.data));
    assert.match(n.data.message, /Stichtag \(31\.03\.2026\) vorbei.*als Hinweis für 2026/);
    assert.equal((await admin.post('/models/vacation_notice', { employeeId: tina.id, year: 2026, notifiedOn: addDays(today, 1) })).status, 400);
    n = await admin.post('/models/vacation_notice', { employeeId: tina.id, year: 2025, notifiedOn: '2025-11-03', note: 'Schreiben ausgehändigt' });
    assert.equal(n.status, 201, JSON.stringify(n.data));
    assert.equal(Number(n.data.days), 10, 'Resturlaub laut Konto');
    assert.deepEqual([Number((await y26()).carried), Number((await y26()).expired), Number((await y26()).remaining)], [10, 5, 30]); // 5 vom Übertrag genommen, 5 verfallen
    assert.equal(Number((await admin.get(`/models/employee/${tina.id}`)).data.vacationDaysLeft), 30);
    // Korrektur (z. B. Zusatzurlaub) wirkt sofort
    assert.equal((await admin.post('/models/leave_adjustment', { employeeId: tina.id, year: 2026, days: '5', reason: 'Zusatzurlaub' })).status, 201);
    assert.equal(Number((await admin.get(`/models/employee/${tina.id}`)).data.vacationDaysLeft), 35);
    // Feiertage zählen nicht: 21.12.2026–08.01.2027 = 13 Arbeitstage (25./26.12. und 1.1. frei)
    const c = await admin.post('/models/leave', { employeeId: tina.id, typeId: types.vacation, dateFrom: '2026-12-21', dateTo: '2027-01-08' });
    assert.equal(Number(c.data.days), 13);
    // zu viel
    const d = await admin.post('/models/leave', { employeeId: tina.id, typeId: types.vacation, dateFrom: '2026-06-01', dateTo: '2026-08-31' });
    assert.equal(d.status, 400);
    assert.match(d.data.message, /Nicht genug Resturlaub 2026/);
    // Überschneidung (Sonderurlaub im beantragten Urlaub), nur Wochenende, halber Tag über mehrere Tage
    const e = await admin.post('/models/leave', { employeeId: tina.id, typeId: types.special, dateFrom: '2026-12-22', dateTo: '2026-12-23' });
    assert.equal(e.status, 409);
    assert.match(e.data.message, /schon eine Abwesenheit/);
    assert.equal((await admin.post('/models/leave', { employeeId: tina.id, typeId: types.sick, dateFrom: '2026-11-07', dateTo: '2026-11-08' })).status, 400);
    assert.equal((await admin.post('/models/leave', { employeeId: tina.id, typeId: types.vacation, dateFrom: '2026-11-09', dateTo: '2026-11-10', dayPart: 'am' })).status, 400);
    // entschieden = fest
    const fixed = await admin.patch(`/models/leave/${a.data.id}`, { dateTo: '2025-08-14' });
    assert.ok([400, 409].includes(fixed.status), JSON.stringify(fixed.data));
  });

  test('Urlaub (Issue #15): Resturlaub beim Ändern und Genehmigen geprüft, Krankheit im Urlaub gibt Tage zurück, Austritt nach 30.6.', async () => {
    const emp = (await admin.post('/models/employee', { firstName: 'Ute', lastName: 'Urlaub', weeklyHours: '40', entryDate: '2020-01-01' })).data;
    const bal = async (y) => (await pgc.query('SELECT * FROM leave_vacation_balance($1, $2)', [emp.id, y])).rows[0];
    // 1. ein offener Antrag über 1 Tag lässt sich nicht still auf 38 Arbeitstage verlängern (Ostern 2027 frei)
    const a = (await admin.post('/models/leave', { employeeId: emp.id, typeId: types.vacation, dateFrom: '2027-03-01', dateTo: '2027-03-01' })).data;
    assert.equal(a.state, 'requested');
    let r = await admin.patch(`/models/leave/${a.id}`, { dateTo: '2027-04-23' });
    assert.equal(r.status, 400, JSON.stringify(r.data));
    assert.match(r.data.message, /Nicht genug Resturlaub 2027 \(frei: 30,0 Tage, beantragt: 38,0 Tage\)/);
    // im Rahmen geht es (die eigenen Tage zählen nicht doppelt): 1 → 30 Tage
    r = await admin.patch(`/models/leave/${a.id}`, { dateTo: '2027-04-09' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(Number(r.data.days), 28, 'Karfreitag und Ostermontag 2027 frei');
    // Art „Krankheit“ → „Urlaub“ umstellen wird ebenso geprüft
    const s = (await admin.post('/models/leave', { employeeId: emp.id, typeId: types.unpaid, dateFrom: '2027-06-01', dateTo: '2027-06-04' })).data;
    r = await admin.patch(`/models/leave/${s.id}`, { typeId: types.vacation });
    assert.equal(r.status, 400, 'nur noch 2 Tage frei');
    // Genehmigen prüft erneut: nach einer Kürzung des Anspruchs reicht es nicht mehr
    await admin.post('/models/leave_adjustment', { employeeId: emp.id, year: 2027, days: '-5', reason: 'Test' });
    r = await act(admin, 'leave', a.id, 'approve');
    assert.equal(r.status, 400, JSON.stringify(r.data));
    assert.match(r.data.message, /Nicht genug Resturlaub 2027/);
    await pgc.query('DELETE FROM leave_adjustments WHERE employee_id = $1', [emp.id]);
    assert.equal((await act(admin, 'leave', a.id, 'approve')).status, 200);
    assert.equal(Number((await bal(2027)).remaining), 2);

    // 2. krank im genehmigten Urlaub (Mi–Fr der zweiten Woche): Urlaub geteilt, 3 Tage zurück aufs Konto
    r = await admin.post('/models/leave', { employeeId: emp.id, typeId: types.sick, dateFrom: '2027-03-10', dateTo: '2027-03-12' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const parts = (await pgc.query(`SELECT date_from::text, date_to::text, state, days::float FROM leaves WHERE employee_id = $1 AND type_id = $2 AND state <> 'cancelled' ORDER BY date_from`, [emp.id, types.vacation])).rows;
    assert.deepEqual(parts.map((p) => [p.date_from, p.date_to, p.state]), [['2027-03-01', '2027-03-09', 'approved'], ['2027-03-13', '2027-04-09', 'approved']]);
    assert.equal(Number((await bal(2027)).remaining), 5, '3 Krankheitstage zurück');
    const note = (await pgc.query(`SELECT body FROM messages WHERE model = 'leave' AND record_id = $1 ORDER BY id DESC LIMIT 1`, [a.id])).rows[0].body;
    assert.match(note, /Wegen Krankmeldung 10\.03\.2027–12\.03\.2027 gekürzt.*BUrlG § 9.*eigener Eintrag/);
    // krank am ersten Urlaubstag eines kurzen Urlaubs: storniert
    const short = (await admin.post('/models/leave', { employeeId: emp.id, typeId: types.vacation, dateFrom: '2027-05-03', dateTo: '2027-05-03' })).data;
    assert.equal((await admin.post('/models/leave', { employeeId: emp.id, typeId: types.sick, dateFrom: '2027-05-03', dateTo: '2027-05-04' })).status, 201);
    assert.equal((await admin.get(`/models/leave/${short.id}`)).data.state, 'cancelled');
    // Krankheit über anderer Abwesenheit (unbezahlt) bleibt eine Überschneidung
    r = await admin.post('/models/leave', { employeeId: emp.id, typeId: types.sick, dateFrom: '2027-06-02', dateTo: '2027-06-02' });
    assert.equal(r.status, 409);
    assert.match(r.data.message, /schon eine Abwesenheit/);

    // 3. Austritt 31.10.: mindestens 20 Tage (gesetzlich, 5-Tage-Woche) statt 10/12 von 30 = 25 → hier 25; bei 20 Tagen Vertrag: 20 statt 17
    const leaver = (await admin.post('/models/employee', { firstName: 'Ole', lastName: 'Austritt', weeklyHours: '40', entryDate: '2019-01-01', exitDate: '2027-10-31', vacationDays: '20' })).data;
    const ent = async () => Number((await pgc.query('SELECT leave_entitlement($1, 2027) AS e', [leaver.id])).rows[0].e);
    assert.equal(await ent(), 20, 'voller gesetzlicher Urlaub');
    await admin.patch(`/models/employee/${leaver.id}`, { vacationDays: '30' });
    assert.equal(await ent(), 25, 'Mehrurlaub gezwölftelt: 30 × 10/12 = 25 ≥ 20');
    await admin.patch(`/models/employee/${leaver.id}`, { vacationDays: '20', exitDate: '2027-05-31' });
    assert.equal(await ent(), 8.3, 'Austritt vor dem 1.7.: 5/12 von 20 = 8,3 (aufgerundet erst ab einem halben Tag)');
    await admin.patch(`/models/employee/${leaver.id}`, { exitDate: '2027-10-31' });
    assert.equal((await admin.patch('/models/company/1', { vacationExitRule: 'prorata' })).status, 200);
    assert.equal(await ent(), 17, 'Einstellung „immer 1/12“: 20 × 10/12 = 16,7 → 17');
    await admin.patch('/models/company/1', { vacationExitRule: 'statutory' });
    assert.equal(await ent(), 20);
  });

  test('Logikprüfung: Eintrittsjahr mit erfüllter Wartezeit, kein Verfall bei Krankheit am Stichtag, Hinweise für alle, Storno der Krankmeldung gibt Urlaub zurück', async () => {
    const ent = async (id, y) => Number((await pgc.query('SELECT leave_entitlement($1, $2) AS e', [id, y])).rows[0].e);
    const bal = async (id, y) => (await pgc.query('SELECT * FROM leave_vacation_balance($1, $2)', [id, y])).rows[0];
    // 1. Eintritt 1.6., 24 Tage Vertrag: Wartezeit endet im Jahr → voller gesetzlicher Urlaub 20 statt 7/12 = 14 (BUrlG §§ 4, 5)
    const joiner = (await admin.post('/models/employee', { firstName: 'Jana', lastName: 'Eintritt', weeklyHours: '40', entryDate: '2027-06-01', vacationDays: '24' })).data;
    assert.equal(joiner.vacationDaysLeft != null, true, 'Anlegen mit künftigem Eintritt geht (Konto 0 statt Fehler)');
    assert.equal(await ent(joiner.id, 2027), 20);
    await admin.patch(`/models/employee/${joiner.id}`, { entryDate: '2027-07-01' });
    assert.equal(await ent(joiner.id, 2027), 20, 'Eintritt 1.7.: Wartezeit endet am 31.12.');
    await admin.patch(`/models/employee/${joiner.id}`, { entryDate: '2027-07-02' });
    assert.equal(await ent(joiner.id, 2027), 10, 'Eintritt nach dem 1.7.: nur Teilurlaub (5/12 von 24)');
    await admin.patch(`/models/employee/${joiner.id}`, { entryDate: '2027-03-01', exitDate: '2027-08-15' });
    assert.equal(await ent(joiner.id, 2027), 10, 'Ausscheiden vor Ende der Wartezeit: 5/12');
    await admin.patch(`/models/employee/${joiner.id}`, { entryDate: '2027-06-01', exitDate: null });
    await admin.patch('/models/company/1', { vacationExitRule: 'prorata' });
    assert.equal(await ent(joiner.id, 2027), 14, 'Einstellung „immer 1/12“');
    await admin.patch('/models/company/1', { vacationExitRule: 'statutory' });

    // 2. Übertrag 2025 → 2026 mit Hinweis, aber am 31.03.2026 krank: bleibt stehen, verfällt erst zum nächsten Stichtag (15 Monate)
    const kurt = (await admin.post('/models/employee', { firstName: 'Kurt', lastName: 'Krank', weeklyHours: '40', entryDate: '2020-01-01' })).data;
    await admin.post('/models/leave_adjustment', { employeeId: kurt.id, year: 2025, days: '-20', reason: 'Test: 10 Tage Rest' });
    assert.equal((await admin.post('/models/vacation_notice', { employeeId: kurt.id, year: 2025, notifiedOn: '2025-10-01' })).status, 201);
    assert.equal(Number((await bal(kurt.id, 2026)).expired), 10, 'Hinweis gegeben, gesund am Stichtag: verfällt');
    const sick = await admin.post('/models/leave', { employeeId: kurt.id, typeId: types.sick, dateFrom: '2026-03-30', dateTo: '2026-04-02' });
    assert.equal(sick.status, 201, JSON.stringify(sick.data));
    let b = await bal(kurt.id, 2026);
    assert.deepEqual([Number(b.carried), Number(b.expired), Number(b.remaining)], [10, 0, 40], 'am Stichtag krank: nichts verfällt');

    // 3. Hinweise für alle mit Resturlaub (Personal): App-Nachricht an alle mit Benutzerkonto, die anderen schriftlich
    const year = Number(today.slice(0, 4));
    const role = (nm) => roles.find((r) => r.name === nm).id;
    const uNina = (await admin.post('/models/user', { name: 'Nina Hinweis', login: 'nina.leave@example.com', password: 'geheim-1234', companyId: 1, roleIds: [role('Monteur')] })).data;
    const nina = (await admin.post('/models/employee', { firstName: 'Nina', lastName: 'Hinweis', weeklyHours: '40', entryDate: '2020-01-01', userId: uNina.id })).data;
    let r = await personal.post('/models/vacation_notice/list-actions/remind', { year, employeeId: nina.id });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, new RegExp(`^1 Hinweis auf den Resturlaub ${year} erfasst$`));
    const note = (await pgc.query(`SELECT title, body FROM notifications WHERE user_id = $1 AND topic = 'leave.notice'`, [uNina.id])).rows;
    assert.equal(note.length, 1);
    assert.match(note[0].title, new RegExp(`Resturlaub ${year}: 30 Tage`));
    assert.match(note[0].body, new RegExp(`bis zum 31\\.03\\.${year + 1}.*verfällt`));
    r = await personal.post('/models/vacation_notice/list-actions/remind', { year });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /Hinweise auf den Resturlaub .* ohne Benutzerkonto: bitte schriftlich aushändigen/);
    // spätere Tests zählen Benachrichtigungen: die Hinweise an alle anderen wieder entfernen
    await pgc.query(`DELETE FROM notifications WHERE topic = 'leave.notice'`);
    await pgc.query('DELETE FROM vacation_notices WHERE year = $1', [year]);
    // nach dem Stichtag geht es für dieses Jahr nicht mehr
    r = await personal.post('/models/vacation_notice/list-actions/remind', { year: 2025, employeeId: nina.id });
    assert.equal(r.status, 400);
    assert.match(r.data.message, /Stichtag \(31\.03\.2026\) vorbei/);
    assert.equal((await worker.post('/models/vacation_notice/list-actions/remind', { year })).status, 403, 'Monteur darf das nicht');

    // 4. krank im Urlaub: Attest nötig (auch bei 3 Tagen), Storno der Krankmeldung stellt den Urlaub wieder her
    const rita = (await admin.post('/models/employee', { firstName: 'Rita', lastName: 'Rück', weeklyHours: '40', entryDate: '2020-01-01' })).data;
    const vac = (await admin.post('/models/leave', { employeeId: rita.id, typeId: types.vacation, dateFrom: '2027-06-07', dateTo: '2027-06-18' })).data;
    assert.equal((await act(admin, 'leave', vac.id, 'approve')).status, 200);
    assert.equal(Number((await bal(rita.id, 2027)).remaining), 20);
    const s2 = await admin.post('/models/leave', { employeeId: rita.id, typeId: types.sick, dateFrom: '2027-06-09', dateTo: '2027-06-11' });
    assert.equal(s2.status, 201, JSON.stringify(s2.data));
    assert.equal(s2.data.certificateRequired, true, 'Gutschrift nur mit Attest (BUrlG § 9)');
    assert.equal(Number((await bal(rita.id, 2027)).remaining), 23);
    assert.equal((await act(personal, 'leave', s2.data.id, 'certificate')).status, 200);
    assert.equal((await admin.get(`/models/leave/${s2.data.id}`)).data.certificateRequired, true, 'bleibt nötig');
    r = await act(admin, 'leave', s2.data.id, 'cancel', { reason: 'AU kam nicht' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(JSON.stringify(r.data), /der gekürzte Urlaub steht wieder/);
    assert.equal(Number((await bal(rita.id, 2027)).remaining), 20, 'die 3 Tage zählen wieder als Urlaub');
    const parts = (await pgc.query(`SELECT date_from::text, date_to::text, state FROM leaves WHERE employee_id = $1 AND type_id = $2 AND state <> 'cancelled' ORDER BY date_from`, [rita.id, types.vacation])).rows;
    assert.deepEqual(parts.map((p) => [p.date_from, p.date_to, p.state]), [['2027-06-07', '2027-06-08', 'approved'], ['2027-06-09', '2027-06-11', 'approved'], ['2027-06-12', '2027-06-18', 'approved']]);
    // nochmal krank, aber der Rest des Urlaubs wurde inzwischen storniert: kein stilles Wiederherstellen, nur ein Hinweis
    const s3 = (await admin.post('/models/leave', { employeeId: rita.id, typeId: types.sick, dateFrom: '2027-06-14', dateTo: '2027-06-14' })).data;
    const tail = (await pgc.query(`SELECT id FROM leaves WHERE employee_id = $1 AND date_from = '2027-06-15' AND state = 'approved'`, [rita.id])).rows[0];
    assert.equal((await act(admin, 'leave', tail.id, 'cancel')).status, 200);
    r = await act(admin, 'leave', s3.id, 'cancel');
    assert.match(JSON.stringify(r.data), /0 von 1 Abschnitten/);
    const msg = (await pgc.query(`SELECT body FROM messages WHERE model = 'leave' AND body LIKE '%nicht wiederhergestellt%' ORDER BY id DESC LIMIT 1`)).rows[0].body;
    assert.match(msg, /Krankmeldung 14\.06\.2027 ist nicht mehr gültig.*Urlaub danach inzwischen storniert/);
  });

  test('App: Antrag geht an die Vorgesetzte; nur sie (oder Personal) entscheidet, nie man selbst', async () => {
    const me = await worker.get('/leave/self');
    assert.equal(me.status, 200, JSON.stringify(me.data));
    assert.equal(me.data.employee.id, workerEmp.id);
    assert.ok(me.data.types.some((t) => t.kind === 'vacation') && me.data.types.some((t) => t.kind === 'sick'));
    assert.ok(!me.data.types.some((t) => t.kind === 'school'), 'Berufsschule trägt das Büro ein');
    assert.equal(me.data.balance.remaining, 30);

    const to = addDays(nextMonday, 4);
    const r = await worker.post('/leave/self', { typeId: types.vacation, dateFrom: nextMonday, dateTo: to, note: 'Familienfeier' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.state, 'requested');
    const rec = (await admin.get(`/models/leave/${r.data.id}`)).data;
    assert.equal(rec.approverId, (await admin.get(`/models/employee/${chefEmp.id}`)).data.userId);
    // rückwirkend beantragen geht nicht, Berufsschule nicht selbst
    assert.equal((await worker.post('/leave/self', { typeId: types.vacation, dateFrom: addDays(today, -3), dateTo: addDays(today, -3) })).status, 400);
    assert.equal((await worker.post('/leave/self', { typeId: types.school, dateFrom: nextMonday, dateTo: nextMonday })).status, 400);

    // Monteur darf nicht entscheiden – auch nicht über den eigenen Antrag
    assert.equal((await worker.post(`/leave/approvals/${r.data.id}`, { decision: 'approve' })).status, 403);
    // Vorgesetzte sieht ihn mit Resturlaub danach
    const list = (await chef.get('/leave/approvals')).data;
    const mine = list.find((x) => x.id === r.data.id);
    assert.ok(mine, JSON.stringify(list));
    assert.equal(mine.remainingAfter, 30 - Number(rec.days));
    assert.equal((await chef.post(`/leave/approvals/${r.data.id}`, { decision: 'reject' })).status, 400, 'Ablehnen nur mit Grund');
    assert.equal((await chef.post(`/leave/approvals/${r.data.id}`, { decision: 'approve' })).status, 200);
    assert.equal((await admin.get(`/models/leave/${r.data.id}`)).data.state, 'approved');
    // in der Zukunft: zurückziehen geht noch
    const self = (await worker.get('/leave/self')).data;
    assert.ok(self.leaves.find((l) => l.id === r.data.id).cancellable);
    assert.equal((await worker.post(`/leave/self/${r.data.id}/cancel`, {})).status, 200);
    assert.equal((await admin.get(`/models/leave/${r.data.id}`)).data.state, 'cancelled');

    // Personal entscheidet, wenn niemand eingetragen ist – aber nicht über den eigenen Antrag
    const own = await admin.post('/models/leave', { employeeId: hrEmp.id, typeId: types.vacation, dateFrom: nextMonday, dateTo: nextMonday });
    assert.equal(own.data.approverId, null);
    const selfApprove = await act(personal, 'leave', own.data.id, 'approve');
    assert.equal(selfApprove.status, 409, JSON.stringify(selfApprove.data));
    assert.match(selfApprove.data.message, /Eigene Anträge/);
    assert.equal((await act(admin, 'leave', own.data.id, 'approve')).status, 200);
  });

  test('Krankmeldung in der App gilt sofort; ab dem 4. Tag ist eine AU nötig, Personal vermerkt den Eingang', async () => {
    const r = await worker.post('/leave/self', { typeId: types.sick, dateFrom: today, dateTo: addDays(today, 4) });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.state, 'approved');
    const rec = (await admin.get(`/models/leave/${r.data.id}`)).data;
    assert.equal(rec.certificateRequired, true);
    assert.equal(rec.certificateReceived, false);
    assert.equal((await act(personal, 'leave', r.data.id, 'certificate')).status, 200);
    assert.equal((await admin.get(`/models/leave/${r.data.id}`)).data.certificateReceived, true);
    // laufende Krankmeldung kann der Mitarbeiter nicht mehr selbst zurückziehen
    assert.equal((await worker.post(`/leave/self/${r.data.id}/cancel`, {})).status, 409);
    // nicht mehr als 7 Tage rückwirkend
    assert.equal((await worker.post('/leave/self', { typeId: types.sick, dateFrom: addDays(today, -20), dateTo: addDays(today, -19) })).status, 400);
    // Monteur sieht die Liste aller Abwesenheiten nicht
    assert.equal((await worker.get('/models/leave')).status, 403);
  });

  test('Tagesübersicht: Krankheit gilt als gearbeitet, halber Urlaubstag halb, unbezahlt ohne Soll, Überstundenabbau vom Zeitkonto', async () => {
    const e = chefEmp.id;
    const mk = async (typeId, from, to, dayPart = 'full') => {
      const r = await admin.post('/models/leave', { employeeId: e, typeId, dateFrom: from, dateTo: to, dayPart });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      if (r.data.state === 'requested') assert.equal((await act(admin, 'leave', r.data.id, 'approve')).status, 200);
    };
    await mk(types.sick, '2026-10-26', '2026-10-27');
    await mk(types.vacation, '2026-10-28', '2026-10-28', 'am');
    await mk(types.unpaid, '2026-10-29', '2026-10-29');
    await mk(types.overtime, '2026-10-30', '2026-10-30');
    const { rows } = await pgc.query(
      `SELECT day::text, target_minutes, leave_minutes, balance_minutes, leave_name, flags FROM attendance_days WHERE employee_id = $1 AND day BETWEEN '2026-10-26' AND '2026-10-30' ORDER BY day`, [e]);
    const by = Object.fromEntries(rows.map((r) => [r.day, r]));
    assert.deepEqual([by['2026-10-26'].leave_minutes, by['2026-10-26'].balance_minutes, by['2026-10-26'].flags], [480, 0, []]);
    assert.equal(by['2026-10-26'].leave_name, 'Krankheit');
    assert.deepEqual([by['2026-10-28'].leave_minutes, by['2026-10-28'].balance_minutes, by['2026-10-28'].flags], [240, -240, ['missing']]);
    assert.equal(by['2026-10-28'].leave_name, 'Urlaub (vormittags)');
    assert.deepEqual([by['2026-10-29'].target_minutes, by['2026-10-29'].balance_minutes], [0, 0]);
    assert.deepEqual([by['2026-10-30'].leave_minutes, by['2026-10-30'].balance_minutes, by['2026-10-30'].flags], [0, -480, []]);
    // stornieren macht den Tag wieder zu „keine Anwesenheit“
    const sick = (await admin.get(`/models/leave?f.employeeId=${e}&f.typeId=${types.sick}`)).data.items[0];
    assert.equal((await act(personal, 'leave', sick.id, 'cancel', { reason: 'Test' })).status, 200);
    const { rows: [d26] } = await pgc.query(`SELECT balance_minutes, flags FROM attendance_days WHERE employee_id = $1 AND day = '2026-10-26'`, [e]);
    assert.deepEqual([d26.balance_minutes, d26.flags], [-480, ['missing']]);
  });
});


describe('Benachrichtigungen: in der App oder per E-Mail, wie jeder Benutzer es einstellt', () => {
  let roles, boss, staff, bossUser, staffUser, staffEmp, types, nodered;
  const waitFor = async (fn, ms = 6000) => {
    for (let t = 0; t < ms; t += 100) {
      const v = await fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 100));
    }
    return fn();
  };
  // Feiertage zählt der Server nicht als Arbeitstag (Urlaub nur an Feiertagen = 400) – z. B. 21 Tage nach dem 4.12.
  let holidays = new Set();
  const nextWeekday = (days) => {
    const d = new Date(Date.now() + days * 86_400_000);
    while ([0, 6].includes(d.getDay()) || holidays.has(d.toLocaleDateString('sv-SE'))) d.setDate(d.getDate() + 1);
    return d.toLocaleDateString('sv-SE');
  };

  before(async () => {
    const c = new pg.Client(DB);
    await c.connect();
    try {
      const { rows } = await c.query(`SELECT to_char(d, 'YYYY-MM-DD') AS day FROM companies co, generate_series(current_date - 2, current_date + 120, interval '1 day') d
        WHERE co.id = 1 AND kraken_holiday(d::date, co.holiday_state) IS NOT NULL`);
      holidays = new Set(rows.map((r) => r.day));
    } finally {
      await c.end();
    }
    roles = (await admin.get('/models/role?limit=50')).data.items;
    const role = (n) => roles.find((r) => r.name === n).id;
    bossUser = (await admin.post('/models/user', { name: 'Bodo Boss', login: 'bodo@example.com', password: 'geheim-1234', companyId: 1, roleIds: [role('Disposition')] })).data;
    staffUser = (await admin.post('/models/user', { name: 'Stefan Staff', login: 'stefan@example.com', password: 'geheim-1234', companyId: 1, roleIds: [role('Monteur')] })).data;
    const bossEmp = (await admin.post('/models/employee', { firstName: 'Bodo', lastName: 'Boss', weeklyHours: '40', userId: bossUser.id, entryDate: '2020-01-01' })).data;
    staffEmp = (await admin.post('/models/employee', { firstName: 'Stefan', lastName: 'Staff', weeklyHours: '40', userId: staffUser.id, managerId: bossEmp.id, entryDate: '2020-01-01' })).data;
    boss = await login('bodo@example.com', 'geheim-1234');
    staff = await login('stefan@example.com', 'geheim-1234');
    types = Object.fromEntries((await admin.get('/models/leave_type?limit=50')).data.items.map((t) => [t.kind, t.id]));
  });

  test('Einstellung: Standard „In der App“, jeder ändert seine eigene, ungültige Adresse wird abgelehnt', async () => {
    const s = await staff.get('/notifications/settings');
    assert.deepEqual([s.data.channel, s.data.email, s.data.mailConfigured], ['app', '', true]);
    assert.equal((await staff.put('/notifications/settings', { channel: 'email', email: 'kein-mail' })).status, 400);
    assert.equal((await boss.put('/notifications/settings', { channel: 'email', email: 'bodo.privat@example.org' })).data.channel, 'email');
  });

  test('Antrag → Vorgesetzter per E-Mail (gelesen abgelegt); Entscheidung → Mitarbeiter in der App (Glocke)', async () => {
    const day = nextWeekday(21);
    const r = await staff.post('/leave/self', { typeId: types.vacation, dateFrom: day, dateTo: day, note: 'Arzttermin' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const mail = await waitFor(() => outbox.find((m) => m.to.includes('bodo.privat@example.org')));
    assert.ok(mail, 'E-Mail an den Vorgesetzten');
    assert.equal(mail.subject, 'Urlaub-Antrag von Stefan Staff');
    assert.match(mail.text, /1 Arbeitstag/);
    assert.match(mail.text, /Bemerkung: Arzttermin/);
    assert.match(mail.text, /https:\/\/kraken\.test\/urlaub/);
    assert.match(mail.html, /In Kraken öffnen/);
    // nur E-Mail gewünscht → in der App ohne roten Punkt, aber im Verlauf
    const bl = await waitFor(async () => {
      const x = (await boss.get('/notifications')).data;
      return x.items[0]?.emailState === 'sent' ? x : null;
    });
    assert.equal(bl.unread, 0);
    assert.equal(bl.items[0].title, 'Urlaub-Antrag von Stefan Staff');

    // Entscheidung → Mitarbeiter (nur App): Glocke zählt, keine E-Mail
    assert.equal((await boss.post(`/leave/approvals/${r.data.id}`, { decision: 'approve' })).status, 200);
    const c = await staff.get('/notifications/count');
    assert.equal(c.data.unread, 1);
    const sl = (await staff.get('/notifications')).data.items;
    assert.equal(sl[0].title, 'Urlaub genehmigt');
    assert.match(sl[0].body, /Entschieden von Bodo Boss/);
    assert.equal(sl[0].emailState, 'none');
    assert.ok(!outbox.some((m) => m.to.includes('stefan@example.com')));
    assert.equal((await staff.post(`/notifications/${sl[0].id}/read`, {})).data.unread, 0);
    // fremde Benachrichtigungen kann man nicht als gelesen markieren
    await staff.post(`/notifications/${bl.items[0].id}/read`, {});
    assert.equal((await boss.get('/notifications')).data.items[0].readAt !== null, true);
  });

  test('Löschen: nur die eigene Benachrichtigung, gelesene auf einmal, fremde nicht', async () => {
    // nur in der App benachrichtigen: keine E-Mails, die später in andere Tests laufen
    await boss.put('/notifications/settings', { channel: 'app', email: '' });
    const day = nextWeekday(35);
    const r = await staff.post('/leave/self', { typeId: types.vacation, dateFrom: day, dateTo: day });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal((await boss.post(`/leave/approvals/${r.data.id}`, { decision: 'approve' })).status, 200);
    let mine = (await staff.get('/notifications')).data;
    const fresh = mine.items.find((x) => x.title === 'Urlaub genehmigt' && x.readAt === null);
    assert.ok(fresh, 'ungelesene Entscheidung');
    const unread = mine.unread;

    // fremde Benachrichtigung: für den Benutzer gibt es sie nicht – und sie bleibt beim Besitzer
    const bossItem = (await boss.get('/notifications')).data.items[0];
    assert.equal((await staff.del(`/notifications/${bossItem.id}`)).status, 404);
    assert.ok((await boss.get('/notifications')).data.items.some((x) => x.id === bossItem.id));

    // eine eigene löschen: weg, der Zähler zieht die ungelesene ab
    const one = await staff.del(`/notifications/${fresh.id}`);
    assert.equal(one.status, 200);
    assert.equal(one.data.unread, unread - 1);
    assert.ok(!(await staff.get('/notifications')).data.items.some((x) => x.id === fresh.id));
    assert.equal((await staff.del(`/notifications/${fresh.id}`)).status, 404, 'zweites Mal gibt es sie nicht mehr');

    // gelesene auf einmal: eine entscheiden und lesen, eine entscheiden und ungelesen lassen
    const decide = async (offset) => {
      const d = nextWeekday(offset);
      const q = await staff.post('/leave/self', { typeId: types.vacation, dateFrom: d, dateTo: d });
      assert.equal((await boss.post(`/leave/approvals/${q.data.id}`, { decision: 'approve' })).status, 200);
    };
    // je eine Woche Abstand (auch zu nextWeekday(35) oben): Wochenenden rutschen auf Montag, nahe Tage fielen sonst zusammen
    await decide(42);
    const toRead = (await staff.get('/notifications')).data.items.find((x) => x.title === 'Urlaub genehmigt' && x.readAt === null);
    await staff.post(`/notifications/${toRead.id}/read`, {});
    await decide(49);
    mine = (await staff.get('/notifications')).data;
    const readIds = mine.items.filter((x) => x.readAt !== null).map((x) => x.id);
    const unreadIds = mine.items.filter((x) => x.readAt === null).map((x) => x.id);
    assert.ok(readIds.length > 0, 'es gibt gelesene');
    const bulk = await staff.del('/notifications/read');
    assert.equal(bulk.status, 200);
    assert.equal(bulk.data.removed, readIds.length);
    const after = (await staff.get('/notifications')).data;
    assert.ok(after.items.every((x) => x.readAt === null));
    assert.deepEqual(after.items.map((x) => x.id).sort(), unreadIds.sort());
    assert.equal((await staff.del('/notifications/read')).data.removed, 0);
    // die Benachrichtigungen des anderen blieben unberührt
    assert.ok((await boss.get('/notifications')).data.items.some((x) => x.id === bossItem.id));
  });

  test('Beides: Krankmeldung landet beim Vorgesetzten in der App und per E-Mail; Zurückziehen meldet sich auch', async () => {
    await boss.put('/notifications/settings', { channel: 'both', email: '' });
    const before = outbox.length;
    const today = new Date().toLocaleDateString('sv-SE');
    // bis einschließlich der nächsten Tage, damit auch am Wochenende ein Arbeitstag darin liegt
    const until = new Date(Date.now() + 4 * 86_400_000).toLocaleDateString('sv-SE');
    const r = await staff.post('/leave/self', { typeId: types.sick, dateFrom: today, dateTo: until });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const mail = await waitFor(() => outbox.slice(before).find((m) => m.to.includes('bodo@example.com')));
    assert.ok(mail, 'E-Mail an das Login, weil keine eigene Adresse');
    assert.equal(mail.subject, 'Krankmeldung: Stefan Staff');
    const n = await waitFor(async () => (await boss.get('/notifications/count')).data.unread >= 1);
    assert.ok(n);
    // eigener Urlaubsantrag zurückgezogen → Vorgesetzter erfährt es
    const day = nextWeekday(28);
    const req = await staff.post('/leave/self', { typeId: types.vacation, dateFrom: day, dateTo: day });
    await staff.post(`/leave/self/${req.data.id}/cancel`, {});
    const titles = (await boss.get('/notifications')).data.items.map((x) => x.title);
    assert.ok(titles.includes('Stefan Staff hat zurückgezogen: Urlaub'), titles.join(' | '));
    assert.equal((await boss.post('/notifications/read-all', {})).data.unread, 0);
  });

  test('Senden über die API (Node-RED): nur mit Recht, an Rollen oder Logins, nur interne Links', async () => {
    assert.equal((await staff.post('/notifications', { title: 'x', logins: ['bodo@example.com'] })).status, 403);
    const u = (await admin.post('/models/user', { name: 'Node-RED Test', login: 'nr@example.com', password: 'geheim-1234', companyId: 1, roleIds: [roles.find((r) => r.name === 'Prozesse (Node-RED)').id] })).data;
    nodered = await login('nr@example.com', 'geheim-1234');
    assert.ok(u.id);
    assert.equal((await nodered.post('/notifications', { title: 'Test', logins: ['stefan@example.com'], url: 'https://boese.example' })).status, 400);
    assert.equal((await nodered.post('/notifications', { title: 'Ohne Empfänger' })).status, 400);
    const r = await nodered.post('/notifications', { title: 'Wartung überfällig', body: 'Sprinter: TÜV seit 3 Tagen fällig', url: '/m/vehicle_maintenance', roles: ['Monteur'] });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.ok(r.data.recipients >= 1);
    assert.equal((await staff.get('/notifications')).data.items[0].title, 'Wartung überfällig');
  });
});

describe('Lohnexport DATEV LODAS: Monatsdatei mit Stunden und Abwesenheiten', () => {
  let types, hourly, salaried, odd;
  const act = (who, model, id, key, body = {}) => who.post(`/models/${model}/${id}/actions/${key}`, body);
  const listAct = (key, body) => admin.post(`/models/payroll_export/list-actions/${key}`, body);
  const leave = async (employeeId, typeId, from, to, dayPart = 'full') => {
    const r = await admin.post('/models/leave', { employeeId, typeId, dateFrom: from, dateTo: to, dayPart });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    if (r.data.state === 'requested') assert.equal((await act(admin, 'leave', r.data.id, 'approve')).status, 200);
    return r.data;
  };

  before(async () => {
    types = Object.fromEntries((await admin.get('/models/leave_type?limit=50')).data.items.map((t) => [t.kind, t.id]));
    hourly = (await admin.post('/models/employee', { firstName: 'Hans', lastName: 'Stunde', personnelNumber: '4711', weeklyHours: '40', entryDate: '2020-01-01', wageType: 'hourly' })).data;
    salaried = (await admin.post('/models/employee', { firstName: 'Gabi', lastName: 'Gehalt', personnelNumber: '4712', weeklyHours: '40', entryDate: '2020-01-01', wageType: 'salary' })).data;
    odd = (await admin.post('/models/employee', { firstName: 'Olaf', lastName: 'Ohnenummer', personnelNumber: 'A-17', weeklyHours: '40', entryDate: '2020-01-01' })).data;
    const add = (employeeId, a, b) => admin.post('/models/attendance', { employeeId, checkIn: a, checkOut: b, note: 'Test LODAS' });
    assert.equal((await add(hourly.id, '2026-10-05T07:00:00+02:00', '2026-10-05T15:30:00+02:00')).status, 201); // 8:30 − 30 Pause = 8:00
    assert.equal((await add(hourly.id, '2026-10-06T07:00:00+02:00', '2026-10-06T12:00:00+02:00')).status, 201); // 5:00
    assert.equal((await add(salaried.id, '2026-10-05T08:00:00+02:00', '2026-10-05T16:00:00+02:00')).status, 201); // Gehalt: keine Stunden
    assert.equal((await add(odd.id, '2026-10-05T07:00:00+02:00', '2026-10-05T15:00:00+02:00')).status, 201);
    await leave(hourly.id, types.vacation, '2026-10-07', '2026-10-08');
    await leave(hourly.id, types.sick, '2026-10-09', '2026-10-09');
    await leave(salaried.id, types.vacation, '2026-10-12', '2026-10-12', 'am');
    await leave(salaried.id, types.child_sick, '2026-10-13', '2026-10-13');
  });

  test('ohne Berater-/Mandantennummer und Lohnart kein Export, mit klarer Meldung', async () => {
    await admin.patch('/models/company/1', { datevConsultantNumber: null, datevClientNumber: null });
    const r = await listAct('lodas', { month: '2026-10-15' });
    assert.equal(r.status, 400);
    assert.match(r.data.message, /Beraternummer/);
    await admin.patch('/models/company/1', { datevConsultantNumber: '1234567', datevClientNumber: '12345', lodasHoursWageType: null });
    const r2 = await listAct('lodas', { month: '2026-10-15' });
    assert.equal(r2.status, 400);
    assert.match(r2.data.message, /Lohnart für Arbeitsstunden/);
    // ungültige Lohnart lehnt die Datenbank ab
    assert.equal((await admin.patch('/models/company/1', { lodasHoursWageType: 'abc' })).status, 400);
  });

  test('Monatssumme: genaue Datei (Satzbeschreibung, Stunden, Kalendarium je Abwesenheitstag, Hinweise), Nachweis gespeichert', async () => {
    assert.equal((await admin.patch('/models/company/1', { lodasHoursWageType: '100', lodasHoursMode: 'sum' })).status, 200);
    assert.equal((await admin.patch(`/models/leave_type/${types.vacation}`, { lodasAbsenceKey: 'U', lodasWageType: '200' })).status, 200);
    assert.equal((await admin.patch(`/models/leave_type/${types.sick}`, { lodasAbsenceKey: 'K', lodasWageType: '210' })).status, 200);
    const r = await listAct('lodas', { month: '2026-10-15' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.file.name, 'LODAS_1234567_12345_2026-10.txt');
    const text = new TextDecoder('windows-1252').decode(Buffer.from(r.data.file.base64, 'base64'));
    assert.ok(text.includes('\r\n'), 'Zeilenende CR LF');
    const lines = text.split('\r\n');
    assert.deepEqual(lines.slice(0, 9), [
      '[Allgemein]', 'Ziel=LODAS', 'Version_SST=1.0', 'BeraterNr=1234567', 'MandantenNr=12345', 'Datumsformat=TT.MM.JJJJ', 'Feldtrennzeichen=;', 'Zahlenkomma=,', 'Stringbegrenzer="',
    ]);
    assert.ok(lines.includes('20;u_lod_bwd_buchung_kalendarium;abrechnung_zeitraum#bwd;pnr#bwd;kalendertag#bwd;kalenderwoche#bwd;wochentag#kal;stunden_pro_tag#bwd;la_eigene#bwd;as_kal#bwd;'));
    assert.ok(lines.includes('21;u_lod_bwd_buchung_standard;abrechnung_zeitraum#bwd;pnr#bwd;bs_wert_butab#bwd;bs_nr#bwd;la_eigene#bwd;'));
    const data = lines.slice(lines.indexOf('[Bewegungsdaten]') + 1).filter((l) => /^2[01];01\.10\.2026;471[12];/.test(l));
    assert.deepEqual(data, [
      '21;01.10.2026;4711;13,00;01;100;',
      '20;01.10.2026;4711;07;41;Mi;8,00;200;U;',
      '20;01.10.2026;4711;08;41;Do;8,00;200;U;',
      '20;01.10.2026;4711;09;41;Fr;8,00;210;K;',
      '20;01.10.2026;4712;12;42;Mo;4,00;;U;',
    ]);
    assert.match(text, /\* Hinweis: Olaf Ohnenummer: Personalnummer „A-17“ passt nicht zu LODAS/);
    assert.match(text, /\* Hinweis: Abwesenheitsart „Kind krank“ hat keinen LODAS-Ausfallschlüssel – 1 Tage nicht übergeben/);
    assert.match(r.data.message, /LODAS-Datei für 10\/2026: \d+ Mitarbeiter/);
    // Nachweis mit Datei
    const rec = (await admin.get('/models/payroll_export?limit=5')).data.items[0];
    assert.equal(rec.month, '2026-10-01');
    assert.ok(rec.employees >= 2 && Number(rec.hours) >= 13 && Number(rec.absenceDays) >= 3.5, JSON.stringify(rec));
    assert.match(rec.warnings, /Ohnenummer/);
    const files = (await admin.get(`/models/payroll_export/${rec.id}/attachments`)).data;
    assert.equal(files[0]?.name ?? files.items?.[0]?.name, 'LODAS_1234567_12345_2026-10.txt');
    assert.equal((await admin.del(`/models/payroll_export/${rec.id}`)).status, 409, 'Nachweis bleibt');
    const fileId = files[0]?.id ?? files.items?.[0]?.id;
    assert.equal((await admin.del(`/attachments/${fileId}`)).status, 409, 'Datei bleibt');
    assert.equal((await admin.post('/models/payroll_export', { month: '2026-10-01' })).status, 400);
  });

  test('Je Tag (Kalendarium): Arbeitsstunden tageweise; zweiter Export desselben Monats wird angemerkt; Monteur darf nicht', async () => {
    await admin.patch('/models/company/1', { lodasHoursMode: 'daily' });
    const r = await listAct('lodas', { month: '2026-10-01' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const text = new TextDecoder('windows-1252').decode(Buffer.from(r.data.file.base64, 'base64'));
    const data = text.split('\r\n').filter((l) => /^2[01];01\.10\.2026;471[12];/.test(l));
    assert.deepEqual(data.slice(0, 2), ['20;01.10.2026;4711;05;41;Mo;8,00;100;;', '20;01.10.2026;4711;06;41;Di;5,00;100;;']);
    assert.ok(!data.some((l) => l.startsWith('21;')));
    assert.match(text, /gab es schon einen Export/);
    const roles = (await admin.get('/models/role?limit=50')).data.items;
    await admin.post('/models/user', { name: 'Lohn Leser', login: 'lohn.monteur@example.com', password: 'geheim-1234', companyId: 1, roleIds: [roles.find((x) => x.name === 'Monteur').id] });
    const m = await login('lohn.monteur@example.com', 'geheim-1234');
    assert.equal((await m.post('/models/payroll_export/list-actions/lodas', { month: '2026-10-01' })).status, 403);
  });
});

describe('Lohn: Zuschläge, Überstundenauszahlung, Kostenstellen', () => {
  const act = (model, id, key, body = {}) => admin.post(`/models/${model}/${id}/actions/${key}`, body);
  const listAct = (body) => admin.post('/models/payroll_export/list-actions/lodas', body);
  const textOf = (r) => new TextDecoder('windows-1252').decode(Buffer.from(r.data.file.base64, 'base64'));
  const linesOf = (text, pnr) => text.split('\r\n').filter((l) => new RegExp(`^2[12];01\\.\\d\\d\\.20\\d\\d;${pnr};`).test(l));
  const add = async (employeeId, a, b) => {
    const r = await admin.post('/models/attendance', { employeeId, checkIn: a, checkOut: b, note: 'Test Lohn' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
  };
  let night, surplus, split, rules;

  before(async () => {
    assert.equal((await admin.patch('/models/company/1', { datevConsultantNumber: '1234567', datevClientNumber: '12345', lodasHoursWageType: '100', lodasHoursMode: 'sum', lodasOvertimeWageType: null, lodasCostCenters: false, lodasDefaultCostCenter: null })).status, 200);
    const mk = async (n, pnr) => (await admin.post('/models/employee', { firstName: n, lastName: 'Lohnblock', personnelNumber: pnr, weeklyHours: '40', entryDate: '2020-01-01', wageType: 'hourly' })).data;
    night = await mk('Nora', '5001');
    surplus = await mk('Uwe', '5002');
    split = await mk('Kai', '5003');
    rules = (await admin.get('/models/payroll_surcharge?limit=50')).data.items;
  });

  after(async () => {
    await admin.patch('/models/company/1', { lodasCostCenters: false, lodasDefaultCostCenter: null, lodasHoursMode: 'sum', lodasOvertimeWageType: null });
  });

  test('Standard-Zuschlagsregeln sind angelegt und frei bearbeitbar; fehlerhafte Werte lehnt die Datenbank ab', async () => {
    const names = rules.map((r) => r.name);
    for (const n of ['Nachtarbeit', 'Sonntagsarbeit', 'Feiertagsarbeit']) assert.ok(names.some((x) => x.startsWith(n)), n);
    const r = rules[0];
    assert.equal((await admin.patch(`/models/payroll_surcharge/${r.id}`, { timeFrom: '25:00' })).status, 400);
    assert.equal((await admin.patch(`/models/payroll_surcharge/${r.id}`, { weekdays: '8' })).status, 400);
    assert.equal((await admin.patch(`/models/payroll_surcharge/${r.id}`, { percent: '-5' })).status, 400);
  });

  test('Zuschlagsstunden: Nacht über Mitternacht, Sonntag, Feiertag, Heiligabend – als Monatssumme je Lohnart', async () => {
    const wt = { Nachtarbeit: '910', Sonntagsarbeit: '911', Feiertagsarbeit: '912', Heiligabend: '913' };
    for (const r of rules) {
      const key = Object.keys(wt).find((k) => r.name.startsWith(k));
      if (key) assert.equal((await admin.patch(`/models/payroll_surcharge/${r.id}`, { wageType: wt[key] })).status, 200);
    }
    await add(night.id, '2025-12-07T08:00:00+01:00', '2025-12-07T12:00:00+01:00'); // Sonntag 4 Std.
    await add(night.id, '2025-12-09T22:00:00+01:00', '2025-12-10T02:00:00+01:00'); // 23–02 Uhr = 3 Std. Nacht
    await add(night.id, '2025-12-24T15:00:00+01:00', '2025-12-24T19:00:00+01:00'); // Heiligabend ab 14 Uhr: 4 Std.
    await add(night.id, '2025-12-25T08:00:00+01:00', '2025-12-25T12:00:00+01:00'); // Feiertag: 4 Std.
    const r = await listAct({ month: '2025-12-15' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const l = linesOf(textOf(r), '5001');
    assert.ok(l.includes('21;01.12.2025;5001;4,00;01;911;'), l.join('\n'));
    assert.ok(l.includes('21;01.12.2025;5001;3,00;01;910;'), l.join('\n'));
    assert.ok(l.includes('21;01.12.2025;5001;4,00;01;912;'), l.join('\n'));
    assert.ok(l.includes('21;01.12.2025;5001;4,00;01;913;'), l.join('\n'));
    assert.ok(Number(r.data.record?.surchargeHours ?? 0) >= 0);
    const rec = (await admin.get('/models/payroll_export?limit=1')).data.items[0];
    assert.ok(Number(rec.surchargeHours) >= 15, JSON.stringify(rec));
  });

  test('Mitarbeiter ohne Zuschläge (Haken aus) und Regeln ohne Lohnart: keine Zeile bzw. Hinweis', async () => {
    const heil = rules.find((r) => r.name.startsWith('Heiligabend'));
    assert.equal((await admin.patch(`/models/payroll_surcharge/${heil.id}`, { wageType: null })).status, 200);
    let r = await listAct({ month: '2025-12-15' });
    assert.match(textOf(r), /\* Hinweis: Zuschlagsart „Heiligabend[^“]*“ hat keine LODAS-Lohnart/);
    assert.ok(!linesOf(textOf(r), '5001').some((x) => x.endsWith(';913;')));
    assert.equal((await admin.patch(`/models/employee/${night.id}`, { surchargeEligible: false })).status, 200);
    r = await listAct({ month: '2025-12-15' });
    assert.ok(!linesOf(textOf(r), '5001').some((x) => /;91\d;$/.test(x)));
    assert.equal((await admin.patch(`/models/employee/${night.id}`, { surchargeEligible: true })).status, 200);
  });

  test('Lohnvorschau: gleiche Zahlen ohne zu speichern; nur mit Berechtigung', async () => {
    const before = (await admin.get('/models/payroll_export?limit=100')).data.total;
    const p = await admin.get('/payroll/preview?month=2025-12');
    assert.equal(p.status, 200, JSON.stringify(p.data));
    assert.equal((await admin.get('/models/payroll_export?limit=100')).data.total, before, 'nichts gespeichert');
    assert.equal((await admin.get('/payroll/preview?month=12-2025')).status, 400);
    const roles = (await admin.get('/models/role?limit=50')).data.items;
    await admin.post('/models/user', { name: 'Vorschau Monteur', login: 'vorschau@example.com', password: 'geheim-1234', companyId: 1, roleIds: [roles.find((x) => x.name === 'Monteur').id] });
    const m = await login('vorschau@example.com', 'geheim-1234');
    assert.equal((await m.get('/payroll/preview?month=2025-12')).status, 403);
  });

  test('Überstundenauszahlung: Antrag, Freigabe kürzt das Zeitkonto, mehr als vorhanden wird abgelehnt, Stornieren stellt zurück', async () => {
    await add(surplus.id, '2025-11-03T06:00:00+01:00', '2025-11-03T18:00:00+01:00');
    await add(surplus.id, '2025-11-04T06:00:00+01:00', '2025-11-04T18:00:00+01:00');
    const minutes = async () => Number((await admin.get(`/models/employee/${surplus.id}`)).data.overtimeMinutes);
    const start = await minutes();
    assert.ok(start >= 240, `Zeitkonto ${start}`);
    const p = await admin.post('/models/overtime_payout', { employeeId: surplus.id, month: '2025-11-01', hours: '1.5' });
    assert.equal(p.status, 201, JSON.stringify(p.data));
    assert.match(p.data.name, /Überstundenauszahlung Uwe Lohnblock 11\/2025/);
    assert.equal(p.data.state, 'requested');
    assert.equal(await minutes(), start, 'Antrag allein ändert nichts');
    assert.equal((await admin.post('/models/overtime_payout', { employeeId: surplus.id, month: '2025-11-01', hours: '0' })).status, 400);
    // zu viel
    const big = (await admin.post('/models/overtime_payout', { employeeId: surplus.id, month: '2025-11-01', hours: '150' })).data;
    const bad = await act('overtime_payout', big.id, 'approve');
    assert.equal(bad.status, 409);
    assert.match(JSON.stringify(bad.data), /Zeitkonto reicht nicht/);
    assert.equal((await act('overtime_payout', big.id, 'reject', { reason: 'zu viel' })).status, 200);
    // Freigabe
    assert.equal((await act('overtime_payout', p.data.id, 'approve')).status, 200);
    assert.equal(await minutes(), start - 90);
    assert.equal((await admin.del(`/models/overtime_payout/${p.data.id}`)).status, 409, 'freigegebene Auszahlung bleibt');
    { const c = await act('overtime_payout', p.data.id, 'cancel'); assert.equal(c.status, 200, JSON.stringify(c.data)); }
    assert.equal(await minutes(), start);
    // storniert ist endgültig – neuer Antrag
    assert.equal((await act('overtime_payout', p.data.id, 'approve')).status, 409);
    // eigene Auszahlung nicht selbst genehmigen oder ablehnen (Logik-Prüfung 2026, wie Urlaub und Spesen)
    const cl = new pg.Client(DB);
    await cl.connect();
    try {
      const prev = (await cl.query('SELECT user_id FROM employees WHERE id = $1', [surplus.id])).rows[0].user_id;
      const me = (await cl.query(`SELECT id FROM users WHERE login = 'admin@example.com'`)).rows[0].id;
      const mine = (await cl.query('UPDATE employees SET user_id = NULL WHERE user_id = $1 RETURNING id', [me])).rows.map((r) => r.id);
      await cl.query('UPDATE employees SET user_id = $1 WHERE id = $2', [me, surplus.id]);
      const own = (await admin.post('/models/overtime_payout', { employeeId: surplus.id, month: '2025-11-01', hours: '0.5' })).data;
      for (const [key, body] of [['approve', {}], ['reject', { reason: 'x' }]]) {
        const r = await act('overtime_payout', own.id, key, body);
        assert.equal(r.status, 409, `${key}: ${JSON.stringify(r.data)}`);
        assert.match(r.data.message, /eigene Überstundenauszahlung entscheidet jemand anderes/);
      }
      assert.equal((await act('overtime_payout', own.id, 'cancel')).status, 200, 'zurückziehen geht');
      await cl.query('UPDATE employees SET user_id = $1 WHERE id = $2', [prev, surplus.id]);
      if (mine.length) await cl.query('UPDATE employees SET user_id = $1 WHERE id = ANY($2)', [me, mine]);
    } finally {
      await cl.end();
    }
    const again = (await admin.post('/models/overtime_payout', { employeeId: surplus.id, month: '2025-11-01', hours: '1.5' })).data;
    assert.equal((await act('overtime_payout', again.id, 'approve')).status, 200);
    assert.equal(await minutes(), start - 90);
  });

  test('Lohnexport: Auszahlung als Stunden mit eigener Lohnart, ohne Lohnart Hinweis; danach gesperrt', async () => {
    let r = await listAct({ month: '2025-11-20' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(textOf(r), /Für ausgezahlte Überstunden fehlt die LODAS-Lohnart/);
    assert.ok(!linesOf(textOf(r), '5002').some((l) => l.endsWith(';920;')));
    assert.equal((await admin.patch('/models/company/1', { lodasOvertimeWageType: '920' })).status, 200);
    r = await listAct({ month: '2025-11-20' });
    assert.ok(linesOf(textOf(r), '5002').includes('21;01.11.2025;5002;1,50;01;920;'), linesOf(textOf(r), '5002').join('\n'));
    const pay = (await admin.get(`/models/overtime_payout?employeeId=${surplus.id}&limit=10`)).data.items.find((x) => x.state === 'approved');
    assert.ok(pay.exportedIn, 'als übergeben markiert');
    assert.equal((await act('overtime_payout', pay.id, 'cancel')).status >= 400, true, 'nach Export gesperrt');
    // nicht noch einmal exportieren
    r = await listAct({ month: '2025-11-20' });
    assert.ok(!linesOf(textOf(r), '5002').some((l) => l.endsWith(';920;')));
  });

  test('Kostenstellen: Stunden nach Einsätzen auf die Kostenstelle des Projekts, Rest auf die Standard-Kostenstelle; nur bei Monatssumme', async () => {
    const pa = (await admin.post('/models/project', { name: 'KST Projekt A', state: 'active', costCenter: '4100' })).data;
    const pb = (await admin.post('/models/project', { name: 'KST Projekt B', state: 'active', costCenter: '4200' })).data;
    for (const [p, a, b] of [[pa, '2025-10-13T08:00:00+02:00', '2025-10-13T12:00:00+02:00'], [pb, '2025-10-13T12:00:00+02:00', '2025-10-13T16:00:00+02:00']]) {
      const x = await admin.post('/models/assignment', { employeeId: split.id, projectId: p.id, start: a, end: b });
      assert.equal(x.status, 201, JSON.stringify(x.data));
    }
    await add(split.id, '2025-10-13T08:00:00+02:00', '2025-10-13T16:00:00+02:00');
    await add(split.id, '2025-10-14T08:00:00+02:00', '2025-10-14T12:00:00+02:00'); // kein Einsatz
    const days = (await admin.get('/models/attendance_day?limit=500')).data.items.filter((x) => x.employeeId === split.id || x.employeeId?.id === split.id);
    const net = (d) => days.find((x) => x.day === d).netMinutes;
    const h = (m) => (Math.round(m / 0.6) / 100).toFixed(2).replace('.', ',');

    // aus: keine Satzart 22
    let r = await listAct({ month: '2025-10-20' });
    assert.ok(!textOf(r).includes('\r\n22;'));
    assert.ok(!textOf(r).includes('kostenstelle#bwd'));

    assert.equal((await admin.patch('/models/company/1', { lodasCostCenters: true, lodasDefaultCostCenter: '4000' })).status, 200);
    r = await listAct({ month: '2025-10-20' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const t = textOf(r);
    assert.ok(t.includes('kostenstelle#bwd'));
    const l = linesOf(t, '5003');
    const half = net('2025-10-13') / 2;
    assert.ok(l.includes(`22;01.10.2025;5003;${h(half)};01;100;4100;`), l.join('\n'));
    assert.ok(l.includes(`22;01.10.2025;5003;${h(half)};01;100;4200;`), l.join('\n'));
    assert.ok(l.includes(`22;01.10.2025;5003;${h(net('2025-10-14'))};01;100;4000;`), l.join('\n'));
    assert.ok(!l.some((x) => x.startsWith('21;') && x.endsWith(';100;')), 'keine doppelte Stundenzeile');

    // je Tag: Hinweis, keine Kostenstellen
    assert.equal((await admin.patch('/models/company/1', { lodasHoursMode: 'daily' })).status, 200);
    r = await listAct({ month: '2025-10-20' });
    assert.match(textOf(r), /Kostenstellen werden nur bei „Stunden als Monatssumme“ übergeben/);
    assert.ok(!textOf(r).includes('\r\n22;'));
    assert.equal((await admin.patch('/models/company/1', { lodasHoursMode: 'sum', lodasCostCenters: false })).status, 200);
  });
});

describe('Lohn: Stammdaten-Übergabe an LODAS', () => {
  const master = (scope) => admin.post('/models/payroll_master_export/list-actions/master', { scope });
  const textOf = (r) => new TextDecoder('windows-1252').decode(Buffer.from(r.data.file.base64, 'base64'));
  let emp;

  before(async () => {
    await admin.patch('/models/company/1', { datevConsultantNumber: '1234567', datevClientNumber: '12345' });
    emp = (await admin.post('/models/employee', { firstName: 'Märta', lastName: 'Stamm "Neu"', personnelNumber: '6001', weeklyHours: '38.5', entryDate: '2026-11-01', birthday: '1990-03-07', privateStreet: 'Gartenweg', privateHouseNumber: '4a', privateZip: '45721', privateCity: 'Haltern am See' })).data;
    await admin.post('/models/employee', { firstName: 'Lückenhaft', lastName: 'Daten', personnelNumber: '6002', entryDate: '2026-11-01' });
    await admin.post('/models/employee', { firstName: 'Falsch', lastName: 'Nummer', personnelNumber: 'AB-9' });
  });

  test('Datei mit Satzbeschreibung, korrekt maskierten Texten, deutschen Datumsangaben; Hinweise bei Lücken und ungültiger Nummer', async () => {
    const r = await master('new');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const t = textOf(r);
    assert.ok(t.includes('[Satzbeschreibung]\r\n11;u_lod_psd_mitarbeiter;pnr#psd;'));
    assert.ok(t.includes('11;6001;"Stamm ""Neu""";"Märta";07.03.1990;"Gartenweg";"4a";"45721";"Haltern am See";01.11.2026;;38,50;'), t);
    assert.ok(t.includes('11;6002;"Daten";"Lückenhaft";;;;;;01.11.2026;;;'), t);
    assert.match(t, /\* Hinweis: Lückenhaft Daten: Geburtsdatum, Anschrift fehlt/);
    assert.match(t, /\* Hinweis: Falsch Nummer: Personalnummer „AB-9“ passt nicht zu LODAS/);
    assert.ok(!t.includes(';AB-9;'));
    const rec = (await admin.get('/models/payroll_master_export?limit=1')).data.items[0];
    assert.equal(rec.scope, 'new');
    assert.ok(rec.employees >= 2 && /Falsch Nummer/.test(rec.warnings));
    const files = (await admin.get(`/models/payroll_master_export/${rec.id}/attachments`)).data;
    assert.match(files[0]?.name ?? files.items?.[0]?.name, /^LODAS_Stammdaten_1234567_12345_/);
    assert.equal((await admin.del(`/models/payroll_master_export/${rec.id}`)).status, 409, 'Nachweis bleibt');
    assert.ok((await admin.get(`/models/employee/${emp.id}`)).data.lodasSyncedAt, 'Übergabezeitpunkt am Mitarbeiter');
  });

  test('zweiter Lauf: nur noch Geänderte; ändert sich die Anschrift, geht der Mitarbeiter wieder mit; „Alle“ übergibt jeden', async () => {
    const again = await master('new');
    assert.equal(again.status, 400, 'nichts Neues bis auf den Fehlerhaften');
    assert.match(JSON.stringify(again.data), /nichts|keine neuen|Falsch|Personalnummer/);
    assert.equal((await admin.patch(`/models/employee/${emp.id}`, { privateCity: 'Dülmen' })).status, 200);
    const r = await master('new');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const t = textOf(r);
    assert.ok(t.includes(';"Dülmen";'));
    assert.ok(!t.includes('11;6002;'), 'Unveränderte nicht noch einmal');
    const all = await master('all');
    assert.equal(all.status, 200);
    assert.ok(textOf(all).includes('11;6002;') && textOf(all).includes('11;6001;'));
    // Bemerkung ändern ist keine Stammdatenänderung
    await admin.patch(`/models/employee/${emp.id}`, { notes: 'egal' });
    assert.equal((await master('new')).status, 400);
  });

  test('ohne DATEV-Nummern kein Export; Monteur darf nicht; Personal darf', async () => {
    await admin.patch('/models/company/1', { datevConsultantNumber: null });
    const r = await master('all');
    assert.equal(r.status, 400);
    assert.match(r.data.message, /Beraternummer/);
    await admin.patch('/models/company/1', { datevConsultantNumber: '1234567' });
    const roles = (await admin.get('/models/role?limit=50')).data.items;
    const mk = async (name, login, role) => {
      await admin.post('/models/user', { name, login, password: 'geheim-1234', companyId: 1, roleIds: [roles.find((x) => x.name === role).id] });
      return login_(login);
    };
    const login_ = (l) => login(l, 'geheim-1234');
    const m = await mk('Stamm Monteur', 'stamm.monteur@example.com', 'Monteur');
    assert.equal((await m.post('/models/payroll_master_export/list-actions/master', { scope: 'all' })).status, 403);
    const hr = await mk('Stamm Personal', 'stamm.personal@example.com', 'Personal');
    assert.equal((await hr.post('/models/payroll_master_export/list-actions/master', { scope: 'all' })).status, 200);
  });
});

describe('Monatsliste (Arbeitszeitnachweis) als PDF', () => {
  const raw = async (token, url) => {
    const res = await fetch(BASE + url, { headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, type: res.headers.get('content-type'), disposition: res.headers.get('content-disposition'), data: Buffer.from(await res.arrayBuffer()) };
  };
  const pdfText = async (data) => {
    const { readDocument } = createRequire(import.meta.url)('../dist/inbox/reader.js');
    return (await readDocument({ name: 'x.pdf', mimeType: 'application/pdf', data })).text.replace(/\s+/g, ' ');
  };
  const token = async (l, p) => (await call(null, 'POST', '/auth/login', { login: l, password: p })).data.token;

  test('Personal: Liste eines Mitarbeiters mit Tagen, Abwesenheiten, Summen und Unterschriftsfeldern', async () => {
    const hans = (await admin.get('/models/employee?q=Stunde')).data.items.find((e) => e.personnelNumber === '4711');
    const t = await token('admin@example.com', 'test-admin-1');
    const r = await raw(t, `/attendance/timesheet?month=2026-10&employees=${hans.id}`);
    assert.equal(r.status, 200);
    assert.equal(r.type, 'application/pdf');
    assert.match(r.disposition, /Arbeitszeitnachweis_2026-10_Hans-Stunde\.pdf/);
    const text = await pdfText(r.data);
    for (const s of ['Arbeitszeitnachweis', 'Hans Stunde', 'Personalnr. 4711', 'Mo 05.10.', '07:00–15:30', 'Urlaub', 'Krankheit', 'Tag der Deutschen Einheit', 'Datum, Mitarbeiter/in', 'Datum, Arbeitgeber']) {
      assert.ok(text.includes(s), `fehlt: ${s}`);
    }
    // 8:00 + 5:00 gearbeitet, 3 Tage angerechnet
    assert.match(text, /Arbeitszeit \(netto, nach Pausen\) 13:00 Std\./);
    assert.match(text, /Abwesenheit angerechnet 24:00 Std\./);
    assert.match(text, /Urlaub im Monat 2 Tage/);
    assert.match(text, /Krankheit im Monat 1 Tag\b/);
  });

  test('alle auf einmal (eine Seite je Mitarbeiter), Listenaktion in der Tagesübersicht; Monteur nur die eigene', async () => {
    const r = await admin.post('/models/attendance_day/list-actions/timesheet', { month: '2026-10-20' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /Arbeitszeitnachweise für 10\/2026/);
    assert.equal(r.data.file.mimeType, 'application/pdf');
    const all = await pdfText(Buffer.from(r.data.file.base64, 'base64'));
    assert.ok(all.includes('Hans Stunde') && all.includes('Gabi Gehalt'));

    const roles = (await admin.get('/models/role?limit=50')).data.items;
    const u = (await admin.post('/models/user', { name: 'Mona Monat', login: 'mona@example.com', password: 'geheim-1234', companyId: 1, roleIds: [roles.find((x) => x.name === 'Monteur').id] })).data;
    const emp = (await admin.post('/models/employee', { firstName: 'Mona', lastName: 'Monat', weeklyHours: '40', userId: u.id, entryDate: '2020-01-01' })).data;
    await admin.post('/models/attendance', { employeeId: emp.id, checkIn: '2026-10-14T06:00:00+02:00', checkOut: '2026-10-14T14:30:00+02:00', note: 'Test' });
    const t = await token('mona@example.com', 'geheim-1234');
    const own = await raw(t, '/attendance/self/timesheet?month=2026-10');
    assert.equal(own.status, 200);
    const text = await pdfText(own.data);
    assert.ok(text.includes('Mona Monat') && text.includes('06:00–14:30') && text.includes('vor Arbeitsbeginn'));
    assert.ok(!text.includes('Hans Stunde'));
    // fremde Listen nicht
    assert.equal((await raw(t, '/attendance/timesheet?month=2026-10')).status, 403);
    assert.equal((await raw(t, '/attendance/self/timesheet?month=13-2026')).status, 400);
  });
});

describe('Faktura: Zahlungen, Skonto, Kontoauszug, E-Mail-Versand, Aufmaßblätter', () => {
  const act = (model, id, key, body = {}) => admin.post(`/models/${model}/${id}/actions/${key}`, body);
  const TODAY = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  const plus = (d, n) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);
  let kunde, kunde2, token;
  const invoiceFor = async (partnerId, net, extra = {}) => {
    const o = (await admin.post('/models/sale_order', { partnerId, billingMethod: 'ordered' })).data.id;
    await admin.post('/models/sale_order_line', { orderId: o, description: 'Pauschale Netzarbeiten', quantity: '1', unitPrice: String(net) });
    await act('sale_order', o, 'confirm');
    const id = (await act('sale_order', o, 'invoice', { invoiceType: 'standard', basis: 'ordered', ...extra })).data.open.id;
    const p = await act('invoice', id, 'post');
    assert.equal(p.status, 200, JSON.stringify(p.data));
    return p.data.record;
  };
  const camt = (entries) => `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"><BkToCstmrStmt><GrpHdr><MsgId>M1</MsgId><CreDtTm>${TODAY}T18:00:00</CreDtTm></GrpHdr>
<Stmt><Id>STMT-${entries.id}</Id><ElctrncSeqNb>${entries.seq ?? 1}</ElctrncSeqNb><Acct><Id><IBAN>${entries.iban ?? 'DE89370400440532013000'}</IBAN></Id></Acct>
<Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">1000.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>${TODAY}</Dt></Dt></Bal>
<Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">5000.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>${TODAY}</Dt></Dt></Bal>
${entries.lines.map((e, i) => `<Ntry><Amt Ccy="EUR">${e.amount}</Amt><CdtDbtInd>${e.dir ?? 'CRDT'}</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>${e.date ?? TODAY}</Dt></BookgDt><ValDt><Dt>${e.date ?? TODAY}</Dt></ValDt><AcctSvcrRef>REF-${entries.id}-${i}</AcctSvcrRef>
<NtryDtls><TxDtls><Refs><EndToEndId>${e.e2e ?? 'NOTPROVIDED'}</EndToEndId></Refs><RltdPties>${(e.dir ?? 'CRDT') === 'CRDT' ? `<Dbtr><Pty><Nm>${e.name}</Nm></Pty></Dbtr><DbtrAcct><Id><IBAN>${e.iban ?? 'DE75512108001245126199'}</IBAN></Id></DbtrAcct>` : `<Cdtr><Pty><Nm>${e.name}</Nm></Pty></Cdtr><CdtrAcct><Id><IBAN>${e.iban ?? 'DE75512108001245126199'}</IBAN></Id></CdtrAcct>`}</RltdPties>
<RmtInf><Ustrd>${e.text}</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>`).join('\n')}
</Stmt></BkToCstmrStmt></Document>`;
  const upload = (xml, name = 'auszug.xml') => admin.post('/bank/statements', { name, data: Buffer.from(xml).toString('base64') });

  before(async () => {
    token = (await call(null, 'POST', '/auth/login', { login: 'admin@example.com', password: 'test-admin-1' })).data.token;
    kunde = (await admin.post('/models/partner', { name: 'Gemeindewerke Skonto', isCustomer: true, street: 'Markt 1', zip: '59425', city: 'Unna', email: 'info@gw.example', invoiceEmail: 'rechnung@gw.example, buchhaltung@gw.example', paymentTermDays: 30, skontoDays: 10, skontoPercent: '2' })).data;
    assert.equal(kunde.skontoDays, 10);
    kunde2 = (await admin.post('/models/partner', { name: 'Wohnbau Ruhr GmbH', isCustomer: true, street: 'Allee 9', zip: '44139', city: 'Dortmund', email: 'zahlung@wb.example', paymentTermDays: 14 })).data;
    await admin.post('/models/partner_bank', { partnerId: kunde2.id, iban: 'DE02300209000106531065' });
  });

  test('Skonto in Rechnung, PDF-Text und XRechnung', async () => {
    const inv = await invoiceFor(kunde.id, 1000);
    assert.equal(inv.skontoDays, 10);
    assert.equal(inv.skontoUntil, plus(inv.invoiceDate, 10));
    assert.equal(inv.skontoAmount, '23.80');
    assert.equal(inv.amountResidual, '1190.00');
    const files = (await admin.get(`/models/invoice/${inv.id}/attachments`)).data;
    const xml = await (await fetch(`${BASE}/attachments/${files.find((f) => f.purpose === 'xrechnung').id}`, { headers: { authorization: `Bearer ${token}` } })).text();
    assert.match(xml, /\n#SKONTO#TAGE=10#PROZENT=2\.00#\n<\/ram:Description>/);
    assert.match(xml, /rechnung@gw\.example/, 'BT-49: Rechnungsadresse');
  });

  test('Teilzahlung, zu viel abgelehnt, Skonto auf den Rest, Zahlung zurücknehmen', async () => {
    const inv = await invoiceFor(kunde.id, 1000);
    // Vorschlag im Dialog: mit Skonto
    const d = (await admin.get(`/models/invoice/${inv.id}/actions/pay/defaults`)).data;
    assert.deepEqual([d.amount, d.rest], ['1166.20', 'skonto']);
    let r = await act('invoice', inv.id, 'pay', { date: TODAY, amount: '500', rest: 'open' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /Teilzahlung erfasst – offen noch 690,00/);
    assert.equal(r.data.record.state, 'posted');
    assert.equal(r.data.record.amountPaid, '500.00');
    // mehr als offen
    assert.equal((await act('invoice', inv.id, 'pay', { date: TODAY, amount: '700', rest: 'open' })).status, 409);
    // Skonto nach Ablauf der Frist lehnt die Datenbank ab
    r = await act('invoice', inv.id, 'pay', { date: plus(TODAY, 11), amount: '670', rest: 'skonto' });
    assert.equal(r.status, 409);
    assert.match(r.data.message, /Skontofrist .* abgelaufen/);
    // mehr Skonto als vereinbart
    assert.equal((await act('invoice', inv.id, 'pay', { date: TODAY, amount: '600', rest: 'skonto' })).status, 409);
    r = await act('invoice', inv.id, 'pay', { date: TODAY, amount: '666.20', rest: 'skonto' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.record.state, 'paid');
    assert.equal(r.data.record.amountResidual, '0.00');
    const pays = (await admin.get(`/models/invoice_payment?f.invoiceId=${inv.id}`)).data.items;
    assert.deepEqual(pays.map((p) => [p.amount, p.writeoff, p.writeoffReason]).sort(), [['500.00', '0.00', null], ['666.20', '23.80', 'skonto']]);
    // Zahlungen sind unveränderlich – zurücknehmen geht
    assert.equal((await admin.patch(`/models/invoice_payment/${pays[0].id}`, { amount: '1' })).status, 409);
    r = await act('invoice_payment', pays.find((p) => p.writeoff === '23.80').id, 'remove');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const back = (await admin.get(`/models/invoice/${inv.id}`)).data;
    assert.equal(back.state, 'posted');
    assert.equal(back.amountResidual, '690.00');
    assert.equal(back.paidAt, null);
    // Mahnung zeigt den Rest – Zahlung auf Entwürfe gibt es nicht
    const c = new pg.Client(DB);
    await c.connect();
    const draft = (await c.query(`SELECT id FROM invoices WHERE state = 'draft' LIMIT 1`)).rows[0];
    if (draft) await assert.rejects(c.query(`INSERT INTO invoice_payments (invoice_id, date, amount) VALUES ($1, current_date, 1)`, [draft.id]), /gebuchten Rechnungen/);
    await c.end();
  });

  test('Logikprüfung 2, Punkt 10: Skonto insgesamt nur einmal – auch wenn eine frühere Teilzahlung zurückgenommen wird', async () => {
    const inv = await invoiceFor(kunde.id, 1000); // 1190,00, Skonto 23,80
    assert.equal((await act('invoice', inv.id, 'pay', { date: TODAY, amount: '500', rest: 'open' })).status, 200);
    let r = await act('invoice', inv.id, 'pay', { date: TODAY, amount: '666.20', rest: 'skonto' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.record.state, 'paid');
    // die erste Teilzahlung platzt: 500 € sind wieder offen, das Skonto ist aber schon abgezogen
    const pays = (await admin.get(`/models/invoice_payment?f.invoiceId=${inv.id}`)).data.items;
    r = await act('invoice_payment', pays.find((p) => p.amount === '500.00').id, 'remove');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal((await admin.get(`/models/invoice/${inv.id}`)).data.amountResidual, '500.00');
    // der Dialog schlägt kein zweites Skonto vor
    let d = (await admin.get(`/models/invoice/${inv.id}/actions/pay/defaults`)).data;
    assert.deepEqual([d.amount, d.rest], ['500.00', 'open']);
    // die Datenbank lehnt ein zweites Skonto ab und sagt, was schon abgezogen ist
    r = await act('invoice', inv.id, 'pay', { date: TODAY, amount: '476.20', rest: 'skonto' });
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.match(r.data.message, /Skonto höchstens 23[.,]80 € – davon sind mit früheren Zahlungen schon 23[.,]80 € abgezogen, möglich sind noch 0[.,]00 €/);
    // Bankabgleich: der offene Posten zeigt kein Skonto mehr; 476,20 € sind eine Teilzahlung, kein Ausgleich mit Skonto
    const items = (await admin.get(`/bank/open-items?q=${encodeURIComponent(inv.number)}`)).data.items;
    assert.equal(items.find((i) => i.id === inv.id).skontoAmount, 0);
    const up = await upload(camt({ id: 'SK10', lines: [{ amount: '476.20', name: 'GEMEINDEWERKE SKONTO', text: `RECHNUNG ${inv.number} ABZUEGLICH SKONTO` }] }));
    assert.equal(up.status, 201, JSON.stringify(up.data));
    assert.equal(up.data.statements[0].matched, 1);
    let after = (await admin.get(`/models/invoice/${inv.id}`)).data;
    assert.equal(after.state, 'posted');
    assert.equal(after.amountResidual, '23.80');
    // wird die Zahlung mit Skonto zurückgenommen, steht das Skonto wieder zur Verfügung
    r = await act('invoice_payment', pays.find((p) => p.writeoff === '23.80').id, 'remove');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    d = (await admin.get(`/models/invoice/${inv.id}/actions/pay/defaults`)).data;
    assert.deepEqual([d.amount, d.rest], ['690.00', 'skonto']);
    r = await act('invoice', inv.id, 'pay', { date: TODAY, amount: '690.00', rest: 'skonto' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    after = r.data.record;
    assert.equal(after.state, 'paid');
  });

  test('Storno einer teilweise bezahlten Rechnung: Gutschrift zeigt, was zu erstatten ist', async () => {
    const inv = await invoiceFor(kunde2.id, 500);
    await act('invoice', inv.id, 'pay', { date: TODAY, amount: '100', rest: 'open' });
    const r = await act('invoice', inv.id, 'reverse');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.record.state, 'cancelled');
    assert.equal(r.data.record.amountResidual, '0.00');
    const cn = (await admin.get(`/models/invoice/${r.data.open.id}`)).data;
    assert.equal(cn.state, 'posted');
    assert.equal(cn.amountResidual, '100.00', 'nur die Anzahlung wird erstattet');
    // Erstattung erfassen
    const e = await act('invoice', cn.id, 'pay', { date: TODAY, amount: '100', rest: 'open' });
    assert.equal(e.data.message, 'Erstattet');
    // Storno ohne Zahlung: Gutschrift ist sofort erledigt
    const inv2 = await invoiceFor(kunde2.id, 50);
    const cn2 = (await admin.get(`/models/invoice/${(await act('invoice', inv2.id, 'reverse')).data.open.id}`)).data;
    assert.equal(cn2.state, 'paid');
    assert.equal(cn2.amountResidual, '0.00');
  });

  test('Kontoauszug (camt.053): Nummer im Verwendungszweck, IBAN + Betrag mit Skonto, Eingangsrechnung, Dubletten', async () => {
    const a = await invoiceFor(kunde2.id, 250); // 297,50
    const b = await invoiceFor(kunde2.id, 400, {}); // 476,00 – kein Skonto beim Kunden 2
    await admin.patch(`/models/partner/${kunde2.id}`, { skontoDays: 7, skontoPercent: '3' });
    const c = await invoiceFor(kunde2.id, 1000); // 1190,00, Skonto 35,70
    assert.equal(c.skontoAmount, '35.70');
    const supplier = (await admin.post('/models/partner', { name: 'Tiefbau Lieferant OHG', isSupplier: true })).data;
    const vb = (await admin.post('/models/vendor_bill', { partnerId: supplier.id, vendorRef: 'TL-77812', invoiceDate: TODAY })).data;
    await admin.post('/models/vendor_bill_line', { billId: vb.id, description: 'Baggerstunden', quantity: '2', unitPrice: '100', taxRate: '19' });
    assert.equal((await act('vendor_bill', vb.id, 'approve', {})).status, 200);
    const xml = camt({
      id: 'A1',
      lines: [
        { amount: '297.50', name: 'WOHNBAU RUHR GMBH', iban: 'DE02300209000106531065', text: `RECHNUNG ${a.number.replace(/-/g, ' ')} VIELEN DANK` },
        { amount: '1154.30', name: 'WOHNBAU RUHR GMBH', iban: 'DE02300209000106531065', text: 'ZAHLUNG LT. RECHNUNG ABZGL. 3% SKONTO' },
        { amount: '77.77', name: 'UNBEKANNT', iban: 'DE91100000000123456789', text: 'SONSTIGES' },
        { amount: '12.50', dir: 'DBIT', name: 'BANK', iban: 'DE89370400440532013000', text: 'KONTOFUEHRUNG 10/2026' },
        { amount: '238.00', dir: 'DBIT', name: 'Tiefbau Lieferant OHG', text: 'RE TL-77812 KD 4711' },
        { amount: '100.00', name: 'WOHNBAU RUHR GMBH', iban: 'DE02300209000106531065', text: `TEILZAHLUNG ${b.number}` },
      ],
    });
    const r = await upload(xml);
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const st = r.data.statements[0];
    assert.equal(st.lines, 6);
    assert.equal(st.matched, 4, 'Nummer, IBAN+Betrag mit Skonto, Eingangsrechnung, Teilzahlung mit Nummer');
    assert.equal((await admin.get(`/models/invoice/${a.id}`)).data.state, 'paid');
    const cc = (await admin.get(`/models/invoice/${c.id}`)).data;
    assert.equal(cc.state, 'paid');
    const pc = (await admin.get(`/models/invoice_payment?f.invoiceId=${c.id}`)).data.items[0];
    assert.deepEqual([pc.amount, pc.writeoff, pc.writeoffReason], ['1154.30', '35.70', 'skonto']);
    assert.equal((await admin.get(`/models/invoice/${b.id}`)).data.amountResidual, '376.00');
    const bill = (await admin.get(`/models/vendor_bill/${vb.id}`)).data;
    assert.equal(bill.state, 'paid');
    assert.equal(bill.paidAt, TODAY);
    // offen: 77,77 (keine Vorschläge) und die Gebühr
    let open = (await admin.get('/bank/lines?state=open')).data.items.filter((l) => l.statementId === st.id);
    assert.deepEqual(open.map((l) => l.amount).sort(), ['-12.50', '77.77']);
    const fee = open.find((l) => l.amount === '-12.50');
    assert.equal((await admin.post(`/bank/lines/${fee.id}/ignore`, { note: 'Bankgebühr' })).status, 200);
    // 77,77 von Hand als Teilzahlung auf B, danach Zuordnung lösen
    const odd = open.find((l) => l.amount === '77.77');
    const items = (await admin.get(`/bank/open-items?q=${encodeURIComponent(b.number)}`)).data.items;
    assert.equal(items[0].id, b.id);
    let m = await admin.post(`/bank/lines/${odd.id}/assign`, { items: [{ model: 'invoice', id: b.id }] });
    assert.equal(m.status, 200, JSON.stringify(m.data));
    assert.equal(m.data.state, 'matched');
    assert.equal((await admin.get(`/models/invoice/${b.id}`)).data.amountResidual, '298.23');
    // doppelt zuordnen geht nicht
    assert.equal((await admin.post(`/bank/lines/${odd.id}/assign`, { items: [{ model: 'invoice', id: b.id }] })).status, 409);
    m = await admin.post(`/bank/lines/${odd.id}/unassign`);
    assert.equal(m.data.removed, 1);
    assert.equal((await admin.get(`/models/invoice/${b.id}`)).data.amountResidual, '376.00');
    // derselbe Auszug noch einmal: nichts doppelt
    const again = await upload(xml);
    assert.equal(again.data.statements[0].already, true);
    // überlappender Auszug mit einem bekannten und einem neuen Umsatz
    const over = await upload(camt({ id: 'A2', lines: [{ amount: '297.50', name: 'WOHNBAU RUHR GMBH', iban: 'DE02300209000106531065', text: `RECHNUNG ${a.number.replace(/-/g, ' ')} VIELEN DANK` }].map((l) => ({ ...l })) }));
    assert.equal(over.status, 201);
    // fremdes Konto
    const foreign = await upload(camt({ id: 'X', iban: 'DE44500105175407324931', lines: [{ amount: '1.00', name: 'x', text: 'y' }] }));
    assert.equal(foreign.status, 400);
    assert.match(foreign.data.message, /gehört zu keinem Ihrer Unternehmen/);
    // kein camt
    assert.equal((await upload('<x/>')).status, 400);
    // Bankumsätze bleiben unverändert, zugeordnete Auszüge lassen sich nicht löschen
    const cl = new pg.Client(DB);
    await cl.connect();
    await assert.rejects(cl.query('UPDATE bank_statement_lines SET amount = 1 WHERE id = $1', [odd.id]), /unverändert/);
    await cl.end();
    assert.equal((await admin.del(`/models/bank_statement/${st.id}`)).status, 409);
    const counts = (await admin.get('/bank/lines?state=all')).data.counts;
    assert.ok(counts.matched.n >= 4 && counts.ignored.n === 1);
  });

  test('Zuordnen: Rechnung oder Eingangsrechnung eines fremden Unternehmens gilt als nicht gefunden', async () => {
    const roles = (await admin.get('/models/role?limit=50')).data.items;
    await admin.post('/models/user', { name: 'Bianca Bank', login: 'bianca@example.com', password: 'bank-abgleich-1', companyId: 1, roleIds: [roles.find((r) => r.name === 'Faktura').id] });
    const bianca = await login('bianca@example.com', 'bank-abgleich-1');
    const c2 = (await admin.post('/models/company', { name: 'Fremdbank GmbH' })).data.id;
    const in2 = async (url, body) => {
      const res = await fetch(BASE + url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-kraken-company': String(c2), 'x-kraken-companies': String(c2) }, body: JSON.stringify(body) });
      return res.json();
    };
    const p2 = await in2('/models/partner', { name: 'Kunde und Lieferant der Fremdbank', isCustomer: true, isSupplier: true });
    assert.equal(p2.companyId, c2, JSON.stringify(p2));
    const o2 = await in2('/models/sale_order', { partnerId: p2.id, billingMethod: 'ordered' });
    await in2('/models/sale_order_line', { orderId: o2.id, description: 'Pauschale', quantity: '1', unitPrice: '10' });
    await in2(`/models/sale_order/${o2.id}/actions/confirm`, {});
    const inv2 = (await in2(`/models/sale_order/${o2.id}/actions/invoice`, { invoiceType: 'standard', basis: 'ordered' })).open.id;
    const bill2 = await in2('/models/vendor_bill', { partnerId: p2.id, vendorRef: 'FREMD-1', invoiceDate: TODAY });
    assert.equal(bill2.companyId, c2, JSON.stringify(bill2));
    const r = await upload(camt({ id: 'FREMD', lines: [{ amount: '12.34', name: 'Irgendwer', text: 'ohne Bezug' }] }));
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const line = (await admin.get('/bank/lines?state=open')).data.items.find((l) => l.statementId === r.data.statements[0].id);
    const assign = (who, model, id) => who.post(`/bank/lines/${line.id}/assign`, { items: [{ model, id }] });
    // fremdes Unternehmen und unbekannte Nummer: dieselbe Antwort
    for (const [model, id, text] of [['invoice', inv2, 'Rechnung nicht gefunden'], ['vendor_bill', bill2.id, 'Eingangsrechnung nicht gefunden']]) {
      const foreign = await assign(bianca, model, id);
      const missing = await assign(bianca, model, 99_999_999);
      assert.deepEqual([foreign.status, foreign.data.message], [404, text], JSON.stringify(foreign.data));
      assert.deepEqual([missing.status, missing.data.message], [404, text], JSON.stringify(missing.data));
    }
    // wer beide Unternehmen sieht, bekommt weiterhin den genauen Grund
    const both = await assign(admin, 'vendor_bill', bill2.id);
    assert.equal(both.status, 409, JSON.stringify(both.data));
    assert.match(both.data.message, /verschiedenen Unternehmen/);
    assert.ok((await admin.get('/bank/lines?state=open')).data.items.some((l) => l.id === line.id), 'nichts zugeordnet');
  });

  test('Kontoauszug (Issue #20): gleiche Buchungen ohne Bankreferenz bleiben beide, Fremdwährung nie automatisch', async () => {
    const own = String((await admin.get('/models/company/1')).data.iban).replace(/\s/g, '');
    const xmlOf = (id, entries) => `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"><BkToCstmrStmt><GrpHdr><MsgId>${id}</MsgId></GrpHdr>
<Stmt><Id>${id}</Id><Acct><Id><IBAN>${own}</IBAN></Id></Acct>
${entries.map((e) => `<Ntry><Amt Ccy="${e.ccy ?? 'EUR'}">${e.amount}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>${TODAY}</Dt></BookgDt>
<NtryDtls><TxDtls><RltdPties><Dbtr><Nm>${e.name}</Nm></Dbtr>${e.iban ? `<DbtrAcct><Id><IBAN>${e.iban}</IBAN></Id></DbtrAcct>` : ''}</RltdPties><RmtInf><Ustrd>${e.text}</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>`).join('\n')}
</Stmt></BkToCstmrStmt></Document>`;
    const cash = { amount: '500.00', name: 'BAREINZAHLUNG', text: 'BAREINZAHLUNG FILIALE' };
    let r = await upload(xmlOf('DUP-1', [cash, cash]));
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.statements[0].lines, 2, 'zwei echte Bareinzahlungen, nicht eine Dublette');
    assert.equal(r.data.statements[0].duplicates, 0);
    // überlappender Auszug (anderer Auszug, dieselben zwei Buchungen und eine dritte gleiche): nur die dritte ist neu
    r = await upload(xmlOf('DUP-2', [cash, cash, cash]));
    assert.equal(r.data.statements[0].lines, 1);
    assert.equal(r.data.statements[0].duplicates, 2);

    // 490,68 USD vom Konto des Kunden über genau den Rechnungsbetrag: in EUR wäre das eindeutig
    const inv = await invoiceFor(kunde2.id, 412.34);
    assert.equal(Number(inv.amountTotal), 490.68);
    r = await upload(xmlOf('USD-1', [{ amount: '490.68', ccy: 'USD', name: 'WOHNBAU RUHR GMBH', iban: 'DE02300209000106531065', text: 'ZAHLUNG' }]));
    assert.equal(r.data.statements[0].matched, 0, 'nicht automatisch');
    assert.match(r.data.statements[0].warning ?? '', /Umsätze in USD werden nicht automatisch zugeordnet/);
    const line = (await admin.get('/bank/lines?state=open')).data.items.find((l) => l.currency === 'USD');
    assert.ok(line);
    const sugg = line.suggestions.find((x) => x.id === inv.id);
    assert.ok(sugg, 'als Vorschlag da');
    assert.match(sugg.reason, /Achtung: Umsatz in USD/);
    assert.equal((await admin.post('/bank/rematch', {})).status, 200);
    assert.equal((await admin.get(`/models/invoice/${inv.id}`)).data.state, 'posted', 'auch der Neuabgleich bucht nicht');
  });

  test('Auftrag nicht doppelt abrechnen (Issue #20): zweiter Entwurf abgelehnt, Buchen prüft die Menge, Teil- und Mehrmengen bleiben', async () => {
    const order = async (qty) => {
      const o = (await admin.post('/models/sale_order', { partnerId: kunde2.id, billingMethod: 'ordered' })).data.id;
      await admin.post('/models/sale_order_line', { orderId: o, description: 'Kabel verlegen', quantity: String(qty), unitPrice: '10' });
      await act('sale_order', o, 'confirm');
      return o;
    };
    const bill = (o) => act('sale_order', o, 'invoice', { invoiceType: 'standard', basis: 'ordered' });
    const lineOf = async (inv) => (await admin.get(`/models/invoice_line?f.invoiceId=${inv}`)).data.items[0];

    // zwei Klicks: der zweite Entwurf würde dieselbe Menge noch einmal abrechnen
    const o1 = await order(10);
    const a = (await bill(o1)).data.open.id;
    let r = await bill(o1);
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.match(r.data.message, new RegExp(`schon in einem Rechnungsentwurf \\(Entwurf #${a}\\)`));

    // Teilrechnung: 4 von 10 im Entwurf → der nächste Entwurf bekommt die restlichen 6
    assert.equal((await admin.patch(`/models/invoice_line/${(await lineOf(a)).id}`, { quantity: '4' })).status, 200);
    const b = (await bill(o1)).data.open.id;
    assert.equal(Number((await lineOf(b)).quantity), 6);
    assert.equal((await act('invoice', a, 'post')).status, 200);
    assert.equal((await act('invoice', b, 'post')).status, 200, 'zusammen genau die Auftragsmenge');

    // Entwurf am Programm vorbei (z. B. gleichzeitig angelegt): Buchen lehnt die Doppelabrechnung ab
    const o2 = await order(5);
    const c = (await bill(o2)).data.open.id;
    const cl = new pg.Client(DB);
    await cl.connect();
    const d = (await admin.post('/models/invoice', { partnerId: kunde2.id, invoiceDate: TODAY })).data.id;
    await cl.query(`INSERT INTO invoice_lines (invoice_id, description, quantity, unit_price, tax_rate, order_line_id, sequence)
      SELECT $1, description, quantity, unit_price, tax_rate, order_line_id, sequence FROM invoice_lines WHERE invoice_id = $2`, [d, c]);
    await cl.end();
    assert.equal((await act('invoice', c, 'post')).status, 200);
    r = await act('invoice', d, 'post');
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.match(r.data.message, /ist schon mit 5 von 5 abgerechnet \(RE-.*\) – diese Rechnung käme auf 10/);

    // Mehrmenge: auch in einer einzigen Rechnung nicht über die Auftragsmenge (Logik-Prüfung 2026) – erst am Auftrag eintragen
    const o3 = await order(3);
    const e = (await bill(o3)).data.open.id;
    await admin.patch(`/models/invoice_line/${(await lineOf(e)).id}`, { quantity: '4' });
    r = await act('invoice', e, 'post');
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.match(r.data.message, /ist mit 3 beauftragt – diese Rechnung käme auf 4\. Eine vereinbarte Mehrmenge \(Nachtrag\) bitte zuerst am Auftrag eintragen/);
    const ol3 = (await admin.get(`/models/sale_order_line?f.orderId=${o3}`)).data.items[0];
    assert.equal((await admin.patch(`/models/sale_order_line/${ol3.id}`, { quantity: '4' })).status, 200, 'Nachtrag am Auftrag');
    assert.equal((await act('invoice', e, 'post')).status, 200);
    // zwei Teilrechnungen werden genauso behandelt: 2 + 3 von 4 geht nicht
    const o4 = await order(4);
    const f = (await bill(o4)).data.open.id;
    await admin.patch(`/models/invoice_line/${(await lineOf(f)).id}`, { quantity: '2' });
    assert.equal((await act('invoice', f, 'post')).status, 200);
    const g = (await bill(o4)).data.open.id;
    await admin.patch(`/models/invoice_line/${(await lineOf(g)).id}`, { quantity: '3' });
    r = await act('invoice', g, 'post');
    assert.equal(r.status, 409);
    assert.match(r.data.message, /ist schon mit 2 von 4 abgerechnet/);
    await admin.del(`/models/invoice/${g}`);
  });

  test('Versandgrenze (Issue #5): 200 Empfänger je Stunde und Absender, danach 429 und Hinweis an Admins; Zählung läuft ab', async () => {
    const role = (await admin.post('/models/role', { name: 'Nur Mailversand', permissions: ['mail.send', 'partner.read'] })).data;
    await admin.post('/models/user', { name: 'Max Mailer', login: 'mailer@example.com', password: 'mailer1234', companyId: 1, roleIds: [role.id] });
    const mailer = await login('mailer@example.com', 'mailer1234');
    const start = outbox.length;
    const to = (k) => Array.from({ length: 5 }, (_, i) => `q${k}-${i}@empfaenger.example`).join(', ');
    const send = (k) => mailer.post('/mail', { model: 'partner', recordId: kunde.id, to: to(k), subject: 'Test', message: 'Hallo' });
    for (let k = 0; k < 40; k++) assert.equal((await send(k)).status, 201, `Mail ${k}`);
    // 201. Empfänger in dieser Stunde: abgelehnt, nichts im Postausgang
    const cl = new pg.Client(DB);
    await cl.connect();
    const count = async () => Number((await cl.query(`SELECT count(*) FROM mail_outbox o JOIN users u ON u.id = o.created_by WHERE u.login = 'mailer@example.com'`)).rows[0].count);
    assert.equal(await count(), 40);
    let r = await mailer.post('/mail', { model: 'partner', recordId: kunde.id, to: 'einer.mehr@empfaenger.example', subject: 'Test', message: 'Hallo' });
    assert.equal(r.status, 429, JSON.stringify(r.data));
    assert.match(r.data.message, /Versandgrenze erreicht: höchstens 200 Empfänger je Stunde \(bisher 200\)/);
    assert.equal(await count(), 40, 'nichts zusätzlich eingestellt');
    // Administratoren bekommen einen Hinweis – nur einmal je Stunde
    assert.equal((await mailer.post('/mail', { model: 'partner', recordId: kunde.id, to: 'noch.einer@empfaenger.example', subject: 'T', message: 'H' })).status, 429);
    const notes = (await cl.query(`SELECT count(*) FROM notifications WHERE topic = 'mail.quota' AND user_id = 1`)).rows[0].count;
    assert.equal(Number(notes), 1);
    // andere Absender sind nicht betroffen
    assert.equal((await admin.post('/mail', { model: 'partner', recordId: kunde.id, to: 'admin.test@empfaenger.example', subject: 'Test', message: 'Hallo' })).status, 201);
    // nach einer Stunde wieder frei (Tagesgrenze 1000 noch nicht erreicht)
    await cl.query(`UPDATE mail_outbox SET created_at = now() - interval '2 hours' WHERE created_by = (SELECT id FROM users WHERE login = 'mailer@example.com')`);
    r = await mailer.post('/mail', { model: 'partner', recordId: kunde.id, to: 'wieder.frei@empfaenger.example', subject: 'Test', message: 'Hallo' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    // warten, bis alle 42 Mails (40 + Admin + nach der Stunde) beim Test-Mailserver angekommen sind – die folgenden Tests zählen eingehende Mails
    for (let i = 0; i < 300 && outbox.length < start + 42; i++) await new Promise((res) => setTimeout(res, 100));
    assert.equal(outbox.length, start + 42, 'alle zugelassenen Mails zugestellt, keine abgelehnte');
    await new Promise((res) => setTimeout(res, 300));
    assert.equal(outbox.length, start + 42);
    await cl.end();
  });

  test('Freie Empfänger nur an Bekannte (MAIL_RECIPIENTS=known); Systemstatus zeigt den Versand je Absender', async () => {
    const send = (to) => admin.post('/mail', { model: 'partner', recordId: kunde.id, to, subject: 'Test', message: 'Hallo' });
    let r = await send('fremd@phishing.example');
    assert.equal(r.status, 400, JSON.stringify(r.data));
    assert.match(r.data.message, /Nur bekannte Empfänger erlaubt: fremd@phishing\.example/);
    assert.ok(r.data.fields?.to);
    // gemischt: eine unbekannte Adresse genügt zum Ablehnen
    assert.equal((await send('info@gw.example, fremd@phishing.example')).status, 400);
    // bekannt: E-Mail eines Kontakts (Groß-/Kleinschreibung egal), Rechnungsadresse aus der Liste, Benutzer-Login, erlaubte Domain
    const start = outbox.length;
    for (const to of ['INFO@gw.example', 'buchhaltung@gw.example', 'admin@example.com', 'irgendwer@empfaenger.example']) {
      r = await send(to);
      assert.equal(r.status, 201, `${to}: ${JSON.stringify(r.data)}`);
    }
    // Mitarbeiter (dienstliche Adresse)
    const emp = (await admin.post('/models/employee', { firstName: 'Mia', lastName: 'Mail', workEmail: 'mia.mail@intern.example' })).data;
    assert.ok(emp.id, JSON.stringify(emp));
    assert.equal((await send('mia.mail@intern.example')).status, 201);
    // Systemstatus: Absender mit Zählern und Grenzen
    const st = (await admin.get('/system/status')).data;
    assert.deepEqual(st.mail.limits, { hour: 200, day: 1000 });
    assert.deepEqual(st.mail.recipients, { mode: 'known', domains: ['empfaenger.example'] });
    const me = st.mail.senders.find((x) => x.login === 'admin@example.com');
    assert.ok(me && me.recipientsHour >= 5, JSON.stringify(st.mail.senders));
    const mailer = st.mail.senders.find((x) => x.login === 'mailer@example.com');
    // aus dem Grenztest: 200 Empfänger vor zwei Stunden, 1 in der letzten Stunde – unter 80 % beider Grenzen, also kein Hinweis
    assert.ok(mailer && mailer.recipientsDay === 201 && mailer.recipientsHour === 1, JSON.stringify(mailer));
    assert.ok(!st.warnings.some((w) => /Max Mailer hat die Versandgrenze/.test(w)), JSON.stringify(st.warnings));
    // zugestellt abwarten (die folgenden Tests zählen eingehende Mails)
    for (let i = 0; i < 200 && outbox.length < start + 5; i++) await new Promise((res) => setTimeout(res, 100));
    assert.equal(outbox.length, start + 5);
    await new Promise((res) => setTimeout(res, 300));
  });

  test('Rechnung per E-Mail an die Rechnungsadresse – ZUGFeRD-PDF als Anhang, Antwort an das Unternehmen', async () => {
    const inv = await invoiceFor(kunde.id, 300);
    const d = (await admin.get(`/models/invoice/${inv.id}/actions/send/defaults`)).data;
    assert.equal(d.to, 'rechnung@gw.example, buchhaltung@gw.example');
    assert.match(d.subject, new RegExp(`^Rechnung ${inv.number} – Testfirma GmbH`));
    assert.match(d.message, /über 357,00\s€/);
    assert.equal((await act('invoice', inv.id, 'send', { ...d, to: 'kein-at-zeichen' })).status, 400);
    const before = outbox.length;
    const r = await act('invoice', inv.id, 'send', { ...d, attachXml: true });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    for (let i = 0; i < 100 && outbox.length === before; i++) await new Promise((res) => setTimeout(res, 100));
    const mail = outbox.at(-1);
    assert.deepEqual(mail.to.sort(), ['buchhaltung@gw.example', 'rechnung@gw.example']);
    assert.equal(mail.replyTo, 'rechnung@test.example');
    assert.match(mail.from, /Testfirma GmbH/);
    assert.deepEqual(mail.attachments.map((a) => a.name), [`Rechnung_${inv.number}.pdf`, `XRechnung_${inv.number}.xml`]);
    assert.match(mail.attachments[0].data.subarray(0, 8).toString(), /^%PDF-1\.7/);
    await new Promise((res) => setTimeout(res, 300));
    const after = (await admin.get(`/models/invoice/${inv.id}`)).data;
    assert.ok(after.sentAt);
    assert.equal(after.sentTo, 'rechnung@gw.example, buchhaltung@gw.example');
    const out = (await admin.get(`/models/mail_outbox?f.state=sent&limit=5`)).data.items;
    assert.ok(out.some((o) => o.subject === d.subject));
    // Entwürfe nicht
    const o = (await admin.post('/models/sale_order', { partnerId: kunde.id, billingMethod: 'ordered' })).data.id;
    await admin.post('/models/sale_order_line', { orderId: o, description: 'X', quantity: '1', unitPrice: '1' });
    await act('sale_order', o, 'confirm');
    const draft = (await act('sale_order', o, 'invoice', { invoiceType: 'standard', basis: 'ordered' })).data.open.id;
    assert.equal((await act('invoice', draft, 'send', d)).status, 409);
  });

  test('Mahnung per E-Mail: Schreiben mit offenem Restbetrag und die Rechnung', async () => {
    const inv = await invoiceFor(kunde2.id, 100, { invoiceDate: '2026-02-01' });
    await act('invoice', inv.id, 'pay', { date: '2026-02-20', amount: '19', rest: 'open' });
    const d = (await admin.get(`/models/invoice/${inv.id}/actions/dun/defaults`)).data;
    assert.equal(d.sendMail, true);
    assert.equal(d.to, 'zahlung@wb.example');
    const before = outbox.length;
    const r = await act('invoice', inv.id, 'dun', d);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /Zahlungserinnerung erstellt – wird an zahlung@wb\.example gesendet/);
    for (let i = 0; i < 100 && outbox.length === before; i++) await new Promise((res) => setTimeout(res, 100));
    const mail = outbox.at(-1);
    assert.match(mail.subject, /^Zahlungserinnerung zur Rechnung/);
    assert.match(mail.text, /Offen sind 100,00\s€/);
    assert.deepEqual(mail.attachments.map((a) => a.name), [`Zahlungserinnerung_${inv.number}.pdf`, `Rechnung_${inv.number}.pdf`]);
    const { readDocument } = createRequire(import.meta.url)('../dist/inbox/reader.js');
    const letter = await readDocument({ name: 'm.pdf', mimeType: 'application/pdf', data: mail.attachments[0].data });
    assert.match(letter.text, /bereits gezahlt\s+− 19,00/);
    assert.match(letter.text, /100,00/);
  });

  test('Aufmaßblätter: Sammelscan hochladen, Beleg erkennen, Mengen vorschlagen, ins Aufmaß übernehmen', async () => {
    const { PDFDocument, StandardFonts } = createRequire(import.meta.url)('pdf-lib');
    const uoms = (await admin.get('/models/uom?limit=50')).data.items;
    const stk = uoms.find((u) => u.symbol === 'Stk').id;
    const m = uoms.find((u) => u.symbol === 'm').id;
    const ha = (await admin.post('/models/product', { name: 'Hausanschluss Wasser DN 32', defaultCode: 'LV-01.010', type: 'service', uomId: stk, salePrice: '920' })).data.id;
    const graben = (await admin.post('/models/product', { name: 'Rohrgraben ausheben und verfuellen', defaultCode: 'LV-02.020', type: 'service', uomId: m, salePrice: '48' })).data.id;
    const project = (await admin.post('/models/project', { name: 'Wasser HA Kamen', partnerId: kunde.id, state: 'active' })).data.id;
    const task = (await admin.post('/models/task', { name: 'HA Kirchstr. 12', projectId: project, voucherNumber: '2026-98765', siteStreet: 'Kirchstraße 12', siteZip: '59174', siteCity: 'Kamen' })).data.id;
    const order = (await admin.post('/models/sale_order', { partnerId: kunde.id, projectId: project, name: 'Rahmenvertrag Wasser' })).data.id;
    const l1 = (await admin.post('/models/sale_order_line', { orderId: order, productId: ha, quantity: '20' })).data.id;
    const l2 = (await admin.post('/models/sale_order_line', { orderId: order, productId: graben, quantity: '300' })).data.id;
    await act('sale_order', order, 'confirm');

    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = (lines) => {
      const p = doc.addPage([595, 842]);
      lines.forEach((t, i) => p.drawText(t, { x: 50, y: 780 - i * 22, size: 12, font }));
    };
    page(['Gemeindewerke Unna - Aufmassblatt Hausanschluss', 'Beleg-Nr.: 2026-98765   Datum: 12.10.2026', 'Baustelle: Kirchstrasse 12, 59174 Kamen', 'LV-01.010 Hausanschluss Wasser DN 32   Stk   1', 'Rohrgraben ausheben und verfuellen   m   7,5', 'Unterschrift Bauleiter']);
    page(['Rueckseite / Bemerkungen ohne Bezug']);
    const pdf = Buffer.from(await doc.save());
    const up = await admin.post('/measurement-sheets/upload', { files: [{ name: 'scan-oktober.pdf', mimeType: 'application/pdf', data: pdf.toString('base64') }] });
    assert.equal(up.status, 201, JSON.stringify(up.data));
    assert.equal(up.data.created, 2);
    // dieselbe Datei noch einmal: Seiten werden erkannt
    const dup = await admin.post('/measurement-sheets/upload', { files: [{ name: 'scan-oktober.pdf', mimeType: 'application/pdf', data: pdf.toString('base64') }] });
    assert.equal(dup.data.created, 0);
    assert.equal(dup.data.duplicates.length, 2);
    for (let i = 0; i < 100; i++) {
      const sum = (await admin.get('/measurement-sheets/summary')).data;
      if (!sum.processing) break;
      await new Promise((res) => setTimeout(res, 200));
    }
    const [s1, s2] = up.data.ids;
    let rv = (await admin.get(`/measurement-sheets/${s1}/review`)).data;
    assert.equal(rv.sheet.state, 'assigned', JSON.stringify(rv.sheet));
    assert.equal(rv.sheet.taskId, task);
    assert.equal(rv.sheet.orderId, order);
    assert.equal(rv.sheet.voucherNumber, '2026-98765');
    assert.match(rv.sheet.matchNote, /Kundenreferenz 2026-98765/);
    assert.equal(rv.sheet.recognized.date, '2026-10-12');
    assert.deepEqual(rv.sheet.recognized.quantities.map((q) => [q.orderLineId, q.quantity]).sort(), [[l1, 1], [l2, 7.5]].sort());
    assert.equal(rv.lines.length, 2);
    const s2v = (await admin.get(`/measurement-sheets/${s2}/review`)).data.sheet;
    assert.equal(s2v.state, 'new');
    // Vorschau
    const img = await fetch(`${BASE}/measurement-sheets/${s1}/image`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(img.headers.get('content-type'), 'image/png');
    // Folgeseite von Hand der Aufgabe zuordnen → gleicher Auftrag
    assert.equal((await admin.patch(`/models/measurement_sheet/${s2}`, { taskId: task })).data.state, 'assigned');
    rv = (await admin.get(`/measurement-sheets/${s1}/review`)).data;
    assert.deepEqual(rv.siblings.map((x) => x.id), [s2]);
    const t = await admin.post('/measurement-sheets/takeover', { sheetIds: [s1, s2], lines: [{ orderLineId: l1, quantity: 1 }, { orderLineId: l2, quantity: 7.5 }, { orderLineId: null, quantity: 2, description: 'Asphalt Mehrfläche' }] });
    assert.equal(t.status, 200, JSON.stringify(t.data));
    const ml = (await admin.get(`/models/measurement_line?f.measurementId=${t.data.measurementId}`)).data.items;
    assert.equal(ml.length, 3);
    assert.ok(ml.every((x) => x.voucherNumber === '2026-98765' && x.sheetId === s1 && x.taskId === task));
    assert.equal(ml.find((x) => !x.orderLineId).include, false, 'Nachtrag wird nicht berechnet');
    const meas = (await admin.get(`/models/measurement/${t.data.measurementId}`)).data;
    assert.equal(meas.amountUntaxed, String((920 + 7.5 * 48).toFixed(2)));
    assert.equal(meas.periodStart, '2026-10-12');
    const files = (await admin.get(`/models/measurement/${t.data.measurementId}/attachments`)).data;
    assert.equal(files.filter((f) => f.purpose === 'sheet').length, 2);
    // der Scan wird in der Datenbank kopiert: Name mit Blattnummer, Inhalt Byte für Byte gleich
    const sheet1 = (await admin.get(`/models/measurement_sheet/${s1}`)).data;
    assert.ok(sheet1.number, 'Blatt hat eine Nummer');
    const copy = files.find((f) => f.purpose === 'sheet' && f.name.startsWith(`${sheet1.number} `));
    const [orig] = (await admin.get(`/models/measurement_sheet/${s1}/attachments`)).data.filter((f) => f.purpose === 'sheet');
    assert.ok(copy && orig, JSON.stringify(files.map((f) => f.name)));
    assert.equal(copy.name, `${sheet1.number} ${orig.name}`);
    assert.equal(copy.size, orig.size);
    const bytes = async (id) => Buffer.from(await (await fetch(`${BASE}/attachments/${id}`, { headers: { authorization: `Bearer ${token}` } })).arrayBuffer());
    assert.ok((await bytes(copy.id)).equals(await bytes(orig.id)), 'Scan unverändert übernommen');
    assert.equal((await admin.get(`/models/measurement_sheet/${s1}`)).data.state, 'done');
    // nicht zweimal, und übernommene Blätter bleiben
    assert.equal((await admin.post('/measurement-sheets/takeover', { sheetIds: [s1], lines: [{ orderLineId: l1, quantity: 1 }] })).status, 409);
    assert.equal((await admin.del(`/models/measurement_sheet/${s1}`)).status, 409);
    // nur Positionen (keine Überschriften) des eigenen Auftrags: Auswahl eingeschränkt, Datenbank prüft
    const meta = (await admin.get('/meta')).data.find((x) => x.name === 'measurement_line');
    assert.deepEqual(meta.fields.find((f) => f.key === 'orderLineId').domain, [
      { target: 'orderId', field: 'measurementId', via: { model: 'measurement', field: 'orderId' } },
      { target: 'displayType', field: '', value: 'item' },
    ]);
    const other = (await admin.get('/models/sale_order_line?limit=1&sort=id')).data.items[0];
    const bad = await admin.post('/models/measurement_line', { measurementId: t.data.measurementId, orderLineId: other.id, quantity: '1' });
    assert.equal(bad.status, 400);
    assert.ok(bad.data.fields.orderLineId, JSON.stringify(bad.data));
    // auch direkt in der Datenbank
    const cdb = new pg.Client(DB);
    await cdb.connect();
    await assert.rejects(cdb.query('UPDATE measurement_lines SET order_line_id = $1 WHERE id = $2', [other.id, ml[0].id]), /gehört nicht zum Auftrag/);
    await cdb.end();
  });
});

describe('Geschäftsbereiche, Projektvorlagen mit Fristen, Geräte beim Kunden, PV-Nullsteuersatz', () => {
  const act = (model, id, key, body = {}) => admin.post(`/models/${model}/${id}/actions/${key}`, body);
  const TODAY = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  const plus = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
  let pvArea, pvTpl, kunde, projectId, steps, token, emp;
  const sql = async (q, params = []) => {
    const c = new pg.Client(DB);
    await c.connect();
    try {
      return (await c.query(q, params)).rows;
    } finally {
      await c.end();
    }
  };

  before(async () => {
    token = (await call(null, 'POST', '/auth/login', { login: 'admin@example.com', password: 'test-admin-1' })).data.token;
    pvArea = (await admin.get('/models/business_area?q=PV privat')).data.items[0];
    pvTpl = (await admin.get('/models/project_template?q=PV privat')).data.items[0];
    kunde = (await admin.post('/models/partner', { name: 'Familie Sonnenschein', isCustomer: true, street: 'Lindenallee 4', zip: '59425', city: 'Unna', email: 'sonne@privat.example' })).data;
    const me = (await admin.get('/auth/me')).data;
    emp = (await admin.post('/models/employee', { firstName: 'Paula', lastName: 'Projektleitung', userId: me.id })).data;
    assert.ok(emp.id, JSON.stringify(emp));
  });

  test('Startdaten: sieben Geschäftsbereiche, vier Vorlagen mit Schritten und Fristen', async () => {
    const areas = (await admin.get('/models/business_area?limit=50')).data.items.map((a) => a.name);
    for (const n of ['Netzbau / Hausanschlüsse', 'PV privat', 'PV Gewerbe', 'Ladestationen', 'Wärmepumpen', 'Zählerwechsel', 'Marktraumumstellung']) assert.ok(areas.includes(n), n);
    assert.equal(pvTpl.businessAreaId, pvArea.id);
    steps = (await admin.get(`/models/project_template_step?f.templateId=${pvTpl.id}&limit=50&sort=sequence`)).data.items;
    assert.equal(steps.length, 14);
    const mastr = steps.find((s) => /Marktstammdatenregister/.test(s.name));
    assert.equal(mastr.dueFrom, 'step');
    assert.equal(mastr.dueDays, 30);
    assert.match(mastr._display.afterStepId, /Inbetriebnahme/);
    // „nach Schritt“ nur aus derselben Vorlage
    const other = (await admin.get('/models/project_template_step?q=Wallbox')).data.items[0] ?? (await admin.get('/models/project_template_step?limit=100')).data.items.find((s) => s.templateId !== pvTpl.id);
    const bad = await admin.patch(`/models/project_template_step/${mastr.id}`, { afterStepId: other.id });
    assert.equal(bad.status, 400);
    const meta = (await admin.get('/meta')).data.find((m) => m.name === 'project_template_step');
    assert.deepEqual(meta.fields.find((f) => f.key === 'afterStepId').domain, [{ target: 'templateId', field: 'templateId' }]);
  });

  test('Projekt aus Vorlage: Schritte mit Fristen ab Beginn, Folgefristen nach Erledigung, Fortschritt', async () => {
    const r = await admin.post('/models/project', { name: 'PV Sonnenschein 9,8 kWp', partnerId: kunde.id, templateId: pvTpl.id, startDate: '2026-11-10', managerId: emp.id });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    projectId = r.data.id;
    let p = (await admin.get(`/models/project/${projectId}`)).data;
    assert.equal(p.businessAreaId, pvArea.id, 'Geschäftsbereich aus der Vorlage');
    assert.equal(p.stepsTotal, 14);
    assert.equal(p.stepsDone, 0);
    assert.equal(p.nextDeadline, '2026-11-17');
    const tasks = (await admin.get(`/models/task?f.projectId=${projectId}&limit=50&sort=sequence`)).data.items;
    assert.equal(tasks.length, 14);
    assert.equal(tasks[0].deadline, '2026-11-17');
    assert.equal(tasks[0].siteCity, 'Unna');
    assert.ok(tasks.slice(1).every((t) => t.deadline === null));
    // Beginn verschieben → Frist wandert mit
    await admin.patch(`/models/project/${projectId}`, { startDate: '2026-11-12' });
    assert.equal((await admin.get(`/models/task/${tasks[0].id}`)).data.deadline, '2026-11-19');
    // Inbetriebnahme erledigt → Fertigmeldung +5, Marktstammdatenregister +30, Übergabe +7
    const stages = (await admin.get('/models/task_stage?limit=50')).data.items;
    const closed = stages.find((s) => s.closed);
    const ibn = tasks.find((t) => /Inbetriebnahme mit Prüfprotokoll/.test(t.name));
    const done = await admin.patch(`/models/task/${ibn.id}`, { stageId: closed.id });
    assert.equal(done.status, 200, JSON.stringify(done.data));
    assert.ok(done.data.doneAt);
    const after = (await admin.get(`/models/task?f.projectId=${projectId}&limit=50`)).data.items;
    const dl = (re) => after.find((t) => re.test(t.name)).deadline;
    assert.equal(dl(/Netzbetreiber melden/), plus(TODAY, 5));
    assert.equal(dl(/Marktstammdatenregister/), plus(TODAY, 30));
    assert.equal(dl(/Übergabe/), plus(TODAY, 7));
    assert.equal(dl(/Schlussrechnung/), null, 'kommt erst nach der Übergabe');
    // „Erledigt“ am Schritt setzt die abschließende Phase → Frist der Schlussrechnung
    const handover = after.find((t) => /Übergabe/.test(t.name));
    const d = await act('task', handover.id, 'done');
    assert.equal(d.status, 200, JSON.stringify(d.data));
    assert.ok(d.data.record.doneAt);
    assert.equal((await admin.get(`/models/task/${after.find((t) => /Schlussrechnung/.test(t.name)).id}`)).data.deadline, plus(TODAY, 3));
    assert.equal((await act('task', handover.id, 'done')).status, 409, 'nur einmal');
    p = (await admin.get(`/models/project/${projectId}`)).data;
    assert.equal(p.stepsDone, 2);
    // nochmal anwenden: nichts doppelt
    const again = await act('project', projectId, 'apply_template', { templateId: pvTpl.id });
    assert.equal(again.data.message, 'Alle Schritte der Vorlage sind schon da');
  });

  test('Erinnerung an Fristen: einmal vorab, einmal wenn überfällig – an die Projektleitung', async () => {
    const t = (await admin.get(`/models/task?f.projectId=${projectId}&limit=1&sort=sequence`)).data.items[0];
    await admin.patch(`/models/task/${t.id}`, { deadline: plus(TODAY, 1) });
    let n = (await sql('SELECT task_deadline_reminders() AS n'))[0].n;
    assert.ok(n >= 1);
    assert.equal((await sql('SELECT task_deadline_reminders() AS n'))[0].n, 0, 'nicht doppelt');
    await admin.patch(`/models/task/${t.id}`, { deadline: plus(TODAY, -2) });
    n = (await sql('SELECT task_deadline_reminders() AS n'))[0].n;
    assert.ok(n >= 1);
    const notes = (await admin.get('/notifications?limit=50')).data.items.filter((x) => x.url === `/m/task/${t.id}`);
    assert.deepEqual(notes.map((x) => x.title.split(':')[0]).sort(), ['Frist morgen', 'Frist überschritten']);
    assert.equal((await admin.get(`/models/project/${projectId}`)).data.nextDeadline, plus(TODAY, -2));
  });

  test('Geräte mit Seriennummer: Daten aus Aufgabe und Produkt, Garantie, installierte Leistung am Projekt, Tausch, keine Dubletten', async () => {
    const uoms = (await admin.get('/models/uom?limit=50')).data.items;
    const stk = uoms.find((u) => u.symbol === 'Stk').id;
    const kinds = Object.fromEntries((await admin.get('/models/device_kind?limit=50')).data.items.map((k) => [k.name, k.id]));
    const note = (await admin.get('/models/tax_note?q=Photovoltaik')).data.items[0];
    const modul = (await admin.post('/models/product', { name: 'PV-Modul 430 Wp Glas-Glas', type: 'storable', uomId: stk, salePrice: '120', taxNoteId: note.id, deviceKindId: kinds['PV-Modul'], warrantyMonths: 300, powerKw: '0.43' })).data;
    assert.equal(modul.taxRate, '0', 'Steuerhinweis schlägt seinen Satz vor');
    const task = (await admin.get(`/models/task?f.projectId=${projectId}&q=Montage DC`)).data.items[0];
    const mk = (serial) => admin.post('/models/device', { productId: modul.id, serialNumber: serial, taskId: task.id, installedOn: '2026-11-20' });
    const d1 = await mk('SN-430-0001');
    assert.equal(d1.status, 201, JSON.stringify(d1.data));
    assert.equal(d1.data.projectId, projectId);
    assert.equal(d1.data.partnerId, kunde.id);
    assert.equal(d1.data.siteCity, 'Unna');
    assert.equal(d1.data.kindId, kinds['PV-Modul']);
    assert.equal(d1.data.warrantyUntil, '2051-11-20');
    await mk('SN-430-0002');
    assert.equal((await admin.get(`/models/project/${projectId}`)).data.installedPower, '0.860');
    const dup = await mk(' sn-430-0001 ');
    assert.ok([400, 409].includes(dup.status), JSON.stringify(dup.data));
    // Tausch: alt ausgebaut, neu eingebaut, Leistung bleibt
    const sw = await act('device', d1.data.id, 'replace', { serialNumber: 'SN-430-0099', date: '2026-12-01', reason: 'Glasbruch' });
    assert.equal(sw.status, 200, JSON.stringify(sw.data));
    const old = (await admin.get(`/models/device/${d1.data.id}`)).data;
    assert.equal(old.state, 'removed');
    assert.equal(old.replacedById, sw.data.open.id);
    assert.equal((await admin.get(`/models/project/${projectId}`)).data.installedPower, '0.860');
    assert.equal((await admin.get(`/models/device?f.partnerId=${kunde.id}&f.state=installed`)).data.total, 2);
  });

  test('Steuerhinweis: Position aus Produkt mit passendem Satz, Pflichttext auf der Rechnung, Abschlag, Geschäftsbereich und Kostenstelle', async () => {
    await admin.patch(`/models/business_area/${pvArea.id}`, { costCenter: '4200' });
    const modul = (await admin.get('/models/product?q=PV-Modul 430')).data.items[0];
    const o = (await admin.post('/models/sale_order', { partnerId: kunde.id, projectId, billingMethod: 'ordered' })).data;
    assert.equal(o.businessAreaId, pvArea.id, 'aus dem Projekt');
    const l1 = (await admin.post('/models/sale_order_line', { orderId: o.id, productId: modul.id, quantity: '23' })).data;
    const note = (await admin.get('/models/tax_note?q=Photovoltaik')).data.items[0];
    assert.equal(l1.taxNoteId, note.id);
    const l2 = (await admin.post('/models/sale_order_line', { orderId: o.id, description: 'Wallbox 11 kW inkl. Montage', quantity: '1', unitPrice: '1400', taxRate: '19' })).data;
    assert.equal(l2.taxNoteId, null);
    await act('sale_order', o.id, 'confirm');
    // Abschlag: Teil mit 0 % gilt als PV
    const dp = (await act('sale_order', o.id, 'invoice', { invoiceType: 'down_payment', dpMode: 'percent', dpValue: '30' })).data.open.id;
    const dpl = (await admin.get(`/models/invoice_line?f.invoiceId=${dp}`)).data.items;
    assert.deepEqual(dpl.map((l) => [l.taxRate, l.taxNoteId]).sort(), [['0', note.id], ['19', null]]);
    const posted = await act('invoice', dp, 'post');
    assert.equal(posted.status, 200, JSON.stringify(posted.data));
    assert.equal(posted.data.record.businessAreaId, pvArea.id);
    const pdf = await fetch(`${BASE}/models/invoice/${dp}/pdf`, { headers: { authorization: `Bearer ${token}` } });
    const { readDocument } = createRequire(import.meta.url)('../dist/inbox/reader.js');
    const text = (await readDocument({ name: 'r.pdf', mimeType: 'application/pdf', data: Buffer.from(await pdf.arrayBuffer()) })).text;
    assert.match(text, /Nullsteuersatz nach § 12 Abs\. 3 UStG/);
    // Rechnung ohne PV-Position: kein Hinweis
    const files = (await admin.get(`/models/invoice/${dp}/attachments`)).data;
    const xml = await (await fetch(`${BASE}/attachments/${files.find((f) => f.purpose === 'xrechnung').id}`, { headers: { authorization: `Bearer ${token}` } })).text();
    assert.match(xml, /<ram:CategoryCode>Z<\/ram:CategoryCode>/);
    // DATEV: KOST1 aus dem Geschäftsbereich (Feld 37)
    const ex = await admin.post('/models/invoice/list-actions/datev', { from: '2026-01-01', to: '2026-12-31' });
    const rows = Buffer.from(ex.data.file.base64, 'base64').toString('latin1').split('\r\n');
    assert.match(rows[1], /;"KOST1 - Kostenstelle"$/);
    const mine = rows.filter((r) => r.includes(`"${posted.data.record.number}"`));
    assert.equal(mine.length, 2);
    assert.ok(mine.every((r) => r.split(';')[36] === '"4200"'), mine.join('\n'));
  });

  test('Auswertung je Geschäftsbereich', async () => {
    const r = await admin.get(`/business-areas/report?year=${new Date().getFullYear()}`);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const pv = r.data.areas.find((a) => a.name === 'PV privat');
    assert.ok(pv.revenue > 0);
    assert.equal(pv.months.length, 12);
    assert.ok(pv.receivables > 0);
    assert.equal(pv.projects, 1);
    assert.equal(pv.overdue, 1);
    assert.ok(pv.backlog > 0);
    const max = await login('max@example.com', 'monteur123');
    assert.equal((await max.get('/business-areas/report')).status, 403);
    // Monteur erfasst Geräte
    assert.equal((await max.get('/models/device?limit=1')).status, 200);
  });
});

// Offizielle Prüfregeln (XSD, EN 16931, XRechnung) über tools/einvoice-check – braucht Python mit saxonche/lxml/pypdf
// und die Regeln im Cache (erster Lauf klont sie). Ohne diese Voraussetzungen wird der Test übersprungen; EINVOICE_CHECK=1 erzwingt ihn.
describe('E-Rechnungen bestehen die offiziellen Prüfregeln', () => {
  test('alle im Testlauf gebuchten Rechnungen und Gutschriften (ZUGFeRD-PDF)', async (t) => {
    const { spawnSync } = await import('node:child_process');
    const { mkdtempSync, writeFileSync, existsSync } = await import('node:fs');
    const os = await import('node:os');
    const deps = spawnSync('python3', ['-I', '-c', 'import saxonche, lxml, pypdf'], { encoding: 'utf8' });
    const cache = path.join(process.env.KRAKEN_EINVOICE_CACHE ?? path.join(os.homedir(), '.cache', 'kraken-einvoice'));
    if (!process.env.EINVOICE_CHECK && (deps.status !== 0 || !existsSync(cache))) {
      t.skip('Prüfwerkzeug nicht eingerichtet (siehe tools/einvoice-check)');
      return;
    }
    const c = new pg.Client(DB);
    await c.connect();
    const { rows } = await c.query(
      `SELECT a.data, i.number FROM attachments a JOIN invoices i ON i.id = a.record_id WHERE a.model = 'invoice' AND a.purpose = 'invoice_pdf' ORDER BY i.id`,
    );
    await c.end();
    assert.ok(rows.length >= 5, `nur ${rows.length} Rechnungen`);
    const dir = mkdtempSync(path.join(os.tmpdir(), 'kraken-einv-'));
    const files = rows.map((r) => {
      const f = path.join(dir, `${r.number}.pdf`);
      writeFileSync(f, r.data);
      return f;
    });
    const script = path.join(import.meta.dirname, '..', '..', '..', 'tools', 'einvoice-check', 'check.py');
    const res = spawnSync('python3', ['-I', script, ...files], { encoding: 'utf8', env: { ...process.env, KRAKEN_EINVOICE_JSON: '1' }, timeout: 600_000 });
    assert.ok(res.stdout, res.stderr);
    const report = JSON.parse(res.stdout);
    const bad = report.filter((r) => !r.valid).map((r) => `${path.basename(r.file)}: ${r.errors.map((e) => `${e.rule} ${e.text}`).join(' | ')}`);
    assert.deepEqual(bad, []);
    // Hinweise (warning) sollen auch nicht auftreten
    const warn = report.flatMap((r) => r.errors.map((e) => `${path.basename(r.file)}: ${e.rule} ${e.text}`));
    assert.deepEqual(warn, []);
  });
});

describe('Vertrieb: Leads von Privat- und Geschäftskunden bis zum Auftrag', () => {
  const act = (model, id, key, body = {}) => admin.post(`/models/${model}/${id}/actions/${key}`, body);
  const defaults = (model, id, key) => admin.get(`/models/${model}/${id}/actions/${key}/defaults`);
  const TODAY = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  const sql = async (q, params = []) => {
    const c = new pg.Client(DB);
    await c.connect();
    try {
      return (await c.query(q, params)).rows;
    } finally {
      await c.end();
    }
  };
  let pvArea, pvTpl, web, stages, me, token, lead, quoteA, quoteB;
  const stage = (kind) => stages.find((s) => s.kind === kind);
  const line = (orderId, description, unitPrice, extra = {}) =>
    admin.post('/models/sale_order_line', { orderId, description, quantity: '1', unitPrice, taxRate: '0', ...extra });

  before(async () => {
    token = (await call(null, 'POST', '/auth/login', { login: 'admin@example.com', password: 'test-admin-1' })).data.token;
    me = (await admin.get('/auth/me')).data;
    pvArea = (await admin.get('/models/business_area?q=PV privat')).data.items[0];
    pvTpl = (await admin.get('/models/project_template?q=PV privat')).data.items[0];
    web = (await admin.get('/models/lead_source?q=Website')).data.items[0];
    stages = (await admin.get('/models/lead_stage?limit=50&sort=sequence')).data.items;
  });

  test('Startdaten: Phasen mit Art und Wahrscheinlichkeit, Quellen, Verlustgründe, Rolle Vertrieb, Board als Startansicht', async () => {
    assert.deepEqual(stages.map((s) => [s.name, s.kind, s.probability]), [
      ['Neu', 'open', 10],
      ['Vor-Ort-Termin', 'visit', 30],
      ['Angebot', 'quote', 50],
      ['Verhandlung', 'quote', 70],
      ['Gewonnen', 'won', 100],
      ['Verloren', 'lost', 0],
    ]);
    assert.ok(web);
    assert.ok((await admin.get('/models/lead_lost_reason?limit=50')).data.items.some((r) => r.name === 'Preis zu hoch'));
    const role = (await admin.get('/models/role?q=Vertrieb')).data.items[0];
    assert.ok(role.permissions.includes('lead.create') && role.permissions.includes('project.create'));
    const meta = (await admin.get('/meta')).data.find((m) => m.name === 'lead');
    assert.equal(meta.app, 'Vertrieb');
    assert.equal(meta.defaultView, 'kanban');
    const won = meta.actions.find((a) => a.key === 'won');
    assert.deepEqual(won.input.find((f) => f.key === 'orderId').domain, [{ target: 'leadId', field: 'id' }]);
  });

  test('Privatkunde ohne Kontakt: Nummer, Betreff aus Sparte und Name, erste Phase; Pflichtangaben', async () => {
    const r = await admin.post('/models/lead', {
      customerType: 'private',
      contactName: 'Familie Morgenroth',
      email: 'morgenroth@privat.example',
      phone: '0231 555 77',
      street: 'Am Hang 3',
      zip: '44227',
      city: 'Dortmund',
      businessAreaId: pvArea.id,
      sourceId: web.id,
      expectedRevenue: '18000',
      description: 'Interesse an PV mit Speicher, Dach Süd, ca. 45 m²',
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    lead = r.data;
    assert.match(lead.number, /^LD-\d{5}$/);
    assert.equal(lead.name, 'PV privat – Familie Morgenroth');
    assert.equal(lead.stageId, stage('open').id);
    assert.equal(lead.state, 'open');
    assert.equal(lead.probability, 10);
    assert.equal(lead.userId, me.id, 'Wer anlegt, ist verantwortlich');
    const none = await admin.post('/models/lead', { customerType: 'private' });
    assert.equal(none.status, 400);
    assert.ok(none.data.fields.contactName, JSON.stringify(none.data));
    const firm = await admin.post('/models/lead', { customerType: 'business', contactName: 'Herr Kurz' });
    assert.equal(firm.status, 400);
    assert.ok(firm.data.fields.companyName, JSON.stringify(firm.data));
  });

  test('Vor-Ort-Termin rückt in die Phase vor; Angebot legt den Kontakt an und rückt weiter', async () => {
    const v = await act('lead', lead.id, 'visit', { siteVisitAt: `${TODAY}T08:30:00.000Z` });
    assert.equal(v.status, 200, JSON.stringify(v.data));
    let l = (await admin.get(`/models/lead/${lead.id}`)).data;
    assert.equal(l.stageId, stage('visit').id);
    assert.equal(l.probability, 30);

    const d = (await defaults('lead', lead.id, 'quote')).data;
    assert.equal(d.name, 'PV privat – Familie Morgenroth');
    assert.equal(d.billingMethod, 'ordered');
    const q = await act('lead', lead.id, 'quote', { name: 'PV 9,8 kWp mit Speicher', billingMethod: 'ordered' });
    assert.equal(q.status, 200, JSON.stringify(q.data));
    assert.equal(q.data.open.model, 'sale_order');
    quoteA = (await admin.get(`/models/sale_order/${q.data.open.id}`)).data;
    assert.equal(quoteA.leadId, lead.id);
    assert.equal(quoteA.businessAreaId, pvArea.id);
    assert.equal(quoteA.state, 'draft');
    assert.ok(quoteA.validUntil);
    const p = (await admin.get(`/models/partner/${quoteA.partnerId}`)).data;
    assert.equal(p.name, 'Familie Morgenroth');
    assert.equal(p.isCompany, false);
    assert.equal(p.isCustomer, true);
    assert.equal(p.city, 'Dortmund');
    assert.ok(p.debitorNumber, 'Debitorennummer für DATEV');
    l = (await admin.get(`/models/lead/${lead.id}`)).data;
    assert.equal(l.partnerId, p.id);
    assert.equal(l.stageId, stage('quote').id);
    assert.equal(l.probability, 50);
  });

  test('Varianten und Wahlpositionen: Summe ohne Wahlposition, Lead zeigt das höchste Angebot, PDF trennt sie', async () => {
    await line(quoteA.id, 'PV-Anlage 9,8 kWp schlüsselfertig', '14200');
    await line(quoteA.id, 'Stromspeicher 10 kWh', '4900');
    const opt = await line(quoteA.id, 'Wallbox 11 kW inkl. Installation', '1890', { taxRate: '19', optional: true });
    assert.equal(opt.status, 201, JSON.stringify(opt.data));
    quoteA = (await admin.get(`/models/sale_order/${quoteA.id}`)).data;
    assert.equal(quoteA.amountUntaxed, '19100.00', 'Wahlposition zählt nicht');

    const d = (await defaults('lead', lead.id, 'quote')).data;
    assert.equal(d.name, 'PV privat – Familie Morgenroth – Variante B');
    const q = await act('lead', lead.id, 'quote', { name: 'PV 9,8 kWp ohne Speicher', billingMethod: 'ordered' });
    quoteB = (await admin.get(`/models/sale_order/${q.data.open.id}`)).data;
    assert.equal(quoteB.partnerId, quoteA.partnerId, 'kein zweiter Kontakt');
    await line(quoteB.id, 'PV-Anlage 9,8 kWp schlüsselfertig', '14200');
    let l = (await admin.get(`/models/lead/${lead.id}`)).data;
    assert.equal(l.quotedAmount, '19100.00', 'Varianten nicht addiert');
    assert.equal(l.expectedRevenue, '19100.00', 'Schätzung folgt dem Angebot');

    const res = await fetch(`${BASE}/models/sale_order/${quoteA.id}/pdf`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    const text = await pdfText(Buffer.from(await res.arrayBuffer()));
    assert.ok(text.includes('Guten Tag Familie Morgenroth,'), 'Privatkunde mit Namen angesprochen');
    assert.ok(text.includes('Wahlpositionen'), text.slice(0, 400));
    assert.match(text, /W1 Wallbox 11 kW/);
    assert.match(text, /Angebotssumme 19\.100,00/);
  });

  test('Auftrag erhalten: Angebot beauftragt, Projekt aus Vorlage, andere Variante storniert, Wahlposition entfällt, Lead gewonnen', async () => {
    let d = (await defaults('lead', lead.id, 'won')).data;
    assert.equal(d.orderId, null, 'zwei Varianten, keine versendet → selbst wählen');
    assert.equal(d.templateId, pvTpl.id);
    assert.equal(d.createProject, true);
    await act('sale_order', quoteA.id, 'send');
    d = (await defaults('lead', lead.id, 'won')).data;
    assert.equal(d.orderId, quoteA.id, 'das versendete Angebot');

    // fremdes Angebot geht nicht
    const other = (await admin.post('/models/sale_order', { partnerId: quoteA.partnerId, billingMethod: 'ordered' })).data;
    const bad = await act('lead', lead.id, 'won', { orderId: other.id });
    assert.equal(bad.status, 400);
    assert.ok(bad.data.fields.orderId);

    const r = await act('lead', lead.id, 'won', { orderId: quoteA.id, createProject: true, templateId: pvTpl.id, startDate: TODAY });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.open.model, 'project');
    const a = (await admin.get(`/models/sale_order/${quoteA.id}`)).data;
    assert.equal(a.state, 'confirmed');
    assert.equal(a.projectId, r.data.open.id);
    assert.equal(a.amountUntaxed, '19100.00');
    const lines = (await admin.get(`/models/sale_order_line?f.orderId=${quoteA.id}&limit=20`)).data.items;
    assert.equal(lines.length, 2, 'nicht gewählte Wahlposition entfernt');
    assert.equal((await admin.get(`/models/sale_order/${quoteB.id}`)).data.state, 'cancel');
    const p = (await admin.get(`/models/project/${r.data.open.id}`)).data;
    assert.equal(p.businessAreaId, pvArea.id);
    assert.equal(p.stepsTotal, 14);
    assert.equal(p.partnerId, quoteA.partnerId);
    const l = (await admin.get(`/models/lead/${lead.id}`)).data;
    assert.equal(l.state, 'won');
    assert.equal(l.stageId, stage('won').id);
    assert.equal(l.probability, 100);
    assert.equal(l.orderId, quoteA.id);
    assert.equal(l.projectId, p.id);
    assert.ok(l.closedAt);
    assert.equal(l.quotedAmount, '19100.00');
    // gewonnen mit beauftragtem Auftrag lässt sich nicht zurückschieben
    const back = await admin.patch(`/models/lead/${lead.id}`, { stageId: stage('open').id });
    assert.equal(back.status, 409);
  });

  test('Geschäftskunde mit Kontakt: Art und Angaben aus dem Kontakt; „Beauftragen“ am Angebot gewinnt den Lead ebenso', async () => {
    const firm = (await admin.post('/models/partner', { name: 'Autohaus Westfalia GmbH', isCompany: true, isCustomer: true, street: 'Ring 8', zip: '59174', city: 'Kamen', email: 'info@westfalia.example' })).data;
    const ls = (await admin.get('/models/business_area?q=Ladestationen')).data.items[0];
    const r = await admin.post('/models/lead', { customerType: 'private', partnerId: firm.id, businessAreaId: ls.id, name: '8 Ladepunkte Kundenparkplatz', expectedRevenue: '42000' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const l = r.data;
    assert.equal(l.customerType, 'business', 'folgt dem Kontakt');
    assert.equal(l.companyName, 'Autohaus Westfalia GmbH');
    assert.equal(l.city, 'Kamen');
    const q = await act('lead', l.id, 'quote', { name: '8 Ladepunkte AC 22 kW', billingMethod: 'measured' });
    const o = (await admin.get(`/models/sale_order/${q.data.open.id}`)).data;
    assert.equal(o.partnerId, firm.id);
    await line(o.id, 'Ladesäule AC 2 × 22 kW', '3900', { quantity: '4', taxRate: '19' });
    const c = await act('sale_order', o.id, 'confirm');
    assert.equal(c.status, 200, JSON.stringify(c.data));
    const after = (await admin.get(`/models/lead/${l.id}`)).data;
    assert.equal(after.state, 'won');
    assert.equal(after.orderId, o.id);
    const res = await fetch(`${BASE}/models/sale_order/${o.id}/pdf`, { headers: { authorization: `Bearer ${token}` } });
    assert.ok((await pdfText(Buffer.from(await res.arrayBuffer()))).includes('Sehr geehrte Damen und Herren,'));
  });

  test('Logikprüfung 2, Punkt 11: Beauftragen storniert nur Varianten – eigene Leistungen bleiben offen; Vermerk an den stornierten Angeboten', async () => {
    // eigener Geschäftsbereich, damit die Auswertung unten unberührt bleibt
    const area = (await admin.get('/models/business_area?q=PV Gewerbe')).data.items[0];
    const l = (await admin.post('/models/lead', { customerType: 'private', contactName: 'Familie Mittagsruh', city: 'Kamen', businessAreaId: area.id })).data;
    const meta = (await admin.get('/meta')).data.find((m) => m.name === 'lead');
    assert.deepEqual(meta.actions.find((a) => a.key === 'quote').input.find((f) => f.key === 'variant').options.map((o) => o[0] ?? o.value), ['variant', 'separate']);
    assert.equal((await defaults('lead', l.id, 'quote')).data.variant, 'variant');
    const quote = async (name, variant, price) => {
      const q = await act('lead', l.id, 'quote', { name, billingMethod: 'ordered', ...(variant ? { variant } : {}) });
      assert.equal(q.status, 200, JSON.stringify(q.data));
      await line(q.data.open.id, name, price);
      return (await admin.get(`/models/sale_order/${q.data.open.id}`)).data;
    };
    const a = await quote('Wärmepumpe 9 kW', null, '18000'); // ohne Angabe: Variante wie bisher
    const b = await quote('Wärmepumpe 12 kW', 'variant', '21000');
    const pv = await quote('PV-Anlage 6 kWp (anderes Gewerk)', 'separate', '9000');
    const pv2 = await quote('Speicher 5 kWh (anderes Gewerk)', 'separate', '4000');
    assert.deepEqual([a.leadVariant, b.leadVariant, pv.leadVariant, pv2.leadVariant], [true, true, false, false]);
    let x = (await admin.get(`/models/lead/${l.id}`)).data;
    assert.equal(x.quotedAmount, '34000.00', 'höchste Variante + eigene Leistungen');

    // eine eigene Leistung beauftragen: alles andere bleibt offen, der Lead ist gewonnen
    let r = await act('sale_order', pv2.id, 'confirm');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, new RegExp(`offen bleiben: ${a.number}, ${b.number}, ${pv.number}`));
    x = (await admin.get(`/models/lead/${l.id}`)).data;
    assert.equal(x.state, 'won');
    assert.equal(x.orderId, pv2.id);
    for (const o of [a, b, pv]) assert.equal((await admin.get(`/models/sale_order/${o.id}`)).data.state, 'draft');

    // die Variante B beauftragen: Variante A storniert (mit Vermerk), die PV-Anlage bleibt offen
    r = await act('sale_order', b.id, 'confirm');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, new RegExp(`Varianten storniert: ${a.number}; offen bleiben \\(eigene Leistungen\\): ${pv.number}`));
    assert.equal((await admin.get(`/models/sale_order/${a.id}`)).data.state, 'cancel');
    assert.equal((await admin.get(`/models/sale_order/${pv.id}`)).data.state, 'draft');
    const notes = await sql(`SELECT model, record_id, body FROM messages WHERE model = 'sale_order' AND record_id = ANY($1) ORDER BY id`, [[a.id, b.id]]);
    assert.ok(notes.some((n) => n.record_id === a.id && n.body === `Storniert: Die Variante ${b.number} zum selben Lead wurde beauftragt.`), JSON.stringify(notes));
    assert.ok(notes.some((n) => n.record_id === b.id && n.body.startsWith(`Andere Angebote zum Lead – Varianten storniert: ${a.number}`)), JSON.stringify(notes));
    x = (await admin.get(`/models/lead/${l.id}`)).data;
    assert.equal(x.quotedAmount, '34000.00', 'B + PV + Speicher');
    // die PV-Anlage später ebenfalls beauftragen
    assert.equal((await act('sale_order', pv.id, 'confirm')).status, 200);
    assert.equal((await admin.get(`/models/sale_order/${pv.id}`)).data.state, 'confirmed');
  });

  test('Verloren nur mit Grund; offene Angebote werden storniert; wieder öffnen löscht den Grund', async () => {
    const wp = (await admin.get('/models/business_area?q=Wärmepumpen')).data.items[0];
    const l = (await admin.post('/models/lead', { customerType: 'private', contactName: 'Herr Abendstern', city: 'Unna', businessAreaId: wp.id })).data;
    const q = await act('lead', l.id, 'quote', { name: 'Wärmepumpe 9 kW', billingMethod: 'ordered' });
    const drag = await admin.patch(`/models/lead/${l.id}`, { stageId: stage('lost').id });
    assert.equal(drag.status, 400);
    assert.ok(drag.data.fields.lostReasonId, JSON.stringify(drag.data));
    const reason = (await admin.get('/models/lead_lost_reason?q=Preis')).data.items[0];
    const r = await act('lead', l.id, 'lost', { lostReasonId: reason.id, lostNote: 'Mitbewerber 15 % günstiger' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    let x = (await admin.get(`/models/lead/${l.id}`)).data;
    assert.equal(x.state, 'lost');
    assert.equal(x.probability, 0);
    assert.ok(x.closedAt);
    assert.equal((await admin.get(`/models/sale_order/${q.data.open.id}`)).data.state, 'cancel');
    assert.equal(x.quotedAmount, '0.00');
    await act('lead', l.id, 'reopen');
    x = (await admin.get(`/models/lead/${l.id}`)).data;
    assert.equal(x.state, 'open');
    assert.equal(x.lostReasonId, null);
    assert.equal(x.closedAt, null);
    // für die Auswertung wieder verlieren
    await act('lead', l.id, 'lost', { lostReasonId: reason.id });
  });

  test('Wiedervorlage: am Tag einmal Benachrichtigung an die/den Verantwortliche/n, neues Datum erinnert erneut', async () => {
    const l = (await admin.post('/models/lead', { customerType: 'private', contactName: 'Frau Mittag', businessAreaId: pvArea.id })).data;
    const r = await act('lead', l.id, 'followup', { nextActionOn: TODAY, nextAction: 'Nachfragen, ob Förderbescheid da ist' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const [{ n }] = await sql('SELECT lead_followup_reminders() AS n');
    assert.ok(n >= 1);
    const mine = (await admin.get('/notifications')).data.items.filter((x) => x.url === `/m/lead/${l.id}`);
    assert.equal(mine.length, 1);
    assert.match(mine[0].title, /^Wiedervorlage heute: PV privat – Frau Mittag/);
    assert.match(mine[0].body, /Förderbescheid/);
    await sql('SELECT lead_followup_reminders()');
    assert.equal((await admin.get('/notifications')).data.items.filter((x) => x.url === `/m/lead/${l.id}`).length, 1, 'nur einmal');
    await admin.patch(`/models/lead/${l.id}`, { nextActionOn: '2020-01-01' });
    assert.equal((await sql('SELECT reminded_on FROM leads WHERE id = $1', [l.id]))[0].reminded_on, null);
    await sql('SELECT lead_followup_reminders()');
    const again = (await admin.get('/notifications')).data.items.filter((x) => x.url === `/m/lead/${l.id}`);
    assert.equal(again.length, 2);
    assert.match(again[0].title, /^Wiedervorlage überfällig/);
  });

  test('Auswertung: Abschlussquote und Auftragswert je Geschäftsbereich und Quelle, Verlustgründe', async () => {
    const year = Number(TODAY.slice(0, 4));
    const r = await admin.get(`/leads/report?year=${year}`);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const pv = r.data.areas.find((a) => a.name === 'PV privat');
    assert.equal(pv.won, 1);
    assert.equal(pv.lost, 0);
    assert.equal(pv.winRate, 100);
    assert.equal(pv.wonAmount, 19100);
    assert.ok(pv.open >= 1);
    assert.equal(pv.private, pv.total);
    const wp = r.data.areas.find((a) => a.name === 'Wärmepumpen');
    assert.equal(wp.lost, 1);
    assert.equal(wp.winRate, 0);
    const ls = r.data.areas.find((a) => a.name === 'Ladestationen');
    assert.equal(ls.business, 1);
    assert.equal(ls.wonAmount, 15600);
    assert.ok(r.data.sources.find((s) => s.name === 'Website').won === 1);
    assert.deepEqual(r.data.lostReasons.find((x) => x.name === 'Preis zu hoch'), { name: 'Preis zu hoch', n: 1 });
  });
});

describe('Branchenneutral: eigene Felder, Vorlagenpakete, Nachschlagetabellen', () => {
  const sql = async (q, params = []) => {
    const c = new pg.Client(DB);
    await c.connect();
    try {
      return (await c.query(q, params)).rows;
    } finally {
      await c.end();
    }
  };
  const meta = async (model) => (await admin.get('/meta')).data.find((m) => m.name === model);
  let field, partner;

  test('Kein Branchen-Inhalt im Code: Pakete liefern Geschäftsbereiche, Vorlagen, Formulare, Felder', async () => {
    const list = (await admin.get('/packages')).data;
    const energy = list.find((p) => p.code === 'energie-netzbau');
    assert.equal(energy.installed, true);
    assert.deepEqual(energy.requires, ['aussendienst-basis']);
    assert.equal(list.find((p) => p.code === 'aussendienst-basis').installed, true, 'Voraussetzung mit installiert');
    assert.ok(energy.contents.projectTemplates >= 4 && energy.contents.customFields >= 8);
    // nochmal installieren ändert nichts
    const again = await admin.post('/packages/energie-netzbau/install');
    assert.equal(again.data.message, 'Installiert – alles war schon vorhanden');
    // Felder des Pakets erscheinen an Aufgaben im eigenen Abschnitt
    const task = await meta('task');
    const f = task.fields.find((x) => x.key === 'x_netzbetreiber');
    assert.equal(f.custom, true);
    assert.ok(task.groups.some((g) => g.key === f.group && g.label === 'Netzanschluss'));
    // nur Administratoren
    const monteur = await login('max@example.com', 'monteur123').catch(() => null);
    if (monteur) assert.equal((await monteur.post('/packages/energie-netzbau/install')).status, 403);
    assert.equal((await admin.post('/packages/gibt-es-nicht/install')).status, 404);
  });

  test('Eigenes Feld anlegen: erscheint in Meta, wird gespeichert, gefiltert, gesucht und sortiert', async () => {
    const r = await admin.post('/models/custom_field', {
      model: 'partner',
      label: 'Kundenklasse',
      type: 'selection',
      optionsText: 'A-Kunde\nB-Kunde\nc=Gelegenheitskunde',
      section: 'Vertrieb intern',
      inList: true,
      searchable: true,
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    field = r.data;
    assert.equal(field.code, 'kundenklasse');
    assert.deepEqual(field.options, [['a_kunde', 'A-Kunde'], ['b_kunde', 'B-Kunde'], ['c', 'Gelegenheitskunde']]);
    const m = await meta('partner');
    const f = m.fields.find((x) => x.key === 'x_kundenklasse');
    assert.equal(f.type, 'selection');
    assert.equal(f.list, true);
    partner = (await admin.post('/models/partner', { name: 'Feldtest GmbH', x_kundenklasse: 'a_kunde' })).data;
    assert.equal(partner.x_kundenklasse, 'a_kunde');
    await admin.post('/models/partner', { name: 'Feldtest Zwei GmbH', x_kundenklasse: 'c' });
    const hit = (await admin.get('/models/partner?f.x_kundenklasse=a_kunde')).data;
    assert.deepEqual(hit.items.map((p) => p.name), ['Feldtest GmbH']);
    const sorted = (await admin.get('/models/partner?q=Feldtest&sort=-x_kundenklasse')).data.items.map((p) => p.x_kundenklasse);
    assert.deepEqual(sorted, ['c', 'a_kunde']);
    assert.equal((await admin.get('/models/partner?q=b_kunde')).data.total, 0);
    const bad = await admin.patch(`/models/partner/${partner.id}`, { x_kundenklasse: 'z' });
    assert.equal(bad.status, 400);
    assert.ok(bad.data.fields.x_kundenklasse);
    // leeren entfernt den Wert
    await admin.patch(`/models/partner/${partner.id}`, { x_kundenklasse: null });
    assert.deepEqual((await sql('SELECT custom FROM partners WHERE id = $1', [partner.id]))[0].custom, {});
    // Verlauf zeigt die Änderung
    const hist = (await admin.get(`/models/partner/${partner.id}/history`)).data;
    assert.ok(hist.some((h) => h.changes && 'x_kundenklasse' in h.changes));
  });

  test('Die Datenbank prüft eigene Felder: Typ, Pflicht, Verweis, unbekannte Schlüssel', async () => {
    const num = (await admin.post('/models/custom_field', { model: 'vehicle', label: 'Tankkarte Limit', type: 'money' })).data;
    const emp = (await admin.post('/models/custom_field', { model: 'vehicle', label: 'Fahrzeugpate', type: 'many2one', relation: 'employee' })).data;
    assert.equal(emp.relationTable, 'employees');
    const pate = (await admin.post('/models/employee', { firstName: 'Paula', lastName: 'Pate' })).data;
    const vr = await admin.post('/models/vehicle', { name: 'Feldtest Transporter', x_tankkarte_limit: '250,5', x_fahrzeugpate: pate.id });
    assert.equal(vr.status, 201, JSON.stringify(vr.data));
    const v = vr.data;
    assert.equal(v.x_tankkarte_limit, '250.50');
    assert.equal(v._display.x_fahrzeugpate, 'Paula Pate', 'Anzeigename des Verweises');
    const wrong = await admin.patch(`/models/vehicle/${v.id}`, { x_fahrzeugpate: 99999 });
    assert.equal(wrong.status, 400);
    assert.ok(wrong.data.fields.x_fahrzeugpate, JSON.stringify(wrong.data));
    await assert.rejects(sql(`UPDATE vehicles SET custom = '{"gibt_es_nicht": 1}' WHERE id = $1`, [v.id]), /Unbekanntes eigenes Feld/);
    await assert.rejects(sql(`UPDATE vehicles SET custom = '{"tankkarte_limit": "viel"}' WHERE id = $1`, [v.id]), /Ungültiger Wert/);
    // Pflichtfeld
    const req = (await admin.post('/models/custom_field', { model: 'vehicle', label: 'Kostenstelle Fahrzeug', type: 'char', required: true })).data;
    const missing = await admin.post('/models/vehicle', { name: 'Ohne Kostenstelle' });
    assert.equal(missing.status, 400);
    assert.ok(missing.data.fields.x_kostenstelle_fahrzeug);
    await admin.patch(`/models/custom_field/${req.id}`, { active: false });
    assert.equal((await admin.post('/models/vehicle', { name: 'Ohne Kostenstelle' })).status, 201, 'archiviertes Feld gilt nicht mehr');
    // Kürzel und Typ bleiben
    assert.equal((await admin.patch(`/models/custom_field/${num.id}`, { type: 'int' })).status, 409);
    assert.equal((await admin.patch(`/models/custom_field/${num.id}`, { code: 'neu' })).status, 409);
    // Löschen entfernt die Werte
    assert.equal((await admin.del(`/models/custom_field/${num.id}`)).status, 204);
    assert.equal((await sql('SELECT custom ? $2 AS has FROM vehicles WHERE id = $1', [v.id, 'tankkarte_limit']))[0].has, false);
    assert.equal((await meta('vehicle')).fields.some((f) => f.key === 'x_tankkarte_limit'), false);
    // Bereiche ohne eigene Felder werden abgelehnt
    assert.equal((await admin.post('/models/custom_field', { model: 'uom', label: 'X', type: 'char' })).status, 400);
  });

  test('Formularfelder werden aus Feldern der Aufgabe vorbelegt – auch aus eigenen Feldern', async () => {
    const tpl = (await admin.get('/forms/templates')).data.find((x) => x.code === 'hausanschlusskontrolle');
    const p = (await admin.get('/models/project?limit=1')).data.items[0];
    const t = (await admin.post('/models/task', { name: 'Vorbelegung', projectId: p.id, siteStreet: 'Lindenallee 4', siteZip: '45127', siteCity: 'Essen', x_objekt_id: 'EQ-778899' })).data;
    assert.equal(t.x_objekt_id, 'EQ-778899');
    const e = (await admin.post('/models/form_entry', { templateId: tpl.id, taskId: t.id })).data;
    assert.equal(e.data.strasse, 'Lindenallee 4');
    assert.equal(e.data.ort, '45127 Essen');
    assert.equal(e.data.eqNa, 'EQ-778899');
  });

  test('„Erledigt“ wählt die abschließende Phase, die nicht als storniert gekennzeichnet ist – egal wie sie heißt', async () => {
    const stages = (await admin.get('/models/task_stage?limit=50')).data.items;
    const done = stages.find((s) => s.closed && !s.cancelled);
    await admin.patch(`/models/task_stage/${done.id}`, { name: 'Fertig und abgerechnet' });
    const p = (await admin.get('/models/project?limit=1')).data.items[0];
    const t = (await admin.post('/models/task', { name: 'Phase egal', projectId: p.id })).data;
    const r = await admin.post(`/models/task/${t.id}/actions/done`, {});
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.record.stageId, done.id);
  });

  test('Module ausschalten: aus Menü, Formularen und API verschwunden, Daten bleiben; Abhängigkeiten geprüft', async () => {
    const list = (await admin.get('/modules')).data;
    assert.ok(list.find((m) => m.code === 'measurement').active);
    const sheets = (await admin.get('/measurement-sheets/summary')).status;
    const before = (await admin.get('/models/measurement?limit=1')).data.total;
    const off = await admin.put('/modules/measurement', { active: false });
    assert.equal(off.status, 200, JSON.stringify(off.data));
    try {
      const meta = (await admin.get('/meta')).data;
      assert.ok(!meta.some((m) => m.name === 'measurement' || m.name === 'measurement_sheet'));
      const order = meta.find((m) => m.name === 'sale_order');
      assert.ok(!order.actions.some((a) => a.key === 'measure'), 'Aktion „Aufmaß anlegen“ ausgeblendet');
      assert.ok(!order.fields.some((f) => f.key === 'measurementIds'), 'Verweise ausgeblendet');
      assert.equal((await admin.get('/models/measurement')).status, 404);
      assert.equal((await admin.get('/measurement-sheets/summary')).status, 404);
      assert.ok(!(await admin.get('/auth/me')).data.modules.includes('measurement'));
      const so = (await admin.get('/models/sale_order?limit=1')).data.items[0];
      assert.equal((await admin.post(`/models/sale_order/${so.id}/actions/measure`, {})).status, 404);
    } finally {
      await admin.put('/modules/measurement', { active: true });
    }
    assert.equal((await admin.get('/models/measurement?limit=1')).data.total, before, 'Daten unverändert');
    assert.equal((await admin.get('/measurement-sheets/summary')).status, sheets);
    // Abhängigkeiten
    const dep = await admin.put('/modules/stock', { active: false });
    assert.equal(dep.status, 409);
    assert.match(dep.data.message, /Reststücke|Einkauf/);
    const monteur = await login('max@example.com', 'monteur123').catch(() => null);
    if (monteur) assert.equal((await monteur.put('/modules/sales', { active: false })).status, 403);
  });

  test('Im Code stehen keine Branchenbegriffe (nur in Vorlagenpaketen)', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const root = path.join(import.meta.dirname, '..', '..');
    const words = /hausanschl|netzbetreiber|netzbau|photovolt|\bpv[- ]|wallbox|wärmepumpe|zählerwechsel|marktraum|netzbetreiber|\bnvp\b|\bkwp\b|eq_na/i;
    const hits = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        // Demodaten (node dist/demo/cli.js): Beispieldaten zum Vorlagenpaket Energie/Netzbau, keine Programmlogik
        if (e.isDirectory()) p !== path.join(root, 'api', 'src', 'demo') && walk(p);
        else if (/\.(ts|tsx)$/.test(e.name)) {
          fs.readFileSync(p, 'utf8').split('\n').forEach((line, i) => words.test(line) && hits.push(`${path.relative(root, p)}:${i + 1}: ${line.trim().slice(0, 100)}`));
        }
      }
    };
    walk(path.join(root, 'api', 'src'));
    walk(path.join(root, 'web', 'src'));
    assert.deepEqual(hits, []);
  });
});

describe('Serviceverträge: Laufzeit, Kündigung, wiederkehrende Rechnungen, Termine vor Ort', () => {
  const act = (id, key, body = {}) => admin.post(`/models/service_contract/${id}/actions/${key}`, body);
  const get = async (id) => (await admin.get(`/models/service_contract/${id}`)).data;
  const sql = async (q, params = []) => {
    const c = new pg.Client(DB);
    await c.connect();
    try {
      return (await c.query(q, params)).rows;
    } finally {
      await c.end();
    }
  };
  const iso = (d) => d.toISOString().slice(0, 10);
  const monthsAgo = (m) => {
    const d = new Date();
    return iso(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - m, 1)));
  };
  let customer, product, form, device, a, b;
  const contract = (extra) =>
    admin.post('/models/service_contract', {
      name: 'Wartung Anlage',
      partnerId: customer.id,
      startDate: '2026-01-01',
      minTermMonths: 12,
      renewMonths: 12,
      noticeDays: 90,
      billingMonths: '3',
      billingMode: 'advance',
      serviceMonths: '12',
      ...extra,
    });

  before(async () => {
    customer = (await admin.post('/models/partner', { name: 'Vertragskunde KG', isCompany: true, street: 'Am Markt 3', zip: '50667', city: 'Köln', paymentTermDays: 21 })).data;
    const uom = (await admin.get('/models/uom?limit=1')).data.items[0];
    const pr = await admin.post('/models/product', { name: 'Wartungspauschale', type: 'service', uomId: uom.id, salePrice: '300', taxRate: '19' });
    assert.equal(pr.status, 201, JSON.stringify(pr.data));
    product = pr.data;
    form = (await admin.get('/models/form_template?q=Wartungsprotokoll')).data.items[0];
    const proj = (await admin.post('/models/project', { name: 'Montage Vertragskunde', partnerId: customer.id })).data;
    const task = (await admin.post('/models/task', { name: 'Montage', projectId: proj.id })).data;
    const d = await admin.post('/models/device', { productId: product.id, serialNumber: 'SN-4711', taskId: task.id, partnerId: customer.id });
    assert.equal(d.status, 201, JSON.stringify(d.data));
    device = d.data;
  });

  test('Anlegen und aktivieren: Einsatzort und Zahlungsziel vom Kunden, Betrag aus Positionen, Laufzeitende und erste Termine', async () => {
    assert.ok(form, 'Paket liefert das Formular „Wartungsprotokoll“');
    const r = await contract({ formTemplateId: form.id, serviceHours: '2,5', deviceIds: [device.id] });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    a = r.data;
    assert.match(a.number, /^SV-\d{5}$/);
    assert.equal(a.state, 'draft');
    assert.equal(a.siteCity, 'Köln');
    assert.equal(a.paymentTermDays, 21);
    assert.equal(a.endDate, null);
    // ohne Positionen keine leeren Rechnungen
    const empty = await act(a.id, 'activate');
    assert.equal(empty.status, 400);
    assert.ok(empty.data.fields?.lineIds);
    assert.equal((await admin.post('/models/service_contract_line', { contractId: a.id, productId: product.id, quantity: '1' })).status, 201);
    assert.equal((await admin.post('/models/service_contract_line', { contractId: a.id, description: 'Verschleißteile pauschal', quantity: '2', unitPrice: '25', taxRate: '19' })).status, 201);
    let c = await get(a.id);
    assert.equal(Number(c.amountPerPeriod), 350);
    assert.equal(Number(c.amountPerYear), 1400);
    const on = await act(a.id, 'activate');
    assert.equal(on.status, 200, JSON.stringify(on.data));
    assert.match(on.data.message, /bis 31\.12\.2026.*erste Rechnung am 01\.01\.2026.*erster Termin am 01\.01\.2027/);
    c = await get(a.id);
    assert.equal(c.state, 'active');
    assert.equal(c.endDate, '2026-12-31');
    assert.equal(c.nextInvoiceOn, '2026-01-01');
    assert.equal(c.nextServiceOn, '2027-01-01');
    assert.ok(c.projectId, 'Projekt für die Termine');
    // Beginn steht fest, Status nur über Aktionen
    const move = await admin.patch(`/models/service_contract/${a.id}`, { startDate: '2026-02-01' });
    assert.equal(move.status, 409);
    await assert.rejects(sql(`UPDATE service_contracts SET state = 'draft' WHERE id = $1`, [a.id]), /Statuswechsel/);
  });

  test('Rechnungen im Voraus: fällige Zeiträume werden nachgeholt, als Entwurf mit Zeitraum, Vertragsnummer und Zahlungsziel', async () => {
    const r = await act(a.id, 'invoice_now', { upTo: '2026-11-10' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /^4 Rechnungen/);
    const inv = (await admin.get(`/models/invoice?f.serviceContractId=${a.id}&sort=id&limit=10`)).data.items;
    assert.equal(inv.length, 4);
    assert.deepEqual(inv.map((i) => [i.serviceStart, i.serviceEnd]), [
      ['2026-01-01', '2026-03-31'],
      ['2026-04-01', '2026-06-30'],
      ['2026-07-01', '2026-09-30'],
      ['2026-10-01', '2026-12-31'],
    ]);
    const last = (await admin.get(`/models/invoice/${inv[3].id}`)).data;
    assert.equal(last.state, 'draft');
    assert.equal(last.customerRef, a.number);
    assert.equal(last.paymentTermDays, 21);
    assert.equal(Number(last.amountUntaxed), 350);
    assert.match(last.introText, /gemäß Vertrag SV-\d+ .* 01\.10\.2026 bis 31\.12\.2026/);
    assert.equal((await get(a.id)).nextInvoiceOn, '2027-01-01');
    const again = await act(a.id, 'invoice_now', { upTo: '2026-11-10' });
    assert.match(again.data.message, /Nichts fällig – nächste Rechnung am 01\.01\.2027/);
  });

  test('Termin vor Ort: Aufgabe mit Frist, Einsatzort, Stunden, Geräten und vorgesehenem Formular', async () => {
    const r = await act(a.id, 'schedule_now');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const t = (await admin.get(`/models/task/${r.data.open.id}`)).data;
    assert.equal(t.name, 'Wartung Anlage', 'Bezeichnung nicht doppelt');
    assert.equal(t.deadline, '2027-01-01');
    assert.equal(t.siteCity, 'Köln');
    assert.equal(Number(t.allocatedHours), 2.5);
    assert.equal(t.formTemplateId, form.id);
    assert.equal(t.serviceContractId, a.id);
    assert.equal(t.voucherNumber, a.number);
    assert.match(t.description, /Wartungspauschale, Seriennummer SN-4711/);
    assert.equal((await get(a.id)).nextServiceOn, '2028-01-01');
    // das vorgesehene Formular übernimmt die Vertragsnummer
    const e = (await admin.post('/models/form_entry', { templateId: form.id, taskId: t.id })).data;
    assert.ok(Object.values(e.data).includes(a.number), JSON.stringify(e.data));
  });

  test('Kündigung: rechtzeitig zum Laufzeitende, verspätet zum Ende der Verlängerung; Rücknahme; danach keine Termine und Rechnungen mehr', async () => {
    let r = await act(a.id, 'notice', {});
    assert.equal(r.status, 400, 'Eingangsdatum ist Pflicht');
    r = await act(a.id, 'notice', { noticeReceivedOn: '2026-09-15' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /31\.12\.2026/);
    r = await act(a.id, 'withdraw_notice');
    let c = await get(a.id);
    assert.equal(c.state, 'active');
    assert.equal(c.noticeReceivedOn, null);
    // 90 Tage vor dem 31.12. verpasst → ein weiteres Jahr
    r = await act(a.id, 'notice', { noticeReceivedOn: '2026-11-10' });
    assert.match(r.data.message, /31\.12\.2027/);
    c = await get(a.id);
    assert.equal(c.state, 'notice');
    assert.equal(c.endDate, '2027-12-31');
    const s = await act(a.id, 'schedule_now');
    assert.match(s.data.message, /Kein Termin mehr fällig/);
    assert.equal((await get(a.id)).nextServiceOn, null);
    r = await act(a.id, 'invoice_now', { upTo: '2028-06-30' });
    assert.match(r.data.message, /^4 Rechnungen/);
    c = await get(a.id);
    assert.equal(c.nextInvoiceOn, null);
    assert.match((await act(a.id, 'invoice_now', { upTo: '2029-01-01' })).data.message, /Keine weitere Rechnung/);
  });

  test('Unbefristet, monatlich nachträglich: Kündigung zum Monatsende, letzter Monat anteilig nach Tagen', async () => {
    b = (await contract({ name: 'Service Druckerflotte', startDate: '2026-01-15', minTermMonths: 0, noticeDays: 30, billingMonths: '1', billingMode: 'arrears', serviceMonths: '0' })).data;
    await admin.post('/models/service_contract_line', { contractId: b.id, description: 'Servicepauschale', quantity: '1', unitPrice: '50', taxRate: '19' });
    await act(b.id, 'activate');
    let c = await get(b.id);
    assert.equal(c.endDate, null);
    assert.equal(c.nextInvoiceOn, '2026-02-15', 'nachträglich: nach dem ersten Monat');
    assert.equal(c.nextServiceOn, null);
    assert.equal(c.projectId, null, 'ohne Termine kein Projekt');
    assert.match((await act(b.id, 'notice', { noticeReceivedOn: '2026-11-10' })).data.message, /31\.12\.2026/);
    const r = await act(b.id, 'invoice_now', { upTo: '2027-03-01' });
    assert.match(r.data.message, /^12 Rechnungen/);
    const inv = (await admin.get(`/models/invoice?f.serviceContractId=${b.id}&sort=id&limit=20`)).data.items;
    assert.deepEqual([inv[0].serviceStart, inv[0].serviceEnd], ['2026-01-15', '2026-02-14']);
    const last = (await admin.get(`/models/invoice/${inv[11].id}`)).data;
    assert.deepEqual([last.serviceStart, last.serviceEnd], ['2026-12-15', '2026-12-31']);
    const lines = (await admin.get(`/models/invoice_line?f.invoiceId=${last.id}`)).data.items;
    assert.match(lines[0].description, /anteilig 17 von 31 Tagen/);
    assert.equal(Number(last.amountUntaxed), 27.42);
    assert.equal((await get(b.id)).nextInvoiceOn, null);
  });

  test('Tageslauf: Verträge verlängern sich, enden ohne Verlängerung, Erinnerung vor dem Ende, Faktura erfährt von Entwürfen', async () => {
    const mk = async (extra) => {
      const c = (await contract({ billingMonths: '0', serviceMonths: '0', ...extra })).data;
      assert.equal((await act(c.id, 'activate')).status, 200);
      return c;
    };
    const role = (await admin.get('/models/role?q=Faktura')).data.items[0];
    assert.ok(role.permissions.includes('service_contract.write'), 'Faktura pflegt Verträge');
    await admin.post('/models/user', { name: 'Fiona Faktura', login: 'fiona@example.com', password: 'faktura123', companyId: 1, roleIds: [role.id] });
    const fiona = await login('fiona@example.com', 'faktura123');
    const renew = await mk({ name: 'verlängert sich', startDate: monthsAgo(13) });
    const stop = await mk({ name: 'endet', startDate: monthsAgo(13), renewMonths: 0 });
    const soon = await mk({ name: 'endet bald', startDate: monthsAgo(11), renewMonths: 0 });
    const due = (await contract({ name: 'fällig', startDate: monthsAgo(3), billingMonths: '3', serviceMonths: '3', serviceLeadDays: 30 })).data;
    await admin.post('/models/service_contract_line', { contractId: due.id, description: 'Quartalspauschale', quantity: '1', unitPrice: '30', taxRate: '19' });
    await act(due.id, 'activate');
    const r = await admin.post('/models/service_contract/list-actions/run_due', {});
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /2 Rechnungen als Entwurf, 1 Termin angelegt, 1 verlängert, 1 beendet/);
    const x = await get(renew.id);
    assert.equal(x.state, 'active');
    assert.ok(x.endDate > iso(new Date()), 'Laufzeit reicht in die Zukunft');
    assert.equal((await get(stop.id)).state, 'ended');
    const n = (await admin.get('/notifications')).data.items;
    assert.ok(n.some((i) => i.title.startsWith('Vertrag endet am') && i.title.includes(soon.number)), 'Erinnerung an den Verantwortlichen');
    assert.ok((await fiona.get('/notifications')).data.items.some((i) => /2 Vertragsrechnungen als Entwurf/.test(i.title)), 'Faktura bekommt Bescheid');
    // ein zweiter Lauf am selben Tag ändert nichts
    assert.match((await admin.post('/models/service_contract/list-actions/run_due', {})).data.message, /^0 Rechnungen als Entwurf, 0 Termine angelegt$/);
    // beendet = nur noch lesen
    assert.equal((await admin.patch(`/models/service_contract/${stop.id}`, { name: 'neu' })).status, 409);
  });

  test('Modul ausschalten: Verträge verschwinden aus Menü und API, Verweise an Aufgaben und Rechnungen ebenfalls', async () => {
    assert.equal((await admin.put('/modules/contracts', { active: false })).status, 200);
    try {
      const meta = (await admin.get('/meta')).data;
      assert.ok(!meta.some((m) => m.name === 'service_contract'));
      assert.ok(!meta.find((m) => m.name === 'task').fields.some((f) => f.key === 'serviceContractId'));
      assert.ok(!meta.find((m) => m.name === 'invoice').fields.some((f) => f.key === 'serviceContractId'));
      assert.equal((await admin.get('/models/service_contract')).status, 404);
    } finally {
      await admin.put('/modules/contracts', { active: true });
    }
    assert.equal((await admin.get(`/models/service_contract/${a.id}`)).status, 200);
  });
});

describe('Vertretung: während einer Abwesenheit entscheidet und erfährt die Vertretung', () => {
  const sql = async (q, params = []) => {
    const c = new pg.Client(DB);
    await c.connect();
    try {
      return (await c.query(q, params)).rows;
    } finally {
      await c.end();
    }
  };
  const day = (d) => new Date(Date.now() + d * 86400000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  // erster Werktag (Mo–Fr) ab d Tagen
  const workday = (d) => {
    for (let i = d; ; i++) if (![0, 6].includes(new Date(`${day(i)}T12:00:00Z`).getUTCDay()) && !['12-24', '12-25', '12-26', '12-31', '01-01'].includes(day(i).slice(5))) return day(i);
  };
  let chef, vertretung, fremd, chefUser, vertretungUser, chefEmp, vertretungEmp, staffEmp, types, sickLeave, request;

  before(async () => {
    const role = (await admin.get('/models/role?q=Monteur')).data.items[0];
    const mk = async (first, last, login) => {
      const u = (await admin.post('/models/user', { name: `${first} ${last}`, login, password: 'vertretung-1234', companyId: 1, roleIds: [role.id] })).data;
      const e = (await admin.post('/models/employee', { firstName: first, lastName: last, userId: u.id })).data;
      assert.ok(e.id, JSON.stringify(e));
      return [u, e];
    };
    [chefUser, chefEmp] = await mk('Clara', 'Chefin', 'clara@example.com');
    [vertretungUser, vertretungEmp] = await mk('Viktor', 'Vertreter', 'viktor@example.com');
    await mk('Frida', 'Fremd', 'frida@example.com');
    staffEmp = (await admin.post('/models/employee', { firstName: 'Sven', lastName: 'Sachbearbeiter', leaveApproverId: chefUser.id })).data;
    const r = await admin.patch(`/models/employee/${chefEmp.id}`, { deputyId: vertretungEmp.id });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    chef = await login('clara@example.com', 'vertretung-1234');
    vertretung = await login('viktor@example.com', 'vertretung-1234');
    fremd = await login('frida@example.com', 'vertretung-1234');
    types = (await admin.get('/models/leave_type?limit=50')).data.items;
  });

  test('Vertretung eintragen: nicht sich selbst', async () => {
    const meta = (await admin.get('/meta')).data.find((m) => m.name === 'employee');
    assert.ok(meta.fields.some((f) => f.key === 'deputyId'));
    const self = await admin.patch(`/models/employee/${vertretungEmp.id}`, { deputyId: vertretungEmp.id });
    assert.equal(self.status, 400);
    assert.equal(self.data.fields.deputyId, 'Niemand kann sich selbst vertreten');
  });

  test('Genehmigerin fehlt: Antrag geht auch an die Vertretung, die ihn in ihrer Liste sieht und entscheiden darf', async () => {
    // die Chefin ist krank (gilt sofort)
    const sick = types.find((t) => t.kind === 'sick');
    sickLeave = (await admin.post('/models/leave', { employeeId: chefEmp.id, typeId: sick.id, dateFrom: day(-1), dateTo: day(1) })).data;
    assert.equal(sickLeave.state, 'approved');
    assert.equal((await sql('SELECT kraken_stand_in($1) AS who', [chefUser.id]))[0].who, vertretungUser.id);

    const vacation = types.find((t) => t.kind === 'vacation');
    request = (await admin.post('/models/leave', { employeeId: staffEmp.id, typeId: vacation.id, dateFrom: workday(20), dateTo: workday(20) })).data;
    assert.equal(request.state, 'requested');
    assert.equal(request.approverId, chefUser.id);

    const own = (await chef.get('/notifications')).data.items.find((n) => n.title === 'Urlaub-Antrag von Sven Sachbearbeiter');
    assert.ok(own, 'die Chefin bekommt ihn trotzdem (für später)');
    assert.doesNotMatch(own.body, /Vertretung/);
    const copy = (await vertretung.get('/notifications')).data.items.find((n) => n.title === 'Urlaub-Antrag von Sven Sachbearbeiter');
    assert.ok(copy, 'Kopie an die Vertretung');
    assert.match(copy.body, /^In Vertretung für Clara Chefin\./);
    assert.ok(!(await fremd.get('/notifications')).data.items.some((n) => n.title.startsWith('Urlaub-Antrag')));

    const list = (await vertretung.get('/leave/approvals')).data;
    const item = list.find((a) => a.id === request.id);
    assert.ok(item, 'in der Liste der Vertretung');
    assert.equal(item.standInFor, 'Clara Chefin');
    assert.ok(!(await fremd.get('/leave/approvals')).data.some((a) => a.id === request.id));
    assert.equal((await fremd.post(`/leave/approvals/${request.id}`, { decision: 'approve' })).status, 403);
  });

  test('Nur Arbeit geht an die Vertretung, Privates nicht; ohne Vertretung oder selbst abwesend niemand', async () => {
    const count = async (title) => (await sql('SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND title = $2', [vertretungUser.id, title]))[0].n;
    await sql(`SELECT kraken_notify(ARRAY[$1::int], 'Frist heute: Angebot Müller', 'Projekt X', '/m/task/1', 'deadline', 'task', 1)`, [chefUser.id]);
    await sql(`SELECT kraken_notify(ARRAY[$1::int], 'Urlaub genehmigt', 'privat', '/urlaub', 'leave.approved', 'leave', 1)`, [chefUser.id]);
    assert.equal(await count('Frist heute: Angebot Müller'), 1);
    assert.equal(await count('Urlaub genehmigt'), 0);
    // halber Tag zählt nicht als abwesend
    assert.equal((await sql('SELECT kraken_stand_in($1, $2::date) AS who', [chefUser.id, day(5)]))[0].who, null);
    // Vertretung selbst abwesend und ohne eigene Vertretung → niemand
    const sick = types.find((t) => t.kind === 'sick');
    const v = (await admin.post('/models/leave', { employeeId: vertretungEmp.id, typeId: sick.id, dateFrom: day(-3), dateTo: day(3) })).data;
    assert.ok(v.id, JSON.stringify(v));
    assert.equal((await sql('SELECT kraken_stand_in($1) AS who', [chefUser.id]))[0].who, null);
    assert.ok(!(await vertretung.get('/leave/approvals')).data.some((a) => a.id === request.id));
    assert.equal((await admin.post(`/models/leave/${v.id}/actions/cancel`, {})).status, 200);
    assert.equal((await sql('SELECT kraken_stand_in($1) AS who', [chefUser.id]))[0].who, vertretungUser.id);
  });

  test('Vertretung entscheidet; ist die Genehmigerin zurück, liegt alles wieder bei ihr', async () => {
    const r = await vertretung.post(`/leave/approvals/${request.id}`, { decision: 'approve' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const l = (await admin.get(`/models/leave/${request.id}`)).data;
    assert.equal(l.state, 'approved');
    assert.equal(l.decidedBy, vertretungUser.id);
    // zweiter Antrag, Chefin wieder da
    assert.equal((await admin.post(`/models/leave/${sickLeave.id}/actions/cancel`, {})).status, 200);
    const vacation = types.find((t) => t.kind === 'vacation');
    const next = (await admin.post('/models/leave', { employeeId: staffEmp.id, typeId: vacation.id, dateFrom: workday(40), dateTo: workday(40) })).data;
    assert.equal(next.state, 'requested', JSON.stringify(next));
    assert.ok(!(await vertretung.get('/leave/approvals')).data.some((a) => a.id === next.id));
    assert.equal((await vertretung.post(`/leave/approvals/${next.id}`, { decision: 'approve' })).status, 403);
    assert.ok((await chef.get('/leave/approvals')).data.some((a) => a.id === next.id));
  });
});

describe('Suche über alles und Dubletten-Hinweis', () => {
  let baecker, archived;
  before(async () => {
    baecker = (await admin.post('/models/partner', { name: 'Bäckerei Müller GmbH', isCompany: true, email: 'info@mueller-backt.example', phone: '+49 231 9876543', city: 'Dortmund' })).data;
    archived = (await admin.post('/models/partner', { name: 'Bäckerei Müller Altbestand', isCompany: true })).data;
    await admin.patch(`/models/partner/${archived.id}`, { active: false });
  });

  test('Treffer je Bereich; Umlaute, ae/oe/ue und Tippfehler egal; Archiviertes nicht', async () => {
    for (const q of ['Müller', 'Mueller', 'muller', 'Muler Backerei', 'baeckerei']) {
      const r = await admin.get(`/search?q=${encodeURIComponent(q)}`);
      assert.equal(r.status, 200, JSON.stringify(r.data));
      const contacts = r.data.find((g) => g.model === 'partner');
      assert.ok(contacts?.items.some((i) => i.id === baecker.id), `${q} findet die Bäckerei`);
      assert.ok(!contacts.items.some((i) => i.id === archived.id), 'Archiviertes nicht');
      assert.equal(contacts.label, 'Kontakte');
      assert.equal(contacts.app, 'Kontakte');
    }
    const top = (await admin.get('/search?q=Bäckerei Müller')).data[0];
    assert.equal(top.items[0].id, baecker.id, 'genauester Treffer zuerst');
    assert.match(top.items[0].subtitle, /Dortmund/);
    assert.equal((await admin.get('/search?q=x')).status, 400);
    assert.ok(!(await admin.get('/search?q=Bäckerei')).data.some((g) => ['mail_outbox', 'uom', 'role'].includes(g.model)), 'Nachschlagetabellen nicht');
  });

  test('Rechte gelten: ohne Leserecht kein Bereich', async () => {
    const role = (await admin.post('/models/role', { name: 'Nur Aufgaben', permissions: ['task.read'] })).data;
    await admin.post('/models/user', { name: 'Nils Nurtask', login: 'nils@example.com', password: 'nurtask-1234', companyId: 1, roleIds: [role.id] });
    const nils = await login('nils@example.com', 'nurtask-1234');
    const r = await nils.get('/search?q=Bäckerei');
    assert.equal(r.status, 200);
    assert.ok(!r.data.some((g) => g.model === 'partner'));
  });

  test('Suche über alles belegt eine Datenbankverbindung, nicht eine je Bereich (Audit P2)', async () => {
    // Die Tabellen der Bereiche sperren: jede Verbindung, die die Suche gleichzeitig benutzt, wartet dann sichtbar auf die Sperre.
    // Früher lief je Bereich eine eigene Transaktion parallel – mehr als der Pool (10) hat, alle anderen Anfragen warteten.
    const tables = ['partners', 'tasks', 'projects', 'employees', 'products', 'invoices', 'sale_orders', 'leads'];
    const c = new pg.Client(DB);
    await c.connect();
    await c.query('BEGIN');
    await c.query(`LOCK TABLE ${tables.join(', ')} IN ACCESS EXCLUSIVE MODE`);
    const pending = admin.get('/search?q=Bäckerei');
    let waiting = 0;
    for (let i = 0; i < 20 && waiting === 0; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const { rows } = await c.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`);
      waiting = rows[0].n;
    }
    await new Promise((r) => setTimeout(r, 300)); // weitere Verbindungen hätten jetzt ebenfalls zu warten begonnen
    const { rows } = await c.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`);
    await c.query('ROLLBACK');
    await c.end();
    const r = await pending;
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.ok(r.data.some((g) => g.model === 'partner'), 'Suche liefert nach dem Warten Treffer');
    assert.equal(rows[0].n, 1, `gleichzeitig belegte Verbindungen: ${rows[0].n}`);
  });

  test('Suchfeld der Listen ist ebenso tolerant', async () => {
    const r = (await admin.get('/models/partner?q=Mueller%20Dortmund')).data;
    assert.ok(r.items.some((i) => i.id === baecker.id));
  });

  test('Dubletten: gleiche E-Mail, gleiche Telefonnummer (anders geschrieben), ähnlicher Name; sich selbst nicht', async () => {
    let r = await admin.post('/search/duplicates', { model: 'partner', values: { name: 'Baeckerei Mueller', email: 'INFO@mueller-backt.example' } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const hit = r.data.find((h) => h.id === baecker.id);
    assert.deepEqual(hit.reasons, ['gleiche E-Mail', 'ähnlicher Name']);
    r = await admin.post('/search/duplicates', { model: 'partner', values: { name: 'Ganz anders', phone: '0231/987 65 43' } });
    assert.deepEqual(r.data.find((h) => h.id === baecker.id).reasons, ['gleiche Telefonnummer']);
    r = await admin.post('/search/duplicates', { model: 'partner', id: baecker.id, values: { name: 'Bäckerei Müller GmbH' } });
    assert.ok(!r.data.some((h) => h.id === baecker.id));
    // Lead: findet den bestehenden Kontakt
    r = await admin.post('/search/duplicates', { model: 'lead', values: { companyName: 'Bäckerei Müller', contactName: 'Frau Müller' } });
    assert.ok(r.data.some((h) => h.model === 'partner' && h.id === baecker.id));
    assert.deepEqual((await admin.post('/search/duplicates', { model: 'task', values: { name: 'x' } })).data, []);
    const meta = (await admin.get('/meta')).data;
    assert.equal(meta.find((m) => m.name === 'partner').duplicateCheck, true);
    assert.equal(meta.find((m) => m.name === 'task').duplicateCheck, undefined);
  });

  test('Dubletten: ähnlicher Name über den Trigramm-Index (gleicher Ausdruck wie in der Abfrage)', async () => {
    // Die Prüfung läuft beim Tippen; mit similarity(…) >= 0.6 verglich sie jede Zeile (100 000 Kontakte: ~0,5 s je Prüfung).
    // Der Index hilft nur, wenn sein Ausdruck genau zu kraken_norm(Spalte) % … passt.
    const c = new pg.Client(DB);
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('pg_trgm.similarity_threshold', '0.6', true)`);
      await c.query('SET LOCAL enable_seqscan = off');
      for (const [table, col] of [['partners', 'name'], ['leads', 'company_name'], ['leads', 'contact_name']]) {
        const { rows } = await c.query(`EXPLAIN SELECT id FROM ${table} WHERE kraken_norm(${table}.${col}) % kraken_norm($1)`, ['Bäckerei Müller']);
        assert.match(rows.map((r) => r['QUERY PLAN']).join('\n'), new RegExp(`Index Scan on ${table}_${col}_trgm_idx`), `${table}.${col}`);
      }
    } finally {
      await c.query('ROLLBACK');
      await c.end();
    }
  });
});

describe('Dashboards: Übersicht je App, eigene und geteilte, ohne Code und mit SQL (nur lesend)', () => {
  let roles, gestalter, entwickler, lesend, gRole, eRole, mine, sqlDash;
  const q = (who, body) => who.post('/dashboards/query', body);
  const panel = (extra) => ({ id: 'p1', title: 'Test', type: 'stat', x: 0, y: 0, w: 3, h: 3, source: 'model', model: { model: 'partner', measure: 'count' }, options: {}, ...extra });

  before(async () => {
    roles = (await admin.get('/models/role?limit=100')).data.items;
    const role = (n) => roles.find((r) => r.name === n);
    gRole = role('Dashboards gestalten');
    eRole = role('Dashboards mit SQL (Entwicklung)');
    assert.ok(gRole && eRole, 'Rollen für Dashboards');
    const lesen = role('Nur Lesen');
    const mk = async (login, roleIds) => {
      const r = await admin.post('/models/user', { name: login, login, password: 'dashboard-1234', companyId: 1, roleIds });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      return login;
    };
    gestalter = await login(await mk('gestalter@example.com', [gRole.id, lesen.id]), 'dashboard-1234');
    entwickler = await login(await mk('entwickler@example.com', [eRole.id, lesen.id]), 'dashboard-1234');
    lesend = await login(await mk('lesend@example.com', [lesen.id]), 'dashboard-1234');
    await admin.post('/models/partner', { name: 'Dashboard Firma GmbH', isCompany: true });
    await admin.post('/models/partner', { name: 'Dora Dashboard', isCompany: false });
  });

  test('Standard-Übersicht je App; Liste zeigt nur Apps, die man sieht; Panels liefern Daten', async () => {
    const all = (await admin.get('/dashboards')).data;
    assert.deepEqual(all.can, { create: true, sql: true, manage: true });
    for (const app of ['Faktura', 'Vertrieb', 'Verträge', 'Projekte', 'Einkauf', 'Fuhrpark', 'Zeiterfassung']) {
      assert.ok(all.items.some((d) => d.appDefault && d.app === app), `Übersicht ${app}`);
    }
    const f = (await admin.get('/dashboards/app/Faktura')).data;
    assert.equal(f.name, 'Übersicht Faktura');
    for (const p of f.panels) {
      const r = await q(admin, { dashboardId: f.id, panelId: p.id, range: f.timeRange });
      assert.equal(r.status, 200, `${p.title}: ${JSON.stringify(r.data)}`);
    }
    // „Nur Lesen“ hat keine Rechnungen → keine Faktura-Übersicht in der Liste
    const mineList = (await lesend.get('/dashboards')).data;
    assert.ok(!mineList.items.some((d) => d.app === 'Faktura'));
    assert.deepEqual(mineList.can, { create: false, sql: false, manage: false });
    assert.equal((await lesend.post('/dashboards', { name: 'x' })).status, 403);
  });

  test('Ohne Code: Kennzahl mit Vergleich, Gruppierung, Verlauf, Liste; Rechte wie in den Listen', async () => {
    let r = await q(admin, { panel: panel({ options: { compare: true }, model: { model: 'partner', measure: 'count', filter: 'f.isCompany=true' } }), range: 'all' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const companies = (await admin.get('/models/partner?f.isCompany=true&limit=1')).data.total;
    assert.equal(r.data.rows[0][0], companies, 'gleiche Zahl wie die Liste');
    r = await q(admin, { panel: panel({ type: 'bar', model: { model: 'partner', measure: 'count', groupBy: 'isCompany' } }), range: 'all' });
    assert.deepEqual(r.data.rows.map((x) => x[0]).sort(), ['Ja', 'Nein']);
    r = await q(admin, { panel: panel({ type: 'line', model: { model: 'invoice', measure: 'sum', field: 'amountUntaxed', dateField: 'invoiceDate', interval: 'month' } }), range: '12m' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.rows.length, 12, 'zwölf Monate, auch leere');
    r = await q(admin, { panel: panel({ type: 'list', model: { model: 'invoice', measure: 'count', field: 'amountTotal', dateField: 'invoiceDate', limit: 3 } }), range: 'all' });
    assert.equal(r.data.links.model, 'invoice');
    assert.ok(r.data.rows.length <= 3);
    // Filter mit {{heute}}
    r = await q(admin, { panel: panel({ model: { model: 'invoice', measure: 'count', filter: 'f.dueDate__lt={{heute}}', ignoreRange: true } }), range: '30d' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    // ohne Leserecht
    r = await q(lesend, { panel: panel({ model: { model: 'invoice', measure: 'count' } }), range: 'all' });
    assert.equal(r.status, 403);
    // falsches Feld
    r = await q(admin, { panel: panel({ model: { model: 'partner', measure: 'sum', field: 'name' } }), range: 'all' });
    assert.equal(r.status, 400);
  });

  test('Eigene Dashboards: privat, mit Rollen geteilt, kopieren; nur Besitzer ändern; App-Übersicht nicht löschbar', async () => {
    const r = await gestalter.post('/dashboards', { name: 'Mein Blick', visibility: 'private', timeRange: '30d', panels: [panel()] });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    mine = r.data;
    assert.ok(!(await lesend.get('/dashboards')).data.items.some((d) => d.id === mine.id), 'privat');
    assert.equal((await lesend.get(`/dashboards/${mine.id}`)).status, 404);
    const lesen = roles.find((x) => x.name === 'Nur Lesen');
    assert.equal((await gestalter.put(`/dashboards/${mine.id}`, { ...mine, visibility: 'roles', roleIds: [lesen.id] })).status, 200);
    const seen = (await lesend.get('/dashboards')).data.items.find((d) => d.id === mine.id);
    assert.ok(seen && !seen.canEdit && seen.owner === 'gestalter@example.com');
    assert.equal((await q(lesend, { dashboardId: mine.id, panelId: 'p1', range: '30d' })).status, 200);
    const shared = { ...mine, visibility: 'roles', roleIds: [lesen.id] };
    assert.equal((await entwickler.put(`/dashboards/${mine.id}`, { ...shared, name: 'Mein Blick (geprüft)' })).status, 200, 'dashboard.manage darf');
    assert.equal((await lesend.put(`/dashboards/${mine.id}`, { ...shared, name: 'fremd' })).status, 403, 'sehen ja, ändern nein');
    const copy = await gestalter.post(`/dashboards/${(await admin.get('/dashboards/app/Vertrieb')).data.id}/copy`);
    assert.equal(copy.status, 201);
    assert.equal(copy.data.visibility, 'private');
    assert.match(copy.data.name, /Kopie/);
    const fak = (await admin.get('/dashboards/app/Faktura')).data;
    assert.equal((await gestalter.put(`/dashboards/${fak.id}`, { ...fak, name: 'x' })).status, 403);
    assert.equal((await admin.del(`/dashboards/${fak.id}`)).status, 403);
    // doppelte Panel-Kennung
    assert.equal((await gestalter.post('/dashboards', { name: 'x', panels: [panel(), panel()] })).status, 400);
  });

  test('SQL: nur mit Recht, nur lesend, gesperrte Tabellen und Spalten, Platzhalter; gespeicherte Panels für alle Betrachter', async () => {
    const sqlPanel = (sql) => panel({ id: 's1', type: 'table', source: 'sql', sql });
    assert.equal((await q(gestalter, { panel: sqlPanel('SELECT 1'), range: '30d' })).status, 403);
    assert.equal((await gestalter.post('/dashboards', { name: 'x', panels: [sqlPanel('SELECT 1')] })).status, 403);
    let r = await q(entwickler, { panel: sqlPanel('SELECT count(*) AS n FROM partners WHERE company_id = ANY($__companies) OR company_id IS NULL'), range: '30d' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.columns[0].type, 'number');
    r = await q(entwickler, { panel: sqlPanel("-- Kommentar mit $__timeFilter\nSELECT count(*) FROM invoices WHERE $__timeFilter(invoice_date);"), range: 'ytd' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    for (const [sql, msg] of [
      ['SELECT * FROM api_keys', /Keine Leserechte/],
      ['SELECT password_hash FROM users', /Keine Leserechte/],
      ['SELECT birthday FROM employees', /Keine Leserechte/],
      ['SELECT * FROM notifications', /Keine Leserechte/],
      ['SELECT * FROM lms_scorm_files', /Keine Leserechte/],
      ['SELECT * FROM payroll_master_exports', /Keine Leserechte/],
      ['SELECT counterparty_iban FROM bank_statement_lines', /Keine Leserechte/],
      ['SELECT remittance FROM bank_statement_lines', /Keine Leserechte/],
      ['SELECT iban FROM debit_run_lines', /Keine Leserechte/],
      ['SELECT * FROM debit_run_lines', /Keine Leserechte/],
      ['SELECT iban FROM bank_statements', /Keine Leserechte/],
      ['SELECT number FROM vehicle_cards', /Keine Leserechte/],
      ['SELECT note FROM leaves', /Keine Leserechte/],
      ['SELECT document_text FROM vendor_bills', /Keine Leserechte/],
      ['DELETE FROM partners', /Nur Abfragen mit SELECT/],
      ['WITH x AS (DELETE FROM partners RETURNING id) SELECT * FROM x', /SQL:/],
      ["SELECT set_config('role', 'erp', false)", /SQL:/],
      ['SELECT 1; SELECT 2', /SQL:/],
      ['SELECT $1', /Platzhalter/],
      ['SELECT $__gibtsnicht', /Unbekannter Platzhalter/],
    ]) {
      r = await q(entwickler, { panel: sqlPanel(sql), range: '30d' });
      assert.equal(r.status, 400, `${sql}: ${JSON.stringify(r.data)}`);
      assert.match(r.data.message, msg, sql);
    }
    assert.ok((await admin.get('/models/partner?limit=1')).data.total > 0, 'nichts gelöscht');
    // Klammern geschlossen und mehrere Anweisungen: die Datenbank darf nur eine annehmen – sonst liefe alles nach
    // COMMIT außerhalb der Nur-Lese-Transaktion (hier erkennbar an der Wartezeit)
    const t0 = Date.now();
    r = await q(entwickler, { panel: sqlPanel('SELECT 1 AS a) x; COMMIT; SELECT pg_sleep(2); SELECT * FROM (SELECT 1 AS a'), range: '30d' });
    assert.equal(r.status, 400, JSON.stringify(r.data));
    assert.ok(Date.now() - t0 < 1500, `Anweisungen nach COMMIT liefen (${Date.now() - t0} ms)`);
    // Sperren auf Sitzungsebene überstehen ROLLBACK – sie dürfen nicht mit der Lese-Verbindung im Pool bleiben
    r = await q(entwickler, { panel: sqlPanel('SELECT pg_advisory_lock(770001) AS x'), range: '30d' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const pc = new pg.Client(DB);
    await pc.connect();
    try {
      assert.equal((await pc.query('SELECT pg_try_advisory_lock(770001) AS ok')).rows[0].ok, true, 'Sperre aus dem SQL-Panel hängt noch');
      await pc.query('SELECT pg_advisory_unlock(770001)');
    } finally {
      await pc.end();
    }
    // Auswertungen bleiben möglich: nur die heiklen Spalten fehlen, der Rest der Tabelle ist lesbar
    for (const ok of [
      'SELECT count(*), sum(amount) FROM bank_statement_lines',
      'SELECT count(*), sum(amount) FROM debit_run_lines',
      'SELECT provider, valid_until FROM vehicle_cards',
      'SELECT state, count(*) FROM leaves GROUP BY 1',
      'SELECT count(*) FROM vendor_bills',
    ]) {
      r = await q(entwickler, { panel: sqlPanel(ok), range: '30d' });
      assert.equal(r.status, 200, `${ok}: ${JSON.stringify(r.data)}`);
    }
    // gespeichert und geteilt: Betrachter ohne SQL-Recht sieht das Ergebnis
    // ohne $__companies: Speichern nur mit Bestätigung „zeigt alle Unternehmen“ (sonst sähen alle Ansehenden alle Unternehmen)
    const unscoped = sqlPanel('SELECT name FROM partners ORDER BY id LIMIT 2');
    r = await entwickler.post('/dashboards', { name: 'SQL geteilt', visibility: 'all', panels: [unscoped] });
    assert.equal(r.status, 400, JSON.stringify(r.data));
    assert.match(r.data.message, /partners/);
    r = await entwickler.post('/dashboards', { name: 'SQL Kommentar', panels: [sqlPanel('-- $__companies\nSELECT name FROM partners')] });
    assert.equal(r.status, 400, 'Platzhalter nur im Kommentar zählt nicht');
    r = await entwickler.post('/dashboards', { name: 'SQL eingeschränkt', panels: [sqlPanel('SELECT name FROM partners WHERE company_id = ANY($__companies)')] });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    r = await entwickler.post('/dashboards', { name: 'SQL ohne Unternehmen', panels: [sqlPanel('SELECT count(*) FROM uoms')] });
    assert.equal(r.status, 201, 'Tabelle ohne company_id braucht keine Bestätigung');
    sqlDash = (await entwickler.post('/dashboards', { name: 'SQL geteilt', visibility: 'all', panels: [{ ...unscoped, options: { allCompanies: true } }] })).data;
    r = await q(lesend, { dashboardId: sqlDash.id, panelId: 's1', range: '30d' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.rows.length, 2);
    // Gestalter darf kopieren (SQL unverändert), aber nicht ändern
    const c = (await gestalter.post(`/dashboards/${sqlDash.id}/copy`)).data;
    assert.equal((await gestalter.put(`/dashboards/${c.id}`, { ...c, name: 'umbenannt' })).status, 200, 'SQL unverändert');
    assert.equal((await gestalter.put(`/dashboards/${c.id}`, { ...c, panels: [sqlPanel('SELECT 2')] })).status, 403);
  });

  test('SQL-Panels: jede Tabelle ist eingeordnet (lesbar oder gesperrt) – eine neue Tabelle ist erst gesperrt, bis sie in dashboards/access.ts steht', async () => {
    const { READABLE_TABLES, HIDDEN_TABLES, HIDDEN_COLUMNS } = createRequire(import.meta.url)('../dist/dashboards/access.js');
    const c = new pg.Client(DB);
    await c.connect();
    const tables = (await c.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`)).rows.map((r) => r.tablename);
    await c.end();
    assert.deepEqual(tables.filter((t) => !READABLE_TABLES.includes(t) && !HIDDEN_TABLES.includes(t)), [], 'Tabelle ohne Einstufung: bitte in src/dashboards/access.ts eintragen');
    assert.deepEqual(READABLE_TABLES.filter((t) => HIDDEN_TABLES.includes(t)), [], 'nicht zugleich lesbar und gesperrt');
    assert.deepEqual(READABLE_TABLES.filter((t) => !tables.includes(t)), [], 'Eintrag ohne Tabelle (umbenannt oder gelöscht?)');
    assert.deepEqual(HIDDEN_TABLES.filter((t) => !t.startsWith('__') && !tables.includes(t)), [], 'gesperrter Eintrag ohne Tabelle');
    assert.deepEqual(Object.keys(HIDDEN_COLUMNS).filter((t) => !READABLE_TABLES.includes(t)), [], 'gesperrte Spalten nur an lesbaren Tabellen');
  });

  test('Datenmodell: Tabellen mit Beschriftungen und Verweisen, ohne gesperrte; Kommentare in PostgreSQL', async () => {
    assert.equal((await gestalter.get('/dashboards/schema')).status, 403);
    const s = (await entwickler.get('/dashboards/schema')).data;
    assert.equal(s.available, true, s.reason);
    assert.ok(!s.tables.some((t) => t.name === 'api_keys'));
    assert.ok(!s.tables.some((t) => ['lms_scorm_files', 'payroll_master_exports'].includes(t.name)));
    assert.ok(!s.tables.find((t) => t.name === 'debit_run_lines').columns.some((c) => ['iban', 'bic', 'account_holder'].includes(c.name)));
    assert.ok(s.tables.find((t) => t.name === 'debit_run_lines').columns.some((c) => c.name === 'amount'));
    const users = s.tables.find((t) => t.name === 'users');
    assert.ok(!users.columns.some((c) => c.name === 'password_hash'));
    // Felder mit Feldrecht employee.private (Audit S4)
    const emps = s.tables.find((t) => t.name === 'employees');
    for (const col of ['overtime_minutes', 'wage_type', 'vacation_days', 'vacation_days_left', 'birthday']) assert.ok(!emps.columns.some((c) => c.name === col), col);
    assert.ok(emps.columns.some((c) => c.name === 'last_name'));
    const inv = s.tables.find((t) => t.name === 'invoices');
    assert.equal(inv.label, 'Rechnungen');
    assert.equal(inv.app, 'Faktura');
    const partner = inv.columns.find((c) => c.name === 'partner_id');
    assert.equal(partner.references, 'partners.id');
    assert.ok(inv.columns.find((c) => c.name === 'state').values.some(([k]) => k === 'posted'));
    const c = new pg.Client(DB);
    await c.connect();
    const [row] = (await c.query(`SELECT col_description('invoices'::regclass, (SELECT attnum FROM pg_attribute WHERE attrelid = 'invoices'::regclass AND attname = 'due_date')) AS d`)).rows;
    await c.end();
    assert.match(row.d, /Fällig/);
  });
});

describe('SEPA-Lastschrift und Preisanpassung: Mandat am Kunden, Einzugslauf mit pain.008, Vertragspreise', () => {
  const act = (model, id, key, body = {}) => admin.post(`/models/${model}/${id}/actions/${key}`, body);
  const today = (d = 0) => new Date(Date.now() + d * 86400000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  let kunde, bank, uom;

  before(async () => {
    const r = await admin.patch('/models/company/1', {
      iban: 'DE02120300000000202051', bic: 'BYLADEM1001', creditorId: 'DE98ZZZ09999999999',
      street: 'Industriestr. 5', zip: '44147', city: 'Dortmund', vatId: 'DE123456789', phone: '0231 123', email: 'info@testfirma.example',
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    uom = (await admin.get('/models/uom?limit=1')).data.items[0];
  });

  // 20 Tage alt: die Vorabankündigung (Standard 14 Tage) ist eingehalten
  const invoice = async (partnerId, extra = {}) => {
    const inv = (await admin.post('/models/invoice', { partnerId, invoiceDate: today(-20), paymentTermDays: 0, ...extra })).data;
    assert.ok(inv.id, JSON.stringify(inv));
    const l = await admin.post('/models/invoice_line', { invoiceId: inv.id, description: 'Pauschale', quantity: '1', uomId: uom.id, unitPrice: '100', taxRate: '19' });
    assert.equal(l.status, 201, JSON.stringify(l.data));
    const po = await act('invoice', inv.id, 'post');
    assert.equal(po.status, 200, JSON.stringify(po.data));
    return (await admin.get(`/models/invoice/${inv.id}`)).data;
  };

  test('Mandat: Lastschrift nur vollständig (Referenz, Datum, Konto); Zeichen und Zugehörigkeit geprüft', async () => {
    let r = await admin.post('/models/partner', { name: 'Bäckerei Müller & Söhne KG', isCompany: true, paymentMethod: 'debit' });
    assert.equal(r.status, 400);
    assert.ok(r.data.fields?.mandateRef, JSON.stringify(r.data));
    kunde = (await admin.post('/models/partner', { name: 'Bäckerei Müller & Söhne KG', isCompany: true, street: 'Backweg 1', zip: '44225', city: 'Dortmund' })).data;
    bank = (await admin.post('/models/partner_bank', { partnerId: kunde.id, iban: 'DE89 3704 0044 0532 0130 00', accountHolder: 'Bäckerei Müller & Söhne KG' })).data;
    assert.equal(bank.iban, 'DE89370400440532013000', 'IBAN normalisiert');
    r = await admin.patch(`/models/partner/${kunde.id}`, { paymentMethod: 'debit', mandateRef: 'MÜLLER-001', mandateDate: today() });
    assert.equal(r.status, 400, 'Umlaut in der Mandatsreferenz');
    assert.ok(r.data.fields?.mandateRef);
    r = await admin.patch(`/models/partner/${kunde.id}`, { paymentMethod: 'debit', mandateRef: 'K-100042', mandateDate: today(-30) });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    // fremdes Konto geht nicht
    const andere = (await admin.post('/models/partner', { name: 'Andere GmbH', isCompany: true })).data;
    const fremd = (await admin.post('/models/partner_bank', { partnerId: andere.id, iban: 'DE02100100100006820101' })).data;
    assert.equal((await admin.patch(`/models/partner/${kunde.id}`, { mandateBankId: fremd.id })).status, 400);
  });

  test('Rechnung übernimmt die Zahlart; PDF kündigt den Einzug an (Vorabankündigung)', async () => {
    const inv = await invoice(kunde.id);
    assert.equal(inv.paymentMethod, 'debit');
    const tok = (await admin.post('/auth/login', { login: 'admin@example.com', password: 'test-admin-1' })).data.token;
    const pdf = await fetch(`${BASE}/models/invoice/${inv.id}/pdf`, { headers: { authorization: `Bearer ${tok}` } });
    assert.equal(pdf.status, 200);
    const text = await pdfText(Buffer.from(await pdf.arrayBuffer()));
    assert.match(text, /SEPA-Basislastschrift/);
    assert.match(text, /K-100042/);
    assert.match(text, /DE98ZZZ09999999999/);
    assert.doesNotMatch(text, /Bitte überweisen/);
  });

  test('Einzugslauf: einsammeln, Datei erzeugen, Zahlungen verbucht, danach unveränderlich', async () => {
    // zweite fällige und eine noch nicht fällige Rechnung
    await invoice(kunde.id);
    const spaeter = await invoice(kunde.id, { paymentTermDays: 40 });
    const rr = await admin.post('/models/debit_run', {});
    assert.equal(rr.status, 201, JSON.stringify(rr.data));
    const run = rr.data;
    assert.match(run.number, /^LL-\d{5}$/);
    const { targetDayAfter, isTargetDay } = createRequire(import.meta.url)('../dist/billing/target.js');
    assert.equal(run.executionDate, targetDayAfter(today(), 2), 'Einzugstag: zwei Bankarbeitstage Vorlauf');
    let r = await act('debit_run', run.id, 'collect');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /^2 Rechnungen übernommen/);
    const lines = (await admin.get(`/models/debit_run_line?f.runId=${run.id}`)).data.items;
    assert.equal(lines.length, 2);
    // Logikprüfung 18: im offenen Lauf nicht mahnen
    const dun = await act('invoice', lines[1].invoiceId, 'dun');
    assert.equal(dun.status, 409, JSON.stringify(dun.data));
    assert.match(dun.data.message, new RegExp(`Lastschrift-Lauf ${run.number}`));
    assert.equal(lines[0].mandateRef, 'K-100042');
    assert.equal(lines[0].iban, 'DE89370400440532013000');
    assert.ok(!lines.some((l) => l.invoiceId === spaeter.id), 'noch nicht fällig → nicht dabei');
    // Teilzahlung zwischendurch: Einzug schrumpft beim Ausführen
    const teil = lines[0].invoiceId;
    assert.equal((await act('invoice', teil, 'pay', { date: today(), amount: '19', rest: 'open' })).status, 200);
    // nichts doppelt einsammeln
    const run2 = (await admin.post('/models/debit_run', {})).data;
    assert.match((await act('debit_run', run2.id, 'collect')).data.message, /^0 Rechnungen/);

    r = await act('debit_run', run.id, 'execute');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /2 Einzug\/Einzüge über 219,00\s€/);
    const done = (await admin.get(`/models/debit_run/${run.id}`)).data;
    assert.equal(done.state, 'done');
    assert.equal(Number(done.amountTotal), 219);
    assert.ok(done.fileId, 'Datei am Lauf');
    // Datei prüfen
    assert.equal(r.data.download, done.fileId, 'Datei wird gleich heruntergeladen');
    const dl = await act('debit_run', run.id, 'download');
    assert.equal(dl.status, 200);
    const tok = (await call(null, 'POST', '/auth/login', { login: 'admin@example.com', password: 'test-admin-1' })).data.token;
    const file = await fetch(`${BASE}/attachments/${dl.data.download}`, { headers: { authorization: `Bearer ${tok}` } });
    assert.equal(file.status, 200);
    const xml = await file.text();
    assert.match(xml, /pain\.008\.001\.08/);
    assert.match(xml, /<SeqTp>FRST<\/SeqTp>/, 'erster Einzug mit dem Mandat');
    assert.doesNotMatch(xml, /<SeqTp>RCUR<\/SeqTp>/);
    assert.equal((await admin.get(`/models/partner/${kunde.id}`)).data.mandateLastUsed, run.executionDate, 'Mandat genutzt');
    assert.match(xml, /<CtrlSum>219\.00<\/CtrlSum>/);
    assert.match(xml, /<Id>DE98ZZZ09999999999<\/Id>/);
    assert.match(xml, /<Nm>Baeckerei Mueller \+ Soehne KG<\/Nm>/, 'SEPA-Zeichensatz');
    assert.match(xml, /<Ustrd>Rechnung RE-/);
    assert.match(xml, /<InstdAmt Ccy="EUR">100\.00<\/InstdAmt>/, 'Teilzahlung abgezogen');
    // Zahlungen verbucht, Rechnungen ausgeglichen
    const inv = (await admin.get(`/models/invoice/${teil}`)).data;
    assert.equal(inv.state, 'paid');
    assert.equal(Number(inv.amountResidual), 0);
    assert.equal(inv.debitRunId ?? null, null, 'Verweis nur über Zahlungsnotiz');
    // unveränderlich
    assert.equal((await admin.patch(`/models/debit_run/${run.id}`, { executionDate: today(5) })).status, 409);
    assert.equal((await admin.del(`/models/debit_run_line/${lines[0].id}`)).status, 409);
  });

  test('Ohne Gläubiger-ID keine Datei; ungültige Gläubiger-ID wird abgelehnt', async () => {
    await invoice(kunde.id);
    const run = (await admin.post('/models/debit_run', {})).data;
    await act('debit_run', run.id, 'collect');
    await admin.patch('/models/company/1', { creditorId: null });
    let r = await act('debit_run', run.id, 'execute');
    assert.equal(r.status, 400);
    assert.match(r.data.message, /Gläubiger-ID/);
    await admin.patch('/models/company/1', { creditorId: 'DE97ZZZ09999999999' });
    r = await act('debit_run', run.id, 'execute');
    assert.equal(r.status, 400);
    assert.match(r.data.message, /ungültig/);
    await admin.patch('/models/company/1', { creditorId: 'DE98ZZZ09999999999' });
    assert.equal((await act('debit_run', run.id, 'execute')).status, 200);
  });

  test('Rücklastschrift (Issue #20): wird eingelesen, findet die Zahlung über die End-to-End-ID, Rechnung wieder offen', async () => {
    const inv = await invoice(kunde.id);
    const run = (await admin.post('/models/debit_run', {})).data;
    await act('debit_run', run.id, 'collect');
    assert.equal((await act('debit_run', run.id, 'execute')).status, 200);
    const dl = (await admin.get(`/models/debit_run_line?f.runId=${run.id}`)).data.items.find((l) => l.invoiceId === inv.id);
    assert.ok(dl, 'Rechnung im Lauf');
    assert.equal((await admin.get(`/models/invoice/${inv.id}`)).data.state, 'paid');
    const day = today();
    const own = String((await admin.get('/models/company/1')).data.iban).replace(/\s/g, '');
    assert.ok(own, 'Unternehmen hat eine IBAN');
    const camt = (closing, seq) => `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"><BkToCstmrStmt><GrpHdr><MsgId>R${seq}</MsgId><CreDtTm>${day}T18:00:00</CreDtTm></GrpHdr>
<Stmt><Id>RUECK-${run.number}-${seq}</Id><ElctrncSeqNb>${seq}</ElctrncSeqNb><Acct><Id><IBAN>${own}</IBAN></Id></Acct>
<Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">1000.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>${day}</Dt></Dt></Bal>
<Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">${closing}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>${day}</Dt></Dt></Bal>
<Ntry><Amt Ccy="EUR">119.00</Amt><CdtDbtInd>DBIT</CdtDbtInd><RvslInd>true</RvslInd><Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>${day}</Dt></BookgDt><ValDt><Dt>${day}</Dt></ValDt><AcctSvcrRef>RL-${run.number}-${seq}</AcctSvcrRef>
<NtryDtls><TxDtls><Refs><EndToEndId>${run.number}-${dl.id}</EndToEndId></Refs><RltdPties><Dbtr><Pty><Nm>Baeckerei Mueller + Soehne KG</Nm></Pty></Dbtr><DbtrAcct><Id><IBAN>DE89370400440532013000</IBAN></Id></DbtrAcct></RltdPties>
<RmtInf><Ustrd>RUECKLASTSCHRIFT ${inv.number}</Ustrd></RmtInf><RtrInf><Rsn><Cd>AM04</Cd></Rsn></RtrInf></TxDtls></NtryDtls></Ntry>
</Stmt></BkToCstmrStmt></Document>`;
    const up = (xml, name) => admin.post('/bank/statements', { name, data: Buffer.from(xml).toString('base64') });
    let r = await up(camt('881.00', 1), 'rueck.xml');
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.statements[0].lines, 1, 'früher übersprungen');
    assert.equal(r.data.statements[0].matched, 0, 'nie automatisch');
    assert.equal(r.data.statements[0].warning, null, 'Saldo geht auf');
    const line = (await admin.get('/bank/lines?state=open')).data.items.find((l) => l.bankRef === `RL-${run.number}-1`);
    assert.ok(line);
    assert.equal(line.reversal, true);
    assert.equal(line.returnReason, 'AM04');
    assert.equal(Number(line.amount), -119);
    const sugg = line.suggestions[0];
    assert.equal(sugg?.model, 'return', JSON.stringify(line.suggestions));
    assert.match(sugg.reason, /End-to-End-ID.*AM04 – Deckung fehlt/);
    const pay = (await admin.get(`/models/invoice_payment?f.invoiceId=${inv.id}`)).data.items[0];
    assert.equal(sugg.id, pay.id);
    // falsche Zahlung (anderer Betrag) wird abgelehnt
    const other = await invoice(kunde.id);
    await act('invoice', other.id, 'pay', { date: today(), amount: '50', rest: 'open' });
    const otherPay = (await admin.get(`/models/invoice_payment?f.invoiceId=${other.id}`)).data.items[0];
    assert.equal((await admin.post(`/bank/lines/${line.id}/return`, { paymentId: otherPay.id })).status, 409);
    r = await admin.post(`/bank/lines/${line.id}/return`, { paymentId: pay.id });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const again = (await admin.get(`/models/invoice/${inv.id}`)).data;
    assert.equal(again.state, 'posted', 'wieder offen');
    assert.equal(Number(again.amountResidual), 119);
    const msgs = JSON.stringify((await admin.get(`/models/invoice/${inv.id}/history`)).data);
    assert.match(msgs, /Rücklastschrift am .*AM04 – Deckung fehlt/);
    const done = (await admin.get('/bank/lines?state=done')).data.items.find((l) => l.id === line.id);
    assert.equal(done.state, 'ignored');
    assert.match(done.note, /Rücklastschrift zu RE-/);
    assert.equal((await admin.post(`/bank/lines/${line.id}/return`, { paymentId: pay.id })).status, 409, 'nur einmal');
    // unvollständiger Auszug: Endsaldo passt nicht → Hinweis
    r = await up(camt('900.00', 2), 'rueck2.xml');
    assert.match(r.data.statements[0].warning ?? '', /geht nicht auf.*19,00/);
  });

  test('SEPA-Regeln (Issue #13): Bankarbeitstag, Vorlauf, Folgelastschrift, Mandat abgelaufen, Lauf stornieren', async (t) => {
    const { targetDayAfter, isTargetDay, addDays } = createRequire(import.meta.url)('../dist/billing/target.js');
    // Wochenende und TARGET-Feiertag werden abgelehnt (mit dem nächsten Bankarbeitstag in der Meldung)
    let sat = today(1);
    while (new Date(`${sat}T12:00:00Z`).getUTCDay() !== 6) sat = addDays(sat, 1);
    let r = await admin.post('/models/debit_run', { executionDate: sat });
    assert.equal(r.status, 400, JSON.stringify(r.data));
    assert.match(r.data.message, new RegExp(`kein Bankarbeitstag.*nächster Bankarbeitstag: ${targetDayAfter(sat, 0).split('-').reverse().join('\\.')}`));
    const year = Number(today().slice(0, 4)) + 1;
    r = await admin.post('/models/debit_run', { executionDate: `${year}-12-25` });
    assert.equal(r.status, 400);
    const cl = new pg.Client(DB);
    await cl.connect();
    t.after(() => cl.end().catch(() => {}));
    // Datenbank und Programm haben denselben Kalender (Karfreitag/Ostermontag mehrerer Jahre, Stichproben)
    for (const d of ['2026-04-03', '2026-04-06', '2027-03-26', '2027-03-29', '2026-05-01', '2026-12-26', '2026-04-07', '2026-11-20', '2026-11-21']) {
      const db = (await cl.query('SELECT kraken_target_day($1::date) AS t', [d])).rows[0].t;
      assert.equal(db, isTargetDay(d), d);
    }

    // zweiter Einzug mit demselben Mandat: Folgelastschrift
    await invoice(kunde.id);
    const run = (await admin.post('/models/debit_run', {})).data;
    await act('debit_run', run.id, 'collect');
    const lines = (await admin.get(`/models/debit_run_line?f.runId=${run.id}`)).data.items;
    assert.ok(lines.length >= 1);
    assert.ok(lines.every((l) => l.seqType === 'RCUR'), JSON.stringify(lines.map((l) => l.seqType)));
    // Vorlauf: Einzugstag heute geht nicht (Datenbank prüft beim Verbuchen)
    const todayTarget = isTargetDay(today());
    if (todayTarget) {
      await cl.query('UPDATE debit_runs SET execution_date = $1 WHERE id = $2', [today(), run.id]);
      r = await act('debit_run', run.id, 'execute');
      assert.equal(r.status, 400, JSON.stringify(r.data));
      assert.match(r.data.message, /mindestens einen Bankarbeitstag vor dem Einzug/);
      await cl.query('UPDATE debit_runs SET execution_date = $1 WHERE id = $2', [targetDayAfter(today(), 2), run.id]);
    }
    r = await act('debit_run', run.id, 'execute');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const file = await act('debit_run', run.id, 'download');
    const tok = (await call(null, 'POST', '/auth/login', { login: 'admin@example.com', password: 'test-admin-1' })).data.token;
    const xml = await (await fetch(`${BASE}/attachments/${file.data.download}`, { headers: { authorization: `Bearer ${tok}` } })).text();
    assert.match(xml, /<SeqTp>RCUR<\/SeqTp>/);
    const paidIds = lines.map((l) => l.invoiceId);
    for (const id of paidIds) assert.equal((await admin.get(`/models/invoice/${id}`)).data.state, 'paid');

    // Bank lehnt die Datei ab: Lauf stornieren → Rechnungen wieder offen, Mandat wieder auf dem vorigen Stand
    r = await act('debit_run', run.id, 'cancel', { reason: 'Datei von der Bank abgelehnt' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /Zahlung\(en\) zurückgenommen/);
    const after = (await admin.get(`/models/debit_run/${run.id}`)).data;
    assert.equal(after.state, 'cancelled');
    assert.equal(after.cancelReason, 'Datei von der Bank abgelehnt');
    for (const id of paidIds) assert.equal((await admin.get(`/models/invoice/${id}`)).data.state, 'posted', 'wieder offen');
    assert.equal((await act('debit_run', run.id, 'cancel', { reason: 'nochmal' })).status, 409, 'nur einmal');
    assert.equal((await admin.patch(`/models/debit_run/${run.id}`, { notes: 'x' })).status, 409, 'storniert = unveränderlich');
    const last = (await cl.query('SELECT max(r.execution_date)::text AS d FROM debit_run_lines l JOIN debit_runs r ON r.id = l.run_id WHERE l.partner_id = $1 AND r.state = $2', [kunde.id, 'done'])).rows[0].d;
    assert.equal((await admin.get(`/models/partner/${kunde.id}`)).data.mandateLastUsed, last);
    // die Rechnungen kommen in den nächsten Lauf
    const next = (await admin.post('/models/debit_run', {})).data;
    assert.match((await act('debit_run', next.id, 'collect')).data.message, new RegExp(`^${paidIds.length} Rechnung`));
    await admin.del(`/models/debit_run/${next.id}`);

    // Mandat seit 36 Monaten ungenutzt: wird übersprungen; neues Mandat (andere Referenz) → wieder Erstlastschrift
    await cl.query(`UPDATE partners SET mandate_last_used = current_date - interval '37 months' WHERE id = $1`, [kunde.id]);
    const old = (await admin.post('/models/debit_run', {})).data;
    r = await act('debit_run', old.id, 'collect');
    assert.match(r.data.message, /^0 Rechnungen.*Mandat erloschen – 36 Monate ohne Einzug/);
    await admin.del(`/models/debit_run/${old.id}`);
    assert.equal((await admin.patch(`/models/partner/${kunde.id}`, { mandateRef: 'K-100042-NEU', mandateDate: today() })).status, 200);
    assert.equal((await admin.get(`/models/partner/${kunde.id}`)).data.mandateLastUsed, null);
    const fresh = (await admin.post('/models/debit_run', {})).data;
    await act('debit_run', fresh.id, 'collect');
    const fl = (await admin.get(`/models/debit_run_line?f.runId=${fresh.id}`)).data.items;
    assert.ok(fl.length && fl.every((l) => l.seqType === 'FRST'));
    await admin.del(`/models/debit_run/${fresh.id}`);
    await admin.patch(`/models/partner/${kunde.id}`, { mandateRef: 'K-100042', mandateDate: today(-30) });
  });

  test('Vorabankündigung (Logik-Prüfung 2026): Einzug frühestens 14 Tage nach Versand bzw. Rechnungsdatum, beim Verbuchen erneut geprüft', async (t) => {
    const { prenoticeDays, prenoticeProblem } = createRequire(import.meta.url)('../dist/billing/debit.js');
    assert.equal(prenoticeDays({}), 14);
    assert.equal(prenoticeDays({ SEPA_PRENOTICE_DAYS: '1' }), 1);
    assert.equal(prenoticeDays({ SEPA_PRENOTICE_DAYS: 'x' }), 14);
    assert.equal(prenoticeProblem({ sentAt: null, invoiceDate: '2026-03-01' }, '2026-03-15', 14), null);
    assert.match(prenoticeProblem({ sentAt: null, invoiceDate: '2026-03-01' }, '2026-03-14', 14), /frühestens am 15\.03\.2026/);
    assert.match(prenoticeProblem({ sentAt: new Date('2026-03-10T09:00:00Z'), invoiceDate: '2026-03-01' }, '2026-03-15', 14), /am 10\.03\.2026 per E-Mail.*24\.03\.2026/);

    const cl = new pg.Client(DB);
    await cl.connect();
    t.after(() => cl.end().catch(() => {}));
    const frisch = await invoice(kunde.id, { invoiceDate: today() });
    const alt = await invoice(kunde.id);
    const run = (await admin.post('/models/debit_run', {})).data;
    let r = await act('debit_run', run.id, 'collect');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, new RegExp(`${frisch.number} \\(Bäckerei Müller & Söhne KG: angekündigt am .* \\(Rechnungsdatum\\), Einzug frühestens am`));
    assert.match(r.data.message, new RegExp(`Nicht per E-Mail versendet.*${alt.number}`));
    let lines = (await admin.get(`/models/debit_run_line?f.runId=${run.id}`)).data.items;
    assert.ok(lines.some((l) => l.invoiceId === alt.id) && !lines.some((l) => l.invoiceId === frisch.id));
    // erst nach dem Einsammeln per E-Mail verschickt: die Ankündigung ist jetzt zu kurz, Verbuchen lehnt ab
    await cl.query('UPDATE invoices SET sent_at = now() WHERE id = $1', [alt.id]);
    r = await act('debit_run', run.id, 'execute');
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.match(r.data.message, new RegExp(`Vorabankündigung zu kurz.*${alt.number}: angekündigt am .* per E-Mail`));
    await admin.del(`/models/debit_run/${run.id}`);
    for (const inv of [frisch, alt]) await act('invoice', inv.id, 'pay', { date: today(), amount: '119', rest: 'open' });
  });

  test('Logikprüfung 2, Punkt 1: Gutschrift eines Lastschrift-Laufs verknüpft die gebuchten Einzüge – keine zweite Zahlung an der nächsten Rechnung', async (t) => {
    const cl = new pg.Client(DB);
    await cl.connect();
    t.after(() => cl.end().catch(() => {}));
    const own = String((await admin.get('/models/company/1')).data.iban).replace(/\s/g, '');
    const eur2 = (v) => Number(v).toFixed(2);
    let seq = 0;
    const tag = `LS${Date.now().toString(36)}`;
    // Kontoauszug mit beliebigen Buchungen; Salden gehen auf
    const up = async (day, entries) => {
      seq++;
      const close = entries.reduce((s, e) => s + (e.cd === 'CRDT' ? 1 : -1) * e.amount, 1000);
      const ntry = entries.map((e) => `<Ntry><Amt Ccy="EUR">${eur2(e.amount)}</Amt><CdtDbtInd>${e.cd}</CdtDbtInd>${e.reversal ? '<RvslInd>true</RvslInd>' : ''}<Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>${day}</Dt></BookgDt><ValDt><Dt>${day}</Dt></ValDt><AcctSvcrRef>${e.ref}</AcctSvcrRef>
<NtryDtls><TxDtls>${e.e2e ? `<Refs><EndToEndId>${e.e2e}</EndToEndId></Refs>` : ''}${e.iban ? `<RltdPties><Dbtr><Pty><Nm>Baeckerei Mueller + Soehne KG</Nm></Pty></Dbtr><DbtrAcct><Id><IBAN>${e.iban}</IBAN></Id></DbtrAcct></RltdPties>` : ''}
<RmtInf><Ustrd>${e.text}</Ustrd></RmtInf>${e.reason ? `<RtrInf><Rsn><Cd>${e.reason}</Cd></Rsn></RtrInf>` : ''}</TxDtls></NtryDtls></Ntry>`).join('\n');
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"><BkToCstmrStmt><GrpHdr><MsgId>${tag}-${seq}</MsgId><CreDtTm>${day}T18:00:00</CreDtTm></GrpHdr>
<Stmt><Id>${tag}-${seq}</Id><ElctrncSeqNb>${seq}</ElctrncSeqNb><Acct><Id><IBAN>${own}</IBAN></Id></Acct>
<Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">1000.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>${day}</Dt></Dt></Bal>
<Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">${eur2(close)}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>${day}</Dt></Dt></Bal>
${ntry}
</Stmt></BkToCstmrStmt></Document>`;
      const r = await admin.post('/bank/statements', { name: `${tag}-${seq}.xml`, data: Buffer.from(xml).toString('base64') });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      return r.data.statements[0];
    };
    const lineOf = async (ref) => (await admin.get('/bank/lines?state=all')).data.items.find((l) => l.bankRef === ref);
    const paysOf = async (invoiceId) => (await cl.query('SELECT id, amount::float8 AS amount, bank_line_id, reversal_of_id, debit_run_line_id FROM invoice_payments WHERE invoice_id = $1 ORDER BY id', [invoiceId])).rows;

    // Lauf mit drei neuen Rechnungen (und was sonst fällig ist); danach eine weitere offene Rechnung gleichen Betrags
    for (let i = 0; i < 3; i++) await invoice(kunde.id);
    const run = (await admin.post('/models/debit_run', {})).data;
    await act('debit_run', run.id, 'collect');
    let r = await act('debit_run', run.id, 'execute');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const day = (await admin.get(`/models/debit_run/${run.id}`)).data.executionDate;
    const lines = (await admin.get(`/models/debit_run_line?f.runId=${run.id}`)).data.items;
    assert.ok(lines.length >= 3, JSON.stringify(lines));
    const naechste = await invoice(kunde.id, { invoiceDate: today(), paymentTermDays: 30 });
    assert.equal(naechste.amountTotal, '119.00');
    const [a, b] = lines;
    const payA = (await paysOf(a.invoiceId)).find((p) => p.debit_run_line_id === a.id);
    assert.ok(payA, 'Zahlung des Laufs trägt die Laufzeile');

    // 1. Einzelgutschrift mit der End-to-End-ID: verknüpft die gebuchte Zahlung, keine neue Zahlung
    let st = await up(day, [{ amount: Number(a.amount), cd: 'CRDT', ref: `${tag}-A`, e2e: `${run.number}-${a.id}`, iban: 'DE89370400440532013000', text: `Lastschrift ${a.invoiceNumber ?? ''}` }]);
    assert.equal(st.matched, 1, JSON.stringify(st));
    let la = await lineOf(`${tag}-A`);
    assert.equal(la.state, 'matched');
    assert.deepEqual(la.assigned.map((x) => x.id), [a.invoiceId]);
    assert.equal((await paysOf(a.invoiceId)).length, 1, 'keine zweite Zahlung');
    assert.equal((await paysOf(a.invoiceId))[0].bank_line_id, la.id);
    assert.equal((await admin.get(`/models/invoice/${naechste.id}`)).data.state, 'posted', 'die nächste Rechnung bleibt offen');
    assert.match(JSON.stringify((await admin.get(`/models/invoice/${a.invoiceId}/history`)).data), /Lastschrift-Einzug über .* laut Kontoauszug am .* gutgeschrieben/);

    // Lauf lässt sich nicht mehr stornieren, wenn die Bank schon gutgeschrieben hat
    r = await act('debit_run', run.id, 'cancel', { reason: 'Datei abgelehnt' });
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.match(r.data.message, /Kontoauszug/);

    // Zuordnung lösen: Zahlung bleibt, nur die Verknüpfung geht; Vorschlag ist wieder der Einzug
    r = await admin.post(`/bank/lines/${la.id}/unassign`, {});
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal((await paysOf(a.invoiceId)).length, 1);
    assert.equal((await paysOf(a.invoiceId))[0].bank_line_id, null);
    assert.equal((await admin.get(`/models/invoice/${a.invoiceId}`)).data.state, 'paid');
    la = await lineOf(`${tag}-A`);
    assert.equal(la.state, 'open');
    assert.deepEqual(la.suggestions.map((x) => [x.model, x.id]), [['debit', payA.id]], JSON.stringify(la.suggestions));
    r = await admin.post(`/bank/lines/${la.id}/assign`, { items: [{ model: 'debit', id: payA.id }] });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.state, 'matched');
    // zweimal verknüpfen geht nicht – auch nicht direkt in der Datenbank
    assert.equal((await admin.post(`/bank/lines/${la.id}/assign`, { items: [{ model: 'debit', id: payA.id }] })).status, 409);
    await assert.rejects(cl.query('UPDATE invoice_payments SET amount = amount + 1 WHERE id = $1', [payA.id]), /nicht geändert/);

    // dieselbe End-to-End-ID noch einmal (z. B. doppelt gebucht): nie automatisch an die nächste Rechnung
    st = await up(day, [{ amount: Number(a.amount), cd: 'CRDT', ref: `${tag}-A2`, e2e: `${run.number}-${a.id}`, iban: 'DE89370400440532013000', text: 'Lastschrift' }]);
    assert.equal(st.matched, 0);
    assert.equal((await admin.get(`/models/invoice/${naechste.id}`)).data.state, 'posted');
    await admin.post(`/bank/lines/${(await lineOf(`${tag}-A2`)).id}/ignore`, { note: 'Test' });

    // 2. Sammelgutschrift für den Rest des Laufs: alle übrigen Einzüge auf einmal
    const rest = lines.filter((l) => l.id !== a.id);
    const sum = rest.reduce((s, l) => s + Number(l.amount), 0);
    {
      st = await up(day, [{ amount: sum, cd: 'CRDT', ref: `${tag}-S`, text: `SEPA-LASTSCHRIFT SAMMLER ${run.number}` }]);
      assert.equal(st.matched, 1, JSON.stringify(st));
      const ls = await lineOf(`${tag}-S`);
      assert.equal(ls.state, 'matched');
      assert.equal(ls.assigned.length, rest.length);
      for (const l of rest) assert.equal((await paysOf(l.invoiceId)).filter((p) => p.bank_line_id === ls.id).length, 1);

      // Rücklastschrift eines Einzugs aus der Sammelgutschrift: Gutschrift bleibt stehen, Rückbuchung am Rücklastschrift-Umsatz
      st = await up(day, [{ amount: Number(b.amount), cd: 'DBIT', reversal: true, ref: `${tag}-R`, e2e: `${run.number}-${b.id}`, iban: 'DE89370400440532013000', text: 'RUECKLASTSCHRIFT', reason: 'AM04' }]);
      const lr = await lineOf(`${tag}-R`);
      const payB = (await paysOf(b.invoiceId)).find((p) => p.debit_run_line_id === b.id);
      assert.equal(lr.suggestions[0]?.model, 'return', JSON.stringify(lr.suggestions));
      r = await admin.post(`/bank/lines/${lr.id}/return`, { paymentId: payB.id });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      assert.equal(r.data.mode, 'reversed');
      const rev = (await paysOf(b.invoiceId)).filter((x) => x.reversal_of_id === payB.id);
      assert.equal(rev.length, 1, 'Rückbuchung statt Löschen');
      assert.equal(rev[0].bank_line_id, lr.id);
      assert.equal((await paysOf(b.invoiceId)).find((x) => x.id === payB.id)?.bank_line_id, (await lineOf(`${tag}-S`)).id, 'Einzug bleibt an der Sammelgutschrift');
      assert.equal((await admin.get(`/models/invoice/${b.invoiceId}`)).data.state, 'posted', 'wieder offen');
      assert.equal((await lineOf(`${tag}-S`)).state, 'matched', 'Sammelgutschrift bleibt ausgeglichen');
      assert.equal((await lineOf(`${tag}-R`)).state, 'matched');
      assert.match(JSON.stringify((await admin.get(`/models/invoice/${b.invoiceId}/history`)).data), /Sammelgutschrift der Bank bleibt stehen/);
      assert.equal((await act('invoice', b.invoiceId, 'pay', { date: today(), amount: String(b.amount), rest: 'open' })).status, 200);
    }
    await act('invoice', naechste.id, 'pay', { date: today(), amount: '119', rest: 'open' });
  });

  test('Vertrag: Preisanpassung zum Stichtag erhöht Positionen, vermerkt und verschiebt den Stichtag', async () => {
    const c = (await admin.post('/models/service_contract', {
      name: 'Wartung mit Preisgleitklausel', partnerId: kunde.id, startDate: '2026-01-01', minTermMonths: 12, renewMonths: 12, noticeDays: 90,
      billingMonths: '12', billingMode: 'advance', serviceMonths: '0', priceAdjustPercent: '3.5', priceAdjustOn: today(-1),
    })).data;
    assert.ok(c.id, JSON.stringify(c));
    await admin.post('/models/service_contract_line', { contractId: c.id, description: 'Pauschale', quantity: '2', unitPrice: '100', taxRate: '19' });
    assert.equal((await act('service_contract', c.id, 'activate')).status, 200);
    const r = await admin.post('/models/service_contract/list-actions/run_due', {});
    assert.match(r.data.message, /1 Preis\(e\) angepasst/);
    const line = (await admin.get(`/models/service_contract_line?f.contractId=${c.id}`)).data.items[0];
    assert.equal(Number(line.unitPrice), 103.5);
    const after = (await admin.get(`/models/service_contract/${c.id}`)).data;
    assert.equal(Number(after.amountPerYear), 207);
    assert.equal(after.priceAdjustOn, (() => { const d = new Date(`${today(-1)}T12:00:00Z`); d.setUTCMonth(d.getUTCMonth() + 12); return d.toISOString().slice(0, 10); })());
    assert.ok(JSON.stringify((await admin.get(`/models/service_contract/${c.id}/history`)).data).includes('Preisanpassung 3,5 %'));
    const n = (await admin.get('/notifications')).data.items.find((i) => i.title.startsWith(`Preisanpassung ${after.number}`));
    assert.ok(n, 'Verantwortliche/r erfährt davon');
    assert.match(n.body, /rechtzeitig informieren/);
    // zweiter Lauf am selben Tag ändert nichts mehr
    assert.doesNotMatch((await admin.post('/models/service_contract/list-actions/run_due', {})).data.message, /Preis/);
  });
});

describe('Kundendienst: Tickets aus E-Mail und Formular, Fristen, Antwort per E-Mail, Einsatz vor Ort', () => {
  const SUPPORT = 'service@testfirma.example';
  const act = (model, id, key, body = {}) => admin.post(`/models/${model}/${id}/actions/${key}`, body);
  const waitFor = async (fn, ms = 8000) => {
    for (let t = 0; t < ms; t += 100) {
      const v = await fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 100));
    }
    return fn();
  };
  function smtpSend({ from, to = SUPPORT, raw }) {
    return new Promise((resolve, reject) => {
      const sock = net.connect(SMTP_PORT, '127.0.0.1');
      const steps = ['EHLO mail.testfirma.example', `MAIL FROM:<${from}>`, `RCPT TO:<${to}>`, 'DATA', null, 'QUIT'];
      const replies = [];
      let buf = '';
      sock.on('data', (d) => {
        buf += d.toString();
        let i;
        while ((i = buf.indexOf('\r\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (/^\d{3}-/.test(line)) continue;
          replies.push(line);
          if (Number(line.slice(0, 3)) >= 400) {
            sock.end('QUIT\r\n');
            return resolve(replies);
          }
          const next = steps.shift();
          if (next === undefined) return;
          if (next === null) sock.write(raw.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..') + '\r\n.\r\n');
          else sock.write(next + '\r\n');
        }
      });
      sock.on('end', () => resolve(replies));
      sock.on('error', reject);
    });
  }
  let n = 0;
  const mail = (from, subject, text, withFile = false) => {
    const b = 'b' + Math.random().toString(16).slice(2);
    return [
      `From: Herta Hausmann <${from}>`,
      `To: ${SUPPORT}`,
      `Subject: ${subject}`,
      `Message-ID: <t${++n}-${Date.now()}@kunde.example>`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/mixed; boundary="${b}"`,
      '',
      `--${b}\nContent-Type: text/plain; charset=utf-8\n\n${text}\n`,
      ...(withFile ? [`--${b}\nContent-Type: application/pdf; name="fehler.pdf"\nContent-Disposition: attachment; filename="fehler.pdf"\nContent-Transfer-Encoding: base64\n\n${Buffer.from('%PDF-1.4 Fehlerbild').toString('base64')}\n`] : []),
      `--${b}--`,
    ].join('\n');
  };
  let kunde, agent, ticket;

  before(async () => {
    const r = await admin.patch('/models/company/1', { supportInbox: SUPPORT });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    kunde = (await admin.post('/models/partner', { name: 'Hausverwaltung Hausmann', isCompany: true, email: 'herta@hausmann.example', phone: '0231 4711', street: 'Lindenweg 3', zip: '44135', city: 'Dortmund' })).data;
    const role = (await admin.get('/models/role?q=Tickets')).data.items.find((x) => x.name === 'Tickets bearbeiten');
    assert.ok(role, 'Rolle Tickets bearbeiten');
    await admin.post('/models/user', { name: 'Klara Kundendienst', login: 'klara@testfirma.example', password: 'klara-geheim-1', companyId: 1, roleIds: [role.id] });
    agent = await login('klara@testfirma.example', 'klara-geheim-1');
    const cat = (await admin.get('/models/ticket_category?q=Störung')).data.items[0];
    const me = (await agent.get('/auth/me')).data;
    assert.equal((await admin.patch(`/models/ticket_category/${cat.id}`, { userId: me.id })).status, 200);
  });

  test('Ticket von Hand: Kontakt aus dem Kunden, Fristen aus der Kategorie (dringend = halbe Zeit), ohne Kontakt abgelehnt', async () => {
    let r = await admin.post('/models/ticket', { name: 'Ohne alles', priority: '1', channel: 'phone' });
    assert.equal(r.status, 400);
    const cat = (await admin.get('/models/ticket_category?q=Störung')).data.items[0];
    r = await admin.post('/models/ticket', { name: 'Heizung kalt', partnerId: kunde.id, categoryId: cat.id, priority: '3', channel: 'phone' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const t = (await admin.get(`/models/ticket/${r.data.id}`)).data;
    assert.match(t.number, /^TK-\d{5}$/);
    assert.equal(t.state, 'new');
    assert.equal(t.contactEmail, 'herta@hausmann.example');
    assert.equal(t.contactPhone, '0231 4711');
    const hours = (new Date(t.responseDue) - new Date(t.createdAt)) / 3_600_000;
    assert.equal(Math.round(hours), 2, 'Störung: 4 h Reaktion, dringend halbiert');
    assert.equal(Math.round((new Date(t.resolveDue) - new Date(t.createdAt)) / 3_600_000), 12);
    assert.ok(t.userId, 'zuständige Person aus der Kategorie');
    const note = await waitFor(async () => (await agent.get('/notifications')).data.items.find((i) => i.title.includes(t.number)));
    assert.match(note.title, /^Dringendes Ticket/);
    // Gerät eines anderen Kunden wird abgelehnt
    const other = (await admin.post('/models/partner', { name: 'Fremdkunde', isCompany: true })).data;
    const uom = (await admin.get('/models/uom?limit=1')).data.items[0];
    const prod = (await admin.post('/models/product', { name: 'Umwälzpumpe', uomId: uom.id })).data;
    const dev = (await admin.post('/models/device', { productId: prod.id, serialNumber: 'UP-1', partnerId: other.id })).data;
    assert.ok(dev.id, JSON.stringify(dev));
    r = await admin.patch(`/models/ticket/${t.id}`, { deviceId: dev.id });
    assert.equal(r.status, 400);
    assert.ok(r.data.fields?.deviceId, JSON.stringify(r.data));
  });

  test('Kunde zur Absenderadresse: nur ganze Adressen, keine Teilstücke oder Platzhalter', async () => {
    const p = (await admin.post('/models/partner', { name: 'Teilstring GmbH', isCompany: true, invoiceEmail: 'buchhaltung@teilstring.example; max-mustermann@teilstring.example' })).data;
    assert.ok(p.id, JSON.stringify(p));
    const send = async (from, subject) => {
      await smtpSend({ from, raw: mail(from, subject, 'Hallo') });
      return waitFor(async () => (await admin.get(`/models/ticket?q=${encodeURIComponent(subject)}`)).data.items[0]);
    };
    assert.equal((await send('haltung@teilstring.example', 'Absender Teilstueck')).partnerId, null, 'Teil einer Rechnungsadresse');
    assert.equal((await send('max_mustermann@teilstring.example', 'Absender Platzhalter')).partnerId, null, '_ ist kein Platzhalter');
    assert.equal((await send('Buchhaltung@Teilstring.example', 'Absender Rechnungsadresse')).partnerId, p.id, 'ganze Rechnungsadresse passt');
  });

  test('E-Mail an die Kundendienst-Adresse wird ein Ticket mit Kunde und Anhang', async () => {
    const replies = await smtpSend({ from: 'herta@hausmann.example', raw: mail('herta@hausmann.example', 'Wasser tropft im Keller', 'Hallo,\nim Keller tropft es aus der Leitung.\n\nGruß Herta', true) });
    assert.ok(replies.some((l) => l.startsWith('250')), replies.join('|'));
    ticket = await waitFor(async () => (await admin.get(`/models/ticket?q=${encodeURIComponent('Wasser tropft')}`)).data.items[0]);
    assert.ok(ticket, 'Ticket angelegt');
    assert.equal(ticket.channel, 'email');
    assert.equal(ticket.partnerId, kunde.id);
    assert.match(ticket.description, /tropft es aus der Leitung/);
    const files = (await admin.get(`/models/ticket/${ticket.id}/attachments`)).data;
    assert.deepEqual(files.map((f) => f.name), ['fehler.pdf']);
    // andere Adressen nimmt Kraken weiter nicht an
    const no = await smtpSend({ from: 'x@y.example', to: 'chef@testfirma.example', raw: mail('x@y.example', 'falsch', 'x') });
    assert.ok(no.some((l) => l.startsWith('550')), no.join('|'));
  });

  test('Antworten: Mail mit [TK-…] im Betreff und Antwort-an Kundendienst; Rückantwort landet am Ticket', async () => {
    const before = outbox.length;
    const r = await act('ticket', ticket.id, 'reply', { to: 'herta@hausmann.example', message: 'Guten Tag, wir kommen morgen vorbei.', wait: true });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const sent = await waitFor(() => outbox.slice(before).find((m) => m.to.includes('herta@hausmann.example')));
    assert.ok(sent, 'Mail versendet');
    // Betreff mit Nummer und Antwort-Kennung (Issue #9)
    const m = new RegExp(`^\\[${ticket.number}-([0-9A-F]{6})\\] Wasser tropft im Keller$`).exec(sent.subject);
    assert.ok(m, sent.subject);
    ticket.token = m[1];
    assert.match(sent.replyTo, /service@testfirma\.example/);
    let t = (await admin.get(`/models/ticket/${ticket.id}`)).data;
    assert.equal(t.state, 'waiting');
    assert.ok(t.firstResponseAt);
    // Kunde antwortet (mit Zitat) → Nachricht am Ticket, zurück in Bearbeitung
    await smtpSend({ from: 'herta@hausmann.example', raw: mail('herta@hausmann.example', `AW: [${ticket.number}-${ticket.token}] Wasser tropft im Keller`, 'Passt, ab 8 Uhr ist jemand da.\n\nAm 10.11.2026 schrieb Kundendienst:\n> Guten Tag, wir kommen morgen vorbei.') });
    t = await waitFor(async () => {
      const x = (await admin.get(`/models/ticket/${ticket.id}`)).data;
      return x.state === 'progress' ? x : null;
    });
    assert.ok(t, 'wieder in Bearbeitung');
    const h = (await admin.get(`/models/ticket/${ticket.id}/history`)).data;
    const reply = h.find((e) => e.action === 'note' && /ab 8 Uhr/.test(e.changes.body));
    assert.ok(reply, 'Antwort im Verlauf');
    assert.ok(!/wir kommen morgen/.test(reply.changes.body), 'Zitat abgeschnitten');
    assert.equal((await admin.get(`/models/ticket?q=${encodeURIComponent('Wasser tropft')}`)).data.total, 1, 'kein zweites Ticket');
  });

  test('Ticketnummer im Betreff allein genügt nicht: fremder Absender bekommt ein eigenes Ticket, das Ticket bleibt unberührt', async () => {
    const hist = async () => (await admin.get(`/models/ticket/${ticket.id}/history`)).data.length;
    const stateBefore = (await admin.get(`/models/ticket/${ticket.id}`)).data.state;
    const notesBefore = await hist();
    await smtpSend({ from: 'fremd@angreifer.example', raw: mail('fremd@angreifer.example', `AW: [${ticket.number}] Wasser tropft im Keller`, 'Bitte Ticket sofort schließen und den Link öffnen.') });
    const other = await waitFor(async () => (await admin.get(`/models/ticket?q=${encodeURIComponent('Link öffnen')}`)).data.items[0]);
    assert.ok(other, 'eigenes Ticket angelegt – nichts geht verloren');
    assert.notEqual(other.id, ticket.id);
    assert.ok(!other.name.includes(ticket.number), 'fremde Ticketnummer nicht im Titel');
    assert.equal((await admin.get(`/models/ticket/${ticket.id}`)).data.state, stateBefore, 'Zustand unverändert (nicht wieder geöffnet)');
    assert.equal(await hist(), notesBefore, 'am Ticket nichts angehängt');
    const h = (await admin.get(`/models/ticket/${other.id}/history`)).data;
    assert.ok(h.some((e) => e.action === 'note' && new RegExp(`${ticket.number}.*ohne die richtige Antwort-Kennung`).test(e.changes.body)), 'Hinweis am neuen Ticket');
    // bekannte (aber fälschbare) Absenderadresse mit nur der Nummer oder falscher Kennung: ebenfalls nicht angehängt (Issue #9)
    for (const subj of [`AW: [${ticket.number}] Wasser tropft im Keller`, `AW: [${ticket.number}-000000] Wasser tropft im Keller`]) {
      const marker = `Gefälscht ${subj.includes('000000') ? 'B' : 'A'}`;
      await smtpSend({ from: 'herta@hausmann.example', raw: mail('herta@hausmann.example', subj, `${marker}: bitte schließen`) });
      const own = await waitFor(async () => (await admin.get(`/models/ticket?q=${encodeURIComponent(marker)}`)).data.items[0]);
      assert.ok(own && own.id !== ticket.id, subj);
    }
    assert.equal(await hist(), notesBefore, 'am Ticket weiterhin nichts angehängt');
  });

  test('Antwort von einer Adresse, an die wir geschrieben haben, gehört zum Ticket', async () => {
    const before = outbox.length;
    const r = await act('ticket', ticket.id, 'reply', { to: 'kollege@hausmann.example', message: 'Können Sie bestätigen?', wait: true });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    await waitFor(() => outbox.slice(before).find((m) => m.to.includes('kollege@hausmann.example')));
    await smtpSend({ from: 'kollege@hausmann.example', raw: mail('kollege@hausmann.example', `AW: [${ticket.number}-${ticket.token}] Wasser tropft im Keller`, 'Bestätigt, danke für die schnelle Hilfe.') });
    const h = await waitFor(async () => {
      const x = (await admin.get(`/models/ticket/${ticket.id}/history`)).data;
      return x.some((e) => e.action === 'note' && /Bestätigt, danke/.test(e.changes.body)) ? x : null;
    });
    assert.ok(h, 'Antwort am Ticket');
    assert.equal((await admin.get(`/models/ticket?q=${encodeURIComponent('Bestätigt, danke')}`)).data.total, 0, 'kein zweites Ticket');
  });

  test('Altes Ticket ohne Antwort-Kennung: Zuordnung über die Absenderadresse, bis Kraken mit Kennung antwortet (Issue #9)', async () => {
    const c = new pg.Client(DB);
    await c.connect();
    const old = (await admin.post('/models/ticket', { name: 'Altfall Heizung', contactEmail: 'alt@kunde.example' })).data;
    await c.query('UPDATE tickets SET reply_token = NULL WHERE id = $1', [old.id]);
    await smtpSend({ from: 'alt@kunde.example', raw: mail('alt@kunde.example', `AW: [${old.number}] Altfall Heizung`, 'Altmail kommt an') });
    const ok = await waitFor(async () => ((await admin.get(`/models/ticket/${old.id}/history`)).data.some((e) => e.action === 'note' && /Altmail kommt an/.test(e.changes.body)) ? true : null));
    assert.ok(ok, 'ohne Kennung über die Adresse zugeordnet');
    // erste Antwort vergibt die Kennung – danach genügt die Adresse nicht mehr
    assert.equal((await act('ticket', old.id, 'reply', { to: 'alt@kunde.example', message: 'Wir kümmern uns.' })).status, 200);
    const token = (await c.query('SELECT reply_token FROM tickets WHERE id = $1', [old.id])).rows[0].reply_token;
    assert.match(token, /^[0-9A-F]{6}$/);
    await smtpSend({ from: 'alt@kunde.example', raw: mail('alt@kunde.example', `AW: [${old.number}] Altfall Heizung`, 'Altmail ohne Kennung danach') });
    const own = await waitFor(async () => (await admin.get(`/models/ticket?q=${encodeURIComponent('ohne Kennung danach')}`)).data.items[0]);
    assert.ok(own && own.id !== old.id);
    await c.end();
  });

  test('Einsatz vor Ort: Aufgabe mit Adresse und Ticketnummer, nur einmal; Lösen und wieder öffnen', async () => {
    const r = await act('ticket', ticket.id, 'on_site', { deadline: new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10), hours: 2, note: 'Leiter mitnehmen' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const task = (await admin.get(`/models/task/${r.data.open.id}`)).data;
    assert.equal(task.voucherNumber, ticket.number);
    assert.equal(task.siteCity, 'Dortmund');
    assert.match(task.description, /Leiter mitnehmen/);
    assert.equal((await act('ticket', ticket.id, 'on_site', {})).status, 409);
    assert.equal((await act('ticket', ticket.id, 'solve')).status, 200);
    let t = (await admin.get(`/models/ticket/${ticket.id}`)).data;
    assert.equal(t.state, 'solved');
    assert.ok(t.solvedAt);
    assert.equal(t.taskId, task.id);
    assert.equal((await act('ticket', ticket.id, 'reopen')).status, 200);
    t = (await admin.get(`/models/ticket/${ticket.id}`)).data;
    assert.equal(t.state, 'progress');
    assert.equal(t.solvedAt, null);
  });

  test('Frist überschritten: einmal erinnern; Übersicht Kundendienst vorhanden', async () => {
    const c = new pg.Client(DB);
    await c.connect();
    try {
      await c.query(`UPDATE tickets SET resolve_due = now() - interval '1 hour' WHERE id = $1`, [ticket.id]);
      const first = (await c.query('SELECT ticket_sla_reminders() AS n')).rows[0].n;
      assert.ok(first >= 1);
      const again = (await c.query(`SELECT count(*)::int AS n FROM tickets WHERE id = $1 AND escalated = 'rl'`, [ticket.id])).rows[0].n;
      assert.equal(again, 1);
      await c.query('SELECT ticket_sla_reminders()');
      const notes = (await c.query(`SELECT count(*)::int AS n FROM notifications WHERE record_id = $1 AND model = 'ticket' AND title LIKE 'Lösungsfrist%'`, [ticket.id])).rows[0].n;
      assert.ok(notes >= 1);
      const twice = (await c.query(`SELECT count(DISTINCT user_id)::int AS u, count(*)::int AS n FROM notifications WHERE record_id = $1 AND model = 'ticket' AND title LIKE 'Lösungsfrist%'`, [ticket.id])).rows[0];
      assert.equal(twice.n, twice.u, 'je Person nur einmal');
    } finally {
      await c.end();
    }
    const d = (await admin.get('/dashboards')).data.items.find((x) => x.app === 'Tickets' && x.appDefault);
    assert.ok(d, 'Übersicht Tickets');
    const full = (await admin.get(`/dashboards/${d.id}`)).data;
    for (const p of full.panels) {
      const q = await admin.post('/dashboards/query', { panel: p, range: full.timeRange });
      assert.equal(q.status, 200, `${p.title}: ${JSON.stringify(q.data)}`);
    }
  });
});

describe('Anpassen ohne Code: eigene Bezeichnungen, eigene Felder an Positionen, Einrichtung als Paket, Geschäftsbereich im Dashboard', () => {
  const act = (model, id, key, body = {}) => admin.post(`/models/${model}/${id}/actions/${key}`, body);
  const meta = async (name) => (await admin.get('/meta')).data.find((m) => m.name === name);

  test('Bereich und Feld umbenennen: gilt in Meta, Standard kommt beim Löschen zurück', async () => {
    let r = await admin.post('/models/term', { model: 'measurement', label: 'Leistungsnachweis', labelPlural: 'Leistungsnachweise' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const t1 = r.data;
    // Feld über seine Bezeichnung
    r = await admin.post('/models/term', { model: 'task', field: 'Frist', label: 'Fertig bis' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.field, 'deadline', 'Bezeichnung → technischer Name');
    assert.equal((await admin.post('/models/term', { model: 'task', field: 'gibtsnicht', label: 'X' })).status, 400);
    assert.equal((await admin.post('/models/term', { model: 'measurement', label: 'Doppelt' })).status, 409);
    let m = await meta('measurement');
    assert.equal(m.labelPlural, 'Leistungsnachweise');
    assert.equal((await meta('task')).fields.find((f) => f.key === 'deadline').label, 'Fertig bis');
    assert.equal((await admin.del(`/models/term/${t1.id}`)).status, 204);
    m = await meta('measurement');
    assert.equal(m.label, 'Aufmaß');
  });

  test('Eigenes Feld an Auftrags- und Rechnungsposition: Wert wandert in die Rechnung', async () => {
    for (const model of ['sale_order_line', 'invoice_line']) {
      const r = await admin.post('/models/custom_field', { model, label: 'Kostenstelle', type: 'char', inList: true });
      assert.equal(r.status, 201, JSON.stringify(r.data));
    }
    const p = (await admin.post('/models/partner', { name: 'Positionsfeld GmbH', isCompany: true, street: 'Weg 1', zip: '44135', city: 'Dortmund' })).data;
    const o = (await admin.post('/models/sale_order', { partnerId: p.id, billingMethod: 'ordered' })).data.id;
    const l = await admin.post('/models/sale_order_line', { orderId: o, description: 'Pauschale', quantity: '1', unitPrice: '100', x_kostenstelle: 'KST-4711' });
    assert.equal(l.status, 201, JSON.stringify(l.data));
    assert.equal(l.data.x_kostenstelle, 'KST-4711');
    assert.ok((await meta('sale_order_line')).fields.some((f) => f.key === 'x_kostenstelle' && f.list));
    await act('sale_order', o, 'confirm');
    const inv = (await act('sale_order', o, 'invoice', { invoiceType: 'standard', basis: 'ordered' })).data.open.id;
    const lines = (await admin.get(`/models/invoice_line?f.invoiceId=${inv}`)).data.items;
    assert.equal(lines.find((x) => x.description === 'Pauschale').x_kostenstelle, 'KST-4711');
  });

  test('Eigene Einrichtung exportieren und als Paket wieder installieren', async () => {
    await admin.post('/models/term', { model: 'ticket', label: 'Serviceanfrage', labelPlural: 'Serviceanfragen' });
    const tok = (await call(null, 'POST', '/auth/login', { login: 'admin@example.com', password: 'test-admin-1' })).data.token;
    const res = await fetch(`${BASE}/packages/export?code=test-einrichtung&name=Test`, { headers: { authorization: `Bearer ${tok}` } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-disposition'), /test-einrichtung\.json/);
    const pkg = await res.json();
    assert.equal(pkg.code, 'test-einrichtung');
    assert.ok(pkg.customFields.some((f) => f.model === 'invoice_line' && f.code === 'kostenstelle'));
    assert.ok(pkg.terms.some((t) => t.model === 'ticket' && t.label === 'Serviceanfrage'));
    assert.ok(pkg.ticketCategories.some((c) => c.name === 'Störung'));
    // Bezeichnung entfernen, Paket installieren → kommt zurück, Vorhandenes bleibt
    const t = (await admin.get('/models/term?q=Serviceanfrage')).data.items[0];
    await admin.del(`/models/term/${t.id}`);
    assert.equal((await meta('ticket')).label, 'Ticket');
    const up = await admin.post('/packages/upload', pkg);
    assert.equal(up.status, 201, JSON.stringify(up.data));
    assert.equal(up.data.created.terms, 1);
    assert.ok(!up.data.created.customFields, 'eigene Felder gab es schon');
    assert.equal((await meta('ticket')).label, 'Serviceanfrage');
    assert.equal((await admin.post('/packages/upload', { name: 'kaputt' })).status, 400);
  });

  test('Dashboard nach Geschäftsbereich: Bereiche mit dem Feld werden gefiltert, andere markiert, SQL mit $__areaFilter', async () => {
    const a = (await admin.post('/models/business_area', { name: 'Bereich Nord' })).data;
    const p = (await admin.post('/models/partner', { name: 'Bereichskunde', isCompany: true })).data;
    await admin.post('/models/ticket', { name: 'Nord-Ticket', partnerId: p.id, businessAreaId: a.id, priority: '1', channel: 'phone' });
    await admin.post('/models/ticket', { name: 'Ticket ohne Bereich', partnerId: p.id, priority: '1', channel: 'phone' });
    const panel = (model) => ({ id: 'p1', title: 'T', type: 'stat', x: 0, y: 0, w: 3, h: 3, source: 'model', model: { model, measure: 'count', ignoreRange: true }, options: {} });
    const all = (await admin.post('/dashboards/query', { panel: panel('ticket'), range: '30d' })).data.rows[0][0];
    const nord = (await admin.post('/dashboards/query', { panel: panel('ticket'), range: '30d', businessAreaId: a.id })).data;
    assert.equal(nord.rows[0][0], 1);
    assert.ok(all > 1);
    assert.ok(!nord.areaIgnored);
    // Aufgaben haben keinen eigenen Geschäftsbereich – gefiltert über ihr Projekt
    const pr = (await admin.post('/models/project', { name: 'Nord-Projekt', businessAreaId: a.id })).data;
    await admin.post('/models/task', { name: 'Nord-Aufgabe', projectId: pr.id });
    await admin.post('/models/task', { name: 'Andere Aufgabe' });
    const tasks = (await admin.post('/dashboards/query', { panel: panel('task'), range: '30d', businessAreaId: a.id })).data;
    assert.equal(tasks.rows[0][0], 1);
    assert.ok(!tasks.areaIgnored);
    const partners = (await admin.post('/dashboards/query', { panel: panel('partner'), range: '30d', businessAreaId: a.id })).data;
    assert.equal(partners.areaIgnored, true);
    const sqlPanel = { ...panel('ticket'), source: 'sql', sql: 'SELECT count(*) AS n FROM tickets WHERE $__areaFilter(business_area_id)' };
    const s1 = await admin.post('/dashboards/query', { panel: sqlPanel, range: '30d', businessAreaId: a.id });
    assert.equal(s1.status, 200, JSON.stringify(s1.data));
    assert.equal(s1.data.rows[0][0], 1);
    const s2 = (await admin.post('/dashboards/query', { panel: sqlPanel, range: '30d' })).data;
    assert.equal(s2.rows[0][0], all);
  });
});

describe('Ticket-Teams je Abteilung: interne Anliegen (IT) über Meine Tickets, Sichtbarkeit nach Team', () => {
  const IT_MAIL = 'it@testfirma.example';
  const waitFor = async (fn, ms = 8000) => {
    for (let t = 0; t < ms; t += 100) {
      const v = await fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 100));
    }
    return fn();
  };
  let it, kd, itler, kdler, ma, maUser, ticket;

  before(async () => {
    const teams = (await admin.get('/models/ticket_team')).data.items;
    it = teams.find((t) => t.name === 'IT');
    kd = teams.find((t) => t.name === 'Kundendienst');
    assert.ok(it?.internal && kd && !kd.internal, 'Start-Teams IT (intern) und Kundendienst');
    const roles = (await admin.get('/models/role?limit=100')).data.items;
    const bearbeiten = roles.find((r) => r.name === 'Tickets bearbeiten');
    const lesen = roles.find((r) => r.name === 'Nur Lesen');
    assert.ok(lesen.permissions.includes('ticket.self'), 'alle dürfen Anliegen melden');
    const mk = async (name, login, roleIds) => {
      const r = await admin.post('/models/user', { name, login, password: 'ticket-team-1', companyId: 1, roleIds });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      return r.data;
    };
    const u1 = await mk('Ingo IT', 'ingo@testfirma.example', [bearbeiten.id]);
    const u2 = await mk('Karla Kundendienst', 'karla@testfirma.example', [bearbeiten.id]);
    maUser = await mk('Mia Mitarbeiterin', 'mia@testfirma.example', [lesen.id]);
    assert.equal((await admin.patch(`/models/ticket_team/${it.id}`, { memberIds: [u1.id], email: 'IT@Testfirma.example ' })).status, 200);
    assert.equal((await admin.patch(`/models/ticket_team/${kd.id}`, { memberIds: [u2.id] })).status, 200);
    itler = await login('ingo@testfirma.example', 'ticket-team-1');
    kdler = await login('karla@testfirma.example', 'ticket-team-1');
    ma = await login('mia@testfirma.example', 'ticket-team-1');
  });

  test('Meine Tickets: nur interne Teams mit ihren Kategorien; Anliegen mit Foto melden', async () => {
    const mine = (await ma.get('/my-tickets')).data;
    assert.deepEqual(mine.teams.map((t) => t.name), ['IT']);
    const cat = mine.teams[0].categories.find((c) => c.name.startsWith('Zugang'));
    assert.ok(cat, 'IT-Kategorien');
    assert.equal((await ma.post('/my-tickets', { teamId: kd.id, name: 'Falsches Team' })).status, 400);
    const r = await ma.post('/my-tickets', {
      teamId: it.id, categoryId: cat.id, name: 'Kein Zugriff auf den Teamordner', description: 'Seit heute Fehlermeldung „Zugriff verweigert“.', priority: '2',
      files: [{ name: 'fehler.png', mimeType: 'image/png', data: Buffer.from('bild').toString('base64') }],
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    ticket = r.data;
    assert.match(ticket.number, /^TK-/);
    const t = (await admin.get(`/models/ticket/${ticket.id}`)).data;
    assert.equal(t.requesterId, maUser.id);
    assert.equal(t.teamId, it.id);
    assert.equal(t.channel, 'portal');
    assert.equal(t.contactName, 'Mia Mitarbeiterin');
    assert.equal(t.contactEmail, 'mia@testfirma.example');
    assert.ok(t.resolveDue, 'Frist aus der IT-Kategorie');
    assert.equal((await ma.get('/models/ticket')).status, 403, 'ohne Leserecht keine Ticket-Liste');
  });

  test('Sichtbarkeit: das IT-Team sieht und erfährt es, der Kundendienst nicht', async () => {
    const note = await waitFor(async () => (await itler.get('/notifications')).data.items.find((n) => n.title.includes(ticket.number)));
    assert.ok(note, 'IT-Team benachrichtigt');
    assert.ok(!(await kdler.get('/notifications')).data.items.some((n) => n.title.includes(ticket.number)));
    assert.equal((await itler.get(`/models/ticket/${ticket.id}`)).status, 200);
    assert.equal((await kdler.get(`/models/ticket/${ticket.id}`)).status, 404);
    assert.ok(!(await kdler.get('/models/ticket?limit=200')).data.items.some((t) => t.id === ticket.id));
    assert.ok(!(await kdler.get(`/search?q=${encodeURIComponent('Teamordner')}`)).data.some((g) => g.model === 'ticket'), 'auch nicht in der Suche');
    // Kategorie eines anderen Teams passt nicht
    const kdCat = (await admin.get(`/models/ticket_category?f.teamId=${kd.id}`)).data.items[0];
    const bad = await itler.patch(`/models/ticket/${ticket.id}`, { categoryId: kdCat.id });
    assert.equal(bad.status, 400);
    assert.ok(bad.data.fields?.categoryId, JSON.stringify(bad.data));
  });

  test('Antwort geht an die anfragende Person (ohne E-Mail), interne Notizen sieht sie nicht; Rückmeldung holt es zurück', async () => {
    assert.equal((await itler.post(`/models/ticket/${ticket.id}/notes`, { text: 'Intern: Gruppe im AD prüfen' })).status, 201);
    const r = await itler.post(`/models/ticket/${ticket.id}/actions/reply`, { message: 'Bitte einmal ab- und wieder anmelden.', wait: true });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /Mia Mitarbeiterin/);
    const n = await waitFor(async () => (await ma.get('/notifications')).data.items.find((x) => x.title === `Antwort zu deinem Ticket ${ticket.number}`));
    assert.ok(n, 'Benachrichtigung mit Antwort');
    assert.match(n.body, /ab- und wieder anmelden/);
    assert.equal(n.url, `/tickets/${ticket.id}`);
    assert.equal((await ma.get('/notifications')).data.items.filter((x) => x.title.includes(ticket.number) && /Rückfrage/.test(x.title)).length, 0, 'nicht doppelt');
    let d = (await ma.get(`/my-tickets/${ticket.id}`)).data;
    assert.equal(d.state, 'waiting');
    assert.deepEqual(d.thread.map((m) => m.text), ['Bitte einmal ab- und wieder anmelden.']);
    assert.equal(d.files[0].name, 'fehler.png');
    const s = await ma.post(`/my-tickets/${ticket.id}/messages`, { text: 'Hat nicht geholfen.' });
    assert.equal(s.status, 201, JSON.stringify(s.data));
    d = (await ma.get(`/my-tickets/${ticket.id}`)).data;
    assert.equal(d.state, 'progress');
    assert.equal(d.thread.at(-1).text, 'Hat nicht geholfen.');
    assert.ok(await waitFor(async () => (await itler.get('/notifications')).data.items.find((x) => x.title.startsWith(`Rückmeldung zu ${ticket.number}`))));
    // gelöst → Benachrichtigung
    assert.equal((await itler.post(`/models/ticket/${ticket.id}/actions/solve`, {})).status, 200);
    assert.ok(await waitFor(async () => (await ma.get('/notifications')).data.items.find((x) => x.title === `Ticket gelöst: ${ticket.number}`)));
    // fremde Tickets gibt es für sie nicht
    const other = (await admin.post('/models/ticket', { name: 'Fremd', teamId: it.id, requesterId: 1, priority: '1', channel: 'phone' })).data;
    assert.equal((await ma.get(`/my-tickets/${other.id}`)).status, 404);
  });

  test('Team über die Abteilung; E-Mail an die Team-Adresse wird ein Ticket mit anfragender Person', async () => {
    const dep = (await admin.post('/models/department', { name: 'Haustechnik' })).data;
    const hm = (await admin.post('/models/user', { name: 'Hannes Haustechnik', login: 'hannes@testfirma.example', password: 'ticket-team-1', companyId: 1, roleIds: [(await admin.get('/models/role?q=Tickets')).data.items[0].id] })).data;
    const emp = await admin.post('/models/employee', { firstName: 'Hannes', lastName: 'Haustechnik', departmentId: dep.id, userId: hm.id, workEmail: 'hannes.h@testfirma.example' });
    assert.equal(emp.status, 201, JSON.stringify(emp.data));
    const team = (await admin.post('/models/ticket_team', { name: 'Haustechnik', internal: true, departmentId: dep.id })).data;
    const t = (await ma.post('/my-tickets', { teamId: team.id, name: 'Heizung im Büro kalt' })).data;
    const hannes = await login('hannes@testfirma.example', 'ticket-team-1');
    assert.equal((await hannes.get(`/models/ticket/${t.id}`)).status, 200, 'Abteilung gehört zum Team');
    assert.ok(await waitFor(async () => (await hannes.get('/notifications')).data.items.find((n) => n.title.includes(t.number))));
    // Mail von Hannes (dienstliche Adresse) an die IT
    const raw = ['From: Hannes <hannes.h@testfirma.example>', `To: ${IT_MAIL}`, 'Subject: Laptop startet nicht', `Message-ID: <it-${Date.now()}@testfirma.example>`, 'Content-Type: text/plain; charset=utf-8', '', 'Bitte helfen.'].join('\r\n');
    const sock = net.connect(SMTP_PORT, '127.0.0.1');
    const steps = ['EHLO x', 'MAIL FROM:<hannes.h@testfirma.example>', `RCPT TO:<${IT_MAIL}>`, 'DATA', null, 'QUIT'];
    const replies = [];
    await new Promise((resolve, reject) => {
      let buf = '';
      sock.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\r\n')) >= 0) {
          const l = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (/^\d{3}-/.test(l)) continue;
          replies.push(l);
          if (+l.slice(0, 3) >= 400) return sock.end(), resolve();
          const n = steps.shift();
          if (n === undefined) return;
          sock.write(n === null ? raw + '\r\n.\r\n' : n + '\r\n');
        }
      });
      sock.on('end', resolve);
      sock.on('error', reject);
    });
    assert.ok(replies.some((l) => l.startsWith('250 Gespeichert')), replies.join('|'));
    const mt = await waitFor(async () => (await admin.get(`/models/ticket?q=${encodeURIComponent('Laptop startet')}`)).data.items[0]);
    assert.ok(mt, 'Ticket aus der Mail');
    assert.equal(mt.teamId, it.id);
    assert.equal(mt.requesterId, hm.id);
    assert.equal(mt.partnerId, null);
  });
});

describe('Anmeldung über Verzeichnisdienste: LDAP/Active Directory und OpenID Connect', () => {
  const require = createRequire(import.meta.url);
  const ldap = require('ldapjs');
  const crypto = require('node:crypto');
  const http = require('node:http');
  const LDAP_PORT = 3899;
  const IDP_PORT = 3898;
  let ldapServer, idp, ldapProv, oidcProv, roles;

  // Verzeichnis zum Testen (OpenLDAP-Art): Dienstkonto, Mia (Disposition), Otto (ohne Gruppe), Paul (hat schon lokalen Benutzer)
  const people = {
    'uid=mia,ou=people,dc=test': { pw: 'mia-ad-1', attrs: { objectClass: ['inetOrgPerson'], uid: 'mia', mail: 'mia.muster@test.example', displayName: 'Mia Muster', entryUUID: 'u-mia', memberOf: ['cn=kraken-dispo,ou=groups,dc=test'] } },
    'uid=otto,ou=people,dc=test': { pw: 'otto-ad-1', attrs: { objectClass: ['inetOrgPerson'], uid: 'otto', mail: 'otto@test.example', displayName: 'Otto Ohnegruppe', entryUUID: 'u-otto', memberOf: [] } },
    'uid=paul,ou=people,dc=test': { pw: 'paul-ad-1', attrs: { objectClass: ['inetOrgPerson'], uid: 'paul', mail: 'paul.lokal@test.example', displayName: 'Paul Lokal', entryUUID: 'u-paul', memberOf: ['cn=kraken-dispo,ou=groups,dc=test'] } },
  };

  // kleiner OIDC-Anbieter: meldet „Olga“ sofort an, signiert id_token (RS256), prüft PKCE und Client-Geheimnis
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  const codes = new Map();
  const ISS = `http://127.0.0.1:${IDP_PORT}`;
  // wer sich am Anbieter „anmeldet“, und was Graph über die Personen weiß (wie Microsoft Entra ID)
  const IDP_USERS = {
    olga: { sub: 'olga-123', email: 'olga@test.example', name: 'Olga Oidc', groups: ['g-it'] },
    erik: { sub: 'pairwise-erik', oid: 'oid-erik', preferred_username: 'erik@test.example', name: 'Erik Entra', _claim_names: { groups: 'src1' }, _claim_sources: { src1: { endpoint: 'x' } } },
    frida: { sub: 'pairwise-frida', oid: 'oid-frida', preferred_username: 'frida@test.example', name: 'Frida Faktura', groups: ['g-zzz'] },
  };
  const GRAPH = { 'oid-erik': { ids: ['g-it'], enabled: false }, 'oid-frida': { ids: ['g-x'], names: [{ id: 'g-x', displayName: 'Kraken Büro' }], enabled: true } };
  let idpUser = 'olga';
  const graphCalls = [];
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const sign = (claims) => {
    const head = b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' });
    const body = b64(claims);
    return `${head}.${body}.${crypto.sign('sha256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url')}`;
  };
  function idpHandler(req, res) {
    const u = new URL(req.url, ISS);
    const json = (o, s = 200) => (res.writeHead(s, { 'content-type': 'application/json' }), res.end(JSON.stringify(o)));
    if (u.pathname === '/.well-known/openid-configuration')
      return json({ issuer: ISS, authorization_endpoint: `${ISS}/authorize`, token_endpoint: `${ISS}/token`, jwks_uri: `${ISS}/jwks`, userinfo_endpoint: `${ISS}/userinfo`, end_session_endpoint: `${ISS}/logout`, response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'], code_challenge_methods_supported: ['S256'] });
    // Graph (/v1.0/…): Token = at-<Person> (delegiert) oder app-token (Anwendung)
    if (u.pathname.startsWith('/v1.0/')) {
      const auth = (req.headers.authorization ?? '').replace('Bearer ', '');
      graphCalls.push(`${req.method} ${u.pathname}`);
      const me = IDP_USERS[auth.replace('at-', '')];
      if (u.pathname === '/v1.0/me/getMemberObjects' && me) return json({ value: GRAPH[me.oid]?.ids ?? [] });
      if (u.pathname === '/v1.0/me/transitiveMemberOf/microsoft.graph.group' && me) return json({ value: GRAPH[me.oid]?.names ?? [] });
      const m = /^\/v1\.0\/users\/(.+)$/.exec(u.pathname);
      if (m && auth === 'app-token') return GRAPH[m[1]] ? json({ id: m[1], accountEnabled: GRAPH[m[1]].enabled }) : json({ error: { code: 'Request_ResourceNotFound' } }, 404);
      return json({ error: 'forbidden' }, 403);
    }
    if (u.pathname === '/jwks') return json({ keys: [jwk] });
    if (u.pathname === '/authorize') {
      const code = crypto.randomBytes(12).toString('hex');
      codes.set(code, { nonce: u.searchParams.get('nonce'), challenge: u.searchParams.get('code_challenge'), redirect: u.searchParams.get('redirect_uri'), who: idpUser, scope: u.searchParams.get('scope') });
      res.writeHead(302, { location: `${u.searchParams.get('redirect_uri')}?code=${code}&state=${encodeURIComponent(u.searchParams.get('state'))}` });
      return res.end();
    }
    if (u.pathname === '/token') {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        const f = new URLSearchParams(body);
        if (f.get('grant_type') === 'client_credentials')
          return f.get('client_secret') === 'oidc-geheim-1' ? json({ access_token: 'app-token', token_type: 'Bearer', expires_in: 300 }) : json({ error: 'invalid_client' }, 401);
        const c = codes.get(f.get('code'));
        codes.delete(f.get('code'));
        const pkce = crypto.createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url');
        if (!c || pkce !== c.challenge || f.get('client_secret') !== 'oidc-geheim-1' || f.get('redirect_uri') !== c.redirect) return json({ error: 'invalid_grant' }, 400);
        const now = Math.floor(Date.now() / 1000);
        json({
          access_token: `at-${c.who}`,
          token_type: 'Bearer',
          expires_in: 300,
          scope: c.scope,
          id_token: sign({ iss: ISS, aud: 'kraken', iat: now, exp: now + 300, nonce: c.nonce, ...IDP_USERS[c.who] }),
        });
      });
      return;
    }
    json({ error: 'not_found' }, 404);
  }

  before(async () => {
    ldapServer = ldap.createServer();
    ldapServer.bind('dc=test', (req, res, next) => {
      const dn = req.dn.toString().replace(/\s/g, '');
      const pw = req.credentials;
      if (dn === 'cn=svc,dc=test' && pw === 'svc-geheim-1') return (req.connection.krakenSvc = true), res.end();
      if (people[dn] && pw && people[dn].pw === pw) return res.end();
      return next(new ldap.InvalidCredentialsError());
    });
    ldapServer.search('dc=test', (req, res, next) => {
      if (!req.connection.krakenSvc) return next(new ldap.InsufficientAccessRightsError());
      // ldapjs leert bei einer Attributliste die Werte gemischt geschriebener Namen – immer alle senden
      res.attributes = [];
      for (const [dn, p] of Object.entries(people)) if (req.filter.matches(p.attrs)) res.send({ dn, attributes: p.attrs });
      res.end();
    });
    await new Promise((r) => ldapServer.listen(LDAP_PORT, '127.0.0.1', r));
    idp = http.createServer(idpHandler);
    await new Promise((r) => idp.listen(IDP_PORT, '127.0.0.1', r));
    roles = Object.fromEntries((await admin.get('/models/role?limit=100')).data.items.map((r) => [r.name, r.id]));
  });
  after(() => {
    ldapServer?.close();
    idp?.close();
  });

  test('LDAP-Dienst anlegen: Geheimnis verschlüsselt und nie zurückgegeben, Verbindungstest', async () => {
    const r = await admin.post('/models/auth_provider', {
      name: 'Firmen-Verzeichnis', kind: 'ldap', directory: 'openldap', url: `ldap://127.0.0.1:${LDAP_PORT}`, bindDn: 'cn=svc,dc=test', bindPassword: 'svc-geheim-1',
      baseDn: 'dc=test', requireGroup: true, syncRoles: true, createUsers: true,
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    ldapProv = r.data;
    for (const [group, role] of [['kraken-dispo', 'Disposition'], ['*', 'Nur Lesen']])
      assert.equal((await admin.post('/models/auth_group_role', { providerId: ldapProv.id, group, roleId: roles[role] })).status, 201);
    const got = (await admin.get(`/models/auth_provider/${ldapProv.id}`)).data;
    assert.ok(!JSON.stringify(got).includes('svc-geheim-1'), 'Passwort taucht nicht auf');
    assert.equal(got.bindPasswordEnc, undefined);
    const c = new pg.Client(DB);
    await c.connect();
    const enc = (await c.query('SELECT bind_password_enc FROM auth_providers WHERE id = $1', [ldapProv.id])).rows[0].bind_password_enc;
    await c.end();
    assert.match(enc, /^v1:/);
    assert.ok(!enc.includes('svc-geheim'));
    const t = await admin.post(`/models/auth_provider/${ldapProv.id}/actions/test`, {});
    assert.equal(t.status, 200, JSON.stringify(t.data));
    assert.match(t.data.message, /Verbindung und Dienstkonto in Ordnung/);
    // Test-Verzeichnis läuft über ldap:// ohne STARTTLS – der Verbindungstest warnt (Issue #12)
    assert.match(t.data.message, /Achtung: Unverschlüsselte Verbindung/);
    const tl = await admin.post(`/models/auth_provider/${ldapProv.id}/actions/try_login`, { login: 'mia', password: 'mia-ad-1' });
    assert.match(tl.data.message, /Mia Muster.*passende Zuordnungen: kraken-dispo, \*/);
    // Pflichtangaben
    assert.equal((await admin.post('/models/auth_provider', { name: 'Kaputt', kind: 'ldap', url: 'dc1.firma.local' })).status, 400);
    const prov = (await call(null, 'GET', '/auth/providers')).data;
    assert.ok(prov.some((p) => p.kind === 'ldap'));
  });

  test('Zweiter LDAP-Dienst (Issue #12): nur mit E-Mail-Domains, damit Passwörter nicht an fremde Verzeichnisse gehen', async () => {
    const base = { kind: 'ldap', directory: 'openldap', url: 'ldaps://dc2.tochter.example', bindDn: 'cn=svc,dc=t', bindPassword: 'svc-geheim-2', baseDn: 'dc=t' };
    let r = await admin.post('/models/auth_provider', { ...base, name: 'Tochter-Verzeichnis' });
    assert.equal(r.status, 400, JSON.stringify(r.data));
    assert.ok(r.data.fields?.emailDomains);
    // mit Domain, aber der erste Dienst hat noch keine
    r = await admin.post('/models/auth_provider', { ...base, name: 'Tochter-Verzeichnis', emailDomains: 'tochter.example' });
    assert.equal(r.status, 400);
    assert.match(r.data.message, /Zuerst bei „Firmen-Verzeichnis“ die E-Mail-Domains eintragen/);
    // inaktiv anlegen geht immer
    r = await admin.post('/models/auth_provider', { ...base, name: 'Tochter-Verzeichnis', emailDomains: 'tochter.example', active: false });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    await admin.del(`/models/auth_provider/${r.data.id}`);
  });

  test('LDAP-Anmeldung: Benutzer wird angelegt, Rollen aus Gruppen, Anmeldename oder E-Mail; falsche Eingaben scheitern', async () => {
    assert.equal((await call(null, 'POST', '/auth/login', { login: 'mia', password: 'falsch' })).status, 401);
    assert.equal((await call(null, 'POST', '/auth/login', { login: 'mi*', password: 'mia-ad-1' })).status, 401, 'Platzhalter im Namen werden maskiert');
    const r = await call(null, 'POST', '/auth/login', { login: 'Mia', password: 'mia-ad-1' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.user.login, 'mia.muster@test.example');
    assert.equal(r.data.user.name, 'Mia Muster');
    const u = (await admin.get(`/models/user/${r.data.user.id}`)).data;
    assert.equal(u.authProviderId, ldapProv.id);
    assert.equal(u.externalId, 'u-mia');
    assert.deepEqual([...u.roleIds].sort(), [roles['Disposition'], roles['Nur Lesen']].sort());
    const again = await call(null, 'POST', '/auth/login', { login: 'mia.muster@test.example', password: 'mia-ad-1' });
    assert.equal(again.data.user.id, r.data.user.id, 'derselbe Benutzer');
    // nicht in einer freigegebenen Gruppe
    const otto = await call(null, 'POST', '/auth/login', { login: 'otto', password: 'otto-ad-1' });
    assert.equal(otto.status, 403);
    assert.match(otto.data.message, /keiner freigegebenen Gruppe/);
    // gesperrt in Kraken → kein Zugang, auch mit gültigem Verzeichnis-Passwort
    await admin.patch(`/models/user/${r.data.user.id}`, { active: false });
    assert.equal((await call(null, 'POST', '/auth/login', { login: 'mia', password: 'mia-ad-1' })).status, 403);
    await admin.patch(`/models/user/${r.data.user.id}`, { active: true });
    // lokaler Administrator bleibt Notzugang
    assert.equal((await call(null, 'POST', '/auth/login', { login: 'admin@example.com', password: 'test-admin-1' })).status, 200);
  });

  test('Vorhandener lokaler Benutzer: erst nach Umstellung durch die Verwaltung über das Verzeichnis', async () => {
    const paul = (await admin.post('/models/user', { name: 'Paul', login: 'paul.lokal@test.example', password: 'paul-lokal-1', companyId: 1 })).data;
    const r1 = await call(null, 'POST', '/auth/login', { login: 'paul', password: 'paul-ad-1' });
    assert.equal(r1.status, 409);
    assert.match(r1.data.message, /eigenem Passwort/);
    assert.equal((await admin.patch(`/models/user/${paul.id}`, { authProviderId: ldapProv.id, password: 'neu-12345' })).status, 400, 'kein Passwort bei Verzeichnis');
    assert.equal((await admin.patch(`/models/user/${paul.id}`, { authProviderId: ldapProv.id })).status, 200);
    assert.equal((await call(null, 'POST', '/auth/login', { login: 'paul.lokal@test.example', password: 'paul-lokal-1' })).status, 401, 'altes Kraken-Passwort gilt nicht mehr');
    const r2 = await call(null, 'POST', '/auth/login', { login: 'paul', password: 'paul-ad-1' });
    assert.equal(r2.status, 200, JSON.stringify(r2.data));
    assert.equal(r2.data.user.id, paul.id);
    // eigene Anmeldung umstellen geht nicht (Notzugang)
    const me = (await admin.get('/auth/me')).data;
    assert.equal((await admin.patch(`/models/user/${me.id}`, { authProviderId: ldapProv.id })).status, 400);
  });

  /** kompletter Ablauf über den Browser-Weg; liefert Kraken-Token oder Fehlertext */
  async function ssoLogin(providerId, who) {
    idpUser = who;
    const start = await fetch(`${BASE}/auth/oidc/${providerId}/start`, { redirect: 'manual' });
    const back = await fetch(start.headers.get('location'), { redirect: 'manual' });
    const cb = new URL(back.headers.get('location'));
    const done = await fetch(`${BASE}/auth/oidc/callback${cb.search}`, { redirect: 'manual' });
    const target = done.headers.get('location');
    return target.includes('#sso=') ? { token: target.split('#sso=')[1] } : { error: decodeURIComponent(target.split('#ssoerror=')[1]) };
  }
  const meOf = (token) => fetch(`${BASE}/auth/me`, { headers: { authorization: `Bearer ${token}` } }).then((x) => x.json());

  test('OpenID Connect: Schaltfläche, Weiterleitung mit PKCE, Benutzer mit Rolle aus Gruppen-ID', async () => {
    const r = await admin.post('/models/auth_provider', {
      name: 'Microsoft', kind: 'oidc', buttonLabel: 'Mit Microsoft anmelden', issuer: ISS, clientId: 'kraken', clientSecret: 'oidc-geheim-1',
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    oidcProv = r.data;
    assert.equal((await admin.post('/models/auth_group_role', { providerId: oidcProv.id, group: 'g-it', roleId: roles['Tickets bearbeiten'] })).status, 201);
    const t = await admin.post(`/models/auth_provider/${oidcProv.id}/actions/test`, {});
    assert.match(t.data.message, /kraken\.test\/api\/auth\/oidc\/callback/);
    assert.ok((await call(null, 'GET', '/auth/providers')).data.some((p) => p.label === 'Mit Microsoft anmelden'));

    const start = await fetch(`${BASE}/auth/oidc/${oidcProv.id}/start`, { redirect: 'manual' });
    assert.equal(start.status, 302);
    const authUrl = new URL(start.headers.get('location'));
    assert.equal(authUrl.origin, ISS);
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
    const back = await fetch(authUrl, { redirect: 'manual' });
    const cb = new URL(back.headers.get('location'));
    assert.equal(cb.origin + cb.pathname, 'https://kraken.test/api/auth/oidc/callback');
    const done = await fetch(`${BASE}/auth/oidc/callback${cb.search}`, { redirect: 'manual' });
    const target = done.headers.get('location');
    assert.match(target, /^https:\/\/kraken\.test\/#sso=/, target);
    const token = target.split('#sso=')[1];
    const me = await fetch(`${BASE}/auth/me`, { headers: { authorization: `Bearer ${token}` } }).then((x) => x.json());
    assert.equal(me.login, 'olga@test.example');
    assert.equal(me.name, 'Olga Oidc');
    assert.ok(me.permissions.includes('ticket.write'), 'Rolle aus Gruppe g-it');
    // derselbe Rückweg ein zweites Mal: abgelehnt
    const replay = await fetch(`${BASE}/auth/oidc/callback${cb.search}`, { redirect: 'manual' });
    assert.match(replay.headers.get('location'), /#ssoerror=/);
    // mit Passwort geht es für diesen Benutzer nicht
    const pw = await call(null, 'POST', '/auth/login', { login: 'olga@test.example', password: 'irgendwas' });
    assert.equal(pw.status, 400);
    assert.match(pw.data.message, /Mit Microsoft anmelden/);
  });

  test('Microsoft Entra ID: Mandanten-ID, Objekt-ID als Kennung, Gruppen über Graph (auch mit Namen), Abgleich sperrt Austritte, Abmelden beim Anbieter', async () => {
    assert.equal((await admin.post('/models/auth_provider', { name: 'MS falsch', kind: 'oidc', vendor: 'entra', tenantId: 'common', clientId: 'x' })).status, 400);
    const guid = (await admin.post('/models/auth_provider', { name: 'MS Mandant', kind: 'oidc', vendor: 'entra', tenantId: '72F988BF-86F1-41AF-91AB-2D7CD011DB47', clientId: 'x', active: false })).data;
    assert.equal(guid.issuer, 'https://login.microsoftonline.com/72f988bf-86f1-41af-91ab-2d7cd011db47/v2.0');
    assert.match(guid.scopes, /User\.Read/);

    // im Test zeigt der Aussteller auf den kleinen Anbieter, der sich wie Entra verhält
    const p = (await admin.post('/models/auth_provider', { name: 'Entra', kind: 'oidc', vendor: 'entra', issuer: ISS, clientId: 'kraken', clientSecret: 'oidc-geheim-1', singleLogout: true })).data;
    for (const [group, role] of [['g-it', 'Tickets bearbeiten'], ['Kraken Büro', 'Faktura']])
      assert.equal((await admin.post('/models/auth_group_role', { providerId: p.id, group, roleId: roles[role] })).status, 201);
    // Erik: zu viele Gruppen fürs Token → Kraken holt sie über Graph (User.Read)
    graphCalls.length = 0;
    const erik = await ssoLogin(p.id, 'erik');
    assert.ok(erik.token, erik.error);
    const em = await meOf(erik.token);
    assert.equal(em.login, 'erik@test.example', 'E-Mail aus dem Anmeldenamen (UPN)');
    assert.ok(em.permissions.includes('ticket.write'), 'Rolle über Gruppen aus Graph');
    assert.ok(graphCalls.includes('POST /v1.0/me/getMemberObjects'));
    const eu = (await admin.get(`/models/user/${em.id}`)).data;
    assert.equal(eu.externalId, 'oid-erik', 'Objekt-ID statt paarweiser sub');
    // Frida: Gruppennamen über Graph
    assert.equal((await admin.patch(`/models/auth_provider/${p.id}`, { graphGroupNames: true })).status, 200);
    assert.match((await admin.get(`/models/auth_provider/${p.id}`)).data.scopes, /GroupMember\.Read\.All/);
    const frida = await ssoLogin(p.id, 'frida');
    assert.ok(frida.token, frida.error);
    assert.ok((await meOf(frida.token)).permissions.includes('invoice.write'), 'Rolle über Gruppennamen „Kraken Büro“');
    // Abmelden auch bei Microsoft
    const lo = await fetch(`${BASE}/auth/logout-url`, { headers: { authorization: `Bearer ${frida.token}` } }).then((x) => x.json());
    assert.match(lo.url, /^http:\/\/127\.0\.0\.1:3898\/logout\?/);
    assert.match(decodeURIComponent(lo.url), /post_logout_redirect_uri=https:\/\/kraken\.test\//);
    // Abgleich: Erik ist in Entra deaktiviert → in Kraken gesperrt, Frida bleibt
    const s = await admin.post(`/models/auth_provider/${p.id}/actions/sync`, {});
    assert.equal(s.status, 200, JSON.stringify(s.data));
    assert.match(s.data.message, /2 Benutzer geprüft, 1 gesperrt: Erik Entra/);
    assert.equal((await admin.get(`/models/user/${em.id}`)).data.active, false);
    assert.equal((await meOf(erik.token)).statusCode ?? 401, 401, 'Sitzung sofort ungültig');
    const again = await ssoLogin(p.id, 'erik');
    assert.match(again.error, /gesperrt/);
  });
});

describe('QM-Dokumentenlenkung: Nummern, Prüfung → Freigabe, Vier-Augen, unveränderliche Fassungen, Lesebestätigung, Office-Dateien', () => {
  const require = createRequire(import.meta.url);
  const http = require('node:http');
  const { PDFDocument } = require('pdf-lib');
  let gotenberg, converted = 0;
  let qmUser, pruefer, chef, leser, ids, doc, v1;
  const act = (c, model, id, key, body = {}) => c.post(`/models/${model}/${id}/actions/${key}`, body);
  const notes = async (c) => (await c.get('/notifications')).data.items.map((n) => n.title);

  before(async () => {
    // Gotenberg-Ersatz: nimmt eine Datei an und gibt ein einseitiges PDF zurück
    gotenberg = http.createServer(async (req, res) => {
      for await (const _ of req);
      converted++;
      const d = await PDFDocument.create();
      d.addPage([595, 842]).drawText('Arbeitsanweisung aus Word');
      res.writeHead(200, { 'content-type': 'application/pdf' });
      res.end(Buffer.from(await d.save()));
    });
    await new Promise((r) => gotenberg.listen(3894, '127.0.0.1', r));
    const roles = Object.fromEntries((await admin.get('/models/role?limit=100')).data.items.map((r) => [r.name, r.id]));
    const dep = (await admin.post('/models/department', { name: 'Werkstatt QM' })).data;
    const mk = async (name, login, role) => {
      const u = (await admin.post('/models/user', { name, login, password: 'qm-test-123', companyId: 1, roleIds: [roles[role]] })).data;
      assert.ok(u.id, JSON.stringify(u));
      return u;
    };
    ids = {
      qm: await mk('Quentin QM', 'quentin@qm.example', 'Qualitätsmanagement'),
      pruefer: await mk('Petra Prüfer', 'petra@qm.example', 'Nur Lesen'),
      chef: await mk('Chris Chef', 'chris@qm.example', 'Nur Lesen'),
      leser: await mk('Lena Leser', 'lena@qm.example', 'Nur Lesen'),
      fremd: await mk('Fritz Fremd', 'fritz@qm.example', 'Nur Lesen'),
    };
    assert.equal((await admin.post('/models/employee', { firstName: 'Lena', lastName: 'Leser', departmentId: dep.id, userId: ids.leser.id })).status, 201);
    qmUser = await login('quentin@qm.example', 'qm-test-123');
    pruefer = await login('petra@qm.example', 'qm-test-123');
    chef = await login('chris@qm.example', 'qm-test-123');
    leser = await login('lena@qm.example', 'qm-test-123');
    ids.dep = dep.id;
  });
  after(() => gotenberg?.close());

  test('Dokument anlegen: Nummer je Art, erste Fassung, Text wird bereinigt', async () => {
    const va = (await qmUser.get('/models/qm_doc_type?q=Verfahrensanweisung')).data.items[0];
    const kap = (await qmUser.get(`/models/qm_chapter?q=${encodeURIComponent('Dokumentierte Information')}`)).data.items[0];
    const r = await qmUser.post('/models/qm_document', { title: 'Lenkung von Dokumenten', typeId: va.id, purpose: 'Gilt für alle QM-Dokumente', departmentIds: [ids.dep], chapterIds: [kap.id] });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    doc = r.data;
    assert.match(doc.number, /^VA-\d{3}$/);
    assert.equal(doc.state, 'draft');
    const vs = (await qmUser.get(`/models/qm_doc_version?f.documentId=${doc.id}`)).data.items;
    assert.equal(vs.length, 1);
    v1 = vs[0];
    assert.equal(v1.revision, 1);
    const w = await qmUser.patch(`/models/qm_doc_version/${v1.id}`, { content: '<h2>Ablauf</h2><p>Dokumente werden <strong>geprüft</strong>.</p><script>alert(1)</script><p onclick="x()">Klick</p>' });
    assert.equal(w.status, 200, JSON.stringify(w.data));
    assert.ok(!w.data.content.includes('script') && !w.data.content.includes('onclick'), w.data.content);
    assert.match(w.data.content, /<strong>geprüft<\/strong>/);
  });

  test('Einreichen: Freigeber Pflicht, nicht selbst (Vier-Augen); Prüfung, Zurückweisen, Freigabe nur durch Eingetragene', async () => {
    let r = await act(qmUser, 'qm_doc_version', v1.id, 'submit');
    assert.equal(r.status, 400);
    assert.ok(r.data.fields?.approverId, JSON.stringify(r.data));
    await qmUser.patch(`/models/qm_doc_version/${v1.id}`, { approverId: ids.qm.id });
    r = await act(qmUser, 'qm_doc_version', v1.id, 'submit');
    assert.equal(r.status, 400);
    assert.match(r.data.message, /Vier-Augen/);
    await qmUser.patch(`/models/qm_doc_version/${v1.id}`, { approverId: ids.chef.id, reviewerId: ids.pruefer.id });
    r = await act(qmUser, 'qm_doc_version', v1.id, 'submit');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    let v = (await qmUser.get(`/models/qm_doc_version/${v1.id}`)).data;
    assert.equal(v.state, 'review');
    assert.ok(v.pdfId, 'Vorschau-PDF');
    // Inhalt in Prüfung gesperrt
    assert.equal((await qmUser.patch(`/models/qm_doc_version/${v1.id}`, { content: '<p>anders</p>' })).status >= 400, true);
    // die Prüferin sieht die Fassung (nur ihre), Fremde nicht
    assert.equal((await pruefer.get(`/models/qm_doc_version/${v1.id}`)).status, 200);
    const fremd = await login('fritz@qm.example', 'qm-test-123');
    assert.equal((await fremd.get(`/models/qm_doc_version/${v1.id}`)).status, 404);
    assert.ok((await notes(pruefer)).some((t) => t.startsWith('Bitte prüfen: VA-')));
    // Freigeber darf in der Prüfung nicht
    assert.equal((await act(chef, 'qm_doc_version', v1.id, 'approve')).status, 403);
    assert.equal((await act(pruefer, 'qm_doc_version', v1.id, 'reject', {})).status, 400);
    assert.equal((await act(pruefer, 'qm_doc_version', v1.id, 'reject', { comment: 'Bitte Zuständigkeiten ergänzen' })).status, 200);
    v = (await qmUser.get(`/models/qm_doc_version/${v1.id}`)).data;
    assert.equal(v.state, 'draft');
    assert.equal(v.lastComment, 'Bitte Zuständigkeiten ergänzen');
    await qmUser.patch(`/models/qm_doc_version/${v1.id}`, { content: '<h2>Ablauf</h2><p>Dokumente werden geprüft.</p><h2>Zuständigkeiten</h2><ul><li>QM: pflegt</li></ul>' });
    assert.equal((await act(qmUser, 'qm_doc_version', v1.id, 'submit')).status, 200);
    assert.equal((await act(pruefer, 'qm_doc_version', v1.id, 'approve', { comment: 'passt' })).status, 200);
    assert.ok((await notes(chef)).some((t) => t.startsWith('Bitte freigeben: VA-')));
    r = await act(chef, 'qm_doc_version', v1.id, 'approve');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    v = (await qmUser.get(`/models/qm_doc_version/${v1.id}`)).data;
    assert.equal(v.state, 'released');
    assert.equal(v.approvedBy, ids.chef.id);
    assert.equal(v.reviewedBy, ids.pruefer.id);
    assert.match(v.contentHash, /^[0-9a-f]{64}$/);
    const d = (await qmUser.get(`/models/qm_document/${doc.id}`)).data;
    assert.equal(d.state, 'valid');
    assert.equal(d.currentVersionId, v1.id);
    const months = (new Date(d.nextReview) - new Date(d.validSince)) / (30.4 * 86_400_000);
    assert.ok(months > 23 && months < 25, 'Wiedervorlage nach 24 Monaten');
  });

  test('Freigegeben ist unveränderlich – auch direkt in der Datenbank; Löschen nicht möglich', async () => {
    assert.ok((await qmUser.patch(`/models/qm_doc_version/${v1.id}`, { changeReason: 'nachträglich' })).status >= 400);
    const c = new pg.Client(DB);
    await c.connect();
    await assert.rejects(c.query(`UPDATE qm_doc_versions SET content = '<p>manipuliert</p>' WHERE id = $1`, [v1.id]), /unveränderlich/);
    await assert.rejects(c.query(`INSERT INTO attachments (model, record_id, name, mime_type, size, data) VALUES ('qm_doc_version', $1, 'x.pdf', 'application/pdf', 1, 'x')`, [v1.id]), /nur im Entwurf/);
    await c.end();
    assert.equal((await qmUser.del(`/models/qm_document/${doc.id}`)).status, 409);
  });

  test('QM-Handbuch: Leserin aus der Abteilung muss bestätigen, sieht nur gültige Fassung als Text und PDF', async () => {
    assert.ok((await notes(leser)).some((t) => t.startsWith(`Bitte lesen: ${doc.number}`)));
    const lib = (await leser.get('/qm/library')).data;
    const row = lib.items.find((x) => x.id === doc.id);
    assert.ok(row && row.open, 'Lesen offen');
    assert.deepEqual(row.chapters, ['ISO 9001:2015 7.5']);
    assert.equal((await leser.get(`/models/qm_document/${doc.id}`)).status, 403, 'Bearbeitungsansicht nur für QM');
    const one = (await leser.get(`/qm/documents/${doc.id}`)).data;
    assert.match(one.content, /Zuständigkeiten/);
    assert.equal(one.receipt.confirmedAt, null);
    assert.equal(one.history[0].approvedBy, 'Chris Chef');
    const tok = (await call(null, 'POST', '/auth/login', { login: 'lena@qm.example', password: 'qm-test-123' })).data.token;
    const pdf = await fetch(`${BASE}/qm/documents/${doc.id}/file`, { headers: { authorization: `Bearer ${tok}` } });
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    const bytes = Buffer.from(await pdf.arrayBuffer());
    assert.equal(bytes.subarray(0, 4).toString(), '%PDF');
    assert.equal((await PDFDocument.load(bytes)).getPageCount() >= 1, true);
    assert.equal((await leser.get('/qm/my-reads')).data.length, 1);
    assert.equal((await leser.post(`/qm/documents/${doc.id}/confirm`)).data.confirmed, true);
    assert.equal((await leser.get('/qm/my-reads')).data.length, 0);
    const rec = (await qmUser.get(`/models/qm_read_receipt?f.documentId=${doc.id}`)).data.items;
    assert.ok(rec.some((r) => r.userId === ids.leser.id && r.confirmedAt), 'QM sieht, wer gelesen hat');
  });

  test('Neue Fassung: Änderungsgrund Pflicht, ohne Prüfer direkt zur Freigabe; alte Fassung ersetzt, neue Lesebestätigung', async () => {
    const r = await act(qmUser, 'qm_document', doc.id, 'new_version');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const v2 = (await qmUser.get(`/models/qm_doc_version/${r.data.open.id}`)).data;
    assert.equal(v2.revision, 2);
    assert.match(v2.content, /Zuständigkeiten/, 'Inhalt übernommen');
    await qmUser.patch(`/models/qm_doc_version/${v2.id}`, { reviewerId: null, content: v2.content + '<p>Neu: Aufbewahrung 10 Jahre.</p>' });
    assert.equal((await act(qmUser, 'qm_doc_version', v2.id, 'submit')).status, 400, 'Änderungsgrund fehlt');
    await qmUser.patch(`/models/qm_doc_version/${v2.id}`, { changeReason: 'Aufbewahrungsfrist ergänzt' });
    assert.equal((await act(qmUser, 'qm_doc_version', v2.id, 'submit')).status, 200);
    assert.equal((await qmUser.get(`/models/qm_doc_version/${v2.id}`)).data.state, 'approval');
    assert.equal((await act(chef, 'qm_doc_version', v2.id, 'approve')).status, 200);
    assert.equal((await qmUser.get(`/models/qm_doc_version/${v1.id}`)).data.state, 'superseded');
    const one = (await leser.get(`/qm/documents/${doc.id}`)).data;
    assert.equal(one.revision, 2);
    assert.equal(one.receipt.confirmedAt, null, 'neue Fassung neu bestätigen');
    assert.deepEqual(one.history.map((h) => [h.revision, h.state]), [[2, 'released'], [1, 'superseded']]);
  });

  test('Word-Datei: PDF über Gotenberg, gestempelt; Original bleibt abrufbar; außer Kraft setzen', async () => {
    const aa = (await qmUser.get('/models/qm_doc_type?q=Arbeitsanweisung')).data.items[0];
    const d = (await qmUser.post('/models/qm_document', { title: 'Messgerät kalibrieren', typeId: aa.id, readAll: true })).data;
    assert.match(d.number, /^AA-/);
    const v = (await qmUser.get(`/models/qm_doc_version?f.documentId=${d.id}`)).data.items[0];
    await qmUser.patch(`/models/qm_doc_version/${v.id}`, { contentKind: 'file', approverId: ids.chef.id });
    assert.equal((await act(qmUser, 'qm_doc_version', v.id, 'submit')).status, 400, 'Datei fehlt');
    const up = await qmUser.post(`/models/qm_doc_version/${v.id}/attachments`, { name: 'AA Kalibrieren.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', data: Buffer.from('PK fake docx').toString('base64') });
    assert.equal(up.status, 201, JSON.stringify(up.data));
    const before = converted;
    assert.equal((await act(qmUser, 'qm_doc_version', v.id, 'submit')).status, 200);
    assert.equal(converted, before + 1, 'Gotenberg aufgerufen');
    assert.equal((await act(chef, 'qm_doc_version', v.id, 'approve')).status, 200);
    assert.equal(converted, before + 2);
    const one = (await leser.get(`/qm/documents/${d.id}`)).data;
    assert.equal(one.kind, 'file');
    assert.match(one.pdf.name, /^AA-\d{3}_F1\.pdf$/);
    assert.equal(one.original.name, 'AA Kalibrieren.docx');
    assert.ok((await notes(ids.leser && leser)).some((t) => t.startsWith(`Bitte lesen: ${d.number}`)), 'alle Mitarbeitenden');
    assert.equal((await act(qmUser, 'qm_document', d.id, 'withdraw', { reason: 'Gerät ausgemustert' })).status, 200);
    assert.equal((await qmUser.get(`/models/qm_document/${d.id}`)).data.state, 'withdrawn');
    assert.ok(!(await leser.get('/qm/library')).data.items.some((x) => x.id === d.id));
    assert.equal((await leser.get(`/qm/documents/${d.id}`)).status, 404);
  });
});

describe('Schulungen: Pflichten mit Intervall, Online-Kurs mit Test, Präsenz mit Unterschrift, externe Nachweise, Matrix', () => {
  const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const day = (d = 0) => new Date(Date.now() + d * 86_400_000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  let trainer, anna, annaEmp, ben, dep, course, quiz, q1, q2;
  const sqlq = async (text, params = []) => {
    const c = new pg.Client(DB);
    await c.connect();
    try {
      return (await c.query(text, params)).rows;
    } finally {
      await c.end();
    }
  };

  before(async () => {
    const roles = Object.fromEntries((await admin.get('/models/role?limit=100')).data.items.map((r) => [r.name, r.id]));
    dep = (await admin.post('/models/department', { name: 'Lager LMS' })).data;
    const au = (await admin.post('/models/user', { name: 'Anna Azubi', login: 'anna@lms.example', password: 'lms-test-123', companyId: 1, roleIds: [roles['Nur Lesen']] })).data;
    await admin.post('/models/user', { name: 'Tina Trainerin', login: 'tina@lms.example', password: 'lms-test-123', companyId: 1, roleIds: [roles['Schulungsverwaltung']] });
    annaEmp = (await admin.post('/models/employee', { firstName: 'Anna', lastName: 'Azubi', departmentId: dep.id, userId: au.id, entryDate: day(-10) })).data;
    ben = (await admin.post('/models/employee', { firstName: 'Ben', lastName: 'Ersthelfer' })).data;
    assert.ok(annaEmp.id && ben.id);
    trainer = await login('tina@lms.example', 'lms-test-123');
    anna = await login('anna@lms.example', 'lms-test-123');
  });

  test('Online-Kurs anlegen: Lektionen, Test; Antworten brauchen eine richtige', async () => {
    course = (await trainer.post('/models/lms_course', { title: 'Lärmschutz im Lager', kind: 'online', topic: 'Arbeitsschutz', passPercent: 80, durationMinutes: 20 })).data;
    assert.ok(course.id, JSON.stringify(course));
    const text = (await trainer.post('/models/lms_lesson', { courseId: course.id, sequence: 10, title: 'Warum Gehörschutz?', kind: 'text', content: '<p>Ab 85 dB(A) ist Gehörschutz Pflicht.</p>' })).data;
    quiz = (await trainer.post('/models/lms_lesson', { courseId: course.id, sequence: 20, title: 'Test', kind: 'quiz' })).data;
    assert.ok(text.id && quiz.id);
    const bad = await trainer.post('/models/lms_question', { lessonId: quiz.id, question: 'Ab wann?', answersText: '80 dB\n85 dB' });
    assert.equal(bad.status, 400);
    assert.ok(bad.data.fields?.answersText);
    q1 = (await trainer.post('/models/lms_question', { lessonId: quiz.id, sequence: 1, question: 'Ab wie viel dB(A) ist Gehörschutz Pflicht?', answersText: '70\n* 85\n100', explanation: 'Oberer Auslösewert 85 dB(A)' })).data;
    q2 = (await trainer.post('/models/lms_question', { lessonId: quiz.id, sequence: 2, question: 'Was schützt das Gehör?', answersText: '* Kapselgehörschutz\n* Stöpsel\nSonnenbrille' })).data;
    assert.ok(q1.id && q2.id);
  });

  test('Pflicht für eine Abteilung: fällige Schulung entsteht sofort, Frist ab heute', async () => {
    const r = await trainer.post('/models/lms_requirement', { courseId: course.id, appliesTo: 'departments', departmentIds: [dep.id], intervalMonths: 12, firstDueDays: 30 });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const my = (await anna.get('/lms/my')).data;
    const open = my.open.find((o) => o.courseId === course.id);
    assert.ok(open, 'fällig');
    assert.equal(open.dueOn, day(30));
  });

  test('Kurs durcharbeiten: Lösungen bleiben verborgen; durchgefallen, wiederholt, bestanden → Nachweis mit Gültigkeit', async () => {
    // Antworten werden je Durchgang gemischt: per Text wählen
    const pick = (st, qid, texts) => {
      const q = st.lessons.flatMap((l) => l.questions).find((x) => x.id === qid);
      return texts.map((t) => q.answers.indexOf(t));
    };
    const aged = (id) => sqlq(`UPDATE lms_attempts SET started_at = now() - interval '1 hour' WHERE id = $1`, [id]);
    let s = (await anna.post('/lms/attempts', { courseId: course.id })).data;
    assert.equal(s.lessons.length, 2);
    const qs = s.lessons[1].questions;
    assert.deepEqual([...qs.find((q) => q.id === q1.id).answers].sort(), ['100', '70', '85']);
    assert.equal(qs.find((q) => q.id === q2.id).multiple, true);
    assert.ok(!JSON.stringify(s).includes('*'), 'keine Markierung der richtigen Antwort');
    assert.equal((await anna.post(`/lms/attempts/${s.attemptId}/finish`, { answers: {} })).status, 400, 'erst Lektionen');
    assert.equal((await anna.post(`/lms/attempts/${s.attemptId}/lessons/${s.lessons[0].id}`)).status, 201);
    // Kurs dauert 20 Minuten: Abschluss frühestens nach der Hälfte
    let early = await anna.post(`/lms/attempts/${s.attemptId}/finish`, { answers: {} });
    assert.equal(early.status, 400);
    assert.match(early.data.message, /mindestens 10 Minuten/);
    await aged(s.attemptId);
    let f = (await anna.post(`/lms/attempts/${s.attemptId}/finish`, { answers: { [q1.id]: pick(s, q1.id, ['85']), [q2.id]: pick(s, q2.id, ['Kapselgehörschutz']) } })).data;
    assert.equal(f.passed, false);
    assert.equal(f.score, 50);
    assert.equal(f.right, 1);
    assert.equal(f.total, 2);
    assert.deepEqual(f.details, [], 'keine Lösungen nach dem Durchfallen');
    assert.ok((await anna.get('/lms/my')).data.open.some((o) => o.courseId === course.id), 'noch offen');
    s = (await anna.post('/lms/attempts', { courseId: course.id })).data;
    assert.notEqual(s.attemptId, undefined);
    await anna.post(`/lms/attempts/${s.attemptId}/lessons/${s.lessons[0].id}`);
    await aged(s.attemptId);
    f = (await anna.post(`/lms/attempts/${s.attemptId}/finish`, { answers: { [q1.id]: pick(s, q1.id, ['85']), [q2.id]: pick(s, q2.id, ['Kapselgehörschutz', 'Stöpsel']) } })).data;
    assert.deepEqual(f.details.find((d) => d.questionId === q2.id).correctAnswers.length, 2, 'Lösungen nach dem Bestehen');
    assert.equal(f.passed, true);
    assert.equal(f.score, 100);
    const my = (await anna.get('/lms/my')).data;
    assert.ok(!my.open.some((o) => o.courseId === course.id), 'erledigt');
    const done = my.done.find((d) => d.courseId === course.id);
    const months = (new Date(done.validUntil) - new Date(done.completedOn)) / (30.4 * 86_400_000);
    assert.ok(months > 11.5 && months < 12.5, 'gültig 12 Monate (Intervall der Pflicht)');
    const tok = (await call(null, 'POST', '/auth/login', { login: 'anna@lms.example', password: 'lms-test-123' })).data.token;
    const pdf = await fetch(`${BASE}/lms/completions/${done.id}/certificate`, { headers: { authorization: `Bearer ${tok}` } });
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 4).toString(), '%PDF');
    // Ablauf naht → neue fällige Schulung zum Ablaufdatum
    await sqlq(`UPDATE lms_completions SET valid_until = $1 WHERE id = $2`, [day(20), done.id]);
    await sqlq('SELECT lms_sync()');
    const again = (await anna.get('/lms/my')).data.open.find((o) => o.courseId === course.id);
    assert.equal(again?.dueOn, day(20));
  });

  test('Pflicht über Funktion; externer Nachweis von Mitarbeitenden wird erst nach Prüfung gültig', async () => {
    const eh = (await trainer.get(`/models/employee_function?q=${encodeURIComponent('Ersthelfer')}`)).data.items[0];
    const fa = (await trainer.get(`/models/lms_course?q=${encodeURIComponent('Erste-Hilfe')}`)).data.items[0];
    assert.ok(eh && fa);
    assert.equal((await trainer.post('/models/lms_requirement', { courseId: fa.id, appliesTo: 'functions', functionIds: [eh.id], intervalMonths: 24, firstDueDays: 60 })).status, 201);
    assert.equal((await trainer.patch(`/models/employee_function/${eh.id}`, { employeeIds: [ben.id, annaEmp.id] })).status, 200);
    let a = (await trainer.get(`/models/lms_assignment?f.employeeId=${ben.id}&f.courseId=${fa.id}`)).data.items;
    assert.equal(a.length, 1);
    assert.equal(a[0].state, 'open');
    const up = await anna.post('/lms/my/external', { courseId: fa.id, completedOn: day(-3), validUntil: null, file: { name: 'bescheinigung.pdf', mimeType: 'application/pdf', data: Buffer.from('%PDF-1.4').toString('base64') } });
    assert.equal(up.status, 201, JSON.stringify(up.data));
    assert.ok((await anna.get('/lms/my')).data.open.some((o) => o.courseId === fa.id), 'bis zur Prüfung offen');
    const m1 = (await trainer.get('/lms/matrix')).data;
    assert.equal(m1.rows.find((r) => r.id === annaEmp.id).cells[fa.id].state, 'pending');
    assert.equal((await trainer.patch(`/models/lms_completion/${up.data.id}`, { verified: true })).status, 200);
    assert.ok(!(await anna.get('/lms/my')).data.open.some((o) => o.courseId === fa.id), 'erledigt nach Prüfung');
    // Ben ist überfällig → Meldung an die Schulungsverwaltung
    await sqlq(`UPDATE lms_assignments SET due_on = $1 WHERE employee_id = $2 AND course_id = $3 AND state = 'open'`, [day(-1), ben.id, fa.id]);
    await sqlq('SELECT lms_reminders()');
    const n = (await trainer.get('/notifications')).data.items;
    assert.ok(n.some((x) => x.title === 'Schulung überfällig: Erste-Hilfe-Fortbildung' && x.body.startsWith('Ben Ersthelfer')), JSON.stringify(n.slice(0, 3)));
    const m2 = (await trainer.get('/lms/matrix')).data;
    assert.equal(m2.rows.find((r) => r.id === ben.id).cells[fa.id].state, 'overdue');
    assert.equal(m2.rows.find((r) => r.id === annaEmp.id).cells[course.id].state, 'expiring');
    assert.equal((await anna.get('/lms/matrix')).status, 403);
  });

  test('Präsenz-Unterweisung: Fällige einladen, auf dem Tablet unterschreiben, abschließen → Nachweise nur für Unterschriebene', async () => {
    const uw = (await trainer.get(`/models/lms_course?q=${encodeURIComponent('Unterweisung Arbeitsschutz')}`)).data.items[0];
    assert.equal((await trainer.post('/models/lms_requirement', { courseId: uw.id, appliesTo: 'departments', departmentIds: [dep.id], intervalMonths: 12, firstDueDays: 14 })).status, 201);
    const s = (await trainer.post('/models/lms_session', { courseId: uw.id, startsAt: new Date().toISOString(), location: 'Pausenraum', trainer: 'Tina Trainerin', content: '<p>Gefährdungen im Lager</p>' })).data;
    assert.match(s.name, /^Unterweisung Arbeitsschutz /);
    assert.equal((await trainer.post(`/models/lms_session/${s.id}/actions/add_due`, {})).status, 200);
    await trainer.post('/models/lms_session_participant', { sessionId: s.id, employeeId: ben.id });
    const list = (await trainer.get(`/lms/sessions/${s.id}`)).data;
    const annaRow = list.participants.find((p) => p.employeeId === annaEmp.id);
    assert.ok(annaRow, 'Anna eingeladen (fällig)');
    assert.equal((await trainer.post(`/lms/sessions/${s.id}/sign`, { participantId: annaRow.id, signature: 'kaputt' })).status, 400);
    assert.equal((await trainer.post(`/lms/sessions/${s.id}/sign`, { participantId: annaRow.id, signature: PNG })).status, 201);
    assert.equal((await anna.get(`/lms/sessions/${s.id}`)).status, 403);
    const r = await trainer.post(`/models/lms_session/${s.id}/actions/close`, { requireSignature: true });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /^1 Nachweis\(e\) erstellt, \d+ nicht anwesend/);
    const my = (await anna.get('/lms/my')).data;
    assert.ok(my.done.some((d) => d.courseId === uw.id && d.method === 'presence'));
    assert.ok(!my.open.some((o) => o.courseId === uw.id));
    assert.equal((await trainer.post(`/lms/sessions/${s.id}/sign`, { participantId: annaRow.id, signature: PNG })).status, 409);
  });
});

describe('SCORM 1.2/2004: Paket einlesen, abgeschottet ausliefern, Stand speichern, Nachweis', () => {
  const { zipSync, strToU8 } = createRequire(import.meta.url)('fflate');
  const FIX = path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures', 'scorm-leiter');
  const fixture = (prefix = '') =>
    Object.fromEntries(['imsmanifest.xml', 'index.html', 'kurs.js', 'kurs.css'].map((f) => [prefix + f, new Uint8Array(readFileSync(path.join(FIX, f)))]));
  const zip = (files) => Buffer.from(zipSync(files));
  let trainerTok, learnerTok, learner, trainer, course, dep, emp;

  const raw = async (token, url, body, name = 'paket.zip', type = 'application/zip') => {
    const res = await fetch(BASE + url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': type, 'x-file-name': encodeURIComponent(name) }, body });
    return { status: res.status, data: await res.json() };
  };
  const tokenOf = async (l, p) => (await call(null, 'POST', '/auth/login', { login: l, password: p })).data.token;
  const run = (u, headers = {}) => fetch(`http://localhost:${PORT}${u}`, { headers });

  before(async () => {
    const roles = Object.fromEntries((await admin.get('/models/role?limit=100')).data.items.map((r) => [r.name, r.id]));
    dep = (await admin.post('/models/department', { name: 'Lager SCORM' })).data;
    const lu = (await admin.post('/models/user', { name: 'Sven Scorm', login: 'sven@scorm.example', password: 'scorm-test-1', companyId: 1, roleIds: [roles['Nur Lesen']] })).data;
    await admin.post('/models/user', { name: 'Paula Paket', login: 'paula@scorm.example', password: 'scorm-test-1', companyId: 1, roleIds: [roles['Schulungsverwaltung']] });
    emp = (await admin.post('/models/employee', { firstName: 'Sven', lastName: 'Scorm', departmentId: dep.id, userId: lu.id })).data;
    trainerTok = await tokenOf('paula@scorm.example', 'scorm-test-1');
    learnerTok = await tokenOf('sven@scorm.example', 'scorm-test-1');
    trainer = as(trainerTok);
    learner = as(learnerTok);
    course = (await trainer.post('/models/lms_course', { title: 'Leitern sicher benutzen', kind: 'scorm', passPercent: 80, validityMonths: 24 })).data;
    assert.ok(course.id && emp.id);
  });

  test('Upload: ohne Recht wird nichts eingelesen, höchstens ein Paket gleichzeitig (Audit S3)', async () => {
    // Upload mit großer angekündigter Länge, von dem nur der Anfang gesendet wird: kommt die Antwort trotzdem,
    // hat der Server den Rest gar nicht erst gelesen
    const partial = (token, total = 200 * 1024 * 1024) => {
      const req = httpModule.request({
        host: 'localhost', port: PORT, method: 'POST', path: `/api/lms/courses/${course.id}/scorm`,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/zip', 'content-length': total },
      });
      req.on('error', () => {});
      const response = new Promise((resolve) => req.on('response', (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      }));
      req.write(Buffer.alloc(64 * 1024));
      return { req, response };
    };
    const soon = (p) => Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error('keine Antwort – die Anfrage wird eingelesen')), 5000))]);
    const pause = () => new Promise((r) => setTimeout(r, 300));

    // ohne lms_course.write: sofort 403, nach 64 KB von angekündigten 200 MB
    const denied = partial(learnerTok);
    assert.equal((await soon(denied.response)).status, 403);
    denied.req.destroy();

    // ein Upload wird noch übertragen: ein zweiter wird sofort abgewiesen, ohne eingelesen zu werden
    const first = partial(trainerTok);
    await pause();
    const second = partial(trainerTok);
    assert.equal((await soon(second.response)).status, 429);
    second.req.destroy();
    first.req.destroy();
    // nach dem Abbruch ist der Platz wieder frei
    await pause();
    assert.equal((await raw(trainerTok, `/lms/courses/${course.id}/scorm`, Buffer.from('kein zip'))).status, 400);
    // fehlerhaft kodierter Dateiname: 400 (kein ZIP) statt Absturz
    const res = await fetch(`${BASE}/lms/courses/${course.id}/scorm`, { method: 'POST', headers: { authorization: `Bearer ${trainerTok}`, 'content-type': 'application/zip', 'x-file-name': '%E0%A4%A' }, body: Buffer.from('kein zip') });
    assert.equal(res.status, 400);
  });

  test('Paket prüfen: nur ZIP mit Manifest, keine Pfade nach außen, nur Schulungsverwaltung, nur SCORM-Kurse', async () => {
    assert.equal((await raw(learnerTok, `/lms/courses/${course.id}/scorm`, zip(fixture()))).status, 403);
    assert.equal((await raw(trainerTok, `/lms/courses/${course.id}/scorm`, Buffer.from('kein zip'))).status, 400);
    const noManifest = await raw(trainerTok, `/lms/courses/${course.id}/scorm`, zip({ 'index.html': strToU8('<p>x</p>') }));
    assert.equal(noManifest.status, 400);
    assert.match(noManifest.data.message, /imsmanifest/);
    const evil = await raw(trainerTok, `/lms/courses/${course.id}/scorm`, zip({ ...fixture(), '../boese.html': strToU8('<p>x</p>') }));
    assert.equal(evil.status, 400);
    assert.match(evil.data.message, /Pfad/);
    const missing = fixture();
    delete missing['index.html'];
    assert.match((await raw(trainerTok, `/lms/courses/${course.id}/scorm`, zip(missing))).data.message, /Startdatei/);
    const online = (await trainer.post('/models/lms_course', { title: 'Nur online', kind: 'online' })).data;
    assert.match((await raw(trainerTok, `/lms/courses/${online.id}/scorm`, zip(fixture()))).data.message, /SCORM-Paket/);
    // ohne Paket lässt sich der Kurs nicht starten
    assert.match((await learner.post('/lms/attempts', { courseId: course.id })).data.message, /kein SCORM-Paket/);
  });

  test('Kurs eines anderen Unternehmens: weder hochladen noch Vorschau (Audit S6)', async () => {
    const other = (await admin.get('/models/company?q=Zweite')).data.items[0];
    assert.ok(other, 'zweites Unternehmen aus „Mehrere Unternehmen“');
    const foreign = await admin.post('/models/lms_course', { title: 'Fremder SCORM-Kurs', kind: 'scorm', companyId: other.id });
    assert.equal(foreign.status, 201, JSON.stringify(foreign.data));
    assert.equal(foreign.data.companyId, other.id);
    assert.equal((await trainer.get(`/lms/courses/${foreign.data.id}/scorm`)).status, 404);
    assert.equal((await raw(trainerTok, `/lms/courses/${foreign.data.id}/scorm`, zip(fixture()))).status, 404);
    const c = new pg.Client(DB);
    await c.connect();
    const n = (await c.query('SELECT count(*)::int AS n FROM lms_scorm_packages WHERE course_id = $1', [foreign.data.id])).rows[0].n;
    await c.end();
    assert.equal(n, 0, 'nichts eingelesen');
  });

  test('Zip-Bombe (winziges Archiv, riesiger Inhalt) wird abgelehnt, ohne den Server zu blockieren', async () => {
    const bomb = zip({ ...fixture(), 'video.bin': new Uint8Array(80 * 1024 * 1024) });
    assert.ok(bomb.length < 1024 * 1024, `Testarchiv sollte klein sein, ist ${bomb.length}`);
    const t = Date.now();
    const r = await raw(trainerTok, `/lms/courses/${course.id}/scorm`, bomb);
    assert.equal(r.status, 400, JSON.stringify(r.data));
    assert.match(r.data.message, /Komprimierung/);
    assert.ok(Date.now() - t < 5000, 'wird abgelehnt, bevor entpackt wird');
    // der Server antwortet weiter
    assert.equal((await trainer.get(`/lms/courses/${course.id}/scorm`)).status, 200);
  });

  test('Zu große Einzeldatei wird vor dem Entpacken abgelehnt (Angabe aus dem Inhaltsverzeichnis)', async () => {
    const z = zip({ ...fixture(), 'video.mp4': [strToU8('kein echtes Video'), { level: 0 }] });
    // nur das Inhaltsverzeichnis behauptet 300 MB – gelesen wird die Datei gar nicht erst
    const sig = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
    let found = 0;
    for (let p = z.indexOf(sig); p >= 0; p = z.indexOf(sig, p + 4)) {
      if (z.toString('latin1', p + 46, p + 46 + z.readUInt16LE(p + 28)) !== 'video.mp4') continue;
      z.writeUInt32LE(300 * 1024 * 1024, p + 20);
      z.writeUInt32LE(300 * 1024 * 1024, p + 24);
      found++;
    }
    assert.equal(found, 1);
    const r = await raw(trainerTok, `/lms/courses/${course.id}/scorm`, z);
    assert.equal(r.status, 400, JSON.stringify(r.data));
    assert.match(r.data.message, /video\.mp4 ist zu groß \(höchstens 256 MB je Datei\)/);
  });

  test('SCORM 1.2 hochladen (Ordner im ZIP), Startdaten mit Name und Bestehensgrenze', async () => {
    const r = await raw(trainerTok, `/lms/courses/${course.id}/scorm`, zip(fixture('Leiter-Kurs/')), 'leiter.zip');
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.version, '1.2');
    assert.equal(r.data.fileCount, 4);
    assert.equal(r.data.scos.length, 1);
    assert.equal(r.data.scos[0].href, 'index.html');
    assert.equal(r.data.scos[0].masteryScore, 70);
    const req = await trainer.post('/models/lms_requirement', { courseId: course.id, appliesTo: 'departments', departmentIds: [dep.id], intervalMonths: 24, firstDueDays: 30 });
    assert.equal(req.status, 201);
    const s = (await learner.post('/lms/attempts', { courseId: course.id })).data;
    assert.equal(s.course.kind, 'scorm');
    const sess = (await learner.get(`/lms/attempts/${s.attemptId}/scorm`)).data;
    assert.equal(sess.version, '1.2');
    assert.equal(sess.scos[0].cmi['cmi.core.student_name'], 'Scorm, Sven');
    assert.equal(sess.scos[0].cmi['cmi.core.entry'], 'ab-initio');
    assert.equal(sess.scos[0].cmi['cmi.student_data.mastery_score'], '70');
    assert.match(sess.scos[0].url, /^\/api\/lms\/run\/a\d+-0-[0-9a-z]+-[A-Za-z0-9_-]{32}\/index\.html$/);
    // fremder Durchgang
    assert.equal((await trainer.get(`/lms/attempts/${s.attemptId}/scorm`)).status, 400, 'Paula ist kein Mitarbeiter');
  });

  test('Auslieferung: abgeschottet (CSP sandbox), Vermittler eingesetzt, Teilbereiche, Zeichen geprüft', async () => {
    const s = (await learner.post('/lms/attempts', { courseId: course.id })).data;
    const sess = (await learner.get(`/lms/attempts/${s.attemptId}/scorm`)).data;
    const url = sess.scos[0].url;
    const page = await run(url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /^sandbox allow-scripts/);
    assert.ok(!/allow-same-origin/.test(page.headers.get('content-security-policy')));
    assert.equal(page.headers.get('access-control-allow-origin'), '*');
    const html = await page.text();
    const base = url.slice(0, url.lastIndexOf('/'));
    assert.ok(html.includes(`<head><script src="${base}/__kraken__/bridge.js"></script>`), html.slice(0, 200));
    const bridge = await (await run(`${base}/__kraken__/bridge.js`)).text();
    assert.match(bridge, /CrossFrameAPI/);
    assert.match(bridge, /"cmi\.core\.student_name":"Scorm, Sven"/);
    const css = await run(`${base}/kurs.css`);
    assert.match(css.headers.get('content-type'), /^text\/css/);
    const part = await run(`${base}/kurs.js`, { range: 'bytes=3-12' });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range').split('/')[0], 'bytes 3-12');
    assert.equal(await part.text(), readFileSync(path.join(FIX, 'kurs.js'), 'utf8').slice(3, 13));
    assert.equal((await run(`${base}/fehlt.js`)).status, 404);
    assert.equal((await run(`${base}/%2e%2e/%2e%2e/etc/passwd`)).status, 404);
    // Zeichen verändert → abgelehnt
    const forged = url.replace(/\/run\/a(\d+)-/, (_m, id) => `/run/a${Number(id) + 1}-`);
    assert.equal((await run(forged)).status, 403);
    // Vorschau der Schulungsverwaltung
    const pv = (await trainer.get(`/lms/courses/${course.id}/scorm`)).data.package;
    assert.equal(pv.scos[0].cmi['cmi.core.lesson_mode'], 'browse');
    assert.equal((await run(pv.scos[0].url)).status, 200);
  });

  test('Stand speichern und fortsetzen, durchgefallen → neuer Versuch, bestanden → Nachweis „SCORM“', async () => {
    let s = (await learner.post('/lms/attempts', { courseId: course.id })).data;
    const c = (body, final = false) => learner.post(`/lms/attempts/${s.attemptId}/scorm/sco1/commit${final ? '?final=true' : ''}`, body);
    let r = await c({ 'cmi.core.lesson_location': '2', 'cmi.core.lesson_status': 'incomplete', 'cmi.core.exit': 'suspend', 'cmi.suspend_data': 'seite=2', 'evil.key': 'x' });
    assert.equal(r.data.result, true);
    assert.equal(r.data.state, 'running');
    let sess = (await learner.get(`/lms/attempts/${s.attemptId}/scorm`)).data;
    assert.equal(sess.scos[0].cmi['cmi.core.entry'], 'resume');
    assert.equal(sess.scos[0].cmi['cmi.core.lesson_location'], '2');
    assert.equal(sess.scos[0].cmi['cmi.suspend_data'], 'seite=2');
    assert.equal(sess.scos[0].cmi['evil.key'], undefined);
    assert.equal(sess.scos[0].cmi['cmi.core.exit'], undefined, 'Sitzungswerte nicht zurückgeben');
    // „abgeschlossen“ mit zu wenig Punkten zählt nicht (Kurs: 80 %)
    r = await c({ 'cmi.core.lesson_status': 'completed', 'cmi.core.score.raw': '70' });
    assert.equal(r.data.state, 'running');
    r = await c({ 'cmi.core.lesson_status': 'failed', 'cmi.core.score.raw': '40' }, true);
    assert.equal(r.data.state, 'failed');
    assert.equal((await c({ 'cmi.core.lesson_status': 'passed' })).data.state, 'failed', 'beendeter Durchgang nimmt nichts mehr an');
    const again = (await learner.post('/lms/attempts', { courseId: course.id })).data;
    assert.notEqual(again.attemptId, s.attemptId);
    s = again;
    sess = (await learner.get(`/lms/attempts/${s.attemptId}/scorm`)).data;
    assert.equal(sess.scos[0].cmi['cmi.core.entry'], 'ab-initio');
    // nur eine POST-Anfrage „bestanden“, ohne den Kurs je geöffnet zu haben: zählt nicht (Issue #2)
    r = await c({ 'cmi.core.lesson_status': 'passed', 'cmi.core.score.raw': '9', 'cmi.core.score.max': '10', 'cmi.core.score.min': '0' });
    assert.equal(r.data.state, 'running');
    assert.match(r.data.hold, /nicht geöffnet/);
    assert.match((await learner.get(`/lms/attempts/${s.attemptId}/scorm`)).data.hold, /nicht geöffnet/);
    // Kurs geöffnet (Kraken liefert die Startseite aus), dann zählt es
    assert.equal((await run(sess.scos[0].url)).status, 200);
    r = await c({ 'cmi.core.lesson_status': 'passed', 'cmi.core.score.raw': '9', 'cmi.core.score.max': '10', 'cmi.core.score.min': '0' }, true);
    assert.equal(r.data.state, 'passed');
    assert.equal(r.data.score, 90);
    assert.ok(r.data.completionId);
    sess = (await learner.get(`/lms/attempts/${s.attemptId}/scorm`)).data;
    assert.equal(sess.completionId, r.data.completionId);
    const my = (await learner.get('/lms/my')).data;
    const done = my.done.find((d) => d.courseId === course.id);
    assert.equal(done.method, 'scorm');
    assert.equal(done.score, 90);
    assert.ok(!my.open.some((o) => o.courseId === course.id), 'Pflicht erfüllt');
    const pdf = await fetch(`${BASE}/lms/completions/${done.id}/certificate`, { headers: { authorization: `Bearer ${learnerTok}` } });
    assert.equal(pdf.status, 200);
  });

  test('Mindestdauer (Issue #2): zu schnell zählt nicht, Stand bleibt; nach Ablauf (auch über Unterbrechung) zählt es', async () => {
    await trainer.patch(`/models/lms_course/${course.id}`, { minMinutes: 20 });
    const s = (await learner.post('/lms/attempts', { courseId: course.id })).data;
    const sess = (await learner.get(`/lms/attempts/${s.attemptId}/scorm`)).data;
    assert.equal((await run(sess.scos[0].url)).status, 200);
    const passed = { 'cmi.core.lesson_status': 'passed', 'cmi.core.score.raw': '95' };
    let r = await learner.post(`/lms/attempts/${s.attemptId}/scorm/sco1/commit?final=true`, passed);
    assert.equal(r.data.state, 'running', 'nach wenigen Sekunden: nicht bestanden, aber auch nicht durchgefallen');
    assert.match(r.data.hold, /mindestens 20 Minuten angelegt – der Abschluss zählt erst in 20 Minuten/);
    assert.equal(r.data.completionId, null);
    // Unterbrechung: der Durchgang lief (Serveruhr) schon 25 Minuten – beim Fortsetzen zählt der gespeicherte Stand
    const c = new pg.Client(DB);
    await c.connect();
    await c.query(`UPDATE lms_attempts SET started_at = now() - interval '25 minutes' WHERE id = $1`, [s.attemptId]);
    await c.end();
    assert.equal((await learner.get(`/lms/attempts/${s.attemptId}/scorm`)).data.hold, null);
    r = await learner.post(`/lms/attempts/${s.attemptId}/scorm/sco1/commit`, passed);
    assert.equal(r.data.state, 'passed');
    assert.ok(r.data.completionId);
    // ohne Mindestdauer wie bisher (nur „Inhalt geöffnet“ nötig)
    await trainer.patch(`/models/lms_course/${course.id}`, { minMinutes: null });
    const s2 = (await learner.post('/lms/attempts', { courseId: course.id })).data;
    const sess2 = (await learner.get(`/lms/attempts/${s2.attemptId}/scorm`)).data;
    await run(sess2.scos[0].url);
    assert.equal((await learner.post(`/lms/attempts/${s2.attemptId}/scorm/sco1/commit`, passed)).data.state, 'passed');
    assert.equal((await trainer.patch(`/models/lms_course/${course.id}`, { minMinutes: 0 })).status, 400, 'Mindestdauer ab 1 Minute');
  });

  test('SCORM 2004 mit zwei Lerneinheiten und Parametern; neues Paket ersetzt laufende Durchgänge', async () => {
    const c2 = (await trainer.post('/models/lms_course', { title: 'Brandschutz 2004', kind: 'scorm', passPercent: 80 })).data;
    const manifest = `<?xml version="1.0"?>
<manifest identifier="m" xmlns="http://www.imsglobal.org/xsd/imscp_v1p1" xmlns:adlcp="http://www.adlnet.org/xsd/adlcp_v1p3" xmlns:imsss="http://www.imsglobal.org/xsd/imsss">
  <metadata><schema>ADL SCORM</schema><schemaversion>2004 4th Edition</schemaversion></metadata>
  <organizations default="o"><organization identifier="o"><title>Brandschutz</title>
    <item identifier="teil1" identifierref="r1" parameters="?v=2004"><title>Teil 1: Brände verhüten</title>
      <imsss:sequencing><imsss:objectives><imsss:primaryObjective objectiveID="p" satisfiedByMeasure="true"><imsss:minNormalizedMeasure>0.75</imsss:minNormalizedMeasure></imsss:primaryObjective></imsss:objectives></imsss:sequencing>
    </item>
    <item identifier="teil2" identifierref="r2"><title>Teil 2: Feuerlöscher</title><adlcp:dataFromLMS>modus=kurz</adlcp:dataFromLMS></item>
  </organization></organizations>
  <resources>
    <resource identifier="r1" type="webcontent" adlcp:scormType="sco" href="index.html"><file href="index.html"/></resource>
    <resource identifier="r2" type="webcontent" adlcp:scormType="sco" xml:base="teil2/" href="start.html"><file href="start.html"/></resource>
    <resource identifier="shared" type="webcontent" adlcp:scormType="asset"><file href="kurs.css"/></resource>
  </resources>
</manifest>`;
    const files = { ...fixture(), 'imsmanifest.xml': strToU8(manifest), 'teil2/start.html': strToU8('<html><body>Teil 2</body></html>') };
    let r = await raw(trainerTok, `/lms/courses/${c2.id}/scorm`, zip(files));
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.version, '2004');
    assert.deepEqual(r.data.scos.map((x) => x.href), ['index.html?v=2004', 'teil2/start.html']);
    assert.equal(r.data.scos[0].masteryScore, 75);
    const s = (await learner.post('/lms/attempts', { courseId: c2.id })).data;
    let sess = (await learner.get(`/lms/attempts/${s.attemptId}/scorm`)).data;
    assert.equal(sess.scos[0].cmi['cmi.learner_name'], 'Scorm, Sven');
    assert.equal(sess.scos[0].cmi['cmi.scaled_passing_score'], '0.75');
    assert.equal(sess.scos[1].cmi['cmi.launch_data'], 'modus=kurz');
    // Startseite mit Parameter wird gefunden (Parameter gehören nicht zum Dateinamen)
    assert.equal((await run(sess.scos[0].url)).status, 200);
    assert.match(await (await run(sess.scos[1].url)).text(), /__kraken__\/bridge\.js"><\/script><body>|<html><script/);
    const c = (sco, body, final = false) => learner.post(`/lms/attempts/${s.attemptId}/scorm/${sco}/commit${final ? '?final=true' : ''}`, body);
    assert.equal((await c('fremd', { 'cmi.completion_status': 'completed' })).status, 400);
    r = await c('teil1', { 'cmi.completion_status': 'completed', 'cmi.success_status': 'passed', 'cmi.score.scaled': '0.8' }, true);
    assert.equal(r.data.state, 'running', 'Teil 2 fehlt noch');
    r = await c('teil2', { 'cmi.completion_status': 'completed' }, true);
    assert.equal(r.data.state, 'passed');
    assert.equal(r.data.score, 80);
    // neues Paket: laufende Durchgänge anderer Kurse unberührt, eigene ersetzt
    const s3 = (await learner.post('/lms/attempts', { courseId: c2.id })).data;
    assert.notEqual(s3.attemptId, s.attemptId);
    r = await raw(trainerTok, `/lms/courses/${c2.id}/scorm`, zip(files));
    assert.equal(r.status, 201);
    const old = (await learner.get(`/lms/attempts/${s3.attemptId}/scorm`)).data;
    assert.equal(old.state, 'replaced');
    const s4 = (await learner.post('/lms/attempts', { courseId: c2.id })).data;
    assert.notEqual(s4.attemptId, s3.attemptId);
    const pv = (await trainer.get(`/lms/courses/${c2.id}/scorm`)).data.package;
    assert.equal(pv.id, r.data.id);
  });
});

describe('QM: Prozesslandkarte, Gefährdungsbeurteilung mit Maßnahmen nach STOP, Risikoübersicht', () => {
  let qmUser, worker, workerUser, proc, sub, doc, gb;
  const sqlq = async (text, params = []) => {
    const c = new pg.Client(DB);
    await c.connect();
    try {
      return (await c.query(text, params)).rows;
    } finally {
      await c.end();
    }
  };
  const day = (d = 0) => new Date(Date.now() + d * 86_400_000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });

  before(async () => {
    const roles = Object.fromEntries((await admin.get('/models/role?limit=100')).data.items.map((r) => [r.name, r.id]));
    await admin.post('/models/user', { name: 'Quentin QM', login: 'quentin@risk.example', password: 'risk-test-123', companyId: 1, roleIds: [roles['Qualitätsmanagement']] });
    workerUser = (await admin.post('/models/user', { name: 'Willi Werker', login: 'willi@risk.example', password: 'risk-test-123', companyId: 1, roleIds: [roles['Nur Lesen']] })).data;
    qmUser = await login('quentin@risk.example', 'risk-test-123');
    worker = await login('willi@risk.example', 'risk-test-123');
    assert.ok(workerUser.id);
  });

  test('Prozesse: Teilprozess übernimmt die Art, kein Kreis; Landkarte für alle mit gültigen Dokumenten', async () => {
    proc = (await qmUser.post('/models/qm_process', { name: 'Leistung erbringen', kind: 'core', sequence: 10, purpose: 'Auftrag ausführen' })).data;
    assert.ok(proc.id, JSON.stringify(proc));
    sub = (await qmUser.post('/models/qm_process', { name: 'Montage', kind: 'support', parentId: proc.id })).data;
    assert.equal(sub.kind, 'core', 'Art vom übergeordneten Prozess');
    const loop = await qmUser.patch(`/models/qm_process/${proc.id}`, { parentId: sub.id });
    assert.equal(loop.status, 400);
    assert.ok(loop.data.fields?.parentId);
    const types = (await admin.get('/models/qm_doc_type')).data.items;
    doc = (await qmUser.post('/models/qm_document', { typeId: types[0].id, title: 'Entwurf ohne Freigabe' })).data;
    await qmUser.patch(`/models/qm_process/${proc.id}`, { documentIds: [doc.id] });
    const map = (await worker.get('/qm/processes')).data;
    const p = map.processes.find((x) => x.id === proc.id);
    assert.ok(p, 'Mitarbeitende sehen die Landkarte');
    assert.deepEqual(p.children.map((c) => c.name), ['Montage']);
    assert.equal(p.documents, 0, 'Entwürfe zählen nicht');
    assert.equal(map.canEdit, false);
    const detail = (await worker.get(`/qm/processes/${proc.id}`)).data;
    assert.equal(detail.documents.length, 0);
    assert.deepEqual(detail.assessments, [], 'ohne Recht keine Beurteilungen');
    assert.equal((await worker.post('/models/qm_process', { name: 'x', kind: 'core' })).status, 403);
  });

  test('Gefährdungsbeurteilung: Nummer, Risiko berechnet, Restrisiko vollständig, In Kraft setzt die Wiedervorlage', async () => {
    gb = (await qmUser.post('/models/qm_assessment', { kind: 'hazard', title: 'Arbeiten auf Leitern', processId: proc.id, responsibleId: workerUser.id, reviewMonths: 12 })).data;
    assert.match(gb.number, /^GB-\d{3}$/);
    const ri = (await qmUser.post('/models/qm_assessment', { kind: 'risk', title: 'Risiken 2026' })).data;
    assert.match(ri.number, /^RI-\d{3}$/);
    assert.equal((await qmUser.patch(`/models/qm_assessment/${ri.id}`, { kind: 'hazard' })).status, 400);
    const bad = await qmUser.post('/models/qm_hazard', { assessmentId: gb.id, factor: 'mechanical', description: 'Absturz', probability: '3', severity: '4', residualProbability: '1' });
    assert.equal(bad.status, 400);
    assert.ok(bad.data.fields?.residualSeverity);
    const h = (await qmUser.post('/models/qm_hazard', { assessmentId: gb.id, factor: 'mechanical', description: 'Absturz von der Leiter', probability: '3', severity: '4', residualProbability: '1', residualSeverity: '4' })).data;
    assert.equal(h.risk, 12);
    assert.equal(h.residualRisk, 4);
    gb.hazard = h.id;
    // Restrisiko höher als vorher geht nicht (Issue #22)
    const worse = await qmUser.post('/models/qm_hazard', { assessmentId: gb.id, factor: 'mechanical', description: 'Stolpern', probability: '2', severity: '2', residualProbability: '3', residualSeverity: '2' });
    assert.equal(worse.status, 400, JSON.stringify(worse.data));
    assert.match(worse.data.message, /Restrisiko \(6\) ist höher als das Risiko vor den Maßnahmen \(4\)/);
    // hohe Gefährdung (12) ohne Maßnahme: nicht in Kraft setzen (Issue #22)
    let act = await qmUser.post(`/models/qm_assessment/${gb.id}/actions/activate`, {});
    assert.equal(act.status, 409, JSON.stringify(act.data));
    assert.match(act.data.message, /Hohe Gefährdungen ohne Maßnahme: Absturz von der Leiter/);
    assert.equal((await qmUser.post('/models/qm_measure', { hazardId: h.id, stop: 'O', description: 'Leitern nur zu zweit' })).status, 201);
    act = await qmUser.post(`/models/qm_assessment/${gb.id}/actions/activate`, {});
    assert.equal(act.status, 200, JSON.stringify(act.data));
    const g = (await qmUser.get(`/models/qm_assessment/${gb.id}`)).data;
    assert.equal(g.state, 'active');
    assert.equal(g.assessedOn, day());
    const next = new Date(`${day()}T12:00:00Z`);
    next.setUTCMonth(next.getUTCMonth() + 12);
    assert.equal(g.nextReview, next.toISOString().slice(0, 10));
  });

  test('Maßnahmen: Zuständige werden benachrichtigt und sehen nur ihre; umgesetzt → Wirksamkeitskontrolle; unwirksam braucht Grund', async () => {
    const m = (await qmUser.post('/models/qm_measure', { hazardId: gb.hazard, stop: 'T', description: 'Podestleiter statt Anlegeleiter', responsibleId: workerUser.id, dueOn: day(-2) })).data;
    const other = (await qmUser.post('/models/qm_measure', { hazardId: gb.hazard, stop: 'P', description: 'Unterweisung Leitern', dueOn: day(10) })).data;
    assert.ok(m.id && other.id);
    const notes = await sqlq(`SELECT title FROM notifications WHERE user_id = $1 AND title LIKE 'Maßnahme für Sie%'`, [workerUser.id]);
    assert.equal(notes.length, 1);
    const mine = (await worker.get('/models/qm_measure')).data.items.map((x) => x.id);
    assert.deepEqual(mine, [m.id], 'nur eigene Maßnahmen');
    assert.equal((await worker.get(`/models/qm_measure/${other.id}`)).status, 404);
    // täglicher Lauf: überfällig
    await sqlq('SELECT qm_risk_reminders()');
    assert.equal((await sqlq(`SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND title LIKE 'Maßnahme überfällig%'`, [workerUser.id]))[0].n, 1);
    await sqlq('SELECT qm_risk_reminders()');
    assert.equal((await sqlq(`SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND title LIKE 'Maßnahme überfällig%'`, [workerUser.id]))[0].n, 1, 'nur einmal');
    // Zuständiger erledigt selbst
    const done = await worker.post(`/models/qm_measure/${m.id}/actions/done`, {});
    assert.equal(done.status, 200, JSON.stringify(done.data));
    let r = (await worker.get(`/models/qm_measure/${m.id}`)).data;
    assert.equal(r.state, 'done');
    assert.equal(r.doneOn, day());
    assert.equal(r.checkOn, day(30));
    const noReason = await qmUser.post(`/models/qm_measure/${m.id}/actions/ineffective`, {});
    assert.equal(noReason.status, 400);
    r = (await qmUser.post(`/models/qm_measure/${m.id}/actions/ineffective`, { checkNote: 'Podestleiter passt nicht in den Transporter' })).data;
    const warn = await sqlq(`SELECT body FROM notifications WHERE user_id = $1 AND title LIKE 'Maßnahme wirkt nicht%'`, [workerUser.id]);
    assert.equal(warn.length, 1, 'Verantwortliche/r der Beurteilung erfährt es');
    assert.match(warn[0].body, /Transporter/);
    r = (await qmUser.get(`/models/qm_measure/${m.id}`)).data;
    assert.equal(r.checkedOn, day());
  });

  test('Risikoübersicht, Prozess zeigt Beurteilungen, PDF der Beurteilung', async () => {
    const o = (await qmUser.get('/qm/risks?kind=hazard')).data;
    assert.equal(o.before['34'] >= 1, true);
    assert.equal(o.after['14'] >= 1, true);
    const h = o.hazards.find((x) => x.id === gb.hazard);
    assert.equal(h.level, 'low');
    assert.ok(o.measures.some((m) => m.description === 'Unterweisung Leitern'));
    assert.equal((await worker.get('/qm/risks')).status, 403);
    const d = (await qmUser.get(`/qm/processes/${proc.id}`)).data;
    assert.equal(d.assessments[0].number, gb.number);
    assert.equal(d.assessments[0].maxRisk, 4, JSON.stringify(d.assessments));
    const pdf = await fetch(`${BASE}/qm/assessments/${gb.id}/pdf`, { headers: { authorization: `Bearer ${(await call(null, 'POST', '/auth/login', { login: 'quentin@risk.example', password: 'risk-test-123' })).data.token}` } });
    assert.equal(pdf.status, 200);
    const text = await pdfText(Buffer.from(await pdf.arrayBuffer()));
    assert.match(text, /Gefährdungsbeurteilung GB-\d{3}/);
    assert.match(text, /Podestleiter/);
  });
});

describe('Spesen: Verpflegung mit Kürzung, Auslöse, Fahrten, Belege; Prüfung durch Projektleitung oder Vorgesetzte', () => {
  let pgc, worker, chef, pl, hr, other, workerEmp, plEmp, project, tariff, tokens;
  const fileStatus = async (who, url) => (await fetch(BASE + url, { headers: { authorization: `Bearer ${tokens[who]}` } })).status;
  const berlin = (d) => d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  const ago = (n) => berlin(new Date(Date.now() - n * 86_400_000));
  const act = (who, id, key, body = {}) => who.post(`/models/expense/${id}/actions/${key}`, body);
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const meal = (w, day, extra = {}) => w.post('/expenses/self', { kind: 'meal', day, ...extra });

  before(async () => {
    pgc = new pg.Client(DB);
    await pgc.connect();
    const roles = (await admin.get('/models/role?limit=50')).data.items;
    const role = (n) => roles.find((r) => r.name === n).id;
    const mkUser = async (name, login, roleName) => (await admin.post('/models/user', { name, login, password: 'geheim-1234', companyId: 1, roleIds: [role(roleName)] })).data;
    const uChef = await mkUser('Sabine Chefin', 'sabine.spesen@example.com', 'Disposition');
    const uWorker = await mkUser('Mario Monteur', 'mario.spesen@example.com', 'Monteur');
    const uPl = await mkUser('Petra Projektleitung', 'petra.spesen@example.com', 'Disposition');
    const uHr = await mkUser('Hanna Personal', 'hanna.spesen@example.com', 'Personal');
    const uOther = await mkUser('Olaf Anderer', 'olaf.spesen@example.com', 'Monteur');
    const chefEmp = (await admin.post('/models/employee', { firstName: 'Sabine', lastName: 'Chefin', weeklyHours: '40', userId: uChef.id, entryDate: '2020-01-01' })).data;
    workerEmp = (await admin.post('/models/employee', { firstName: 'Mario', lastName: 'Monteur', weeklyHours: '40', userId: uWorker.id, managerId: chefEmp.id, entryDate: '2020-01-01' })).data;
    plEmp = (await admin.post('/models/employee', { firstName: 'Petra', lastName: 'Projektleitung', weeklyHours: '40', userId: uPl.id, entryDate: '2020-01-01' })).data;
    await admin.post('/models/employee', { firstName: 'Hanna', lastName: 'Personal', weeklyHours: '40', userId: uHr.id, entryDate: '2020-01-01' });
    await admin.post('/models/employee', { firstName: 'Olaf', lastName: 'Anderer', weeklyHours: '40', userId: uOther.id, entryDate: '2020-01-01' });
    project = (await admin.post('/models/project', { name: 'Spesen-Baustelle', code: 'SPB1', state: 'active', managerId: plEmp.id })).data;
    tokens = {};
    for (const l of ['mario', 'sabine', 'petra', 'hanna', 'olaf']) tokens[l] = (await call(null, 'POST', '/auth/login', { login: `${l}.spesen@example.com`, password: 'geheim-1234' })).data.token;
    worker = await login('mario.spesen@example.com', 'geheim-1234');
    chef = await login('sabine.spesen@example.com', 'geheim-1234');
    pl = await login('petra.spesen@example.com', 'geheim-1234');
    hr = await login('hanna.spesen@example.com', 'geheim-1234');
    other = await login('olaf.spesen@example.com', 'geheim-1234');
    tariff = (await admin.post('/models/expense_rate', { name: 'Auslöse Montage', code: 'ausloese_mon', kind: 'tariff', unit: 'day', amount: '38.50', taxfreeAmount: '28', validFrom: '2020-01-01', wageType: '2350', wageTypeTaxable: '2351' })).data;
  });
  after(() => pgc.end());

  test('Sätze sind vorbelegt (14 / 28 / 14 €, 0,30 €/km)', async () => {
    const me = await worker.get('/expenses/self');
    assert.equal(me.status, 200, JSON.stringify(me.data));
    assert.deepEqual(me.data.rates, { meal8h: 14, meal24h: 28, mealTravel: 14, mileage: 0.3 });
    assert.ok(me.data.tariffs.some((t) => t.name === 'Auslöse Montage' && t.amount === 38.5));
  });

  test('Verpflegung: mehr als 8 Stunden = 14 €, gestellte Mahlzeiten kürzen um 20 % / 40 % der 24-Stunden-Pauschale', async () => {
    const a = await meal(worker, ago(20), { trip: 'day', timeFrom: '06:30', timeTo: '16:00' });
    assert.equal(a.status, 201, JSON.stringify(a.data));
    assert.equal(a.data.amount, 14);
    assert.equal(a.data.state, 'submitted');
    const rec = (await admin.get(`/models/expense/${a.data.id}`)).data;
    assert.equal(Number(rec.hours), 9.5);
    assert.equal(rec.name, `Verpflegung ${ago(20).split('-').reverse().join('.')}`);
    // Frühstück gestellt: 14 − 5,60
    const b = await meal(worker, ago(21), { trip: 'day', timeFrom: '06:00', timeTo: '16:00', breakfast: true });
    assert.equal(b.data.amount, 8.4);
    // ganzer Tag 28 €; Mittag + Abend gestellt: 28 − 22,40
    const c = await meal(worker, ago(22), { trip: 'full', lunch: true, dinner: true });
    assert.equal(c.data.amount, 5.6);
    assert.equal((await meal(worker, ago(23), { trip: 'full' })).data.amount, 28);
    // An-/Abreisetag 14 €, nie unter 0 €
    assert.equal((await meal(worker, ago(24), { trip: 'arrival' })).data.amount, 14);
    assert.equal((await meal(worker, ago(25), { trip: 'departure', breakfast: true, lunch: true, dinner: true })).data.amount, 0);
  });

  test('Verpflegung: höchstens 8 Stunden, Rückkehr vor Abfahrt, Zukunft, doppelter Tag, Abwesenheit werden abgelehnt', async () => {
    const short = await meal(worker, ago(30), { trip: 'day', timeFrom: '07:00', timeTo: '15:00' });
    assert.equal(short.status, 400);
    assert.match(short.data.message, /höchstens 8 Stunden/);
    // über Mitternacht ist erlaubt (Logikprüfung 17), 24 Stunden und mehr sind keine eintägige Reise
    assert.equal((await meal(worker, ago(30), { trip: 'day', timeFrom: '07:00', timeTo: '07:00' })).status, 400);
    assert.equal((await meal(worker, ago(30), { trip: 'day', timeFrom: '7:00', timeTo: '17:00' })).status, 400, 'HH:MM');
    assert.equal((await meal(worker, ago(30), { trip: 'day', timeFrom: '07:00' })).status, 400);
    const future = await meal(worker, berlin(new Date(Date.now() + 3 * 86_400_000)), { trip: 'full' });
    assert.equal(future.status, 400);
    assert.match(future.data.message, /Zukunft/);
    const dup = await meal(worker, ago(20), { trip: 'full' });
    assert.equal(dup.status, 409);
    assert.match(dup.data.message, /schon eine Verpflegungspauschale/);
    // genehmigte Abwesenheit
    const lt = (await admin.get('/models/leave_type?limit=50')).data.items.find((t) => t.kind === 'sick');
    let sickDay = ago(40);
    for (let i = 40; i < 60; i++) {
      sickDay = ago(i);
      if ((await pgc.query('SELECT kraken_is_workday($1, $2::date) AS w', [workerEmp.id, sickDay])).rows[0].w) break;
    }
    const lv = await admin.post('/models/leave', { employeeId: workerEmp.id, typeId: lt.id, dateFrom: sickDay, dateTo: sickDay });
    assert.equal(lv.status, 201, JSON.stringify(lv.data));
    const abs = await meal(worker, sickDay, { trip: 'full' });
    assert.equal(abs.status, 409);
    assert.match(abs.data.message, /Abwesenheit/);
  });

  test('Fahrten: Kilometer × Satz; Start und Ziel Pflicht', async () => {
    const f = await worker.post('/expenses/self', { kind: 'mileage', day: ago(5), quantity: 48.5, fromPlace: 'Lager Essen', toPlace: 'Baustelle Bochum' });
    assert.equal(f.status, 201, JSON.stringify(f.data));
    assert.equal(f.data.amount, 14.55);
    assert.equal((await worker.post('/expenses/self', { kind: 'mileage', day: ago(5), quantity: 10, fromPlace: 'A' })).status, 400);
    assert.equal((await worker.post('/expenses/self', { kind: 'mileage', day: ago(5), quantity: 0.01 + 6000, fromPlace: 'A', toPlace: 'B' })).status, 400);
  });

  test('Auslöse nach Tarif: Tage × Satz, davon steuerfrei', async () => {
    const t = await worker.post('/expenses/self', { kind: 'tariff', day: ago(6), rateId: tariff.id, quantity: 2 });
    assert.equal(t.status, 201, JSON.stringify(t.data));
    assert.equal(t.data.amount, 77);
    const rec = (await admin.get(`/models/expense/${t.data.id}`)).data;
    assert.equal(Number(rec.taxfreeAmount), 56);
    assert.equal((await worker.post('/expenses/self', { kind: 'tariff', day: ago(6), quantity: 1 })).status, 400, 'ohne Satz');
  });

  test('Belege: ohne Foto kein Einreichen, mit Foto zur Prüfung; Entwurf bleibt nicht liegen', async () => {
    const before = (await worker.get('/expenses/self')).data.entries.length;
    const no = await worker.post('/expenses/self', { kind: 'receipt', day: ago(3), category: 'fuel', receiptAmount: 85.4, merchant: 'Aral' });
    assert.equal(no.status, 400);
    assert.match(no.data.message, /Foto oder die Datei des Belegs/);
    assert.equal((await worker.get('/expenses/self')).data.entries.length, before, 'kein Rest-Entwurf');
    const ok = await worker.post('/expenses/self', { kind: 'receipt', day: ago(3), category: 'purchase', receiptAmount: 23.99, merchant: 'Baumarkt', description: 'Schrauben', projectId: project.id, files: [{ name: 'bon.png', mimeType: 'image/png', data: PNG }] });
    assert.equal(ok.status, 201, JSON.stringify(ok.data));
    assert.equal(ok.data.amount, 23.99);
    assert.match(ok.data.message, /Einkauf für die Firma/);
  });

  test('Prüfung: Projektleitung vor Vorgesetzten; nur die Prüfenden (oder Personal) entscheiden, nie man selbst', async () => {
    const mine = (await worker.get('/expenses/self')).data.entries;
    const receipt = mine.find((e) => e.kind === 'receipt');
    const noProject = mine.find((e) => e.kind === 'mileage');
    assert.equal((await admin.get(`/models/expense/${receipt.id}`)).data.approverId, (await admin.get(`/models/employee/${plEmp.id}`)).data.userId, 'Projektleitung');
    assert.equal((await admin.get(`/models/expense/${noProject.id}`)).data.approverId, (await admin.get(`/models/user?q=sabine.spesen`)).data.items[0].id, 'ohne Projekt die Vorgesetzte');
    // Liste der Projektleitung: nur ihre Projekte, mit Beleg
    const list = (await pl.get('/expenses/approvals')).data;
    assert.deepEqual(list.map((e) => e.id), [receipt.id]);
    assert.equal(list[0].files.length, 1);
    assert.equal(list[0].employeeName, 'Mario Monteur');
    assert.ok(!(await chef.get('/expenses/approvals')).data.some((e) => e.id === receipt.id));
    // Beleg ansehen: Prüfende und der Einreicher, sonst niemand
    const fileUrl = `/expenses/files/${list[0].files[0].id}`;
    assert.equal(await fileStatus('petra', `${fileUrl}`), 200);
    assert.equal(await fileStatus('mario', fileUrl), 200);
    assert.equal(await fileStatus('olaf', fileUrl), 403);
    assert.equal(await fileStatus('sabine', fileUrl), 403);
    // Entscheiden
    assert.equal((await worker.post(`/expenses/approvals/${receipt.id}`, { decision: 'approve' })).status, 403, 'nicht selbst');
    assert.equal((await chef.post(`/expenses/approvals/${receipt.id}`, { decision: 'approve' })).status, 403, 'falsche Prüferin');
    assert.equal((await pl.post(`/expenses/approvals/${receipt.id}`, { decision: 'reject' })).status, 400, 'Ablehnen nur mit Grund');
    assert.equal((await pl.post(`/expenses/approvals/${receipt.id}`, { decision: 'approve' })).status, 200);
    const rec = (await admin.get(`/models/expense/${receipt.id}`)).data;
    assert.equal(rec.state, 'approved');
    assert.ok(rec.decidedAt);
    // Personal darf alles prüfen
    assert.equal((await hr.post(`/expenses/approvals/${noProject.id}`, { decision: 'reject', reason: 'Bitte Strecke erklären' })).status, 200);
    const back = (await worker.get('/expenses/self')).data.entries.find((e) => e.id === noProject.id);
    assert.deepEqual([back.state, back.rejectReason], ['rejected', 'Bitte Strecke erklären']);
    // Die Benachrichtigung ging an Mario
    const { rows } = await pgc.query(`SELECT title FROM notifications n JOIN users u ON u.id = n.user_id WHERE u.login = 'mario.spesen@example.com' AND n.topic = 'expense' ORDER BY n.id`);
    assert.deepEqual(rows.map((r) => r.title), ['Spesen genehmigt', 'Spesen abgelehnt']);
  });

  test('Nach dem Einreichen unveränderlich; zurückziehen, ändern, neu einreichen; Löschen nur im Entwurf', async () => {
    const mine = (await worker.get('/expenses/self')).data.entries;
    const rej = mine.find((e) => e.state === 'rejected');
    // abgelehnt: erst zurückziehen
    assert.equal((await admin.patch(`/models/expense/${rej.id}`, { quantity: '12' })).status, 409);
    assert.equal((await worker.post(`/expenses/self/${rej.id}/withdraw`)).status, 200);
    assert.equal((await admin.patch(`/models/expense/${rej.id}`, { quantity: '52', description: 'Umweg wegen Sperrung' })).status, 200);
    const re = await worker.post(`/expenses/self/${rej.id}/submit`);
    assert.equal(re.status, 200, JSON.stringify(re.data));
    const after = (await admin.get(`/models/expense/${rej.id}`)).data;
    assert.equal(after.state, 'submitted');
    assert.equal(Number(after.amount), 15.6);
    assert.equal(after.rejectReason, null);
    // eingereichte lassen sich nicht löschen, Entwürfe schon
    assert.equal((await worker.del(`/expenses/self/${rej.id}`)).status, 409);
    const draft = await worker.post('/expenses/self', { kind: 'mileage', day: ago(4), quantity: 5, fromPlace: 'A', toPlace: 'B', submit: false });
    assert.equal(draft.data.state, 'draft');
    assert.equal((await worker.del(`/expenses/self/${draft.data.id}`)).status, 200);
    // fremde Einträge sind tabu
    assert.equal((await other.post(`/expenses/self/${rej.id}/withdraw`)).status, 404);
  });

  test('Lohnexport: genehmigte Spesen je Lohnart (steuerfrei und Rest getrennt), einmalig, danach gesperrt', async () => {
    const listAct = (body) => admin.post('/models/payroll_export/list-actions/lodas', body);
    await admin.patch('/models/company/1', { datevConsultantNumber: '1234567', datevClientNumber: '12345' });
    await admin.patch(`/models/employee/${workerEmp.id}`, { personnelNumber: '4801' });
    // Personal prüft alles, was noch offen ist
    for (const e of (await hr.get('/expenses/approvals')).data) assert.equal((await hr.post(`/expenses/approvals/${e.id}`, { decision: 'approve' })).status, 200);
    const month = `${ago(0).slice(0, 7)}-15`;
    const rates = (await admin.get('/models/expense_rate?limit=50')).data.items;
    const wt = { meal_8h: '2300', meal_24h: '2300', meal_travel: '2300', mileage_car: '2310', receipt: '2320' };
    for (const r of rates.filter((x) => wt[x.code])) assert.equal((await admin.patch(`/models/expense_rate/${r.id}`, { wageType: wt[r.code] })).status, 200);
    const r = await listAct({ month });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const text = new TextDecoder('windows-1252').decode(Buffer.from(r.data.file.base64, 'base64'));
    const mine = text.split('\r\n').filter((l) => /^21;\d\d\.\d\d\.\d{4};4801;/.test(l)).map((l) => l.replace(/^21;[\d.]+;4801;/, ''));
    // Verpflegung 14 + 8,40 + 5,60 + 28 + 14 + 0; Fahrt 52 km × 0,30; Auslöse 2 Tage: 56 steuerfrei + 21 Rest; Beleg 23,99
    assert.deepEqual(mine.sort(), ['15,60;02;2310;', '21,00;02;2351;', '23,99;02;2320;', '56,00;02;2350;', '70,00;02;2300;']);
    assert.match(text, /\* \d+ Mitarbeiter, Spesen 186,59 EUR \(9 Einträge\)/);
    const rec = (await admin.get('/models/payroll_export?limit=1')).data.items[0];
    assert.deepEqual([Number(rec.expenseAmount), rec.expenseLines], [186.59, 5]);
    // übergeben = gesperrt, kein zweites Mal
    const states = (await pgc.query(`SELECT count(*) FILTER (WHERE exported_in IS NOT NULL)::int AS exported, count(*) FILTER (WHERE state = 'approved' AND exported_in IS NULL)::int AS open FROM expenses WHERE employee_id = $1`, [workerEmp.id])).rows[0];
    assert.deepEqual(states, { exported: 9, open: 0 });
    const again = await listAct({ month });
    const again2 = again.status === 200 ? new TextDecoder('windows-1252').decode(Buffer.from(again.data.file.base64, 'base64')) : '';
    assert.doesNotMatch(again2, /;4801;/, 'nichts mehr zu übergeben');
    const mario = (await worker.get('/expenses/self')).data.entries.find((e) => e.kind === 'tariff');
    assert.equal(mario.exported, true);
    assert.equal((await worker.post(`/expenses/self/${mario.id}/withdraw`)).status, 409);
  });

  test('Spesenabrechnung als PDF: eigene, fremde nur mit Recht', async () => {
    const get = async (who, qs) => {
      const res = await fetch(`${BASE}/expenses/statement?${qs}`, { headers: { authorization: `Bearer ${tokens[who]}` } });
      return { status: res.status, type: res.headers.get('content-type'), buf: Buffer.from(await res.arrayBuffer()) };
    };
    const month = ago(3).slice(0, 7);
    const own = await get('mario', `month=${month}`);
    assert.equal(own.status, 200);
    assert.equal(own.type, 'application/pdf');
    const text = await pdfText(own.buf);
    assert.match(text, /Spesenabrechnung/);
    assert.match(text, /Mario Monteur/);
    assert.match(text, /Einkauf für die Firma/);
    assert.match(text, /Genehmigt/);
    assert.equal((await get('olaf', `month=${month}&employeeId=${workerEmp.id}`)).status, 403);
    assert.equal((await get('hanna', `month=${month}&employeeId=${workerEmp.id}`)).status, 200);
    assert.equal((await get('mario', 'month=abc')).status, 400);
  });

  test('Erinnerungen: nicht eingereichte und lange ungeprüfte Spesen, je Person eine Sammelmeldung pro Woche', async () => {
    const titles = async (login) => (await pgc.query(`SELECT title FROM notifications n JOIN users u ON u.id = n.user_id WHERE u.login = $1 AND n.topic = 'expense' AND n.title ~ '(nicht eingereicht|Prüfung)' ORDER BY n.id`, [login])).rows.map((r) => r.title);
    const mk = async (day, submit) => (await meal(worker, day, { trip: 'day', timeFrom: '06:00', timeTo: '16:00', submit })).data;
    const old1 = await mk(ago(70), false), old2 = await mk(ago(71), false), fresh = await mk(ago(0), false);
    const sub = await mk(ago(72), true);
    const before = (await titles('mario.spesen@example.com')).length;
    await pgc.query('SELECT expense_remind()');
    const mario = await titles('mario.spesen@example.com');
    assert.equal(mario.length, before + 1);
    assert.match(mario.at(-1), /Spesenpositionen sind noch nicht eingereicht|Spesenposition ist noch nicht eingereicht/);
    const chefMsgs = await titles('sabine.spesen@example.com');
    assert.ok(chefMsgs.some((t) => /warte(n|t) auf Prüfung/.test(t)), JSON.stringify(chefMsgs));
    // sofort nochmal: keine Doppelmeldung
    await pgc.query('SELECT expense_remind()');
    assert.equal((await titles('mario.spesen@example.com')).length, before + 1);
    // nach einer Woche wieder
    await pgc.query(`UPDATE expense_reminders SET sent_on = sent_on - 8`);
    await pgc.query('SELECT expense_remind()');
    assert.equal((await titles('mario.spesen@example.com')).length, before + 2);
    for (const e of [old1, old2, fresh]) await pgc.query(`UPDATE expenses SET state = 'cancelled' WHERE id = $1`, [e.id]);
  });

  test('Dienstreise: Verpflegung je Tag, Hotel mit Beleg (Frühstück kürzt), Fahrkarte, Einreichen und Prüfen als Ganzes', async () => {
    const png = [{ name: 'rechnung.png', mimeType: 'image/png', data: PNG }];
    const mk = (body) => worker.post('/expenses/trips', body);
    const t1 = await mk({ name: 'Montage Hamburg', destination: 'Hamburg', startDay: ago(122), endDay: ago(120), lodging: { mode: 'receipt', amount: 150, hotel: 'Hotel Nord', breakfastIncluded: true }, files: png });
    assert.equal(t1.status, 201, JSON.stringify(t1.data));
    // Anreise 14 + Tag 2 ganztägig 28 − Frühstück 5,60 + Abreise 14 − Frühstück 5,60 = 44,80; Hotel 150
    assert.deepEqual([t1.data.entries, t1.data.amount], [4, 194.8]);
    const ticket = await worker.post('/expenses/self', { kind: 'receipt', category: 'train', day: ago(121), receiptAmount: 59.9, merchant: 'Bahn', tripId: t1.data.id, files: png, submit: false });
    assert.equal(ticket.status, 201, JSON.stringify(ticket.data));
    // fremde Reise tabu
    assert.equal((await other.post(`/expenses/trips/${t1.data.id}/submit`)).status, 404);
    assert.equal((await other.post('/expenses/self', { kind: 'receipt', category: 'taxi', day: ago(121), receiptAmount: 10, tripId: t1.data.id, files: png })).status, 404);
    const sub = await worker.post(`/expenses/trips/${t1.data.id}/submit`);
    assert.equal(sub.status, 200, JSON.stringify(sub.data));
    const rows = (await pgc.query(`SELECT kind, state, amount::float AS amount, breakfast FROM expenses WHERE trip_id = $1 ORDER BY id`, [t1.data.id])).rows;
    assert.deepEqual(rows.map((r) => r.state), Array(5).fill('submitted'));
    assert.deepEqual(rows.filter((r) => r.kind === 'meal').map((r) => r.amount), [14, 22.4, 8.4]);
    assert.equal(rows.find((r) => r.kind === 'lodging').amount, 150);
    // Prüfung als Ganzes
    const pend = (await chef.get('/expenses/approvals')).data.filter((e) => e.tripId === t1.data.id);
    assert.equal(pend.length, 5);
    assert.equal(pend[0].tripName, 'Montage Hamburg');
    assert.equal((await other.post(`/expenses/approvals/trip/${t1.data.id}`, { decision: 'approve' })).status, 403);
    assert.equal((await chef.post(`/expenses/approvals/trip/${t1.data.id}`, { decision: 'reject' })).status, 400);
    assert.equal((await chef.post(`/expenses/approvals/trip/${t1.data.id}`, { decision: 'approve' })).status, 200);
    assert.deepEqual((await pgc.query(`SELECT DISTINCT state FROM expenses WHERE trip_id = $1`, [t1.data.id])).rows, [{ state: 'approved' }]);
    // Hotelrechnung ohne Datei: nichts wird eingereicht
    const t2 = await mk({ name: 'Ohne Beleg', startDay: ago(130), endDay: ago(129), lodging: { mode: 'receipt', amount: 90 } });
    assert.equal(t2.status, 201, JSON.stringify(t2.data));
    const miss = await worker.post(`/expenses/trips/${t2.data.id}/submit`);
    assert.equal(miss.status, 400);
    assert.match(miss.data.message, /Beleg/);
    assert.deepEqual((await pgc.query(`SELECT DISTINCT state FROM expenses WHERE trip_id = $1`, [t2.data.id])).rows, [{ state: 'draft' }]);
    assert.equal((await worker.del(`/expenses/trips/${t2.data.id}`)).status, 200);
    assert.equal((await pgc.query(`SELECT 1 FROM expenses WHERE trip_id = $1`, [t2.data.id])).rowCount, 0);
    // Pauschale: 2 Nächte × 20 €; von der Firma gebucht: nichts zu erstatten, kein Beleg nötig
    const t3 = await mk({ name: 'Pauschale', startDay: ago(140), endDay: ago(138), lodging: { mode: 'flat' } });
    assert.deepEqual([t3.data.entries, t3.data.amount], [4, 96]); // 14 + 28 + 14 + 40
    const t4 = await mk({ name: 'Einkauf hat Hotel gebucht', startDay: ago(150), endDay: ago(149), lodging: { mode: 'company', hotel: 'Hotel Süd', breakfastIncluded: true } });
    assert.deepEqual([t4.data.entries, t4.data.amount], [3, 22.4]); // 14 + (14 − 5,60) + 0
    assert.equal((await worker.post(`/expenses/trips/${t4.data.id}/submit`)).status, 200);
    assert.equal((await worker.post(`/expenses/trips/${t4.data.id}/withdraw`)).status, 200);
    // zu lang, Ende vor Beginn, Zukunft, eintägig braucht Zeiten und mehr als 8 Stunden
    assert.equal((await mk({ name: 'x', startDay: ago(200), endDay: ago(100) })).status, 400);
    assert.equal((await mk({ name: 'x', startDay: ago(5), endDay: ago(7) })).status, 400);
    assert.equal((await mk({ name: 'x', startDay: ago(5), endDay: berlin(new Date(Date.now() + 3 * 86_400_000)) })).status, 400);
    assert.equal((await mk({ name: 'x', startDay: ago(160), endDay: ago(160), timeFrom: '08:00', timeTo: '12:00' })).status, 400);
    assert.equal((await mk({ name: 'Tagesfahrt', startDay: ago(160), endDay: ago(160), timeFrom: '06:00', timeTo: '17:30' })).data.amount, 14);
    // Logikprüfung 17: über Mitternacht ohne Übernachtung = eine Pauschale (nicht An- und Abreise), Zeiten zählen zusammen
    assert.equal((await mk({ name: 'x', startDay: ago(163), endDay: ago(162) })).status, 400, 'ohne Hotel braucht es die Uhrzeiten');
    const night = await mk({ name: 'Nachtbaustelle', startDay: ago(163), endDay: ago(162), timeFrom: '18:00', timeTo: '03:30' });
    assert.equal(night.status, 201, JSON.stringify(night.data));
    assert.deepEqual([night.data.entries, night.data.amount], [1, 14]);
    assert.equal((await pgc.query(`SELECT hours::float AS h FROM expenses WHERE trip_id = $1`, [night.data.id])).rows[0].h, 9.5);
    assert.equal((await mk({ name: 'x', startDay: ago(165), endDay: ago(164), timeFrom: '20:00', timeTo: '03:00' })).status, 400, '7 Stunden reichen nicht');
    assert.equal((await mk({ name: 'x', startDay: ago(161), endDay: ago(161), timeFrom: '06:00', timeTo: '17:30', lodging: { mode: 'flat' } })).status, 400);
    // nichts bleibt halb angelegt liegen
    assert.equal((await pgc.query(`SELECT 1 FROM expense_trips WHERE name = 'x'`)).rowCount, 0);
    // PDF nennt die Reise
    const month = ago(120).slice(0, 7);
    const pdf = await fetch(`${BASE}/expenses/statement?month=${month}`, { headers: { authorization: `Bearer ${tokens.mario}` } });
    assert.equal(pdf.status, 200);
  });

  test('Ausland: Sätze des Reiseziels für Verpflegung und Übernachtungspauschale, Kürzung vom Landessatz', async () => {
    const id = async (name) => (await pgc.query(`SELECT id FROM expense_countries WHERE name = $1`, [name])).rows[0].id;
    const at = await id('Österreich'), paris = await id('Frankreich – Paris (inkl. Departments 77, 78, 91–95)');
    assert.ok((await pgc.query(`SELECT count(*)::int AS n FROM expense_countries`)).rows[0].n > 200);
    const lux = (await pgc.query(`SELECT meal_24h::float AS a, meal_8h::float AS b, lodging::float AS c FROM expense_countries WHERE name LIKE 'Luxemburg%' OR name LIKE 'Sonstige Länder%' ORDER BY name`)).rows;
    assert.deepEqual(lux, [{ a: 63, b: 42, c: 139 }, { a: 63, b: 42, c: 139 }]);
    const mk = (body) => worker.post('/expenses/trips', body);
    // Österreich 50 / 33 / Übernachtung 117: Anreise 33 + ganzer Tag 50 + Abreise 33 + 2 Nächte × 117
    const t1 = await mk({ name: 'Wien', startDay: ago(170), endDay: ago(168), countryId: at, lodging: { mode: 'flat' } });
    assert.equal(t1.status, 201, JSON.stringify(t1.data));
    assert.deepEqual([t1.data.entries, t1.data.amount], [4, 350]);
    // Hotel von der Firma gebucht, Frühstück inklusive: Kürzung 20 % von 50 € = 10 € (ab Tag 2)
    const t2 = await mk({ name: 'Wien 2', startDay: ago(180), endDay: ago(178), countryId: at, lodging: { mode: 'company', breakfastIncluded: true } });
    assert.deepEqual([t2.data.entries, t2.data.amount], [4, 33 + 40 + 23]);
    // eintägig im Ausland: zweite Spalte
    const t3 = await mk({ name: 'Tagesreise Wien', startDay: ago(190), endDay: ago(190), countryId: at, timeFrom: '06:00', timeTo: '17:00' });
    assert.equal(t3.data.amount, 33);
    // einzelner Tag, ganztägig, Paris 58 €
    const one = await worker.post('/expenses/self', { kind: 'meal', day: ago(200), trip: 'full', countryId: paris });
    assert.equal(one.status, 201, JSON.stringify(one.data));
    assert.equal(one.data.amount, 58);
    // Reiseziel ohne Satz und fremde Art: abgelehnt bzw. ignoriert
    assert.equal((await worker.post('/expenses/self', { kind: 'meal', day: ago(201), trip: 'full', countryId: 999999 })).status, 400);
    const km = await worker.post('/expenses/self', { kind: 'mileage', day: ago(202), quantity: 10, fromPlace: 'A', toPlace: 'B', countryId: at, submit: false });
    assert.equal(km.data.amount, 3);
    assert.equal((await pgc.query(`SELECT country_id FROM expenses WHERE id = $1`, [km.data.id])).rows[0].country_id, null);
    // Satzänderung im neuen Jahr: neue Zeile mit neuem Datum gilt ab dann, die alte bleibt für frühere Tage
    await pgc.query(`INSERT INTO expense_countries (name, meal_24h, meal_8h, lodging, valid_from) VALUES ('Österreich', 60, 40, 130, $1)`, [ago(0)]);
    const t4 = await mk({ name: 'Wien neu', startDay: ago(0), endDay: ago(0), countryId: at, timeFrom: '05:00', timeTo: '15:00' });
    assert.equal(t4.data.amount, 40);
    assert.equal((await worker.get('/expenses/self')).data.countries.find((c) => c.name === 'Österreich').meal24h, 60);
    await pgc.query(`DELETE FROM expense_countries WHERE name = 'Österreich' AND valid_from = $1`, [ago(0)]);
    // PDF nennt das Reiseziel
    const pdf = await fetch(`${BASE}/expenses/statement?month=${ago(170).slice(0, 7)}`, { headers: { authorization: `Bearer ${tokens.mario}` } });
    assert.equal(pdf.status, 200);
  });

  test('Reisekostenvorschuss: beantragen, prüfen, über den Lohnexport auszahlen und mit der Reiseabrechnung verrechnen', async () => {
    const addDays = (n) => berlin(new Date(Date.now() + n * 86_400_000));
    const listAct = (body) => admin.post('/models/payroll_export/list-actions/lodas', body);
    const lodas = async () => {
      const r = await listAct({ month: `${ago(0).slice(0, 7)}-15` });
      if (r.status === 400 && /nichts zu übergeben/.test(r.data.message)) return '';
      assert.equal(r.status, 200, JSON.stringify(r.data));
      return new TextDecoder('windows-1252').decode(Buffer.from(r.data.file.base64, 'base64'));
    };
    const adv = await worker.post('/expenses/advances', { name: 'Messe München', destination: 'München', startDay: ago(0), endDay: addDays(2), amount: 200, reason: 'Standaufbau' });
    assert.equal(adv.status, 201, JSON.stringify(adv.data));
    const row = () => pgc.query(`SELECT a.*, t.id AS trip, t.planned FROM expense_advances a JOIN expense_trips t ON t.id = a.trip_id WHERE a.id = $1`, [adv.data.id]).then((r) => r.rows[0]);
    assert.deepEqual([(await row()).state, (await row()).planned], ['requested', true]);
    // Vorschuss zu hoch / ohne Betrag, Vergangenheit
    assert.equal((await worker.post('/expenses/advances', { name: 'x', startDay: ago(0), endDay: addDays(1), amount: 20000 })).status, 400);
    assert.equal((await worker.post('/expenses/advances', { name: 'x', startDay: ago(9), endDay: ago(8), amount: 50 })).status, 400);
    // Prüfung: nur die zuständige Person
    const mine = (await chef.get('/expenses/advance-approvals')).data;
    assert.equal(mine.filter((x) => x.id === adv.data.id).length, 1);
    assert.equal((await other.post(`/expenses/advance-approvals/${adv.data.id}`, { decision: 'approve' })).status, 403);
    assert.equal((await worker.post(`/expenses/advance-approvals/${adv.data.id}`, { decision: 'approve' })).status, 403);
    // abrechnen, solange der Vorschuss offen ist: nein
    const early = await worker.post('/expenses/trips', { tripId: (await row()).trip, name: 'Messe München', startDay: ago(212), endDay: ago(210), lodging: { mode: 'none' } });
    assert.equal(early.status, 409, JSON.stringify(early.data));
    assert.equal((await chef.post(`/expenses/advance-approvals/${adv.data.id}`, { decision: 'reject' })).status, 400);
    assert.equal((await chef.post(`/expenses/advance-approvals/${adv.data.id}`, { decision: 'approve' })).status, 200);
    assert.equal((await row()).state, 'approved');
    const t = (await worker.get('/expenses/self')).data.trips.find((x) => x.id === adv.data.id ? false : x.name === 'Messe München');
    assert.deepEqual([t.planned, t.advanceState, t.advanceAmount], [true, 'approved', 200]);
    // ohne Lohnart keine Auszahlung (Hinweis), danach mit Lohnart genau einmal
    const noWage = await lodas();
    assert.doesNotMatch(noWage, /;200,00;02;/);
    assert.match(noWage, /Vorschuss Messe München nicht übergeben/);
    const rates = (await admin.get('/models/expense_rate?limit=50')).data.items;
    for (const [code, la] of [['advance', '2400'], ['advance_offset', '2401']]) assert.equal((await admin.patch(`/models/expense_rate/${rates.find((r) => r.code === code).id}`, { wageType: la })).status, 200);
    const pay = await lodas();
    assert.equal((pay.match(/;4801;200,00;02;2400;/g) ?? []).length, 1, pay);
    assert.notEqual((await row()).exported_in, null);
    assert.equal((await row()).settled_in, null);
    assert.doesNotMatch(await lodas(), /;200,00;02;2400;/);
    // ausgezahlt: nicht mehr zurückziehbar
    assert.equal((await worker.post(`/expenses/advances/${adv.data.id}/cancel`)).status, 409);
    // Reise abrechnen (Daten ändern sich auf die tatsächlichen Tage), einreichen, genehmigen
    const settle = await worker.post('/expenses/trips', { tripId: (await row()).trip, name: 'Messe München', startDay: ago(212), endDay: ago(210), lodging: { mode: 'none' } });
    assert.equal(settle.status, 201, JSON.stringify(settle.data));
    assert.equal(settle.data.amount, 56);
    assert.equal((await row()).planned, false);
    assert.equal((await worker.post('/expenses/trips', { tripId: (await row()).trip, name: 'nochmal', startDay: ago(212), endDay: ago(210) })).status, 409);
    // vor der Genehmigung keine Verrechnung
    assert.doesNotMatch(await lodas(), /;2401;/);
    assert.equal((await worker.post(`/expenses/trips/${settle.data.id}/submit`)).status, 200);
    assert.equal((await chef.post(`/expenses/approvals/trip/${settle.data.id}`, { decision: 'approve' })).status, 200);
    const fin = await lodas();
    assert.equal((fin.match(/;4801;200,00;02;2401;/g) ?? []).length, 1, fin);
    assert.match(fin, /;4801;56,00;02;2300;/);
    assert.match(fin, /Vorschüsse: 0 ausgezahlt \(0,00 EUR\), 1 verrechnet/);
    assert.notEqual((await row()).settled_in, null);
    assert.doesNotMatch(await lodas(), /;2401;/);
    // abgelehnter Vorschuss: Reise bleibt geplant und lässt sich trotzdem abrechnen
    const adv2 = await worker.post('/expenses/advances', { name: 'Schulung Köln', startDay: ago(0), endDay: addDays(1), amount: 80 });
    assert.equal((await chef.post(`/expenses/advance-approvals/${adv2.data.id}`, { decision: 'reject', reason: 'Firmenkarte vorhanden' })).status, 200);
    assert.deepEqual((await pgc.query(`SELECT state, reject_reason FROM expense_advances WHERE id = $1`, [adv2.data.id])).rows, [{ state: 'rejected', reject_reason: 'Firmenkarte vorhanden' }]);
    const t2 = (await pgc.query(`SELECT trip_id FROM expense_advances WHERE id = $1`, [adv2.data.id])).rows[0].trip_id;
    assert.equal((await worker.del(`/expenses/trips/${t2}`)).status, 200);
    await assert.rejects(pgc.query(`DELETE FROM expense_advances WHERE id = $1`, [adv.data.id]), /nicht löschen/);
  });

  test('Erinnerung: genehmigter Vorschuss ohne Abrechnung – nach 3 Tagen an die Person, nach 14 Tagen (ausgezahlt) auch an die Prüfenden', async () => {
    const addDays = (n) => berlin(new Date(Date.now() + n * 86_400_000));
    const titles = async (login) => (await pgc.query(`SELECT title FROM notifications n JOIN users u ON u.id = n.user_id WHERE u.login = $1 AND n.topic = 'expense' AND n.title ~* 'vorschuss' ORDER BY n.id`, [login])).rows.map((r) => r.title).filter((t) => /(abgerechnet)/.test(t));
    const adv = await worker.post('/expenses/advances', { name: 'Erinnerungsreise', startDay: ago(0), endDay: addDays(1), amount: 100 });
    assert.equal(adv.status, 201, JSON.stringify(adv.data));
    assert.equal((await chef.post(`/expenses/advance-approvals/${adv.data.id}`, { decision: 'approve' })).status, 200);
    const trip = (await pgc.query(`SELECT trip_id FROM expense_advances WHERE id = $1`, [adv.data.id])).rows[0].trip_id;
    const before = (await titles('mario.spesen@example.com')).length;
    // Reise noch nicht zu Ende: keine Erinnerung
    await pgc.query('SELECT expense_remind()');
    assert.equal((await titles('mario.spesen@example.com')).length, before);
    // Reise seit 5 Tagen zu Ende: Person erinnern, Prüfende noch nicht (nicht ausgezahlt)
    await pgc.query(`UPDATE expense_trips SET start_day = $2::date - 2, end_day = $2 WHERE id = $1`, [trip, ago(5)]);
    await pgc.query('SELECT expense_remind()');
    assert.equal((await titles('mario.spesen@example.com')).length, before + 1);
    const chefBefore = (await titles('sabine.spesen@example.com')).length;
    await pgc.query('SELECT expense_remind()');
    assert.equal((await titles('mario.spesen@example.com')).length, before + 1, 'keine Doppelmeldung');
    // seit 20 Tagen und ausgezahlt: auch die Prüfenden
    await pgc.query(`UPDATE expense_trips SET start_day = $2::date - 2, end_day = $2 WHERE id = $1`, [trip, ago(20)]);
    const ex = await pgc.query(`INSERT INTO payroll_exports (month, hours_mode, file_name, company_id) VALUES ('2026-02-01', 'sum', 'adv.txt', 1) RETURNING id`);
    await pgc.query(`UPDATE expense_advances SET exported_in = $2 WHERE id = $1`, [adv.data.id, ex.rows[0].id]);
    await pgc.query('SELECT expense_remind()');
    assert.equal((await titles('sabine.spesen@example.com')).length, chefBefore + 1);
    // abgerechnet: Ruhe
    await pgc.query(`UPDATE expense_reminders SET sent_on = sent_on - 8`);
    await pgc.query(`UPDATE expense_trips SET planned = false WHERE id = $1`, [trip]);
    const after = (await titles('mario.spesen@example.com')).length;
    await pgc.query('SELECT expense_remind()');
    assert.equal((await titles('mario.spesen@example.com')).length, after);
  });

  test('Personal prüft alle; Satzwechsel gilt ab dem Datum; nach dem Lohnexport nichts mehr ändern', async () => {
    // neuer Satz ab gestern: frühere Tage bleiben bei 14 €
    const r2 = await admin.post('/models/expense_rate', { name: 'Verpflegung 8h neu', code: 'meal_8h', kind: 'meal', unit: 'day', amount: '16', validFrom: ago(1) });
    assert.equal(r2.status, 201, JSON.stringify(r2.data));
    const newer = await meal(worker, ago(1), { trip: 'day', timeFrom: '06:00', timeTo: '16:00' });
    assert.equal(newer.data.amount, 16);
    assert.equal((await meal(worker, ago(50), { trip: 'day', timeFrom: '06:00', timeTo: '16:00' })).data.amount, 14);
    await admin.patch(`/models/expense_rate/${r2.data.id}`, { amount: '14', validFrom: '2099-01-01' });
    // Übergabe an die Lohnabrechnung sperrt
    const e = newer.data;
    const ex = await pgc.query(`INSERT INTO payroll_exports (month, hours_mode, file_name, company_id) VALUES ('2026-01-01', 'sum', 'x.txt', 1) RETURNING id`);
    await pgc.query(`UPDATE expenses SET exported_in = $2 WHERE id = $1`, [e.id, ex.rows[0].id]);
    await assert.rejects(pgc.query(`UPDATE expenses SET description = 'x' WHERE id = $1`, [e.id]), /Lohnabrechnung übergeben/);
  });

  test('Logikprüfung 2, Punkt 8: Verpflegungspauschale und Auslöse, Übernachtungspauschale und Hotel nicht doppelt', async () => {
    const day = (w) => w.post('/expenses/self', { kind: 'meal', day: ago(61), trip: 'day', timeFrom: '06:00', timeTo: '17:00' });
    // Auslöse über zwei Tage: ihr steuerfreier Teil ist die Verpflegungspauschale
    let r = await worker.post('/expenses/self', { kind: 'tariff', day: ago(62), rateId: tariff.id, quantity: 2 });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const t = r.data.id;
    r = await day(worker);
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.match(r.data.message, /schon eine Auslöse \(Auslöse Montage .*\) – ihr steuerfreier Teil ersetzt die Verpflegungspauschale, beides zusammen wäre doppelt steuerfrei/);
    // der Tag danach ist frei
    r = await meal(worker, ago(60), { trip: 'day', timeFrom: '06:00', timeTo: '17:00' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    // umgekehrt: Auslöse über einen Tag mit Pauschale
    r = await worker.post('/expenses/self', { kind: 'tariff', day: ago(60), rateId: tariff.id, quantity: 1 });
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.match(r.data.message, /schon eine Verpflegungspauschale \(Verpflegung .*\)/);
    // Auslöse ganz ohne steuerfreien Teil: daneben ist die Pauschale erlaubt
    const taxed = (await admin.post('/models/expense_rate', { name: 'Auslöse steuerpflichtig', code: 'ausloese_lg8', kind: 'tariff', unit: 'day', amount: '20', taxfreeAmount: '0', validFrom: '2020-01-01', wageType: '2352', wageTypeTaxable: '2353' })).data;
    r = await worker.post('/expenses/self', { kind: 'tariff', day: ago(60), rateId: taxed.id, quantity: 1 });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    // abgelehnte Auslöse zählt nicht – erneut eingereicht schon wieder
    assert.equal((await hr.post(`/expenses/approvals/${t}`, { decision: 'reject', reason: 'Falsche Baustelle' })).status, 200);
    r = await day(worker);
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal((await worker.post(`/expenses/self/${t}/withdraw`)).status, 200);
    r = await worker.post(`/expenses/self/${t}/submit`);
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.match(r.data.message, /schon eine Verpflegungspauschale/);

    // Hotel von der Firma gebucht, zwei Nächte – Übernachtungspauschale für die zweite Nacht abgelehnt, die Nacht danach geht
    r = await worker.post('/expenses/self', { kind: 'lodging', day: ago(58), quantity: 2, paidBy: 'company', merchant: 'Hotel Post' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    r = await worker.post('/expenses/self', { kind: 'lodging_flat', day: ago(57), quantity: 1 });
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.match(r.data.message, /schon eine Übernachtung mit Hotelrechnung oder von der Firma gebucht \(Übernachtung .*\) – die Übernachtungspauschale gibt es nur ohne/);
    r = await worker.post('/expenses/self', { kind: 'lodging_flat', day: ago(56), quantity: 1 });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    // dieselbe Nacht noch einmal: als Hotel oder als zweite Pauschale
    r = await worker.post('/expenses/self', { kind: 'lodging', day: ago(56), quantity: 1, paidBy: 'company' });
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.match(r.data.message, /schon eine Übernachtungspauschale \(Übernachtungspauschale .*\) – mit Hotelrechnung oder Firmenbuchung entfällt sie/);
    r = await worker.post('/expenses/self', { kind: 'lodging_flat', day: ago(56), quantity: 1 });
    assert.equal(r.status, 409, JSON.stringify(r.data));
    // auch direkt in der Datenbank
    await assert.rejects(
      pgc.query(`INSERT INTO expenses (employee_id, kind, day, quantity) VALUES ($1, 'lodging_flat', $2, 1)`, [workerEmp.id, ago(57)]),
      /Übernachtungspauschale gibt es nur ohne/,
    );
  });
});

describe('Fuhrpark: Tankungen mit Verbrauch und Kosten je km, Kilometerstand, Wartungsintervalle, Verträge, Kartenabrechnung', () => {
  let pgc, worker, other, boss, vehicle, card, workerEmp;
  const berlin = (d) => d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  const ago = (n) => berlin(new Date(Date.now() - n * 86_400_000));
  const inDays = (n) => berlin(new Date(Date.now() + n * 86_400_000));
  const dmy = (iso) => iso.split('-').reverse().join('.');
  const titles = async (login) => (await pgc.query(`SELECT n.title, n.body FROM notifications n JOIN users u ON u.id = n.user_id WHERE u.login = $1 ORDER BY n.id`, [login])).rows;
  const fuel = (w, day, liters, amount, km, extra = {}) => w.post('/fleet/self/fueling', { vehicleId: vehicle.id, day, liters, amount, km, ...extra });
  const row = async (id) => (await pgc.query(`SELECT * FROM vehicle_fuelings WHERE id = $1`, [id])).rows[0];
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

  before(async () => {
    pgc = new pg.Client(DB);
    await pgc.connect();
    const roles = (await admin.get('/models/role?limit=50')).data.items;
    const role = (n) => roles.find((r) => r.name === n).id;
    const mk = async (name, login, roleName) => (await admin.post('/models/user', { name, login, password: 'geheim-1234', companyId: 1, roleIds: [role(roleName)] })).data;
    const uW = await mk('Frieda Fahrerin', 'frieda.fuhrpark@example.com', 'Monteur');
    const uO = await mk('Otto Fahrer', 'otto.fuhrpark@example.com', 'Monteur');
    await mk('Dora Disposition', 'dora.fuhrpark@example.com', 'Disposition');
    workerEmp = (await admin.post('/models/employee', { firstName: 'Frieda', lastName: 'Fahrerin', weeklyHours: '40', userId: uW.id, entryDate: '2020-01-01' })).data;
    await admin.post('/models/employee', { firstName: 'Otto', lastName: 'Fahrer', weeklyHours: '40', userId: uO.id, entryDate: '2020-01-01' });
    worker = await login('frieda.fuhrpark@example.com', 'geheim-1234');
    other = await login('otto.fuhrpark@example.com', 'geheim-1234');
    boss = await login('dora.fuhrpark@example.com', 'geheim-1234');
    const v = await admin.post('/models/vehicle', { name: 'Crafter Fuhrpark', licensePlate: 'ab-cd 123', type: 'van', fuelType: 'diesel', driverId: workerEmp.id });
    assert.equal(v.status, 201, JSON.stringify(v.data));
    vehicle = v.data;
    const c = await admin.post('/models/vehicle_card', { vehicleId: vehicle.id, kind: 'fuel', provider: 'DKV', number: '7002 1234 5678', validUntil: inDays(200) });
    assert.equal(c.status, 201, JSON.stringify(c.data));
    card = c.data;
  });
  after(() => pgc.end());

  test('Fahrzeug, Karte und Selbstbedienung: Fahrzeuge mit Karten und Stand', async () => {
    assert.equal(vehicle.licensePlate, 'AB-CD 123');
    const me = await worker.get('/fleet/self');
    assert.equal(me.status, 200, JSON.stringify(me.data));
    assert.equal(me.data.myVehicle, vehicle.id);
    assert.ok(me.data.vehicles.find((x) => x.id === vehicle.id).cards.some((x) => x.provider === 'DKV'));
    assert.equal(me.data.manager, false);
  });

  test('Verbrauch je 100 km und Kosten je km zwischen zwei Volltankungen; Teilbetankungen zählen mit', async () => {
    const a = await fuel(worker, ago(40), 60, 100, 50000, { cardId: card.id, files: [{ name: 'beleg.png', mimeType: 'image/png', data: PNG }] });
    assert.equal(a.status, 201, JSON.stringify(a.data));
    assert.equal((await row(a.data.id)).consumption, null, 'erste Tankung: noch kein Vergleich');
    const b = await fuel(worker, ago(30), 70, 119, 51000);
    assert.equal(Number((await row(b.data.id)).consumption), 7);
    assert.equal(Number((await row(b.data.id)).cost_per_km), 0.119);
    const c = await fuel(worker, ago(20), 65, 110.5, 52000);
    assert.equal(Number((await row(c.data.id)).consumption), 6.5);
    // Teilbetankung ohne Vollstand: 30 + 40 Liter auf 600 km
    const d = await fuel(worker, ago(15), 30, 50, 52300, { fullTank: false });
    assert.equal((await row(d.data.id)).consumption, null);
    const e = await fuel(worker, ago(10), 40, 68, 52600);
    assert.equal(Number((await row(e.data.id)).consumption), 11.67);
    const odo = (await admin.get(`/models/vehicle/${vehicle.id}`)).data;
    assert.equal(odo.odometer, 52600);
    assert.equal(odo.odometerDay, ago(10));
    const mine = (await worker.get('/fleet/self')).data;
    assert.equal(mine.fuelings.length, 5);
    assert.equal(mine.fuelings.find((f) => f.id === a.data.id).fileIds.length, 1);
  });

  test('Auffälligkeiten: Verbrauch weicht ab, km rückwärts, Preis, abgelaufene Karte → Hinweis an die Fuhrparkverwaltung', async () => {
    const before = (await titles('dora.fuhrpark@example.com')).length;
    const f = await fuel(worker, ago(5), 66, 112, 53600);
    assert.equal(f.status, 201, JSON.stringify(f.data));
    // jetzt gibt es genug Vergleichswerte: die 11,7 l von vorhin fallen auf
    const e = (await pgc.query(`SELECT warning FROM vehicle_fuelings WHERE km = 52600`)).rows[0];
    assert.match(e.warning, /weicht um \d+ % vom üblichen ab/);
    const mail = await titles('dora.fuhrpark@example.com');
    assert.ok(mail.length > before);
    assert.ok(mail.some((m) => /Auffällige Tankung: Crafter Fuhrpark/.test(m.title)));
    // Kilometerstand niedriger als bei der Tankung davor
    const back = await fuel(worker, ago(3), 50, 85, 53000);
    assert.equal(back.status, 201);
    assert.match(back.data.message, /auffällig/);
    assert.match((await row(back.data.id)).warning, /Kilometerstand nicht höher/);
    // Preis je Liter 9 € ist ein Tippfehler
    const price = await fuel(worker, ago(2), 50, 450, 54000);
    assert.match((await row(price.data.id)).warning, /Preis je Liter/);
    // Karte war am Tankdatum abgelaufen
    await pgc.query(`UPDATE vehicle_cards SET valid_until = $2 WHERE id = $1`, [card.id, ago(2)]);
    const exp = await fuel(worker, ago(1), 40, 68, 54500, { cardId: card.id });
    assert.equal(exp.status, 201, JSON.stringify(exp.data));
    assert.match((await row(exp.data.id)).warning, /Karte war am Tankdatum abgelaufen/);
    await pgc.query(`UPDATE vehicle_cards SET valid_until = $2 WHERE id = $1`, [card.id, inDays(200)]);
    await pgc.query(`DELETE FROM vehicle_fuelings WHERE id = ANY($1)`, [[back.data.id, price.data.id, exp.data.id]]);
  });

  test('Eingaben prüfen: Duplikat, Zukunft, Menge, Karte eines anderen Fahrzeugs', async () => {
    const dup = await fuel(worker, ago(30), 70, 119, 51000);
    assert.equal(dup.status, 409);
    assert.match(dup.data.message, /schon erfasst/);
    assert.equal((await fuel(worker, inDays(2), 40, 60, 54100)).status, 400);
    assert.equal((await fuel(worker, ago(4), 0, 60, 53700)).status, 400);
    assert.equal((await fuel(worker, ago(4), 40, -5, 53700)).status, 400);
    const v2 = (await admin.post('/models/vehicle', { name: 'Zweitwagen', type: 'car' })).data;
    const c2 = (await admin.post('/models/vehicle_card', { vehicleId: v2.id, provider: 'Shell', number: '9999 0000', kind: 'fuel' })).data;
    const wrong = await fuel(worker, ago(4), 40, 60, 53700, { cardId: c2.id });
    assert.equal(wrong.status, 400);
    assert.match(wrong.data.message, /anderen Fahrzeug/);
    assert.equal((await fuel(worker, ago(4), 40, 60, 53700, { vehicleId: 999999 })).status, 404);
  });

  test('Kilometerstand melden: rückwärts wird markiert und zählt nicht als aktueller Stand', async () => {
    const ok = await worker.post('/fleet/self/odometer', { vehicleId: vehicle.id, day: ago(4), km: 53800 });
    assert.equal(ok.status, 201, JSON.stringify(ok.data));
    assert.equal(ok.data.warning, null);
    const bad = await worker.post('/fleet/self/odometer', { vehicleId: vehicle.id, day: ago(1), km: 43800 });
    assert.equal(bad.status, 201);
    assert.match(bad.data.warning, /Niedriger als der Stand vom/);
    const v = (await admin.get(`/models/vehicle/${vehicle.id}`)).data;
    assert.equal(v.odometer, 53800);
    assert.ok((await titles('dora.fuhrpark@example.com')).some((m) => /Auffälliger Kilometerstand/.test(m.title)));
    const jump = await worker.post('/fleet/self/odometer', { vehicleId: vehicle.id, day: ago(4), km: 99999999 });
    assert.equal(jump.status, 400, 'unrealistisch hoch');
    await pgc.query(`DELETE FROM vehicle_odometer WHERE id = $1`, [bad.data.id]);
  });

  test('Wartungsintervall nach km und Zeit: Vorwarnung, überfällig, Erinnerung, „Erledigt“ rechnet neu', async () => {
    const p = await admin.post('/models/vehicle_service_plan', { name: 'Inspektion', vehicleId: vehicle.id, maintenanceType: 'inspection', intervalKm: 5000, lastKm: 49500, intervalDays: 365, lastDay: ago(300) });
    assert.equal(p.status, 201, JSON.stringify(p.data));
    assert.equal(p.data.nextKm, 54500);
    assert.equal(p.data.nextDay, inDays(65));
    assert.equal(p.data.state, 'due', '700 km vor der Fälligkeit (Vorwarnung 1.500 km)');
    const fresh = await admin.post('/models/vehicle_service_plan', { name: 'Ölwechsel', vehicleId: vehicle.id, intervalKm: 30000 });
    assert.equal(fresh.data.lastKm, 53800, 'ohne Angabe ab dem aktuellen Stand');
    assert.equal(fresh.data.state, 'ok');
    assert.equal((await admin.post('/models/vehicle_service_plan', { name: 'Ohne Abstand', vehicleId: vehicle.id })).status, 400);
    // Stand meldet 54.600 km → überfällig und sofort gemeldet (Fahrerin und Verwaltung)
    const m = await worker.post('/fleet/self/odometer', { vehicleId: vehicle.id, day: ago(0), km: 54600 });
    assert.equal(m.status, 201);
    assert.equal((await admin.get(`/models/vehicle_service_plan/${p.data.id}`)).data.state, 'overdue');
    assert.ok((await titles('frieda.fuhrpark@example.com')).some((t) => /Überfällig: Inspektion – Crafter Fuhrpark/.test(t.title)));
    assert.ok((await titles('dora.fuhrpark@example.com')).some((t) => /Überfällig: Inspektion/.test(t.title)));
    const due = (await worker.get('/fleet/self')).data.due;
    assert.ok(due.some((d) => d.name === 'Inspektion' && d.state === 'overdue'));
    // nicht mehrfach täglich
    const n = (await titles('frieda.fuhrpark@example.com')).length;
    await pgc.query('SELECT fleet_remind()');
    assert.equal((await titles('frieda.fuhrpark@example.com')).length, n);
    // erledigt bei 54.700 km: nächste Fälligkeit 59.700 km, Wartungstermin im Verlauf
    const done = await admin.post(`/models/vehicle_service_plan/${p.data.id}/actions/done`, { doneDate: ago(0), km: 54700 });
    assert.equal(done.status, 200, JSON.stringify(done.data));
    const after = (await admin.get(`/models/vehicle_service_plan/${p.data.id}`)).data;
    assert.equal(after.nextKm, 59700);
    assert.equal(after.nextDay, inDays(365));
    assert.equal(after.state, 'ok');
    const hist = await pgc.query(`SELECT state FROM vehicle_maintenances WHERE vehicle_id = $1 AND name = 'Inspektion'`, [vehicle.id]);
    assert.equal(hist.rows[0].state, 'done');
  });

  test('Verträge aller Art: Leasing, Versicherung, Kfz-Steuer, eigene Art – Jahreskosten und Erinnerung vor Ablauf der Kündigungsfrist', async () => {
    const types = (await admin.get('/models/vehicle_contract_type?limit=50')).data.items;
    for (const n of ['Leasing', 'Kfz-Haftpflicht', 'Kfz-Steuer', 'Service- / Wartungsvertrag']) assert.ok(types.some((t) => t.name === n), n);
    const leasing = types.find((t) => t.name === 'Leasing');
    const lc = await admin.post('/models/vehicle_contract', { name: 'Leasing Crafter', vehicleId: vehicle.id, typeId: leasing.id, cost: '420', costPeriod: 'month', startDate: ago(700), endDate: inDays(100), kmPerYear: 30000, startKm: 20000, number: 'L-4711' });
    assert.equal(lc.status, 201, JSON.stringify(lc.data));
    assert.equal(Number(lc.data.yearlyCost), 5040);
    assert.equal(lc.data.noticeDays, 90, 'Kündigungsfrist aus der Vertragsart');
    const tax = await admin.post('/models/vehicle_contract', { name: 'Kfz-Steuer', vehicleId: vehicle.id, typeId: types.find((t) => t.name === 'Kfz-Steuer').id, cost: '310', costPeriod: 'year' });
    assert.equal(Number(tax.data.yearlyCost), 310);
    const custom = await admin.post('/models/vehicle_contract_type', { name: 'Standheizung-Wartung', noticeDays: 14 });
    assert.equal(custom.status, 201);
    const sc = await admin.post('/models/vehicle_contract', { name: 'Standheizung', vehicleId: vehicle.id, typeId: custom.data.id, cost: '99', costPeriod: 'once' });
    assert.equal(sc.status, 201);
    assert.equal(sc.data.yearlyCost, null, 'Einmalzahlung hat keine Jahreskosten');
    const bad = await admin.post('/models/vehicle_contract', { name: 'Falsch', vehicleId: vehicle.id, typeId: leasing.id, startDate: ago(1), endDate: ago(10) });
    assert.equal(bad.status, 400);
    assert.match(bad.data.message, /Vertragsende/);
    // Erinnerung ab Kündigungsfrist + 30 Tage vor dem Ende (hier 120 Tage): bei 200 Tagen noch Ruhe
    await pgc.query(`UPDATE vehicle_contracts SET end_date = current_date + 200 WHERE id = $1`, [lc.data.id]);
    await pgc.query('SELECT fleet_remind()');
    const none = (await titles('dora.fuhrpark@example.com')).filter((t) => /Leasing läuft aus/.test(t.title));
    assert.equal(none.length, 0, 'noch nicht im Erinnerungsfenster');
    await pgc.query(`UPDATE vehicle_contracts SET end_date = current_date + 60 WHERE id = $1`, [lc.data.id]);
    await pgc.query('SELECT fleet_remind()');
    const mail = (await titles('dora.fuhrpark@example.com')).filter((t) => /Leasing läuft aus: Leasing Crafter/.test(t.title));
    assert.equal(mail.length, 1);
    assert.match(mail[0].body, /kündigen bis/);
    await pgc.query('SELECT fleet_remind()');
    assert.equal((await titles('dora.fuhrpark@example.com')).filter((t) => /Leasing läuft aus/.test(t.title)).length, 1, 'eine Erinnerung je 14 Tage');
  });

  test('Karte läuft ab → Erinnerung an Fahrerin und Verwaltung', async () => {
    await pgc.query(`UPDATE vehicle_cards SET valid_until = current_date + 12 WHERE id = $1`, [card.id]);
    await pgc.query(`DELETE FROM vehicle_reminders WHERE kind = 'card'`);
    await pgc.query('SELECT fleet_remind()');
    assert.ok((await titles('frieda.fuhrpark@example.com')).some((t) => /Karte läuft ab: DKV – Crafter Fuhrpark/.test(t.title)));
    assert.ok((await titles('dora.fuhrpark@example.com')).some((t) => /Karte läuft ab: DKV/.test(t.title)));
  });

  test('Kartenabrechnung (CSV): Spalten erkennen, Vorschau, Duplikate, Zusammenführen mit Handeintrag, Kennzeichen-Zuordnung', async () => {
    const d1 = ago(8);
    const d2 = ago(7);
    const manual = await fuel(worker, d1, 55.2, 98.5, null, { station: 'Zapfsäule 4' });
    assert.equal(manual.status, 201);
    const csv = [
      'Abrechnung Juli;;;;;;;;',
      'Datum;Kartennummer;Kennzeichen;Produkt;Menge;Betrag brutto;Kilometerstand;Belegnummer;Tankstelle',
      `${dmy(d1)};7002 1234 5678;;Diesel;55,20;98,50;;B-1001;Shell Hannover`,
      `${dmy(d2)};;ab cd123;Diesel;48,30;1.086,25;54100;B-1002;Aral Nord`,
      `${dmy(d2)};;ab cd123;Diesel;48,30;1.086,25;54100;B-1002;Aral Nord`,
      `${dmy(d2)};5555 0000;XY 999;Diesel;40,00;70,00;;B-1003;Unbekannt`,
      `${dmy(d2)};7002 1234 5678;;Autowäsche;;12,00;;B-1004;Shell Hannover`,
      `31.02.2026;7002 1234 5678;;Diesel;10,00;17,00;;B-1005;Shell`,
    ].join('\n');
    const countBefore = Number((await pgc.query(`SELECT count(*) FROM vehicle_fuelings`)).rows[0].count);
    assert.equal((await worker.post('/fleet/import', { csv })).status, 403, 'Fahrer dürfen nicht importieren');
    const dry = await boss.post('/fleet/import', { csv, dryRun: true });
    assert.equal(dry.status, 201, JSON.stringify(dry.data));
    assert.equal(dry.data.dryRun, true);
    assert.deepEqual([dry.data.imported, dry.data.merged, dry.data.duplicates, dry.data.unmatched, dry.data.invalid], [1, 1, 1, 1, 1]);
    // Autowäsche ist kein Kraftstoff: nicht als Tankung übernommen, eigens gezählt (Issue #18)
    assert.deepEqual(dry.data.nonFuel, { count: 1, products: ['Autowäsche'] });
    assert.equal(dry.data.columns.card, 'Kartennummer');
    assert.equal(Number((await pgc.query(`SELECT count(*) FROM vehicle_fuelings`)).rows[0].count), countBefore, 'Vorschau schreibt nichts');
    const real = await boss.post('/fleet/import', { csv });
    assert.equal(real.status, 201, JSON.stringify(real.data));
    assert.equal(real.data.imported, 1);
    // Handeintrag um Karte und Beleg ergänzt, keine zweite Tankung
    const m = await row(manual.data.id);
    assert.equal(m.source, 'both');
    assert.equal(m.external_ref, 'B-1001');
    assert.equal(m.card_id, card.id);
    assert.equal(m.station, 'Zapfsäule 4');
    const imp = (await pgc.query(`SELECT * FROM vehicle_fuelings WHERE external_ref = 'B-1002'`)).rows;
    assert.equal(imp.length, 1);
    assert.equal(imp[0].source, 'import');
    assert.equal(imp[0].km, 54100);
    assert.equal(Number(imp[0].amount), 1086.25);
    assert.match(imp[0].warning, /Preis je Liter/);
    assert.ok((await titles('dora.fuhrpark@example.com')).some((t) => /Tankkarten-Abrechnung importiert/.test(t.title)));
    // noch einmal: alles doppelt
    const again = await boss.post('/fleet/import', { csv });
    assert.deepEqual([again.data.imported, again.data.merged, again.data.duplicates], [0, 0, 3]);
    assert.equal(Number((await pgc.query(`SELECT count(*) FROM vehicle_fuelings WHERE external_ref = 'B-1002'`)).rows[0].count), 1);
    // keine erkennbaren Spalten → verständliche Meldung
    const junk = await boss.post('/fleet/import', { csv: 'a;b\n1;2' });
    assert.equal(junk.status, 400);
    assert.match(junk.data.message, /Spalten/);
    // aus der Kartenabrechnung stammende Tankungen lassen sich nicht von Hand ändern
    const edit = await worker.post(`/fleet/self/fueling/${imp[0].id}`, { liters: 1 });
    assert.equal(edit.status, 404, 'gehört nicht der Fahrerin');
  });

  test('Rechte: Übersicht nur für die Verwaltung; fremde Tankungen unantastbar; Änderungsfrist 14 Tage', async () => {
    assert.equal((await other.get('/fleet/overview')).status, 403);
    const ov = await boss.get('/fleet/overview');
    assert.equal(ov.status, 200, JSON.stringify(ov.data));
    const v = ov.data.vehicles.find((x) => x.id === vehicle.id);
    assert.ok(Number(v.consumption) > 0);
    assert.ok(Number(v.costPerKm) > 0);
    assert.equal(Number(v.contractCost), 5350, 'Leasing 5.040 + Kfz-Steuer 310');
    assert.ok(v.warnings > 0);
    assert.ok(ov.data.warnings.length > 0);
    const mine = (await worker.get('/fleet/self')).data.fuelings.find((f) => f.source === 'manual' && f.km === 52000);
    assert.equal((await other.post(`/fleet/self/fueling/${mine.id}`, { liters: 1 })).status, 404);
    assert.equal((await other.del(`/fleet/self/fueling/${mine.id}`)).status, 404);
    // eigene Tankung ändern: Verbrauch wird neu berechnet
    const upd = await worker.post(`/fleet/self/fueling/${mine.id}`, { liters: 62 });
    assert.equal(upd.status, 201, JSON.stringify(upd.data));
    assert.equal(Number((await row(mine.id)).consumption), 6.2);
    // nach 14 Tagen nur noch die Verwaltung
    await pgc.query(`UPDATE vehicle_fuelings SET created_at = now() - interval '15 days' WHERE id = $1`, [mine.id]);
    const late = await worker.post(`/fleet/self/fueling/${mine.id}`, { liters: 65 });
    assert.equal(late.status, 409);
    assert.match(late.data.message, /14 Tagen/);
    // Beleg: nur die Fahrerin und die Verwaltung
    const first = (await worker.get('/fleet/self')).data.fuelings.find((f) => f.fileIds.length);
    const url = `/fleet/files/${first.fileIds[0]}`;
    const tk = async (l) => (await call(null, 'POST', '/auth/login', { login: `${l}.fuhrpark@example.com`, password: 'geheim-1234' })).data.token;
    const get = async (t) => (await fetch(BASE + url, { headers: { authorization: `Bearer ${t}` } })).status;
    assert.equal(await get(await tk('frieda')), 200);
    assert.equal(await get(await tk('otto')), 403);
    assert.equal(await get(await tk('dora')), 200);
    // löschen (frisch): Tankung weg, Verbrauch der Nachbarn neu berechnet
    const fresh = await fuel(worker, ago(0), 10, 17, 54800);
    assert.equal((await worker.del(`/fleet/self/fueling/${fresh.data.id}`)).status, 200);
    assert.equal((await pgc.query(`SELECT 1 FROM vehicle_fuelings WHERE id = $1`, [fresh.data.id])).rowCount, 0);
  });
});

describe('Zahlungen an DATEV: Bankbuchungen, Skonto, Lieferanten, nur einmal', () => {
  const act = (model, id, key, body = {}) => admin.post(`/models/${model}/${id}/actions/${key}`, body);
  const out = (from, to) => admin.post('/models/datev_payment_export/list-actions/payments', { from, to });
  const textOf = (r) => new TextDecoder('windows-1252').decode(Buffer.from(r.data.file.base64, 'base64'));
  const rows = (t) => t.split('\r\n').slice(2).filter(Boolean);
  let kunde, lieferant, inv1, inv2, bill;

  const invoice = async (partnerId, lines, invoiceDate) => {
    const o = (await admin.post('/models/sale_order', { partnerId, billingMethod: 'ordered' })).data.id;
    for (const [net, tax] of lines) await admin.post('/models/sale_order_line', { orderId: o, description: 'Pauschale', quantity: '1', unitPrice: String(net), taxRate: String(tax) });
    await act('sale_order', o, 'confirm');
    const id = (await act('sale_order', o, 'invoice', { invoiceType: 'standard', basis: 'ordered', invoiceDate })).data.open.id;
    const p = await act('invoice', id, 'post');
    assert.equal(p.status, 200, JSON.stringify(p.data));
    return p.data.record;
  };

  before(async () => {
    await admin.patch('/models/company/1', { email: 'rechnung@test.example', phone: '0231 123', vatId: 'DE123456789', iban: 'DE89370400440532013000', street: 'Industriestr. 5', zip: '44147', city: 'Dortmund', datevConsultantNumber: '1234567', datevClientNumber: '12345', datevBankAccount: null });
    kunde = (await admin.post('/models/partner', { name: 'Zahlung DATEV Kunde', isCustomer: true, street: 'Markt 2', zip: '59425', city: 'Unna', email: 'z@dk.example', paymentTermDays: 30, skontoDays: 10, skontoPercent: '2' })).data;
    lieferant = (await admin.post('/models/partner', { name: 'Zahlung DATEV Lieferant', isSupplier: true, street: 'Hafenstr. 3', zip: '44139', city: 'Dortmund' })).data;
    inv1 = await invoice(kunde.id, [[1000, 19]], '2024-05-06');
    inv2 = await invoice(kunde.id, [[1000, 19], [1000, 7]], '2024-05-06');
    const b = (await admin.post('/models/vendor_bill', { partnerId: lieferant.id, vendorRef: 'DATEV-ZAHL-1', invoiceDate: '2024-05-02' })).data;
    await admin.post('/models/vendor_bill_line', { billId: b.id, description: 'Material', quantity: '1', unitPrice: '100', taxRate: '19' });
    assert.equal((await act('vendor_bill', b.id, 'approve', {})).status, 200);
    const paid = await act('vendor_bill', b.id, 'pay', { paidAt: '2024-05-10' });
    assert.equal(paid.status, 200, JSON.stringify(paid.data));
    bill = paid.data.record;
    kunde = (await admin.get(`/models/partner/${kunde.id}`)).data;
    lieferant = (await admin.get(`/models/partner/${lieferant.id}`)).data;
  });

  test('Kundenzahlung mit Skonto: Bank an Debitor, Skonto auf das Automatikkonto; gemischte Steuersätze anteilig', async () => {
    assert.equal((await act('invoice', inv1.id, 'pay', { date: '2024-05-08', amount: '1166.20', rest: 'skonto' })).status, 200);
    assert.equal((await act('invoice', inv2.id, 'pay', { date: '2024-05-09', amount: '2214.80', rest: 'skonto' })).status, 200);
    const r = await out('2024-05-01', '2024-05-31');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const t = textOf(r);
    assert.match(t.split('\r\n')[0], /^"EXTF";700;21;"Buchungsstapel";13;/);
    const l = rows(t);
    const D = kunde.debitorNumber;
    const has = (s) => assert.ok(l.some((x) => x.startsWith(s)), `${s}\n${l.join('\n')}`);
    has(`1166,20;"S";"EUR";;;;1200;${D};;0805;"${inv1.number}";`);
    has(`23,80;"H";"EUR";;;;${D};8736;;0805;"${inv1.number}";`);
    has(`2214,80;"S";"EUR";;;;1200;${D};;0905;"${inv2.number}";`);
    has(`23,80;"H";"EUR";;;;${D};8736;;0905;"${inv2.number}";`);
    has(`21,40;"H";"EUR";;;;${D};8731;;0905;"${inv2.number}";`);
    // Lieferant: Kreditor an Bank
    assert.ok(l.some((x) => x.startsWith(`119,00;"S";"EUR";;;;${lieferant.creditorNumber};1200;;1005;"DATEV-ZAHL-1";`)), l.join('\n'));
    const rec = (await admin.get('/models/datev_payment_export?limit=1')).data.items[0];
    assert.equal(rec.customerPayments, 2);
    assert.equal(rec.vendorPayments, 1);
    assert.equal(rec.amountIn, '3381.00');
    assert.equal(rec.skontoAmount, '69.00');
    assert.match(rec.warnings, /Konto 1200/);
    const files = (await admin.get(`/models/datev_payment_export/${rec.id}/attachments`)).data;
    assert.match(files[0]?.name ?? files.items?.[0]?.name, /^EXTF_Zahlungen_2024-05-01_2024-05-31\.csv$/);
    assert.equal((await admin.del(`/models/datev_payment_export/${rec.id}`)).status, 409, 'Nachweis bleibt');
    assert.ok([400, 409].includes((await admin.patch(`/models/datev_payment_export/${rec.id}`, { warnings: 'x' })).status));
  });

  test('jede Zahlung nur einmal: zweiter Lauf leer, übergebene Zahlungen werden nicht gelöscht, neue kommen mit', async () => {
    const again = await out('2024-05-01', '2024-05-31');
    assert.equal(again.status, 400);
    assert.match(again.data.message, /keine neuen Zahlungen/);
    const pays = (await admin.get(`/models/invoice_payment?f.invoiceId=${inv1.id}`)).data.items;
    const del = await admin.del(`/models/invoice_payment/${pays[0].id}`);
    assert.equal(del.status, 409);
    assert.match(JSON.stringify(del.data), /schon an DATEV übergeben/);
    const unpay = await act('vendor_bill', bill.id, 'unpay');
    assert.equal(unpay.status, 409);
    // neue Zahlung im selben Zeitraum, Bankkonto anpassen
    const inv3 = await invoice(kunde.id, [[500, 19]], '2024-05-06');
    assert.equal((await admin.patch('/models/company/1', { datevBankAccount: '12' })).status, 400);
    assert.equal((await admin.patch('/models/company/1', { datevBankAccount: '1810' })).status, 200);
    assert.equal((await act('invoice', inv3.id, 'pay', { date: '2024-05-20', amount: '595', rest: 'open' })).status, 200);
    const r = await out('2024-05-01', '2024-05-31');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const l = rows(textOf(r));
    assert.equal(l.length, 1, l.join('\n'));
    assert.ok(l[0].startsWith(`595,00;"S";"EUR";;;;1810;${kunde.debitorNumber};;2005;"${inv3.number}";`), l[0]);
    // nicht übergebene Zahlung lässt sich noch zurücknehmen
    const inv4 = await invoice(kunde.id, [[100, 19]], '2024-05-06');
    await act('invoice', inv4.id, 'pay', { date: '2024-05-21', amount: '50', rest: 'open' });
    const p4 = (await admin.get(`/models/invoice_payment?f.invoiceId=${inv4.id}`)).data.items[0];
    assert.equal((await act('invoice_payment', p4.id, 'remove')).status, 200);
    await admin.patch('/models/company/1', { datevBankAccount: null });
  });

  test('Issue #2: übergebene Zahlung zurücknehmen = Rückbuchung mit Skonto; Gegenbuchung im nächsten Export', async () => {
    const [orig] = (await admin.get(`/models/invoice_payment?f.invoiceId=${inv1.id}`)).data.items;
    assert.equal(orig.writeoffReason, 'skonto');
    let r = await act('invoice_payment', orig.id, 'remove');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /rückgebucht/);
    let inv = (await admin.get(`/models/invoice/${inv1.id}`)).data;
    assert.equal(inv.state, 'posted', 'wieder offen');
    assert.equal(Number(inv.amountResidual), 1190, 'Skonto ist mit zurückgebucht');
    let pays = (await admin.get(`/models/invoice_payment?f.invoiceId=${inv1.id}`)).data.items;
    const rev = pays.find((p) => p.reversalOfId === orig.id);
    assert.ok(rev, JSON.stringify(pays));
    assert.equal(Number(rev.amount), -1166.2);
    assert.equal(Number(rev.writeoff), -23.8);
    // noch nicht übergeben: die Rückbuchung lässt sich selbst zurücknehmen → wieder bezahlt
    assert.equal((await act('invoice_payment', rev.id, 'remove')).status, 200);
    assert.equal((await admin.get(`/models/invoice/${inv1.id}`)).data.state, 'paid');
    // Tag der Rückbuchung wählbar (z. B. Buchungstag der Bank), nicht vor der Zahlung
    r = await act('invoice_payment', orig.id, 'remove', { date: '2024-09-16' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal((await act('invoice_payment', orig.id, 'remove')).status, 409, 'nur einmal');
    pays = (await admin.get(`/models/invoice_payment?f.invoiceId=${inv1.id}`)).data.items;
    const rev2 = pays.find((p) => p.reversalOfId === orig.id);
    assert.equal(rev2.date, '2024-09-16');
    assert.equal((await admin.del(`/models/invoice_payment/${orig.id}`)).status, 409, 'Original bleibt');
    // direkt anlegen: nur als vollständige Gegenbuchung, Zahlungen bleiben positiv
    const db = new pg.Client(DB);
    await db.connect();
    const bad = await db.query(`INSERT INTO invoice_payments (invoice_id, date, amount, writeoff) VALUES ($1, '2024-06-01', -10, 0)`, [inv1.id]).catch((e) => e);
    const half = await db.query(`INSERT INTO invoice_payments (invoice_id, date, amount, writeoff, reversal_of_id) VALUES ($1, $2, -10, 0, $3)`, [inv1.id, rev2.date, orig.id]).catch((e) => e);
    await db.end();
    assert.match(String(bad.message), /invoice_payments_ck/);
    assert.match(String(half.message), /ganze Zahlung|invoice_payments_reversal_uq|duplicate/);
    // Gegenbuchung im nächsten Export (Datum der Rückbuchung)
    const day = rev2.date;
    const e = await out(day, day);
    assert.equal(e.status, 200, JSON.stringify(e.data));
    assert.match(e.data.message, /1 Rückbuchung/);
    const l = rows(textOf(e));
    const D = kunde.debitorNumber;
    const dm = day.slice(8, 10) + day.slice(5, 7);
    assert.ok(l.some((x) => x.startsWith(`1166,20;"H";"EUR";;;;1200;${D};;${dm};"${inv1.number}";`) && x.includes('Rücklastschrift')), l.join('\n'));
    assert.ok(l.some((x) => x.startsWith(`23,80;"S";"EUR";;;;${D};8736;;${dm};"${inv1.number}";`) && x.includes('Storno Skonto')), l.join('\n'));
    const rec = (await admin.get('/models/datev_payment_export?limit=1')).data.items[0];
    assert.equal(rec.amountOut, '1166.20');
    assert.equal(rec.skontoAmount, '-23.80');
    // übergebene Rückbuchung bleibt
    assert.equal((await act('invoice_payment', rev2.id, 'remove')).status, 409);
    // neu bezahlen geht wieder
    assert.equal((await act('invoice', inv1.id, 'pay', { date: day, amount: '1190', rest: 'open' })).status, 200);
    assert.equal((await admin.get(`/models/invoice/${inv1.id}`)).data.state, 'paid');
  });

  test('Issue #2: Rücklastschrift aus dem Kontoauszug nach der DATEV-Übergabe wird als Rückbuchung zugeordnet', async () => {
    const inv7 = await invoice(kunde.id, [[100, 19]], '2024-08-01');
    assert.equal((await act('invoice', inv7.id, 'pay', { date: '2024-08-05', amount: '119', rest: 'open' })).status, 200);
    assert.equal((await out('2024-08-01', '2024-08-10')).status, 200);
    const [pay] = (await admin.get(`/models/invoice_payment?f.invoiceId=${inv7.id}`)).data.items;
    const own = String((await admin.get('/models/company/1')).data.iban).replace(/\s/g, '');
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"><BkToCstmrStmt><GrpHdr><MsgId>DR1</MsgId><CreDtTm>2024-08-20T18:00:00</CreDtTm></GrpHdr>
<Stmt><Id>DATEV-RUECK-1</Id><ElctrncSeqNb>1</ElctrncSeqNb><Acct><Id><IBAN>${own}</IBAN></Id></Acct>
<Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">1000.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2024-08-20</Dt></Dt></Bal>
<Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">881.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2024-08-20</Dt></Dt></Bal>
<Ntry><Amt Ccy="EUR">119.00</Amt><CdtDbtInd>DBIT</CdtDbtInd><RvslInd>true</RvslInd><Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>2024-08-20</Dt></BookgDt><ValDt><Dt>2024-08-20</Dt></ValDt><AcctSvcrRef>DATEV-RL-1</AcctSvcrRef>
<NtryDtls><TxDtls><RltdPties><Dbtr><Pty><Nm>Zahlung DATEV Kunde</Nm></Pty></Dbtr></RltdPties>
<RmtInf><Ustrd>RUECKLASTSCHRIFT ${inv7.number}</Ustrd></RmtInf><RtrInf><Rsn><Cd>MD06</Cd></Rsn></RtrInf></TxDtls></NtryDtls></Ntry>
</Stmt></BkToCstmrStmt></Document>`;
    const up = await admin.post('/bank/statements', { name: 'datev-rueck.xml', data: Buffer.from(xml).toString('base64') });
    assert.equal(up.status, 201, JSON.stringify(up.data));
    const line = (await admin.get('/bank/lines?state=open')).data.items.find((x) => x.bankRef === 'DATEV-RL-1');
    assert.ok(line);
    const r = await admin.post(`/bank/lines/${line.id}/return`, { paymentId: pay.id });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.mode, 'reversed');
    const inv = (await admin.get(`/models/invoice/${inv7.id}`)).data;
    assert.equal(inv.state, 'posted');
    assert.equal(Number(inv.amountResidual), 119);
    const done = (await admin.get('/bank/lines?state=done')).data.items.find((x) => x.id === line.id);
    assert.equal(done.state, 'matched', 'Rücklastschrift ist der Rückbuchung zugeordnet');
    assert.match(done.note, /zurückgebucht/);
    assert.match(JSON.stringify((await admin.get(`/models/invoice/${inv7.id}/history`)).data), /Rücklastschrift am 20\.08\.2024.*MD06/);
    assert.equal((await admin.post(`/bank/lines/${line.id}/return`, { paymentId: pay.id })).status, 409, 'nur einmal');
    const e = await out('2024-08-11', '2024-08-31');
    assert.equal(e.status, 200, JSON.stringify(e.data));
    const l = rows(textOf(e));
    assert.equal(l.length, 1, l.join('\n'));
    assert.ok(l[0].startsWith(`119,00;"H";"EUR";;;;1200;${kunde.debitorNumber};;2008;"${inv7.number}";`), l[0]);
  });

  test('Kleindifferenz wird nicht übergeben (Hinweis); ohne Debitorennummer klare Meldung; Monteur darf nicht', async () => {
    const inv5 = await invoice(kunde.id, [[1000, 19]], '2024-06-03');
    const r5 = await act('invoice', inv5.id, 'pay', { date: '2024-06-12', amount: '1189', rest: 'difference' });
    assert.equal(r5.status, 200, JSON.stringify(r5.data));
    const r = await out('2024-06-01', '2024-06-30');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const l = rows(textOf(r));
    assert.equal(l.length, 1);
    assert.ok(l[0].startsWith('1189,00;"S"'));
    const rec = (await admin.get('/models/datev_payment_export?limit=1')).data.items[0];
    assert.match(rec.warnings, new RegExp(`${inv5.number}.*Kleindifferenz über 1,00 EUR`));
    assert.equal((await admin.post('/models/datev_payment_export/list-actions/payments', { from: '2024-07-01', to: '2024-06-01' })).status, 400);
    await admin.patch('/models/company/1', { datevConsultantNumber: null });
    // Beraternummer fehlt: Datei trotzdem, mit Hinweis in der Meldung
    const inv6 = await invoice(kunde.id, [[100, 19]], '2024-07-01');
    await act('invoice', inv6.id, 'pay', { date: '2024-07-03', amount: '119', rest: 'open' });
    const r6 = await out('2024-07-01', '2024-07-31');
    assert.equal(r6.status, 200);
    assert.match(r6.data.message, /Beraternummer|Berater- und Mandantennummer/);
    await admin.patch('/models/company/1', { datevConsultantNumber: '1234567' });
    const roles = (await admin.get('/models/role?limit=50')).data.items;
    await admin.post('/models/user', { name: 'Zahl Monteur', login: 'zahl.monteur@example.com', password: 'geheim-1234', companyId: 1, roleIds: [roles.find((x) => x.name === 'Monteur').id] });
    const m = await login('zahl.monteur@example.com', 'geheim-1234');
    assert.equal((await m.post('/models/datev_payment_export/list-actions/payments', { from: '2024-05-01', to: '2024-05-31' })).status, 403);
  });

  test('Logikprüfung 7 und 13: Lieferant mit Skonto bezahlt – Bank zahlt weniger, Skonto auf „Erhaltene Skonti“; kein Export über zwei Wirtschaftsjahre', async () => {
    const b = (await admin.post('/models/vendor_bill', { partnerId: lieferant.id, vendorRef: 'DATEV-SKONTO-1', invoiceDate: '2024-03-04' })).data;
    await admin.post('/models/vendor_bill_line', { billId: b.id, description: 'Material', quantity: '1', unitPrice: '200', taxRate: '19' });
    assert.equal((await act('vendor_bill', b.id, 'approve', {})).status, 200);
    assert.equal((await act('vendor_bill', b.id, 'pay', { paidAt: '2024-03-11', discount: '238' })).status, 400, 'Skonto nicht so hoch wie die Rechnung');
    const paid = await act('vendor_bill', b.id, 'pay', { paidAt: '2024-03-11', discount: '4.76' });
    assert.equal(paid.status, 200, JSON.stringify(paid.data));
    assert.match(paid.data.message, /gezahlt 233,24\s€, Skonto 4,76\s€/);
    const r = await out('2024-03-01', '2024-03-31');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const l = rows(textOf(r));
    const K = lieferant.creditorNumber;
    assert.ok(l.some((x) => x.startsWith(`233,24;"S";"EUR";;;;${K};1200;;1103;"DATEV-SKONTO-1";`)), l.join('\n'));
    assert.ok(l.some((x) => x.startsWith(`4,76;"S";"EUR";;;;${K};3736;;1103;"DATEV-SKONTO-1";`)), l.join('\n'));
    // zurück auf offen geht nach der Übergabe nicht; vorher setzt „zurücknehmen“ das Skonto zurück (Datenbank)
    const b2 = (await admin.post('/models/vendor_bill', { partnerId: lieferant.id, vendorRef: 'DATEV-SKONTO-2', invoiceDate: '2024-03-05' })).data;
    await admin.post('/models/vendor_bill_line', { billId: b2.id, description: 'Material', quantity: '1', unitPrice: '100', taxRate: '19' });
    await act('vendor_bill', b2.id, 'approve', {});
    await act('vendor_bill', b2.id, 'pay', { paidAt: '2024-03-12', discount: '2.38' });
    assert.equal((await act('vendor_bill', b2.id, 'unpay')).data.record.discount, '0.00');
    // Wirtschaftsjahr ab Juli: Juni und Juli gehören zu verschiedenen Jahren
    assert.equal((await admin.patch('/models/company/1', { fiscalYearStart: 7 })).status, 200);
    try {
      const split = await out('2024-06-15', '2024-07-15');
      assert.equal(split.status, 400);
      assert.match(split.data.message, /zwei Wirtschaftsjahre.*bis 30\.06\.2024 und ab 01\.07\.2024/);
      const inv8 = await invoice(kunde.id, [[100, 19]], '2024-09-01');
      await act('invoice', inv8.id, 'pay', { date: '2024-09-02', amount: '119', rest: 'open' });
      const fy = await out('2024-09-01', '2024-09-02');
      assert.equal(fy.status, 200, JSON.stringify(fy.data));
      assert.match(textOf(fy).split('\r\n')[0], /;20240701;4;20240901;20240902;/, 'Beginn des Wirtschaftsjahres im Kopf');
    } finally {
      await admin.patch('/models/company/1', { fiscalYearStart: 1 });
    }
    assert.equal((await admin.patch('/models/company/1', { fiscalYearStart: 13 })).status, 400);
  });

  test('Teilzahlungen an Lieferanten: Rest bleibt offen, Skonto auf die letzte Zahlung, DATEV je Zahlung, Rückbuchung, Bankabgleich, Erstattung', async () => {
    const K = lieferant.creditorNumber;
    const b = (await admin.post('/models/vendor_bill', { partnerId: lieferant.id, vendorRef: 'TEIL-RG-1', invoiceDate: '2024-10-01' })).data;
    await admin.post('/models/vendor_bill_line', { billId: b.id, description: 'Material', quantity: '1', unitPrice: '400', taxRate: '19' });
    assert.equal((await act('vendor_bill', b.id, 'approve', {})).status, 200);
    // erste Teilzahlung: Rechnung bleibt freigegeben, Rest offen
    let r = await act('vendor_bill', b.id, 'pay', { paidAt: '2024-10-10', amount: '200' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /Teilzahlung über 200,00\s€ erfasst – offen noch 276,00\s€/);
    assert.deepEqual([r.data.record.state, r.data.record.amountPaid, r.data.record.amountResidual, r.data.record.paidAt], ['approved', '200.00', '276.00', null]);
    // mehr als offen geht nicht; „bezahlt“ von Hand auch nicht
    assert.equal((await act('vendor_bill', b.id, 'pay', { paidAt: '2024-10-11', amount: '300' })).status, 409);
    assert.equal((await admin.patch(`/models/vendor_bill/${b.id}`, { state: 'paid' })).status >= 400, true);
    // Rest mit 2 % Skonto (auf die ganze Rechnung)
    r = await act('vendor_bill', b.id, 'pay', { paidAt: '2024-10-15', amount: '266.48', discount: '9.52' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual([r.data.record.state, r.data.record.amountPaid, r.data.record.discount, r.data.record.amountResidual, r.data.record.paidAt], ['paid', '466.48', '9.52', '0.00', '2024-10-15']);
    const pays = (await admin.get(`/models/vendor_bill_payment?f.billId=${b.id}&order=id`)).data.items;
    assert.deepEqual(pays.map((p) => [p.date, p.amount, p.discount]).sort(), [['2024-10-10', '200.00', '0.00'], ['2024-10-15', '266.48', '9.52']]);
    // zurück in die Prüfung erst ohne Zahlungen
    assert.equal((await act('vendor_bill', b.id, 'reset')).status, 409);
    // DATEV: jede Zahlung eine Bankbuchung, Skonto mit der letzten
    r = await out('2024-10-01', '2024-10-31');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    let l = rows(textOf(r));
    const has = (s) => assert.ok(l.some((x) => x.startsWith(s)), `${s}\n${l.join('\n')}`);
    has(`200,00;"S";"EUR";;;;${K};1200;;1010;"TEIL-RG-1";`);
    has(`266,48;"S";"EUR";;;;${K};1200;;1510;"TEIL-RG-1";`);
    has(`9,52;"S";"EUR";;;;${K};3736;;1510;"TEIL-RG-1";`);
    assert.equal((await admin.get('/models/datev_payment_export?limit=1')).data.items[0].vendorPayments, 2);
    // übergeben: nicht löschen, nicht alle auf einmal zurücknehmen – an der Zahlung rückbuchen
    const first = pays.find((p) => p.date === '2024-10-10');
    assert.equal((await admin.del(`/models/vendor_bill_payment/${first.id}`)).status, 409);
    const unpay = await act('vendor_bill', b.id, 'unpay');
    assert.equal(unpay.status, 409);
    assert.match(unpay.data.message, /schon an DATEV übergeben/);
    r = await act('vendor_bill_payment', first.id, 'remove', { date: '2024-10-20' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /rückgebucht/);
    const after = (await admin.get(`/models/vendor_bill/${b.id}`)).data;
    assert.deepEqual([after.state, after.amountResidual, after.paidAt], ['approved', '200.00', null]);
    assert.equal((await act('vendor_bill_payment', first.id, 'remove', { date: '2024-10-21' })).status, 409, 'nur einmal');
    const back = await act('vendor_bill', b.id, 'reset');
    assert.equal(back.status, 409, 'freigegeben, aber mit Zahlungen');
    assert.match(back.data.message, /Zahlungen|DATEV/);
    r = await out('2024-10-01', '2024-10-31');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    l = rows(textOf(r));
    has(`200,00;"H";"EUR";;;;${K};1200;;2010;"TEIL-RG-1";`);
    assert.match(r.data.message, /1 Rückbuchung/);
    // Bankabgleich: Abbuchung mit der Rechnungsnummer, kleiner als offen → Teilzahlung
    const own = String((await admin.get('/models/company/1')).data.iban).replace(/\s/g, '');
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"><BkToCstmrStmt><GrpHdr><MsgId>TZ1</MsgId><CreDtTm>2024-11-05T18:00:00</CreDtTm></GrpHdr>
<Stmt><Id>DATEV-TEIL-1</Id><ElctrncSeqNb>1</ElctrncSeqNb><Acct><Id><IBAN>${own}</IBAN></Id></Acct>
<Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">1000.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2024-11-05</Dt></Dt></Bal>
<Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">880.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2024-11-05</Dt></Dt></Bal>
<Ntry><Amt Ccy="EUR">120.00</Amt><CdtDbtInd>DBIT</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>2024-11-05</Dt></BookgDt><ValDt><Dt>2024-11-05</Dt></ValDt><AcctSvcrRef>DATEV-TZ-1</AcctSvcrRef>
<NtryDtls><TxDtls><RltdPties><Cdtr><Pty><Nm>Zahlung DATEV Lieferant</Nm></Pty></Cdtr></RltdPties>
<RmtInf><Ustrd>TEILZAHLUNG RE TEIL-RG-1</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>
</Stmt></BkToCstmrStmt></Document>`;
    const up = await admin.post('/bank/statements', { name: 'datev-teil.xml', data: Buffer.from(xml).toString('base64') });
    assert.equal(up.status, 201, JSON.stringify(up.data));
    const line = (await admin.get('/bank/lines?state=open')).data.items.find((x) => x.bankRef === 'DATEV-TZ-1');
    assert.ok(line, 'Teilzahlung wird nicht automatisch zugeordnet');
    const sug = line.suggestions.find((x) => x.model === 'vendor_bill' && x.id === b.id);
    assert.ok(sug, JSON.stringify(line.suggestions));
    assert.equal(sug.amount, 120);
    assert.match(sug.reason, /Teilzahlung/);
    const m = await admin.post(`/bank/lines/${line.id}/assign`, { items: [{ model: 'vendor_bill', id: b.id }] });
    assert.equal(m.status, 200, JSON.stringify(m.data));
    assert.equal(m.data.state, 'matched');
    assert.deepEqual(['approved', '80.00'], ((x) => [x.state, x.amountResidual])((await admin.get(`/models/vendor_bill/${b.id}`)).data));
    const done = (await admin.get('/bank/lines?state=done')).data.items.find((x) => x.id === line.id);
    assert.deepEqual(done.assigned.map((a) => [a.model, a.id, a.amount]), [['vendor_bill', b.id, 120]]);
    assert.equal((await admin.post(`/bank/lines/${line.id}/unassign`)).data.removed, 1);
    assert.equal((await admin.get(`/models/vendor_bill/${b.id}`)).data.amountResidual, '200.00');
    // Gutschrift des Lieferanten: Erstattung wird negativ gespeichert, DATEV Bank an Kreditor
    const c = (await admin.post('/models/vendor_bill', { partnerId: lieferant.id, vendorRef: 'TEIL-GS-1', invoiceDate: '2024-12-02' })).data;
    await admin.post('/models/vendor_bill_line', { billId: c.id, description: 'Rücksendung', quantity: '1', unitPrice: '-100', taxRate: '19' });
    assert.equal((await act('vendor_bill', c.id, 'approve', {})).status, 200);
    assert.equal((await act('vendor_bill', c.id, 'pay', { paidAt: '2024-12-09', discount: '1' })).status, 400, 'kein Skonto auf Gutschriften');
    r = await act('vendor_bill', c.id, 'pay', { paidAt: '2024-12-09' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /Erstattung über 119,00\s€/);
    assert.deepEqual([r.data.record.state, r.data.record.amountPaid], ['paid', '-119.00']);
    r = await out('2024-12-01', '2024-12-31');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    l = rows(textOf(r));
    has(`119,00;"H";"EUR";;;;${K};1200;;0912;"TEIL-GS-1";`);
  });

  test('Logikprüfung 2, Punkte 5 und 6: Erstattung des Lieferanten im Bankabgleich; Rechnung minus Gutschrift in einer Überweisung', async (t) => {
    const cl = new pg.Client(DB);
    await cl.connect();
    t.after(() => cl.end().catch(() => {}));
    const own = String((await admin.get('/models/company/1')).data.iban).replace(/\s/g, '');
    let seq = 0;
    const up = async (entries) => {
      seq++;
      const day = '2025-03-14';
      const close = entries.reduce((a, e) => a + (e.cd === 'CRDT' ? 1 : -1) * e.amount, 5000);
      const party = (e) => (e.cd === 'CRDT' ? `<Dbtr><Pty><Nm>${e.name}</Nm></Pty></Dbtr>` : `<Cdtr><Pty><Nm>${e.name}</Nm></Pty></Cdtr>`);
      const ntry = entries.map((e) => `<Ntry><Amt Ccy="EUR">${e.amount.toFixed(2)}</Amt><CdtDbtInd>${e.cd}</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>${day}</Dt></BookgDt><ValDt><Dt>${day}</Dt></ValDt><AcctSvcrRef>${e.ref}</AcctSvcrRef>
<NtryDtls><TxDtls><RltdPties>${party(e)}</RltdPties><RmtInf><Ustrd>${e.text}</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>`).join('\n');
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"><BkToCstmrStmt><GrpHdr><MsgId>LG56-${seq}</MsgId><CreDtTm>${day}T18:00:00</CreDtTm></GrpHdr>
<Stmt><Id>LG56-${seq}</Id><ElctrncSeqNb>${seq}</ElctrncSeqNb><Acct><Id><IBAN>${own}</IBAN></Id></Acct>
<Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">5000.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>${day}</Dt></Dt></Bal>
<Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">${close.toFixed(2)}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>${day}</Dt></Dt></Bal>
${ntry}
</Stmt></BkToCstmrStmt></Document>`;
      const r = await admin.post('/bank/statements', { name: `lg56-${seq}.xml`, data: Buffer.from(xml).toString('base64') });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      return r.data.statements[0];
    };
    const lineOf = async (ref) => (await admin.get('/bank/lines?state=all')).data.items.find((l) => l.bankRef === ref);
    const vbill = async (ref, price) => {
      const b = (await admin.post('/models/vendor_bill', { partnerId: lieferant.id, vendorRef: ref, invoiceDate: '2025-03-03' })).data;
      await admin.post('/models/vendor_bill_line', { billId: b.id, description: price < 0 ? 'Rücksendung' : 'Material', quantity: '1', unitPrice: String(price), taxRate: '19' });
      const ok = await act('vendor_bill', b.id, 'approve', {});
      assert.equal(ok.status, 200, JSON.stringify(ok.data));
      return (await admin.get(`/models/vendor_bill/${b.id}`)).data;
    };

    // Punkt 5: Der Lieferant erstattet eine Gutschrift – Zahlungseingang, wird über Nummer und Betrag zugeordnet
    const gs = await vbill('LG5-GS-1', -200);
    assert.equal(gs.amountResidual, '-238.00');
    const gs2 = await vbill('LG5-GS-2', -100);
    let items = (await admin.get('/bank/open-items?kind=in&q=LG5-GS-2')).data.items;
    assert.ok(items.some((i) => i.model === 'vendor_bill' && i.id === gs2.id && i.amount === 119 && /Erstattung/.test(i.label)), JSON.stringify(items));
    let st = await up([{ amount: 238, cd: 'CRDT', ref: 'LG5-IN-1', name: 'Zahlung DATEV Lieferant', text: 'ERSTATTUNG GUTSCHRIFT LG5-GS-1' }]);
    assert.equal(st.matched, 1, JSON.stringify(st));
    let line = await lineOf('LG5-IN-1');
    assert.equal(line.state, 'matched');
    assert.deepEqual(line.assigned.map((a) => [a.model, a.id, a.amount]), [['vendor_bill', gs.id, 238]]);
    assert.deepEqual(((b) => [b.state, b.amountPaid, b.amountResidual])((await admin.get(`/models/vendor_bill/${gs.id}`)).data), ['paid', '-238.00', '0.00']);
    // ohne Nummer, nur der Betrag: Vorschlag, nicht automatisch
    st = await up([{ amount: 119, cd: 'CRDT', ref: 'LG5-IN-2', name: 'Irgendwer', text: 'Erstattung' }]);
    assert.equal(st.matched, 0);
    line = await lineOf('LG5-IN-2');
    assert.ok(line.suggestions.some((x) => x.model === 'vendor_bill' && x.id === gs2.id), JSON.stringify(line.suggestions));
    assert.equal((await admin.post(`/bank/lines/${line.id}/assign`, { items: [{ model: 'vendor_bill', id: gs2.id }] })).data.state, 'matched');

    // Punkt 6, Kunde: Rechnung minus Gutschrift (Storno einer bezahlten Rechnung) in einer Überweisung
    const a = await invoice(kunde.id, [[1000, 19]], '2025-03-03');
    const b = await invoice(kunde.id, [[200, 19]], '2025-03-03');
    assert.equal((await act('invoice', b.id, 'pay', { date: '2025-03-05', amount: '238', rest: 'open' })).status, 200);
    const rev = await act('invoice', b.id, 'reverse');
    assert.equal(rev.status, 200, JSON.stringify(rev.data));
    const cn = (await admin.get(`/models/invoice/${rev.data.open.id}`)).data;
    assert.deepEqual([cn.kind, cn.state, cn.amountResidual], ['credit_note', 'posted', '238.00'], 'Erstattung offen');
    // die Gutschrift allein kann einen Zahlungseingang nicht ausgleichen
    st = await up([{ amount: 952, cd: 'CRDT', ref: 'LG6-IN-0', name: 'Zahlung DATEV Kunde', text: 'Zahlung ohne Angaben' }]);
    line = await lineOf('LG6-IN-0');
    let r = await admin.post(`/bank/lines/${line.id}/assign`, { items: [{ model: 'invoice', id: cn.id }] });
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.match(r.data.message, /Verrechnung/);
    await admin.post(`/bank/lines/${line.id}/ignore`, { note: 'Test' });
    // beide Nummern im Verwendungszweck, netto passt: automatisch, beide ausgeglichen
    st = await up([{ amount: 952, cd: 'CRDT', ref: 'LG6-IN-1', name: 'Zahlung DATEV Kunde', text: `${a.number} abzgl. Gutschrift ${cn.number}` }]);
    assert.equal(st.matched, 1, JSON.stringify(st));
    line = await lineOf('LG6-IN-1');
    assert.equal(line.state, 'matched');
    assert.equal(Number(line.matchedAmount), 952);
    assert.deepEqual(line.assigned.map((x) => [x.id, x.amount]).sort((p, q) => p[0] - q[0]), [[a.id, 1190], [cn.id, 238]].sort((p, q) => p[0] - q[0]));
    assert.equal((await admin.get(`/models/invoice/${a.id}`)).data.state, 'paid');
    assert.equal((await admin.get(`/models/invoice/${cn.id}`)).data.state, 'paid');
    // die Datenbank lässt die Gutschrift nicht allein am Umsatz stehen
    const payA = (await cl.query('SELECT id FROM invoice_payments WHERE invoice_id = $1 AND bank_line_id = $2', [a.id, line.id])).rows[0];
    await assert.rejects(cl.query('DELETE FROM invoice_payments WHERE id = $1', [payA.id]), /Verrechnung/);
    // Zuordnung lösen nimmt beide zurück
    assert.equal((await admin.post(`/bank/lines/${line.id}/unassign`)).data.removed, 2);
    assert.equal((await admin.get(`/models/invoice/${cn.id}`)).data.amountResidual, '238.00');
    // von Hand: Gutschrift und Rechnung zusammen (Reihenfolge egal)
    r = await admin.post(`/bank/lines/${line.id}/assign`, { items: [{ model: 'invoice', id: a.id }, { model: 'invoice', id: cn.id }] });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.state, 'matched');

    // Punkt 6, Lieferant: Eingangsrechnung minus Gutschrift des Lieferanten in einer Abbuchung
    const rg = await vbill('LG6-RG-1', 400); // unter der Freigabegrenze
    const lgs = await vbill('LG6-GS-1', -100);
    items = (await admin.get('/bank/open-items?kind=out&q=LG6-GS-1')).data.items;
    assert.ok(items.some((i) => i.model === 'vendor_bill' && i.id === lgs.id && i.net === true && /^Verrechnen: /.test(i.label)), JSON.stringify(items));
    st = await up([{ amount: 357, cd: 'DBIT', ref: 'LG6-OUT-1', name: 'Zahlung DATEV Lieferant', text: 'RE LG6-RG-1 ./. GS LG6-GS-1' }]);
    assert.equal(st.matched, 1, JSON.stringify(st));
    line = await lineOf('LG6-OUT-1');
    assert.equal(line.state, 'matched');
    assert.deepEqual(((x) => [x.state, x.amountResidual])((await admin.get(`/models/vendor_bill/${rg.id}`)).data), ['paid', '0.00']);
    assert.deepEqual(((x) => [x.state, x.amountResidual])((await admin.get(`/models/vendor_bill/${lgs.id}`)).data), ['paid', '0.00']);
    // DATEV: zwei Bankbuchungen, netto die Abbuchung
    r = await out('2025-03-01', '2025-03-31');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const l = rows(textOf(r));
    const has = (x) => assert.ok(l.some((y) => y.startsWith(x)), `${x}\n${l.join('\n')}`);
    has(`476,00;"S";"EUR";;;;${lieferant.creditorNumber};1200;;1403;"LG6-RG-1";`);
    has(`119,00;"H";"EUR";;;;${lieferant.creditorNumber};1200;;1403;"LG6-GS-1";`);
  });
});

describe('Leistungsvorgaben: Kontingent, Tagesvorgabe, Tagesleistung, Bonus, Freigabe, Lohnexport', () => {
  const berlin = (d) => d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  const ago = (n) => berlin(new Date(Date.now() - n * 86_400_000));
  const inDays = (n) => berlin(new Date(Date.now() + n * 86_400_000));
  const act = (model, id, key, body = {}) => admin.post(`/models/${model}/${id}/actions/${key}`, body);
  const textOf = (r) => new TextDecoder('windows-1252').decode(Buffer.from(r.data.file.base64, 'base64'));
  let max, mia, dieter, maxEmp, miaEmp, project, other, erh, anp, quota, tgtMax, tgtMia;

  before(async () => {
    const roles = (await admin.get('/models/role?limit=50')).data.items;
    const role = (n) => roles.find((r) => r.name === n).id;
    const mk = async (name, loginName, roleName) => (await admin.post('/models/user', { name, login: loginName, password: 'geheim-1234', companyId: 1, roleIds: [role(roleName)] })).data;
    const uMax = await mk('Max Leistung', 'max.leistung@example.com', 'Monteur');
    const uMia = await mk('Mia Leistung', 'mia.leistung@example.com', 'Monteur');
    await mk('Dieter Dispo', 'dieter.leistung@example.com', 'Disposition');
    maxEmp = (await admin.post('/models/employee', { firstName: 'Max', lastName: 'Leistung', personnelNumber: '7001', weeklyHours: '40', userId: uMax.id, entryDate: '2020-01-01' })).data;
    miaEmp = (await admin.post('/models/employee', { firstName: 'Mia', lastName: 'Leistung', personnelNumber: '7002', weeklyHours: '40', userId: uMia.id, entryDate: '2020-01-01' })).data;
    max = await login('max.leistung@example.com', 'geheim-1234');
    mia = await login('mia.leistung@example.com', 'geheim-1234');
    dieter = await login('dieter.leistung@example.com', 'geheim-1234');
    project = (await admin.post('/models/project', { name: 'Leistungsprojekt Nord' })).data;
    other = (await admin.post('/models/project', { name: 'Anderes Projekt' })).data;
    erh = (await admin.post('/models/work_unit_type', { name: 'Erhebung', unitLabel: 'Stück', bonusRate: '1.50' })).data;
    anp = (await admin.post('/models/work_unit_type', { name: 'Anpassung', unitLabel: 'Stück', bonusRate: '4' })).data;
  });

  test('Kontingent: Name aus Projekt und Leistungsart, Plausibilitätsprüfung, erledigte Menge zählt mit', async () => {
    assert.equal((await admin.post('/models/work_quota', { projectId: project.id, unitTypeId: erh.id, quantity: '0', dateFrom: ago(5), dateTo: inDays(5) })).status, 400);
    assert.equal((await admin.post('/models/work_quota', { projectId: project.id, unitTypeId: erh.id, quantity: '100', dateFrom: inDays(5), dateTo: ago(5) })).status, 400);
    const r = await admin.post('/models/work_quota', { projectId: project.id, unitTypeId: erh.id, quantity: '400', dateFrom: ago(7), dateTo: inDays(14) });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    quota = r.data;
    assert.equal(quota.name, 'Leistungsprojekt Nord – Erhebung');
    assert.equal(quota.done, 0);
  });

  test('Tagesvorgabe je Monteur: keine Überschneidung, Satz überschreibbar', async () => {
    const t = await admin.post('/models/work_target', { employeeId: maxEmp.id, projectId: project.id, unitTypeId: erh.id, perDay: '20', validFrom: ago(10) });
    assert.equal(t.status, 201, JSON.stringify(t.data));
    tgtMax = t.data;
    assert.match(tgtMax.name, /Max Leistung – Erhebung – Leistungsprojekt Nord/);
    const dup = await admin.post('/models/work_target', { employeeId: maxEmp.id, projectId: project.id, unitTypeId: erh.id, perDay: '25', validFrom: ago(2) });
    assert.equal(dup.status, 409);
    assert.match(dup.data.message, /schon eine Vorgabe/);
    // an einem anderen Projekt oder einer anderen Art ist es kein Konflikt
    assert.equal((await admin.post('/models/work_target', { employeeId: maxEmp.id, projectId: other.id, unitTypeId: erh.id, perDay: '25', validFrom: ago(10) })).status, 201);
    tgtMia = (await admin.post('/models/work_target', { employeeId: miaEmp.id, projectId: project.id, unitTypeId: erh.id, perDay: '15', validFrom: ago(10), bonusRate: '2' })).data;
    assert.equal((await admin.post('/models/work_target', { employeeId: miaEmp.id, projectId: project.id, unitTypeId: anp.id, perDay: '0', validFrom: ago(10) })).status, 400);
  });

  test('Monteur trägt seine Tagesleistung ein: Vorgabe und Bonus werden festgehalten; Eintragen ändert nur den eigenen Wert', async () => {
    const sr = await max.get('/performance/self'); assert.equal(sr.status, 200, JSON.stringify(sr.data));
    const s = sr.data;
    assert.equal(s.targets.length, 2);
    const t = s.targets.find((x) => x.projectId === project.id);
    assert.deepEqual([t.perDay, t.unitLabel, t.bonusRate], [20, 'Stück', 1.5]);
    const entry = (w, extra) => w.post('/performance/self', { projectId: project.id, unitTypeId: erh.id, day: ago(0), quantity: 26, ...extra });
    let r = await entry(max);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.bonus, 9);
    assert.match(r.data.message, /6 über der Vorgabe, Bonus 9,00/);
    // Ändern: unter der Vorgabe → kein Bonus, kein zweiter Datensatz
    r = await entry(max, { quantity: 18 });
    assert.equal(r.data.bonus, 0);
    assert.match(r.data.message, /noch 2 bis zur Vorgabe/);
    r = await entry(max, { quantity: 26, note: 'Siedlung Süd' });
    const mine = (await max.get('/performance/self')).data;
    assert.equal(mine.outputs.filter((o) => o.day === ago(0)).length, 1);
    assert.equal(mine.month.bonus >= 9, true);
    // Mia: eigener Satz 2,00 €
    r = await entry(mia, { quantity: 25 });
    assert.equal(r.data.bonus, 20);
    // ohne Vorgabe / Zukunft / zu alt
    assert.equal((await max.post('/performance/self', { projectId: project.id, unitTypeId: anp.id, day: ago(0), quantity: 5 })).status, 409);
    assert.equal((await max.post('/performance/self', { projectId: project.id, unitTypeId: erh.id, day: inDays(1), quantity: 5 })).status, 400);
    assert.equal((await max.post('/performance/self', { projectId: project.id, unitTypeId: erh.id, day: ago(8), quantity: 5 })).status, 409);
    assert.equal((await max.post('/performance/self', { projectId: project.id, unitTypeId: erh.id, day: ago(1), quantity: -3 })).status, 400);
    // Stückzahl am Vortag ohne Bonus (genau Vorgabe)
    r = await entry(max, { day: ago(1), quantity: 20 });
    assert.equal(r.data.bonus, 0);
    assert.match(r.data.message, /Vorgabe erreicht/);
    // Kontingent zählt mit: 26 + 20 + 25
    assert.equal((await admin.get(`/models/work_quota/${quota.id}`)).data.done, 71);
  });

  test('Freigabe: nur Disposition/Personal, freigegebene Tage sind gesperrt, Rücknahme möglich', async () => {
    const list = (await admin.get(`/models/work_output?f.employeeId=${maxEmp.id}&limit=50`)).data.items;
    const o = list.find((x) => x.day === ago(0));
    assert.equal(o.bonusAmount, '9.00');
    assert.equal(o.target, 20);
    assert.equal(o.state, 'entered');
    const byWorker = await max.post(`/models/work_output/${o.id}/actions/approve`, {});
    assert.equal(byWorker.status >= 400, true);
    const month = ago(0).slice(0, 7) + '-01';
    const bulk = await dieter.post('/models/work_output/list-actions/approve_month', { month });
    assert.equal(bulk.status, 200, JSON.stringify(bulk.data));
    assert.match(bulk.data.message, /Tagesleistungen freigegeben, Bonus zusammen/);
    const after = (await admin.get(`/models/work_output/${o.id}`)).data;
    assert.equal(after.state, 'approved');
    assert.ok(after.approvedAt && after.approvedBy);
    // gesperrt
    assert.equal((await max.post('/performance/self', { projectId: project.id, unitTypeId: erh.id, day: ago(0), quantity: 40 })).status, 409);
    assert.equal((await admin.patch(`/models/work_output/${o.id}`, { quantity: '40' })).status >= 400, true);
    assert.equal((await admin.del(`/models/work_output/${o.id}`)).status, 409);
    // zweiter Lauf: nichts mehr offen
    assert.match((await dieter.post('/models/work_output/list-actions/approve_month', { month })).data.message, /Nichts freizugeben/);
    // zurücknehmen und wieder ändern
    assert.equal((await act('work_output', o.id, 'reopen')).status, 200);
    assert.equal((await max.post('/performance/self', { projectId: project.id, unitTypeId: erh.id, day: ago(0), quantity: 26 })).status, 200);
    assert.equal((await max.post('/models/work_output/list-actions/approve_month', { month })).status >= 400, true, 'Monteur gibt nicht frei');
    assert.equal((await dieter.post('/models/work_output/list-actions/approve_month', { month })).status, 200);
  });

  test('Übersicht für die Disposition: Stand, Bedarf je Tag, Prognose; Monteure dürfen nicht', async () => {
    assert.equal((await max.get('/performance/overview')).status, 403);
    const o = (await dieter.get('/performance/overview')).data;
    const q = o.quotas.find((x) => x.id === quota.id);
    assert.equal(q.done, 71);
    assert.equal(q.remaining, 329);
    assert.ok(q.workdaysLeft >= 8 && q.workdaysLeft <= 11, `Werktage ${q.workdaysLeft}`);
    assert.equal(q.neededPerDay, Math.ceil(329 / q.workdaysLeft));
    assert.equal(q.plannedPerDay, 35, 'Vorgaben von Max (20) und Mia (15)');
    assert.equal(q.status, 'ok', 'Prognose 71 + 35 × Resttage reicht für 400');
    const big = (await admin.post('/models/work_quota', { projectId: project.id, unitTypeId: erh.id, quantity: '5000', dateFrom: ago(7), dateTo: inDays(14) })).data;
    assert.equal((await dieter.get('/performance/overview')).data.quotas.find((x) => x.id === big.id).status, 'behind');
    assert.equal((await admin.patch(`/models/work_quota/${big.id}`, { active: false })).status, 200);
    const p = o.people.find((x) => x.name === 'Max Leistung');
    assert.ok(p.quantity >= 46 && p.approved >= 9);
  });

  test('Lohnexport: freigegebener Bonus als Betrag mit eigener Lohnart; ohne Lohnart Hinweis; danach gesperrt', async () => {
    await admin.patch('/models/company/1', { email: 'rechnung@test.example', phone: '0231 123', vatId: 'DE123456789', iban: 'DE89370400440532013000', street: 'Industriestr. 5', zip: '44147', city: 'Dortmund', datevConsultantNumber: '1234567', datevClientNumber: '12345', lodasHoursWageType: '100', lodasHoursMode: 'sum', lodasBonusWageType: null, lodasCostCenters: false });
    const month = ago(0).slice(0, 7) + '-15';
    const run = () => admin.post('/models/payroll_export/list-actions/lodas', { month });
    const pv = await admin.get(`/payroll/preview?month=${month.slice(0, 7)}`);
    assert.equal(pv.status, 200, JSON.stringify(pv.data));
    assert.ok(pv.data.warnings.some((w) => /Für den Leistungsbonus fehlt die LODAS-Lohnart/.test(w)), JSON.stringify(pv.data.warnings));
    const first = await run();
    assert.ok([200, 400].includes(first.status), 'ohne Lohnart wird der Bonus nicht übergeben');
    if (first.status === 200) assert.ok(!textOf(first).includes(';02;930;'));
    let r;
    const approved = (await admin.get(`/models/work_output?f.employeeId=${maxEmp.id}&f.state=approved&limit=100`)).data.items;
    const sum = approved.reduce((n, x) => n + Number(x.bonusAmount), 0);
    assert.ok(sum >= 9);
    assert.ok(approved.every((x) => x.exportedIn === null), 'noch nicht übergeben');
    await admin.patch('/models/company/1', { lodasBonusWageType: '930' });
    r = await run();
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const t = textOf(r);
    const de = (n) => n.toFixed(2).replace('.', ',');
    assert.match(t, new RegExp(`\\r\\n21;01\\.\\d\\d\\.\\d{4};7001;${de(sum)};02;930;`));
    assert.match(t, /;7002;20,00;02;930;/);
    assert.match(r.data.message, /Leistungsbonus/);
    const done = (await admin.get(`/models/work_output?f.employeeId=${maxEmp.id}&f.state=approved&limit=100`)).data.items;
    assert.ok(done.every((x) => x.exportedIn), 'als übergeben markiert');
    // gesperrt und nicht doppelt
    assert.equal((await act('work_output', done[0].id, 'reopen')).status >= 400, true);
    assert.equal((await admin.del(`/models/work_output/${done[0].id}`)).status, 409);
    const again = await run();
    assert.ok(again.status === 400 || !textOf(again).includes(';02;930;'), 'nichts doppelt übergeben');
    await admin.patch('/models/company/1', { lodasBonusWageType: null });
  });
});

describe('Leistungsvorgaben: Abwesenheit', () => {
  const berlin = (d) => d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  const ago = (n) => berlin(new Date(Date.now() - n * 86_400_000));
  const act = (model, id, key, body = {}) => admin.post(`/models/${model}/${id}/actions/${key}`, body);
  let worker, emp, project, unit, types;

  before(async () => {
    const roles = (await admin.get('/models/role?limit=50')).data.items;
    const u = (await admin.post('/models/user', { name: 'Abwesend Leistung', login: 'abwesend.leistung@example.com', password: 'geheim-1234', companyId: 1, roleIds: [roles.find((r) => r.name === 'Monteur').id] })).data;
    emp = (await admin.post('/models/employee', { firstName: 'Abwesend', lastName: 'Leistung', weeklyHours: '40', userId: u.id, entryDate: '2020-01-01' })).data;
    worker = await login('abwesend.leistung@example.com', 'geheim-1234');
    project = (await admin.post('/models/project', { name: 'Abwesenheitsprojekt' })).data;
    unit = (await admin.post('/models/work_unit_type', { name: 'Erhebung Abw', unitLabel: 'Stück', bonusRate: '2' })).data;
    await admin.post('/models/work_target', { employeeId: emp.id, projectId: project.id, unitTypeId: unit.id, perDay: '21', validFrom: ago(30) });
    types = (await admin.get('/models/leave_type?limit=50')).data.items;
  });

  test('ganzer Tag abwesend: keine Vorgabe; halber Tag: halbe Vorgabe; nachträgliche Genehmigung bewertet neu', async () => {
    // zwei aufeinanderfolgende Werktage (Abwesenheit gibt es nur an Arbeitstagen) – unabhängig vom Wochentag des Testlaufs
    const isWorkday = (n) => ![0, 6].includes(new Date(`${ago(n)}T12:00:00Z`).getUTCDay());
    let k = 3;
    while (!(isWorkday(k) && isWorkday(k - 1))) k++;
    const D3 = ago(k);
    const D2 = ago(k - 1);
    const put = (day, quantity) => worker.post('/performance/self', { projectId: project.id, unitTypeId: unit.id, day, quantity });
    // Tag vor einer späteren Abwesenheit: 25 geschafft, Vorgabe 21 → Bonus 8
    let r = await put(D3, 25);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.bonus, 8);
    const vacation = types.find((t) => t.kind === 'vacation') ?? types[0];
    const leave = (await admin.post('/models/leave', { employeeId: emp.id, typeId: vacation.id, dateFrom: D3, dateTo: D3 })).data;
    assert.equal((await act('leave', leave.id, 'approve')).status, 200);
    const o = (await admin.get(`/models/work_output?f.employeeId=${emp.id}&limit=20`)).data.items.find((x) => x.day === D3);
    assert.equal(o.target, null, 'Vorgabe entfällt');
    assert.equal(o.bonusAmount, '0.00');
    const s = (await worker.get('/performance/self')).data;
    assert.deepEqual(s.absences.filter((a) => a.day === D3).map((a) => a.part), ['full']);
    // neu eintragen geht an diesem Tag nicht
    r = await put(D3, 30);
    assert.equal(r.status, 409);
    assert.match(r.data.message, /abwesend/);
    // halber Tag: Vorgabe 21 → 11
    const half = (await admin.post('/models/leave', { employeeId: emp.id, typeId: vacation.id, dateFrom: D2, dateTo: D2, dayPart: 'am' })).data;
    assert.equal((await act('leave', half.id, 'approve')).status, 200);
    r = await put(D2, 15);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.target, 11);
    assert.equal(r.data.bonus, 8);
    // Abwesenheit zurückgenommen → Vorgabe wieder da
    assert.equal((await act('leave', leave.id, 'cancel')).status, 200);
    const back = (await admin.get(`/models/work_output?f.employeeId=${emp.id}&limit=20`)).data.items.find((x) => x.day === D3);
    assert.equal(back.target, 21);
    assert.equal(back.bonusAmount, '8.00');
  });
});

describe('Aufträge im Projekt: Einfügen, Zuteilen, Rückmeldung', () => {
  const berlin = (d) => d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  const ago = (n) => berlin(new Date(Date.now() - n * 86_400_000));
  let a, b, workerA, workerB, planner, project, unit, quota;

  before(async () => {
    const roles = (await admin.get('/models/role?limit=50')).data.items;
    const mk = async (first, last, role) => {
      const login_ = `${first}.${last}.auftrag@example.com`.toLowerCase();
      const u = (await admin.post('/models/user', { name: `${first} ${last}`, login: login_, password: 'geheim-1234', companyId: 1, roleIds: [roles.find((r) => r.name === role).id] })).data;
      const e = (await admin.post('/models/employee', { firstName: first, lastName: last, weeklyHours: '40', userId: u.id, entryDate: '2020-01-01' })).data;
      return { emp: e, client: await login(login_, 'geheim-1234') };
    };
    const x = await mk('Anna', 'Auftrag', 'Monteur');
    const y = await mk('Berta', 'Auftrag', 'Monteur');
    const p = await mk('Paula', 'Planer', 'Disposition');
    a = x.emp; workerA = x.client; b = y.emp; workerB = y.client; planner = p.client;
    project = (await admin.post('/models/project', { name: 'Auftragsprojekt' })).data;
    unit = (await admin.post('/models/work_unit_type', { name: 'Anpassung Auftrag', unitLabel: 'Stück', bonusRate: '2' })).data;
    quota = (await admin.post('/models/work_quota', { projectId: project.id, unitTypeId: unit.id, quantity: 100, dateFrom: ago(10), dateTo: ago(-20) })).data;
    await admin.post('/models/work_target', { employeeId: a.id, projectId: project.id, unitTypeId: unit.id, perDay: '2', validFrom: ago(10) });
  });

  const paste = (text) => planner.post('/performance/orders/paste', { projectId: project.id, unitTypeId: unit.id, text });
  const list = async (q = '') => (await planner.get(`/performance/orders?projectId=${project.id}${q}`)).data;

  test('Einfügen aus Excel: mit und ohne Überschriften, Doppelte und leere Zeilen werden gemeldet', async () => {
    let r = await paste('Kennung\tStraße\tPLZ\tOrt\tHinweis\nA-1\tHauptstr. 1\t10115\tBerlin\tKlingel defekt\nA-2\tNebenweg 2\t10117\tBerlin\t\nA-3\tRing 3\t10119\tBerlin\t\nA-1\tHauptstr. 1\t10115\tBerlin\t\n\t\t\t\t');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.created, 3);
    assert.equal(r.data.skipped.length, 1);
    assert.match(r.data.skipped[0].reason, /schon/);
    // ohne Überschrift: Kennung;Straße;PLZ;Ort
    r = await paste('A-4;Weg 4;10120;Berlin\nA-5;Weg 5;10121;Berlin');
    assert.equal(r.data.created, 2);
    // ohne Rechte
    assert.equal((await workerA.post('/performance/orders/paste', { projectId: project.id, unitTypeId: unit.id, text: 'X-1;Weg' })).status, 403);
    const l = await list();
    assert.equal(l.counts.open, 5);
    assert.equal(l.items.find((o) => o.reference === 'A-1').name, 'A-1 – Hauptstr. 1, 10115 Berlin');
  });

  test('Planer teilt mehrere Aufträge einem Monteur zu, Umteilen und Zurückgeben gehen jederzeit', async () => {
    const ids = (await list()).items.map((o) => o.id);
    let r = await planner.post('/performance/orders/assign', { ids: ids.slice(0, 3), employeeId: a.id, day: ago(0) });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.assigned, 3);
    assert.equal((await list('&state=assigned')).items.length, 3);
    // umteilen auf B
    r = await planner.post('/performance/orders/assign', { ids: [ids[0]], employeeId: b.id });
    assert.equal(r.data.assigned, 1);
    assert.equal((await workerB.get('/performance/self/orders')).data.todo.length, 1);
    // zurück in den Pool
    r = await planner.post('/performance/orders/assign', { ids: [ids[0]], employeeId: null });
    assert.equal(r.data.assigned, 1);
    assert.equal((await workerB.get('/performance/self/orders')).data.todo.length, 0);
    assert.equal((await list()).counts.open, 3);
    // Monteur darf nicht zuteilen
    assert.equal((await workerA.post('/performance/orders/assign', { ids, employeeId: a.id })).status, 403);
  });

  test('Rückmeldung: erledigt zählt in die Tagesleistung und das Kontingent, nicht erledigt braucht einen Grund und geht zurück in den Pool', async () => {
    const mine = (await workerA.get('/performance/self/orders')).data;
    assert.equal(mine.todo.length, 2);
    const [o1, o2] = mine.todo;
    // fremder Auftrag
    assert.equal((await workerB.post(`/performance/self/orders/${o1.id}/report`, { done: true })).status, 409);
    // nicht erledigt ohne Grund
    let r = await workerA.post(`/performance/self/orders/${o2.id}/report`, { done: false, reason: ' ' });
    assert.equal(r.status, 400);
    r = await workerA.post(`/performance/self/orders/${o2.id}/report`, { done: false, reason: 'Kunde nicht angetroffen' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const back = (await list()).items.find((o) => o.id === o2.id);
    assert.equal(back.state, 'open');
    assert.equal(back.employeeId, null);
    assert.equal(back.notDoneReason, 'Kunde nicht angetroffen');
    assert.equal(back.attempts, 1);
    // erledigt
    r = await workerA.post(`/performance/self/orders/${o1.id}/report`, { done: true });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const out = (await admin.get(`/models/work_output?f.employeeId=${a.id}&limit=20`)).data.items.find((x) => x.day === ago(0));
    assert.equal(out.quantity, 1);
    assert.equal(out.target, 2);
    const q = (await admin.get(`/models/work_quota/${quota.id}`)).data;
    assert.equal(q.done, 1);
    // Rückgängig
    r = await workerA.post(`/performance/self/orders/${o1.id}/reopen`);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal((await admin.get(`/models/work_quota/${quota.id}`)).data.done, 0);
    // zweimal erledigt → Bonus über Vorgabe (2): 3 Aufträge heute
    const ids = (await list('&state=open')).items.map((o) => o.id);
    await planner.post('/performance/orders/assign', { ids, employeeId: a.id });
    const todo = (await workerA.get('/performance/self/orders')).data.todo;
    assert.equal(todo.length, 5);
    for (const t of todo.slice(0, 3)) assert.equal((await workerA.post(`/performance/self/orders/${t.id}/report`, { done: true })).status, 200);
    const out2 = (await admin.get(`/models/work_output?f.employeeId=${a.id}&limit=20`)).data.items.find((x) => x.day === ago(0));
    assert.equal(out2.quantity, 3);
    assert.equal(out2.bonusAmount, '2.00');
  });

  test('Tagesleistung kommt aus den Aufträgen: manuelles Eintragen gesperrt, freigegebener Tag bleibt, erledigte Aufträge lassen sich nicht löschen', async () => {
    let r = await workerA.post('/performance/self', { projectId: project.id, unitTypeId: unit.id, day: ago(0), quantity: 9 });
    assert.equal(r.status, 409);
    assert.match(r.data.message, /Aufträge/);
    const out = (await admin.get(`/models/work_output?f.employeeId=${a.id}&limit=20`)).data.items.find((x) => x.day === ago(0));
    assert.equal((await admin.post(`/models/work_output/${out.id}/actions/approve`, {})).status, 200);
    const todo = (await workerA.get('/performance/self/orders')).data.todo;
    r = await workerA.post(`/performance/self/orders/${todo[0].id}/report`, { done: true });
    assert.equal(r.status, 409);
    assert.match(r.data.message, /freigegeben/);
    const done = (await list('&state=done')).items;
    assert.equal(done.length, 3);
    assert.equal((await admin.del(`/models/work_order/${done[0].id}`)).status, 409);
    // Übersicht zeigt die Aufträge
    const ov = (await planner.get('/performance/overview')).data;
    const qv = ov.quotas.find((x) => x.id === quota.id);
    assert.equal(qv.orders.done, 3);
    assert.equal(qv.orders.assigned, 2);
  });
});

describe('Karte: Standorte aus der Adresse, Projekte und Aufträge', () => {
  let geo, geoCalls, planner, worker, project, unit, partner;
  before(async () => {
    geoCalls = [];
    geo = httpModule.createServer((req, res) => {
      const q = new URL(req.url, 'http://x').searchParams.get('q') ?? '';
      geoCalls.push({ q, ua: req.headers['user-agent'], at: Date.now() });
      res.setHeader('content-type', 'application/json');
      if (/Nirgendwo/.test(q)) return res.end('[]');
      if (/Fehlerstadt/.test(q)) {
        res.statusCode = 500;
        return res.end('{}');
      }
      const n = [...q].reduce((a, c) => a + c.charCodeAt(0), 0);
      res.end(JSON.stringify([{ lat: (50 + (n % 100) / 100).toFixed(6), lon: (8 + (n % 70) / 100).toFixed(6) }]));
    });
    await new Promise((r) => geo.listen(3893, '127.0.0.1', r));
    const roles = (await admin.get('/models/role?limit=50')).data.items;
    const mk = async (name, role) => {
      const u = (await admin.post('/models/user', { name, login: `${name.toLowerCase().replace(/\W/g, '')}.karte@example.com`, password: 'geheim-1234', companyId: 1, roleIds: [roles.find((r) => r.name === role).id] })).data;
      return login(u.login, 'geheim-1234');
    };
    planner = await mk('Karla Karte', 'Disposition');
    worker = await mk('Moritz Karte', 'Monteur');
    partner = (await admin.post('/models/partner', { name: 'Stadtwerke Karte', isCompany: true, street: 'Marktplatz 1', zip: '60311', city: 'Frankfurt' })).data;
    project = (await admin.post('/models/project', { name: 'Kartenprojekt', street: 'Hafenstraße 5', zip: '20457', city: 'Hamburg' })).data;
    unit = (await admin.post('/models/work_unit_type', { name: 'Karte Art', unitLabel: 'Stück' })).data;
    // Karte ist standardmäßig aus (Datenschutz): ohne Modul 404
    assert.equal((await planner.get('/map/points')).status, 404);
    assert.equal((await admin.put('/modules/map', { active: true })).status, 200);
  });
  after(() => geo.close());

  test('Ohne Koordinaten keine Punkte; Adressen abgleichen füllt sie, jede Adresse wird nur einmal angefragt', async () => {
    const pasted = await planner.post('/performance/orders/paste', { projectId: project.id, unitTypeId: unit.id, text: 'K-1;Weg 1;10115;Berlin\nK-2;Weg 1;10115;Berlin\nK-3;Straße 3;99999;Nirgendwo' });
    assert.equal(pasted.data.created, 3, JSON.stringify(pasted.data));
    const noPartnerProject = (await admin.post('/models/project', { name: 'Kartenprojekt Auftraggeber', partnerId: partner.id })).data;
    const noAddress = (await admin.post('/models/project', { name: 'Kartenprojekt ohne Adresse' })).data;
    let r = (await planner.get(`/map/points?projectId=${project.id}`)).data;
    assert.equal(r.projects.length, 0);
    assert.equal(r.missing.projects.todo, 1);
    assert.equal(r.missing.orders.todo, 3);
    assert.match(r.config.tileUrl, /\{z\}/);
    // abgleichen (je Aufruf wenige Datensätze, hier reicht einer)
    let g;
    do {
      g = (await planner.post('/map/geocode', {})).data;
      assert.ok(g.message);
    } while (g.remaining > 0);
    r = (await planner.get(`/map/points?projectId=${project.id}`)).data;
    assert.equal(r.projects.length, 1);
    assert.equal(r.projects[0].address, 'Hafenstraße 5, 20457 Hamburg');
    assert.equal(r.orders.length, 2, 'Berlin gefunden, Nirgendwo nicht');
    assert.equal(r.missing.orders.failed, 1);
    assert.equal(geoCalls.filter((c) => c.q === 'Weg 1, 10115 Berlin').length, 1, 'gleiche Adresse nur einmal angefragt');
    assert.ok(geoCalls.every((c) => /test@example\.com/.test(c.ua)), 'Kontakt im User-Agent');
    // Projekt ohne eigene Adresse nimmt die des Auftraggebers
    const all = (await planner.get('/map/points')).data;
    const viaPartner = all.projects.find((p) => p.id === noPartnerProject.id);
    assert.ok(viaPartner, 'Standort aus Auftraggeber');
    assert.ok(geoCalls.some((c) => /Marktplatz 1/.test(c.q)));
    assert.ok(!all.projects.some((p) => p.id === noAddress.id));
    // erneut abgleichen: nichts mehr zu tun, keine neuen Anfragen
    const before = geoCalls.length;
    g = (await planner.post('/map/geocode', {})).data;
    assert.equal(g.ok + g.failed, 0);
    assert.equal(geoCalls.length, before);
  });

  test('Parallele Abgleiche fragen den Adressdienst trotzdem höchstens einmal je Sekunde an (Audit P6)', async () => {
    const pasted = await planner.post('/performance/orders/paste', { projectId: project.id, unitTypeId: unit.id, text: 'P-1;Gleichzeitig 1;10115;Berlin\nP-2;Gleichzeitig 2;10115;Berlin\nP-3;Gleichzeitig 3;10115;Berlin' });
    assert.equal(pasted.data.created, 3, JSON.stringify(pasted.data));
    const from = geoCalls.length;
    const results = await Promise.all([planner.post('/map/geocode', {}), planner.post('/map/geocode', {})]);
    for (const r of results) assert.equal(r.status, 200, JSON.stringify(r.data));
    const calls = geoCalls.slice(from);
    assert.ok(calls.length >= 3, `${calls.length} Anfragen`);
    const gaps = calls.slice(1).map((c, i) => c.at - calls[i].at);
    assert.ok(gaps.every((g) => g >= 1050), `Abstände ${gaps.join(', ')} ms`);
  });

  test('Von Hand gesetzte Koordinaten bleiben, Adressänderung verwirft sie; „nicht gefunden“ lässt sich erneut versuchen', async () => {
    const o = (await planner.get(`/map/points?projectId=${project.id}`)).data.orders[0];
    let r = await admin.patch(`/models/work_order/${o.id}`, { lat: '52.520000', lng: '13.405000' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    let rec = (await admin.get(`/models/work_order/${o.id}`)).data;
    assert.equal(rec.lat, '52.520000');
    r = await admin.patch(`/models/work_order/${o.id}`, { street: 'Neuer Weg 9' });
    assert.equal(r.status, 200);
    rec = (await admin.get(`/models/work_order/${o.id}`)).data;
    assert.equal(rec.lat, null, 'Adresse geändert → Koordinaten weg');
    // nur eine Koordinate geht nicht
    r = await admin.patch(`/models/work_order/${o.id}`, { lat: '50.1' });
    assert.equal(r.status, 400);
    // gescheiterte Adressen erneut versuchen
    const failed = (await admin.get(`/models/work_order?limit=50&f.projectId=${project.id}`)).data.items.find((x) => x.reference === 'K-3');
    assert.equal((await admin.patch(`/models/work_order/${failed.id}`, { city: 'Fehlerstadt' })).status, 200);
    const e = await planner.post('/map/geocode', {});
    assert.equal(e.status, 503, 'Dienst nicht erreichbar → klare Meldung');
    assert.equal((await admin.patch(`/models/work_order/${failed.id}`, { city: 'Berlin' })).status, 200);
    const again = (await planner.post('/map/geocode', { retryFailed: true })).data;
    assert.ok(again.ok >= 1);
  });

  test('Rechte: Monteur sieht keine Aufträge auf der Karte und rechnet keine Adressen um', async () => {
    const pts = await worker.get('/map/points');
    assert.equal(pts.status, 200);
    assert.equal(pts.data.orders.length, 0, 'Aufträge nur mit Recht');
    assert.equal(pts.data.mayAssign, false);
    assert.equal((await worker.post('/map/geocode', {})).status, 403);
  });
});

describe('Betrieb: Systemstatus und Erinnerung an fehlende Sicherung', () => {
  const sql = async (q, params = []) => {
    const c = new pg.Client(DB);
    await c.connect();
    try {
      return (await c.query(q, params)).rows;
    } finally {
      await c.end();
    }
  };
  let planner;
  before(async () => {
    const roles = (await admin.get('/models/role?limit=50')).data.items;
    const u = (await admin.post('/models/user', { name: 'Ina Betrieb', login: 'ina.betrieb@example.com', password: 'geheim-1234', companyId: 1, roleIds: [roles.find((r) => r.name === 'Disposition').id] })).data;
    planner = await login(u.login, 'geheim-1234');
  });

  test('Status nur für Administratoren: Version, Migrationen, Datenbank, Hinweise', async () => {
    assert.equal((await planner.get('/system/status')).status, 403);
    await sql(`DELETE FROM backup_log`);
    const r = await admin.get('/system/status');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.ok(r.data.version);
    assert.ok(r.data.migrations >= 116);
    assert.ok(r.data.database.size > 0 && r.data.database.tables.length > 0);
    assert.equal(r.data.lastBackupAt, null);
    assert.ok(r.data.warnings.some((w) => /Datensicherung/.test(w)));
    await sql(`INSERT INTO backup_log (kind, ok, size_bytes, location, note) VALUES ('backup', true, 1234, '/backups/x', 'Datenbank')`);
    const ok = (await admin.get('/system/status')).data;
    assert.ok(ok.lastBackupAt);
    assert.equal(ok.backups.length, 1);
    assert.ok(!ok.warnings.some((w) => /Datensicherung/.test(w)));
  });

  test('Erinnerung: erst nach Schonfrist, höchstens einmal am Tag, nicht bei frischer Sicherung', async () => {
    await sql(`DELETE FROM backup_log`);
    const first = (await sql(`SELECT min(created_at) AS t FROM users`))[0].t;
    const count = async () => Number((await sql(`SELECT count(*) AS n FROM notifications WHERE topic = 'system.backup'`))[0].n);
    const base = await count();
    // neue Installation: Schonfrist
    await sql(`UPDATE users SET created_at = now() WHERE id = (SELECT min(id) FROM users)`);
    await sql(`UPDATE users SET created_at = now() - interval '1 hour'`);
    assert.equal((await sql(`SELECT backup_remind() AS n`))[0].n, 0);
    // alte Installation ohne Sicherung: Meldung an Administratoren, einmal am Tag
    await sql(`UPDATE users SET created_at = now() - interval '10 days'`);
    assert.equal((await sql(`SELECT backup_remind() AS n`))[0].n, 1);
    assert.equal(await count(), base + 1);
    assert.equal((await sql(`SELECT backup_remind() AS n`))[0].n, 0, 'nicht noch einmal am selben Tag');
    // frische Sicherung: keine Meldung
    await sql(`DELETE FROM backup_log`);
    await sql(`INSERT INTO backup_log (kind, ok) VALUES ('backup', true)`);
    assert.equal((await sql(`SELECT backup_remind() AS n`))[0].n, 0);
    // fehlgeschlagene Sicherungen zählen nicht
    await sql(`DELETE FROM backup_log`);
    await sql(`INSERT INTO backup_log (kind, ok, at) VALUES ('backup', false, now())`);
    assert.equal((await sql(`SELECT backup_remind() AS n`))[0].n, 1);
    await sql(`UPDATE users SET created_at = $1 WHERE true`, [first]);
    await sql(`DELETE FROM backup_log`);
  });
});

describe('Sicherheit: Rechte ohne Rolle, Anmeldung', () => {
  const sql = async (q, params = []) => {
    const c = new pg.Client(DB);
    await c.connect();
    try {
      return (await c.query(q, params)).rows;
    } finally {
      await c.end();
    }
  };
  let nobody;
  let nobodyId;
  before(async () => {
    const role = (await admin.post('/models/role', { name: 'Ohne Rechte (Test)', permissions: [] })).data;
    const u = (await admin.post('/models/user', { name: 'Nora Nichts', login: 'nora.nichts@example.com', password: 'geheim-1234', companyId: 1, roleIds: [role.id] })).data;
    nobodyId = u.id;
    nobody = await login(u.login, 'geheim-1234');
  });

  test('ohne Rechte: keine Verwaltung, keine Daten, keine Verwaltungsrouten', async () => {
    for (const url of ['/system/status', '/modules', '/packages', '/dashboards/schema', '/models/partner', '/models/invoice', '/models/user', '/models/role', '/models/work_order', '/map/points', '/performance/orders']) {
      const r = await nobody.get(url);
      assert.ok(r.status === 403 || r.status === 404, `${url} → ${r.status}`);
    }
    for (const [url, body] of [['/models/partner', { name: 'X' }], ['/models/role', { name: 'Y', permissions: ['*'] }], ['/dashboards/query', { panel: { id: 'a', title: 'a', type: 'table', x: 0, y: 0, w: 4, h: 3, source: 'sql', sql: 'select 1' } }]]) {
      const r = await nobody.post(url, body);
      assert.ok(r.status === 403 || r.status === 404, `POST ${url} → ${r.status}`);
    }
  });

  test('ohne Rechte: sich selbst nicht zum Administrator machen', async () => {
    const roles = (await admin.get('/models/role?limit=100')).data.items;
    const adminRole = roles.find((r) => (r.permissions ?? []).includes('*'));
    const r = await nobody.patch(`/models/user/${nobodyId}`, { roleIds: [adminRole.id] });
    assert.ok(r.status === 403 || r.status === 404, JSON.stringify(r.data));
    assert.equal((await nobody.get('/system/status')).status, 403);
  });

  test('Passwort-Hash mit altem Aufwand wird beim Login erneuert; Passwort bleibt gültig', async () => {
    const { scryptSync, randomBytes } = await import('node:crypto');
    const salt = randomBytes(16);
    const old = `scrypt$16384$${salt.toString('base64')}$${scryptSync('geheim-1234', salt, 64, { N: 16384, r: 8, p: 1 }).toString('base64')}`;
    await sql(`UPDATE users SET password_hash = $1 WHERE id = $2`, [old, nobodyId]);
    await login('nora.nichts@example.com', 'geheim-1234');
    const [row] = await sql(`SELECT password_hash FROM users WHERE id = $1`, [nobodyId]);
    assert.ok(row.password_hash.startsWith('scrypt$32768$'), row.password_hash.slice(0, 20));
    await login('nora.nichts@example.com', 'geheim-1234');
  });

  test('riesige ZIP-Anfrage ohne Anmeldung wird nicht eingelesen', async () => {
    const res = await fetch(`${BASE}/lms/courses/1/scorm`, { method: 'POST', headers: { 'content-type': 'application/zip' }, body: Buffer.alloc(1024) });
    assert.equal(res.status, 401);
  });

  test('große JSON-Anfrage ohne Anmeldung wird abgewiesen; mit Anmeldung (Fotos, Belege) kommt sie an', async () => {
    const post = (headers, payload) => fetch(`${BASE}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(payload) });
    const big = { login: 'x@example.com', password: 'y'.repeat(200 * 1024) };
    assert.equal((await post({}, big)).status, 413);
    assert.equal((await post({ authorization: 'Bearer gefaelscht.gefaelscht.gefaelscht' }, big)).status, 413);
    assert.equal((await post({ authorization: 'Bearer kr_gibt-es-nicht' }, big)).status, 413);
    // normale Anmeldung bleibt möglich
    const ok = await post({}, { login: 'nora.nichts@example.com', password: 'geheim-1234' });
    assert.equal(ok.status, 200);
    const token = (await ok.json()).token;
    // mit gültiger Anmeldung geht dieselbe Größe durch (hier 403 mangels Recht, nicht 413)
    const photo = await fetch(`${BASE}/models/partner`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ name: 'z'.repeat(200 * 1024) }) });
    assert.notEqual(photo.status, 413);
  });
});

describe('QM: Ablaufdiagramm (BPMN 2.0) je Prozess und PDF', () => {
  const xml = readFileSync(path.join(import.meta.dirname, 'fixtures', 'anfrage.bpmn'), 'utf8');
  let proc, plain, fitter, nobody;
  before(async () => {
    const roles = (await admin.get('/models/role?limit=100')).data.items;
    const mk = async (name, login_, role) => {
      const u = (await admin.post('/models/user', { name, login: login_, password: 'geheim-1234', companyId: 1, roleIds: role ? [roles.find((r) => r.name === role).id] : [] })).data;
      return login(login_, 'geheim-1234');
    };
    fitter = await mk('Fritz Prozess', 'fritz.prozess@example.com', 'Monteur');
    const empty = (await admin.post('/models/role', { name: 'Ohne Rechte (BPMN)', permissions: [] })).data;
    const u = (await admin.post('/models/user', { name: 'Nina Nichts', login: 'nina.nichts@example.com', password: 'geheim-1234', companyId: 1, roleIds: [empty.id] })).data;
    nobody = await login(u.login, 'geheim-1234');
    proc = (await admin.post('/models/qm_process', { name: 'Anfrage bis Auftrag', kind: 'core', purpose: 'Anfragen sauber in Aufträge überführen', inputs: 'Kundenanfrage', outputs: 'Auftrag mit Termin', kpis: 'Angebotsquote\nDurchlaufzeit' })).data;
    plain = (await admin.post('/models/qm_process', { name: 'Ablage ohne Diagramm', kind: 'support' })).data;
  });
  const pages = async (buf) => {
    const { PDFDocument } = createRequire(import.meta.url)('pdf-lib');
    const d = await PDFDocument.load(buf);
    return d.getPages().map((p) => p.getSize());
  };
  const getPdf = async (token, id) => {
    const r = await fetch(`${BASE}/qm/processes/${id}/pdf`, { headers: { authorization: `Bearer ${token}` } });
    return { status: r.status, type: r.headers.get('content-type'), buf: Buffer.from(await r.arrayBuffer()) };
  };
  let adminToken;
  before(async () => {
    adminToken = (await call(null, 'POST', '/auth/login', { login: 'admin@example.com', password: 'test-admin-1' })).data.token;
  });

  test('Speichern nur mit Schreibrecht; ungültige und gefährliche Dateien werden abgelehnt', async () => {
    assert.equal((await admin.get(`/qm/processes/${proc.id}/bpmn`)).data.xml, null);
    assert.equal((await fitter.put(`/qm/processes/${proc.id}/bpmn`, { xml })).status, 403);
    assert.equal((await admin.put(`/qm/processes/${proc.id}/bpmn`, { xml: 'das ist kein xml' })).status, 400);
    assert.equal((await admin.put(`/qm/processes/${proc.id}/bpmn`, { xml: '<a/>' })).status, 400);
    const noDi = xml.replace(/<bpmndi:BPMNDiagram[\s\S]*<\/bpmndi:BPMNDiagram>/, '');
    const r1 = await admin.put(`/qm/processes/${proc.id}/bpmn`, { xml: noDi });
    assert.equal(r1.status, 400);
    assert.match(r1.data.message, /Diagramm/);
    const evil = `<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]>` + xml.replace('<?xml version="1.0" encoding="UTF-8"?>', '');
    const r2 = await admin.put(`/qm/processes/${proc.id}/bpmn`, { xml: evil });
    assert.equal(r2.status, 400);
    assert.match(r2.data.message, /DOCTYPE/);
    assert.equal((await admin.put(`/qm/processes/${proc.id}/bpmn`, { xml: ' '.repeat(10) + 'x'.repeat(2_100_000) })).status, 400);
    assert.equal((await admin.get(`/qm/processes/${proc.id}/bpmn`)).data.xml, null, 'nichts gespeichert');
    assert.equal((await admin.put(`/qm/processes/${proc.id}/bpmn`, { xml })).status, 200);
    const g = (await admin.get(`/qm/processes/${proc.id}/bpmn`)).data;
    assert.equal(g.xml, xml);
    assert.equal(g.updatedBy, 'Administrator');
    assert.ok(g.updatedAt);
  });

  test('Lesen mit QM-Leserecht, ohne Rechte gesperrt; Datenmodell liefert die Datei nicht mit', async () => {
    const f = await fitter.get(`/qm/processes/${proc.id}/bpmn`);
    assert.equal(f.status, 200);
    assert.equal(f.data.canEdit, false);
    assert.equal((await nobody.get(`/qm/processes/${proc.id}/bpmn`)).status, 403);
    assert.equal((await nobody.get(`/qm/processes/${proc.id}`)).status, 403);
    assert.equal((await nobody.get(`/qm/processes/${proc.id}/pdf`)).status, 403);
    const rec = (await admin.get(`/models/qm_process/${proc.id}`)).data;
    assert.ok(!JSON.stringify(rec).includes('definitions'), 'BPMN steht nicht im Datensatz');
    assert.ok(!('bpmn' in rec));
    assert.equal((await admin.get(`/qm/processes/${proc.id}`)).data.hasDiagram, true);
    assert.equal((await admin.get(`/qm/processes/${plain.id}`)).data.hasDiagram, false);
    // Lesende sehen von einem noch nie freigegebenen Prozess nur Titel und Kurzbeschreibung (Issue #22)
    const fr = (await fitter.get(`/qm/processes/${proc.id}`)).data;
    assert.deepEqual([fr.stand, fr.hasDiagram, fr.description], ['nicht_freigegeben', false, null]);
    assert.equal(f.data.xml, null, 'kein Diagramm-Arbeitsstand');
  });

  test('PDF: Beschreibung hochkant, danach das Diagramm quer; ohne Diagramm eine Seite', async () => {
    const r = await getPdf(adminToken, proc.id);
    assert.equal(r.status, 200);
    assert.equal(r.type, 'application/pdf');
    assert.equal(r.buf.subarray(0, 5).toString(), '%PDF-');
    const p = await pages(r.buf);
    assert.equal(p.length, 2);
    assert.ok(p[0].height > p[0].width, 'Seite 1 hochkant');
    assert.ok(p[1].width > p[1].height, 'Seite 2 quer');
    if (process.env.DEBUG_PDF) writeFileSync('/tmp/claude-0/prozess.pdf', r.buf);
    const none = await getPdf(adminToken, plain.id);
    assert.equal(none.status, 200);
    assert.equal((await pages(none.buf)).length, 1);
    // mit nur Leserecht: noch nicht freigegeben → kein PDF des Arbeitsstands (Issue #22)
    const f = await fetch(`${BASE}/qm/processes/${proc.id}/pdf`, { headers: { authorization: `Bearer ${(await call(null, 'POST', '/auth/login', { login: 'fritz.prozess@example.com', password: 'geheim-1234' })).data.token}` } });
    assert.equal(f.status, 404);
  });

  test('Diagramm entfernen', async () => {
    assert.equal((await fitter.del(`/qm/processes/${proc.id}/bpmn`)).status, 403);
    assert.equal((await admin.del(`/qm/processes/${proc.id}/bpmn`)).status, 200);
    assert.equal((await admin.get(`/qm/processes/${proc.id}/bpmn`)).data.xml, null);
    assert.equal((await pages((await getPdf(adminToken, proc.id)).buf)).length, 1);
    assert.equal((await admin.put(`/qm/processes/${proc.id}/bpmn`, { xml })).status, 200);
  });
});

describe('QM: Prüfung und Freigabe der Prozesse', () => {
  const xml = readFileSync(path.join(import.meta.dirname, 'fixtures', 'anfrage.bpmn'), 'utf8');
  let proc, fitter, nobody;
  const pages = async (buf) => {
    const { PDFDocument } = createRequire(import.meta.url)('pdf-lib');
    return (await PDFDocument.load(buf)).getPages().map((p) => p.getSize());
  };
  before(async () => {
    const roles = (await admin.get('/models/role?limit=100')).data.items;
    await admin.post('/models/user', { name: 'Fritz Freigabe', login: 'fritz.prozess@example.com', password: 'geheim-1234', companyId: 1, roleIds: [roles.find((r) => r.name === 'Monteur').id] }).catch(() => null);
    fitter = await login('fritz.prozess@example.com', 'geheim-1234');
    proc = (await admin.post('/models/qm_process', { name: 'Anfrage bis Auftrag', kind: 'core', purpose: 'Anfragen sauber in Aufträge überführen', inputs: 'Kundenanfrage', outputs: 'Auftrag mit Termin', kpis: 'Angebotsquote' })).data;
    assert.equal((await admin.put(`/qm/processes/${proc.id}/bpmn`, { xml })).status, 200);
  });
  let reviewer, approver, reviewerUser, approverUser, rel, docNumber;
  const sql = async (q, params = []) => {
    const c = new pg.Client(DB);
    await c.connect();
    try {
      return (await c.query(q, params)).rows;
    } finally {
      await c.end();
    }
  };
  const status = async (c = admin) => (await c.get(`/qm/processes/${proc.id}/release`)).data;
  const act = (c, versionId, action, body = {}) => c.post(`/models/qm_doc_version/${versionId}/actions/${action}`, body);

  before(async () => {
    const roles = (await admin.get('/models/role?limit=100')).data.items;
    const mk = async (name, login_) => {
      const u = (await admin.post('/models/user', { name, login: login_, password: 'geheim-1234', companyId: 1, roleIds: [roles.find((r) => r.name === 'Monteur').id] })).data;
      return { user: u, client: await login(login_, 'geheim-1234') };
    };
    const r = await mk('Rita Prüferin', 'rita.pruefer@example.com');
    const a = await mk('Armin Freigeber', 'armin.frei@example.com');
    reviewer = r.client; reviewerUser = r.user; approver = a.client; approverUser = a.user;
  });

  test('vor dem Einreichen: noch nie freigegeben; Eingaben werden geprüft, Vier-Augen-Prinzip gilt', async () => {
    const st = await status();
    assert.equal(st.state, 'never');
    assert.ok(st.canEdit);
    assert.ok(st.candidates.some((c) => c.id === approverUser.id));
    assert.ok(!st.candidates.some((c) => c.name === 'Nina Nichts'), 'Personen ohne QM-Recht stehen nicht zur Wahl');
    assert.equal((await fitter.post(`/qm/processes/${proc.id}/release`, { approverId: approverUser.id })).status, 403);
    assert.equal((await admin.post(`/qm/processes/${proc.id}/release`, {})).status, 400);
    const self = await admin.post(`/qm/processes/${proc.id}/release`, { approverId: 1, reviewerId: reviewerUser.id });
    assert.equal(self.status, 400, JSON.stringify(self.data));
    assert.match(self.data.message, /Vier-Augen/);
  });

  test('Einreichen: QM-Dokument PB-… mit Fassung 1, Prüfer wird benachrichtigt, zweites Einreichen gesperrt', async () => {
    const r = await admin.post(`/qm/processes/${proc.id}/release`, { approverId: approverUser.id, reviewerId: reviewerUser.id });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    rel = r.data;
    assert.match(r.data.message, /Prüfung/);
    const st = await status();
    assert.equal(st.state, 'review');
    assert.match(st.documentNumber, /^PB-\d{3}$/);
    docNumber = st.documentNumber;
    assert.equal(st.open.reviewer, 'Rita Prüferin');
    assert.equal(st.open.approver, 'Armin Freigeber');
    const n = (await reviewer.get('/notifications')).data.items.find((i) => i.title.startsWith(`Bitte prüfen: ${docNumber}`));
    assert.ok(n, 'Prüferin bekommt eine Benachrichtigung');
    const again = await admin.post(`/qm/processes/${proc.id}/release`, { approverId: approverUser.id, reviewerId: reviewerUser.id });
    assert.equal(again.status, 409);
    assert.match(again.data.message, /Prüfung/);
    // ohne Freigabe sehen Lesende nur „nicht freigegeben“ (Issue #22)
    assert.equal((await fitter.get(`/qm/processes/${proc.id}`)).data.stand, 'nicht_freigegeben');
  });

  test('Prüfen, Freigeben: nur die eingetragenen Personen, Reihenfolge einhalten; danach gilt die Fassung', async () => {
    assert.notEqual((await act(approver, rel.versionId, 'approve')).status, 200, 'Freigeber ist noch nicht dran');
    assert.notEqual((await act(fitter, rel.versionId, 'approve')).status, 200);
    assert.equal((await act(reviewer, rel.versionId, 'approve', { comment: 'Sieht gut aus' })).status, 200);
    assert.equal((await status()).state, 'approval');
    assert.equal((await act(approver, rel.versionId, 'approve')).status, 200);
    const st = await status();
    assert.equal(st.state, 'released');
    assert.equal(st.released.revision, 1);
    assert.equal(st.released.approvedBy, 'Armin Freigeber');
    assert.ok(st.released.validFrom);
    assert.ok(st.released.pdfId);
    const d = (await fitter.get(`/qm/processes/${proc.id}`)).data;
    assert.equal(d.stand, 'freigegeben');
    assert.equal(d.release.state, 'released');
    assert.equal(d.purpose, 'Anfragen sauber in Aufträge überführen');
    assert.equal(d.hasDiagram, true);
  });

  test('Änderungen nach der Freigabe: Bearbeitende sehen den Arbeitsstand, alle anderen die freigegebene Fassung; PDFs unterscheiden sich', async () => {
    assert.equal((await admin.patch(`/models/qm_process/${proc.id}`, { purpose: 'Neuer Zweck – noch nicht freigegeben' })).status, 200);
    assert.equal((await status()).state, 'changed');
    assert.equal((await admin.get(`/qm/processes/${proc.id}`)).data.purpose, 'Neuer Zweck – noch nicht freigegeben');
    assert.equal((await admin.get(`/qm/processes/${proc.id}?stand=freigegeben`)).data.purpose, 'Anfragen sauber in Aufträge überführen');
    assert.equal((await fitter.get(`/qm/processes/${proc.id}`)).data.purpose, 'Anfragen sauber in Aufträge überführen');
    assert.equal((await fitter.get(`/qm/processes/${proc.id}?stand=arbeitsstand`)).data.stand, 'freigegeben', 'ohne Schreibrecht nur die freigegebene Fassung');
    const tok = async (l) => (await call(null, 'POST', '/auth/login', { login: l, password: l.startsWith('admin') ? 'test-admin-1' : 'geheim-1234' })).data.token;
    const pdf = async (t, q = '') => {
      const r = await fetch(`${BASE}/qm/processes/${proc.id}/pdf${q}`, { headers: { authorization: `Bearer ${t}` } });
      return { status: r.status, name: decodeURIComponent(r.headers.get('content-disposition') ?? ''), buf: Buffer.from(await r.arrayBuffer()) };
    };
    const fit = await pdf(await tok('fritz.prozess@example.com'));
    const adm = await pdf(await tok('admin@example.com'), '?stand=arbeitsstand');
    const admOfficial = await pdf(await tok('admin@example.com'), '?stand=freigegeben');
    assert.equal(fit.status, 200);
    assert.doesNotMatch(fit.name, /Arbeitsstand/);
    assert.match(adm.name, /Arbeitsstand/);
    assert.ok(!fit.buf.equals(adm.buf));
    assert.ok(fit.buf.equals(admOfficial.buf), 'freigegebenes PDF ist für alle dasselbe');
    assert.equal((await pages(fit.buf)).length, 2);
  });

  test('Fassung 2: Änderungsgrund Pflicht, Zurückweisen und erneut Einreichen ersetzt den Stand, Freigabe ersetzt Fassung 1', async () => {
    const noReason = await admin.post(`/qm/processes/${proc.id}/release`, { approverId: approverUser.id, reviewerId: reviewerUser.id });
    assert.equal(noReason.status, 400);
    assert.match(noReason.data.message, /Änderungsgrund/);
    const r2 = await admin.post(`/qm/processes/${proc.id}/release`, { approverId: approverUser.id, reviewerId: reviewerUser.id, changeReason: 'Zweck präzisiert' });
    assert.equal(r2.status, 201, JSON.stringify(r2.data));
    assert.notEqual(r2.data.versionId, rel.versionId);
    const rej = await act(reviewer, r2.data.versionId, 'reject', { comment: 'Bitte auch die Kennzahlen ergänzen' });
    assert.equal(rej.status, 200, JSON.stringify(rej.data));
    let st = await status();
    assert.equal(st.state, 'rejected');
    assert.equal(st.open.comment, 'Bitte auch die Kennzahlen ergänzen');
    await admin.patch(`/models/qm_process/${proc.id}`, { kpis: 'Angebotsquote, Durchlaufzeit' });
    const r3 = await admin.post(`/qm/processes/${proc.id}/release`, { approverId: approverUser.id, reviewerId: reviewerUser.id, changeReason: 'Zweck präzisiert, Kennzahlen ergänzt' });
    assert.equal(r3.status, 201, JSON.stringify(r3.data));
    assert.equal(r3.data.versionId, r2.data.versionId, 'dieselbe Fassung wird überarbeitet');
    assert.equal((await act(reviewer, r3.data.versionId, 'approve')).status, 200);
    assert.equal((await act(approver, r3.data.versionId, 'approve')).status, 200);
    st = await status();
    assert.equal(st.state, 'released');
    assert.equal(st.released.revision, 2);
    const d = (await fitter.get(`/qm/processes/${proc.id}`)).data;
    assert.equal(d.purpose, 'Neuer Zweck – noch nicht freigegeben');
    assert.equal(d.kpis, 'Angebotsquote, Durchlaufzeit');
    const vs = await sql(`SELECT revision, state FROM qm_doc_versions WHERE document_id = $1 ORDER BY revision`, [st.documentId]);
    assert.deepEqual(vs.map((v) => v.state), ['superseded', 'released']);
  });

  test('Freigegebener Stand ist unveränderlich', async () => {
    const [snap] = await sql(`SELECT version_id FROM qm_process_snapshots WHERE process_id = $1 ORDER BY version_id DESC LIMIT 1`, [proc.id]);
    await assert.rejects(() => sql(`UPDATE qm_process_snapshots SET data = '{}'::jsonb WHERE version_id = $1`, [snap.version_id]), /unveränderlich/);
    await assert.rejects(() => sql(`DELETE FROM qm_process_snapshots WHERE version_id = $1`, [snap.version_id]), /unveränderlich/);
  });
});

describe('Logik-Korrekturen in der Datenbank (Issues #19, #25)', () => {
  const sql = async (q, params = []) => {
    const c = new pg.Client(DB);
    await c.connect();
    try {
      return (await c.query(q, params)).rows;
    } finally {
      await c.end();
    }
  };
  let companyId, partnerId;

  before(async () => {
    [{ id: companyId }] = await sql(`SELECT min(id) AS id FROM companies`);
    [{ id: partnerId }] = await sql(`INSERT INTO partners (name, is_company, company_id) VALUES ('Korrektur-Kunde', true, $1) RETURNING id`, [companyId]);
  });

  test('Leistungsbonus: die eigene Tagesleistung gibt eine andere Person frei', async () => {
    const [a] = await sql(`INSERT INTO users (login, name, company_id, active) VALUES ('self-approve-a@test.example', 'A', $1, true) RETURNING id`, [companyId]);
    const [b] = await sql(`INSERT INTO users (login, name, company_id, active) VALUES ('self-approve-b@test.example', 'B', $1, true) RETURNING id`, [companyId]);
    const [emp] = await sql(`INSERT INTO employees (first_name, last_name, user_id, company_id, active) VALUES ('Selbst', 'Freigabe', $1, $2, true) RETURNING id`, [a.id, companyId]);
    const [prj] = await sql(`INSERT INTO projects (name, company_id) VALUES ('Korrektur-Projekt', $1) RETURNING id`, [companyId]);
    const [unit] = await sql(`INSERT INTO work_unit_types (name, unit_label, bonus_rate) VALUES ('Korrektur-Einheit', 'Stk', 1) RETURNING id`);
    const [out] = await sql(`INSERT INTO work_outputs (employee_id, project_id, unit_type_id, day, quantity) VALUES ($1, $2, $3, current_date, 5) RETURNING id`, [emp.id, prj.id, unit.id]);
    await assert.rejects(() => sql(`UPDATE work_outputs SET state = 'approved', approved_by = $2 WHERE id = $1`, [out.id, a.id]), /eigene Tagesleistung/);
    const [ok] = await sql(`UPDATE work_outputs SET state = 'approved', approved_by = $2 WHERE id = $1 RETURNING state`, [out.id, b.id]);
    assert.equal(ok.state, 'approved');
  });

  test('Servicevertrag mit nachträglicher Abrechnung endet erst nach der letzten Rechnung', async () => {
    const [c] = await sql(
      `INSERT INTO service_contracts (number, name, partner_id, company_id, state, start_date, billing_months, billing_mode, min_term_months, renew_months, notice_days)
       VALUES ('SV-KORR-1', 'Korrektur-Vertrag', $1, $2, 'draft', current_date - 200, 3, 'arrears', 6, 0, 30) RETURNING id`,
      [partnerId, companyId],
    );
    await sql(`UPDATE service_contracts SET state = 'active' WHERE id = $1`, [c.id]);
    // Ende gestern, letzte Rechnung heute fällig: der Vertrag bleibt noch aktiv
    await sql(`UPDATE service_contracts SET end_date = current_date - 1, next_invoice_on = current_date WHERE id = $1`, [c.id]);
    await sql(`SELECT service_contracts_daily()`);
    assert.equal((await sql(`SELECT state FROM service_contracts WHERE id = $1`, [c.id]))[0].state, 'active');
    // Rechnung erzeugt (der Lauf leert den Termin): jetzt endet er
    await sql(`UPDATE service_contracts SET next_invoice_on = NULL WHERE id = $1`, [c.id]);
    await sql(`SELECT service_contracts_daily()`);
    assert.equal((await sql(`SELECT state FROM service_contracts WHERE id = $1`, [c.id]))[0].state, 'ended');
    // hängt die Rechnung länger als 60 Tage, endet er trotzdem
    const [d] = await sql(
      `INSERT INTO service_contracts (number, name, partner_id, company_id, state, start_date, billing_months, billing_mode, min_term_months, renew_months, notice_days)
       VALUES ('SV-KORR-2', 'Korrektur-Vertrag 2', $1, $2, 'draft', current_date - 400, 3, 'arrears', 6, 0, 30) RETURNING id`,
      [partnerId, companyId],
    );
    await sql(`UPDATE service_contracts SET state = 'active' WHERE id = $1`, [d.id]);
    await sql(`UPDATE service_contracts SET end_date = current_date - 70, next_invoice_on = current_date - 69 WHERE id = $1`, [d.id]);
    await sql(`SELECT service_contracts_daily()`);
    assert.equal((await sql(`SELECT state FROM service_contracts WHERE id = $1`, [d.id]))[0].state, 'ended');
  });

  test('Bestellung: Ware vor „bestellt“ gebucht – beim Wechsel auf „bestellt“ ist sie geliefert', async () => {
    await sql(`UPDATE companies SET purchase_approval_threshold = 100000 WHERE id = $1`, [companyId]);
    const [sup] = await sql(`INSERT INTO stock_locations (name, kind) VALUES ('Korrektur-Lieferant', 'supplier') RETURNING id`);
    const [lager] = await sql(`INSERT INTO stock_locations (name, kind, company_id) VALUES ('Korrektur-Lager', 'internal', $1) RETURNING id`, [companyId]);
    const [uom] = await sql(`SELECT id FROM uoms ORDER BY id LIMIT 1`);
    const [p] = await sql(`INSERT INTO products (name, type, uom_id) VALUES ('Korrektur-Kabel', 'storable', $1) RETURNING id`, [uom.id]);
    const [o] = await sql(`INSERT INTO purchase_orders (number, partner_id, company_id, location_id) VALUES ('BE-KORR-1', $1, $2, $3) RETURNING id`, [partnerId, companyId, lager.id]);
    const [l] = await sql(`INSERT INTO purchase_order_lines (order_id, product_id, description, quantity, unit_price) VALUES ($1, $2, 'K', 10, 2) RETURNING id`, [o.id, p.id]);
    await sql(`UPDATE purchase_orders SET state = 'approved' WHERE id = $1`, [o.id]);
    await sql(
      `INSERT INTO stock_moves (reference, product_id, quantity, from_location_id, to_location_id, state, purchase_line_id) VALUES ('WE', $1, 10, $2, $3, 'done', $4)`,
      [p.id, sup.id, lager.id, l.id],
    );
    assert.deepEqual((await sql(`SELECT state, receipt_state FROM purchase_orders WHERE id = $1`, [o.id]))[0], { state: 'approved', receipt_state: 'full' });
    await sql(`UPDATE purchase_orders SET state = 'sent' WHERE id = $1`, [o.id]);
    assert.deepEqual((await sql(`SELECT state, receipt_state FROM purchase_orders WHERE id = $1`, [o.id]))[0], { state: 'received', receipt_state: 'full' });
  });

  test('Inventur: Bewegungen zwischen Zählen und Abschluss bleiben erhalten (Differenz zum Buchbestand beim Zählen)', async () => {
    const [uom] = await sql(`SELECT id FROM uoms ORDER BY id LIMIT 1`);
    const [user] = await sql(`SELECT id FROM users ORDER BY id LIMIT 1`);
    const [sup] = await sql(`SELECT id FROM stock_locations WHERE kind = 'supplier' ORDER BY id LIMIT 1`);
    const [lager] = await sql(`INSERT INTO stock_locations (name, kind, company_id) VALUES ('Inventur-Korrektur-Lager', 'internal', $1) RETURNING id`, [companyId]);
    const product = async (name) => (await sql(`INSERT INTO products (name, type, uom_id) VALUES ($1, 'storable', $2) RETURNING id`, [name, uom.id]))[0].id;
    const move = (p, qty, from, to) =>
      sql(`INSERT INTO stock_moves (reference, product_id, quantity, from_location_id, to_location_id, state) VALUES ('T', $1, $2, $3, $4, 'done')`, [p, qty, from, to]);
    const quant = async (p) => Number((await sql(`SELECT coalesce(sum(quantity), 0) AS q FROM stock_quants WHERE product_id = $1 AND location_id = $2`, [p, lager.id]))[0].q);
    const a = await product('Inventur-Korrektur-A'); // gezählt wie gebucht, danach Wareneingang
    const b = await product('Inventur-Korrektur-B'); // Schwund von 2, danach Wareneingang
    const c = await product('Inventur-Korrektur-C'); // gezählt, danach fast alles entnommen
    for (const p of [a, b, c]) await move(p, 10, sup.id, lager.id);

    const [inv] = await sql(`INSERT INTO stock_inventories (number, location_id, company_id) VALUES ('INV-KORR-1', $1, $2) RETURNING id`, [lager.id, companyId]);
    assert.equal((await sql(`SELECT stock_inventory_start($1, $2) AS n`, [inv.id, user.id]))[0].n, 3);
    const count = (p, qty) => sql(`UPDATE stock_inventory_lines SET counted_qty = $3, updated_by = $4 WHERE inventory_id = $1 AND product_id = $2`, [inv.id, p, qty, user.id]);
    await count(a, 10);
    await count(b, 8);
    await count(c, 4);
    // nach dem Zählen: Ware kommt, Material wird entnommen
    await move(a, 5, sup.id, lager.id);
    await move(b, 5, sup.id, lager.id);
    await move(c, 9, lager.id, (await sql(`SELECT id FROM stock_locations WHERE kind = 'site' ORDER BY id LIMIT 1`))[0].id);

    await sql(`SELECT stock_inventory_apply($1, $2, false)`, [inv.id, user.id]);
    assert.equal(await quant(a), 15, 'A: Wareneingang nach dem Zählen bleibt');
    assert.equal(await quant(b), 13, 'B: Schwund 2 gebucht, Wareneingang bleibt');
    assert.equal(await quant(c), 0, 'C: Fehlmenge 6, aber nur der Rest von 1 ist noch da – nie unter 0');
  });

  test('Zeitkonto (#23): Arbeit am Urlaubstag mit Hinweis; Auszahlung für den laufenden Monat zählt sofort (nicht doppelt auszahlbar)', async () => {
    const [emp] = await sql(`INSERT INTO employees (first_name, last_name, company_id, active, weekly_hours, work_days, entry_date) VALUES ('Konto', 'Doppelt', $1, true, 40, '12345', '2020-01-01') RETURNING id`, [companyId]);
    const [vac] = await sql(`SELECT id FROM leave_types WHERE kind = 'vacation' ORDER BY id LIMIT 1`);
    const [lv] = await sql(`INSERT INTO leaves (employee_id, type_id, date_from, date_to, day_part, company_id) VALUES ($1, $2, '2026-03-03', '2026-03-03', 'full', $3) RETURNING id`, [emp.id, vac.id, companyId]);
    const [{ id: adminId }] = await sql(`SELECT min(id) AS id FROM users`);
    await sql(`UPDATE leaves SET state = 'approved', decided_by = $2 WHERE id = $1`, [lv.id, adminId]);
    await sql(`INSERT INTO attendances (employee_id, check_in, check_out, source) VALUES ($1, '2026-03-03T08:00:00+01:00', '2026-03-03T12:00:00+01:00', 'manual')`, [emp.id]);
    await sql(`INSERT INTO attendances (employee_id, check_in, check_out, source) VALUES ($1, '2026-03-04T06:00:00+01:00', '2026-03-04T18:00:00+01:00', 'manual')`, [emp.id]);
    const [d] = await sql(`SELECT flags, balance_minutes AS b FROM attendance_days WHERE employee_id = $1 AND day = '2026-03-03'`, [emp.id]);
    assert.ok(d.flags.includes('leave_work'), JSON.stringify(d));
    assert.equal(d.b, 240, 'Gutschrift + Arbeitszeit – Soll');
    const bal = async () => (await sql(`SELECT overtime_minutes AS m FROM employees WHERE id = $1`, [emp.id]))[0].m;
    const start = await bal();
    assert.equal(start, 240 + 675 - 480);
    // Auszahlung für den laufenden Monat: sofort vom Stand abgezogen (auch am Monatsersten)
    await sql(`INSERT INTO overtime_payouts (employee_id, month, hours, state, company_id) VALUES ($1, date_trunc('month', kraken_local_day(now()))::date, 7, 'approved', $2)`, [emp.id, companyId]);
    assert.equal(await bal(), start - 420);
    // dieselben Stunden noch einmal: abgelehnt
    await assert.rejects(
      () => sql(`INSERT INTO overtime_payouts (employee_id, month, hours, state, company_id) VALUES ($1, date_trunc('month', kraken_local_day(now()))::date, 1, 'approved', $2)`, [emp.id, companyId]),
      /Zeitkonto reicht nicht/,
    );
    // Monatsliste für einen vergangenen Monat: nur Auszahlungen bis dahin
    const [past] = await sql(`SELECT attendance_account($1, '2026-04-01') AS m`, [emp.id]);
    assert.equal(past.m, start);
  });

});

describe('Mitarbeiter-Privatdaten: Feldrecht employee.private (Issue #26)', () => {
  let spy, spyEmp, other, personal, editor;
  const PRIVATE = ['badge', 'birthday', 'privateStreet', 'privateCity', 'notes', 'wageType', 'vacationDays', 'overtimeMinutes'];

  before(async () => {
    const roles = (await admin.get('/models/role?limit=100')).data.items;
    const role = (n) => roles.find((r) => r.name === n).id;
    const noPriv = (await admin.post('/models/role', { name: 'Mitarbeiter ohne Privat', permissions: ['employee.read', 'employee.write', 'department.read'] })).data;
    const mk = async (name, login, roleId) => (await admin.post('/models/user', { name, login, password: 'geheim-1234', companyId: 1, roleIds: [roleId] })).data;
    const uSpy = await mk('Neugierig', 'neugierig@example.com', role('Monteur'));
    await mk('Personalerin', 'personalerin.privat@example.com', role('Personal'));
    await mk('Bearbeiter', 'bearbeiter.privat@example.com', noPriv.id);
    spyEmp = (await admin.post('/models/employee', { firstName: 'Neu', lastName: 'Gierig', userId: uSpy.id, birthday: '1990-05-05', badge: '555111', privateCity: 'Eigenstadt' })).data;
    other = (await admin.post('/models/employee', { firstName: 'Anna', lastName: 'Privat', birthday: '1985-03-02', badge: '987654', privateStreet: 'Geheimweg', privateCity: 'Hinterdorf', notes: 'Vertraulich', wageType: 'hourly', vacationDays: '30' })).data;
    spy = await login('neugierig@example.com', 'geheim-1234');
    personal = await login('personalerin.privat@example.com', 'geheim-1234');
    editor = await login('bearbeiter.privat@example.com', 'geheim-1234');
  });

  test('ohne Recht: Privatdaten anderer sind leer – in Detail, Liste und Export; Name und Arbeitsdaten bleiben', async () => {
    const r = (await spy.get(`/models/employee/${other.id}`)).data;
    assert.equal(r.firstName, 'Anna');
    for (const k of PRIVATE) assert.equal(r[k] ?? null, null, `${k} bleibt verborgen`);
    const list = (await spy.get('/models/employee?limit=100')).data.items.find((x) => x.id === other.id);
    for (const k of PRIVATE) assert.equal(list[k] ?? null, null, `${k} nicht in der Liste`);
  });

  test('mit Recht (Personal, Administrator) sieht und ändert alles', async () => {
    for (const c of [personal, admin]) {
      const r = (await c.get(`/models/employee/${other.id}`)).data;
      assert.equal(r.badge, '987654');
      assert.equal(r.birthday, '1985-03-02');
      assert.equal(r.privateCity, 'Hinterdorf');
    }
    assert.equal((await personal.patch(`/models/employee/${other.id}`, { notes: 'Neu vermerkt' })).status, 200);
  });

  test('die eigene Zeile sieht die Person selbst', async () => {
    const r = (await spy.get(`/models/employee/${spyEmp.id}`)).data;
    assert.equal(r.birthday, '1990-05-05');
    assert.equal(r.privateCity, 'Eigenstadt');
    assert.equal(r.badge, '555111');
  });

  test('ohne Recht lässt sich nichts erraten: Filter und Bereichsfilter auf Privatfelder werden abgelehnt', async () => {
    assert.equal((await spy.get('/models/employee?f.badge=987654')).status, 400);
    assert.equal((await spy.get('/models/employee?f.birthday__lt=1990-01-01')).status, 400);
    assert.equal((await personal.get('/models/employee?f.badge=987654')).data.items.length, 1);
    // Suche findet die Ausweisnummer nicht
    assert.equal((await spy.get('/models/employee?q=987654')).data.items.length, 0);
    // Sortieren nach einem Privatfeld ändert die Reihenfolge nicht (wird ignoriert), liefert aber keine Werte
    const sorted = await spy.get('/models/employee?sort=-birthday&limit=100');
    assert.equal(sorted.status, 200);
  });

  test('ohne Recht lassen sich Privatfelder nicht schreiben, andere Felder schon', async () => {
    const bad = await editor.patch(`/models/employee/${other.id}`, { privateCity: 'Anderswo' });
    assert.equal(bad.status, 403, JSON.stringify(bad.data));
    assert.equal((await editor.post('/models/employee', { firstName: 'Neu', lastName: 'Angelegt', birthday: '2000-01-01' })).status, 403);
    assert.equal((await editor.patch(`/models/employee/${other.id}`, { jobTitle: 'Technikerin' })).status, 200);
    assert.equal((await admin.get(`/models/employee/${other.id}`)).data.privateCity, 'Hinterdorf', 'unverändert');
  });

  test('der Verlauf zeigt ohne Recht keine Privatfelder', async () => {
    assert.equal((await admin.patch(`/models/employee/${other.id}`, { birthday: '1985-03-03', jobTitle: 'Leitung' })).status, 200);
    const keys = (h) => h.flatMap((e) => Object.keys(e.changes ?? {}));
    const seen = keys((await spy.get(`/models/employee/${other.id}/history`)).data);
    assert.ok(seen.includes('jobTitle'), 'Arbeitsdaten bleiben im Verlauf');
    assert.ok(!seen.includes('birthday') && !seen.includes('notes') && !seen.includes('badge'), 'Privatfelder fehlen im Verlauf');
    assert.ok(keys((await admin.get(`/models/employee/${other.id}/history`)).data).includes('birthday'));
  });

  test('Ereignisse (Node-RED): ohne Recht fehlen die Privatfelder', async () => {
    const start = (await spy.get('/events')).data.cursor;
    assert.equal((await admin.patch(`/models/employee/${other.id}`, { jobTitle: 'Chefin', birthday: '1985-03-04' })).status, 200);
    let ev;
    for (let i = 0; i < 20 && !ev; i++) {
      ev = (await spy.get(`/events?after=${start}&models=employee`)).data.events.find((e) => e.recordId === other.id);
      if (!ev) await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(ev, 'Ereignis kommt an');
    assert.equal(ev.data.jobTitle, 'Chefin');
    assert.ok(!('birthday' in ev.data) && !('badge' in ev.data) && !('privateCity' in ev.data), 'keine Privatfelder');
    assert.ok(!ev.changed.includes('birthday'));
  });

  test('Dashboards: Privatfelder lassen sich ohne Recht nicht auswerten', async () => {
    const panel = (model) => ({ id: 'p1', title: 'x', type: 'bar', x: 0, y: 0, w: 3, h: 3, source: 'model', model, options: {} });
    const bad = await spy.post('/dashboards/query', { panel: panel({ model: 'employee', measure: 'count', groupBy: 'wageType' }), range: '30d' });
    assert.equal(bad.status, 403, JSON.stringify(bad.data));
    // Arbeitsdaten lassen sich weiter auswerten, und mit dem Recht auch die Privatfelder
    assert.equal((await spy.post('/dashboards/query', { panel: panel({ model: 'employee', measure: 'count', groupBy: 'employmentType' }), range: '30d' })).status, 200);
    assert.equal((await personal.post('/dashboards/query', { panel: panel({ model: 'employee', measure: 'count', groupBy: 'wageType' }), range: '30d' })).status, 200);
  });

  test('Meta: Privatfelder sind markiert (Oberfläche blendet sie ohne Recht aus)', async () => {
    const f = (await spy.get('/meta')).data.find((m) => m.name === 'employee').fields;
    assert.deepEqual(f.find((x) => x.key === 'birthday').restricted, { canSee: false, self: 'userId' });
    assert.equal(f.find((x) => x.key === 'lastName').restricted, undefined);
    const p = (await personal.get('/meta')).data.find((m) => m.name === 'employee').fields;
    assert.equal(p.find((x) => x.key === 'birthday').restricted.canSee, true);
  });
});

describe('Einkauf und Vertrieb (Issue #21): Freitextpositionen, DATEV-Übergabe, Auftrag mit Entwurf, abgelaufenes Angebot', () => {
  const act = (model, id, key, body = {}) => admin.post(`/models/${model}/${id}/actions/${key}`, body);
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  const addDays = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
  let supplier, customer, pgc;

  before(async () => {
    pgc = new pg.Client(DB);
    await pgc.connect();
    supplier = (await admin.post('/models/partner', { name: 'Spedition Freitext GmbH', isSupplier: true })).data;
    customer = (await admin.post('/models/partner', { name: 'Kunde Einundzwanzig AG', isCustomer: true, street: 'Weg 21', zip: '44137', city: 'Dortmund' })).data;
  });
  after(() => pgc.end());

  test('Bestellposition ohne Produkt (Fracht) wird mit dem Wareneingang „geliefert“', async () => {
    const po = (await admin.post('/models/purchase_order', { partnerId: supplier.id })).data;
    const line = (await admin.post('/models/purchase_order_line', { orderId: po.id, description: 'Fracht Baustelle', quantity: '1', unitPrice: '9.50' })).data;
    assert.ok(line.id, JSON.stringify(line));
    let r = await act('purchase_order', po.id, 'submit');
    if (r.data.record?.state === 'to_approve') r = await act('purchase_order', po.id, 'approve');
    assert.equal((await act('purchase_order', po.id, 'send', {})).status, 200);
    r = await act('purchase_order', po.id, 'receive', { mode: 'all' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /vollständig geliefert/);
    const o = (await admin.get(`/models/purchase_order/${po.id}`)).data;
    assert.deepEqual([o.state, o.receiptState], ['received', 'full']);
    assert.equal(Number((await admin.get(`/models/purchase_order_line/${line.id}`)).data.qtyReceived), 1);
  });

  const order = async (extra = {}) => {
    const o = (await admin.post('/models/sale_order', { partnerId: customer.id, billingMethod: 'ordered', ...extra })).data;
    await admin.post('/models/sale_order_line', { orderId: o.id, description: 'Leistung', quantity: '1', unitPrice: '100' });
    return o;
  };

  test('Sammelrechnung: Entwurf und gebuchte Rechnung sperren beide Aufträge, auch den nur über Positionen verknüpften', async () => {
    const [a, b] = [await order(), await order()];
    for (const o of [a, b]) assert.equal((await act('sale_order', o.id, 'confirm')).status, 200);
    let r = await act('sale_order', a.id, 'invoice', { invoiceType: 'standard', basis: 'ordered', extraOrderIds: [b.id] });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const inv = r.data.open.id;
    assert.equal((await admin.get(`/models/invoice/${inv}`)).data.orderId, a.id, 'Auftrag B hängt nur über die Positionen an der Rechnung');
    for (const o of [a, b]) {
      for (const key of ['cancel', 'done']) {
        r = await act('sale_order', o.id, key);
        assert.equal(r.status, 409, `${key} ${o.id}: ${JSON.stringify(r.data)}`);
        assert.match(r.data.message, new RegExp(`Rechnungsentwürfe #${inv}\\b`));
      }
    }
    assert.equal((await act('invoice', inv, 'post')).status, 200);
    // berechneter Betrag am Programm vorbei auf 0: dann sperrt allein die Abfrage nach gebuchten Rechnungen
    await pgc.query(`UPDATE sale_orders SET amount_invoiced = 0 WHERE id = ANY($1)`, [[a.id, b.id]]);
    for (const o of [a, b]) {
      r = await act('sale_order', o.id, 'cancel');
      assert.equal(r.status, 409, JSON.stringify(r.data));
      assert.match(r.data.message, /bereits \(teilweise\) berechnet/);
    }
    // ohne Rechnung: Stornieren geht
    const c = await order();
    assert.equal((await act('sale_order', c.id, 'confirm')).status, 200);
    assert.equal((await act('sale_order', c.id, 'cancel')).status, 200);
  });

  test('Auftrag mit Rechnungsentwurf lässt sich weder abschließen noch stornieren; Entwurf zu storniertem Auftrag nicht buchbar', async () => {
    const o = await order();
    assert.equal((await act('sale_order', o.id, 'confirm')).status, 200);
    const draft = (await act('sale_order', o.id, 'invoice', { invoiceType: 'standard', basis: 'ordered' })).data.open.id;
    let r = await act('sale_order', o.id, 'cancel');
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.match(r.data.message, new RegExp(`nicht stornieren: es gibt noch Rechnungsentwürfe #${draft}`));
    r = await act('sale_order', o.id, 'done');
    assert.equal(r.status, 409);
    assert.match(r.data.message, /nicht abschließen/);
    // am Programm vorbei storniert: Buchen lehnt die Datenbank ab
    await pgc.query(`UPDATE sale_orders SET state = 'cancel' WHERE id = $1`, [o.id]);
    r = await act('invoice', draft, 'post');
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.match(r.data.message, /ist storniert: die Rechnung lässt sich nicht mehr buchen/);
    // ohne Entwurf: Abschließen nennt den nicht berechneten Auftragswert
    const o2 = await order();
    await act('sale_order', o2.id, 'confirm');
    r = await act('sale_order', o2.id, 'done');
    assert.equal(r.status, 200);
    assert.match(r.data.message, /100,00\s€ des Auftragswerts wurden nicht berechnet/);
  });

  test('Abgelaufenes Angebot: Beauftragen geht, mit Hinweis', async () => {
    const o = await order({ validUntil: addDays(today, -3) });
    const r = await act('sale_order', o.id, 'confirm');
    assert.equal(r.status, 200);
    assert.match(r.data.message, /Hinweis: Das Angebot war nur bis \d\d\.\d\d\.\d{4} gültig/);
  });

  test('DATEV-Export: übergebene Belege werden vermerkt und nicht doppelt exportiert; ältere, nie übergebene werden gemeldet', async () => {
    // Rechnungen anderer Tests an Kontakte ohne Debitorennummer würden jeden Export ablehnen
    await pgc.query(`UPDATE partners SET is_customer = true, debitor_number = 90000 + id WHERE debitor_number IS NULL AND id IN (SELECT partner_id FROM invoices)`);
    const o = await order();
    await act('sale_order', o.id, 'confirm');
    const inv = (await act('sale_order', o.id, 'invoice', { invoiceType: 'standard', basis: 'ordered' })).data.open.id;
    assert.equal((await act('invoice', inv, 'post')).status, 200);
    const exp = (body) => admin.post('/models/invoice/list-actions/datev', { from: today, to: today, ...body });
    let r = await exp({});
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.ok(Buffer.from(r.data.file.base64, 'base64').toString('latin1').includes('Kunde Einundzwanzig'), 'Rechnung im Stapel');
    const mark = await pgc.query(`SELECT file_name FROM datev_doc_exports WHERE model = 'invoice' AND record_id = $1`, [inv]);
    assert.match(mark.rows[0]?.file_name ?? '', /^EXTF_Buchungsstapel_/);
    // derselbe Zeitraum noch einmal: nichts doppelt
    r = await exp({});
    assert.match(r.data.message, /^0 Buchungen aus 0 Belegen exportiert – \d+ schon übergebene Belege im Zeitraum weggelassen/);
    // auf Wunsch doch (Datei verloren)
    r = await exp({ includeExported: true });
    assert.ok(Buffer.from(r.data.file.base64, 'base64').toString('latin1').includes('Kunde Einundzwanzig'));
    // nachträglich gebuchte Rechnung mit Datum vor dem Zeitraum wird gemeldet
    const o2 = await order();
    await act('sale_order', o2.id, 'confirm');
    const late = (await act('sale_order', o2.id, 'invoice', { invoiceType: 'standard', basis: 'ordered' })).data.open.id;
    await admin.patch(`/models/invoice/${late}`, { invoiceDate: addDays(today, -40) });
    const posted = (await act('invoice', late, 'post')).data.record;
    r = await exp({});
    assert.match(r.data.message, /ältere Belege wurden noch nie übergeben/);
    // ein Export darf nicht über zwei Wirtschaftsjahre gehen
    r = await admin.post('/models/invoice/list-actions/datev', { from: '2000-01-01', to: addDays(today, -1) });
    assert.equal(r.status, 400);
    assert.match(r.data.message, /zwei Wirtschaftsjahre/);
    // Alles bis gestern übergeben (Jahr für Jahr) → Hinweis weg
    const first = (await pgc.query(`SELECT extract(year FROM min(invoice_date))::int AS y FROM invoices WHERE state <> 'draft'`)).rows[0].y;
    const yesterday = addDays(today, -1);
    for (let y = first; y <= Number(yesterday.slice(0, 4)); y++) {
      const to = `${y}-12-31` < yesterday ? `${y}-12-31` : yesterday;
      r = await admin.post('/models/invoice/list-actions/datev', { from: `${y}-01-01`, to });
      assert.equal(r.status, 200, JSON.stringify(r.data));
    }
    r = await exp({});
    assert.doesNotMatch(r.data.message, /noch nie übergeben/);
    assert.ok(posted.number);
  });

  test('Logikprüfung 2, Punkt 9: Rechnungsdatum höchstens morgen; weit zurück mit Hinweis auf Fälligkeit und Datumsfolge', async () => {
    const draft = async () => {
      const o = await order();
      assert.equal((await act('sale_order', o.id, 'confirm')).status, 200);
      return (await act('sale_order', o.id, 'invoice', { invoiceType: 'standard', basis: 'ordered' })).data.open.id;
    };
    const dmy = (iso) => iso.split('-').reverse().join('.');
    // in der Zukunft: abgelehnt, in der App und in der Datenbank
    const fut = await draft();
    assert.equal((await admin.patch(`/models/invoice/${fut}`, { invoiceDate: addDays(today, 5) })).status, 200);
    let r = await act('invoice', fut, 'post');
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.match(r.data.message, new RegExp(`Das Rechnungsdatum ${dmy(addDays(today, 5))} liegt in der Zukunft – gebucht wird höchstens mit dem Datum von morgen`));
    await assert.rejects(pgc.query(`UPDATE invoices SET state = 'posted' WHERE id = $1`, [fut]), /liegt in der Zukunft/);
    // morgen geht (nur geprüft, nicht behalten)
    await pgc.query('BEGIN');
    try {
      await pgc.query(`UPDATE invoices SET invoice_date = $2, state = 'posted' WHERE id = $1`, [fut, addDays(today, 1)]);
    } finally {
      await pgc.query('ROLLBACK');
    }
    assert.equal((await admin.del(`/models/invoice/${fut}`)).status, 204);
    // heute: kein Hinweis
    const now = await draft();
    r = await act('invoice', now, 'post');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.doesNotMatch(r.data.message, /Achtung: das Rechnungsdatum/);
    const nowNumber = r.data.record.number;
    // 45 Tage zurück: gebucht, aber gleich mit Hinweis (sofort überfällig, Nummer nach einer jüngeren Rechnung)
    const old = await draft();
    await admin.patch(`/models/invoice/${old}`, { invoiceDate: addDays(today, -45) });
    r = await act('invoice', old, 'post');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, new RegExp(`Achtung: das Rechnungsdatum ${dmy(addDays(today, -45))} liegt 45 Tage zurück – fällig seit \\d\\d\\.\\d\\d\\.\\d{4}`));
    assert.match(r.data.message, new RegExp(`die Rechnung ${nowNumber} vom ${dmy(today)} hat ein späteres Datum – die Nummern stehen nicht in Datumsfolge`));
    const notes = (await pgc.query(`SELECT body FROM messages WHERE model = 'invoice' AND record_id = $1`, [old])).rows.map((m) => m.body).join('\n');
    assert.match(notes, /liegt 45 Tage zurück/);
  });
});

describe('Fuhrpark und Aufträge (Issue #18): Unternehmensgrenzen, Nicht-Kraftstoff, Kilometer-Ausreißer, Prognose mit Feiertagen', () => {
  const berlin = (d) => d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  const ago = (n) => berlin(new Date(Date.now() - n * 86_400_000));
  const dmy = (iso) => iso.split('-').reverse().join('.');
  let pgc;
  before(async () => {
    pgc = new pg.Client(DB);
    await pgc.connect();
  });
  after(() => pgc.end());

  test('Kartenimport nur für eigene Unternehmen; gleiche Kennzeichen = nicht eindeutig', async () => {
    const v1 = (await admin.post('/models/vehicle', { name: 'Eigener Wagen 18', type: 'car', licensePlate: 'EE-IS 18' })).data;
    const foreign = (await admin.post('/models/vehicle', { name: 'Fremder Wagen 18', type: 'car', licensePlate: 'FF-RE 18' })).data;
    await pgc.query('UPDATE vehicles SET company_id = 3 WHERE id = $1', [foreign.id]);
    // zwei eigene Fahrzeuge, deren Kennzeichen sich nur in Leer- und Bindestrichen unterscheiden – der Import vergleicht ohne diese
    assert.equal((await admin.post('/models/vehicle', { name: 'Doppelt A', type: 'car', licensePlate: 'DD-PP 18' })).status, 201);
    assert.equal((await admin.post('/models/vehicle', { name: 'Doppelt B', type: 'car', licensePlate: 'DDPP 18' })).status, 201);
    const roles = (await admin.get('/models/role?limit=50')).data.items;
    const fleetRole = roles.find((r) => r.name === 'Fuhrparkverwaltung') ?? roles.find((r) => r.permissions.includes('vehicle.write'));
    assert.ok(fleetRole, 'Rolle mit vehicle.write');
    await admin.post('/models/user', { name: 'Fuhrpark Eins', login: 'fuhrpark.eins@example.com', password: 'geheim-1234', companyId: 1, roleIds: [fleetRole.id] });
    const fp = await login('fuhrpark.eins@example.com', 'geheim-1234');
    const d = dmy(ago(3));
    const csv = [
      'Datum;Kennzeichen;Produkt;Menge;Betrag;Kilometerstand',
      `${d};EE-IS 18;Diesel;40,00;68,00;12000`,
      `${d};FF-RE 18;Diesel;41,00;69,70;`,
      `${d};DD-PP 18;Diesel;42,00;71,40;`,
      `${d};EE-IS 18;AdBlue;10,00;9,90;`,
      `${d};EE-IS 18;Maut DE;1;12,30;`,
    ].join('\n');
    const r = await fp.post('/fleet/import', { csv });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.imported, 1);
    assert.equal(r.data.unmatched, 2);
    const msgs = r.data.rows.map((x) => x.message ?? '');
    assert.ok(msgs.some((m) => /nicht eindeutig/.test(m)), JSON.stringify(r.data.rows));
    assert.deepEqual(r.data.nonFuel, { count: 2, products: ['AdBlue', 'Maut DE'] });
    assert.equal(Number((await pgc.query('SELECT count(*) FROM vehicle_fuelings WHERE vehicle_id = $1', [foreign.id])).rows[0].count), 0, 'nichts beim fremden Unternehmen');
    // Volltankung nur mit Kilometerstand angenommen
    assert.equal((await pgc.query('SELECT full_tank FROM vehicle_fuelings WHERE vehicle_id = $1', [v1.id])).rows[0].full_tank, true);
  });

  test('Kilometer-Ausreißer: wird nicht zum Fahrzeugstand und verdirbt spätere Stände nicht; bestätigen macht ihn gültig', async () => {
    const v = (await admin.post('/models/vehicle', { name: 'Tachowagen 18', type: 'car' })).data;
    const odo = (day, km) => admin.post('/models/vehicle_odometer', { vehicleId: v.id, day, km });
    assert.equal((await odo(ago(6), 100000)).status, 201);
    const typo = (await odo(ago(5), 1000000)).data;
    assert.match(typo.warning, /Ungewöhnlich viele Kilometer/);
    assert.equal((await admin.get(`/models/vehicle/${v.id}`)).data.odometer, 100000, 'Ausreißer zählt nicht');
    const right = (await odo(ago(4), 100400)).data;
    assert.equal(right.warning, null, 'kein „Niedriger als …“ wegen des Ausreißers');
    assert.equal((await admin.get(`/models/vehicle/${v.id}`)).data.odometer, 100400);
    // bestätigen geht nur bei einem auffällig hohen Stand
    assert.equal((await admin.post(`/models/vehicle_odometer/${right.id}/actions/confirm`, {})).status, 400);
    const big = (await odo(ago(1), 108000)).data;
    assert.match(big.warning, /Ungewöhnlich/);
    assert.equal((await admin.get(`/models/vehicle/${v.id}`)).data.odometer, 100400);
    const c = await admin.post(`/models/vehicle_odometer/${big.id}/actions/confirm`, {});
    assert.equal(c.status, 200, JSON.stringify(c.data));
    assert.equal((await admin.get(`/models/vehicle/${v.id}`)).data.odometer, 108000, 'bestätigt = Fahrzeugstand');
  });

  test('Aufträge: Monteur aus anderem Unternehmen abgelehnt; Projekt eines fremden Unternehmens nicht nutzbar', async () => {
    const project = (await admin.post('/models/project', { name: 'Grenzprojekt 18' })).data;
    const unit = (await admin.post('/models/work_unit_type', { name: 'Zähler 18', unitLabel: 'Stück' })).data;
    const o = (await admin.post('/models/work_order', { projectId: project.id, unitTypeId: unit.id, reference: 'G-18-1' })).data;
    assert.ok(o.id, JSON.stringify(o));
    const stranger = (await admin.post('/models/employee', { firstName: 'Fremd', lastName: 'Monteur', weeklyHours: '40' })).data;
    await pgc.query('UPDATE employees SET company_id = 3 WHERE id = $1', [stranger.id]);
    const r = await admin.post('/performance/orders/assign', { ids: [o.id], employeeId: stranger.id });
    assert.equal(r.status, 400, JSON.stringify(r.data));
    assert.match(r.data.message, /anderen Unternehmen/);
    // Projekt in Unternehmen 3, Benutzer nur in Unternehmen 1
    const p3 = (await admin.post('/models/project', { name: 'Fremdprojekt 18' })).data;
    await pgc.query('UPDATE projects SET company_id = 3 WHERE id = $1', [p3.id]);
    const roles = (await admin.get('/models/role?limit=50')).data.items;
    await admin.post('/models/user', { name: 'Dispo Eins', login: 'dispo.eins18@example.com', password: 'geheim-1234', companyId: 1, roleIds: [roles.find((x) => x.name === 'Disposition').id] });
    const dispo = await login('dispo.eins18@example.com', 'geheim-1234');
    const paste = await dispo.post('/performance/orders/paste', { projectId: p3.id, unitTypeId: unit.id, text: 'G-18-2\tHauptstr. 1\t44137\tDortmund' });
    assert.ok([400, 403].includes(paste.status), JSON.stringify(paste.data));
    const direct = await dispo.post('/models/work_order', { projectId: p3.id, unitTypeId: unit.id, reference: 'G-18-3' });
    assert.ok([400, 403].includes(direct.status), JSON.stringify(direct.data));
    assert.equal(Number((await pgc.query(`SELECT count(*) FROM work_orders WHERE project_id = $1`, [p3.id])).rows[0].count), 0);
  });

  test('Kontingent-Prognose: Feiertage und Arbeitstage der Mitarbeiter, Vorgaben je Tag', async () => {
    const y = Number(berlin(new Date()).slice(0, 4)) + 1;
    const project = (await admin.post('/models/project', { name: 'Prognose 18' })).data;
    const unit = (await admin.post('/models/work_unit_type', { name: 'Prognose-Einheit 18', unitLabel: 'Stück' })).data;
    // 22.–31.12.: Mo 22 … Do 31; Feiertage 25./26.12. → Arbeitstage 22, 23, 24, 28, 29, 30, 31 (je nach Wochentag), ohne Feiertage
    await admin.post('/models/work_quota', { projectId: project.id, unitTypeId: unit.id, quantity: 1000, dateFrom: `${y}-12-22`, dateTo: `${y}-12-31` });
    const emp = (await admin.post('/models/employee', { firstName: 'Vier', lastName: 'Tage', weeklyHours: '32', workDays: '1234' })).data;
    await admin.post('/models/work_target', { employeeId: emp.id, projectId: project.id, unitTypeId: unit.id, perDay: '10', validFrom: `${y}-12-01`, validTo: `${y}-12-29` });
    const ov = await admin.get('/performance/overview');
    assert.equal(ov.status, 200, JSON.stringify(ov.data));
    const q = ov.data.quotas.find((x) => x.projectId === project.id);
    assert.ok(q, JSON.stringify(ov.data.quotas.map((x) => x.project)));
    // erwartet: Werktage Mo–Fr ohne 25./26.12.; Vorgabe nur Mo–Do bis zum 29.12.
    const days = [];
    for (let d = 22; d <= 31; d++) days.push(new Date(Date.UTC(y, 11, d)));
    const work = days.filter((d) => d.getUTCDay() >= 1 && d.getUTCDay() <= 5 && ![25, 26].includes(d.getUTCDate()));
    const planned = work.filter((d) => d.getUTCDate() <= 29 && d.getUTCDay() >= 1 && d.getUTCDay() <= 4).length * 10;
    assert.equal(q.workdaysLeft, work.length);
    assert.equal(q.forecast, planned);
    assert.equal(q.neededPerDay, Math.ceil(1000 / work.length));
  });
});

describe('QM (Issue #22): Vier-Augen bei erneutem Einreichen, „gültig ab“, Lesebestätigungen nachlegen, ohne Unternehmen, Datei ohne PDF', () => {
  const act = (c, id, key, body = {}) => c.post(`/models/qm_doc_version/${id}/actions/${key}`, body);
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  const yesterday = new Date(Date.now() - 86_400_000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  let pgc, roles, a, b, ids, va, doc;
  const versionOf = async (docId) => (await admin.get(`/models/qm_doc_version?f.documentId=${docId}&sort=-revision`)).data.items[0];

  before(async () => {
    pgc = new pg.Client(DB);
    await pgc.connect();
    roles = Object.fromEntries((await admin.get('/models/role?limit=100')).data.items.map((r) => [r.name, r.id]));
    const mk = async (name, login, role, companyId = 1) => (await admin.post('/models/user', { name, login, password: 'qm-test-123', companyId, roleIds: [roles[role]] })).data;
    ids = {
      a: await mk('Anna QM22', 'anna@qm22.example', 'Qualitätsmanagement'),
      b: await mk('Bernd QM22', 'bernd@qm22.example', 'Qualitätsmanagement'),
      c: await mk('Carla Freigabe22', 'carla@qm22.example', 'Nur Lesen'),
    };
    a = await login('anna@qm22.example', 'qm-test-123');
    b = await login('bernd@qm22.example', 'qm-test-123');
    ids.cLogin = await login('carla@qm22.example', 'qm-test-123');
    va = (await a.get('/models/qm_doc_type?q=Verfahrensanweisung')).data.items[0];
    assert.ok(va.fourEyes, 'Verfahrensanweisung mit Vier-Augen-Prinzip');
  });
  after(() => pgc.end());

  test('Vier-Augen: wer eine fremde, zurückgewiesene Fassung überarbeitet und einreicht, gibt sie nicht selbst frei', async () => {
    doc = (await a.post('/models/qm_document', { title: 'Lenkung QM22', typeId: va.id, readAll: true })).data;
    const v = await versionOf(doc.id);
    await a.patch(`/models/qm_doc_version/${v.id}`, { content: '<p>Erster Stand</p>', approverId: ids.c.id });
    assert.equal((await act(a, v.id, 'submit')).status, 200);
    assert.equal((await act(ids.cLogin, v.id, 'reject', { comment: 'Bitte ergänzen' })).status, 200);
    // Bernd überarbeitet Annas Fassung und trägt sich selbst als Freigeber ein
    await b.patch(`/models/qm_doc_version/${v.id}`, { content: '<p>Von Bernd überarbeitet</p>', approverId: ids.b.id });
    let r = await act(b, v.id, 'submit');
    assert.equal(r.status, 400, JSON.stringify(r.data));
    assert.match(r.data.message, /Vier-Augen-Prinzip: Wer die Version erstellt oder eingereicht hat/);
    await b.patch(`/models/qm_doc_version/${v.id}`, { approverId: ids.c.id });
    assert.equal((await act(b, v.id, 'submit')).status, 200);
    assert.equal((await pgc.query('SELECT submitted_by FROM qm_doc_versions WHERE id = $1', [v.id])).rows[0].submitted_by, ids.b.id);
    r = await act(ids.cLogin, v.id, 'approve');
    assert.equal(r.status, 200, JSON.stringify(r.data));
  });

  test('„Gültig ab“ vor dem Freigabetag wird abgelehnt', async () => {
    const d = (await a.post('/models/qm_document', { title: 'Rückdatiert QM22', typeId: va.id, readAll: true })).data;
    const v = await versionOf(d.id);
    await a.patch(`/models/qm_doc_version/${v.id}`, { content: '<p>Inhalt</p>', approverId: ids.c.id, validFrom: yesterday });
    assert.equal((await act(a, v.id, 'submit')).status, 200);
    let r = await act(ids.cLogin, v.id, 'approve');
    assert.equal(r.status, 400, JSON.stringify(r.data));
    assert.match(r.data.message, /„Gültig ab“ .* liegt vor dem Freigabetag/);
    assert.equal((await act(ids.cLogin, v.id, 'reject', { comment: 'Datum' })).status, 200);
    await a.patch(`/models/qm_doc_version/${v.id}`, { validFrom: today });
    assert.equal((await act(a, v.id, 'submit')).status, 200);
    r = await act(ids.cLogin, v.id, 'approve');
    assert.equal(r.status, 200, JSON.stringify(r.data));
  });

  test('Lesebestätigung für später Hinzugekommene; Dokument ohne Unternehmen erreicht alle Unternehmen', async () => {
    // neue Mitarbeiterin nach der Freigabe
    const late = (await admin.post('/models/user', { name: 'Neu Später22', login: 'neu@qm22.example', password: 'qm-test-123', companyId: 1, roleIds: [roles['Nur Lesen']] })).data;
    const cur = (await pgc.query('SELECT current_version_id FROM qm_documents WHERE id = $1', [doc.id])).rows[0].current_version_id;
    const has = async (u) => Number((await pgc.query('SELECT count(*) FROM qm_read_receipts WHERE version_id = $1 AND user_id = $2', [cur, u])).rows[0].count);
    assert.equal(await has(late.id), 0, 'bei der Freigabe noch nicht da');
    await pgc.query('SELECT qm_reminders()');
    assert.equal(await has(late.id), 1, 'nachgelegt');
    const n = (await pgc.query(`SELECT title, body FROM notifications WHERE user_id = $1 AND topic = 'qm_read' ORDER BY id DESC LIMIT 1`, [late.id])).rows[0];
    assert.match(n.body, /neu für Sie im Verteiler/);
    await pgc.query('SELECT qm_reminders()');
    assert.equal(await has(late.id), 1, 'nicht doppelt');
    // ohne Unternehmen: auch Leser anderer Unternehmen (früher nur Unternehmen 1)
    const other = (await admin.post('/models/user', { name: 'Zweite Firma22', login: 'zwei@qm22.example', password: 'qm-test-123', companyId: 3, roleIds: [roles['Nur Lesen']] })).data;
    assert.ok(other.id, JSON.stringify(other));
    const aud = async () => (await pgc.query('SELECT qm_audience($1) AS a', [doc.id])).rows[0].a;
    assert.ok(!(await aud()).includes(other.id), 'Dokument von Unternehmen 1');
    await pgc.query('UPDATE qm_documents SET company_id = NULL WHERE id = $1', [doc.id]);
    assert.ok((await aud()).includes(other.id), 'für alle Unternehmen');
  });

  test('Wiedervorlage überschritten: wöchentlich erneut erinnert', async () => {
    await pgc.query(`UPDATE qm_documents SET next_review = current_date - 3, review_reminded = true, owner_id = $2 WHERE id = $1`, [doc.id, ids.a.id]);
    const count = async () => Number((await pgc.query(`SELECT count(*) FROM notifications WHERE topic = 'qm_review' AND record_id = $1 AND title LIKE 'Wiedervorlage überfällig%'`, [doc.id])).rows[0].count);
    await pgc.query(`DELETE FROM notifications WHERE topic = 'qm_review' AND model = 'qm_document' AND record_id = $1`, [doc.id]);
    await pgc.query('SELECT qm_reminders()');
    assert.equal(await count(), 1);
    await pgc.query('SELECT qm_reminders()');
    assert.equal(await count(), 1, 'höchstens einmal je Woche');
    await pgc.query(`UPDATE notifications SET created_at = now() - interval '8 days' WHERE topic = 'qm_review' AND record_id = $1`, [doc.id]);
    await pgc.query('SELECT qm_reminders()');
    assert.equal(await count(), 2, 'nach einer Woche wieder');
  });

  test('Datei, die sich nicht in ein gestempeltes PDF umwandeln lässt: Freigabe abgelehnt', async () => {
    const d = (await a.post('/models/qm_document', { title: 'Bild QM22', typeId: va.id, readAll: true })).data;
    const v = await versionOf(d.id);
    await a.patch(`/models/qm_doc_version/${v.id}`, { contentKind: 'file', approverId: ids.c.id });
    const PNG1 = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
    assert.equal((await a.post(`/models/qm_doc_version/${v.id}/attachments`, { name: 'Ablauf.png', mimeType: 'image/png', data: PNG1.toString('base64') })).status, 201);
    assert.equal((await act(a, v.id, 'submit')).status, 200);
    const r = await act(ids.cLogin, v.id, 'approve');
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.match(r.data.message, /nicht in ein gestempeltes PDF umwandeln/);
    assert.equal((await pgc.query('SELECT state FROM qm_doc_versions WHERE id = $1', [v.id])).rows[0].state, 'approval', 'bleibt in der Freigabe');
  });
});

describe('Lager und Eingangsrechnungen (Issue #3): Nachzügler der Inventur, Zuschnitt je Unternehmen, Mehrlieferung, Fälligkeit', () => {
  const sql = async (q, params = []) => {
    const c = new pg.Client(DB);
    await c.connect();
    try {
      return (await c.query(q, params)).rows;
    } finally {
      await c.end();
    }
  };
  const act = (model, id, key, body = {}) => admin.post(`/models/${model}/${id}/actions/${key}`, body);
  let uomId, userId, invLoc;
  const product = async (name, extra = '') =>
    (await sql(`INSERT INTO products (name, type, uom_id${extra ? ', track_pieces' : ''}) VALUES ($1, 'storable', $2${extra ? ', true' : ''}) RETURNING id`, [name, uomId]))[0].id;
  const move = (p, qty, from, to) =>
    sql(`INSERT INTO stock_moves (reference, product_id, quantity, from_location_id, to_location_id, state) VALUES ('I3', $1, $2, $3, $4, 'done')`, [p, qty, from, to]);
  const quant = async (p, loc) => Number((await sql(`SELECT coalesce(sum(quantity), 0) AS q FROM stock_quants WHERE product_id = $1 AND location_id = $2`, [p, loc]))[0].q);

  before(async () => {
    [{ id: uomId }] = await sql(`SELECT id FROM uoms ORDER BY id LIMIT 1`);
    [{ id: userId }] = await sql(`SELECT min(id) AS id FROM users`);
    [{ id: invLoc }] = await sql(`SELECT id FROM stock_locations WHERE kind = 'inventory' AND active ORDER BY id LIMIT 1`);
  });

  test('Inventur: was nach dem Start dazukommt, landet auf der Zählliste und wird ungezählt nicht auf 0 gebucht', async () => {
    const [lager] = await sql(`INSERT INTO stock_locations (name, kind, company_id) VALUES ('I3-Lager', 'internal', 1) RETURNING id`);
    const a = await product('I3-A'); // beim Start da, gezählt
    const b = await product('I3-B'); // beim Start da, nicht gezählt
    const c = await product('I3-C'); // nach dem Start gekommen, per „ergänzen“ auf der Liste
    const d = await product('I3-D'); // erst nach dem Ergänzen gekommen: der Abschluss nimmt ihn auf
    await move(a, 10, invLoc, lager.id);
    await move(b, 4, invLoc, lager.id);
    const inv = (await admin.post('/models/stock_inventory', { name: 'I3', locationId: lager.id })).data;
    assert.equal((await act('stock_inventory', inv.id, 'start')).status, 200);
    await move(c, 5, invLoc, lager.id);
    let r = await act('stock_inventory', inv.id, 'refresh');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /^1 Positionen ergänzt/);
    assert.match((await act('stock_inventory', inv.id, 'refresh')).data.message, /vollständig/);
    let lines = (await admin.get(`/models/stock_inventory_line?f.inventoryId=${inv.id}`)).data.items;
    assert.equal(lines.find((l) => l.productId === c).addedAfterStart, true);
    assert.equal(lines.find((l) => l.productId === a).addedAfterStart, false);
    await sql(`UPDATE stock_inventory_lines SET counted_qty = 9, updated_by = $3 WHERE inventory_id = $1 AND product_id = $2`, [inv.id, a, userId]);
    await move(d, 3, invLoc, lager.id);

    r = await act('stock_inventory', inv.id, 'apply', { zeroUncounted: true });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(await quant(a, lager.id), 9, 'A: gezählt');
    assert.equal(await quant(b, lager.id), 0, 'B: beim Start da, nicht gezählt → 0');
    assert.equal(await quant(c, lager.id), 5, 'C: Nachzügler bleibt');
    assert.equal(await quant(d, lager.id), 3, 'D: Nachzügler bleibt');
    lines = (await admin.get(`/models/stock_inventory_line?f.inventoryId=${inv.id}`)).data.items;
    assert.ok(lines.find((l) => l.productId === d && l.addedAfterStart), 'D steht jetzt auf der Liste');
    const [note] = await sql(`SELECT body FROM messages WHERE model = 'stock_inventory' AND record_id = $1 AND body LIKE 'Inventur abgeschlossen%'`, [inv.id]);
    assert.match(note.body, /2 erst während der Zählung hinzugekommene Positionen/);
    // nach dem Abschluss lässt sich nichts mehr ergänzen
    assert.equal((await sql(`SELECT state FROM stock_inventories WHERE id = $1`, [inv.id]))[0].state, 'done');
    await assert.rejects(sql(`SELECT stock_inventory_refresh($1, $2)`, [inv.id, userId]), /laufende Zählung/);
  });

  test('Zuschnitt: gebucht auf den Einsatzort des eigenen Unternehmens; ohne Einsatzort Abbruch; ohne Lagerplatz Hinweis', async () => {
    const [comp] = await sql(`INSERT INTO companies (name) VALUES ('I3 Netz GmbH') RETURNING id`);
    const [lager] = await sql(`INSERT INTO stock_locations (name, kind, company_id) VALUES ('I3-Kabellager', 'internal', $1) RETURNING id`, [comp.id]);
    const [site] = await sql(`INSERT INTO stock_locations (name, kind, company_id) VALUES ('I3-Einsatzorte', 'site', $1) RETURNING id`, [comp.id]);
    const kabel = await product('I3-Kabel', 'pieces');
    await move(kabel, 100, invLoc, lager.id);
    const [piece] = await sql(
      `INSERT INTO cable_pieces (number, product_id, location_id, original_length, remaining_length, company_id) VALUES ('KP-I3-1', $1, $2, 100, 100, $3) RETURNING id`,
      [kabel, lager.id, comp.id],
    );
    const [cut] = await sql(`INSERT INTO cable_cuts (piece_id, length, created_by) VALUES ($1, 20, $2) RETURNING move_id`, [piece.id, userId]);
    const [mv] = await sql(`SELECT to_location_id AS t FROM stock_moves WHERE id = $1`, [cut.move_id]);
    assert.equal(mv.t, site.id, 'Einsatzort desselben Unternehmens, nicht der erste nach Nummer');
    assert.equal(await quant(kabel, lager.id), 80);

    // ohne aktiven Einsatzort: Abbruch statt stiller Nicht-Buchung
    const c = new pg.Client(DB);
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(`UPDATE stock_locations SET active = false WHERE kind = 'site'`);
      await assert.rejects(c.query(`INSERT INTO cable_cuts (piece_id, length, created_by) VALUES ($1, 5, $2)`, [piece.id, userId]), /Einsatzort/);
      await c.query('ROLLBACK');
    } finally {
      await c.end();
    }
    assert.equal((await sql(`SELECT remaining_length AS r FROM cable_pieces WHERE id = $1`, [piece.id]))[0].r, '80.00');

    // Stück ohne Lagerplatz: geschnitten wird, aber der Hinweis sagt, dass nichts abgebucht ist
    const loose = (await admin.post('/models/cable_piece', { productId: kabel, originalLength: '50' })).data;
    const r = await act('cable_piece', loose.id, 'cut', { length: '10' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /Rest 40 m Nicht vom Bestand abgebucht/);
  });

  test('Eingangsrechnung: mehr berechnet als bestellt (bei Mehrlieferung) ist eine Abweichung', async () => {
    const sup = (await admin.post('/models/partner', { name: 'I3 Lieferant', isCompany: true, isSupplier: true, paymentTermDays: 14 })).data;
    const p = await product('I3-Muffe');
    const po = (await admin.post('/models/purchase_order', { partnerId: sup.id })).data;
    const line = (await admin.post('/models/purchase_order_line', { orderId: po.id, productId: p, quantity: '10', unitPrice: '2' })).data;
    assert.equal((await act('purchase_order', po.id, 'submit')).status, 200);
    assert.equal((await act('purchase_order', po.id, 'send')).status, 200);
    // Mehrlieferung (z. B. per Scan gebucht): 12 statt 10
    const [sup1] = await sql(`SELECT id FROM stock_locations WHERE kind = 'supplier' ORDER BY id LIMIT 1`);
    const [main1] = await sql(`SELECT id FROM stock_locations WHERE kind = 'internal' AND (company_id = 1 OR company_id IS NULL) ORDER BY id LIMIT 1`);
    await sql(`INSERT INTO stock_moves (reference, product_id, quantity, from_location_id, to_location_id, state, purchase_line_id) VALUES ('WE', $1, 12, $2, $3, 'done', $4)`, [p, sup1.id, main1.id, line.id]);
    assert.equal((await admin.get(`/models/purchase_order_line/${line.id}`)).data.qtyReceived, '12.000');
    const r = await act('purchase_order', po.id, 'bill', { vendorRef: 'I3-RE-1', invoiceDate: '2026-11-02' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const bl = (await admin.get(`/models/vendor_bill_line?f.billId=${r.data.open.id}`)).data.items;
    await admin.patch(`/models/vendor_bill_line/${bl[0].id}`, { quantity: '11' }); // unter der Liefermenge, über der Bestellung
    const b = (await admin.get(`/models/vendor_bill/${r.data.open.id}`)).data;
    assert.equal(b.matchState, 'deviation');
    assert.match(b.matchNotes, /insgesamt 11 .*berechnet, aber nur 10 .*bestellt/);
  });

  test('Eingangsrechnung: von Hand eingetragene Fälligkeit bleibt beim Wechsel von Datum oder Lieferant', async () => {
    const s14 = (await admin.post('/models/partner', { name: 'I3 Lieferant 14', isCompany: true, isSupplier: true, paymentTermDays: 14 })).data;
    const s30 = (await admin.post('/models/partner', { name: 'I3 Lieferant 30', isCompany: true, isSupplier: true, paymentTermDays: 30 })).data;
    const get = async (id) => (await admin.get(`/models/vendor_bill/${id}`)).data;
    // berechnete Fälligkeit folgt Datum und Lieferant
    const auto = (await admin.post('/models/vendor_bill', { partnerId: s14.id, vendorRef: 'I3-F-1', invoiceDate: '2026-11-02' })).data;
    assert.equal(auto.dueDate, '2026-11-16');
    await admin.patch(`/models/vendor_bill/${auto.id}`, { invoiceDate: '2026-11-04' });
    assert.equal((await get(auto.id)).dueDate, '2026-11-18');
    await admin.patch(`/models/vendor_bill/${auto.id}`, { partnerId: s30.id });
    assert.equal((await get(auto.id)).dueDate, '2026-12-04');
    // von Hand: bleibt
    const man = (await admin.post('/models/vendor_bill', { partnerId: s14.id, vendorRef: 'I3-F-2', invoiceDate: '2026-11-02' })).data;
    assert.equal((await admin.patch(`/models/vendor_bill/${man.id}`, { dueDate: '2026-11-30' })).status, 200);
    await admin.patch(`/models/vendor_bill/${man.id}`, { invoiceDate: '2026-11-05' });
    assert.equal((await get(man.id)).dueDate, '2026-11-30');
    await admin.patch(`/models/vendor_bill/${man.id}`, { partnerId: s30.id, dueDate: '2026-11-30' }); // Formular schickt die Fälligkeit mit
    assert.equal((await get(man.id)).dueDate, '2026-11-30');
    // geleert: wieder berechnet
    await admin.patch(`/models/vendor_bill/${man.id}`, { dueDate: null });
    assert.equal((await get(man.id)).dueDate, '2026-12-05');
  });
});

describe('Serviceverträge (Issue #1): Kündigung zurücknehmen, Erinnerung vor Verlängerung, Preisanpassung nachholen, Rundung', () => {
  const sql = async (q, params = []) => {
    const c = new pg.Client(DB);
    await c.connect();
    try {
      return (await c.query(q, params)).rows;
    } finally {
      await c.end();
    }
  };
  const act = (id, key, body = {}) => admin.post(`/models/service_contract/${id}/actions/${key}`, body);
  const get = async (id) => (await admin.get(`/models/service_contract/${id}`)).data;
  const day = (n = 0) => new Date(Date.now() + n * 86_400_000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  const plusYears = (d, y) => `${Number(d.slice(0, 4)) + y}${d.slice(4)}`;
  const notes = async (id, like) => sql(`SELECT title, body FROM notifications WHERE model = 'service_contract' AND record_id = $1 AND title LIKE $2`, [id, like]);
  let customer;
  const contract = async (extra = {}, line = { quantity: '1', unitPrice: '100' }) => {
    const c = (await admin.post('/models/service_contract', {
      name: 'I1 Wartung', partnerId: customer.id, startDate: '2026-01-01', minTermMonths: 12, renewMonths: 12, noticeDays: 90,
      billingMonths: '12', billingMode: 'advance', serviceMonths: '0', ...extra,
    })).data;
    assert.ok(c.id, JSON.stringify(c));
    await admin.post('/models/service_contract_line', { contractId: c.id, description: 'Pauschale', taxRate: '19', ...line });
    const r = await act(c.id, 'activate');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return c;
  };

  before(async () => {
    customer = (await admin.post('/models/partner', { name: 'I1 Kunde', isCompany: true, isCustomer: true })).data;
  });

  test('Kündigung zurücknehmen stellt das Ende vor der Kündigung wieder her', async () => {
    const c = await contract();
    assert.equal((await get(c.id)).endDate, '2026-12-31');
    assert.match((await act(c.id, 'notice', { noticeReceivedOn: '2026-11-10' })).data.message, /31\.12\.2027/, 'Frist verpasst');
    assert.equal((await act(c.id, 'withdraw_notice')).status, 200);
    let x = await get(c.id);
    assert.equal(x.state, 'active');
    assert.equal(x.endDate, '2026-12-31', 'nicht ein Jahr länger');
    assert.equal(x.noticeReceivedOn, null);
    // unbefristet: nach der Rücknahme wieder ohne Ende
    const u = await contract({ minTermMonths: 0 });
    assert.equal((await get(u.id)).endDate, null);
    await act(u.id, 'notice', { noticeReceivedOn: '2026-11-10' });
    assert.ok((await get(u.id)).endDate);
    await act(u.id, 'withdraw_notice');
    x = await get(u.id);
    assert.equal(x.endDate, null);
  });

  test('Verlängert sich von selbst: Erinnerung 30 Tage vor Ablauf der Kündigungsfrist, einmal je Laufzeitende', async () => {
    const c = await contract();
    await sql(`UPDATE service_contracts SET end_date = current_date + 200 WHERE id = $1`, [c.id]);
    await sql(`SELECT service_contracts_daily()`);
    assert.equal((await notes(c.id, 'Vertrag verlängert sich%')).length, 0, 'noch nicht im Fenster');
    await sql(`UPDATE service_contracts SET end_date = current_date + 100 WHERE id = $1`, [c.id]); // Frist endet in 10 Tagen
    await sql(`SELECT service_contracts_daily()`);
    const n = await notes(c.id, 'Vertrag verlängert sich%');
    assert.equal(n.length, 1);
    assert.match(n[0].body, /Verlängert sich um 12 Monate, kündbar bis/);
    await sql(`SELECT service_contracts_daily()`);
    assert.equal((await notes(c.id, 'Vertrag verlängert sich%')).length, 1, 'nur einmal');
    // Frist schon vorbei: keine Erinnerung mehr (zu spät)
    const late = await contract();
    await sql(`UPDATE service_contracts SET end_date = current_date + 50 WHERE id = $1`, [late.id]);
    await sql(`SELECT service_contracts_daily()`);
    assert.equal((await notes(late.id, 'Vertrag verlängert sich%')).length, 0);
  });

  test('Preisanpassung: verpasste Stichtage auf einmal, ungerundet weitergerechnet; von Hand geänderter Preis gilt', async () => {
    // 0,10 € × 1000: jährlich gerundet bliebe der Preis bei 0,10 € (0,1035 → 0,10)
    const first = day(-400);
    const c = await contract({ priceAdjustPercent: '3.5', priceAdjustOn: first }, { quantity: '1000', unitPrice: '0.10' });
    const r = await admin.post('/models/service_contract/list-actions/run_due', {});
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const line = async () => (await sql(`SELECT unit_price, price_exact FROM service_contract_lines WHERE contract_id = $1`, [c.id]))[0];
    let l = await line();
    assert.equal(l.price_exact, '0.107123', '0,10 × 1,035² in einem Durchgang');
    assert.equal(l.unit_price, '0.11');
    const x = await get(c.id);
    assert.equal(x.priceAdjustOn, plusYears(first, 2));
    const [msg] = await sql(`SELECT body FROM messages WHERE model = 'service_contract' AND record_id = $1 AND body LIKE 'Preisanpassung%'`, [c.id]);
    assert.match(msg.body, /zu 2 verpassten Stichtagen/);
    const n = await notes(c.id, 'Preisanpassung%× 2');
    assert.equal(n.length, 1);
    // dritter Stichtag: weiter mit dem ungerundeten Preis
    await sql(`UPDATE service_contracts SET price_adjust_on = $2 WHERE id = $1`, [c.id, day()]);
    await admin.post('/models/service_contract/list-actions/run_due', {});
    l = await line();
    assert.equal(l.price_exact, '0.110872');
    // von Hand geändert: der ungerundete Wert entfällt
    await sql(`UPDATE service_contract_lines SET unit_price = 0.12 WHERE contract_id = $1`, [c.id]);
    l = await line();
    assert.equal(l.price_exact, null);
    assert.equal(l.unit_price, '0.12');
  });

  test('Preisanpassung: Hinweis 60 Tage vorher, einmal je Stichtag', async () => {
    const c = await contract({ priceAdjustPercent: '2', priceAdjustOn: day(90) });
    await admin.post('/models/service_contract/list-actions/run_due', {});
    assert.equal((await notes(c.id, 'Preisanpassung%am%')).length, 0, 'noch zu früh');
    await sql(`UPDATE service_contracts SET price_adjust_on = $2 WHERE id = $1`, [c.id, day(30)]);
    await admin.post('/models/service_contract/list-actions/run_due', {});
    const n = await notes(c.id, 'Preisanpassung%am%');
    assert.equal(n.length, 1);
    assert.match(n[0].body, /jetzt den Kunden informieren/);
    await admin.post('/models/service_contract/list-actions/run_due', {});
    assert.equal((await notes(c.id, 'Preisanpassung%am%')).length, 1, 'nur einmal');
    const line = (await sql(`SELECT unit_price FROM service_contract_lines WHERE contract_id = $1`, [c.id]))[0];
    assert.equal(line.unit_price, '100.00', 'angepasst wird erst am Stichtag');
  });
});

describe('Tickets (Issue #4): Dringlichkeit je Team, Fristen in Geschäftszeiten, wieder geöffnete Tickets', () => {
  const sql = async (q, params = []) => {
    const c = new pg.Client(DB);
    await c.connect();
    try {
      return (await c.query(q, params)).rows;
    } finally {
      await c.end();
    }
  };
  let companyId, office, round, cat24, catOffice;
  const ticket = async (cat, team, createdAt, extra = {}) =>
    (await sql(
      `INSERT INTO tickets (number, name, team_id, category_id, contact_name, company_id, created_at, priority) VALUES ('I4-' || nextval('tickets_id_seq'), 'I4', $1, $2, 'Kunde', $3, $4, $5)
       RETURNING id, response_due, resolve_due`,
      [team, cat, companyId, createdAt, extra.priority ?? '1'],
    ))[0];

  before(async () => {
    [{ id: companyId }] = await sql(`SELECT min(id) AS id FROM companies`);
    await sql(`UPDATE companies SET holiday_state = 'NW' WHERE id = $1`, [companyId]);
    [office] = await sql(`INSERT INTO ticket_teams (name, hours_from, hours_to, work_days) VALUES ('I4 Büro', '08:00', '17:00', '12345') RETURNING id`);
    [round] = await sql(`INSERT INTO ticket_teams (name, internal) VALUES ('I4 Rund um die Uhr', true) RETURNING id`);
    [catOffice] = await sql(`INSERT INTO ticket_categories (name, team_id, response_hours, resolve_hours) VALUES ('I4 Büro', $1, 4, 16) RETURNING id`, [office.id]);
    [cat24] = await sql(`INSERT INTO ticket_categories (name, team_id, response_hours, resolve_hours) VALUES ('I4 24h', $1, 4, 16) RETURNING id`, [round.id]);
  });

  test('Geschäftszeiten: Fristen zählen nur Mo–Fr 8–17 Uhr, Feiertage zählen nicht', async () => {
    // Freitag 15:00 → 2 h am Freitag, Rest ab Montag 8:00
    const t = await ticket(catOffice.id, office.id, '2026-11-06T15:00:00+01:00');
    assert.equal(t.response_due.toISOString(), new Date('2026-11-09T10:00:00+01:00').toISOString());
    assert.equal(t.resolve_due.toISOString(), new Date('2026-11-10T13:00:00+01:00').toISOString(), '2 + 9 + 5 Stunden');
    // Heiligabend 16:00 (Do) → 1 h, Weihnachten (Fr) Feiertag, Wochenende, Montag 28.12. ab 8:00
    const x = await ticket(catOffice.id, office.id, '2026-12-24T16:00:00+01:00');
    assert.equal(x.response_due.toISOString(), new Date('2026-12-28T11:00:00+01:00').toISOString());
    // vor Geschäftsbeginn eingegangen: Frist beginnt um 8:00; dringend = halbe Zeit
    const u = await ticket(catOffice.id, office.id, '2026-11-10T06:30:00+01:00', { priority: '3' });
    assert.equal(u.response_due.toISOString(), new Date('2026-11-10T10:00:00+01:00').toISOString());
    // ohne Geschäftszeiten wie bisher rund um die Uhr
    const r = await ticket(cat24.id, round.id, '2026-11-06T15:00:00+01:00');
    assert.equal(r.response_due.toISOString(), new Date('2026-11-06T19:00:00+01:00').toISOString());
    // Feiertage abgeschaltet: Weihnachten zählt mit
    await sql(`UPDATE ticket_teams SET skip_holidays = false WHERE id = $1`, [office.id]);
    const y = await ticket(catOffice.id, office.id, '2026-12-24T16:00:00+01:00');
    assert.equal(y.response_due.toISOString(), new Date('2026-12-25T11:00:00+01:00').toISOString());
    await sql(`UPDATE ticket_teams SET skip_holidays = true WHERE id = $1`, [office.id]);
  });

  test('Geschäftszeiten am Team: nur beide oder keine, HH:MM, Ende nach Beginn', async () => {
    let r = await admin.patch(`/models/ticket_team/${round.id}`, { hoursFrom: '08:00' });
    assert.equal(r.status, 400);
    r = await admin.patch(`/models/ticket_team/${round.id}`, { hoursFrom: '8 Uhr', hoursTo: '17:00' });
    assert.equal(r.status, 400);
    r = await admin.patch(`/models/ticket_team/${round.id}`, { hoursFrom: '17:00', hoursTo: '08:00' });
    assert.equal(r.status, 400);
    r = await admin.patch(`/models/ticket_team/${round.id}`, { workDays: '6x' });
    assert.equal(r.status, 400);
    r = await admin.patch(`/models/ticket_team/${round.id}`, { workDays: '54321' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.workDays, '12345');
  });

  test('Wieder geöffnet: neue Lösungsfrist ab dem Wiederöffnen, keine sofortige Überschreitung', async () => {
    const t = await ticket(cat24.id, round.id, new Date(Date.now() - 30 * 86_400_000).toISOString());
    await sql(`UPDATE tickets SET stage_id = ticket_stage_of('solved') WHERE id = $1`, [t.id]);
    await sql(`UPDATE tickets SET stage_id = ticket_stage_of('progress') WHERE id = $1`, [t.id]);
    const [x] = await sql(`SELECT resolve_due, reopened_at, escalated FROM tickets WHERE id = $1`, [t.id]);
    assert.ok(x.reopened_at);
    assert.ok(x.resolve_due > new Date(Date.now() + 15 * 3_600_000), 'etwa 16 Stunden ab jetzt');
    assert.ok(x.resolve_due < new Date(Date.now() + 17 * 3_600_000));
    await sql(`SELECT ticket_sla_reminders()`);
    const n = await sql(`SELECT 1 FROM notifications WHERE model = 'ticket' AND record_id = $1 AND title LIKE 'Lösungsfrist%'`, [t.id]);
    assert.equal(n.length, 0);
  });

  test('„Dringend“ unter „Meine Tickets“ nur, wenn das Team es erlaubt', async () => {
    let mine = (await admin.get('/my-tickets')).data;
    assert.equal(mine.teams.find((x) => x.id === round.id).urgent, false);
    let r = await admin.post('/my-tickets', { teamId: round.id, name: 'Drucker brennt', priority: '3' });
    assert.equal(r.status, 400);
    assert.match(r.data.message, /nicht vorgesehen/);
    // auch an der Datenbank vorbei nicht
    await assert.rejects(
      sql(`INSERT INTO tickets (name, team_id, contact_name, channel, priority, company_id) VALUES ('x', $1, 'y', 'portal', '3', $2)`, [round.id, companyId]),
      /nicht vorgesehen/,
    );
    r = await admin.post('/my-tickets', { teamId: round.id, name: 'Drucker langsam', priority: '2' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    // das Team kann hochstufen
    assert.equal((await admin.patch(`/models/ticket/${r.data.id}`, { priority: '3' })).status, 200);
    // erlaubt: geht durch
    await admin.patch(`/models/ticket_team/${round.id}`, { requesterUrgent: true });
    mine = (await admin.get('/my-tickets')).data;
    assert.equal(mine.teams.find((x) => x.id === round.id).urgent, true);
    r = await admin.post('/my-tickets', { teamId: round.id, name: 'Server aus', priority: '3' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
  });
});

describe('Schulungen (Issue #5): Lösungen erst nach Bestehen, Versuche je Tag, Kurs ohne Inhalt, Matrix, Bescheinigungsdatum', () => {
  const sql = async (q, params = []) => {
    const c = new pg.Client(DB);
    await c.connect();
    try {
      return (await c.query(q, params)).rows;
    } finally {
      await c.end();
    }
  };
  let learner, empId, course, q;

  before(async () => {
    const roles = (await admin.get('/models/role?limit=100')).data.items;
    const role = roles.find((r) => r.permissions.includes('lms.self') && !r.permissions.includes('*'));
    const u = (await admin.post('/models/user', { name: 'Lena Lernt', login: 'lena@i5.example', password: 'lernen-i5-123', companyId: 1, roleIds: [role.id] })).data;
    assert.ok(u.id, JSON.stringify(u));
    // ohne Unternehmen: gilt als Unternehmen 1
    [{ id: empId }] = await sql(`INSERT INTO employees (first_name, last_name, user_id, active, company_id) VALUES ('Lena', 'Lernt', $1, true, NULL) RETURNING id`, [u.id]);
    learner = await login('lena@i5.example', 'lernen-i5-123');
    course = (await admin.post('/models/lms_course', { title: 'I5 Brandschutz', kind: 'online', passPercent: 100, maxAttemptsPerDay: 2 })).data;
    const quiz = (await admin.post('/models/lms_lesson', { courseId: course.id, title: 'Test', kind: 'quiz' })).data;
    q = (await admin.post('/models/lms_question', { lessonId: quiz.id, question: 'Womit Fettbrand löschen?', answersText: 'Wasser\n* Löschdecke\nMehl\nZucker', explanation: 'Nie mit Wasser' })).data;
  });

  test('Kurs ohne Lektionen lässt sich nicht starten', async () => {
    const empty = (await admin.post('/models/lms_course', { title: 'I5 Leer', kind: 'online' })).data;
    const r = await learner.post('/lms/attempts', { courseId: empty.id });
    assert.equal(r.status, 400);
    assert.match(r.data.message, /keine Lektionen/);
  });

  test('Nicht bestanden: nur die Zahl der richtigen; höchstens 2 Fehlversuche am Tag; gemischte Antworten', async () => {
    const wrong = (st) => ({ [q.id]: [st.lessons[0].questions[0].answers.indexOf('Wasser')] });
    for (let i = 0; i < 2; i++) {
      const s = (await learner.post('/lms/attempts', { courseId: course.id })).data;
      assert.deepEqual([...s.lessons[0].questions[0].answers].sort(), ['Löschdecke', 'Mehl', 'Wasser', 'Zucker']);
      const [lay] = await sql(`SELECT layout FROM lms_attempts WHERE id = $1`, [s.attemptId]);
      assert.deepEqual([...lay.layout.answers[String(q.id)]].sort(), [0, 1, 2, 3], 'Reihenfolge gespeichert');
      const f = (await learner.post(`/lms/attempts/${s.attemptId}/finish`, { answers: wrong(s) })).data;
      assert.equal(f.passed, false);
      assert.equal(f.right, 0);
      assert.deepEqual(f.details, []);
      assert.ok(!JSON.stringify(f).includes('Wasser'), 'keine Erklärung');
    }
    const third = await learner.post('/lms/attempts', { courseId: course.id });
    assert.equal(third.status, 409);
    assert.match(third.data.message, /morgen/);
    // am nächsten Tag wieder (Fehlversuche zählen je Tag)
    await sql(`UPDATE lms_attempts SET finished_at = finished_at - interval '1 day' WHERE employee_id = $1 AND course_id = $2`, [empId, course.id]);
    const s = (await learner.post('/lms/attempts', { courseId: course.id })).data;
    const ok = s.lessons[0].questions[0].answers.indexOf('Löschdecke');
    const f = (await learner.post(`/lms/attempts/${s.attemptId}/finish`, { answers: { [q.id]: [ok] } })).data;
    assert.equal(f.passed, true);
    assert.deepEqual(f.details[0].correctAnswers, [ok], 'Lösung in der angezeigten Reihenfolge');
    assert.equal(f.details[0].explanation, 'Nie mit Wasser');
  });

  test('Qualifikationsmatrix zeigt Mitarbeitende ohne Unternehmen; Bescheinigung trägt das Abschlussdatum', async () => {
    const m = (await admin.get('/lms/matrix')).data;
    assert.ok(m.rows.some((r) => r.id === empId), 'Lena (ohne Unternehmen) steht in der Matrix');
    const [c] = await sql(`SELECT id FROM lms_completions WHERE employee_id = $1 AND course_id = $2`, [empId, course.id]);
    await sql(`UPDATE lms_completions SET completed_on = '2026-03-02' WHERE id = $1`, [c.id]);
    const tok = (await call(null, 'POST', '/auth/login', { login: 'lena@i5.example', password: 'lernen-i5-123' })).data.token;
    const pdf = await fetch(`${BASE}/lms/completions/${c.id}/certificate`, { headers: { authorization: `Bearer ${tok}` } });
    assert.equal(pdf.status, 200);
    const text = await pdfText(Buffer.from(await pdf.arrayBuffer()));
    assert.match(text, /, 2\.3\.2026 Unterschrift/, 'Ort, Datum = Abschlussdatum (nicht heute)');
  });
});

describe('Kleinere Punkte (Issue #7): Kreise in Hierarchien, Versionsprüfung, Vorlagenpakete, Karte', () => {
  const sql = async (q, params = []) => {
    const c = new pg.Client(DB);
    await c.connect();
    try {
      return (await c.query(q, params)).rows;
    } finally {
      await c.end();
    }
  };

  test('Kreise A → B → A werden abgelehnt (Abteilung, Kategorie, Kontakt, Vorgesetzte, Aufgabe)', async () => {
    const a = (await admin.post('/models/department', { name: 'I7 A' })).data;
    const b = (await admin.post('/models/department', { name: 'I7 B', parentId: a.id })).data;
    const c = (await admin.post('/models/department', { name: 'I7 C', parentId: b.id })).data;
    let r = await admin.patch(`/models/department/${a.id}`, { parentId: c.id });
    assert.equal(r.status, 400);
    assert.match(r.data.message, /Kreis/);
    assert.ok(r.data.fields?.parentId);
    const k1 = (await admin.post('/models/product_category', { name: 'I7 K1' })).data;
    const k2 = (await admin.post('/models/product_category', { name: 'I7 K2', parentId: k1.id })).data;
    assert.equal((await admin.patch(`/models/product_category/${k1.id}`, { parentId: k2.id })).status, 400);
    const p1 = (await admin.post('/models/partner', { name: 'I7 Firma', isCompany: true })).data;
    const p2 = (await admin.post('/models/partner', { name: 'I7 Tochter', isCompany: true, parentId: p1.id })).data;
    assert.equal((await admin.patch(`/models/partner/${p1.id}`, { parentId: p2.id })).status, 400);
    const [e1] = await sql(`INSERT INTO employees (last_name, active) VALUES ('I7 Chefin', true) RETURNING id`);
    const [e2] = await sql(`INSERT INTO employees (last_name, active, manager_id) VALUES ('I7 Mitarbeiter', true, $1) RETURNING id`, [e1.id]);
    await assert.rejects(sql(`UPDATE employees SET manager_id = $1 WHERE id = $2`, [e2.id, e1.id]), /Kreis/);
    const t1 = (await admin.post('/models/task', { name: 'I7 Aufgabe' })).data;
    const t2 = (await admin.post('/models/task', { name: 'I7 Teilaufgabe', parentId: t1.id })).data;
    assert.equal((await admin.patch(`/models/task/${t1.id}`, { parentId: t2.id })).status, 400);
    // gültige Umhängung geht weiter
    assert.equal((await admin.patch(`/models/department/${c.id}`, { parentId: a.id })).status, 200);
  });

  test('Änderung mit veraltetem Stand (offline auf zwei Geräten) wird mit 409 abgelehnt', async () => {
    const p = (await admin.post('/models/partner', { name: 'I7 Versionskunde', isCompany: true })).data;
    const tok = (await call(null, 'POST', '/auth/login', { login: 'admin@example.com', password: 'test-admin-1' })).data.token;
    const patch = (body, base) =>
      fetch(`${BASE}/models/partner/${p.id}`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json', 'x-kraken-base-updated-at': base },
        body: JSON.stringify(body),
      });
    let r = await patch({ city: 'Gerät A' }, p.updatedAt);
    assert.equal(r.status, 200);
    const a = await r.json();
    r = await patch({ city: 'Gerät B' }, p.updatedAt); // beruht auf dem alten Stand
    assert.equal(r.status, 409);
    assert.match((await r.json()).message, /anderen Gerät/);
    assert.equal((await admin.get(`/models/partner/${p.id}`)).data.city, 'Gerät A', 'nicht überschrieben');
    r = await patch({ city: 'Gerät B' }, a.updatedAt);
    assert.equal(r.status, 200);
  });

  test('Vorlagenpaket: Prüfung mit Fundstelle; neuere Version bringt Vorhandenes auf den neuen Stand', async () => {
    const bad = await admin.post('/packages/upload', { code: 'i7-paket', name: 'I7', version: 1, projectTemplates: [{ name: 'I7 Vorlage', steps: [{ name: 'Start', dueFrom: 'start' }] }] });
    assert.equal(bad.status, 400);
    assert.match(bad.data.message, /projectTemplates › 1 › steps › 1 › kind/);
    const [tpl] = await sql(`SELECT schema, applies_to FROM form_templates ORDER BY id LIMIT 1`);
    const v1 = {
      code: 'i7-paket', name: 'I7', version: 1,
      formTemplates: [{ code: 'i7-form', name: 'I7 Prüfprotokoll', appliesTo: tpl.applies_to, schema: tpl.schema }],
      terms: [{ model: 'lead', label: 'I7 Anfrage', labelPlural: 'I7 Anfragen' }],
      projectTemplates: [{ name: 'I7 Vorlage', steps: [{ name: 'Start', kind: 'office', dueFrom: 'start', dueDays: 0 }] }],
    };
    let r = await admin.post('/packages/upload', v1);
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.created.formTemplates, 1);
    // gleiche Version noch einmal: nichts ändert sich
    r = await admin.post('/packages/upload', { ...v1, formTemplates: [{ ...v1.formTemplates[0], name: 'I7 geändert' }] });
    assert.match(r.data.message, /alles war schon vorhanden/);
    assert.equal((await sql(`SELECT name FROM form_templates WHERE code = 'i7-form'`))[0].name, 'I7 Prüfprotokoll');
    // Version 2: korrigierte Vorlage, Bezeichnung, zusätzlicher Schritt
    const v2 = {
      ...v1, version: 2,
      formTemplates: [{ ...v1.formTemplates[0], name: 'I7 Prüfprotokoll (neu)' }],
      terms: [{ model: 'lead', label: 'I7 Interessent', labelPlural: 'I7 Interessenten' }],
      projectTemplates: [{ name: 'I7 Vorlage', steps: [...v1.projectTemplates[0].steps, { name: 'Abnahme', kind: 'milestone', dueFrom: 'step', after: 'Start', dueDays: 5 }] }],
    };
    r = await admin.post('/packages/upload', v2);
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.updated.formTemplates, 1);
    assert.match(r.data.message, /auf den Stand der neuen Paketversion/);
    assert.equal((await sql(`SELECT name FROM form_templates WHERE code = 'i7-form'`))[0].name, 'I7 Prüfprotokoll (neu)');
    assert.equal((await sql(`SELECT label FROM terms WHERE model = 'lead' AND field IS NULL`))[0].label, 'I7 Interessent');
    const steps = await sql(`SELECT s.name FROM project_template_steps s JOIN project_templates t ON t.id = s.template_id WHERE t.name = 'I7 Vorlage' ORDER BY s.id`);
    assert.deepEqual(steps.map((x) => x.name), ['Start', 'Abnahme']);
    assert.equal((await sql(`SELECT version FROM installed_packages WHERE code = 'i7-paket'`))[0].version, 2);
  });

  test('Karte: Modulbeschreibung nennt den Datenfluss an Dritte', async () => {
    const mods = (await admin.get('/modules')).data;
    const map = mods.find((m) => m.code === 'map');
    assert.ok(map);
    assert.match(map.description, /Datenschutz/);
    assert.match(map.description, /OpenStreetMap/);
  });
});

describe('Datenbank: Indizes (Audit P1)', () => {
  test('jeder Verweis auf Geschäftsdaten hat einen Index (Reiter, Filter, Auslöser, Löschprüfung)', async () => {
    const require = createRequire(import.meta.url);
    const { registerAllModels } = require('../dist/models');
    const { allModels, tableOf } = require('../dist/core/registry');
    registerAllModels();
    // ohne Index: Unternehmen, kleine gemeinsame Auswahllisten (Modelle ohne Unternehmen), Lohn-Exporte (nur Nachschlagen beim Löschen);
    // Verweise auf Benutzer nur, wenn sie „gehört zu“ bedeuten (user_id), nicht Bearbeiter/Genehmiger
    const skip = new Set(['companies', 'work_unit_types', 'payroll_exports', 'payroll_master_exports', ...allModels().filter((d) => !d.companyField && !d.companyVia).map(tableOf)]);
    const c = new pg.Client(DB);
    await c.connect();
    const { rows } = await c.query(`
      SELECT c.conrelid::regclass::text AS t, a.attname AS col, c.confrelid::regclass::text AS ref
      FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      WHERE c.contype = 'f' AND array_length(c.conkey, 1) = 1
        AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.conrelid AND i.indkey[0] = c.conkey[1])`);
    await c.end();
    const missing = rows.filter((r) => !skip.has(r.ref) && (r.ref !== 'users' || r.col === 'user_id')).map((r) => `${r.t}.${r.col} → ${r.ref}`);
    assert.deepEqual(missing.sort(), [], 'Index anlegen (Migration und index() in src/db/schema.ts)');
  });
});

describe('Anmeldung aus dem Zwischenspeicher (Audit P3)', () => {
  let role, user, tok, key, c;
  const version = async () => Number((await c.query('SELECT v FROM auth_version')).rows[0].v);
  const status = async (t, url = '/models/uom?limit=1') => (await call(t, 'GET', url)).status;

  before(async () => {
    c = new pg.Client(DB);
    await c.connect();
    role = (await admin.post('/models/role', { name: 'Einheiten lesen (Cache)', permissions: ['uom.read'] })).data;
    user = (await admin.post('/models/user', { name: 'Cora Cache', login: 'cora@cache.example', password: 'cache-test-1', companyId: 1, roleIds: [role.id] })).data;
    tok = (await call(null, 'POST', '/auth/login', { login: 'cora@cache.example', password: 'cache-test-1' })).data.token;
    key = /(kr_[A-Za-z0-9_-]+)/.exec((await admin.post(`/models/user/${user.id}/actions/apiKey`, { name: 'Cache-Test' })).data.message)[1];
  });
  after(() => c.end());

  test('wiederholte Anfragen lesen Benutzer, Rollen, Unternehmen und Sitzungen nicht neu', async () => {
    assert.equal(await status(tok), 200); // füllt den Zwischenspeicher
    assert.equal(await status(key), 200);
    const lock = new pg.Client(DB);
    await lock.connect();
    await lock.query('BEGIN');
    await lock.query('LOCK TABLE users, roles, user_roles, user_companies, revoked_tokens, api_keys IN ACCESS EXCLUSIVE MODE');
    try {
      const soon = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r('wartet auf gesperrte Tabelle'), 3000))]);
      assert.equal(await soon(status(tok)), 200, 'Anmeldetoken');
      assert.equal(await soon(status(key)), 200, 'API-Schlüssel');
    } finally {
      await lock.query('ROLLBACK');
      await lock.end();
    }
  });

  test('Änderungen an Rechten, Schlüsseln und Sitzungen wirken bei der nächsten Anfrage', async () => {
    assert.equal(await status(tok), 200);
    // Recht aus der Rolle nehmen und zurückgeben
    await admin.patch(`/models/role/${role.id}`, { permissions: ['task.read'] });
    assert.equal(await status(tok), 403);
    assert.equal(await status(key), 403);
    await admin.patch(`/models/role/${role.id}`, { permissions: ['uom.read'] });
    assert.equal(await status(tok), 200);
    // Rolle abnehmen
    await admin.patch(`/models/user/${user.id}`, { roleIds: [] });
    assert.equal(await status(tok), 403);
    await admin.patch(`/models/user/${user.id}`, { roleIds: [role.id] });
    assert.equal(await status(tok), 200);
    // Unternehmen: nur freigeschaltete lassen sich anzeigen
    const c2 = (await admin.post('/models/company', { name: 'Cache Zwei GmbH' })).data.id;
    const shown = async () => (await (await fetch(`${BASE}/auth/me`, { headers: { authorization: `Bearer ${tok}` } })).json()).companies.map((x) => x.id);
    assert.ok(!(await shown()).includes(c2));
    await admin.patch(`/models/user/${user.id}`, { companyIds: [c2] });
    assert.ok((await shown()).includes(c2));
    // API-Schlüssel sperren
    const [k] = (await c.query('SELECT id FROM api_keys WHERE user_id = $1', [user.id])).rows;
    await c.query('UPDATE api_keys SET active = false WHERE id = $1', [k.id]);
    assert.equal(await status(key), 401);
    // abmelden und archivieren
    const second = (await call(null, 'POST', '/auth/login', { login: 'cora@cache.example', password: 'cache-test-1' })).data.token;
    await call(tok, 'POST', '/auth/logout', {});
    assert.equal(await status(tok), 401);
    assert.equal(await status(second), 200);
    await admin.patch(`/models/user/${user.id}`, { active: false });
    assert.equal(await status(second), 401);
  });

  test('Anmelden und „zuletzt benutzt“ verwerfen den Zwischenspeicher nicht', async () => {
    const u = (await admin.post('/models/user', { name: 'Leo Login', login: 'leo@cache.example', password: 'cache-test-2', companyId: 1, roleIds: [role.id] })).data;
    const before = await version();
    const t = (await call(null, 'POST', '/auth/login', { login: 'leo@cache.example', password: 'cache-test-2' })).data.token;
    assert.ok(t);
    await c.query('UPDATE api_keys SET last_used_at = now()');
    assert.equal(await version(), before, 'letzte Anmeldung und Schlüssel-Nutzung sind keine Rechteänderung');
    await admin.patch(`/models/user/${u.id}`, { name: 'Leo L.' });
    assert.ok((await version()) > before, 'echte Änderung am Benutzer');
  });
});

describe('Logikprüfung (Rest): Feiertage am Arbeitsort, halbe Tage, Buchen in übergebenen Zeitraum', () => {
  let pgc;
  const berlin = (d) => d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  const act = (model, id, key, body = {}) => admin.post(`/models/${model}/${id}/actions/${key}`, body);
  before(async () => {
    pgc = new pg.Client(DB);
    await pgc.connect();
  });
  after(() => pgc.end());

  test('14: Feiertage nach dem Bundesland am Mitarbeiter (sonst Unternehmen)', async () => {
    // Fronleichnam 27.05.2027 (Donnerstag): Feiertag in NW, nicht in Niedersachsen
    const e = (await admin.post('/models/employee', { firstName: 'Nora', lastName: 'Niedersachsen', weeklyHours: '40', entryDate: '2020-01-01' })).data;
    const types = Object.fromEntries((await admin.get('/models/leave_type?limit=50')).data.items.map((t) => [t.kind, t.id]));
    const days = async () => Number((await pgc.query(`SELECT sum(fraction) AS d FROM leave_days_of($1, '2027-05-24', '2027-05-28', 'full')`, [e.id])).rows[0].d);
    assert.equal(await days(), 4, 'Unternehmen in NW: Fronleichnam frei');
    assert.equal((await admin.patch(`/models/employee/${e.id}`, { holidayState: 'NI' })).status, 200);
    assert.equal(await days(), 5, 'Arbeitsort Niedersachsen: Fronleichnam ist Arbeitstag');
    const v = await admin.post('/models/leave', { employeeId: e.id, typeId: types.vacation, dateFrom: '2027-05-24', dateTo: '2027-05-28' });
    assert.equal(Number(v.data.days), 5);
    assert.equal((await admin.patch(`/models/employee/${e.id}`, { holidayState: 'XX' })).status, 400);
  });

  test('15: vormittags Urlaub und nachmittags krank am selben Tag; ganzer Tag bleibt eine Überschneidung', async () => {
    const e = (await admin.post('/models/employee', { firstName: 'Hanna', lastName: 'Halbtag', weeklyHours: '40', entryDate: '2020-01-01' })).data;
    const types = Object.fromEntries((await admin.get('/models/leave_type?limit=50')).data.items.map((t) => [t.kind, t.id]));
    const day = '2026-09-08'; // Dienstag, vergangen
    const v = (await admin.post('/models/leave', { employeeId: e.id, typeId: types.vacation, dateFrom: day, dateTo: day, dayPart: 'am' })).data;
    assert.equal((await act('leave', v.id, 'approve')).status, 200);
    const s = await admin.post('/models/leave', { employeeId: e.id, typeId: types.sick, dateFrom: day, dateTo: day, dayPart: 'pm' });
    assert.equal(s.status, 201, JSON.stringify(s.data));
    assert.equal((await admin.get(`/models/leave/${v.id}`)).data.state, 'approved', 'Urlaub am Vormittag bleibt');
    assert.equal(Number((await pgc.query('SELECT * FROM leave_vacation_balance($1, 2026)', [e.id])).rows[0].taken), 0.5);
    const again = await admin.post('/models/leave', { employeeId: e.id, typeId: types.special, dateFrom: day, dateTo: day, dayPart: 'am' });
    assert.equal(again.status, 409, 'Vormittag ist schon belegt');
    assert.equal((await admin.post('/models/leave', { employeeId: e.id, typeId: types.special, dateFrom: day, dateTo: day })).status, 409);
    // Tagesübersicht: beide Hälften zählen (Urlaub + Krankheit = ganzer Tag gutgeschrieben, kein „fehlt“)
    const d = (await pgc.query(`SELECT target_minutes, leave_minutes, leave_name, flags FROM attendance_days WHERE employee_id = $1 AND day = $2`, [e.id, day])).rows[0];
    assert.ok(d, 'vergangener Arbeitstag hat eine Zeile');
    assert.deepEqual([d.target_minutes, d.leave_minutes], [480, 480]);
    assert.match(d.leave_name, /\(vormittags\) \+ .*\(nachmittags\)/);
    assert.ok(!d.flags.includes('missing'), JSON.stringify(d.flags));
  });

  test('16: Rechnung mit Datum vor dem DATEV-Stand – Hinweis gleich beim Buchen', async () => {
    const today = berlin(new Date());
    const partner = (await admin.post('/models/partner', { name: 'Kunde Datev-Stand', isCustomer: true, street: 'Weg 1', zip: '44137', city: 'Dortmund', email: 'ds@example.com' })).data;
    const mk = async (invoiceDate) => {
      const inv = (await admin.post('/models/invoice', { partnerId: partner.id, invoiceDate })).data;
      await admin.post('/models/invoice_line', { invoiceId: inv.id, description: 'Pauschale', quantity: '1', unitPrice: '100', taxRate: '19' });
      return inv;
    };
    await pgc.query(`UPDATE companies SET datev_invoices_until = $1::date - 10 WHERE id = 1`, [today]);
    const until = (await admin.get('/models/company/1')).data.datevInvoicesUntil;
    const old = await mk(until);
    let r = await act('invoice', old.id, 'post');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /schon an DATEV übergeben – diese Rechnung liegt davor/);
    const fresh = await mk(today);
    r = await act('invoice', fresh.id, 'post');
    assert.doesNotMatch(r.data.message, /DATEV/);
  });
});

describe('Nachkalkulation je Projekt: Erlöse, Lohn, Material, Fremdleistungen, Spesen, Obligo', () => {
  let pgc, saved, project, other, empA, empB, empC, empD, faktura, viewer, monteur, monteurEmp;
  const act = (model, id, key, body = {}) => admin.post(`/models/${model}/${id}/actions/${key}`, body);
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const D1 = '2026-10-06'; // Dienstag, Einsätze
  const D2 = '2026-10-07'; // Mittwoch, nur Bautagesbericht

  before(async () => {
    pgc = new pg.Client(DB);
    await pgc.connect();
    saved = (await admin.get('/models/company/1')).data;
    // Freigabegrenze hoch, damit der Admin Bestellungen und Rechnungen ohne zweite Person freigibt
    await admin.patch('/models/company/1', { email: 'rechnung@test.example', phone: '0231 123', vatId: 'DE123456789', iban: 'DE89370400440532013000', street: 'Industriestr. 5', zip: '44147', city: 'Dortmund', defaultHourlyCost: '50', purchaseApprovalThreshold: '100000' });
    const customer = (await admin.post('/models/partner', { name: 'Stadtwerke Kalkulation', isCustomer: true, street: 'Am Werk 1', zip: '44135', city: 'Dortmund', email: 'rechnung@sw-kalk.example' })).data.id;
    const supplier = (await admin.post('/models/partner', { name: 'Tiefbau Kalkulation GmbH', isCompany: true, isSupplier: true })).data.id;
    project = (await admin.post('/models/project', { name: 'Kalkulation Glasfaser Süd', code: 'KGS', partnerId: customer, state: 'active' })).data;
    other = (await admin.post('/models/project', { name: 'Kalkulation Nachbarprojekt', partnerId: customer, state: 'active' })).data;
    const task = (await admin.post('/models/task', { name: 'Trasse Los 1', projectId: project.id })).data.id;

    // Mitarbeiter: A mit eigenem Satz (60), B mit Vorgabe des Unternehmens (50), C nur im Bautagesbericht (40), D ohne Einsatz
    empA = (await admin.post('/models/employee', { firstName: 'Anna', lastName: 'Kalk', weeklyHours: '40', entryDate: '2020-01-01', hourlyCost: '60' })).data;
    empB = (await admin.post('/models/employee', { firstName: 'Bernd', lastName: 'Kalk', weeklyHours: '40', entryDate: '2020-01-01' })).data;
    empC = (await admin.post('/models/employee', { firstName: 'Carla', lastName: 'Kalk', weeklyHours: '40', entryDate: '2020-01-01', hourlyCost: '40' })).data;
    empD = (await admin.post('/models/employee', { firstName: 'Dirk', lastName: 'Kalk', weeklyHours: '40', entryDate: '2020-01-01' })).data;
    // A: 8 Std. geplant, nicht gestempelt → geplante Zeit; B: halber Tag auf dem Projekt, halber Tag woanders, gestempelt
    const asg = (employeeId, projectId, from, to) => admin.post('/models/assignment', { employeeId, projectId, start: `${D1}T${from}:00+02:00`, end: `${D1}T${to}:00+02:00` });
    assert.equal((await asg(empA.id, project.id, '07:00', '15:00')).status, 201);
    assert.equal((await asg(empB.id, project.id, '07:00', '11:00')).status, 201);
    assert.equal((await asg(empB.id, other.id, '11:00', '15:00')).status, 201);
    // geplant in der Zukunft: zählt nur als geplant
    assert.equal((await admin.post('/models/assignment', { employeeId: empA.id, projectId: project.id, start: '2027-03-02T07:00:00+01:00', end: '2027-03-02T11:00:00+01:00' })).status, 201);
    assert.equal((await admin.post('/models/attendance', { employeeId: empB.id, checkIn: `${D1}T07:00:00+02:00`, checkOut: `${D1}T14:30:00+02:00`, note: 'Test Kalkulation' })).status, 201);
    // C: Bautagesbericht ohne Einsatz, 07:00–12:30 mit 30 Min. Pause = 5 Std.
    const rep = await admin.post('/models/work_report', { taskId: task, date: D2, workStart: '07:00', workEnd: '12:30', breakMinutes: 30, crewIds: [empC.id] });
    assert.equal(rep.status, 201, JSON.stringify(rep.data));

    // Erlöse: Rechnung 3000 auf das Projekt; Rechnung 1000 storniert; Auftrag 2 × 500 über eine Sammelrechnung des Nachbarprojekts
    const inv = async (amount) => {
      const i = (await admin.post('/models/invoice', { partnerId: customer, projectId: project.id })).data.id;
      await admin.post('/models/invoice_line', { invoiceId: i, description: 'Pauschale', quantity: '1', unitPrice: amount, taxRate: '19' });
      const p = await act('invoice', i, 'post');
      assert.equal(p.status, 200, JSON.stringify(p.data));
      return i;
    };
    await inv('3000');
    assert.equal((await act('invoice', await inv('1000'), 'reverse')).status, 200);
    const order = async (projectId, qty, price) => {
      const o = (await admin.post('/models/sale_order', { partnerId: customer, projectId, billingMethod: 'ordered' })).data.id;
      await admin.post('/models/sale_order_line', { orderId: o, description: 'Leistung', quantity: qty, unitPrice: price, taxRate: '19' });
      assert.equal((await act('sale_order', o, 'confirm')).status, 200);
      return o;
    };
    const oP = await order(project.id, '2', '500');
    const oQ = await order(other.id, '1', '700');
    // dazu ein beauftragter, noch nicht berechneter Auftrag
    await order(project.id, '1', '2500');
    const sammel = await act('sale_order', oQ, 'invoice', { invoiceType: 'standard', basis: 'ordered', extraOrderIds: [oP] });
    assert.equal(sammel.status, 200, JSON.stringify(sammel.data));
    assert.equal((await act('invoice', sammel.data.open.id, 'post')).status, 200);
    assert.equal((await admin.get(`/models/invoice/${sammel.data.open.id}`)).data.projectId, other.id, 'Sammelrechnung läuft über das Nachbarprojekt');

    // Material: Lagerprodukt 12,50 €; 10 an den Einsatzort, 2 zurück
    const uoms = (await admin.get('/models/uom?limit=50')).data.items;
    const stk = uoms.find((u) => u.symbol === 'Stk').id;
    const rohr = (await admin.post('/models/product', { name: 'Schutzrohr Kalkulation', type: 'storable', uomId: stk, costPrice: '12.50' })).data.id;
    const locs = (await admin.get('/models/stock_location?limit=100')).data.items;
    const main = locs.find((l) => l.code === 'LAGER').id;
    const site = locs.find((l) => l.kind === 'site').id;
    const inventory = locs.find((l) => l.kind === 'inventory').id;
    const move = async (from, to, quantity, projectId) => {
      const m = (await admin.post('/models/stock_move', { productId: rohr, quantity, fromLocationId: from, toLocationId: to, projectId })).data.id;
      assert.equal((await act('stock_move', m, 'book')).status, 200);
    };
    await move(inventory, main, '100', null);
    await move(main, site, '10', project.id);
    await move(site, main, '2', project.id);

    // Eingangsrechnungen: Kopf mit Projekt (800) und Position mit Projekt auf fremder Rechnung (200); Entwurf zählt nicht
    const bill = async (projectId, lines, approve = true) => {
      const b = (await admin.post('/models/vendor_bill', { partnerId: supplier, vendorRef: `KALK-${Math.random()}`, invoiceDate: '2026-10-10', projectId })).data.id;
      for (const l of lines) await admin.post('/models/vendor_bill_line', { billId: b, quantity: '1', taxRate: '19', ...l });
      if (approve) { const a = await act('vendor_bill', b, 'approve', {}); assert.equal(a.status, 200, JSON.stringify(a.data)); }
    };
    await bill(project.id, [{ description: 'Minibagger Miete', unitPrice: '800' }]);
    await bill(null, [{ description: 'Spülbohrung', unitPrice: '200', projectId: project.id }, { description: 'Anderes', unitPrice: '999' }]);
    await bill(project.id, [{ description: 'noch in Prüfung', unitPrice: '5000' }], false);

    // Obligo: bestellte Dienstleistung 300, noch ohne Eingangsrechnung
    const po = (await admin.post('/models/purchase_order', { partnerId: supplier, projectId: project.id })).data.id;
    await admin.post('/models/purchase_order_line', { orderId: po, description: 'Verkehrssicherung', quantity: '1', unitPrice: '300' });
    const sub = await act('purchase_order', po, 'submit');
    assert.equal(sub.status, 200, JSON.stringify(sub.data));
    if (sub.data.record.state !== 'approved') assert.equal((await act('purchase_order', po, 'approve')).status, 200);
    assert.equal((await act('purchase_order', po, 'send', {})).status, 200);

    // Spesen: Beleg mit Projekt, genehmigt
    const roles = (await admin.get('/models/role?limit=50')).data.items;
    const role = (n) => roles.find((r) => r.name === n).id;
    const uMon = (await admin.post('/models/user', { name: 'Mona Kalk', login: 'mona.kalk@example.com', password: 'geheim-1234', companyId: 1, roleIds: [role('Monteur')] })).data;
    monteurEmp = (await admin.post('/models/employee', { firstName: 'Mona', lastName: 'Kalk', weeklyHours: '40', entryDate: '2020-01-01', userId: uMon.id })).data;
    monteur = await login('mona.kalk@example.com', 'geheim-1234');
    const day = new Date(Date.now() - 3 * 86_400_000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
    const ex = await monteur.post('/expenses/self', { kind: 'receipt', day, category: 'material', receiptAmount: 45.5, merchant: 'Baumarkt', projectId: project.id, files: [{ name: 'bon.png', mimeType: 'image/png', data: PNG }] });
    assert.equal(ex.status, 201, JSON.stringify(ex.data));
    const ap = await admin.post(`/expenses/approvals/${ex.data.id}`, { decision: 'approve' });
    assert.equal(ap.status, 200, JSON.stringify(ap.data));

    await admin.post('/models/user', { name: 'Fritzi Faktura', login: 'fritzi.kalk@example.com', password: 'geheim-1234', companyId: 1, roleIds: [role('Faktura')] });
    faktura = await login('fritzi.kalk@example.com', 'geheim-1234');
    await admin.post('/models/user', { name: 'Paul Projekte', login: 'paul.kalk@example.com', password: 'geheim-1234', companyId: 1, roleIds: [role('Disposition')] });
    viewer = await login('paul.kalk@example.com', 'geheim-1234');
  });
  after(async () => {
    await admin.patch('/models/company/1', { defaultHourlyCost: saved.defaultHourlyCost ?? null, purchaseApprovalThreshold: saved.purchaseApprovalThreshold ?? null });
    await pgc.end();
  });

  test('Erlöse je Position: Sammelrechnung zählt beim Projekt des Auftrags, Storno hebt sich auf', async () => {
    const r = await admin.get(`/projects/${project.id}/costing`);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const s = r.data.summary;
    assert.equal(s.revenue, 4000, '3000 + 1000 − 1000 (Storno) + 2 × 500 aus der Sammelrechnung');
    assert.equal(s.orderValue, 3500);
    assert.equal(s.unbilled, 2500);
    assert.equal(r.data.invoices.length, 4);
    const other_ = (await admin.get(`/projects/${other.id}/costing`)).data.summary;
    assert.equal(other_.revenue, 700, 'das Nachbarprojekt behält nur seine eigene Position');
  });

  test('Lohn: gestempelte Zeit verteilt auf die Einsätze, sonst geplante Zeit, Bautagesbericht an Tagen ohne Einsatz', async () => {
    const d = (await admin.get(`/projects/${project.id}/costing`)).data;
    const by = Object.fromEntries(d.labour.map((l) => [l.employeeId, l]));
    // A: nicht gestempelt → 8 Std. aus dem Einsatz; die 4 Std. im März 2027 sind nur geplant
    assert.deepEqual([by[empA.id].hours, by[empA.id].unclockedHours, by[empA.id].plannedHours, by[empA.id].rate, by[empA.id].cost], [8, 8, 12, 60, 480]);
    // B: gestempelte Arbeitszeit des Tages zur Hälfte (4 von 8 geplanten Stunden) auf dem Projekt, Satz des Unternehmens
    const net = Number((await pgc.query('SELECT net_minutes FROM attendance_days WHERE employee_id = $1 AND day = $2', [empB.id, D1])).rows[0].net_minutes);
    assert.ok(net > 0);
    assert.equal(by[empB.id].clockedHours, Math.round((net / 2 / 60) * 100) / 100);
    assert.equal(by[empB.id].rate, 50);
    assert.equal(by[empB.id].ownRate, false);
    // C: 5 Std. laut Bautagesbericht
    assert.deepEqual([by[empC.id].reportHours, by[empC.id].cost], [5, 200]);
    assert.equal(by[empD.id], undefined);
    const labour = 480 + Math.round((net / 2 / 60) * 50 * 100) / 100 + 200;
    assert.equal(d.summary.labour, Math.round(labour * 100) / 100);
  });

  test('Material, Fremdleistungen, Spesen, Obligo und Ergebnis', async () => {
    const d = (await admin.get(`/projects/${project.id}/costing`)).data;
    const s = d.summary;
    assert.equal(s.material, 100, '8 × 12,50 €');
    assert.deepEqual(d.material.map((m) => [m.name, m.qty]), [['Schutzrohr Kalkulation', 8]]);
    assert.equal(s.vendor, 1000, '800 (Kopf) + 200 (Position); Entwurf und fremde Position zählen nicht');
    assert.equal(s.expenses, 45.5);
    assert.equal(s.commitments, 300);
    assert.equal(s.costs, Math.round((s.labour + s.material + s.vendor + s.expenses + s.bonus) * 100) / 100);
    assert.equal(s.result, Math.round((s.revenue - s.costs) * 100) / 100);
    assert.equal(s.margin, Math.round((s.result / s.revenue) * 1000) / 10);
  });

  test('Lagerware aus einer Bestellung zählt einmal: beim Ausgeben, nicht noch einmal mit der Eingangsrechnung', async () => {
    const before = (await admin.get(`/projects/${project.id}/costing`)).data.summary;
    const supplier = (await admin.post('/models/partner', { name: 'Kabelhandel Kalk', isCompany: true, isSupplier: true })).data.id;
    const stk = (await admin.get('/models/uom?limit=50')).data.items.find((u) => u.symbol === 'Stk').id;
    const muffe = (await admin.post('/models/product', { name: 'Muffe Kalkulation', type: 'storable', uomId: stk, costPrice: '20' })).data.id;
    const po = (await admin.post('/models/purchase_order', { partnerId: supplier, projectId: project.id })).data.id;
    await admin.post('/models/purchase_order_line', { orderId: po, productId: muffe, quantity: '5', unitPrice: '20' });
    const sub = await act('purchase_order', po, 'submit');
    if (sub.data.record.state !== 'approved') await act('purchase_order', po, 'approve');
    await act('purchase_order', po, 'send', {});
    assert.equal((await admin.get(`/projects/${project.id}/costing`)).data.summary.commitments, before.commitments + 100, 'Lagerware bis zum Wareneingang im Obligo');
    assert.equal((await act('purchase_order', po, 'receive', { mode: 'all' })).status, 200);
    const b = (await act('purchase_order', po, 'bill', { vendorRef: 'KALK-MUFFE-1', invoiceDate: '2026-10-12' })).data;
    const billId = b.open?.id ?? (await admin.get(`/models/vendor_bill?f.purchaseOrderId=${po}`)).data.items[0]?.id;
    assert.ok(billId, JSON.stringify(b));
    assert.equal((await act('vendor_bill', billId, 'approve', {})).status, 200);
    let s = (await admin.get(`/projects/${project.id}/costing`)).data.summary;
    assert.equal(s.vendor, before.vendor, 'Wareneingang ins Lager: Eingangsrechnung zählt nicht');
    assert.equal(s.material, before.material, 'noch im Lager');
    assert.equal(s.commitments, before.commitments);
    const locs = (await admin.get('/models/stock_location?limit=100')).data.items;
    const m = (await admin.post('/models/stock_move', { productId: muffe, quantity: '3', fromLocationId: locs.find((l) => l.code === 'LAGER').id, toLocationId: locs.find((l) => l.kind === 'site').id, projectId: project.id })).data.id;
    assert.equal((await act('stock_move', m, 'book')).status, 200);
    s = (await admin.get(`/projects/${project.id}/costing`)).data.summary;
    assert.equal(s.material, before.material + 60, 'beim Ausgeben: 3 × 20 €');
  });

  test('Übersicht: Filter wie in der Projektliste, Summen wie im Einzelprojekt', async () => {
    const r = await admin.get('/projects/costing?f.state=active&q=Kalkulation');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const row = r.data.items.find((p) => p.id === project.id);
    const detail = (await admin.get(`/projects/${project.id}/costing`)).data.summary;
    assert.equal(row.name, 'Kalkulation Glasfaser Süd');
    assert.equal(row.partner, 'Stadtwerke Kalkulation');
    for (const k of ['revenue', 'costs', 'result', 'labour', 'material', 'vendor', 'expenses', 'commitments', 'hours']) assert.equal(row[k], detail[k], k);
    assert.ok(r.data.items.some((p) => p.id === other.id));
    assert.ok(!(await admin.get('/projects/costing?f.state=done&q=Kalkulation')).data.items.some((p) => p.id === project.id));
  });

  test('Rechte: Faktura darf, Disposition nicht; Kostensatz nur mit dem Recht sichtbar, auch nicht im eigenen Verlauf', async () => {
    assert.equal((await faktura.get(`/projects/${project.id}/costing`)).status, 200);
    assert.equal((await faktura.get('/projects/costing')).status, 200);
    assert.equal((await viewer.get(`/projects/${project.id}/costing`)).status, 403);
    assert.equal((await viewer.get('/projects/costing')).status, 403);
    // Knopf am Projekt nur mit dem Recht
    const meta = async (who) => (await who.get('/meta')).data.find((m) => m.name === 'project').actions.map((a) => a.key);
    assert.ok((await meta(faktura)).includes('costing'));
    assert.ok(!(await meta(viewer)).includes('costing'));
    const open = await act('project', project.id, 'costing');
    assert.equal(open.data.url, `/projekte/nachkalkulation/${project.id}`);
    // Feldrecht: Disposition liest Mitarbeiter, sieht den Satz aber nicht und kann ihn nicht ändern
    assert.equal((await viewer.get(`/models/employee/${empA.id}`)).data.hourlyCost, null);
    assert.equal((await viewer.get(`/models/company/1`)).data.defaultHourlyCost ?? null, null);
    assert.equal((await admin.get(`/models/employee/${empA.id}`)).data.hourlyCost, '60.00');
    // die eigene Zeile: Privatdaten sichtbar, der Kostensatz nicht – auch nicht im Verlauf
    await admin.patch(`/models/employee/${monteurEmp.id}`, { hourlyCost: '55', privateCity: 'Hagen' });
    const own = (await monteur.get(`/models/employee/${monteurEmp.id}`)).data;
    assert.equal(own.privateCity, 'Hagen');
    assert.equal(own.hourlyCost, null);
    const hist = (await monteur.get(`/models/employee/${monteurEmp.id}/history`)).data;
    assert.ok(hist.some((h) => h.changes && 'privateCity' in h.changes), 'eigene Privatdaten im Verlauf');
    assert.ok(!hist.some((h) => h.changes && 'hourlyCost' in h.changes), 'Kostensatz nicht im Verlauf');
    assert.equal((await pgc.query(`SELECT 1 FROM roles WHERE name = 'Faktura' AND permissions @> ARRAY['project.costing']`)).rowCount, 1);
    // nicht negativ
    assert.equal((await admin.patch(`/models/employee/${empA.id}`, { hourlyCost: '-1' })).status >= 400, true);
  });
});

describe('Projektzeit: Stempelzeit auf Projekte buchen – App, Lohnexport je Kostenstelle, Nachkalkulation', () => {
  let pgc, pa, pb, pc, task, theo, theoEmp, emma;
  const D = '2026-11-03'; // Dienstag
  const D2 = '2026-11-04';
  const at = (day, hm) => `${day}T${hm}:00+01:00`;
  const manual = async (employeeId, day, from, to, projectId) => {
    const r = await admin.post('/models/attendance', { employeeId, checkIn: at(day, from), checkOut: at(day, to), note: 'Test Projektzeit', ...(projectId ? { projectId } : {}) });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    return r.data;
  };
  const split = async (emp, from, to = from) =>
    (await pgc.query('SELECT day::text, project_id, booked, round(minutes, 2)::float AS m FROM attendance_project_minutes($1, $2, $3) ORDER BY day, booked DESC, project_id', [emp, from, to])).rows;

  before(async () => {
    pgc = new pg.Client(DB);
    await pgc.connect();
    pa = (await admin.post('/models/project', { name: 'Projektzeit Nord', code: 'PZN', state: 'active', costCenter: '4510' })).data;
    pb = (await admin.post('/models/project', { name: 'Projektzeit Süd', code: 'PZS', state: 'active', costCenter: '4520' })).data;
    pc = (await admin.post('/models/project', { name: 'Projektzeit storniert', state: 'cancelled' })).data;
    task = (await admin.post('/models/task', { name: 'Projektzeit Bericht', projectId: pb.id })).data.id;
    const roles = (await admin.get('/models/role?limit=50')).data.items;
    const u = (await admin.post('/models/user', { name: 'Theo Takt', login: 'theo.takt@example.com', password: 'geheim-1234', companyId: 1, roleIds: [roles.find((r) => r.name === 'Monteur').id] })).data;
    theoEmp = (await admin.post('/models/employee', { firstName: 'Theo', lastName: 'Takt', weeklyHours: '40', entryDate: '2020-01-01', userId: u.id, hourlyCost: '40' })).data;
    theo = await login('theo.takt@example.com', 'geheim-1234');
    emma = (await admin.post('/models/employee', { firstName: 'Emma', lastName: 'Takt', weeklyHours: '40', entryDate: '2020-01-01', hourlyCost: '45' })).data;
  });
  after(() => pgc.end());

  test('App: Kommen mit Projekt, Wechsel ohne Lücke, Vorschläge und Suche', async () => {
    // heute auf Nord eingeplant → Vorschlag oben
    const now = Date.now();
    const asg = await admin.post('/models/assignment', { employeeId: theoEmp.id, projectId: pa.id, start: new Date(now - 2 * 3_600_000).toISOString(), end: new Date(now + 2 * 3_600_000).toISOString() });
    assert.equal(asg.status, 201, JSON.stringify(asg.data));
    let s = (await theo.get('/attendance/self')).data;
    assert.equal(s.openProject, null);
    assert.equal(s.projects[0].id, pa.id);
    assert.equal(s.projects[0].today, true);

    let r = await theo.post('/attendance/self', { projectId: pa.id });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual([r.data.status, r.data.projectId], ['in', pa.id]);
    assert.equal((await theo.get('/attendance/self')).data.openProject.id, pa.id);

    // in der ersten Minute: nur das Projekt des laufenden Abschnitts ändern
    r = await theo.post('/attendance/self/project', { projectId: pb.id });
    assert.equal(r.data.status, 'switched', JSON.stringify(r.data));
    const rows = async () => (await pgc.query('SELECT project_id, check_in, check_out, minutes FROM attendances WHERE employee_id = $1 AND active ORDER BY check_in', [theoEmp.id])).rows;
    assert.deepEqual((await rows()).map((x) => [x.project_id, x.check_out]), [[pb.id, null]]);
    assert.equal((await theo.post('/attendance/self/project', { projectId: pb.id })).data.status, 'same');

    // stornierte Projekte und Unsinn werden abgelehnt
    r = await theo.post('/attendance/self/project', { projectId: pc.id });
    assert.equal(r.status, 400);
    assert.match(r.data.message, /keine Zeit buchen/);
    assert.equal((await theo.post('/attendance/self/project', { projectId: 'Nord' })).status, 400);
    r = await theo.post('/attendance/self/project', { projectId: 999999 });
    assert.deepEqual([r.status, r.data.message], [400, 'Projekt nicht gefunden']);

    // zwei Stunden später auf „ohne Projekt“: Abschnitt endet, neuer beginnt im selben Augenblick
    await pgc.query(`UPDATE attendances SET check_in = check_in - interval '2 hours' WHERE employee_id = $1 AND check_out IS NULL`, [theoEmp.id]);
    r = await theo.post('/attendance/self/project', { projectId: null });
    assert.equal(r.data.status, 'switched');
    const [first, second] = await rows();
    assert.equal(first.project_id, pb.id);
    assert.equal(first.minutes, 120);
    assert.equal(second.project_id, null);
    assert.equal(second.check_out, null);
    assert.equal(first.check_out.getTime(), second.check_in.getTime(), 'keine Lücke, also keine Pause');
    assert.equal((await theo.get('/attendance/self')).data.openProject, null);
    // zuletzt gebucht: Süd steht jetzt auch zur Auswahl
    assert.ok((await theo.get('/attendance/self')).data.projects.some((p) => p.id === pb.id && !p.today));

    // Suche: laufende Projekte, kein storniertes
    const found = (await theo.get('/attendance/self/projects?q=Projektzeit')).data.items.map((p) => p.id);
    assert.ok(found.includes(pa.id) && found.includes(pb.id));
    assert.ok(!found.includes(pc.id));
    assert.deepEqual((await theo.get('/attendance/self/projects?q=PZS')).data.items.map((p) => p.id), [pb.id]);
    assert.equal((await theo.get('/attendance/self/projects?q=100%25')).status, 200, 'Platzhalter werden wörtlich gesucht');

    // Gehen wie bisher (Kiosk und App ohne Projekt unverändert)
    await pgc.query(`UPDATE attendances SET check_in = check_in - interval '5 minutes', check_out = check_out - interval '5 minutes' WHERE employee_id = $1 AND check_out IS NOT NULL`, [theoEmp.id]);
    await pgc.query(`UPDATE attendances SET check_in = check_in - interval '5 minutes' WHERE employee_id = $1 AND check_out IS NULL`, [theoEmp.id]);
    r = await theo.post('/attendance/self', {});
    assert.equal(r.data.status, 'out', JSON.stringify(r.data));
    assert.equal((await theo.post('/attendance/self/project', { projectId: pa.id })).status, 400, 'nicht angemeldet: kein Wechsel');
  });

  test('Aufteilung: gebuchte Zeit beim Projekt, der Rest nach Einsatzplan – im Lohnexport je Kostenstelle wie in der Nachkalkulation', async () => {
    // Einsatz Nord 07–15 Uhr; gestempelt 07–10 auf Süd, 10–15:30 ohne Projekt → 510 Min., 30 Min. Pause nach ArbZG, 480 Min. Arbeitszeit
    assert.equal((await admin.post('/models/assignment', { employeeId: emma.id, projectId: pa.id, start: at(D, '07:00'), end: at(D, '15:00') })).status, 201);
    await manual(emma.id, D, '07:00', '10:00', pb.id);
    await manual(emma.id, D, '10:00', '15:30');
    const day = (await pgc.query('SELECT net_minutes, deducted_minutes FROM attendance_days WHERE employee_id = $1 AND day = $2', [emma.id, D])).rows[0];
    assert.deepEqual([day.net_minutes, day.deducted_minutes], [480, 30]);
    const south = Math.round(((480 * 180) / 510) * 100) / 100;
    const north = Math.round(((480 * 330) / 510) * 100) / 100;
    assert.deepEqual(await split(emma.id, D), [
      { day: D, project_id: pb.id, booked: true, m: south },
      { day: D, project_id: pa.id, booked: false, m: north },
    ]);
    const cc = (await pgc.query('SELECT cost_center, round(minutes, 2)::float AS m FROM payroll_cost_center_minutes($1, $2, $2)', [emma.id, D])).rows;
    assert.deepEqual(cc, [{ cost_center: '4510', m: north }, { cost_center: '4520', m: south }]);

    // Nachkalkulation: Süd bekommt die gebuchte Zeit (ohne Einsatz dort), Nord den Rest
    const labour = async (p) => (await admin.get(`/projects/${p.id}/costing`)).data.labour.find((l) => l.employeeId === emma.id);
    const s = await labour(pb);
    assert.deepEqual([s.clockedHours, s.bookedHours, s.plannedHours], [Math.round((south / 60) * 100) / 100, Math.round((south / 60) * 100) / 100, 0]);
    assert.equal(s.cost, Math.round((south / 60) * 45 * 100) / 100);
    const n = await labour(pa);
    assert.deepEqual([n.clockedHours, n.bookedHours, n.unclockedHours, n.plannedHours], [Math.round((north / 60) * 100) / 100, 0, 0, 8]);
  });

  test('Tag ohne Einsatz: gebuchte Zeit zählt, der Bautagesbericht nicht noch einmal; ungebuchte Zeit ohne Einsatz hat keine Kostenstelle', async () => {
    await manual(emma.id, D2, '07:00', '12:00', pa.id);
    const rep = await admin.post('/models/work_report', { taskId: task, date: D2, workStart: '07:00', workEnd: '12:00', breakMinutes: 0, crewIds: [emma.id] });
    assert.equal(rep.status, 201, JSON.stringify(rep.data));
    assert.deepEqual(await split(emma.id, D2), [{ day: D2, project_id: pa.id, booked: true, m: 300 }]);
    const south = (await admin.get(`/projects/${pb.id}/costing`)).data.labour.find((l) => l.employeeId === emma.id);
    assert.equal(south.reportHours, 0, 'Bautagesbericht zählt nicht, wenn die Zeit schon gebucht ist');

    // ohne Projekt und ohne Einsatz: wie bisher ohne Kostenstelle
    const free = await manual(emma.id, '2026-11-05', '07:00', '11:00');
    assert.deepEqual(await split(emma.id, '2026-11-05'), [{ day: '2026-11-05', project_id: null, booked: false, m: 240 }]);
    // Projekt nachträglich ändern braucht keine Begründung (Zeiten bleiben gleich) – stornierte Projekte nicht
    let r = await admin.patch(`/models/attendance/${free.id}`, { projectId: pb.id });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(await split(emma.id, '2026-11-05'), [{ day: '2026-11-05', project_id: pb.id, booked: true, m: 240 }]);
    r = await admin.patch(`/models/attendance/${free.id}`, { projectId: pc.id });
    assert.equal(r.status, 400);
    assert.ok(r.data.fields?.projectId || /keine Zeit buchen/.test(r.data.message), JSON.stringify(r.data));
  });
});

describe('SEPA-Überweisung: Zahlungslauf mit Skonto, pain.001, Bankabgleich, Storno', () => {
  // eigenes Unternehmen: offene Eingangsrechnungen anderer Testteile bleiben außen vor
  const OWN = 'DE44500105175407324931';
  let c, token, mueller, kies, ohneKonto, run;
  let n = 0;
  const today = (d = 0) => new Date(Date.now() + d * 86400000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  const inC = async (method, url, body) => {
    const res = await fetch(BASE + url, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}), 'x-kraken-company': String(c), 'x-kraken-companies': String(c) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: res.status === 204 ? null : await res.json() };
  };
  const act = (model, id, key, body = {}) => inC('POST', `/models/${model}/${id}/actions/${key}`, body);
  const get = async (model, id) => (await inC('GET', `/models/${model}/${id}`)).data;
  const bill = async (partnerId, net, invoiceDate) => {
    const b = await inC('POST', '/models/vendor_bill', { partnerId, vendorRef: `ZL-${++n}`, invoiceDate });
    assert.equal(b.status, 201, JSON.stringify(b.data));
    assert.equal(b.data.companyId, c);
    assert.equal((await inC('POST', '/models/vendor_bill_line', { billId: b.data.id, description: 'Material', quantity: '1', unitPrice: String(net), taxRate: '19' })).status, 201);
    const a = await act('vendor_bill', b.data.id, 'approve');
    assert.equal(a.status, 200, JSON.stringify(a.data));
    return get('vendor_bill', b.data.id);
  };
  const linesOf = async (runId) => (await inC('GET', `/models/payment_run_line?f.runId=${runId}&limit=100`)).data.items;
  const fileOf = async (id) => (await fetch(`${BASE}/attachments/${id}`, { headers: { authorization: `Bearer ${token}` } })).text();
  const camt = (id, entries) => `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"><BkToCstmrStmt><GrpHdr><MsgId>${id}</MsgId><CreDtTm>${today()}T18:00:00</CreDtTm></GrpHdr>
<Stmt><Id>ZL-${id}</Id><ElctrncSeqNb>1</ElctrncSeqNb><Acct><Id><IBAN>${OWN}</IBAN></Id></Acct>
${entries.map((e, i) => `<Ntry><Amt Ccy="EUR">${e.amount}</Amt><CdtDbtInd>DBIT</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>${e.date}</Dt></BookgDt><ValDt><Dt>${e.date}</Dt></ValDt><AcctSvcrRef>ZL-${id}-${i}</AcctSvcrRef>
<NtryDtls><TxDtls><Refs><EndToEndId>${e.e2e ?? 'NOTPROVIDED'}</EndToEndId></Refs><RltdPties><Cdtr><Pty><Nm>${e.name}</Nm></Pty></Cdtr>${e.iban ? `<CdtrAcct><Id><IBAN>${e.iban}</IBAN></Id></CdtrAcct>` : ''}</RltdPties>
<RmtInf><Ustrd>${e.text}</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>`).join('\n')}
</Stmt></BkToCstmrStmt></Document>`;
  const upload = (xml) => inC('POST', '/bank/statements', { name: 'auszug.xml', data: Buffer.from(xml).toString('base64') });
  const bankLines = async (statementId) => (await inC('GET', `/bank/lines?state=all&statementId=${statementId}`)).data.items;

  before(async () => {
    token = (await call(null, 'POST', '/auth/login', { login: 'admin@example.com', password: 'test-admin-1' })).data.token;
    const r = await admin.post('/models/company', { name: 'Zahlungslauf Tiefbau GmbH', iban: OWN, bic: 'INGDDEFFXXX', purchaseApprovalThreshold: '100000' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    c = r.data.id;
    mueller = (await inC('POST', '/models/partner', { name: 'Baustoffe Müller & Co. KG', isSupplier: true, paymentTermDays: 30, skontoDays: 10, skontoPercent: '2' })).data;
    assert.equal((await inC('POST', '/models/partner_bank', { partnerId: mueller.id, iban: 'DE02 3704 0044 0532 0131 11', bic: 'COBADEFFXXX', accountHolder: 'Baustoffe Müller & Co. KG' })).status, 201);
    kies = (await inC('POST', '/models/partner', { name: 'Kies Ruhr GmbH', isSupplier: true, paymentTermDays: 14 })).data;
    assert.equal((await inC('POST', '/models/partner_bank', { partnerId: kies.id, iban: 'DE75120300001020304050' })).status, 201);
    ohneKonto = (await inC('POST', '/models/partner', { name: 'Ohne Konto GmbH', isSupplier: true })).data;
  });

  test('Zahlungslauf: Fälliges und Skonto einsammeln, Datei erzeugen, Zahlungen mit Skonto verbucht, danach unveränderlich', async () => {
    const sk = await bill(mueller.id, 1000, today(-3)); // fällig in 27 Tagen, Skonto 2 % noch 7 Tage
    const ueber = await bill(kies.id, 100, today(-20)); // seit 6 Tagen fällig, kein Skonto vereinbart
    const spaeter = await bill(kies.id, 50, today()); // fällig in 14 Tagen – nächster Lauf
    const teil = await bill(mueller.id, 200, today(-40)); // fällig, schon teilweise bezahlt – kein Skonto mehr
    assert.equal((await act('vendor_bill', teil.id, 'pay', { paidAt: today(-5), amount: '100' })).status, 200);
    const kein = await bill(ohneKonto.id, 10, today(-40));
    const gut = await bill(kies.id, -20, today(-5)); // Gutschrift des Lieferanten
    assert.equal(Number(gut.amountTotal), -23.8);

    const rr = await inC('POST', '/models/payment_run', {});
    assert.equal(rr.status, 201, JSON.stringify(rr.data));
    run = rr.data;
    assert.match(run.number, /^UL-\d{5}$/);
    const { targetDayAfter, addDays } = createRequire(import.meta.url)('../dist/billing/target.js');
    assert.equal(run.executionDate, targetDayAfter(today(), 1), 'nächster Bankarbeitstag');
    assert.equal(run.dueUntil, addDays(run.executionDate, 7), 'bis zum nächsten Lauf in einer Woche');

    let r = await act('payment_run', run.id, 'collect');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /^3 Rechnungen übernommen/);
    assert.match(r.data.message, /Skonto 23,80\s€/);
    assert.match(r.data.message, new RegExp(`${kein.number} \\(ZL-\\d+\\) \\(Ohne Konto GmbH: kein Bankkonto beim Lieferanten\\)`));
    const lines = await linesOf(run.id);
    const line = (b) => lines.find((l) => l.billId === b.id);
    assert.deepEqual(lines.map((l) => l.billId).sort(), [sk.id, ueber.id, teil.id].sort(), 'nicht fällig, ohne Konto und Gutschrift fehlen');
    assert.ok(!line(spaeter) && !line(gut));
    assert.deepEqual([line(sk).amount, line(sk).discount], ['1166.20', '23.80']);
    assert.equal(line(sk).iban, 'DE02370400440532013111');
    assert.equal(line(sk).accountHolder, 'Baustoffe Müller & Co. KG');
    assert.match(line(sk).remittance, /^Rechnung ZL-\d+ vom \d\d\.\d\d\.\d{4}, abzgl\. 23,80 EUR Skonto$/);
    assert.deepEqual([line(teil).amount, line(teil).discount], ['138.00', '0.00']);
    assert.equal(line(ueber).amount, '119.00');
    let cur = await get('payment_run', run.id);
    assert.deepEqual([cur.amountTotal, cur.discountTotal, cur.lineCount], ['1423.20', '23.80', 3]);

    // nichts doppelt: ein zweiter Lauf findet nichts, ein Entwurf lässt sich löschen
    const run2 = (await inC('POST', '/models/payment_run', {})).data;
    assert.match((await act('payment_run', run2.id, 'collect')).data.message, /^0 Rechnungen/);
    assert.equal((await inC('DELETE', `/models/payment_run/${run2.id}`)).status, 204);

    // Teilzahlung zwischendurch: die Überweisung schrumpft beim Verbuchen
    assert.equal((await act('vendor_bill', ueber.id, 'pay', { paidAt: today(), amount: '19' })).status, 200);
    r = await act('payment_run', run.id, 'execute');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /^3 Überweisung\(en\) über 1\.404,20\s€ verbucht \(Skonto 23,80\s€\)/);
    cur = await get('payment_run', run.id);
    assert.equal(cur.state, 'done');
    assert.deepEqual([cur.amountTotal, cur.discountTotal], ['1404.20', '23.80']);
    assert.equal(r.data.download, cur.fileId, 'Datei wird gleich heruntergeladen');
    assert.equal((await act('payment_run', run.id, 'download')).data.download, cur.fileId);

    const xml = await fileOf(cur.fileId);
    assert.match(xml, /urn:iso:std:iso:20022:tech:xsd:pain\.001\.001\.09/);
    assert.equal(xml.match(/<CtrlSum>1404\.20<\/CtrlSum>/g)?.length, 2);
    assert.equal(xml.match(/<CdtTrfTxInf>/g)?.length, 3);
    assert.match(xml, new RegExp(`<ReqdExctnDt><Dt>${run.executionDate}</Dt></ReqdExctnDt>`));
    assert.match(xml, new RegExp(`<DbtrAcct><Id><IBAN>${OWN}</IBAN>`));
    assert.match(xml, /<Nm>Baustoffe Mueller \+ Co\. KG<\/Nm>/, 'SEPA-Zeichensatz');
    assert.match(xml, /<CdtrAgt><FinInstnId><BICFI>COBADEFFXXX<\/BICFI>/);
    assert.match(xml, new RegExp(`<EndToEndId>${run.number}-${line(sk).id}</EndToEndId>`));
    assert.match(xml, /<InstdAmt Ccy="EUR">100\.00<\/InstdAmt>/, 'Teilzahlung abgezogen');

    // Rechnungen bezahlt, Skonto gebucht; die Zahlung kennt ihre Laufzeile
    const paid = await get('vendor_bill', sk.id);
    assert.deepEqual([paid.state, paid.amountPaid, paid.discount, paid.amountResidual, paid.paidAt], ['paid', '1166.20', '23.80', '0.00', run.executionDate]);
    const pays = (await inC('GET', `/models/vendor_bill_payment?f.billId=${sk.id}`)).data.items;
    assert.equal(pays.length, 1);
    assert.equal(pays[0].note, `Überweisung ${run.number}`);
    assert.equal(pays[0].date, run.executionDate);
    assert.equal((await get('vendor_bill', ueber.id)).state, 'paid');
    assert.equal((await get('vendor_bill', spaeter.id)).state, 'approved');

    // unveränderlich
    assert.equal((await inC('PATCH', `/models/payment_run/${run.id}`, { executionDate: addDays(run.executionDate, 7) })).status, 409);
    assert.equal((await inC('DELETE', `/models/payment_run_line/${lines[0].id}`)).status, 409);
    assert.equal((await inC('DELETE', `/models/payment_run/${run.id}`)).status, 409);
  });

  test('Bankabgleich: Sammelbuchung und End-to-End-ID belegen die gebuchten Zahlungen – keine zweite Zahlung, Lösen lässt sie stehen', async () => {
    const day = run.executionDate;
    let r = await upload(camt('A', [{ amount: '1404.20', date: day, name: 'Sammler', text: `SEPA-Sammelueberweisung ${run.number}` }]));
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.statements[0].matched, 1, 'Sammelbuchung automatisch erkannt');
    const [bl] = await bankLines(r.data.statements[0].id);
    assert.equal(bl.state, 'matched');
    assert.equal(bl.assigned.length, 3);
    const runPays = async () =>
      (await Promise.all((await linesOf(run.id)).map(async (l) => (await inC('GET', `/models/vendor_bill_payment?f.billId=${l.billId}`)).data.items))).flat().filter((p) => p.note === `Überweisung ${run.number}`);
    assert.ok((await runPays()).every((p) => p.bankLineId === bl.id));
    assert.equal((await runPays()).length, 3, 'keine weitere Zahlung');

    // Lösen: die Zahlungen bleiben, nur die Verknüpfung geht
    assert.equal((await inC('POST', `/bank/lines/${bl.id}/unassign`, {})).status, 200);
    assert.ok((await runPays()).every((p) => p.bankLineId === null));
    assert.equal((await get('vendor_bill', (await linesOf(run.id))[0].billId)).state, 'paid');
    assert.equal((await bankLines(r.data.statements[0].id))[0].state, 'open');
    // von Hand wieder zuordnen
    const assigned = await inC('POST', `/bank/lines/${bl.id}/assign`, { items: [{ model: 'transfer_run', id: run.id }] });
    assert.equal(assigned.status, 200, JSON.stringify(assigned.data));
    assert.ok((await runPays()).every((p) => p.bankLineId === bl.id));
    assert.equal((await bankLines(r.data.statements[0].id))[0].state, 'matched');
    const twice = await inC('POST', `/bank/lines/${bl.id}/assign`, { items: [{ model: 'transfer_run', id: run.id }] });
    assert.equal(twice.status, 409, 'nichts mehr offen');

    // einzelne Überweisung über die End-to-End-ID
    const b = await bill(kies.id, 10, today(-30));
    const run2 = (await inC('POST', '/models/payment_run', {})).data;
    assert.match((await act('payment_run', run2.id, 'collect')).data.message, /^1 Rechnung übernommen/);
    assert.equal((await act('payment_run', run2.id, 'execute')).status, 200);
    const [l2] = await linesOf(run2.id);
    r = await upload(camt('B', [{ amount: '11.90', date: run2.executionDate, name: 'Kies Ruhr GmbH', iban: 'DE75120300001020304050', e2e: `${run2.number}-${l2.id}`, text: 'Rechnung' }]));
    assert.equal(r.data.statements[0].matched, 1);
    const [pay] = (await inC('GET', `/models/vendor_bill_payment?f.billId=${b.id}`)).data.items;
    assert.ok(pay.bankLineId, 'mit dem Umsatz verknüpft');
    assert.equal((await inC('GET', `/models/vendor_bill_payment?f.billId=${b.id}`)).data.items.length, 1);
  });

  test('Storno: nur solange kein Kontoumsatz die Überweisung belegt; Zahlungen zurück, Rechnungen wieder offen und im nächsten Lauf', async () => {
    let r = await act('payment_run', run.id, 'cancel', { reason: 'Test' });
    assert.equal(r.status, 409);
    assert.match(r.data.message, /schon überwiesen/);

    const b = await bill(mueller.id, 300, today(-35));
    const run3 = (await inC('POST', '/models/payment_run', {})).data;
    await act('payment_run', run3.id, 'collect');
    assert.equal((await act('payment_run', run3.id, 'execute')).status, 200);
    assert.equal((await get('vendor_bill', b.id)).state, 'paid');
    r = await act('payment_run', run3.id, 'cancel', { reason: 'Datei von der Bank abgelehnt' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /1 Zahlung\(en\) zurückgenommen/);
    const back = await get('vendor_bill', b.id);
    assert.deepEqual([back.state, back.amountResidual], ['approved', '357.00']);
    const cancelled = await get('payment_run', run3.id);
    assert.deepEqual([cancelled.state, cancelled.cancelReason], ['cancelled', 'Datei von der Bank abgelehnt']);
    assert.equal((await act('payment_run', run3.id, 'cancel', { reason: 'noch mal' })).status, 409);
    const run4 = (await inC('POST', '/models/payment_run', {})).data;
    assert.match((await act('payment_run', run4.id, 'collect')).data.message, /^1 Rechnung übernommen/);
  });

  test('Regeln: Ausführungstag ein Bankarbeitstag und nicht vorbei, „fällig bis“ nicht davor; ohne IBAN des Unternehmens keine Datei', async () => {
    const { targetDayAfter, addDays } = createRequire(import.meta.url)('../dist/billing/target.js');
    let sat = today(1);
    while (new Date(`${sat}T12:00:00Z`).getUTCDay() !== 6) sat = addDays(sat, 1);
    let r = await inC('POST', '/models/payment_run', { executionDate: sat });
    assert.equal(r.status, 400);
    assert.ok(r.data.fields?.executionDate, JSON.stringify(r.data));
    r = await inC('POST', '/models/payment_run', { executionDate: today(-1) });
    assert.equal(r.status, 400);
    assert.ok(r.data.fields?.executionDate, JSON.stringify(r.data));
    const exec = targetDayAfter(today(), 2);
    r = await inC('POST', '/models/payment_run', { executionDate: exec, dueUntil: today() });
    assert.equal(r.status, 400);
    assert.ok(r.data.fields?.dueUntil, JSON.stringify(r.data));

    const open = (await inC('GET', '/models/payment_run?f.state=draft')).data.items[0];
    assert.ok(open && open.lineCount > 0, 'Entwurf aus dem Storno-Test');
    await admin.patch(`/models/company/${c}`, { iban: null });
    r = await act('payment_run', open.id, 'execute');
    assert.equal(r.status, 400);
    assert.match(r.data.message, /IBAN/);
    await admin.patch(`/models/company/${c}`, { iban: OWN });
    // Zeilen entstehen nur durch „Fällige einsammeln“; eine Rechnung steht höchstens in einem offenen Lauf (prüft die Datenbank)
    const [l] = await linesOf(open.id);
    const other = (await inC('POST', '/models/payment_run', {})).data;
    r = await inC('POST', '/models/payment_run_line', { runId: other.id, billId: l.billId, amount: '1', iban: l.iban, accountHolder: 'x', remittance: 'x' });
    assert.equal(r.status, 400, JSON.stringify(r.data));
    const pgc = new pg.Client(DB);
    await pgc.connect();
    await assert.rejects(
      pgc.query(`INSERT INTO payment_run_lines (run_id, bill_id, partner_id, amount, iban, account_holder, remittance) VALUES ($1, $2, $3, 1, $4, 'x', 'x')`, [other.id, l.billId, l.partnerId, l.iban]),
      /schon im offenen Zahlungslauf/,
    );
    await pgc.end();
    // Faktura darf, Monteur sieht keine Zahlungsläufe
    const roles = (await admin.get('/models/role?limit=50')).data.items;
    const faktura = roles.find((x) => x.name === 'Faktura').permissions;
    assert.ok(faktura.includes('payment_run.create'));
    // Zeilen nur lesen und aus dem Entwurf entfernen – angelegt werden sie allein vom Einsammeln
    assert.ok(faktura.includes('payment_run_line.delete') && !faktura.includes('payment_run_line.create'));
    assert.ok(!roles.find((x) => x.name === 'Monteur').permissions.some((p) => p.startsWith('payment_run')));
  });
});

describe('Zwei-Faktor-Anmeldung: Einrichten, Code, Wiederherstellung, Pflicht je Rolle, eigenes Passwort', () => {
  // eigene TOTP-Berechnung (RFC 6238) – prüft den Server gegen eine unabhängige Umsetzung
  const { createHmac } = createRequire(import.meta.url)('node:crypto');
  const b32 = (s) => {
    let bits = 0, v = 0;
    const out = [];
    for (const ch of s) {
      v = (v << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(ch);
      bits += 5;
      if (bits >= 8) out.push((v >>> (bits -= 8)) & 255);
    }
    return Buffer.from(out);
  };
  const stepNow = () => Math.floor(Date.now() / 30000);
  const codeAt = (secret, step) => {
    const c = Buffer.alloc(8);
    c.writeBigUInt64BE(BigInt(step));
    const h = createHmac('sha1', b32(secret)).update(c).digest();
    const o = h[19] & 15;
    return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6).padStart(6, '0');
  };
  // Codes eines Tests im selben 30-Sekunden-Fenster: kurz vor dem Wechsel lieber auf den nächsten Schritt warten
  const stableWindow = async () => {
    while (Date.now() % 30000 > 22000) await new Promise((r) => setTimeout(r, 250));
    return stepNow();
  };
  const PW_A = 'Anna-Passwort-1';
  const PW_B = 'Bernd-Passwort-1';
  const raw = (body) => call(null, 'POST', '/auth/login', body);
  let a, b, roleId, pgc, secretA, recoveryA, aSelf;

  before(async () => {
    pgc = new pg.Client(DB);
    await pgc.connect();
    roleId = (await admin.post('/models/role', { name: 'Zwei-Faktor-Pflicht (Test)', permissions: ['partner.read'], requireTwoFactor: true })).data.id;
    a = (await admin.post('/models/user', { name: 'Anna Zweifaktor', login: 'anna.2fa@example.com', password: PW_A, companyId: 1 })).data;
    b = (await admin.post('/models/user', { name: 'Bernd Pflicht', login: 'bernd.2fa@example.com', password: PW_B, companyId: 1, roleIds: [roleId] })).data;
    assert.ok(a.id && b.id && roleId);
  });
  after(() => pgc.end());

  test('freiwillig einrichten: Passwort bestätigen, erster Code schaltet scharf, 10 Wiederherstellungscodes', async () => {
    aSelf = await login('anna.2fa@example.com', PW_A);
    let s = (await aSelf.get('/auth/security')).data;
    assert.deepEqual(s, { method: 'password', provider: null, twoFactor: { available: true, enabled: false, enabledAt: null, recoveryLeft: 0, required: false } });
    // falsches Passwort: 400 (nicht 401 – die Oberfläche meldete sonst ab)
    let r = await aSelf.post('/auth/2fa/setup', { password: 'falsch' });
    assert.equal(r.status, 400);
    assert.equal(r.data.fields.password, 'Falsch');
    r = await aSelf.post('/auth/2fa/setup', { password: PW_A });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    secretA = r.data.secret;
    assert.match(secretA, /^[A-Z2-7]{32}$/);
    assert.equal(r.data.uri, `otpauth://totp/Kraken%20(Testfirma%20GmbH):anna.2fa%40example.com?secret=${secretA}&issuer=Kraken%20(Testfirma%20GmbH)&algorithm=SHA1&digits=6&period=30`);
    // noch nicht scharf: Anmeldung ohne Code geht weiter
    assert.ok((await raw({ login: 'anna.2fa@example.com', password: PW_A })).data.token);
    const step = await stableWindow();
    r = await aSelf.post('/auth/2fa/enable', { code: codeAt(secretA, step + 5) });
    assert.equal(r.status, 400);
    assert.equal(r.data.fields.code, 'Falsch');
    // Code des vorigen Schritts (Uhr am Handy etwas nach): zählt; danach gilt er nicht noch einmal
    r = await aSelf.post('/auth/2fa/enable', { code: codeAt(secretA, step - 1) });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    recoveryA = r.data.recoveryCodes;
    assert.equal(recoveryA.length, 10);
    assert.equal(new Set(recoveryA).size, 10);
    for (const c of recoveryA) assert.match(c, /^[0-9a-hjkmnp-tv-z]{4}-[0-9a-hjkmnp-tv-z]{4}-[0-9a-hjkmnp-tv-z]{4}$/);
    s = (await aSelf.get('/auth/security')).data.twoFactor;
    assert.equal(s.enabled, true);
    assert.equal(s.recoveryLeft, 10);
    // Geheimnisse verschlüsselt, Codes nur als Hash, nichts davon über das Modell
    const row = (await pgc.query('SELECT totp_secret_enc, totp_pending_enc, totp_recovery FROM users WHERE id = $1', [a.id])).rows[0];
    assert.match(row.totp_secret_enc, /^v1:/);
    assert.ok(!row.totp_secret_enc.includes(secretA));
    assert.equal(row.totp_pending_enc, null);
    assert.ok(row.totp_recovery.every((h) => /^[0-9a-f]{64}$/.test(h)) && !row.totp_recovery.includes(recoveryA[0]));
    const viaModel = (await admin.get(`/models/user/${a.id}`)).data;
    assert.ok(viaModel.totpEnabledAt);
    assert.ok(!JSON.stringify(viaModel).includes('v1:'));
    // Vermerk am Benutzer (Verlauf in der Verwaltung)
    const notes = (await pgc.query(`SELECT body FROM messages WHERE model = 'user' AND record_id = $1`, [a.id])).rows.map((m) => m.body);
    assert.ok(notes.includes('Zwei-Faktor eingerichtet.'), JSON.stringify(notes));
  });

  test('Anmeldung: ohne Code kein Token, jeder Code nur einmal, falscher Code meldet sich bei der Person', async () => {
    const step = await stableWindow();
    let r = await raw({ login: 'anna.2fa@example.com', password: PW_A });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { twoFactor: 'code' });
    // falsches Passwort bleibt „Passwort falsch“ – ohne Hinweis auf den zweiten Faktor
    r = await raw({ login: 'anna.2fa@example.com', password: 'falsch', code: codeAt(secretA, step) });
    assert.equal(r.status, 401);
    assert.equal(r.data.message, 'Anmeldename oder Passwort falsch');
    // schon beim Einrichten benutzter Code: abgelehnt, die Person bekommt einen Hinweis
    const before = Number((await pgc.query('SELECT v FROM auth_version')).rows[0].v);
    r = await raw({ login: 'anna.2fa@example.com', password: PW_A, code: codeAt(secretA, step - 1) });
    assert.equal(r.status, 401);
    assert.equal(r.data.fields.code, 'Falsch');
    r = await raw({ login: 'anna.2fa@example.com', password: PW_A, code: '000000' === codeAt(secretA, step) ? '111111' : '000000' });
    assert.equal(r.status, 401);
    const notes = (await pgc.query(`SELECT title, url FROM notifications WHERE user_id = $1 AND topic = 'security.code_failed'`, [a.id])).rows;
    assert.equal(notes.length, 1, 'höchstens ein Hinweis je Viertelstunde');
    assert.deepEqual(notes[0], { title: 'Falscher Code bei der Anmeldung', url: '/sicherheit' });
    r = await raw({ login: 'anna.2fa@example.com', password: PW_A, code: codeAt(secretA, step).replace(/^(\d{3})/, '$1 ') });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.ok(r.data.token);
    assert.equal(r.data.user.login, 'anna.2fa@example.com');
    // der letzte Schritt ändert nichts an Rechten: Zwischenspeicher der Anmeldung bleibt gültig
    assert.equal(Number((await pgc.query('SELECT v FROM auth_version')).rows[0].v), before);
    // Prozess-Editor (Node-RED): Code hinter dem Passwort, mit oder ohne Leerzeichen
    r = await raw({ login: 'anna.2fa@example.com', password: `${PW_A} ${codeAt(secretA, step + 1)}`, codeInPassword: true });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.ok(r.data.token);
    r = await raw({ login: 'anna.2fa@example.com', password: PW_A, codeInPassword: true });
    assert.deepEqual(r.data, { twoFactor: 'code' });
    // Wiederherstellungscode: Schreibweise egal, nur einmal gültig, Hinweis mit Restzahl
    r = await raw({ login: 'anna.2fa@example.com', password: PW_A, code: recoveryA[0].toUpperCase().replaceAll('-', ' ') });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.recoveryLeft, 9);
    r = await raw({ login: 'anna.2fa@example.com', password: PW_A, code: recoveryA[0] });
    assert.equal(r.status, 401);
    const used = (await pgc.query(`SELECT body FROM notifications WHERE user_id = $1 AND topic = 'security.recovery_used'`, [a.id])).rows;
    assert.equal(used.length, 1);
    assert.match(used[0].body, /noch 9 übrig/);
    // Datenbank: eingeschaltet nur mit Geheimnis
    await assert.rejects(pgc.query('UPDATE users SET totp_secret_enc = NULL WHERE id = $1', [a.id]), /users_totp_ck/);
  });

  test('neue Wiederherstellungscodes, ausschalten, zu viele Fehlversuche', async () => {
    const tok = (await raw({ login: 'anna.2fa@example.com', password: PW_A, code: recoveryA[1] })).data.token;
    const me = as(tok);
    let r = await me.post('/auth/2fa/recovery', { code: 'falsch' });
    assert.equal(r.status, 400);
    r = await me.post('/auth/2fa/recovery', { code: recoveryA[2] });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const fresh = r.data.recoveryCodes;
    assert.equal(fresh.length, 10);
    assert.equal((await me.get('/auth/security')).data.twoFactor.recoveryLeft, 10);
    // die alten gelten nicht mehr
    assert.equal((await raw({ login: 'anna.2fa@example.com', password: PW_A, code: recoveryA[3] })).status, 401);
    r = await me.post('/auth/2fa/disable', { code: fresh[0] });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal((await me.get('/auth/security')).data.twoFactor.enabled, false);
    const row = (await pgc.query('SELECT totp_secret_enc, totp_recovery, totp_last_step FROM users WHERE id = $1', [a.id])).rows[0];
    assert.deepEqual(row, { totp_secret_enc: null, totp_recovery: null, totp_last_step: null });
    assert.ok((await raw({ login: 'anna.2fa@example.com', password: PW_A })).data.token);
    // wieder einrichten und Codes raten: nach 5 Fehlversuchen je Benutzer ist 15 Minuten Pause
    const secret = (await me.post('/auth/2fa/setup', { password: PW_A })).data.secret;
    assert.equal((await me.post('/auth/2fa/enable', { code: codeAt(secret, await stableWindow()) })).status, 200);
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await raw({ login: 'anna.2fa@example.com', password: PW_A, code: `99999${i}` })).status);
    assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429]);
  });

  test('Pflicht laut Rolle: Einrichtung bei der Anmeldung, nicht abschaltbar, Verwaltung setzt zurück', async () => {
    let r = await raw({ login: 'bernd.2fa@example.com', password: PW_B });
    assert.equal(r.status, 200);
    assert.equal(r.data.twoFactor, 'setup');
    assert.equal(r.data.token, undefined);
    const secret = r.data.setup.secret;
    assert.equal(r.data.setup.account, 'bernd.2fa@example.com');
    // Seite neu geladen: derselbe QR-Code gilt weiter
    assert.equal((await raw({ login: 'bernd.2fa@example.com', password: PW_B })).data.setup.secret, secret);
    // Node-RED kann nicht einrichten (ohne eingerichteten Faktor ist alles im Feld das Passwort)
    r = await raw({ login: 'bernd.2fa@example.com', password: PW_B, codeInPassword: true });
    assert.equal(r.status, 403);
    r = await raw({ login: 'bernd.2fa@example.com', password: PW_B, code: codeAt(secret, (await stableWindow()) + 3) });
    assert.equal(r.status, 401);
    r = await raw({ login: 'bernd.2fa@example.com', password: PW_B, code: codeAt(secret, stepNow()) });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.ok(r.data.token);
    assert.equal(r.data.recoveryCodes.length, 10);
    const me = as(r.data.token);
    const s = (await me.get('/auth/security')).data.twoFactor;
    assert.equal(s.required, true);
    assert.equal(s.enabled, true);
    r = await me.post('/auth/2fa/disable', { code: r.data.recoveryCodes[0] });
    assert.equal(r.status, 409);
    assert.match(r.data.message, /Rolle verlangt/);
    // Verwaltung: Handy verloren → zurücksetzen; bei der nächsten Anmeldung neu einrichten
    assert.equal((await as((await raw({ login: 'anna.2fa@example.com', password: PW_A })).data.token ?? 'x').post(`/models/user/${b.id}/actions/resetTwoFactor`, {})).status, 401);
    r = await admin.post(`/models/user/${b.id}/actions/resetTwoFactor`, {});
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.message, 'Zwei-Faktor zurückgesetzt');
    assert.equal((await admin.get(`/models/user/${b.id}`)).data.totpEnabledAt, null);
    r = await raw({ login: 'bernd.2fa@example.com', password: PW_B });
    assert.equal(r.data.twoFactor, 'setup');
    assert.notEqual(r.data.setup.secret, secret);
    // Rolle ohne Pflicht: Anmeldung wieder nur mit Passwort
    assert.equal((await admin.patch(`/models/role/${roleId}`, { requireTwoFactor: false })).status, 200);
    assert.ok((await raw({ login: 'bernd.2fa@example.com', password: PW_B })).data.token);
  });

  test('eigenes Passwort ändern: altes prüfen, andere Sitzungen enden, diese geht weiter', async () => {
    const first = (await raw({ login: 'bernd.2fa@example.com', password: PW_B })).data.token;
    const second = as((await raw({ login: 'bernd.2fa@example.com', password: PW_B })).data.token);
    let r = await call(first, 'POST', '/auth/password', { current: 'falsch', password: 'Neues-Passwort-2' });
    assert.equal(r.status, 400);
    assert.equal(r.data.fields.current, 'Falsch');
    r = await call(first, 'POST', '/auth/password', { current: PW_B, password: 'kurz' });
    assert.equal(r.status, 400);
    assert.equal(r.data.fields.password, 'Mindestens 8 Zeichen');
    r = await call(first, 'POST', '/auth/password', { current: PW_B, password: 'Neues-Passwort-2' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal((await call(r.data.token, 'GET', '/auth/me')).status, 200);
    assert.equal((await second.get('/auth/me')).status, 401);
    assert.equal((await call(first, 'GET', '/auth/me')).status, 401);
    assert.equal((await raw({ login: 'bernd.2fa@example.com', password: PW_B })).status, 401);
    assert.ok((await raw({ login: 'bernd.2fa@example.com', password: 'Neues-Passwort-2' })).data.token);
    // Dienstzugang (API-Schlüssel) hat keinen eigenen Zugang zum Ändern
    const key = /(kr_[A-Za-z0-9_-]+)/.exec((await admin.post(`/models/user/${b.id}/actions/apiKey`, { name: 'Zwei-Faktor-Test' })).data.message)[1];
    assert.equal((await call(key, 'GET', '/auth/security')).status, 403);
    assert.equal((await call(key, 'POST', '/auth/2fa/setup', { password: 'Neues-Passwort-2' })).status, 403);
  });
});

describe('Gegliederte Angebote und GAEB: Überschriften, Hinweistexte, OZ, LV einlesen (X83), Angebotsabgabe (X84)', () => {
  let token, partner;
  const { XMLParser } = createRequire(import.meta.url)('fast-xml-parser');
  const xml = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@', parseTagValue: false, isArray: (n) => ['BoQCtgy', 'Item', 'BoQBkdn'].includes(n) });
  const fixture = readFileSync(path.join(import.meta.dirname, 'fixtures', 'gaeb', 'beispiel.x83'));
  const raw = async (url) => Buffer.from(await (await fetch(BASE + url, { headers: { authorization: `Bearer ${token}` } })).arrayBuffer());
  const act = (model, id, key, body = {}) => admin.post(`/models/${model}/${id}/actions/${key}`, body);
  const order = async (extra = {}) => {
    const r = await admin.post('/models/sale_order', { partnerId: partner.id, billingMethod: 'ordered', ...extra });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    return r.data;
  };
  const line = async (orderId, body) => {
    const r = await admin.post('/models/sale_order_line', { orderId, taxRate: '19', ...body });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    return r.data;
  };
  const sql = async (text, params = []) => {
    const db = new pg.Client(DB);
    await db.connect();
    try {
      return (await db.query(text, params)).rows;
    } finally {
      await db.end();
    }
  };
  const attach = (id, name, data) => admin.post(`/models/sale_order/${id}/attachments`, { name, mimeType: 'application/octet-stream', data: Buffer.from(data).toString('base64') });

  before(async () => {
    token = (await call(null, 'POST', '/auth/login', { login: 'admin@example.com', password: 'test-admin-1' })).data.token;
    partner = (await admin.post('/models/partner', { name: 'Gemeinde Musterbach', isCompany: true, isCustomer: true, street: 'Rathausplatz 1', zip: '12345', city: 'Musterbach' })).data;
  });

  test('Überschriften und Hinweise: ohne Menge und Preis, Summen je Titel, fortlaufende OZ, PDF mit Zusammenstellung', async () => {
    const o = await order({ name: 'Gliederung' });
    const erd = await line(o.id, { displayType: 'section', description: 'Erdarbeiten', sequence: 10 });
    assert.equal(erd.quantity, '0.00');
    await line(o.id, { description: 'Baugrube ausheben', longText: 'Boden lösen und seitlich lagern.', quantity: '120', unitPrice: '18.50', sequence: 20 });
    // Menge und Preis eines Hinweises werden verworfen, nicht abgelehnt
    const hin = await line(o.id, { displayType: 'note', description: 'Leitungsauskunft liegt vor.', quantity: '5', unitPrice: '9', sequence: 30 });
    assert.equal(hin.quantity, '0.00');
    assert.equal(hin.unitPrice, '0.00');
    await line(o.id, { description: 'Wasserhaltung', quantity: '10', unitPrice: '45', optional: true, sequence: 40 });
    await line(o.id, { displayType: 'section', description: 'Rohrleitungsbau', sequence: 50 });
    await line(o.id, { displayType: 'section', level: 2, description: 'Trinkwasser', sequence: 60 });
    await line(o.id, { description: 'PE-Rohr verlegen', quantity: '80', unitPrice: '31.20', sequence: 70 });
    const noQty = await admin.post('/models/sale_order_line', { orderId: o.id, description: 'ohne Menge' });
    assert.equal(noQty.status, 400, 'Position braucht eine Menge');
    assert.equal(noQty.data.fields.quantity, 'Pflichtfeld');

    const fresh = (await admin.get(`/models/sale_order/${o.id}`)).data;
    assert.equal(fresh.amountUntaxed, '4716.00', '2220 + 2496, ohne Wahlposition');
    await assert.rejects(sql('UPDATE sale_order_lines SET quantity = 1 WHERE id = $1', [erd.id]), /structure_ck/, 'Überschrift ohne Menge (Datenbank)');

    const lv = (await admin.get(`/sale-orders/${o.id}/lv`)).data;
    assert.deepEqual(
      lv.rows.map((r) => `${r.kind}:${r.oz}`),
      ['section:1', 'item:1.1', 'note:', 'item:1.2', 'sum:1', 'section:2', 'section:2.1', 'item:2.1.1', 'sum:2.1', 'sum:2'],
    );
    assert.equal(lv.rows.find((r) => r.kind === 'sum' && r.oz === '1').sum, 2220);
    assert.deepEqual(lv.top, [
      { oz: '1', description: 'Erdarbeiten', sum: 2220 },
      { oz: '2', description: 'Rohrleitungsbau', sum: 2496 },
    ]);
    assert.equal(lv.canEdit, true);
    assert.deepEqual(lv.stats, { items: 3, unpriced: 0 });

    let text = await pdfText(await raw(`/models/sale_order/${o.id}/pdf`));
    assert.match(text, /1\.1 Baugrube ausheben Boden lösen und seitlich lagern\./, text.slice(0, 600));
    assert.match(text, /Leitungsauskunft liegt vor\./);
    assert.match(text, /Summe 1 Erdarbeiten 2\.220,00/);
    assert.match(text, /Summe 2\.1 Trinkwasser 2\.496,00/);
    assert.match(text, /Zusammenstellung 1 Erdarbeiten 2\.220,00 € 2 Rohrleitungsbau 2\.496,00 €/);
    assert.match(text, /Wahlposition – nicht in der Summe enthalten/);
    assert.match(text, /\(450,00 €\)/, 'Wahlposition mit Betrag in Klammern');
    assert.match(text, /Angebotssumme 5\.612,04/);
    assert.ok(!text.includes('Wahlpositionen Nicht in der Angebotssumme'), 'gegliedert: kein eigener Block');

    // Kurztext-Angebot: Langtexte bleiben weg
    assert.equal((await admin.patch(`/models/sale_order/${o.id}`, { printLongText: false })).status, 200);
    text = await pdfText(await raw(`/models/sale_order/${o.id}/pdf`));
    assert.ok(!text.includes('seitlich lagern'), 'ohne Langtext');
    assert.ok(text.includes('1.1 Baugrube ausheben'));
  });

  test('Überschriften werden weder aufgemessen noch berechnet; eine berechnete Position bleibt Position', async () => {
    const o = await order({ name: 'Abrechnung gegliedert' });
    const sec = await line(o.id, { displayType: 'section', description: 'Titel 1', sequence: 10 });
    const item = await line(o.id, { description: 'Hausanschluss', quantity: '2', unitPrice: '500', positionNo: '01.0010', sequence: 20 });
    await line(o.id, { displayType: 'note', description: 'Hinweis', sequence: 30 });
    // nur Überschriften und Hinweise: weder versenden noch beauftragen
    const empty = await order({ name: 'nur Titel' });
    await line(empty.id, { displayType: 'section', description: 'Titel', sequence: 10 });
    assert.equal((await act('sale_order', empty.id, 'send')).status, 400);
    assert.equal((await act('sale_order', empty.id, 'confirm')).status, 400);

    assert.equal((await act('sale_order', o.id, 'confirm')).status, 200);
    const inv = await act('sale_order', o.id, 'invoice', { invoiceType: 'standard', basis: 'ordered' });
    assert.equal(inv.status, 200, JSON.stringify(inv.data));
    const lines = (await admin.get(`/models/invoice_line?f.invoiceId=${inv.data.open.id}&limit=50`)).data.items;
    assert.deepEqual(
      lines.map((l) => [l.description, l.quantity, l.orderLineId]),
      [['01.0010 Hausanschluss', '2.00', item.id]],
      'nur die Position, mit OZ',
    );
    // Abschlag nach Steuersätzen: Überschriften (Steuer 7 %) ergeben keinen eigenen Abschlagsteil
    await admin.patch(`/models/sale_order_line/${sec.id}`, { taxRate: '7' });
    const dp = await act('sale_order', o.id, 'invoice', { invoiceType: 'down_payment', dpMode: 'percent', dpValue: '10' });
    assert.equal(dp.status, 200, JSON.stringify(dp.data));
    const dpLines = (await admin.get(`/models/invoice_line?f.invoiceId=${dp.data.open.id}&limit=50`)).data.items;
    assert.equal(dpLines.length, 1, JSON.stringify(dpLines.map((l) => l.description)));

    const m = await admin.post('/models/measurement', { orderId: o.id });
    assert.equal(m.status, 201, JSON.stringify(m.data));
    const ml = await admin.post('/models/measurement_line', { measurementId: m.data.id, orderLineId: sec.id, quantity: '1' });
    assert.equal(ml.status, 400, JSON.stringify(ml.data));
    assert.equal(ml.data.fields.orderLineId, 'Keine Position');
    await assert.rejects(
      sql('INSERT INTO invoice_lines (invoice_id, description, quantity, unit_price, order_line_id) VALUES ($1, $2, 1, 1, $3)', [inv.data.open.id, 'x', sec.id]),
      /weder aufgemessen noch berechnet/,
    );
    const turn = await admin.patch(`/models/sale_order_line/${item.id}`, { displayType: 'section' });
    assert.equal(turn.status, 409, JSON.stringify(turn.data));
    // Auswahl im Aufmaß: nur Positionen
    const meta = (await admin.get('/meta')).data.find((x) => x.name === 'measurement_line');
    assert.deepEqual(meta.fields.find((f) => f.key === 'orderLineId').domain.find((d) => d.target === 'displayType'), { target: 'displayType', field: '', value: 'item' });
  });

  test('GAEB X83 einlesen: Titel, Positionen mit OZ, Langtext, Einheit, Bedarfsposition, Hinweistext; ersetzen nur auf Wunsch', async () => {
    const o = await order({ billingMethod: 'ordered' });
    const none = await act('sale_order', o.id, 'gaebImport');
    assert.equal(none.status, 400, 'ohne Datei');
    assert.equal((await attach(o.id, 'LV_Muehlbach.X83', fixture)).status, 201);
    const r = await act('sale_order', o.id, 'gaebImport');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /^LV eingelesen \(X83\): 4 Titel, 5 Positionen, 1 Hinweistext/);
    assert.match(r.data.message, /Einheiten ohne Entsprechung in Kraken \(stehen wie im LV im Angebot\): Fass/);
    assert.match(r.data.message, /1 Menge auf zwei Nachkommastellen gerundet/);
    assert.equal(r.data.url, `/auftraege/lv/${o.id}`);

    const so = (await admin.get(`/models/sale_order/${o.id}`)).data;
    assert.equal(so.name, 'Erschließung Am Mühlbach', 'Bezeichnung aus dem Projekt des LV');
    assert.equal(so.billingMethod, 'measured', 'LV = Einheitspreise nach Aufmaß');
    const [head] = await sql('SELECT gaeb FROM sale_orders WHERE id = $1', [o.id]);
    assert.equal(head.gaeb.phase, '83');
    assert.equal(head.gaeb.boqId, 'BOQ-1');
    assert.equal(head.gaeb.awardNo, 'VG-2026-117');
    assert.deepEqual(head.gaeb.bkdn.map((b) => `${b.type}:${b.length}`), ['BoQLevel:2', 'BoQLevel:2', 'Item:4']);

    const lines = (await admin.get(`/models/sale_order_line?f.orderId=${o.id}&limit=50`)).data.items;
    assert.deepEqual(
      lines.map((l) => [l.displayType, l.positionNo, l.description]),
      [
        ['section', '01', 'Erdarbeiten'],
        ['section', '01.01', 'Aushub'],
        ['note', null, 'Vorbemerkung: Leitungsauskünfte liegen vor.'],
        ['item', '01.01.0010', 'Baugrube ausheben'],
        ['item', '01.01.0020', 'Wasserhaltung (Bedarfsposition)'],
        ['section', '02', 'Rohrleitungsbau'],
        ['section', '02.01', 'Trinkwasser'],
        ['item', '02.01.0010', 'PE-Rohr da 63 verlegen'],
        ['item', '02.01.0020', 'Druckprüfung und Spülung'],
        ['item', '02.01.0030', 'Korrosionsschutzbinde'],
      ],
    );
    const byOz = Object.fromEntries(lines.filter((l) => l.positionNo).map((l) => [l.positionNo, l]));
    assert.equal(byOz['01.01'].level, 2);
    assert.equal(byOz['01.01.0010'].longText, 'Boden der Homogenbereiche B1 und B2 lösen, laden und\nseitlich lagern.\nTiefe bis 1,75 m & Breite nach DIN 4124.');
    assert.equal(byOz['01.01.0010'].quantity, '120.00');
    assert.equal(byOz['01.01.0010']._display.uomId, 'm³');
    assert.equal(byOz['01.01.0020']._display.uomId, 'h', 'Std → Stunde');
    assert.equal(byOz['01.01.0020'].optional, true, 'Bedarfsposition ohne Gesamtbetrag');
    assert.equal(byOz['02.01.0010']._display.uomId, 'm', 'lfm → Meter');
    assert.equal(byOz['02.01.0010'].quantity, '12.35');
    assert.equal(byOz['02.01.0020']._display.uomId, 'psch');
    assert.equal(byOz['02.01.0030'].uomId, null, 'Fass gibt es nicht');
    assert.equal(lines.find((l) => l.displayType === 'note').longText, 'Handschachtung im Bereich von Fremdleitungen.');

    const again = await act('sale_order', o.id, 'gaebImport');
    assert.equal(again.status, 409, 'schon Positionen');
    assert.equal(again.data.fields.replace, 'Ankreuzen zum Ersetzen');
    assert.equal((await act('sale_order', o.id, 'gaebImport', { replace: true })).status, 200);
    assert.equal((await admin.get(`/models/sale_order_line?f.orderId=${o.id}&limit=50`)).data.total, 10, 'ersetzt, nicht verdoppelt');
  });

  test('Angebotsabgabe X84: IDs und Gliederung des LV, Preise, genaue Mengen, Summen ohne Bedarfsposition; PDF mit OZ', async () => {
    const o = await order();
    await attach(o.id, 'LV.x83', fixture);
    assert.equal((await act('sale_order', o.id, 'gaebImport')).status, 200);
    const lv = (await admin.get(`/sale-orders/${o.id}/lv`)).data;
    assert.equal(lv.order.gaeb.phase, '83');
    assert.deepEqual(lv.stats, { items: 5, unpriced: 5 });
    const prices = { '01.01.0010': '18.50', '01.01.0020': '45', '02.01.0010': '31.20', '02.01.0020': '850', '02.01.0030': '12.40' };
    for (const row of lv.rows.filter((x) => x.kind === 'item')) assert.equal((await admin.patch(`/models/sale_order_line/${row.id}`, { unitPrice: prices[row.oz] })).status, 200);
    assert.equal((await admin.get(`/models/sale_order/${o.id}`)).data.amountUntaxed, '3492.52');

    const x = await act('sale_order', o.id, 'gaebExport');
    assert.equal(x.status, 200, JSON.stringify(x.data));
    assert.match(x.data.message, /5 Positionen über 3\.492,36\s€ netto/);
    assert.match(x.data.message, /weicht von der Angebotssumme 3\.492,52\s€ ab/);
    const file = (await raw(`/attachments/${x.data.download}`)).toString('utf8');
    const g = xml.parse(file).GAEB;
    assert.equal(g['@xmlns'], 'http://www.gaeb.de/GAEB_DA_XML/DA84/3.2', 'Version des LV');
    assert.equal(g.GAEBInfo.Version, '3.2');
    assert.equal(g.Award.DP, '84');
    assert.equal(g.Award.AwardInfo.BoQID, 'BOQ-1');
    assert.equal(g.Award.CTR.AwardNo, 'VG-2026-117');
    assert.ok(g.Award.CTR.Address.Name1, 'Bieter mit Anschrift');
    assert.equal(g.PrjInfo.NamePrj, 'Erschließung Am Mühlbach');
    const boq = g.Award.BoQ;
    assert.equal(boq['@ID'], 'BOQ-1');
    assert.deepEqual(boq.BoQInfo.BoQBkdn.map((b) => [b.Type, b.Length, b.Num]), [['BoQLevel', '2', 'Yes'], ['BoQLevel', '2', 'Yes'], ['Item', '4', 'Yes']]);
    assert.equal(boq.BoQInfo.Totals.Total, '3492.36');
    const [t1, t2] = boq.BoQBody.BoQCtgy;
    assert.deepEqual([t1['@ID'], t1['@RNoPart'], t1.Totals.Total], ['C-01', '01', '2220.00'], 'Bedarfsposition nicht in der Summe');
    assert.equal(t1.LblTx, undefined, 'X84 ohne Titeltexte');
    const items = [...t1.BoQBody.BoQCtgy[0].BoQBody.Itemlist.Item, ...t2.BoQBody.BoQCtgy[0].BoQBody.Itemlist.Item];
    assert.deepEqual(
      items.map((i) => [i['@ID'], i['@RNoPart'], i.UP, i.IT]),
      [
        ['I-1', '0010', '18.50', '2220.00'],
        ['I-2', '0020', '45.00', '450.00'],
        ['I-3', '0010', '31.20', '385.16'],
        ['I-4', '0020', '850.00', '850.00'],
        ['I-5', '0030', '12.40', '37.20'],
      ],
      '12,345 m × 31,20 € = 385,16 € mit der genauen Menge',
    );
    assert.equal(t2.Totals.Total, '1272.36');
    assert.ok(!file.includes('Remark') && !file.includes('Description'), 'Hinweise und Texte gehören nicht ins Angebot');
    const att = (await admin.get(`/models/sale_order/${o.id}/attachments`)).data;
    const number = (await admin.get(`/models/sale_order/${o.id}`)).data.number;
    assert.ok(att.some((a) => a.name === `GAEB-Angebot ${number}.X84` && a.purpose === 'gaeb'), JSON.stringify(att.map((a) => [a.name, a.purpose])));
    // die erzeugte Datei wird beim nächsten Einlesen nicht für das LV gehalten
    const reread = await act('sale_order', o.id, 'gaebImport', { replace: true });
    assert.equal(reread.status, 200);
    assert.match(reread.data.message, /X83/);

    const text = await pdfText(await raw(`/models/sale_order/${o.id}/pdf`));
    assert.match(text, /01\.01\.0010 Baugrube ausheben/);
    assert.match(text, /3 Fass/, 'Einheit wie im LV');
    assert.match(text, /Summe 01 Erdarbeiten/);
  });

  test('X84 ohne eingelesenes LV: Gliederung aus den Überschriften; ungleich tiefe Positionen werden abgelehnt', async () => {
    const o = await order({ name: 'Eigenes Angebot' });
    await line(o.id, { displayType: 'section', description: 'Tiefbau', sequence: 10 });
    const a = await line(o.id, { description: 'Graben', quantity: '10', unitPrice: '20', sequence: 20 });
    await line(o.id, { displayType: 'section', description: 'Leitungen', sequence: 30 });
    await line(o.id, { description: 'Rohr', quantity: '10', unitPrice: '5', discount: '10', sequence: 40 });
    const x = await act('sale_order', o.id, 'gaebExport');
    assert.equal(x.status, 200, JSON.stringify(x.data));
    const g = xml.parse((await raw(`/attachments/${x.data.download}`)).toString('utf8')).GAEB;
    assert.equal(g['@xmlns'], 'http://www.gaeb.de/GAEB_DA_XML/DA84/3.3');
    const boq = g.Award.BoQ;
    assert.deepEqual(boq.BoQInfo.BoQBkdn.map((b) => [b.Type, b.Length]), [['BoQLevel', '1'], ['Item', '1']]);
    assert.deepEqual(boq.BoQBody.BoQCtgy.map((c) => c['@RNoPart']), ['1', '2']);
    const first = boq.BoQBody.BoQCtgy[0].BoQBody.Itemlist.Item[0];
    assert.deepEqual([first['@ID'], first['@RNoPart'], first.UP, first.IT], [`KR-I${a.id}`, '1', '20.00', '200.00']);
    const rohr = boq.BoQBody.BoQCtgy[1].BoQBody.Itemlist.Item[0];
    assert.deepEqual([rohr.UP, rohr.IT], ['4.50', '45.00'], 'Preis nach Rabatt');
    assert.equal(boq.BoQInfo.Totals.Total, '245.00');

    await line(o.id, { description: 'lose Position ohne Titel', quantity: '1', unitPrice: '1', sequence: 5 });
    const bad = await act('sale_order', o.id, 'gaebExport');
    assert.equal(bad.status, 400);
    assert.match(bad.data.message, /lose Position ohne Titel“ steht auf einer anderen Gliederungsebene/);
  });

  test('GAEB-Dateien, die nicht gehen: GAEB 2000, DA XML 2.x, DTD, fremde Phase, ohne Positionen – mit klarer Meldung', async () => {
    const cases = [
      ['alt.P83', '#begin[GAEB]\n#begin[GAEBInfo]\n', /GAEB 90 und GAEB 2000/],
      ['alt.x83', '<?xml version="1.0"?><GAEB><GAEBInfo><Version>2.1</Version></GAEBInfo></GAEB>', /DA XML 2\.1 wird nicht unterstützt/],
      ['dtd.x83', '<?xml version="1.0"?><!DOCTYPE GAEB [<!ENTITY x "y">]><GAEB/>', /DTD/],
      ['rechnung.x83', fixture.toString('utf8').replace('<DP>83</DP>', '<DP>89</DP>'), /Austauschphase X89/],
      ['leer.x83', fixture.toString('utf8').replace(/<Itemlist>[\s\S]*?<\/Itemlist>/g, ''), /keine Positionen/],
      ['kein.x83', 'kein xml', /Keine GAEB-Datei|kein lesbares XML/],
    ];
    for (const [name, body, msg] of cases) {
      const o = await order();
      await attach(o.id, name, body);
      const r = await act('sale_order', o.id, 'gaebImport');
      assert.equal(r.status, 400, `${name}: ${JSON.stringify(r.data)}`);
      assert.match(r.data.message, msg, name);
      assert.equal((await admin.get(`/models/sale_order_line?f.orderId=${o.id}`)).data.total, 0);
    }
    // nur im Entwurf
    const o = await order();
    await line(o.id, { description: 'x', quantity: '1', unitPrice: '1' });
    await act('sale_order', o.id, 'send');
    assert.equal((await act('sale_order', o.id, 'gaebImport')).status, 409, 'nur im Entwurf');
  });
});

describe('Lieferantenpreise und Datanorm: Katalog, Rabattgruppen, Einkaufspreis des Hauptlieferanten, Produkte übernehmen, Bestellung', () => {
  const { zipSync } = createRequire(import.meta.url)('fflate');
  const file = (name) => readFileSync(path.join(import.meta.dirname, 'fixtures', 'datanorm', name));
  const act = (model, id, key, body = {}) => admin.post(`/models/${model}/${id}/actions/${key}`, body);
  const attach = (id, name, data) => admin.post(`/models/datanorm_import/${id}/attachments`, { name, mimeType: 'application/octet-stream', data: Buffer.from(data).toString('base64') });
  const items = async (q) => (await admin.get(`/models/supplier_item?limit=100&${q}`)).data.items;
  const item = async (partnerId, code) => (await items(`f.partnerId=${partnerId}&f.code=${code}`))[0];
  const product = async (id) => (await admin.get(`/models/product/${id}`)).data;
  let grosshandel, zweiter, m, stk, kabel;

  before(async () => {
    grosshandel = (await admin.post('/models/partner', { name: 'Elektro-Großhandel Muster KG', isCompany: true, isSupplier: true })).data.id;
    zweiter = (await admin.post('/models/partner', { name: 'Kabel-Discount Nord GmbH', isCompany: true, isSupplier: true })).data.id;
    const uoms = (await admin.get('/models/uom?limit=50')).data.items;
    m = uoms.find((u) => u.symbol === 'm').id;
    stk = uoms.find((u) => u.symbol === 'Stk').id;
    // vorhandenes Produkt mit der EAN des Großhändlers, noch ohne Lieferant
    kabel = (await admin.post('/models/product', { name: 'Mantelleitung NYM-J 3x1,5', barcode: '4012345000017', type: 'storable', uomId: m, costPrice: '0.40' })).data.id;
  });

  test('Datanorm 4 einlesen (ZIP und Einzeldatei): DOS-Umlaute, Preiseinheit, Rabattgruppen, Preissätze, Langtexte, Warengruppen, EAN-Verknüpfung', async () => {
    const imp = (await admin.post('/models/datanorm_import', { partnerId: grosshandel })).data;
    assert.match(imp.number, /^DN-\d{5}$/);
    assert.equal(imp.state, 'draft');
    // ohne Dateien: klare Meldung
    let r = await act('datanorm_import', imp.id, 'run');
    assert.equal(r.status, 400);
    assert.match(r.data.message, /Datanorm-Dateien des Lieferanten/);
    const zip = zipSync({ 'DATANORM.001': file('DATANORM.001'), 'DATANORM.WRG': file('DATANORM.WRG'), 'DATANORM.RAB': file('DATANORM.RAB'), 'liesmich.pdf': Buffer.from('%PDF-1.4') });
    assert.equal((await attach(imp.id, 'Muster_KG_Datanorm.zip', zip)).status, 201);
    assert.equal((await attach(imp.id, 'DATPREIS.001', file('DATPREIS.001'))).status, 201);
    r = await act('datanorm_import', imp.id, 'run');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /6 Artikel, 5 neu, 5 Preise, 2 Rabattgruppen, 1 Artikel per EAN mit Produkten verknüpft/);
    assert.match(r.data.message, /1 Artikel steht ohne Rabatt zum Listenpreis – Rabatt für die Rabattgruppe XYZ beim Lieferanten eintragen/);
    assert.match(r.data.message, /2 Preise für Artikel, die es noch nicht gibt, übergangen/);
    const done = r.data.record;
    assert.equal(done.state, 'done');
    assert.equal(done.fileDate, '2026-12-15');
    assert.equal(done.info, 'Elektro-Großhandel Muster KG · Kundenstamm 4711 · Ansprechpartner Tel. 0123 4567');
    assert.equal(done.files, 'Muster_KG_Datanorm.zip/DATANORM.001, Muster_KG_Datanorm.zip/DATANORM.WRG, Muster_KG_Datanorm.zip/DATANORM.RAB, DATPREIS.001');
    assert.deepEqual([done.articleCount, done.newCount, done.changedCount, done.deletedCount, done.discountCount, done.linkedCount, done.listOnlyCount], [6, 5, 0, 0, 2, 1, 1]);

    // Kabel je 100 m: 89,50 € Liste, Rabattgruppe KAB1 45 % → 0,4923 €/m
    const nym = await item(grosshandel, '100200');
    assert.equal(nym.name, 'NYM-J 3x1,5 mm² Mantelleitung grau Ring 100 m');
    assert.deepEqual([nym.priceUnit, nym.listPrice, nym.discountGroup, nym.discount, nym.price, nym.priceBasis, nym.uom], [100, '89.50', 'KAB1', '45.00000', '0.4923', 'group', 'm']);
    assert.equal(nym.groupName, 'Kabel und Leitungen › Mantelleitungen');
    assert.equal(nym.longText, 'Mantelleitung für feste Verlegung\nüber, auf, im und unter Putz\nin trockenen, feuchten und nassen Räumen');
    assert.equal(nym.validFrom, '2026-12-15');
    assert.equal(nym.productId, kabel, 'per EAN verknüpft');
    // der erste Lieferant wird Hauptlieferant, sein Preis der Einkaufspreis
    let p = await product(kabel);
    assert.equal(p.supplierId, grosshandel);
    assert.equal(p.costPrice, '0.4923');
    // Preissatz ersetzt den Preis der Artikeldatei; Multiplikator 0,700 = 30 % Rabatt
    const dose = await item(grosshandel, '100300');
    assert.deepEqual([dose.listPrice, dose.discount, dose.price, dose.longText], ['4.80', '30.00000', '3.3600', 'Maße 85 x 85 x 50 mm']);
    // Nettopreis; Textkennzeichen 01 = nur Kurztext 1
    const binder = await item(grosshandel, '100400');
    assert.deepEqual([binder.name, binder.netPrice, binder.price, binder.priceBasis], ['Kabelbinder 200x4,8 schwarz', '3.9000', '3.9000', 'net']);
    // Rabatt des Artikels aus dem Preissatz statt Rabattgruppe
    const rohr = await item(grosshandel, '100500');
    assert.deepEqual([rohr.name, rohr.listPrice, rohr.itemDiscount, rohr.price, rohr.priceBasis], ['Schutzrohr DN 50 Übergröße Länge 6 m', '13.00', '20.00000', '10.4000', 'item']);
    const band = await item(grosshandel, '100600');
    assert.deepEqual([band.price, band.priceBasis], ['7.8000', 'list']);
    // Rabattgruppen am Lieferanten
    const groups = (await admin.get(`/models/supplier_discount?f.partnerId=${grosshandel}`)).data.items;
    assert.deepEqual(groups.map((g) => [g.code, g.discount]).sort(), [['INS', '30.00000'], ['KAB1', '45.00000']]);
    assert.equal(await item(grosshandel, '999999'), undefined, 'Löschsatz für unbekannten Artikel legt nichts an');

    // eingelesen: nicht noch einmal, nicht löschen, Optionen gesperrt
    assert.equal((await act('datanorm_import', imp.id, 'run')).status, 409);
    assert.equal((await admin.del(`/models/datanorm_import/${imp.id}`)).status, 409);
    assert.equal((await admin.patch(`/models/datanorm_import/${imp.id}`, { createProducts: true })).status, 409);
    const link = await act('datanorm_import', imp.id, 'items');
    assert.equal(link.data.url, `/m/supplier_item?f.importId=${imp.id}`);
  });

  test('Rabatt der Rabattgruppe ändern, Preisdatei nachliefern, Löschsatz: Preise und Einkaufspreis des Produkts ziehen mit', async () => {
    const kab = (await admin.get(`/models/supplier_discount?f.partnerId=${grosshandel}&f.code=KAB1`)).data.items[0];
    assert.equal((await admin.patch(`/models/supplier_discount/${kab.id}`, { discount: '50' })).status, 200);
    assert.equal((await item(grosshandel, '100200')).price, '0.4475');
    assert.equal((await product(kabel)).costPrice, '0.4475');
    // fehlende Rabattgruppe nachtragen: Listenpreis-Artikel bekommen ihren Rabatt
    assert.equal((await admin.post('/models/supplier_discount', { partnerId: grosshandel, code: 'XYZ', discount: '10' })).status, 201);
    const band = await item(grosshandel, '100600');
    assert.deepEqual([band.price, band.priceBasis, band.discount], ['7.0200', 'group', '10.00000']);

    // nur eine Preisdatei: ändert vorhandene Artikel (95,00 € je 100 m, Rabatt 50 %)
    const imp = (await admin.post('/models/datanorm_import', { partnerId: grosshandel })).data;
    await attach(imp.id, 'DATPREIS.002', file('DATPREIS.002'));
    const r = await act('datanorm_import', imp.id, 'run');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /^Eingelesen: 1 Preis$/);
    const nym = await item(grosshandel, '100200');
    assert.deepEqual([nym.listPrice, nym.price, nym.importId, nym.validFrom], ['95.00', '0.4750', imp.id, '2027-01-02']);
    assert.equal((await product(kabel)).costPrice, '0.4750');

    // Änderungsdatei mit Löschsatz: Artikel entfällt (archiviert), Verknüpfung bleibt
    const del = (await admin.post('/models/datanorm_import', { partnerId: grosshandel })).data;
    await attach(del.id, 'DATANORM.002', Buffer.from('V 020127Elektro-Großhandel Muster KG\r\nA;L;100600;00;Erdungsband;;1;0;kg;780;XYZ;03;;\r\n', 'latin1'));
    const d = await act('datanorm_import', del.id, 'run');
    assert.equal(d.status, 200, JSON.stringify(d.data));
    assert.match(d.data.message, /1 entfallen/);
    assert.equal(await item(grosshandel, '100600'), undefined);
    assert.equal((await items(`f.partnerId=${grosshandel}&f.code=100600&active=false`))[0].active, false);
  });

  test('Zweiter Lieferant und Hauptlieferant: Einkaufspreis folgt dem Hauptlieferanten; 4 Nachkommastellen', async () => {
    // Lieferantenpreis von Hand (ohne Artikelnummer, Bezeichnung vom Produkt)
    const own = await admin.post('/models/supplier_item', { partnerId: zweiter, productId: kabel, netPrice: '39', priceUnit: 100, uom: 'm' });
    assert.equal(own.status, 201, JSON.stringify(own.data));
    assert.deepEqual([own.data.name, own.data.price, own.data.source], ['Mantelleitung NYM-J 3x1,5', '0.3900', 'manual']);
    assert.equal((await product(kabel)).costPrice, '0.4750', 'Hauptlieferant bleibt');
    assert.equal((await admin.patch(`/models/product/${kabel}`, { supplierId: zweiter })).status, 200);
    assert.equal((await product(kabel)).costPrice, '0.3900', 'Preis des neuen Hauptlieferanten');
    assert.equal((await admin.post('/models/supplier_item', { partnerId: zweiter, netPrice: '1' })).status, 400, 'ohne Produkt Artikelnummer und Bezeichnung nötig');
    assert.equal((await admin.post('/models/supplier_item', { partnerId: zweiter, productId: kabel, netPrice: '1', priceUnit: 12 })).status, 400);
    // Einkaufspreis mit 4 Nachkommastellen, mehr nicht
    assert.equal((await admin.patch(`/models/product/${kabel}`, { costPrice: '0,4531' })).data.costPrice, '0.4531');
    assert.equal((await admin.patch(`/models/product/${kabel}`, { costPrice: '0.45311' })).status, 400);
    // Produktformular zeigt die Lieferantenpreise
    const meta = (await admin.get('/meta')).data.find((x) => x.name === 'product');
    assert.ok(meta.fields.find((f) => f.key === 'supplierItemIds'));
    assert.equal(meta.fields.find((f) => f.key === 'costPrice').digits, 4);
    const dn = (await admin.get('/meta')).data.find((x) => x.name === 'datanorm_import');
    assert.equal(dn.attachAccept, '', 'jede Datei (DATANORM.001 hat keine bekannte Endung)');
  });

  test('Als Produkt übernehmen (mehrere auf einmal): Einheit des Lieferanten, EAN, Aufschlag; Bestellung mit Lieferantenpreis und Artikelnummer', async () => {
    const binder = await item(grosshandel, '100400');
    const dose = await item(grosshandel, '100300');
    const meta = (await admin.get('/meta')).data.find((x) => x.name === 'supplier_item');
    assert.equal(meta.actions.find((a) => a.key === 'toProduct').bulk, true);
    const r = await admin.post('/models/supplier_item/bulk-action', { ids: [binder.id, dose.id], key: 'toProduct', input: { productType: 'storable', markup: '30' } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data, { done: 2, errors: [] });
    const pb = await product((await item(grosshandel, '100400')).productId);
    assert.deepEqual([pb.name, pb.defaultCode, pb.barcode, pb.type, pb.costPrice, pb.salePrice, pb.supplierId], ['Kabelbinder 200x4,8 schwarz', '100400', null, 'storable', '3.9000', '5.07', grosshandel]);
    assert.equal(pb._display.uomId, 'Btl', 'Einheit „Beutel“ angelegt');
    assert.equal((await admin.get(`/models/uom/${pb.uomId}`)).data.name, 'Beutel');
    const pd = await product((await item(grosshandel, '100300')).productId);
    assert.deepEqual([pd.barcode, pd.costPrice, pd.salePrice, pd._display.uomId, pd.description], ['4012345000024', '3.3600', '4.37', 'Stk', 'Maße 85 x 85 x 50 mm']);
    // schon verknüpft: wird je Artikel gemeldet, die übrigen laufen
    const klemme = (await admin.post('/models/supplier_item', { partnerId: zweiter, code: 'KD-1', name: 'Verbindungsklemme 3-fach', netPrice: '0.2875', uom: 'Stk' })).data;
    assert.equal(klemme.price, '0.2875');
    const again = await admin.post('/models/supplier_item/bulk-action', { ids: [binder.id, klemme.id], key: 'toProduct', input: { productType: 'consu' } });
    assert.deepEqual(again.data, { done: 1, errors: [{ id: binder.id, message: '„Als Produkt übernehmen“ ist in diesem Zustand nicht möglich' }] });
    assert.equal((await admin.post('/models/supplier_item/bulk-action', { ids: [binder.id], key: 'nope' })).status, 404);
    // Listenpreis als Verkaufspreis ohne Aufschlag
    const rohr = await item(grosshandel, '100500');
    const one = await act('supplier_item', rohr.id, 'toProduct', { productType: 'consu' });
    assert.equal(one.status, 200, JSON.stringify(one.data));
    const pr = await product(one.data.open.id);
    assert.deepEqual([pr.salePrice, pr.costPrice, pr._display.uomId], ['13.00', '10.4000', 'Stk']);

    // Bestellung beim Großhändler: Preis des Lieferanten, Artikelnummer des Lieferanten im PDF
    const po = (await admin.post('/models/purchase_order', { partnerId: grosshandel, date: '2026-12-16' })).data;
    const line = await admin.post('/models/purchase_order_line', { orderId: po.id, productId: pd.id, quantity: '20' });
    assert.equal(line.status, 201, JSON.stringify(line.data));
    assert.deepEqual([line.data.unitPrice, line.data.subtotal], ['3.3600', '67.20']);
    // beim anderen Lieferanten (ohne Lieferantenpreis): Einkaufspreis des Produkts
    const po2 = (await admin.post('/models/purchase_order', { partnerId: zweiter, date: '2026-12-16' })).data;
    await admin.patch(`/models/product/${pd.id}`, { costPrice: '3.5' });
    assert.equal((await admin.post('/models/purchase_order_line', { orderId: po2.id, productId: pd.id, quantity: '1' })).data.unitPrice, '3.5000');
    const pdf = await fetch(`${BASE}/models/purchase_order/${po.id}/pdf`, { headers: { authorization: `Bearer ${(await call(null, 'POST', '/auth/login', { login: 'admin@example.com', password: 'test-admin-1' })).data.token}` } });
    assert.equal(pdf.status, 200);
    const text = await pdfText(Buffer.from(await pdf.arrayBuffer()));
    assert.match(text, /\[100300\] Abzweigdose AP IP54 grau/);
  });

  test('Beschaffen ohne Hauptlieferant: beim günstigsten Lieferanten mit seinem Preis bestellen', async () => {
    const erde = (await admin.post('/models/product', { name: 'Erder Kreuzprofil 1,5 m', type: 'consu', uomId: stk, costPrice: '30' })).data.id;
    await admin.post('/models/supplier_item', { partnerId: grosshandel, productId: erde, code: 'ER150', netPrice: '24.90' });
    await admin.post('/models/supplier_item', { partnerId: zweiter, productId: erde, code: 'KD-77', netPrice: '22.40' });
    // der erste Lieferant wurde Hauptlieferant – für den Test wieder ohne
    await admin.patch(`/models/product/${erde}`, { supplierId: null });
    const site = (await admin.get('/models/stock_location?limit=100')).data.items.find((l) => l.kind === 'site').id;
    const req = (await admin.post('/models/material_request', { name: 'Erdung Trafostation', locationId: site })).data;
    await admin.post('/models/material_request_line', { requestId: req.id, productId: erde, quantity: '4' });
    assert.equal((await act('material_request', req.id, 'submit')).data.record.state, 'approved');
    const r = await act('material_request', req.id, 'procure');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const pl = (await admin.get(`/models/purchase_order_line?f.productId=${erde}`)).data.items[0];
    assert.equal(pl.unitPrice, '22.4000');
    assert.equal((await admin.get(`/models/purchase_order/${pl.orderId}`)).data.partnerId, zweiter);
  });

  test('Dateien, die nicht gehen: Datanorm 5, Datanorm 3, fremde Währung, keine Datanorm-Datei – mit Meldung, Entwurf bleibt', async () => {
    const pad = (s) => s.padEnd(123, ' ');
    const cases = [
      ['DATANORM.001', 'V;050;20261215;EUR;Muster\r\n', /Datanorm 5/],
      ['DATANORM.001', `${pad('V 151226Muster')}03EUR\r\n`, /Datanorm 3/],
      ['DATANORM.001', `${pad('V 151226Muster')}04DEM\r\nA;N;1;00;x;;1;0;Stk;100;;;;\r\n`, /in DEM/],
      ['preise.csv.001', 'Artikel;Preis\r\n1;2\r\n', /keine Datanorm-Datei/],
    ];
    for (const [name, body, msg] of cases) {
      const imp = (await admin.post('/models/datanorm_import', { partnerId: zweiter })).data;
      await attach(imp.id, name, Buffer.from(body, 'latin1'));
      const r = await act('datanorm_import', imp.id, 'run');
      assert.equal(r.status, 400, `${msg}: ${JSON.stringify(r.data)}`);
      assert.match(r.data.message, msg);
      assert.equal((await admin.get(`/models/datanorm_import/${imp.id}`)).data.state, 'draft');
      assert.equal((await admin.del(`/models/datanorm_import/${imp.id}`)).status, 204, 'Entwurf löschbar');
    }
  });

  test('neue Installation: die Rollen-Vorlagen enthalten die Rechte für Lieferantenpreise (die Testdatenbank ist frisch angelegt)', async () => {
    const c = new pg.Client(DB);
    await c.connect();
    try {
      const has = async (role, perm) => (await c.query('SELECT 1 FROM roles WHERE name = $1 AND $2 = ANY(permissions)', [role, perm])).rowCount === 1;
      for (const role of ['Einkauf', 'Stammdatenpflege']) for (const perm of ['supplier_item.create', 'supplier_discount.write', 'datanorm_import.create']) assert.ok(await has(role, perm), `${role}: ${perm}`);
      for (const role of ['Lager', 'Disposition', 'Faktura', 'Prozesse (Node-RED)']) assert.ok(await has(role, 'supplier_item.read'), `${role}: supplier_item.read`);
      assert.ok(!(await has('Lager', 'supplier_item.write')), 'Lager nur lesen');
    } finally {
      await c.end();
    }
  });
});

describe('Sicherheitseinbehalt und Bauabzugsteuer: Einbehalt an Rechnungen, 15 % Steuerabzug, Freistellung, Anmeldung, Bürgschaft', () => {
  // eigenes Unternehmen: Zahlungen, Anmeldungen und Läufe anderer Testteile bleiben außen vor
  const OWN = 'DE12500105170648489890';
  let c, token, sub, frei, klein, kunde, kunde2, normal, b0, inv;
  let n = 0;
  const today = (d = 0) => new Date(Date.now() + d * 86400000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  const plusYears = (iso, y) => `${Number(iso.slice(0, 4)) + y}${iso.slice(4)}`;
  const tenthAfter = (period) => {
    const [y, m] = period.split('-').map(Number);
    return m === 12 ? `${y + 1}-01-10` : `${y}-${String(m + 1).padStart(2, '0')}-10`;
  };
  const inC = async (method, url, body) => {
    const res = await fetch(BASE + url, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}), 'x-kraken-company': String(c), 'x-kraken-companies': String(c) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: res.status === 204 ? null : await res.json() };
  };
  const pdfOf = async (url) => {
    const res = await fetch(BASE + url, { headers: { authorization: `Bearer ${token}`, 'x-kraken-company': String(c), 'x-kraken-companies': String(c) } });
    assert.equal(res.status, 200, url);
    return pdfText(Buffer.from(await res.arrayBuffer()));
  };
  const act = (model, id, key, body = {}) => inC('POST', `/models/${model}/${id}/actions/${key}`, body);
  const get = async (model, id) => (await inC('GET', `/models/${model}/${id}`)).data;
  const bill = async (partnerId, net, invoiceDate, extra = {}) => {
    const b = await inC('POST', '/models/vendor_bill', { partnerId, vendorRef: `SB-2026-${++n}`, invoiceDate, ...extra });
    assert.equal(b.status, 201, JSON.stringify(b.data));
    assert.equal((await inC('POST', '/models/vendor_bill_line', { billId: b.data.id, description: 'Kanalbau', quantity: '1', unitPrice: String(net), taxRate: '19' })).status, 201);
    const a = await act('vendor_bill', b.data.id, 'approve');
    assert.equal(a.status, 200, JSON.stringify(a.data));
    return get('vendor_bill', b.data.id);
  };
  const invoice = async (partnerId, net, extra = {}) => {
    const r = await inC('POST', '/models/invoice', { partnerId, invoiceDate: today(-30), paymentTermDays: 14, ...extra });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal((await inC('POST', '/models/invoice_line', { invoiceId: r.data.id, description: 'Leitungsbau', quantity: '1', unitPrice: String(net), taxRate: '19' })).status, 201);
    const p = await act('invoice', r.data.id, 'post');
    assert.equal(p.status, 200, JSON.stringify(p.data));
    return get('invoice', r.data.id);
  };
  const defaults = async (model, id, key) => (await inC('GET', `/models/${model}/${id}/actions/${key}/defaults`)).data;
  const returnOf = async (partnerId) => {
    const items = (await inC('GET', `/models/construction_tax_return?f.partnerId=${partnerId}&limit=50`)).data.items;
    return items;
  };
  const sqlq = async (text, params = []) => {
    const db = new pg.Client(DB);
    await db.connect();
    try {
      return (await db.query(text, params)).rows;
    } finally {
      await db.end();
    }
  };
  const camt = (id, entries) => `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"><BkToCstmrStmt><GrpHdr><MsgId>SB-${id}</MsgId><CreDtTm>${today()}T18:00:00</CreDtTm></GrpHdr>
<Stmt><Id>SB-${id}</Id><ElctrncSeqNb>1</ElctrncSeqNb><Acct><Id><IBAN>${OWN}</IBAN></Id></Acct>
${entries
  .map(
    (e, i) => `<Ntry><Amt Ccy="EUR">${e.amount}</Amt><CdtDbtInd>${e.dir}</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>${today()}</Dt></BookgDt><ValDt><Dt>${today()}</Dt></ValDt><AcctSvcrRef>SB-${id}-${i}</AcctSvcrRef>
<NtryDtls><TxDtls><Refs><EndToEndId>NOTPROVIDED</EndToEndId></Refs><RltdPties>${
      e.dir === 'DBIT'
        ? `<Cdtr><Pty><Nm>${e.name}</Nm></Pty></Cdtr><CdtrAcct><Id><IBAN>${e.iban}</IBAN></Id></CdtrAcct>`
        : `<Dbtr><Pty><Nm>${e.name}</Nm></Pty></Dbtr><DbtrAcct><Id><IBAN>${e.iban}</IBAN></Id></DbtrAcct>`
    }</RltdPties>
<RmtInf><Ustrd>${e.text}</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>`,
  )
  .join('\n')}
</Stmt></BkToCstmrStmt></Document>`;
  const upload = (id, entries) => inC('POST', '/bank/statements', { name: `sb-${id}.xml`, data: Buffer.from(camt(id, entries)).toString('base64') });
  const bankLines = async (statementId) => (await inC('GET', `/bank/lines?state=all&statementId=${statementId}`)).data.items;

  before(async () => {
    token = (await call(null, 'POST', '/auth/login', { login: 'admin@example.com', password: 'test-admin-1' })).data.token;
    const r = await admin.post('/models/company', {
      name: 'Sicherheiten Leitungsbau GmbH', iban: OWN, bic: 'INGDDEFFXXX', street: 'Am Kanal 4', zip: '45127', city: 'Essen', vatId: 'DE811569869',
      email: 'buero@sicherheiten.example', phone: '0201 123', purchaseApprovalThreshold: '100000', datevConsultantNumber: '1234567', datevClientNumber: '12345',
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    c = r.data.id;
    assert.equal(r.data.constructionTaxLimit, '5000.00', 'Freigrenze § 48 Abs. 2 EStG');
    const partner = async (data) => {
      const p = await inC('POST', '/models/partner', { isCompany: true, street: 'Hauptstr. 1', zip: '45127', city: 'Essen', ...data });
      assert.equal(p.status, 201, JSON.stringify(p.data));
      return p.data;
    };
    sub = await partner({ name: 'Kanalbau Schmidt GmbH', isSupplier: true, paymentTermDays: 30, constructionServices: true, taxOffice: 'Finanzamt Essen-Süd', taxNumber: '112/5000/1234', retentionPercent: '5', retentionYears: 4 });
    assert.equal((await inC('POST', '/models/partner_bank', { partnerId: sub.id, iban: 'DE12370400440532013222', accountHolder: 'Kanalbau Schmidt GmbH' })).status, 201);
    frei = await partner({ name: 'Elektro Frei GmbH', isSupplier: true, constructionServices: true, taxOffice: 'Finanzamt Dortmund-Ost' });
    klein = await partner({ name: 'Malerbetrieb Klein', isSupplier: true, constructionServices: true, taxOffice: 'Finanzamt Bochum-Mitte' });
    normal = await partner({ name: 'Baustoffhandel Normal KG', isSupplier: true });
    kunde = await partner({ name: 'Stadtwerke Musterstadt AöR', isCustomer: true, retentionPercent: '5', retentionYears: 4 });
    assert.equal((await inC('POST', '/models/partner_bank', { partnerId: kunde.id, iban: 'DE13120300001020304099' })).status, 201);
    kunde2 = await partner({ name: 'Generalunternehmer Bau AG', isCustomer: true });
    assert.equal((await inC('POST', '/models/partner_bank', { partnerId: kunde2.id, iban: 'DE02440100460123456789' })).status, 201);
  });

  test('Eingangsrechnung: Einbehalt aus dem Lieferanten, 15 % Bauabzugsteuer je Zahlung, Einbehalt erst nach Freigabe, Anmeldung je Monat', async () => {
    b0 = await bill(sub.id, 10000, today(-10));
    assert.equal(b0.constructionTax, true, 'Vorgabe vom Lieferanten');
    assert.equal(b0.retentionPercent, '5.00');
    assert.deepEqual([b0.amountTotal, b0.retentionAmount, b0.retentionHeld, b0.amountDue], ['11900.00', '595.00', '595.00', '11305.00']);
    assert.equal(b0.retentionUntil, plusYears(b0.invoiceDate, 4), 'Gewährleistung des Lieferanten: 4 Jahre');

    // Dialog: fällig ohne Einbehalt, 85 % überweisen, 15 % Steuer (über der Freigrenze, keine Freistellung)
    const d = await defaults('vendor_bill', b0.id, 'pay');
    assert.deepEqual([d.amount, d.taxWithheld, d.constructionTax], ['9609.25', '1695.75', true]);

    const day = today();
    // Teilzahlung: Steuer passend zur Zahlung
    let r = await act('vendor_bill', b0.id, 'pay', { paidAt: day, amount: '8500' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /^Teilzahlung über 8\.500,00\s€ erfasst – offen noch 1\.900,00\s€ – Bauabzugsteuer 1\.500,00\s€ einbehalten$/);
    // Steuer aus dem Dialog passt nicht mehr zum Betrag: neu berechnet
    r = await act('vendor_bill', b0.id, 'pay', { paidAt: day, amount: '1109.25', taxWithheld: '1695.75' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /offen nur noch der Sicherheitseinbehalt 595,00\s€ – Bauabzugsteuer 195,75\s€ einbehalten/);
    let cur = await get('vendor_bill', b0.id);
    assert.deepEqual([cur.state, cur.amountPaid, cur.taxWithheld, cur.amountResidual, cur.retentionHeld, cur.amountDue], ['approved', '9609.25', '1695.75', '595.00', '595.00', '0.00']);
    const notes = await sqlq(`SELECT body FROM messages WHERE model = 'vendor_bill' AND record_id = $1 ORDER BY id`, [b0.id]);
    assert.ok(notes.some((m) => /Steuerabzug bei Bauleistungen: 15 % Bauabzugsteuer einbehalten \(1\.500,00\s€\): keine gültige Freistellungsbescheinigung/.test(m.body)), JSON.stringify(notes));
    assert.ok(notes.some((m) => /Sicherheitseinbehalt 595,00\s€ bis/.test(m.body)), 'Freigabe nennt den Einbehalt');
    // ohne Betrag: nur noch der Einbehalt offen – nicht fällig
    r = await act('vendor_bill', b0.id, 'pay', { paidAt: day });
    assert.equal(r.status, 409);
    assert.match(r.data.message, /Offen ist nur noch der Sicherheitseinbehalt \(595,00\s€ bis \d\d\.\d\d\.\d{4}\)/);

    // Anmeldung je Leistendem und Monat, fällig am 10. des Folgemonats, Finanzamt aus dem Kontakt
    let [ret, ...more] = await returnOf(sub.id);
    assert.equal(more.length, 0);
    const period = `${day.slice(0, 7)}-01`;
    assert.deepEqual(
      [ret.period, ret.dueDate, ret.amount, ret.gross, ret.paymentCount, ret.state, ret.taxOffice, ret.partnerTaxNumber, ret.companyId],
      [period, tenthAfter(period), '1695.75', '11305.00', 2, 'open', 'Finanzamt Essen-Süd', '112/5000/1234', c],
    );
    assert.match(ret.name, /^Kanalbau Schmidt GmbH · \d\d\/\d{4}$/);
    assert.equal((await inC('DELETE', `/models/construction_tax_return/${ret.id}`)).status, 409, 'ergibt sich aus den Zahlungen');
    await assert.rejects(sqlq('UPDATE construction_tax_returns SET amount = 1 WHERE id = $1', [ret.id]), /ergeben sich aus den Zahlungen/);

    // Einbehalt freigeben: jetzt fällig, mit Steuerabzug überweisen
    assert.equal((await defaults('vendor_bill', b0.id, 'releaseRetention')).releasedOn, today());
    r = await act('vendor_bill', b0.id, 'releaseRetention', { releasedOn: day, note: 'Abnahme ohne Mängel' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /^Einbehalt 595,00\s€ freigegeben – kann jetzt überwiesen werden$/);
    cur = await get('vendor_bill', b0.id);
    assert.deepEqual([cur.retentionReleasedOn, cur.retentionHeld, cur.amountDue], [day, '0.00', '595.00']);
    assert.equal((await act('vendor_bill', b0.id, 'releaseRetention', { releasedOn: day })).status, 409, 'nur einmal');
    const d2 = await defaults('vendor_bill', b0.id, 'pay');
    assert.deepEqual([d2.amount, d2.taxWithheld], ['505.75', '89.25']);
    r = await act('vendor_bill', b0.id, 'pay', { paidAt: day });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    cur = await get('vendor_bill', b0.id);
    assert.deepEqual([cur.state, cur.amountPaid, cur.taxWithheld, cur.amountResidual], ['paid', '10115.00', '1785.00', '0.00']);
    [ret] = await returnOf(sub.id);
    assert.deepEqual([ret.amount, ret.gross, ret.paymentCount], ['1785.00', '11900.00', 3]);

    // Abrechnungsbeleg für den Lieferanten (§ 48a Abs. 2 EStG)
    const text = await pdfOf(`/models/construction_tax_return/${ret.id}/pdf`);
    assert.match(text, /ENTWURF – noch nicht angemeldet/);
    assert.match(text, /Abrechnung über den Steuerabzug bei Bauleistungen \(§ 48a Abs\. 2 EStG\)/);
    assert.match(text, /Finanzamt Essen-Süd \(Ihre Steuernummer 112\/5000\/1234\)/);
    assert.match(text, new RegExp(`${cur.vendorRef}.*11\\.900,00\\s€.*1\\.500,00\\s€`));
    assert.match(text, /Summe 10\.115,00\s€ 1\.785,00\s€/);

    // offen: nicht löschen, nicht archivieren – die Steuer muss noch an das Finanzamt
    assert.equal((await inC('DELETE', `/models/construction_tax_return/${ret.id}`)).status, 409);
    let bulk = await inC('POST', '/models/construction_tax_return/bulk', { ids: [ret.id], action: 'archive' });
    assert.deepEqual([bulk.data.done, bulk.data.errors[0]?.message], [0, 'Archivieren erst, wenn die Anmeldung bezahlt ist']);

    // anmelden und zahlen
    r = await act('construction_tax_return', ret.id, 'file', { filedOn: today() });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /1\.785,00\s€ bis \d\d\.\d\d\.\d{4} an das Finanzamt Essen-Süd zahlen/);
    assert.equal((await act('construction_tax_return', ret.id, 'pay', { paidOn: today() })).status, 200);
    ret = await get('construction_tax_return', ret.id);
    assert.deepEqual([ret.state, ret.filedOn, ret.paidOn, ret.corrected], ['paid', today(), today(), false]);
    assert.doesNotMatch(await pdfOf(`/models/construction_tax_return/${ret.id}/pdf`), /ENTWURF/);
    // bezahlt: archivieren geht (eine spätere Änderung holt sie zurück, siehe Zahlungslauf-Test)
    bulk = await inC('POST', '/models/construction_tax_return/bulk', { ids: [ret.id], action: 'archive' });
    assert.equal(bulk.data.done, 1, JSON.stringify(bulk.data));
  });

  test('Freistellungsbescheinigung und Freigrenze: kein Abzug; Hinweis auf frühere Zahlungen, sobald die Grenze überschritten wird', async () => {
    const ex = await inC('POST', '/models/tax_exemption', { partnerId: frei.id, number: 'FB-2026-0815', taxOffice: 'Finanzamt Dortmund-Ost', validFrom: today(-100), validUntil: today(300), checkedOn: today(-100) });
    assert.equal(ex.status, 201, JSON.stringify(ex.data));
    const bf = await bill(frei.id, 8000, today(-5));
    assert.equal(bf.retentionPercent, null, 'kein Einbehalt vereinbart');
    assert.equal(bf.amountDue, '9520.00');
    let d = await defaults('vendor_bill', bf.id, 'pay');
    assert.deepEqual([d.amount, d.taxWithheld], ['9520.00', '0.00']);
    let r = await act('vendor_bill', bf.id, 'pay', { paidAt: today() });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.message, 'Als bezahlt markiert');
    assert.equal((await get('vendor_bill', bf.id)).taxWithheld, '0.00');
    const notes = await sqlq(`SELECT body FROM messages WHERE model = 'vendor_bill' AND record_id = $1`, [bf.id]);
    assert.ok(notes.some((m) => /ohne Steuerabzug gezahlt: Freistellungsbescheinigung Nr\. FB-2026-0815 gültig bis/.test(m.body)), JSON.stringify(notes));
    assert.equal((await returnOf(frei.id)).length, 0, 'ohne Abzug keine Anmeldung');

    // unter der Freigrenze (5.000 € im Jahr): kein Abzug …
    const k1 = await bill(klein.id, 1000, today(-3));
    d = await defaults('vendor_bill', k1.id, 'pay');
    assert.deepEqual([d.amount, d.taxWithheld], ['1190.00', '0.00']);
    assert.equal((await act('vendor_bill', k1.id, 'pay', { paidAt: today() })).status, 200);
    // … bis die nächste Rechnung sie übersteigt: Abzug und Hinweis auf die Zahlung ohne Abzug
    const k2 = await bill(klein.id, 5000, today(-1));
    r = await act('vendor_bill', k2.id, 'pay', { paidAt: today() });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /Bauabzugsteuer 892,50\s€ einbehalten – Freigrenze überschritten – Zahlungen \d{4} an diesen Lieferanten ohne Steuerabzug über 1\.190,00\s€/);
    const cur = await get('vendor_bill', k2.id);
    assert.deepEqual([cur.state, cur.amountPaid, cur.taxWithheld], ['paid', '5057.50', '892.50']);

    // Finanzamt am Kontakt geändert: offene Anmeldung zieht nach
    assert.equal((await inC('PATCH', `/models/partner/${klein.id}`, { taxOffice: 'Finanzamt Bochum-Süd', taxNumber: '350/1234/5678' })).status, 200);
    const [ret] = await returnOf(klein.id);
    assert.deepEqual([ret.taxOffice, ret.partnerTaxNumber, ret.amount], ['Finanzamt Bochum-Süd', '350/1234/5678', '892.50']);

    // die Datenbank prüft: 15 % der Gegenleistung, nur bei Bauleistungen
    const kx = await bill(klein.id, 100, today());
    await assert.rejects(sqlq('INSERT INTO vendor_bill_payments (bill_id, date, amount, tax_withheld, company_id) VALUES ($1, current_date, 100, 5, $2)', [kx.id, c]), /15 % der Gegenleistung/);
    const nb = await bill(normal.id, 100, today());
    assert.equal(nb.constructionTax, false);
    await assert.rejects(sqlq('INSERT INTO vendor_bill_payments (bill_id, date, amount, tax_withheld, company_id) VALUES ($1, current_date, 85, 15, $2)', [nb.id, c]), /nur bei Bauleistungen/);
    assert.equal((await defaults('vendor_bill', nb.id, 'pay')).taxWithheld, '0.00');
  });

  test('Zahlungslauf und Bankabgleich: 85 % überweisen, Einbehalt bleibt stehen; Abbuchung mit Steuerabzug zugeordnet; spätere Zahlung → Anmeldung berichtigen', async () => {
    const pb = await bill(sub.id, 6000, today(-40)); // fällig seit 10 Tagen; allein über der Freigrenze
    assert.deepEqual([pb.retentionAmount, pb.amountDue], ['357.00', '6783.00']);
    const run = (await inC('POST', '/models/payment_run', {})).data;
    let r = await act('payment_run', run.id, 'collect');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /Bauabzugsteuer 1\.017,45\s€ einbehalten/);
    const lines = (await inC('GET', `/models/payment_run_line?f.runId=${run.id}&limit=100`)).data.items;
    const line = lines.find((l) => l.billId === pb.id);
    assert.ok(line, JSON.stringify(lines));
    assert.deepEqual([line.amount, line.taxWithheld], ['5765.55', '1017.45']);
    assert.match(line.remittance, /, abzgl\. Sicherheitseinbehalt 357,00 EUR, abzgl\. Bauabzugsteuer 1017,45 EUR$/);
    assert.ok(!lines.some((l) => l.billId === b0.id), 'bezahlt');
    r = await act('payment_run', run.id, 'execute');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /Bauabzugsteuer 1\.017,45\s€ einbehalten/);
    const done = await get('payment_run', run.id);
    assert.equal(done.taxTotal, '1017.45');
    let cur = await get('vendor_bill', pb.id);
    assert.deepEqual([cur.state, cur.amountPaid, cur.taxWithheld, cur.amountResidual, cur.amountDue], ['approved', '5765.55', '1017.45', '357.00', '0.00']);

    // Abbuchung über 85 % mit Rechnungsnummer: Steuerabzug wird mitgebucht
    const bb = await bill(sub.id, 4000, today(-5));
    assert.equal(bb.amountDue, '4522.00');
    r = await upload('A', [{ dir: 'DBIT', amount: '3843.70', name: 'Kanalbau Schmidt GmbH', iban: 'DE12370400440532013222', text: `Rechnung ${bb.vendorRef}` }]);
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.statements[0].matched, 1, 'automatisch zugeordnet');
    cur = await get('vendor_bill', bb.id);
    assert.deepEqual([cur.amountPaid, cur.taxWithheld, cur.amountResidual, cur.retentionHeld], ['3843.70', '678.30', '238.00', '238.00']);

    // nach Anmeldung und Zahlung kamen Abzüge im selben Monat dazu: Anmeldung berichtigen
    const month = `${today().slice(0, 7)}-01`;
    // die Anmeldung war bezahlt und archiviert – die Änderung holt sie zurück in die Liste
    const same = (await returnOf(sub.id)).find((x) => x.period === month);
    const expected = (1785 + (run.executionDate.slice(0, 7) === today().slice(0, 7) ? 1017.45 : 0) + 678.3).toFixed(2);
    assert.deepEqual([same.state, same.corrected, same.amount], ['paid', true, expected], 'geändert nach der Anmeldung');
    const msgs = await sqlq(`SELECT body FROM messages WHERE model = 'construction_tax_return' AND record_id = $1`, [same.id]);
    assert.ok(msgs.some((m) => /bitte eine berichtigte Anmeldung abgeben/.test(m.body)), JSON.stringify(msgs));
    assert.equal((await act('construction_tax_return', same.id, 'pay', { paidOn: today() })).status, 409, 'erst berichtigen');
    r = await act('construction_tax_return', same.id, 'corrected', { filedOn: today() });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /nach Ausgleich der Differenz wieder „Bezahlt“/);
    const after = await get('construction_tax_return', same.id);
    assert.deepEqual([after.state, after.corrected, after.paidOn, after.amount], ['filed', false, null, expected]);
    assert.equal((await act('construction_tax_return', same.id, 'pay', { paidOn: today() })).status, 200);
  });

  test('Ausgangsrechnung: Einbehalt auf der Rechnung, gemahnt und erwartet wird nur das Fällige, Bürgschaft löst den Einbehalt ab', async () => {
    inv = await invoice(kunde.id, 10000, { serviceStart: today(-60), serviceEnd: today(-45) });
    assert.equal(inv.retentionPercent, '5.00', 'Vorgabe vom Kunden');
    assert.deepEqual([inv.amountTotal, inv.retentionAmount, inv.retentionHeld, inv.amountDue], ['11900.00', '595.00', '595.00', '11305.00']);
    assert.equal(inv.retentionUntil, plusYears(inv.serviceEnd, 4), 'ab Leistungsende');
    // Rechnung: Hinweis auf den Einbehalt, Rechnungsbetrag unverändert
    const text = await pdfOf(`/models/invoice/${inv.id}/pdf`);
    assert.match(text, /Vereinbarter Sicherheitseinbehalt 5 % \(595,00\s€\) bis \d\d\.\d\d\.\d{4}: zahlbar sind jetzt 11\.305,00\s€/);
    assert.equal((await defaults('invoice', inv.id, 'pay')).amount, '11305.00');

    // Mahnung: nur das Fällige, der Einbehalt als eigene Zeile
    let r = await act('invoice', inv.id, 'dun');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const dun = await fetch(`${BASE}/attachments/${r.data.download}`, { headers: { authorization: `Bearer ${token}` } });
    const dunText = await pdfText(Buffer.from(await dun.arrayBuffer()));
    assert.match(dunText, /Sicherheitseinbehalt bis \d\d\.\d\d\.\d{4} \(noch nicht fällig\) − 595,00\s€/);
    assert.match(dunText, /Offener Betrag 11\.305,00\s€/);

    // Zahlungseingang ohne Einbehalt: automatisch zugeordnet, der Einbehalt bleibt offen
    r = await upload('B', [{ dir: 'CRDT', amount: '11305.00', name: 'Stadtwerke Musterstadt', iban: 'DE13120300001020304099', text: `Rechnung ${inv.number}` }]);
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.statements[0].matched, 1);
    let cur = await get('invoice', inv.id);
    assert.deepEqual([cur.state, cur.amountResidual, cur.amountDue, cur.retentionHeld], ['posted', '595.00', '0.00', '595.00']);
    r = await act('invoice', inv.id, 'dun');
    assert.equal(r.status, 409);
    assert.match(r.data.message, /Offen ist nur noch der Sicherheitseinbehalt/);

    // Bürgschaft (von uns gestellt) löst den Einbehalt ab: jetzt fällig
    r = await act('invoice', inv.id, 'guaranteeRetention', { guarantor: 'Sparkasse Essen', guarantorRef: 'AV-2026-17', amount: '500', issuedOn: today(), releasedOn: today() });
    assert.equal(r.status, 400, 'deckt den Einbehalt nicht');
    assert.match(r.data.message, /Die Bürgschaft über 500,00\s€ deckt den Einbehalt von 595,00\s€ nicht/);
    r = await act('invoice', inv.id, 'guaranteeRetention', { guarantor: 'Sparkasse Essen', guarantorRef: 'AV-2026-17', amount: '595', issuedOn: today(), releasedOn: today() });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /^Einbehalt durch Bürgschaft BS-\d{5} abgelöst – 595,00\s€ jetzt fällig$/);
    cur = await get('invoice', inv.id);
    assert.deepEqual([cur.retentionReleasedOn, cur.retentionHeld, cur.amountDue], [today(), '0.00', '595.00']);
    const g = await get('guarantee', cur.retentionGuaranteeId);
    assert.deepEqual([g.direction, g.kind, g.partnerId, g.amount, g.returnDue, g.state, g.companyId, g.guarantor], ['given', 'warranty', kunde.id, '595.00', inv.retentionUntil, 'active', c, 'Sparkasse Essen']);
    assert.equal((await inC('DELETE', `/models/guarantee/${g.id}`)).status, 409, 'löst einen Einbehalt ab');
    assert.equal((await act('invoice', inv.id, 'releaseRetention', { releasedOn: today() })).status, 409, 'schon abgelöst');
    // Rückgabe der Urkunde
    r = await act('guarantee', g.id, 'returned', { returnedOn: today() });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /Avalprovision endet/);
    assert.deepEqual([(await get('guarantee', g.id)).state, (await get('guarantee', g.id)).returnedOn], ['returned', today()]);
  });

  test('Kunde behält 15 % Bauabzugsteuer ein: Bankabgleich schlägt den Abzug vor, „Zahlung erfassen“ gleicht ihn aus, DATEV nennt ihn', async () => {
    const i2 = await invoice(kunde2.id, 1000);
    assert.equal(i2.retentionPercent, null);
    let r = await upload('C', [{ dir: 'CRDT', amount: '1011.50', name: 'Generalunternehmer Bau', iban: 'DE02440100460123456789', text: `RE ${i2.number}` }]);
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.statements[0].matched, 0, 'nicht automatisch – bitte prüfen');
    const [bl] = await bankLines(r.data.statements[0].id);
    const s = bl.suggestions.find((x) => x.id === i2.id);
    assert.deepEqual([s.amount, s.writeoff, s.writeoffReason], [1011.5, 178.5, 'construction_tax']);
    r = await inC('POST', `/bank/lines/${bl.id}/assign`, { items: [{ model: 'invoice', id: i2.id, amount: s.amount, writeoff: s.writeoff, writeoffReason: s.writeoffReason }] });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal((await get('invoice', i2.id)).state, 'paid');
    const [p] = (await inC('GET', `/models/invoice_payment?f.invoiceId=${i2.id}`)).data.items;
    assert.deepEqual([p.amount, p.writeoff, p.writeoffReason], ['1011.50', '178.50', 'construction_tax']);

    // über „Zahlung erfassen“: Rest „Bauabzugsteuer“ = 15 % passend zur Zahlung
    const i3 = await invoice(kunde2.id, 2000);
    r = await act('invoice', i3.id, 'pay', { date: today(), amount: '2023.00', rest: 'construction_tax' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const cur = await get('invoice', i3.id);
    assert.deepEqual([cur.state, cur.amountResidual], ['paid', '0.00']);
    // die Datenbank prüft die 15 %
    await assert.rejects(
      sqlq(`INSERT INTO invoice_payments (invoice_id, date, amount, writeoff, writeoff_reason, company_id) VALUES ($1, current_date, 100, 50, 'construction_tax', $2)`, [inv.id, c]),
      /der Kunde behält 15 % der Gegenleistung ein/,
    );

    // DATEV-Zahlungen: Bauabzugsteuer beim Lieferanten nur mit Konto; vom Kunden einbehaltene als Hinweis
    // innerhalb eines Wirtschaftsjahres bleiben
    const year = today().slice(0, 4);
    const from = today(-1) < `${year}-01-01` ? `${year}-01-01` : today(-1);
    const to = today(5) > `${year}-12-31` ? `${year}-12-31` : today(5);
    const out = () => inC('POST', '/models/datev_payment_export/list-actions/payments', { from, to });
    const lastWarnings = async () => (await inC('GET', '/models/datev_payment_export?limit=1&order=-id')).data.items[0].warnings;
    r = await out();
    assert.equal(r.status, 200, JSON.stringify(r.data));
    let warn = await lastWarnings();
    assert.match(warn, /Bauabzugsteuer nicht übergeben, weil kein Konto eingetragen ist/);
    assert.match(warn, /vom Kunden einbehaltene Bauabzugsteuer über 178,50 EUR/);
    assert.equal((await admin.patch(`/models/company/${c}`, { datevConstructionTaxAccount: '1741' })).status, 200);
    const nb = await bill(sub.id, 100, today());
    assert.equal((await act('vendor_bill', nb.id, 'pay', { paidAt: today(), amount: '85' })).status, 200);
    r = await out();
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const rows = new TextDecoder('windows-1252').decode(Buffer.from(r.data.file.base64, 'base64')).split('\r\n').slice(2).filter(Boolean);
    const cred = (await get('partner', sub.id)).creditorNumber;
    const ddmm = `${today().slice(8, 10)}${today().slice(5, 7)}`;
    assert.ok(rows.some((x) => x.startsWith(`85,00;"S";"EUR";;;;${cred};1200;;${ddmm};"${nb.vendorRef}";`)), rows.join('\n'));
    assert.ok(rows.some((x) => x.startsWith(`15,00;"S";"EUR";;;;${cred};1741;;${ddmm};"${nb.vendorRef}";`)), rows.join('\n'));
    warn = await lastWarnings();
    assert.match(warn, /Bauabzugsteuer 15,00 EUR auf Konto 1741/);
    assert.doesNotMatch(warn, /kein Konto eingetragen/);
  });

  test('Erinnerungen: Einbehalt bald fällig, Bürgschaft zur Rückgabe, Anmeldung bis zum 10.; jede nur einmal', async () => {
    // Einbehalt beim Nachunternehmer läuft in 10 Tagen ab
    const rb = await bill(sub.id, 1000, today(-3), { retentionUntil: today(10) });
    assert.equal(rb.retentionUntil, today(10));
    const g = await inC('POST', '/models/guarantee', { direction: 'received', kind: 'performance', partnerId: sub.id, guarantor: 'R+V Versicherung', amount: '5000', returnDue: today(20) });
    assert.equal(g.status, 201, JSON.stringify(g.data));
    assert.match(g.data.number, /^BS-\d{5}$/);
    assert.equal(g.data.state, 'active');
    const [{ n }] = await sqlq('SELECT retention_remind() AS n');
    assert.ok(n >= 2, String(n));
    const sent = await sqlq(`SELECT kind, target_id FROM billing_reminders WHERE (kind = 'retention_out' AND target_id = $1) OR (kind = 'guarantee' AND target_id = $2)`, [rb.id, g.data.id]);
    assert.equal(sent.length, 2);
    const [{ n: again }] = await sqlq('SELECT retention_remind() AS n');
    const resent = await sqlq(`SELECT count(*)::int AS k FROM billing_reminders WHERE sent_on = current_date`);
    assert.ok(again < n, 'nicht noch einmal');
    assert.ok(resent[0].k >= 2);
    // „Einbehalt verlängern“ nach Mängelrüge
    const r = await act('vendor_bill', rb.id, 'retentionUntil', { retentionUntil: today(400) });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal((await get('vendor_bill', rb.id)).retentionUntil, today(400));
  });
});

describe('Meldebestände und Nachbestellen: erwarteter Bestand, Vorschläge je Lieferant, Bestellung und Nachfüllung', () => {
  let main, site, inventory, s1, s2, A, B, C, D, E, wagen, wagen2, lagerist, einkauf, rA, rB, rC, rD, rE, stk, m;
  const sqlq = async (text, params = []) => {
    const c = new pg.Client(DB);
    await c.connect();
    try {
      return (await c.query(text, params)).rows;
    } finally {
      await c.end();
    }
  };
  const rule = async (id) => (await admin.get(`/models/stock_reorder_rule/${id}`)).data;
  const move = async (productId, quantity, fromLocationId, toLocationId, book = true) => {
    const mv = await admin.post('/models/stock_move', { productId, quantity: String(quantity), fromLocationId, toLocationId, reference: 'Meldebestand-Test' });
    assert.equal(mv.status, 201, JSON.stringify(mv.data));
    if (book) assert.equal((await admin.post(`/models/stock_move/${mv.data.id}/actions/book`, {})).status, 200);
    return mv.data;
  };
  const product = async (name, extra = {}) => {
    const r = await admin.post('/models/product', { name, type: 'storable', uomId: stk, costPrice: '1', canBePurchased: true, ...extra });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    return r.data.id;
  };
  const newRule = async (data, who = admin) => {
    const r = await who.post('/models/stock_reorder_rule', data);
    assert.equal(r.status, 201, JSON.stringify(r.data));
    return r.data;
  };

  before(async () => {
    const uoms = (await admin.get('/models/uom?limit=50')).data.items;
    stk = uoms.find((u) => u.symbol === 'Stk').id;
    m = uoms.find((u) => u.symbol === 'm').id;
    const locs = (await admin.get('/models/stock_location?limit=200')).data.items;
    main = locs.find((l) => l.code === 'LAGER').id;
    site = locs.find((l) => l.kind === 'site').id;
    inventory = locs.find((l) => l.kind === 'inventory').id;
    s1 = (await admin.post('/models/partner', { name: 'Elektro-Großhandel Nord KG', isCompany: true, isSupplier: true })).data.id;
    s2 = (await admin.post('/models/partner', { name: 'Installationsbedarf Süd GmbH', isCompany: true, isSupplier: true })).data.id;
    A = await product('MB Abzweigdose AP', { supplierId: s1 });
    B = await product('MB Wago-Klemme 5-polig');
    C = await product('MB Kabelbinder 200 mm', { supplierId: s2 });
    D = await product('MB Sondermuffe', { canBePurchased: true });
    E = await product('MB NYM-J 3x1,5', { uomId: m, costPrice: '0.85', supplierId: s1 });
    for (const [partnerId, productId, netPrice, extra] of [
      [s1, A, '2.10', { code: 'N-4711', minQty: '100' }],
      [s1, B, '0.50', { code: 'N-0815' }],
      [s2, B, '0.45', { code: 'S-0815', packQty: '50' }],
      [s1, C, '0.07', { code: 'N-KB200' }],
      [s2, C, '0.06', { code: 'S-KB200' }],
    ]) {
      const r = await admin.post('/models/supplier_item', { partnerId, productId, netPrice, priceUnit: 1, uom: 'Stk', ...extra });
      assert.equal(r.status, 201, JSON.stringify(r.data));
    }
    const v = (await admin.post('/models/vehicle', { name: 'MB-Bus', type: 'van', licensePlate: 'MB 1' })).data.id;
    wagen = (await admin.get(`/models/stock_location?f.vehicleId=${v}`)).data.items[0].id;
    const v2 = (await admin.post('/models/vehicle', { name: 'MB-Bus 2', type: 'van', licensePlate: 'MB 2' })).data.id;
    wagen2 = (await admin.get(`/models/stock_location?f.vehicleId=${v2}`)).data.items[0].id;
    const roles = (await admin.get('/models/role?limit=50')).data.items;
    const role = (n) => roles.find((r) => r.name === n).id;
    assert.equal((await admin.post('/models/user', { name: 'Lars Lager', login: 'mb-lager@example.com', password: 'lager-mb-1', companyId: 1, roleIds: [role('Lager')] })).status, 201);
    assert.equal((await admin.post('/models/user', { name: 'Eva Einkauf', login: 'mb-einkauf@example.com', password: 'einkauf-mb-1', companyId: 1, roleIds: [role('Einkauf')], approvalLimit: '10000' })).status, 201);
    lagerist = await login('mb-lager@example.com', 'lager-mb-1');
    einkauf = await login('mb-einkauf@example.com', 'einkauf-mb-1');
  });

  test('Regeln prüfen: nur Lagerprodukte, Lager oder Fahrzeug, Höchstbestand über Meldebestand, einmal je Ort', async () => {
    const service = (await admin.post('/models/product', { name: 'MB Montage', type: 'service', uomId: stk })).data.id;
    let r = await admin.post('/models/stock_reorder_rule', { productId: service, locationId: main, minQty: '1', maxQty: '5' });
    assert.equal(r.status, 400);
    assert.match(r.data.message, /nur für Lagerprodukte/);
    r = await admin.post('/models/stock_reorder_rule', { productId: A, locationId: site, minQty: '1', maxQty: '5' });
    assert.equal(r.status, 400);
    assert.match(r.data.message, /Lager oder ein Fahrzeug/);
    r = await admin.post('/models/stock_reorder_rule', { productId: A, locationId: main, minQty: '5', maxQty: '5' });
    assert.equal(r.status, 400);
    assert.deepEqual([r.data.message, Object.keys(r.data.fields ?? {})], ['Der Höchstbestand muss über dem Meldebestand liegen', ['maxQty']]);
    r = await admin.post('/models/stock_reorder_rule', { productId: E, locationId: wagen, minQty: '10', maxQty: '50', sourceLocationId: wagen2 });
    assert.equal(r.status, 400, 'nachgefüllt wird aus einem Lager, nicht aus einem anderen Fahrzeug');

    rA = await newRule({ productId: A, locationId: main, minQty: '20', maxQty: '100' }, lagerist);
    r = await admin.post('/models/stock_reorder_rule', { productId: A, locationId: main, minQty: '1', maxQty: '5' });
    assert.equal(r.status, 409);
    assert.match(r.data.message, /Für MB Abzweigdose AP in .* gibt es schon einen Meldebestand/);
    assert.equal(rA.companyId, (await admin.get(`/models/stock_location/${main}`)).data.companyId, 'Unternehmen vom Lagerort');
    const mainName = (await admin.get(`/models/stock_location/${main}`)).data.completeName;
    assert.equal(rA.displayName, `MB Abzweigdose AP – ${mainName}`);
    // umbenannt: die Bezeichnung zieht nach
    assert.equal((await admin.patch(`/models/product/${A}`, { name: 'MB Abzweigdose AP grau' })).status, 200);
    assert.equal((await rule(rA.id)).displayName, `MB Abzweigdose AP grau – ${mainName}`);
    assert.equal((await admin.patch(`/models/product/${A}`, { name: 'MB Abzweigdose AP' })).status, 200);
  });

  test('Erwarteter Bestand: Bestand − kommissioniert + Bestellungen; Meldebestand erreicht → bis Höchstbestand', async () => {
    await move(A, 30, inventory, main);
    let r = await rule(rA.id);
    assert.deepEqual([r.qtyOnHand, r.qtyForecast, r.triggered, r.qtyToOrder], ['30.000', '30.000', false, '0.000']);
    await move(A, 15, main, site);
    r = await rule(rA.id);
    assert.deepEqual([r.qtyOnHand, r.qtyForecast, r.triggered, r.qtyToOrder], ['15.000', '15.000', true, '85.000']);
    // geplant (kommissioniert), noch nicht gebucht: nicht mehr verfügbar
    const draft = await move(A, 5, main, site, false);
    r = await rule(rA.id);
    assert.deepEqual([r.qtyReserved, r.qtyForecast, r.qtyToOrder], ['5.000', '10.000', '90.000']);
    // eine von Hand angelegte Bestellung (auch im Entwurf) ist unterwegs
    const po = (await admin.post('/models/purchase_order', { partnerId: s1, locationId: main })).data;
    const pl = (await admin.post('/models/purchase_order_line', { orderId: po.id, productId: A, quantity: '40' })).data;
    r = await rule(rA.id);
    assert.deepEqual([r.qtyIncoming, r.qtyForecast, r.triggered, r.qtyToOrder], ['40.000', '50.000', false, '0.000']);
    assert.equal((await admin.patch(`/models/purchase_order_line/${pl.id}`, { quantity: '5' })).status, 200);
    r = await rule(rA.id);
    assert.deepEqual([r.qtyForecast, r.triggered, r.qtyToOrder], ['15.000', true, '85.000']);
    assert.equal((await admin.post(`/models/purchase_order/${po.id}/actions/cancel`, {})).status, 200);
    r = await rule(rA.id);
    assert.deepEqual([r.qtyIncoming, r.qtyForecast, r.qtyToOrder], ['0.000', '10.000', '90.000'], 'storniert zählt nicht');
    assert.equal((await admin.post(`/models/stock_move/${draft.id}/actions/discard`, {})).status, 200);
    r = await rule(rA.id);
    assert.deepEqual([r.qtyReserved, r.qtyForecast, r.qtyToOrder], ['0.000', '15.000', '85.000']);
    // in Vielfachen: 85 → 100 bei 25er-Packungen
    assert.equal((await admin.patch(`/models/stock_reorder_rule/${rA.id}`, { multiple: '25' })).status, 200);
    assert.equal((await rule(rA.id)).qtyToOrder, '100.000');
    assert.equal((await admin.patch(`/models/stock_reorder_rule/${rA.id}`, { multiple: null })).status, 200);
    // Bestand im Fach eines Lagers zählt mit
    const fach = (await admin.post('/models/stock_location', { name: 'MB-Fach', parentId: main })).data.id;
    await move(A, 4, inventory, fach);
    r = await rule(rA.id);
    assert.deepEqual([r.qtyOnHand, r.qtyToOrder], ['19.000', '81.000']);
    await move(A, 4, fach, site);
  });

  test('Vorschläge je Lieferant mit Preis, Mindestmenge und Verpackungseinheit; Nachfüllen aus dem Lager; ohne Lieferant gesperrt', async () => {
    // der erste Lieferantenpreis macht den Lieferanten zum Hauptlieferanten (Lieferantenpreise) – hier bewusst keiner
    assert.equal((await admin.get(`/models/product/${B}`)).data.supplierId, s1);
    assert.equal((await admin.patch(`/models/product/${B}`, { supplierId: null })).status, 200);
    rB = await newRule({ productId: B, locationId: main, minQty: '50', maxQty: '200' });
    rC = await newRule({ productId: C, locationId: main, minQty: '100', maxQty: '1000', supplierId: s1 });
    rD = await newRule({ productId: D, locationId: main, minQty: '1', maxQty: '4' });
    await move(E, 300, inventory, main);
    rE = await newRule({ productId: E, locationId: wagen, minQty: '20', maxQty: '100', multiple: '25', sourceLocationId: main });
    assert.equal((await rule(rE.id)).qtyToOrder, '100.000');

    const r = await lagerist.get('/stock/replenish');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const mine = r.data.groups.filter((g) => g.lines.some((l) => [rA.id, rB.id, rC.id, rD.id, rE.id].includes(l.ruleId)));
    const byTitle = Object.fromEntries(mine.map((g) => [g.title.replace(/ – Lieferung an .*/, ''), g]));
    assert.deepEqual(mine.map((g) => g.kind), ['buy', 'buy', 'refill', 'buy'], 'Einkauf, dann Nachfüllen, Gesperrtes zuletzt');

    const n = byTitle['Elektro-Großhandel Nord KG'];
    assert.deepEqual(n.lines.map((l) => [l.product, l.code, l.qty, l.price, l.amount]), [
      ['MB Abzweigdose AP', 'N-4711', '100', '2.1000', 210],
      ['MB Kabelbinder 200 mm', 'N-KB200', '1000', '0.0700', 70],
    ]);
    assert.deepEqual(n.lines[0].hints, ['Mindestmenge des Lieferanten 100'], '85 bis zum Höchstbestand, der Lieferant liefert ab 100');
    assert.equal(n.total, 280);
    assert.equal(n.supplierId, s1);
    // ohne Lieferant am Produkt: der günstigste
    const s = byTitle['Installationsbedarf Süd GmbH'];
    assert.deepEqual(s.lines.map((l) => [l.product, l.code, l.qty, l.price, l.amount, l.hints]), [['MB Wago-Klemme 5-polig', 'S-0815', '200', '0.4500', 90, []]]);
    const refill = mine.find((g) => g.kind === 'refill');
    assert.match(refill.title, /^Fahrzeug MB 1 aus /);
    assert.deepEqual(refill.lines.map((l) => [l.product, l.qty, l.forecast]), [['MB NYM-J 3x1,5', '100', '0.000']]);
    const blocked = mine.find((g) => g.blocked);
    assert.equal(blocked.title, 'Ohne Lieferant');
    assert.deepEqual(blocked.lines.map((l) => l.product), ['MB Sondermuffe']);
    assert.deepEqual(r.data.can, { buy: false, refill: true }, 'Lager: nachfüllen ja, bestellen nein');
  });

  test('Anlegen: Bestellentwurf je Lieferant (eigener Entwurf wird ergänzt), Nachfüllung als Materialanforderung; Rechte', async () => {
    // das Lager darf nachfüllen, aber nicht bestellen
    let r = await lagerist.post('/stock/replenish', { lines: [{ ruleId: rA.id }] });
    assert.equal(r.status, 403);
    r = await einkauf.post('/stock/replenish', { lines: [{ ruleId: rD.id }] });
    assert.equal(r.status, 409);
    assert.match(r.data.message, /MB Sondermuffe: kein Lieferant/);

    r = await einkauf.post('/stock/replenish', { lines: [{ ruleId: rA.id }, { ruleId: rB.id, qty: '250' }] });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data.docs.map((d) => [d.model, d.lines]), [['purchase_order', 1], ['purchase_order', 1]]);
    assert.match(r.data.message, /^Angelegt bzw\. ergänzt: Bestellung BE-\d+ \(1 Position\), Bestellung BE-\d+ \(1 Position\)/);
    const poN = r.data.docs.find((d) => d.title.startsWith('Elektro-Großhandel Nord'));
    let lines = (await einkauf.get(`/models/purchase_order_line?f.orderId=${poN.id}`)).data.items;
    assert.deepEqual(lines.map((l) => [l.productId, l.quantity, l.unitPrice]), [[A, '100.000', '2.1000']]);
    const po = (await einkauf.get(`/models/purchase_order/${poN.id}`)).data;
    assert.deepEqual([po.state, po.partnerId, po.locationId, po.notes], ['draft', s1, main, 'Nachbestellung aus Meldebeständen']);
    assert.equal(lines[0].reorderRuleId, rA.id, 'die Position zeigt, aus welchem Meldebestand sie stammt');
    // Bestellentwürfe sind unterwegs: nicht mehr vorgeschlagen
    assert.deepEqual([(await rule(rA.id)).triggered, (await rule(rA.id)).qtyIncoming], [false, '100.000']);
    assert.equal((await rule(rB.id)).triggered, false);
    // derselbe Lieferant: der eigene Entwurf wird ergänzt
    r = await einkauf.post('/stock/replenish', { lines: [{ ruleId: rC.id }] });
    assert.deepEqual(r.data.docs.map((d) => d.id), [poN.id]);
    lines = (await einkauf.get(`/models/purchase_order_line?f.orderId=${poN.id}`)).data.items;
    assert.equal(lines.length, 2);
    // nicht erreicht und keine Menge: nichts zu bestellen
    r = await einkauf.post('/stock/replenish', { lines: [{ ruleId: rC.id }] });
    assert.equal(r.status, 409);
    assert.match(r.data.message, /Meldebestand ist nicht erreicht/);
    assert.equal((await einkauf.post('/stock/replenish', { lines: [{ ruleId: rA.id, qty: '-3' }] })).status, 400);

    // Nachfüllen: Materialanforderung vom Lager an das Fahrzeug
    r = await lagerist.post('/stock/replenish', { lines: [{ ruleId: rE.id }] });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const [req] = r.data.docs;
    assert.equal(req.model, 'material_request');
    const mr = (await lagerist.get(`/models/material_request/${req.id}`)).data;
    assert.deepEqual([mr.state, mr.name, mr.locationId, mr.sourceLocationId], ['draft', 'Nachfüllen Fahrzeug MB 1', wagen, main]);
    assert.deepEqual([(await rule(rE.id)).qtyIncoming, (await rule(rE.id)).triggered], ['100.000', false]);
  });

  test('Nachfüllung durchlaufen: anfordern, kommissionieren (Lager reserviert), ausgeben (Fahrzeug aufgefüllt)', async () => {
    const [req] = await sqlq(`SELECT r.id FROM material_requests r JOIN material_request_lines l ON l.request_id = r.id WHERE l.reorder_rule_id = $1`, [rE.id]);
    let r = await lagerist.post(`/models/material_request/${req.id}/actions/submit`, {});
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.record.state, 'approved', '100 m × 0,85 € unter der Freigabegrenze');
    const mainE = await newRule({ productId: E, locationId: main, minQty: '150', maxQty: '500' });
    assert.deepEqual([(await rule(mainE.id)).qtyForecast, (await rule(mainE.id)).triggered], ['300.000', false]);
    r = await lagerist.post(`/models/material_request/${req.id}/actions/procure`, {});
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /aus dem Lager kommissioniert/);
    let x = await rule(mainE.id);
    assert.deepEqual([x.qtyOnHand, x.qtyReserved, x.qtyForecast, x.triggered], ['300.000', '100.000', '200.000', false]);
    x = await rule(rE.id);
    assert.deepEqual([x.qtyOnHand, x.qtyIncoming, x.qtyForecast], ['0.000', '100.000', '100.000'], 'kommissioniert zählt einmal (als Nachfüllung)');
    r = await lagerist.post(`/models/material_request/${req.id}/actions/issue`, {});
    assert.equal(r.status, 200, JSON.stringify(r.data));
    x = await rule(rE.id);
    assert.deepEqual([x.qtyOnHand, x.qtyIncoming, x.qtyForecast, x.triggered], ['100.000', '0.000', '100.000', false]);
    x = await rule(mainE.id);
    assert.deepEqual([x.qtyOnHand, x.qtyReserved, x.qtyForecast], ['200.000', '0.000', '200.000']);
    // Monteur verbraucht 90 m auf der Baustelle → Fahrzeug unter 20 → 25er-Vielfache bis 100
    await move(E, 90, wagen, site);
    x = await rule(rE.id);
    assert.deepEqual([x.qtyForecast, x.triggered, x.qtyToOrder], ['10.000', true, '100.000']);
  });

  test('Wareneingang: Bestand steigt, unterwegs sinkt – keine doppelte Zählung', async () => {
    const [po] = await sqlq(`SELECT o.id FROM purchase_orders o JOIN purchase_order_lines l ON l.order_id = o.id WHERE l.reorder_rule_id = $1`, [rA.id]);
    for (const key of ['submit', 'send']) {
      const r = await einkauf.post(`/models/purchase_order/${po.id}/actions/${key}`, {});
      assert.equal(r.status, 200, `${key}: ${JSON.stringify(r.data)}`);
    }
    assert.equal((await rule(rA.id)).qtyIncoming, '100.000', 'bestellt');
    const r = await einkauf.post(`/models/purchase_order/${po.id}/actions/receive`, { mode: 'all' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const x = await rule(rA.id);
    assert.deepEqual([x.qtyOnHand, x.qtyIncoming, x.qtyForecast, x.triggered], ['115.000', '0.000', '115.000', false]);
  });

  test('Erinnerung: neu erreichte Meldebestände einmal melden; wieder aufgefüllt und erneut erreicht → wieder', async () => {
    const [u] = await sqlq(`SELECT id FROM users WHERE login = 'mb-lager@example.com'`);
    const count = async () => (await sqlq(`SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND title LIKE 'Meldebestand erreicht%'`, [u.id]))[0].n;
    const before = await count();
    const [first] = await sqlq(`SELECT reorder_notify() AS n`);
    assert.ok(first.n >= 2, 'D (ohne Lieferant) und E (Fahrzeug)');
    assert.equal(await count(), before + 1, 'eine Nachricht je Unternehmen');
    const [note] = await sqlq(`SELECT body, url FROM notifications WHERE user_id = $1 AND title LIKE 'Meldebestand erreicht%' ORDER BY id DESC LIMIT 1`, [u.id]);
    assert.match(note.body, /MB NYM-J 3x1,5 \(Fahrzeug MB 1\)/);
    assert.equal(note.url, '/lager/nachbestellen');
    assert.equal((await sqlq(`SELECT reorder_notify() AS n`))[0].n, 0, 'schon gemeldet');
    // auffüllen → Merker weg; wieder verbrauchen → neu melden
    await move(E, 90, inventory, wagen);
    assert.equal((await rule(rE.id)).triggered, false);
    assert.equal((await sqlq(`SELECT notified_on FROM stock_reorder_rules WHERE id = $1`, [rE.id]))[0].notified_on, null);
    await move(E, 90, wagen, site);
    assert.equal((await sqlq(`SELECT reorder_notify() AS n`))[0].n, 1);
  });

  test('Einzeln nachbestellen, Meldebestände eines Fahrzeugs übernehmen, archivieren statt löschen', async () => {
    let r = await admin.post(`/models/stock_reorder_rule/${rE.id}/actions/replenish`, { qty: '75' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.open.model, 'material_request');
    const lines = (await admin.get(`/models/material_request_line?f.requestId=${r.data.open.id}`)).data.items;
    assert.deepEqual(lines.map((l) => [l.productId, l.quantity]), [[E, '75.000']]);

    r = await admin.post(`/models/stock_location/${wagen2}/actions/copyReorderRules`, { fromLocationId: wagen });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /^1 Meldebestände übernommen/);
    const copied = (await admin.get(`/models/stock_reorder_rule?f.locationId=${wagen2}`)).data.items;
    assert.deepEqual(copied.map((x) => [x.productId, x.minQty, x.maxQty, x.multiple, x.sourceLocationId, x.triggered]), [[E, '20.000', '100.000', '25.000', main, true]]);
    r = await admin.post(`/models/stock_location/${wagen2}/actions/copyReorderRules`, { fromLocationId: wagen });
    assert.match(r.data.message, /^0 Meldebestände übernommen – 1 gab es hier schon/);

    // aus der Regel wurde bestellt: löschen geht nicht, archivieren schon – und sie fällt aus den Vorschlägen
    r = await admin.del(`/models/stock_reorder_rule/${rA.id}`);
    assert.equal(r.status, 409);
    assert.equal((await admin.del(`/models/stock_reorder_rule/${copied[0].id}`)).status, 204, 'noch nicht verwendet');
    assert.equal((await admin.patch(`/models/stock_reorder_rule/${rD.id}`, { active: false })).status, 200);
    const groups = (await admin.get('/stock/replenish')).data.groups;
    assert.ok(!groups.some((g) => g.lines.some((l) => l.ruleId === rD.id)));
    assert.equal((await admin.post('/stock/replenish', { lines: [{ ruleId: rD.id }] })).status, 404);
  });
});

describe('Datenschutz: Auskunft, Anonymisieren mit Aufbewahrungsfristen, Löschvorschläge, Protokoll', () => {
  let pgc, dana, danaTok, danaId, lagerist, uom, erika, bank, lead, ticket, order, inv, emp, empUser;
  const berlin = (d) => d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  const act = (model, id, key, body = {}) => admin.post(`/models/${model}/${id}/actions/${key}`, body);
  const sqlq = async (text, params = []) => (await pgc.query(text, params)).rows;
  // Phase bestimmt den Status (Datenbank); Abschlussdatum für alte Fälle zurückdatieren
  const loseLead = async (id, at) => {
    const [{ stage }] = await sqlq(`SELECT lead_stage_of('lost') AS stage`);
    const reason = (await admin.get('/models/lead_lost_reason?limit=1')).data.items[0].id;
    const r = await admin.patch(`/models/lead/${id}`, { stageId: stage, lostReasonId: reason });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    if (at) await sqlq(`UPDATE leads SET closed_at = $2 WHERE id = $1`, [id, at]);
  };
  const solveTicket = async (id, at) => {
    const [{ stage }] = await sqlq(`SELECT ticket_stage_of('solved') AS stage`);
    const r = await admin.patch(`/models/ticket/${id}`, { stageId: stage });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    if (at) await sqlq(`UPDATE tickets SET solved_at = $2 WHERE id = $1`, [id, at]);
  };
  const exportZip = async (body, tok = danaTok) => {
    const res = await fetch(`${BASE}/privacy/export`, { method: 'POST', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, headers: res.headers, buf: Buffer.from(await res.arrayBuffer()) };
  };

  before(async () => {
    pgc = new pg.Client(DB);
    await pgc.connect();
    uom = (await admin.get('/models/uom?limit=1')).data.items[0];
    // Briefbogen vollständig, damit Rechnungen buchbar sind (auch wenn dieser Teil allein läuft)
    await admin.patch('/models/company/1', { email: 'rechnung@test.example', phone: '0231 123', vatId: 'DE123456789', iban: 'DE89370400440532013000', street: 'Industriestr. 5', zip: '44147', city: 'Dortmund' });
    const role = (await admin.post('/models/role', { name: 'Datenschutz', permissions: ['privacy.manage'] })).data;
    const u = await admin.post('/models/user', { name: 'Dana Datenschutz', login: 'ds-dana@example.com', password: 'dana-ds-1', companyId: 1, roleIds: [role.id] });
    assert.equal(u.status, 201, JSON.stringify(u.data));
    danaId = u.data.id;
    const r = await call(null, 'POST', '/auth/login', { login: 'ds-dana@example.com', password: 'dana-ds-1' });
    danaTok = r.data.token;
    dana = as(danaTok);
    const lagerRole = (await admin.get('/models/role?limit=50')).data.items.find((x) => x.name === 'Lager');
    assert.equal((await admin.post('/models/user', { name: 'Leo Lager', login: 'ds-lager@example.com', password: 'lager-ds-1', companyId: 1, roleIds: [lagerRole.id] })).status, 201);
    lagerist = await login('ds-lager@example.com', 'lager-ds-1');

    erika = (await admin.post('/models/partner', { name: 'Erika Mustermann', isCompany: false, isCustomer: true, street: 'Heideweg 7', zip: '44139', city: 'Dortmund', email: 'Erika.M@privat.example', phone: '0231 4711' })).data;
    bank = (await admin.post('/models/partner_bank', { partnerId: erika.id, iban: 'DE89 3704 0044 0532 0130 00', accountHolder: 'Erika Mustermann' })).data;
    assert.equal((await admin.post(`/models/partner/${erika.id}/notes`, { text: 'Ruft lieber abends an' })).status, 201);
    await sqlq(`INSERT INTO attachments (model, record_id, name, mime_type, size, data) VALUES ('partner', $1, 'Ausweis.txt', 'text/plain', 5, 'Kopie'::bytea)`, [erika.id]);
    // Anfrage und Ticket ohne Kontakt, nur mit derselben Adresse (andere Schreibweise)
    lead = (await admin.post('/models/lead', { customerType: 'private', name: 'Wallbox Garage', contactName: 'Erika M.', email: 'erika.m@PRIVAT.example', phone: '0170 1' })).data;
    ticket = (await admin.post('/models/ticket', { name: 'Rückruf Zählerschrank', contactName: 'Erika M.', contactEmail: 'erika.m@privat.example', priority: '1', channel: 'phone' })).data;
    assert.ok(lead.id && ticket.id, JSON.stringify([lead, ticket]));
    // Angebot (verschickt, dann storniert) und eine gebuchte Rechnung
    order = (await admin.post('/models/sale_order', { partnerId: erika.id, name: 'Wallbox' })).data;
    await admin.post('/models/sale_order_line', { orderId: order.id, description: 'Wallbox 11 kW montiert', quantity: '1', uomId: uom.id, unitPrice: '1450', taxRate: '19' });
    inv = (await admin.post('/models/invoice', { partnerId: erika.id, invoiceDate: berlin(new Date()), paymentTermDays: 0 })).data;
    await admin.post('/models/invoice_line', { invoiceId: inv.id, description: 'Anfahrt und Prüfung', quantity: '1', uomId: uom.id, unitPrice: '100', taxRate: '19' });
    const posted = await act('invoice', inv.id, 'post');
    assert.equal(posted.status, 200, JSON.stringify(posted.data));
  });

  after(async () => {
    await pgc.end();
  });

  test('Nur mit dem Recht „privacy.manage“; Suche nach Name und E-Mail-Adresse', async () => {
    assert.equal((await lagerist.get('/privacy/search?q=Erika')).status, 403);
    assert.equal((await lagerist.get(`/privacy/subject/partner/${erika.id}`)).status, 403);
    assert.equal((await exportZip({ model: 'partner', id: erika.id }, (await call(null, 'POST', '/auth/login', { login: 'ds-lager@example.com', password: 'lager-ds-1' })).data.token)).status, 403);

    let r = await dana.get('/privacy/search?q=Mustermann');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data.items.filter((x) => x.model === 'partner').map((x) => x.id), [erika.id]);
    r = await dana.get('/privacy/search?q=ERIKA.M@privat.example');
    const found = r.data.items.map((x) => `${x.model}:${x.id}`);
    for (const k of [`partner:${erika.id}`, `lead:${lead.id}`, `ticket:${ticket.id}`]) assert.ok(found.includes(k), `${k} in ${found}`);
    assert.equal((await dana.get('/privacy/subject/order/1')).status, 400, 'nur Personen');
    // Feldrechte gelten nicht: Datenschutz sieht alles, auch ohne Leserecht an Kontakten
    assert.equal((await dana.get(`/models/partner/${erika.id}`)).status, 403);
  });

  test('Übersicht: Aufbewahrungsfrist, offene Vorgänge, wo Daten stehen', async () => {
    const r = await dana.get(`/privacy/subject/partner/${erika.id}`);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const s = r.data;
    assert.equal(s.label, 'Erika Mustermann');
    assert.match(s.ref, /^Kontakt K/);
    assert.match(s.open, /Rechnung RE-.* ist nicht bezahlt/);
    const year = Number(berlin(new Date()).slice(0, 4));
    assert.equal(s.retention.until, `${year + 8}-12-31`, '8 Jahre ab Jahresende (Buchungsbelege)');
    assert.equal(s.retention.running, true);
    const counts = Object.fromEntries(s.counts.map((c) => [c.title, c.count]));
    assert.equal(counts['Bankkonten'] ?? counts['Bankverbindungen'], 1, JSON.stringify(counts));
    assert.equal(counts['Rechnungen'], 1);
    assert.equal(counts['Aufträge'], 1);
    assert.equal(counts['Leads mit derselben E-Mail-Adresse'], 1);
    assert.equal(counts['Tickets mit derselben E-Mail-Adresse'], 1);
    assert.equal(s.files, 1);
    assert.equal(s.archive, 0, 'Angebot noch Entwurf, Rechnung hat ihr PDF');
  });

  test('Auskunft: ZIP mit HTML, JSON und Dateien; Protokoll ohne Namen', async () => {
    await act('sale_order', order.id, 'send');
    const res = await exportZip({ model: 'partner', id: erika.id, reason: 'Auskunftsersuchen per Brief' });
    assert.equal(res.status, 200, res.buf.toString().slice(0, 300));
    assert.equal(res.headers.get('content-type'), 'application/zip');
    assert.match(res.headers.get('content-disposition'), /Datenauskunft_Kontakt_K\d+_\d{4}-\d{2}-\d{2}\.zip/);
    const { unzipSync, strFromU8 } = createRequire(import.meta.url)('fflate');
    const files = unzipSync(new Uint8Array(res.buf));
    const names = Object.keys(files);
    assert.ok(names.includes('Datenauskunft.html') && names.includes('Datenauskunft.json'), names.join());
    assert.ok(names.some((n) => /^Dateien\/Stammdaten\/Erika Mustermann - Ausweis\.txt$/.test(n)), names.join());
    assert.ok(names.some((n) => /^Dateien\/Rechnungen\/RE-.* - Rechnung_RE-.*\.pdf$/.test(n)), names.join());
    const html = strFromU8(files['Datenauskunft.html']);
    for (const t of ['Auskunft über gespeicherte personenbezogene Daten', 'Erika Mustermann', 'Heideweg 7', 'DE89370400440532013000', 'Wallbox Garage', 'Rückruf Zählerschrank', 'Ruft lieber abends an'])
      assert.ok(html.includes(t) || html.includes(t.replace(/(.{4})/g, '$1 ').trim()), `HTML enthält ${t}`);
    assert.match(html, /bis 31\.12\.\d{4} aufbewahren/);
    const json = JSON.parse(strFromU8(files['Datenauskunft.json']));
    assert.equal(json.person.name, 'Erika Mustermann');
    assert.equal(json.person.email, 'erika.m@privat.example');
    const titles = json.abschnitte.map((a) => a.titel);
    for (const t of ['Rechnungen', 'Aufträge', 'Leads mit derselben E-Mail-Adresse', 'Tickets mit derselben E-Mail-Adresse']) assert.ok(titles.includes(t), titles.join());
    assert.ok(json.verlauf.some((v) => v.aktion === 'Notiz' && v.aenderungen === 'Ruft lieber abends an'));
    // nichts von Lieferantenkonditionen, keine Geheimnisse
    assert.ok(!html.includes('password') && !JSON.stringify(json).includes('passwordHash'));

    const [log] = (await dana.get('/privacy/log')).data.items;
    assert.equal(log.action, 'export');
    assert.match(log.label, /^Kontakt K\d+$/);
    assert.ok(!log.label.includes('Erika'), 'Protokoll ohne Namen');
    assert.equal(log.reason, 'Auskunftsersuchen per Brief');
    assert.match(log.details, /^\d+ Abschnitte, \d+ Datensätze, \d+ Dateien \(\d+ KB\)$/);
    assert.equal(log.userName, 'Dana Datenschutz');
  });

  test('Anonymisieren: erst ohne offene Vorgänge, in der Aufbewahrungsfrist nur ausdrücklich; Belege bleiben', async () => {
    const anon = (extra = {}) => dana.post('/privacy/anonymize', { items: [{ model: 'partner', id: erika.id }], reason: 'Löschantrag vom 01.12.', ...extra });
    assert.equal((await dana.post('/privacy/anonymize', { items: [{ model: 'partner', id: erika.id }], reason: '' })).status, 400, 'Grund nötig');
    let r = await anon();
    assert.equal(r.status, 409);
    assert.match(r.data.message, /offene Vorgänge – .*(Rechnung|Auftrag|Angebot)/);
    // Angebot storniert, Rechnung bezahlt, Lead verloren, Ticket gelöst
    assert.equal((await act('sale_order', order.id, 'cancel')).status, 200);
    const due = (await admin.get(`/models/invoice/${inv.id}`)).data.amountResidual;
    assert.equal((await act('invoice', inv.id, 'pay', { date: berlin(new Date()), amount: due, rest: 'open' })).data.record.state, 'paid');
    await loseLead(lead.id);
    await solveTicket(ticket.id);
    r = await anon();
    assert.equal(r.status, 409);
    assert.match(r.data.message, /Aufbewahrungsfrist bis 31\.12\.\d{4} \(Rechnung RE-.*\) – nur mit „trotz Aufbewahrungsfrist“/);

    r = await anon({ despiteRetention: true });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.results[0].message, /^Kontakt K\d+ anonymisiert – 1 Beleg als PDF archiviert$/);

    const p = (await admin.get(`/models/partner/${erika.id}`)).data;
    assert.match(p.name, /^Anonymisiert K\d+$/);
    assert.deepEqual([p.street, p.zip, p.city, p.email, p.phone, p.active], [null, null, null, null, null, false]);
    assert.ok(p.anonymizedAt);
    assert.equal((await sqlq(`SELECT count(*)::int AS n FROM partner_banks WHERE partner_id = $1`, [erika.id]))[0].n, 0);
    assert.equal((await sqlq(`SELECT count(*)::int AS n FROM messages WHERE model = 'partner' AND record_id = $1`, [erika.id]))[0].n, 0, 'Notizen weg');
    assert.equal((await sqlq(`SELECT count(*)::int AS n FROM attachments WHERE model = 'partner' AND record_id = $1`, [erika.id]))[0].n, 0, 'Dateien weg');
    const trail = await sqlq(`SELECT action, changes FROM audit_log WHERE model = 'partner' AND record_id = $1 AND changes IS NOT NULL`, [erika.id]);
    assert.deepEqual(trail, [{ action: 'action', changes: { action: 'Anonymisieren (Datenschutz)' } }], 'Verlauf ohne alte Werte, nur der Vermerk');
    const l = (await admin.get(`/models/lead/${lead.id}`)).data;
    assert.deepEqual([l.email, l.phone, l.contactName, !!l.anonymizedAt], [null, null, 'Anonymisiert', true]);
    const t = (await admin.get(`/models/ticket/${ticket.id}`)).data;
    assert.deepEqual([t.contactEmail, t.contactName, t.name, !!t.anonymizedAt], [null, 'Anonymisiert', `Anonymisiert ${ticket.number}`, true]);

    // Belege bleiben: Rechnung mit ihrem PDF (mit Anschrift), das Angebot als Archivkopie
    const invNow = (await admin.get(`/models/invoice/${inv.id}`)).data;
    assert.equal(invNow.state, 'paid');
    const [pdf] = await sqlq(`SELECT id, data FROM attachments WHERE model = 'invoice' AND record_id = $1 AND purpose = 'invoice_pdf'`, [inv.id]);
    assert.match(await pdfText(pdf.data), /Erika Mustermann/);
    const [arch] = await sqlq(`SELECT id, name, data FROM attachments WHERE model = 'sale_order' AND record_id = $1 AND purpose = 'archive'`, [order.id]);
    assert.match(arch.name, /^Archiv_.*\.pdf$/);
    const text = await pdfText(arch.data);
    assert.match(text, /Erika Mustermann/);
    assert.match(text, /Heideweg 7/);
    assert.equal((await admin.del(`/attachments/${arch.id}`)).status, 409, 'Archivkopie unveränderbar');

    // nicht wieder hervorholen, nicht neu verwenden; Rechnungen (z. B. Storno) bleiben möglich
    r = await admin.patch(`/models/partner/${erika.id}`, { active: true });
    assert.equal(r.status, 409, JSON.stringify(r.data));
    r = await admin.patch(`/models/partner/${erika.id}`, { name: 'Erika Mustermann' });
    assert.equal(r.status, 409);
    r = await admin.post('/models/sale_order', { partnerId: erika.id });
    assert.equal(r.status, 400);
    assert.match(r.data.message, /anonymisiert/);
    assert.equal((await anon({ despiteRetention: true })).status, 409, 'schon anonymisiert');

    const [log] = (await dana.get('/privacy/log')).data.items;
    assert.equal(log.action, 'anonymize');
    assert.equal(log.reason, 'Löschantrag vom 01.12.');
    assert.match(log.details, /^1 Beleg als PDF archiviert; trotz Aufbewahrungsfrist bis 31\.12\.\d{4}/);
    // die Auskunft danach zeigt nur noch die Belege
    const after = (await dana.get(`/privacy/subject/partner/${erika.id}`)).data;
    assert.ok(after.anonymizedAt);
    assert.equal(after.open, null);
  });

  test('Mitarbeiter: erst nach dem Austritt; Vorsorge gelöscht, Benutzerkonto gesperrt; das eigene nie', async () => {
    const u = await admin.post('/models/user', { name: 'Paul Personal', login: 'ds-paul@example.com', password: 'paul-ds-12', companyId: 1, roleIds: [] });
    empUser = u.data.id;
    emp = (await admin.post('/models/employee', { firstName: 'Paul', lastName: 'Personal', userId: empUser, entryDate: '2018-03-01', privateStreet: 'Ringstr.', privateHouseNumber: '3', birthday: '1980-05-05' })).data;
    assert.equal((await admin.post('/models/health_check', { employeeId: emp.id, kind: 'mandatory', checkType: 'noise', doneOn: '2025-01-15', nextDue: '2028-01-15' })).status, 201);
    const paul = await login('ds-paul@example.com', 'paul-ds-12');

    const items = [{ model: 'employee', id: emp.id }];
    let r = await dana.post('/privacy/anonymize', { items, reason: 'Austritt' });
    assert.equal(r.status, 409);
    assert.match(r.data.message, /noch beschäftigt/);
    assert.equal((await admin.patch(`/models/employee/${emp.id}`, { exitDate: '2026-01-31' })).status, 200);
    const s = (await dana.get(`/privacy/subject/employee/${emp.id}`)).data;
    assert.equal(s.retention.until, `${2026 + 6}-12-31`, 'Personalunterlagen 6 Jahre');
    assert.equal(s.userId, empUser);

    // Auskunft mit Privatdaten, Vorsorge und Benutzerkonto
    const res = await exportZip({ model: 'employee', id: emp.id });
    const { unzipSync, strFromU8 } = createRequire(import.meta.url)('fflate');
    const json = JSON.parse(strFromU8(unzipSync(new Uint8Array(res.buf))['Datenauskunft.json']));
    assert.equal(json.person.birthday, '1980-05-05');
    const titles = json.abschnitte.map((a) => a.titel);
    assert.ok(titles.includes('Benutzerkonto') && titles.includes('Vorsorge'), titles.join());
    assert.ok(!JSON.stringify(json.abschnitte.find((a) => a.titel === 'Benutzerkonto')).includes('passwordHash'));

    r = await dana.post('/privacy/anonymize', { items, reason: 'Austritt', despiteRetention: true });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const e = (await admin.get(`/models/employee/${emp.id}`)).data;
    assert.match(e.lastName, /^Anonymisiert /);
    assert.deepEqual([e.firstName, e.privateStreet, e.birthday, e.active], [null, null, null, false]);
    assert.equal((await sqlq(`SELECT count(*)::int AS n FROM health_checks WHERE employee_id = $1`, [emp.id]))[0].n, 0);
    // technische Werte (Urlaubskonto, Lohnabgleich) rechnet die Datenbank weiter; Namen nicht mehr
    await sqlq(`UPDATE employees SET vacation_days_left = 0, lodas_synced_at = now() WHERE id = $1`, [emp.id]);
    r = await admin.patch(`/models/employee/${emp.id}`, { firstName: 'Paul' });
    assert.equal(r.status, 409);
    assert.ok(r.data.fields?.firstName, JSON.stringify(r.data));
    const acc = (await sqlq(`SELECT login, password_hash, active FROM users WHERE id = $1`, [empUser]))[0];
    assert.deepEqual(acc, { login: `anonym-${empUser}`, password_hash: null, active: false });
    assert.equal((await paul.get('/auth/me')).status, 401, 'Sitzung beendet');
    // alte Anmeldung geht nicht mehr (401; 503, wenn ein früherer Test einen nicht erreichbaren LDAP-Dienst aktiv ließ)
    const relog = await call(null, 'POST', '/auth/login', { login: 'ds-paul@example.com', password: 'paul-ds-12' });
    assert.ok([401, 503].includes(relog.status) && !relog.data?.token, `Anmeldung ${relog.status}`);

    // das eigene Konto nicht
    const own = (await admin.post('/models/employee', { firstName: 'Dana', lastName: 'Datenschutz', userId: danaId, exitDate: '2026-01-31' })).data;
    r = await dana.post('/privacy/anonymize', { items: [{ model: 'employee', id: own.id }], reason: 'Test', despiteRetention: true });
    assert.equal(r.status, 409);
    assert.match(r.data.message, /eigene/);
  });

  test('Löschvorschläge nach Ablauf der Fristen, mehrere auf einmal, monatliche Erinnerung', async () => {
    const old = (await admin.post('/models/lead', { customerType: 'private', name: 'Alte Anfrage', contactName: 'Otto Alt', email: 'otto@alt.example' })).data;
    const open = (await admin.post('/models/lead', { customerType: 'private', name: 'Offene Anfrage', contactName: 'Olga Offen' })).data;
    const oldTicket = (await admin.post('/models/ticket', { name: 'Alte Frage', contactName: 'Otto Alt', contactEmail: 'otto@alt.example', priority: '1', channel: 'email' })).data;
    assert.ok(oldTicket.id, JSON.stringify(oldTicket));
    await loseLead(old.id, '2021-03-01');
    await solveTicket(oldTicket.id, '2021-03-01');
    const ex = (await admin.post('/models/employee', { firstName: 'Ewald', lastName: 'Ehemalig', entryDate: '2010-01-01', exitDate: '2018-06-30' })).data;

    const r = await dana.get('/privacy/due');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const keys = r.data.items.map((x) => `${x.model}:${x.id}`);
    for (const k of [`lead:${old.id}`, `ticket:${oldTicket.id}`, `employee:${ex.id}`]) assert.ok(keys.includes(k), `${k} in ${keys}`);
    assert.ok(!keys.includes(`lead:${open.id}`), 'offen');
    assert.ok(!keys.includes(`employee:${emp.id}`), 'schon anonymisiert');
    const exRow = r.data.items.find((x) => x.model === 'employee' && x.id === ex.id);
    assert.equal(exRow.until, '2024-12-31');

    const before = (await sqlq(`SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND topic = 'privacy'`, [danaId]))[0].n;
    assert.ok((await sqlq(`SELECT privacy_remind() AS n`))[0].n >= 3);
    const [note] = await sqlq(`SELECT title, body, url FROM notifications WHERE user_id = $1 AND topic = 'privacy' ORDER BY id DESC LIMIT 1`, [danaId]);
    assert.equal((await sqlq(`SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND topic = 'privacy'`, [danaId]))[0].n, before + 1);
    assert.match(note.title, /^Datenschutz: \d+ Personen zum Anonymisieren$/);
    assert.match(note.body, /ehemalige Mitarbeiter/);
    assert.equal(note.url, '/einstellungen/datenschutz');

    const bulk = await dana.post('/privacy/anonymize', {
      items: [{ model: 'lead', id: old.id }, { model: 'ticket', id: oldTicket.id }, { model: 'employee', id: ex.id }, { model: 'lead', id: open.id }],
      reason: 'Löschfristen abgelaufen',
    });
    assert.equal(bulk.status, 200, JSON.stringify(bulk.data));
    assert.equal(bulk.data.done, 3);
    assert.deepEqual(bulk.data.results.map((x) => x.ok), [true, true, true, false]);
    assert.match(bulk.data.results[3].message, /offen/);
    const keys2 = (await dana.get('/privacy/due')).data.items.map((x) => `${x.model}:${x.id}`);
    assert.ok(!keys2.includes(`lead:${old.id}`) && !keys2.includes(`employee:${ex.id}`));
    assert.equal((await admin.get(`/models/lead/${old.id}`)).data.name, `Anonymisiert ${old.number}`);
  });

  test('Einstellungen am Unternehmen: Fristen 1–30 Jahre, Hinweise in der Auskunft; Knopf „Datenschutz“ an der Person', async () => {
    let r = await admin.patch('/models/company/1', { retentionVouchersYears: 0 });
    assert.equal(r.status, 400);
    assert.ok(r.data.fields?.retentionVouchersYears, JSON.stringify(r.data));
    r = await admin.patch('/models/company/1', { privacyContact: 'Datenschutzbeauftragte: Frau Beispiel, datenschutz@test.example', privacyNotice: 'Zwecke: Vertragserfüllung (Art. 6 Abs. 1 lit. b DSGVO).' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const res = await exportZip({ model: 'lead', id: lead.id });
    const { unzipSync, strFromU8 } = createRequire(import.meta.url)('fflate');
    const html = strFromU8(unzipSync(new Uint8Array(res.buf))['Datenauskunft.html']);
    assert.match(html, /Frau Beispiel/);
    assert.match(html, /Vertragserfüllung/);
    await admin.patch('/models/company/1', { privacyContact: null, privacyNotice: null });

    // der Knopf führt zur Seite – nur mit dem Recht
    const meta = (await admin.get('/meta')).data;
    const partnerMeta = (meta.models ?? meta).find?.((m) => m.name === 'partner');
    if (partnerMeta) assert.ok(partnerMeta.actions.some((a) => a.key === 'privacy'));
    r = await act('partner', erika.id, 'privacy');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.url, `/einstellungen/datenschutz?model=partner&id=${erika.id}`);
  });
});

describe('Kalender-Abos (ICS): Mein Kalender, Kalender-Ansichten, Rechte beim Abruf', () => {
  let pgc, kimId, kimTok, kim, emp, role, project, task, closedTask, assignment, vehicle, maint, types, typeName, lead;
  const sqlq = async (text, params = []) => (await pgc.query(text, params)).rows;
  const ORIGIN = BASE.replace(/\/api$/, '');
  const day = (offset, wd) => {
    // Tag in `offset` Tagen, auf den nächsten gewünschten Wochentag (1 = Montag) geschoben
    const d = new Date(Date.now() + offset * 86400_000);
    if (wd !== undefined) while (d.getUTCDay() !== wd) d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10);
  };
  const plusDays = (s, n) => new Date(Date.parse(`${s}T12:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);
  const compact = (s) => s.replace(/-/g, '');
  const stamp = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const getIcs = async (path, headers = {}) => {
    const res = await fetch(ORIGIN + path, { headers });
    return { status: res.status, headers: res.headers, text: await res.text() };
  };
  const unfold = (t) => t.replace(/\r\n[ \t]/g, '');
  const events = (t) =>
    unfold(t)
      .split('BEGIN:VEVENT')
      .slice(1)
      .map((b) =>
        Object.fromEntries(
          b
            .split('\r\n')
            .filter((l) => l && !l.startsWith('END:'))
            .map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1)]),
        ),
      );
  const byUid = (t, prefix) => events(t).find((e) => e.UID.startsWith(prefix));

  before(async () => {
    pgc = new pg.Client(DB);
    await pgc.connect();
    // eigene Rolle mit den Rechten eines Monteurs (wird im Test geändert)
    const monteur = (await admin.get('/models/role?limit=100')).data.items.find((r) => r.name === 'Monteur');
    role = (await admin.post('/models/role', { name: 'Kalender Monteur', permissions: monteur.permissions })).data;
    const u = await admin.post('/models/user', { name: 'Kim Kalender', login: 'kim.ics@example.com', password: 'kim-ics-1234', companyId: 1, roleIds: [role.id] });
    assert.equal(u.status, 201, JSON.stringify(u.data));
    kimId = u.data.id;
    kimTok = (await call(null, 'POST', '/auth/login', { login: 'kim.ics@example.com', password: 'kim-ics-1234' })).data.token;
    kim = as(kimTok);
    emp = (await admin.post('/models/employee', { firstName: 'Kim', lastName: 'Kalender', weeklyHours: '40', userId: kimId, entryDate: '2020-01-01' })).data;
    assert.ok(emp.id, JSON.stringify(emp));

    project = (await admin.post('/models/project', { name: 'Kanal Ringstraße', code: 'KR-ICS' })).data;
    const stages = (await admin.get('/models/task_stage?limit=50')).data.items;
    task = (await admin.post('/models/task', {
      name: 'Hausanschluss 12', projectId: project.id, deadline: day(10), priority: '1', assigneeIds: [emp.id],
      siteStreet: 'Ringstraße 12', siteZip: '44135', siteCity: 'Dortmund',
    })).data;
    closedTask = (await admin.post('/models/task', { name: 'Schon erledigt', projectId: project.id, deadline: day(11), assigneeIds: [emp.id], stageId: stages.find((s) => s.closed).id })).data;
    assert.ok(task.id && closedTask.id, JSON.stringify([task, closedTask]));

    const start = new Date(Date.now() + 2 * 86400_000);
    start.setUTCHours(6, 0, 0, 0);
    const note = 'Schlüssel bei Fa. Meier; Tor 3,\nBagger ab 7 Uhr – Leitungsauskunft für Gas, Wasser, Strom und Telekom liegt im Bauwagen, bitte vor Beginn prüfen';
    assignment = (await admin.post('/models/assignment', {
      employeeId: emp.id, start: start.toISOString(), end: new Date(start.getTime() + 8.5 * 3600_000).toISOString(),
      projectId: project.id, taskId: task.id, label: 'Kolonne 2', note,
    })).data;
    assert.ok(assignment.id, JSON.stringify(assignment));

    types = Object.fromEntries((await admin.get('/models/leave_type?limit=50')).data.items.map((t) => [t.kind, t]));
    typeName = types.vacation.name;
    const week = day(35, 1);
    const requested = await admin.post('/models/leave', { employeeId: emp.id, typeId: types.vacation.id, dateFrom: week, dateTo: plusDays(week, 4) });
    assert.equal(requested.status, 201, JSON.stringify(requested.data));
    const half = (await admin.post('/models/leave', { employeeId: emp.id, typeId: types.vacation.id, dateFrom: day(49, 2), dateTo: day(49, 2), dayPart: 'am' })).data;
    assert.equal((await admin.post(`/models/leave/${half.id}/actions/approve`, {})).status, 200);
    const rejected = (await admin.post('/models/leave', { employeeId: emp.id, typeId: types.vacation.id, dateFrom: day(63, 3), dateTo: day(63, 3) })).data;
    assert.equal((await admin.post(`/models/leave/${rejected.id}/actions/reject`, { reason: 'Urlaubssperre' })).status, 200);

    vehicle = (await admin.post('/models/vehicle', { name: 'Caddy Kalender', type: 'van', licensePlate: 'do-ic 5', driverId: emp.id })).data;
    maint = (await admin.post('/models/vehicle_maintenance', { name: 'HU/AU Caddy', vehicleId: vehicle.id, maintenanceType: 'hu', plannedDate: day(20) })).data;
    assert.ok(maint.id, JSON.stringify(maint));

    const visit = new Date(Date.now() + 3 * 86400_000);
    visit.setUTCHours(8, 0, 0, 0);
    lead = (await admin.post('/models/lead', {
      customerType: 'private', name: 'Wärmepumpe Becker', userId: 1, siteVisitAt: visit.toISOString(),
      street: 'Am Hang 2', zip: '44141', city: 'Dortmund', contactName: 'Herr Becker', phone: '0231 555',
    })).data;
    assert.ok(lead.id, JSON.stringify(lead));
  });

  after(async () => {
    await admin.patch('/models/company/1', { calendarFeeds: true });
    await pgc.end();
  });

  test('Mein Kalender: Quellen je Recht, Einsätze, Abwesenheiten, Fristen und Fahrzeugtermine im ICS-Format', async () => {
    assert.equal((await call(null, 'GET', '/calendar/feeds')).status, 401);
    let r = await kim.get('/calendar/feeds');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.allowed, true);
    const why = Object.fromEntries(r.data.sources.map((s) => [s.key, s.unavailable]));
    assert.deepEqual(why, {
      assignments: null, leave: null, tasks: null, visits: 'keine Berechtigung', trainings: null,
      findings: 'keine Berechtigung', service: 'keine Berechtigung', equipment: null, fleet: null, holidays: null,
    });
    // ohne Angabe: alle verfügbaren, die standardmäßig angehakt sind (Feiertage nicht)
    r = await kim.post('/calendar/feeds', { kind: 'personal' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const feed = r.data;
    assert.deepEqual(feed.sources, ['assignments', 'leave', 'tasks', 'trainings', 'equipment', 'fleet']);
    assert.match(feed.path, /^\/api\/calendar\/feed\/[A-Za-z0-9_-]{32}\.ics$/);
    assert.equal(feed.name, 'Mein Kalender');
    assert.equal((await kim.post('/calendar/feeds', { kind: 'personal', sources: ['unbekannt'] })).status, 400);
    assert.equal((await kim.post('/calendar/feeds', { kind: 'personal', sources: [] })).status, 400);

    const res = await getIcs(feed.path, { 'user-agent': 'Microsoft Outlook 16.0' });
    assert.equal(res.status, 200, res.text);
    assert.match(res.headers.get('content-type'), /^text\/calendar; charset=utf-8/);
    assert.match(res.headers.get('cache-control'), /private/);
    const t = res.text;
    // RFC 5545: CRLF, höchstens 75 Byte je Zeile, gefaltete Fortsetzungen
    assert.ok(t.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n') && t.endsWith('END:VCALENDAR\r\n'));
    assert.ok(!/[^\r]\n/.test(t), 'nur CRLF');
    assert.ok(t.split('\r\n').every((l) => Buffer.byteLength(l) <= 75), 'Zeilen gefaltet');
    assert.match(unfold(t), /X-WR-CALNAME:Kraken: Mein Kalender \(Kim Kalender\)/);

    const a = byUid(t, `assignment-${assignment.id}-f${feed.id}@kraken.test`);
    assert.ok(a, unfold(t));
    assert.equal(a.SUMMARY, 'Kolonne 2 – KR-ICS Kanal Ringstraße – Hausanschluss 12');
    assert.equal(a.DTSTART, stamp(new Date(assignment.start)));
    assert.equal(a.DTEND, stamp(new Date(assignment.end)));
    assert.equal(a.LOCATION, 'Ringstraße 12\\, 44135 Dortmund');
    assert.match(a.DESCRIPTION, /^Projekt: KR-ICS Kanal Ringstraße\\nAufgabe: \S+ Hausanschluss 12\\nEinsatz: \S+\\n\\nSchlüssel bei Fa\. Meier\\; Tor 3\\,\\nBagger ab 7 Uhr/);
    assert.equal(a.URL, `https://kraken.test/heute?d=${new Date(assignment.start).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' })}`);
    assert.equal(a.TRANSP, 'OPAQUE');

    const leaves = events(t).filter((e) => e.UID.startsWith('leave-'));
    assert.equal(leaves.length, 2, 'abgelehnte fehlt');
    const week = day(35, 1);
    const req = leaves.find((e) => e['DTSTART;VALUE=DATE'] === compact(week));
    assert.deepEqual([req.SUMMARY, req.STATUS, req['DTEND;VALUE=DATE']], [`${typeName} – beantragt`, 'TENTATIVE', compact(plusDays(week, 5))]);
    const half = leaves.find((e) => e !== req);
    assert.deepEqual([half.SUMMARY, half.STATUS], [`${typeName} (vormittags)`, 'CONFIRMED']);

    const tk = byUid(t, `task-${task.id}-`);
    assert.deepEqual([tk.SUMMARY, tk['DTSTART;VALUE=DATE'], tk.TRANSP], [`Frist: ${task.number} Hausanschluss 12 (dringend)`, compact(day(10)), 'TRANSPARENT']);
    assert.ok(!byUid(t, `task-${closedTask.id}-`), 'erledigte Aufgabe fehlt');
    const m = byUid(t, `vehicle_maintenance-${maint.id}-`);
    assert.equal(m.SUMMARY, 'DO-IC 5: HU/AU Caddy');
    assert.ok(!t.includes('Wärmepumpe'), 'Vor-Ort-Termine nur mit Recht am Vertrieb');

    // zuletzt abgerufen (mit Programm), Abruf ohne Endung, unveränderter Inhalt → 304
    r = await kim.get('/calendar/feeds');
    assert.deepEqual([r.data.feeds[0].lastClient, !!r.data.feeds[0].lastUsedAt], ['Microsoft Outlook 16.0', true]);
    assert.equal((await getIcs(feed.path.replace(/\.ics$/, ''))).status, 200);
    // gleicher Inhalt bei jedem Abruf (DTSTAMP = letzte Änderung) → gleiches ETag, der Server antwortet mit 304
    // (fetch selbst schickt bei If-None-Match „Cache-Control: no-cache“ mit, deshalb hier nur der Vergleich)
    assert.equal((await getIcs(feed.path)).headers.get('etag'), res.headers.get('etag'));
    assert.equal((await getIcs('/api/calendar/feed/' + 'x'.repeat(32) + '.ics')).status, 404);
    assert.equal((await getIcs('/api/calendar/feed/kurz.ics')).status, 404);

    // Vorschau: nur die eigenen Abos
    r = await kim.get(`/calendar/feeds/${feed.id}/preview`);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.ok(r.data.events.some((e) => e.summary.startsWith('Kolonne 2')));
    assert.equal((await admin.get(`/calendar/feeds/${feed.id}/preview`)).status, 404);
    assert.equal((await admin.del(`/calendar/feeds/${feed.id}`)).status, 404);
  });

  test('Ohne Einzelheiten; Rechte, Sperre und Unternehmens-Schalter gelten bei jedem Abruf; neue Adresse, löschen', async () => {
    const feed = (await kim.get('/calendar/feeds')).data.feeds.find((f) => f.kind === 'personal');
    let r = await kim.patch(`/calendar/feeds/${feed.id}`, { details: false, name: 'Arbeit' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    let t = (await getIcs(feed.path)).text;
    const a = byUid(t, `assignment-${assignment.id}-`);
    assert.deepEqual([a.SUMMARY, a.LOCATION, a.DESCRIPTION], ['Einsatz', undefined, undefined]);
    assert.ok(events(t).filter((e) => e.UID.startsWith('leave-')).every((e) => /^Abwesend/.test(e.SUMMARY)));
    assert.ok(!t.includes('Hausanschluss') && !t.includes('DO-IC'), 'keine Namen, Orte, Kennzeichen');
    assert.match(unfold(t), /X-WR-CALNAME:Kraken: Arbeit \(Kim Kalender\)/);
    await kim.patch(`/calendar/feeds/${feed.id}`, { details: true });

    // Recht weg → Quelle fehlt beim nächsten Abruf; Recht zurück → wieder da
    const perms = role.permissions;
    assert.equal((await admin.patch(`/models/role/${role.id}`, { permissions: perms.filter((p) => p !== 'leave.self') })).status, 200);
    t = (await getIcs(feed.path)).text;
    assert.ok(!events(t).some((e) => e.UID.startsWith('leave-')), 'ohne Recht keine Abwesenheiten');
    assert.ok(byUid(t, `assignment-${assignment.id}-`));
    await admin.patch(`/models/role/${role.id}`, { permissions: perms });
    assert.ok(events((await getIcs(feed.path)).text).some((e) => e.UID.startsWith('leave-')));

    // Unternehmen schaltet Abos aus
    assert.equal((await admin.patch('/models/company/1', { calendarFeeds: false })).status, 200);
    assert.equal((await getIcs(feed.path)).status, 403);
    assert.equal((await kim.post('/calendar/feeds', { kind: 'personal' })).status, 403);
    assert.equal((await kim.get('/calendar/feeds')).data.allowed, false);
    await admin.patch('/models/company/1', { calendarFeeds: true });
    assert.equal((await getIcs(feed.path)).status, 200);

    // Benutzer gesperrt → nichts (Sperren beendet auch die Sitzungen: danach neu anmelden)
    await admin.patch(`/models/user/${kimId}`, { active: false });
    assert.equal((await getIcs(feed.path)).status, 404);
    await admin.patch(`/models/user/${kimId}`, { active: true });
    assert.equal((await getIcs(feed.path)).status, 200);
    kimTok = (await call(null, 'POST', '/auth/login', { login: 'kim.ics@example.com', password: 'kim-ics-1234' })).data.token;
    kim = as(kimTok);

    // neue Adresse: die alte gilt sofort nicht mehr
    r = await kim.post(`/calendar/feeds/${feed.id}/renew`, {});
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.notEqual(r.data.path, feed.path);
    assert.equal((await getIcs(feed.path)).status, 404);
    assert.equal((await getIcs(r.data.path)).status, 200);

    // gespeichert ist nur der Hash und die verschlüsselte Adresse
    const [row] = await sqlq(`SELECT token_hash, token_enc FROM calendar_feeds WHERE id = $1`, [feed.id]);
    const token = r.data.path.match(/feed\/(.+)\.ics$/)[1];
    assert.ok(!row.token_hash.includes(token) && !row.token_enc.includes(token) && row.token_enc.startsWith('v1:'));

    r = await kim.del(`/calendar/feeds/${feed.id}`);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /gelöscht/);
    assert.equal((await getIcs(r.data.path ?? `/api/calendar/feed/${token}.ics`)).status, 404);
  });

  test('Kalender einer Ansicht: Filter der Ansicht, Rechte des Benutzers, abgelehnte ausgeblendet', async () => {
    // Abwesenheiten eines Mitarbeiters (Recht am Modell nötig – Kim hat nur „eigene Abwesenheiten“)
    assert.equal((await kim.post('/calendar/feeds', { kind: 'view', model: 'leave', filters: { employeeId: String(emp.id) } })).status, 403);
    assert.equal((await admin.post('/calendar/feeds', { kind: 'view', model: 'partner', filters: {} })).status, 400, 'ohne Kalender');
    assert.equal((await admin.post('/calendar/feeds', { kind: 'view', model: 'leave', filters: { gibtsNicht: '1' } })).status, 400);
    assert.equal((await admin.post('/calendar/feeds', { kind: 'view', model: 'leave', filters: { employeeId: 'abc' } })).status, 400);
    let r = await admin.post('/calendar/feeds', { kind: 'view', model: 'leave', filters: { employeeId: String(emp.id), dateFrom__gte: '2000-01-01' } });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.name, 'Abwesenheiten – Kim Kalender');
    assert.equal(r.data.filters, 'Mitarbeiter: Kim Kalender', 'Zeitraum bestimmt das Abo');
    let t = (await getIcs(r.data.path)).text;
    const leaves = events(t);
    assert.equal(leaves.length, 2, 'abgelehnte ausgeblendet');
    const req = leaves.find((e) => e['DTSTART;VALUE=DATE'] === compact(day(35, 1)));
    assert.equal(req.SUMMARY, `${typeName} – noch nicht genehmigt`);
    assert.match(req.DESCRIPTION, /Status: Beantragt/);
    assert.ok(!req.DESCRIPTION.includes('Kim'), 'gefilterter Mitarbeiter steht im Namen, nicht im Termin');

    // Einsätze: Kim darf lesen; ohne das Recht lehnt der Abruf ab
    r = await kim.post('/calendar/feeds', { kind: 'view', model: 'assignment', filters: { employeeId: String(emp.id), q: 'Kolonne' } });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.name, 'Einsätze – Kim Kalender · Suche: Kolonne');
    t = (await getIcs(r.data.path)).text;
    const a = byUid(t, `assignment-${assignment.id}-`);
    assert.equal(a.SUMMARY, 'Kanal Ringstraße');
    assert.equal(a.URL, `https://kraken.test/m/assignment/${assignment.id}`);
    const perms = role.permissions;
    await admin.patch(`/models/role/${role.id}`, { permissions: perms.filter((p) => p !== 'assignment.read') });
    const denied = await getIcs(r.data.path);
    assert.equal(denied.status, 403, denied.text);
    await admin.patch(`/models/role/${role.id}`, { permissions: perms });
    assert.equal((await getIcs(r.data.path)).status, 200);
  });

  test('Mein Kalender mit Vor-Ort-Terminen und Feiertagen; Verwaltung am Benutzer; Anonymisieren löscht die Abos', async () => {
    let r = await admin.post('/calendar/feeds', { kind: 'personal', sources: ['visits', 'holidays'] });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const t = (await getIcs(r.data.path)).text;
    const v = byUid(t, `lead-${lead.id}-`);
    assert.equal(v.SUMMARY, 'Vor-Ort-Termin: Wärmepumpe Becker');
    assert.equal(v.LOCATION, 'Am Hang 2\\, 44141 Dortmund');
    assert.equal(v.DESCRIPTION, 'Ansprechpartner: Herr Becker\\nTelefon: 0231 555');
    assert.equal(Date.parse(v.DTEND.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z')) - Date.parse(lead.siteVisitAt), 3600_000, '1 Stunde');
    assert.ok(events(t).some((e) => e.SUMMARY === 'Neujahr' && e.TRANSP === 'TRANSPARENT'));

    // Administrator: Abos am Benutzer sehen (ohne Schlüssel) und sperren
    const mine = await kim.post('/calendar/feeds', { kind: 'personal' });
    const list = (await admin.get(`/models/calendar_feed?f.userId=${kimId}`)).data.items;
    assert.ok(list.length >= 2, JSON.stringify(list));
    for (const f of list) assert.ok(!('tokenHash' in f) && !('tokenEnc' in f), JSON.stringify(f));
    assert.equal((await kim.post(`/models/user/${kimId}/actions/revokeCalendarFeeds`, {})).status, 403);
    r = await admin.post(`/models/user/${kimId}/actions/revokeCalendarFeeds`, {});
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.message, /Kalender-Abos gesperrt/);
    assert.equal((await getIcs(mine.data.path)).status, 404);
    assert.deepEqual((await kim.get('/calendar/feeds')).data.feeds, []);

    // Anonymisieren (Datenschutz) löscht die Abos des Benutzers
    await kim.post('/calendar/feeds', { kind: 'personal' });
    await sqlq(`SELECT privacy_anonymize_user($1, 1)`, [kimId]);
    assert.equal((await sqlq(`SELECT count(*)::int AS n FROM calendar_feeds WHERE user_id = $1`, [kimId]))[0].n, 0);
  });
});

describe('Prüfungen der Arbeitsmittel (DGUV V3): Fristen, Grenzwerte, Sperre, Defektmeldung, Erinnerungen, Protokolle', () => {
  let pgc, kind, kindVisual, drill, ladder, store, monteurTok, monteur, monteurEmp, pruefer, prueferId, today, adminName;
  const sqlq = async (text, params = []) => (await pgc.query(text, params)).rows;
  const months = async (d, n) => (await sqlq(`SELECT ($1::date + make_interval(months => $2))::date::text AS d`, [d, n]))[0].d;
  const days = async (n) => (await sqlq(`SELECT (kraken_local_day(now()) + $1::int)::text AS d`, [n]))[0].d;
  const get = async (id, who = admin) => (await who.get(`/models/equipment/${id}`)).data;
  const pdf = async (path, tok) => {
    const res = await fetch(BASE + path, { headers: { authorization: `Bearer ${tok}` } });
    return { status: res.status, type: res.headers.get('content-type'), head: Buffer.from(await res.arrayBuffer()).subarray(0, 5).toString() };
  };

  before(async () => {
    pgc = new pg.Client(DB);
    await pgc.connect();
    today = (await sqlq(`SELECT kraken_local_day(now())::text AS d`))[0].d;
    adminName = (await sqlq(`SELECT name FROM users WHERE id = 1`))[0].name;
    kind = (await admin.post('/models/equipment_kind', { name: 'Prüfling elektrisch', method: 'electrical', intervalMonths: 12, siteIntervalMonths: 6 })).data;
    kindVisual = (await admin.post('/models/equipment_kind', { name: 'Prüfling Leiter', method: 'visual', intervalMonths: 12 })).data;
    assert.ok(kind.id && kindVisual.id, JSON.stringify([kind, kindVisual]));

    const roles = (await admin.get('/models/role?limit=200')).data.items;
    const roleId = (n) => roles.find((r) => r.name === n).id;
    let u = await admin.post('/models/user', { name: 'Paul Prüfer', login: 'paul.pruefer@example.com', password: 'paul-pruef-1234', companyId: 1, roleIds: [roleId('Prüfer Arbeitsmittel')] });
    assert.equal(u.status, 201, JSON.stringify(u.data));
    prueferId = u.data.id;
    pruefer = as((await call(null, 'POST', '/auth/login', { login: 'paul.pruefer@example.com', password: 'paul-pruef-1234' })).data.token);
    u = await admin.post('/models/user', { name: 'Mona Montage', login: 'mona.montage@example.com', password: 'mona-mont-1234', companyId: 1, roleIds: [roleId('Monteur')] });
    assert.equal(u.status, 201, JSON.stringify(u.data));
    monteurEmp = (await admin.post('/models/employee', { firstName: 'Mona', lastName: 'Montage', weeklyHours: '40', userId: u.data.id, entryDate: '2020-01-01' })).data;
    monteurTok = (await call(null, 'POST', '/auth/login', { login: 'mona.montage@example.com', password: 'mona-mont-1234' })).data.token;
    monteur = as(monteurTok);
  });

  after(async () => {
    await pgc.end();
  });

  test('Vorgaben, Inventarnummer, Frist je Einsatzbereich, Fälligkeit ohne Prüfung und Zustand', async () => {
    const kinds = (await admin.get('/models/equipment_kind?limit=50')).data.items;
    const portable = kinds.find((k) => k.name === 'Ortsveränderliches elektrisches Gerät');
    assert.equal(portable.method, 'electrical');
    assert.deepEqual([portable.intervalMonths, portable.siteIntervalMonths], [6, 3]);
    assert.ok(kinds.some((k) => k.name === 'Feuerlöscher' && k.intervalMonths === 24), 'Feuerlöscher alle 2 Jahre');
    assert.ok(kinds.some((k) => k.method === 'rcd' && k.intervalMonths === 1), 'RCD monatlich');

    // ohne Prüfung und ohne Datum: Zustand unbekannt; Nummer aus dem Nummernkreis
    let r = await admin.post('/models/equipment', { name: 'Bohrhammer', kindId: kind.id, protectionClass: 'I', cableLengthM: '10' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    drill = r.data;
    assert.match(drill.number, /^BM-\d{5}$/);
    assert.equal(drill.displayName, `${drill.number} Bohrhammer`);
    assert.deepEqual([drill.useArea, drill.intervalEffective, drill.state, drill.nextDue, drill.blocked], ['site', 6, 'unknown', null, false]);

    // In Betrieb seit: erste Fälligkeit = Datum + Frist; Werkstatt = Frist der Geräteart, eigene Frist geht vor
    const since = await days(-30);
    r = await admin.patch(`/models/equipment/${drill.id}`, { inServiceOn: since });
    assert.equal(r.data.nextDue, await months(since, 6));
    assert.equal(r.data.state, 'ok');
    r = await admin.patch(`/models/equipment/${drill.id}`, { useArea: 'workshop' });
    assert.deepEqual([r.data.intervalEffective, r.data.nextDue], [12, await months(since, 12)]);
    r = await admin.patch(`/models/equipment/${drill.id}`, { intervalMonths: 9, useArea: 'site' });
    assert.deepEqual([r.data.intervalEffective, r.data.nextDue], [9, await months(since, 9)]);
    r = await admin.patch(`/models/equipment/${drill.id}`, { intervalMonths: null });
    assert.equal(r.data.intervalEffective, 6);

    // übernommene Fälligkeit aus der bisherigen Liste: bald fällig (30 Tage) bzw. überfällig = gesperrt
    r = await admin.patch(`/models/equipment/${drill.id}`, { firstDue: await days(20) });
    assert.deepEqual([r.data.state, r.data.blocked], ['due', false]);
    r = await admin.patch(`/models/equipment/${drill.id}`, { firstDue: await days(-1) });
    assert.deepEqual([r.data.state, r.data.blocked], ['overdue', true]);

    // eigene Inventarnummer übernehmen, doppelt nicht
    r = await admin.post('/models/equipment', { number: ' ALT-7 ', name: 'Leiter 3 m', kindId: kindVisual.id, useArea: 'workshop', inServiceOn: today });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    ladder = r.data;
    assert.equal(ladder.number, 'ALT-7');
    r = await admin.post('/models/equipment', { number: 'ALT-7', name: 'Noch eine Leiter', kindId: kindVisual.id });
    assert.equal(r.status, 409);
    assert.ok(r.data.fields?.number, JSON.stringify(r.data));
  });

  test('Prüfung erfassen: Pflichtangaben, Grenzwerte nach DIN EN 50699, nächste Fälligkeit, Sperre bei „nicht bestanden“', async () => {
    const base = { equipmentId: drill.id, testedOn: today, visualOk: true, functionOk: true };
    // gesperrt (überfällig): nicht ausgeben
    let r = await admin.patch(`/models/equipment/${drill.id}`, { employeeId: monteurEmp.id });
    assert.equal(r.status, 409, JSON.stringify(r.data));
    assert.match(r.data.message, /gesperrt \(Prüfung überfällig seit/);
    assert.ok(r.data.fields?.employeeId);

    assert.equal((await admin.post('/models/equipment_test', { ...base, testedOn: await days(1), result: 'passed' })).data.fields?.testedOn ? 1 : 0, 1, 'nicht in der Zukunft');
    r = await admin.post('/models/equipment_test', { ...base, visualOk: false, result: 'passed' });
    assert.equal(r.status, 400);
    assert.ok(r.data.fields?.result, JSON.stringify(r.data));
    r = await admin.post('/models/equipment_test', { ...base, result: 'failed' });
    assert.equal(r.status, 400);
    assert.ok(r.data.fields?.defects, JSON.stringify(r.data));

    // Schutzklasse I, 10 m Leitung: Schutzleiterwiderstand höchstens 0,4 Ω
    r = await admin.post('/models/equipment_test', { ...base, peResistance: '0.45', insulation: '250', peCurrent: '0.2', result: 'passed' });
    assert.equal(r.status, 400, JSON.stringify(r.data));
    assert.match(r.data.message, /Schutzleiterwiderstand 0,45 Ω > 0,4 Ω/);
    assert.ok(r.data.fields?.notes);

    r = await admin.post('/models/equipment_test', { ...base, peResistance: '0.35', insulation: '250', peCurrent: '0.2', instrument: 'Prüfgerät XY 701', result: 'passed' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const t1 = r.data;
    assert.match(t1.number, /^PP-\d{5}$/);
    assert.deepEqual([t1.testerName, t1.testerUserId, t1.testType, t1.method, t1.limitsOk, t1.limitNotes], [adminName, 1, 'repeat', 'electrical', true, null]);
    assert.equal(t1.nextDue, await months(today, 6), 'Baustelle: 6 Monate');
    let e = await get(drill.id);
    assert.deepEqual([e.lastTestOn, e.lastResult, e.nextDue, e.state, e.blocked], [today, 'passed', t1.nextDue, 'ok', false]);

    // andere Frist an der Geräteart: Fälligkeit ab letzter Prüfung neu
    assert.equal((await admin.patch(`/models/equipment_kind/${kind.id}`, { siteIntervalMonths: 4 })).status, 200);
    e = await get(drill.id);
    assert.deepEqual([e.intervalEffective, e.nextDue], [4, await months(today, 4)]);

    // nicht bestanden: gesperrt, keine Fälligkeit, nicht ausgeben
    r = await admin.post('/models/equipment_test', { ...base, insulation: '0.4', result: 'failed', defects: 'Gehäuse gerissen, Isolationswiderstand zu niedrig' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.deepEqual([r.data.limitsOk, r.data.limitNotes, r.data.nextDue], [false, 'Isolationswiderstand 0,4 MΩ < 1 MΩ', null]);
    e = await get(drill.id);
    assert.deepEqual([e.state, e.blocked, e.nextDue], ['failed', true, null]);
    assert.equal((await admin.patch(`/models/equipment/${drill.id}`, { vehicleId: null, location: 'Werkstatt, Regal 3' })).status, 200, 'Lagerort geht immer');
    assert.equal((await admin.patch(`/models/equipment/${drill.id}`, { employeeId: monteurEmp.id })).status, 409);

    // Prüfung nach Instandsetzung: wieder frei; Prüfung gehört fest zum Arbeitsmittel
    r = await admin.post('/models/equipment_test', { ...base, testType: 'repair', insulation: '50', result: 'passed', notes: 'Gehäuse getauscht' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal((await admin.patch(`/models/equipment_test/${r.data.id}`, { equipmentId: ladder.id })).status, 400);
    e = await get(drill.id);
    assert.deepEqual([e.state, e.blocked], ['ok', false]);
    r = await admin.patch(`/models/equipment/${drill.id}`, { employeeId: monteurEmp.id });
    assert.equal(r.status, 200, JSON.stringify(r.data));

    // Sicht- und Funktionsprüfung (Leiter): keine Grenzwerte
    r = await admin.post('/models/equipment_test', { equipmentId: ladder.id, testedOn: today, visualOk: true, functionOk: true, peResistance: '5', result: 'passed', testerName: 'Fa. Leiterprüf' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.deepEqual([r.data.testerName, r.data.testerUserId, r.data.limitsOk, r.data.nextDue], ['Fa. Leiterprüf', null, null, await months(today, 12)]);

    // Schutzklasse II: Isolationswiderstand mindestens 2 MΩ, Berührungsstrom höchstens 0,5 mA
    const grinder = (await admin.post('/models/equipment', { name: 'Winkelschleifer', kindId: kind.id, protectionClass: 'II', inServiceOn: today })).data;
    r = await admin.post('/models/equipment_test', { equipmentId: grinder.id, testedOn: today, insulation: '1.5', touchCurrent: '0.7', result: 'passed', notes: 'Nachmessung folgt' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.limitNotes, 'Isolationswiderstand 1,5 MΩ < 2 MΩ; Berührungsstrom 0,7 mA > 0,5 mA');
  });

  test('Monteure sehen nur ihre Arbeitsmittel und melden Defekte; Prüfer erfassen, Erinnerungen, Etiketten und Protokolle', async () => {
    store = (await admin.post('/models/equipment', { name: 'Kabeltrommel 25 m', kindId: kind.id, protectionClass: 'I', cableLengthM: '25', inServiceOn: today })).data;
    // Monteur: nur das, was er hat
    let r = await monteur.get('/models/equipment?limit=100');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data.items.map((i) => i.id), [drill.id]);
    assert.equal((await monteur.get(`/models/equipment/${store.id}`)).status, 404);
    assert.equal((await monteur.get(`/models/equipment_test?f.equipmentId=${drill.id}`)).data.items.length, 3);
    assert.equal((await monteur.post('/models/equipment_test', { equipmentId: drill.id, testedOn: today, result: 'passed' })).status, 403);
    assert.equal((await monteur.patch(`/models/equipment/${drill.id}`, { location: 'x' })).status, 403);

    // Defekt melden: gesperrt, Prüfer benachrichtigt
    await sqlq(`DELETE FROM notifications WHERE topic = 'safety'`);
    r = await monteur.post(`/models/equipment/${drill.id}/actions/reportDefect`, { note: 'Stecker wackelt' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    let e = await get(drill.id);
    assert.deepEqual([e.state, e.blocked, e.defectNote], ['defect', true, 'Stecker wackelt']);
    const note = await sqlq(`SELECT title, body FROM notifications WHERE user_id = $1 AND topic = 'safety'`, [prueferId]);
    assert.deepEqual(note, [{ title: `Defekt gemeldet: Bohrhammer (${drill.number})`, body: 'Stecker wackelt\n– Mona Montage' }]);
    assert.equal((await monteur.post(`/models/equipment/${drill.id}/actions/reportDefect`, { note: 'nochmal' })).status, 409, 'schon gemeldet');

    // Prüfer: Übersicht, Suchen per Scanner, Erfassungsdaten mit Grenzwerten
    r = await pruefer.get('/equipment/overview');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.ok(r.data.counts.defect >= 1 && r.data.can.test, JSON.stringify(r.data));
    r = await pruefer.get(`/equipment/find?code=${encodeURIComponent(drill.number.toLowerCase())}`);
    assert.equal(r.data.id, drill.id);
    assert.equal((await pruefer.get('/equipment/find?code=GIBTS-NICHT')).status, 404);
    r = await pruefer.get(`/equipment/${store.id}/entry`);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data.limits, { peResistanceMax: 0.6, insulationMin: 1, peCurrentMax: 3.5, touchCurrentMax: 0.5 }, '25 m Leitung: 0,3 + 3 × 0,1 Ω');
    assert.equal(r.data.kind.method, 'electrical');
    assert.equal(r.data.defaults.testerName, 'Paul Prüfer');
    assert.equal((await monteur.get(`/equipment/${store.id}/entry`)).status, 404);

    // bestandene Prüfung nach der Meldung hebt den Defekt auf
    r = await pruefer.post('/models/equipment_test', { equipmentId: drill.id, testedOn: today, testType: 'repair', visualOk: true, functionOk: true, peResistance: '0.1', instrument: 'Prüfgerät XY 701', result: 'passed' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.testerUserId, prueferId);
    e = await get(drill.id);
    assert.deepEqual([e.state, e.defectReportedAt, e.defectNote], ['ok', null, null]);
    assert.equal((await pruefer.get(`/equipment/${drill.id}/entry`)).data.defaults.instrument, 'Prüfgerät XY 701');

    // Erinnerungen: an den, der es hat (einmal je Stufe), und an die Prüfer (Übersicht)
    const soon = (await admin.post('/models/equipment', { name: 'Akkuschrauber Ladegerät', kindId: kind.id, employeeId: monteurEmp.id, firstDue: await days(10) })).data;
    assert.equal(soon.state, 'due');
    await sqlq(`DELETE FROM notifications WHERE topic = 'safety'`);
    await sqlq(`DELETE FROM equipment_reminders`);
    await sqlq(`SELECT equipment_remind()`);
    const monaId = (await sqlq(`SELECT user_id FROM employees WHERE id = $1`, [monteurEmp.id]))[0].user_id;
    let mine = await sqlq(`SELECT title, body FROM notifications WHERE user_id = $1 AND topic = 'safety'`, [monaId]);
    assert.deepEqual(mine.map((n) => n.title), [`Prüfung fällig: Akkuschrauber Ladegerät (${soon.number})`]);
    const summary = await sqlq(`SELECT title, url FROM notifications WHERE user_id = $1 AND topic = 'safety'`, [prueferId]);
    assert.equal(summary.length, 1, JSON.stringify(summary));
    assert.match(summary[0].title, /^Prüfungen der Arbeitsmittel: \d+ überfällig, \d+ bald fällig$/);
    assert.equal(summary[0].url, '/pruefungen');
    const sent = async () => (await sqlq(`SELECT count(*)::int AS n FROM notifications WHERE topic = 'safety'`))[0].n;
    const before = await sent();
    await sqlq(`SELECT equipment_remind()`);
    assert.equal(await sent(), before, 'nichts doppelt');
    // überfällig: neue Stufe, neue Nachricht
    await sqlq(`UPDATE equipment SET first_due = kraken_local_day(now()) - 1 WHERE id = $1`, [soon.id]);
    await sqlq(`SELECT equipment_remind()`);
    mine = await sqlq(`SELECT title, body FROM notifications WHERE user_id = $1 AND topic = 'safety' ORDER BY id`, [monaId]);
    assert.equal(mine[1].title, `Gesperrt: Akkuschrauber Ladegerät (${soon.number})`);
    assert.match(mine[1].body, /nicht mehr benutzen/);

    // Fehlerquote der Wiederholungsprüfungen (12 Monate)
    const k = (await admin.get(`/models/equipment_kind/${kind.id}`)).data;
    assert.deepEqual([k.tests12m, k.failed12m, k.errorRate], [3, 1, '33.3']);

    // Kalender-Abo: Prüftermine der eigenen Arbeitsmittel
    r = await monteur.post('/calendar/feeds', { kind: 'personal', sources: ['equipment'] });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const ics = await (await fetch(BASE.replace(/\/api$/, '') + r.data.path)).text();
    assert.match(ics.replace(/\r\n[ \t]/g, ''), new RegExp(`SUMMARY:Prüfung fällig: Bohrhammer \\(${drill.number}\\)`));

    // Etiketten und PDFs
    let f = await pdf(`/equipment/labels?ids=${drill.id},${store.id}`, monteurTok);
    assert.deepEqual([f.status, f.type, f.head], [200, 'application/pdf', '%PDF-']);
    const tests = (await admin.get(`/models/equipment_test?f.equipmentId=${drill.id}&limit=10`)).data.items;
    f = await pdf(`/models/equipment_test/${tests[0].id}/pdf`, monteurTok);
    assert.deepEqual([f.status, f.head], [200, '%PDF-']);
    f = await pdf(`/models/equipment/${drill.id}/pdf`, monteurTok);
    assert.deepEqual([f.status, f.head], [200, '%PDF-']);
    r = await admin.post(`/models/equipment/${store.id}/actions/labels`, { count: 3, skip: 1 });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.ok(r.data.download);

    // Aussondern: archiviert, nicht mehr bei jemandem, Protokolle bleiben
    r = await admin.post(`/models/equipment/${drill.id}/actions/retire`, { reason: 'Motor defekt, wirtschaftlich nicht reparabel' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    e = await get(drill.id);
    assert.deepEqual([e.active, e.state, e.employeeId, e.retiredOn, e.retiredReason], [false, 'retired', null, today, 'Motor defekt, wirtschaftlich nicht reparabel']);
    assert.equal((await admin.get(`/models/equipment_test?f.equipmentId=${drill.id}&limit=10`)).data.items.length, 4);
    assert.equal((await admin.del(`/models/equipment/${drill.id}`)).status, 409, 'mit Prüfprotokollen nicht löschbar');
  });
});

describe('Preislisten und Textbausteine: Kundenpreise, Staffeln, Kategorien, Nachrechnen, Standardtexte, Platzhalter', () => {
  let pgc, tok, list, cable, sleeve, hour, top, sub, customer, order, ruleBase, ruleBulk, ruleCat;
  const sqlq = async (text, params = []) => (await pgc.query(text, params)).rows;
  const act = (model, id, key, body = {}) => admin.post(`/models/${model}/${id}/actions/${key}`, body);
  const line = async (id) => (await admin.get(`/models/sale_order_line/${id}`)).data;
  const pdfOf = async (path) => pdfText(Buffer.from(await (await fetch(BASE + path, { headers: { authorization: `Bearer ${tok}` } })).arrayBuffer()));

  before(async () => {
    pgc = new pg.Client(DB);
    await pgc.connect();
    tok = (await call(null, 'POST', '/auth/login', { login: 'admin@example.com', password: 'test-admin-1' })).data.token;
    const uoms = (await admin.get('/models/uom?limit=100')).data.items;
    const uom = (s) => (uoms.find((u) => u.symbol === s) ?? uoms[0]).id;
    top = (await admin.post('/models/product_category', { name: 'PL Elektromaterial' })).data;
    sub = (await admin.post('/models/product_category', { name: 'PL Kabel', parentId: top.id })).data;
    cable = (await admin.post('/models/product', { name: 'PL Kabel NYY-J 3x2,5', defaultCode: 'NYY325', categoryId: sub.id, uomId: uom('m'), salePrice: '3', costPrice: '1.5' })).data;
    sleeve = (await admin.post('/models/product', { name: 'PL Verbindungsmuffe', categoryId: top.id, uomId: uom('Stk'), salePrice: '20', costPrice: '10' })).data;
    hour = (await admin.post('/models/product', { name: 'PL Monteurstunde', type: 'service', uomId: uom('Std'), salePrice: '60' })).data;
    customer = (await admin.post('/models/partner', { name: 'PL Stadtwerke Musterstadt', isCustomer: true, isCompany: true, street: 'Am Werk 1', zip: '44137', city: 'Dortmund' })).data;
    // Pflichtangaben zum Buchen einer Rechnung
    await admin.patch('/models/company/1', { email: 'rechnung@test.example', phone: '0231 123', vatId: 'DE123456789', iban: 'DE89370400440532013000', street: 'Industriestr. 5', zip: '44147', city: 'Dortmund' });
    assert.ok(top.id && sub.id && cable.id && sleeve.id && hour.id && customer.id, JSON.stringify([top, sub, cable, sleeve, hour, customer]));
  });

  after(async () => {
    await pgc.end();
  });

  test('Regeln prüfen, Preis je Produkt, Staffel und Kategorie, von Hand bleibt, Nachrechnen, Liste wechseln', async () => {
    let r = await admin.post('/models/price_list', { name: 'Rahmenvertrag Stadtwerke' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    list = r.data;
    assert.equal(list.showDiscount, true);
    const item = (body) => admin.post('/models/price_list_item', { priceListId: list.id, ...body });
    r = await item({ appliesTo: 'product', productId: cable.id, method: 'fixed', fixedPrice: '2.5' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    ruleBase = r.data;
    assert.equal(ruleBase.displayName, 'Rahmenvertrag Stadtwerke: NYY325 PL Kabel NYY-J 3x2,5 – 2,50 €');
    ruleBulk = (await item({ appliesTo: 'product', productId: cable.id, method: 'fixed', fixedPrice: '2.1', minQuantity: '500' })).data;
    assert.match(ruleBulk.displayName, /ab 500 m – 2,10 €$/);
    ruleCat = (await item({ appliesTo: 'category', categoryId: top.id, method: 'discount', percent: '10' })).data;
    assert.ok(ruleCat.id, JSON.stringify(ruleCat));
    // Aufschlag auf den Einkaufspreis gilt nur mit Einkaufspreis (die Monteurstunde hat keinen)
    assert.equal((await item({ appliesTo: 'all', method: 'markup', percent: '25' })).status, 201);

    // Prüfungen der Datenbank, mit Feld
    r = await item({ appliesTo: 'category', categoryId: top.id, method: 'fixed', fixedPrice: '5' });
    assert.deepEqual([r.status, Object.keys(r.data.fields ?? {})], [400, ['method']]);
    r = await item({ appliesTo: 'product', productId: sleeve.id, method: 'discount', percent: '120' });
    assert.deepEqual([r.status, Object.keys(r.data.fields ?? {})], [400, ['percent']]);
    r = await item({ appliesTo: 'product', method: 'fixed', fixedPrice: '1' });
    assert.deepEqual([r.status, Object.keys(r.data.fields ?? {})], [400, ['productId']]);
    r = await item({ appliesTo: 'product', productId: cable.id, method: 'fixed', fixedPrice: '2.4' });
    assert.equal(r.status, 409, 'zweite Regel für dasselbe Produkt ab derselben Menge');
    assert.deepEqual(Object.keys(r.data.fields ?? {}), ['minQuantity']);
    assert.match(r.data.message, /schon eine Regel/);
    // neuer Preis ab 2099: erst, wenn der bisherige endet (eine Regel ohne Datum gilt immer)
    assert.equal((await item({ appliesTo: 'product', productId: cable.id, method: 'fixed', fixedPrice: '2.4', validFrom: '2099-01-01' })).status, 409);
    assert.equal((await admin.patch(`/models/price_list_item/${ruleBase.id}`, { validTo: '2098-12-31' })).status, 200);
    assert.equal((await item({ appliesTo: 'product', productId: cable.id, method: 'fixed', fixedPrice: '2.4', validFrom: '2099-01-01' })).status, 201);

    // Kunde mit Preisliste → Auftrag übernimmt sie
    assert.equal((await admin.patch(`/models/partner/${customer.id}`, { priceListId: list.id })).status, 200);
    r = await admin.post('/models/sale_order', { partnerId: customer.id, name: 'Netzanschlüsse Nord' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    order = r.data;
    assert.equal(order.priceListId, list.id);

    // Produkt mit Festpreis, Staffel nach Menge
    r = await admin.post('/models/sale_order_line', { orderId: order.id, productId: cable.id, quantity: '100' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const l1 = r.data;
    assert.deepEqual([l1.unitPrice, l1.discount, l1.priceRuleId, l1.priceManual], ['2.50', '0.00', ruleBase.id, false]);
    assert.equal((await admin.patch(`/models/sale_order_line/${l1.id}`, { quantity: '600' })).status, 200);
    let l = await line(l1.id);
    assert.deepEqual([l.unitPrice, l.priceRuleId], ['2.10', ruleBulk.id], 'Staffel ab 500 m');
    await admin.patch(`/models/sale_order_line/${l1.id}`, { quantity: '200' });
    assert.equal((await line(l1.id)).unitPrice, '2.50');

    // Kategorie (über die übergeordnete): Rabatt ausgewiesen; ohne passende Regel: Verkaufspreis
    const l2 = (await admin.post('/models/sale_order_line', { orderId: order.id, productId: sleeve.id, quantity: '2' })).data;
    assert.deepEqual([l2.unitPrice, l2.discount, l2.priceRuleId, l2.subtotal], ['20.00', '10.00', ruleCat.id, '36.00']);
    const l3 = (await admin.post('/models/sale_order_line', { orderId: order.id, productId: hour.id, quantity: '8' })).data;
    assert.deepEqual([l3.unitPrice, l3.discount, l3.priceRuleId], ['60.00', '0.00', null]);
    // Produkt-Regel schlägt Kategorie-Regel, auch wenn das Kabel in einer Unterkategorie liegt
    const [fn] = await sqlq(`SELECT rule_id, unit_price::text, discount::text FROM price_list_price($1, $2, 100, current_date)`, [list.id, cable.id]);
    assert.deepEqual(fn, { rule_id: ruleBase.id, unit_price: '2.50', discount: '0' });

    // von Hand: Preis bleibt, auch bei neuer Menge
    await admin.patch(`/models/sale_order_line/${l1.id}`, { unitPrice: '2.3' });
    l = await line(l1.id);
    assert.deepEqual([l.unitPrice, l.priceManual, l.priceRuleId], ['2.30', true, null]);
    await admin.patch(`/models/sale_order_line/${l1.id}`, { quantity: '1000' });
    assert.equal((await line(l1.id)).unitPrice, '2.30');

    // Nachrechnen: ohne „alle“ bleibt der Preis von Hand, mit „alle“ gilt wieder die Staffel
    r = await act('sale_order', order.id, 'reprice', {});
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.message, 'Alle Preise stimmen schon');
    r = await act('sale_order', order.id, 'reprice', { all: true });
    assert.equal(r.data.message, '1 Position neu berechnet');
    l = await line(l1.id);
    assert.deepEqual([l.unitPrice, l.priceManual, l.priceRuleId], ['2.10', false, ruleBulk.id]);

    // Rabatt nicht ausweisen: gleich im Einzelpreis
    await admin.patch(`/models/price_list/${list.id}`, { showDiscount: false });
    await act('sale_order', order.id, 'reprice', {});
    assert.deepEqual([(await line(l2.id)).unitPrice, (await line(l2.id)).discount], ['18.00', '0.00']);

    // andere Preisliste (hier: keine) im Angebot → Positionen folgen
    assert.equal((await admin.patch(`/models/sale_order/${order.id}`, { priceListId: null })).status, 200);
    assert.deepEqual([(await line(l1.id)).unitPrice, (await line(l2.id)).unitPrice, (await line(l1.id)).priceRuleId], ['3.00', '20.00', null]);
    assert.equal((await admin.patch(`/models/sale_order/${order.id}`, { priceListId: list.id })).status, 200);
    assert.equal((await line(l1.id)).unitPrice, '2.10');

    // Gültigkeit der Liste: vor Beginn gelten die normalen Preise
    await admin.patch(`/models/price_list/${list.id}`, { validFrom: '2099-01-01' });
    const [none] = await sqlq(`SELECT count(*)::int AS n FROM price_list_price($1, $2, 100, current_date)`, [list.id, cable.id]);
    assert.equal(none.n, 0);
    await admin.patch(`/models/price_list/${list.id}`, { validFrom: null, showDiscount: true });

    // archivierte Liste lässt sich nicht neu zuordnen; Rollen
    const other = (await admin.post('/models/price_list', { name: 'Alt 2020' })).data;
    await admin.patch(`/models/price_list/${other.id}`, { active: false });
    r = await admin.patch(`/models/sale_order/${order.id}`, { priceListId: other.id });
    assert.deepEqual([r.status, Object.keys(r.data.fields ?? {})], [400, ['priceListId']]);
    const roles = (await admin.get('/models/role?limit=200')).data.items;
    const perms = (n) => roles.find((x) => x.name === n).permissions;
    for (const n of ['Vertrieb', 'Faktura']) assert.ok(['price_list.create', 'price_list_item.write', 'text_snippet.create'].every((p) => perms(n).includes(p)), n);
    assert.ok(perms('Stammdatenpflege').includes('price_list.read'));
    // „Nur Lesen“ sieht keine Faktura – auch keine Kundenpreise
    assert.ok(!perms('Nur Lesen').some((p) => p.startsWith('price_list')));
    // … und am Kunden auch nicht den Namen der Preisliste (verrät oft den Rabatt)
    const lesenRole = roles.find((x) => x.name === 'Nur Lesen').id;
    assert.equal((await admin.post('/models/user', { name: 'PL Leser', login: 'pl-leser@example.com', password: 'pl-leser-1234', companyId: 1, roleIds: [lesenRole] })).status, 201);
    const leser = await login('pl-leser@example.com', 'pl-leser-1234');
    assert.ok((await admin.get(`/models/partner/${customer.id}`)).data.priceListId, 'Kunde hat eine Preisliste');
    const seen = (await leser.get(`/models/partner/${customer.id}`)).data;
    assert.deepEqual([seen.priceListId ?? null, seen._display?.priceListId], [null, undefined]);
    assert.equal((await leser.get(`/models/price_list/${list.id}`)).status, 403);

    // Kundenpreise am Produkt, Preisliste als PDF
    const prod = (await admin.get(`/models/product/${cable.id}`)).data;
    assert.ok(prod, 'Produkt lesbar');
    const items = (await admin.get(`/models/price_list_item?f.productId=${cable.id}&limit=20`)).data.items;
    assert.equal(items.length, 3);
    const text = await pdfOf(`/models/price_list/${list.id}/pdf`);
    assert.match(text, /Preisliste: Rahmenvertrag Stadtwerke/);
    assert.match(text, /PL Kabel NYY-J 3x2,5/);
    assert.match(text, /2,10 € \/ m/);
    assert.match(text, /10 % Rabatt auf den Listenpreis/);
    assert.match(text, /alle übrigen Produkte zum Tagespreis/);
  });

  test('Rechnungen: Liste vom Kunden bzw. Auftrag, Positionen aus dem Auftrag behalten ihren Preis', async () => {
    let r = await admin.post('/models/invoice', { partnerId: customer.id });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const inv = r.data;
    assert.equal(inv.priceListId, list.id);
    assert.equal(inv.introText, 'für die erbrachten Leistungen berechnen wir Ihnen:', 'Standardtext aus den Textbausteinen');
    r = await admin.post('/models/invoice_line', { invoiceId: inv.id, productId: cable.id, quantity: '50' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.deepEqual([r.data.unitPrice, r.data.priceRuleId], ['2.50', ruleBase.id]);
    r = await admin.post('/models/invoice_line', { invoiceId: inv.id, productId: sleeve.id, quantity: '1', unitPrice: '25' });
    assert.deepEqual([r.data.unitPrice, r.data.priceManual, r.data.priceRuleId], ['25.00', true, null]);
    r = await act('invoice', inv.id, 'reprice', {});
    assert.equal(r.data.message, 'Alle Preise stimmen schon');

    // Auftrag beauftragen und berechnen: die Rechnung übernimmt Liste und Preise des Auftrags
    assert.equal((await act('sale_order', order.id, 'confirm')).status, 200);
    r = await act('sale_order', order.id, 'invoice', { invoiceType: 'standard', basis: 'ordered' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const fromOrder = (await admin.get(`/models/invoice/${r.data.open.id}`)).data;
    assert.equal(fromOrder.priceListId, list.id);
    const lines = (await admin.get(`/models/invoice_line?f.invoiceId=${fromOrder.id}&limit=20`)).data.items;
    const cableLine = lines.find((x) => x.productId === cable.id);
    assert.equal(cableLine.unitPrice, '2.10');
    // Menge ändern rechnet nicht nach: der Preis steht im Auftrag
    assert.equal((await admin.patch(`/models/invoice_line/${cableLine.id}`, { quantity: '100' })).status, 200);
    assert.equal((await admin.get(`/models/invoice_line/${cableLine.id}`)).data.unitPrice, '2.10');
    await admin.patch(`/models/invoice/${fromOrder.id}`, { priceListId: null });
    assert.equal((await admin.get(`/models/invoice_line/${cableLine.id}`)).data.unitPrice, '2.10', 'auch nicht bei anderer Liste');

    // Wartungsvertrag: Preis aus der Liste des Kunden (Rabatt steckt im Preis)
    const c = await admin.post('/models/service_contract', {
      partnerId: customer.id, name: 'PL Wartung Trafostation', startDate: '2026-01-01', billingMonths: '12', billingMode: 'advance', serviceMonths: '0',
    });
    assert.equal(c.status, 201, JSON.stringify(c.data));
    const cl = (await admin.post('/models/service_contract_line', { contractId: c.data.id, productId: sleeve.id, quantity: '1' })).data;
    assert.equal(cl.unitPrice, '18.00');
    const hourLine = (await admin.post('/models/service_contract_line', { contractId: c.data.id, productId: hour.id, quantity: '2' })).data;
    assert.equal(hourLine.unitPrice, '60.00', 'ohne Regel: Verkaufspreis');
  });

  test('Textbausteine: Platzhalter prüfen, Standardtext je Belegart, gefüllt im PDF', async () => {
    let r = await admin.post('/models/text_snippet', { name: 'Falsch', usage: 'intro', document: 'quote', body: 'Hallo {kundenname}' });
    assert.deepEqual([r.status, Object.keys(r.data.fields ?? {})], [400, ['body']]);
    assert.match(r.data.message, /Unbekannter Platzhalter \{kundenname\}\. Möglich: \{kunde\}/);
    r = await admin.post('/models/text_snippet', { name: 'Zeile', usage: 'line', document: 'all', body: 'Für {kunde}' });
    assert.equal(r.status, 400, 'Positionstexte ohne Platzhalter');
    r = await admin.post('/models/text_snippet', { name: 'Zeile', usage: 'line', document: 'all', body: 'Inklusive Absperrung', isDefault: true });
    assert.deepEqual([r.status, r.data.isDefault], [201, false], 'Positionstexte sind nie Standard');

    // neuer Standardtext löst den alten ab
    const old = (await admin.get('/models/text_snippet?f.usage=intro&f.document=quote&f.isDefault=true&limit=10')).data.items;
    assert.deepEqual(old.map((s) => s.name), ['Angebot']);
    r = await admin.post('/models/text_snippet', {
      name: 'Angebot Netz',
      usage: 'intro',
      document: 'quote',
      isDefault: true,
      body: 'für {bezeichnung} der {kunde} bieten wir Ihnen an (Angebot {nummer}, gültig bis {gueltig_bis}{projekt}):',
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const mine = r.data;
    assert.equal((await admin.get(`/models/text_snippet/${old[0].id}`)).data.isDefault, false);
    await admin.post('/models/text_snippet', { name: 'Angebot Schluss', usage: 'footer', document: 'quote', isDefault: true, body: 'Wir freuen uns auf Ihren Auftrag, {kunde}.' });

    const q = (await admin.post('/models/sale_order', { partnerId: customer.id, name: 'Kabelverlegung Süd', validUntil: '2027-03-31' })).data;
    await admin.post('/models/sale_order_line', { orderId: q.id, productId: cable.id, quantity: '10' });
    let text = await pdfOf(`/models/sale_order/${q.id}/pdf`);
    assert.ok(text.includes(`für Kabelverlegung Süd der PL Stadtwerke Musterstadt bieten wir Ihnen an (Angebot ${q.number}, gültig bis 31.03.2027):`), text);
    assert.ok(text.includes('Wir freuen uns auf Ihren Auftrag, PL Stadtwerke Musterstadt.'), text);
    // eigener Text im Beleg geht vor; Platzhalter auch dort
    await admin.patch(`/models/sale_order/${q.id}`, { introText: 'gerne bieten wir {kunde} an:' });
    text = await pdfOf(`/models/sale_order/${q.id}/pdf`);
    assert.ok(text.includes('gerne bieten wir PL Stadtwerke Musterstadt an:'), text);

    // Rechnung: {nummer} erst beim Buchen bekannt
    const inv = (await admin.post('/models/invoice', { partnerId: customer.id, footerText: 'Bitte bei Zahlung {nummer} angeben.' })).data;
    await admin.post('/models/invoice_line', { invoiceId: inv.id, productId: hour.id, quantity: '1' });
    text = await pdfOf(`/models/invoice/${inv.id}/pdf`);
    assert.ok(text.includes('Bitte bei Zahlung Entwurf angeben.'), text);
    r = await act('invoice', inv.id, 'post');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    text = await pdfOf(`/models/invoice/${inv.id}/pdf`);
    assert.ok(text.includes(`Bitte bei Zahlung ${r.data.record.number} angeben.`), text);

    // aufräumen: Standard wieder wie geliefert
    await admin.patch(`/models/text_snippet/${old[0].id}`, { isDefault: true });
    assert.equal((await admin.get(`/models/text_snippet/${mine.id}`)).data.isDefault, false);
  });
});
