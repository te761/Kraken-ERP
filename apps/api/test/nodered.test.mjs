/**
 * Beispielabläufe im echten Node-RED: startet Kraken (eigene Testdatenbank) und Node-RED mit den Kraken-Bausteinen,
 * übernimmt alle Beispielabläufe wie ein Anwender und prüft, was sie in Kraken auslösen (E-Mails, Leads, Benachrichtigungen, Notizen).
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const DB = process.env.TEST_DATABASE_URL ?? 'postgres://erp:erp@localhost:5432/erp_test';
const API_PORT = 3998;
const NR_PORT = 1881;
const SMTP_PORT = 2595;
const API = `http://localhost:${API_PORT}/api`;
const NR = `http://localhost:${NR_PORT}/prozesse`;
const NODERED = path.join(import.meta.dirname, '..', '..', 'nodered');
const EXAMPLES = path.join(NODERED, 'node-red-contrib-kraken', 'examples');

const outbox = [];
let api, nodered, smtp, userDir, nrLog = '';
let admin, nrToken;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Zeitüberschreitung: ${what}\n--- Node-RED ---\n${nrLog.slice(-3000)}`);
    await sleep(200);
  }
}
async function http(base, token, method, url, body, headers = {}) {
  const res = await fetch(base + url, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}
const as = (token) => ({
  get: (u) => http(API, token, 'GET', u),
  post: (u, b = {}) => http(API, token, 'POST', u, b),
  patch: (u, b) => http(API, token, 'PATCH', u, b),
});
async function login(l, p) {
  const r = await http(API, null, 'POST', '/auth/login', { login: l, password: p });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return as(r.data.token);
}
const ok = (r, status = [200, 201]) => {
  assert.ok([].concat(status).includes(r.status), JSON.stringify(r.data));
  return r.data;
};
const today = (d = 0) => new Date(Date.now() + d * 86400000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });

function start(cmd, args, env, onLog) {
  const p = spawn(process.execPath, [cmd, ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.on('data', onLog);
  p.stderr.on('data', onLog);
  if (process.env.DEBUG_API) for (const s of [p.stdout, p.stderr]) s.on('data', (d) => process.stderr.write(d));
  return p;
}

/** alle Beispielabläufe zusammen, Server-Knoten mit Testadresse und API-Schlüssel, alle Reiter eingeschaltet */
function examples(key) {
  const nodes = new Map();
  for (const f of readdirSync(EXAMPLES).filter((f) => f.endsWith('.json'))) {
    for (const n of JSON.parse(readFileSync(path.join(EXAMPLES, f), 'utf8'))) {
      if (n.type === 'kraken-config') nodes.set(n.id, { ...n, url: `http://localhost:${API_PORT}`, credentials: { apiKey: key } });
      else {
        assert.ok(!nodes.has(n.id), `Doppelte Knoten-ID ${n.id} in ${f}`);
        nodes.set(n.id, n.type === 'tab' ? { ...n, disabled: false } : n);
      }
    }
  }
  return [...nodes.values()];
}

before(async () => {
  const c = new pg.Client(DB);
  await c.connect();
  await c.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public; DROP SCHEMA IF EXISTS drizzle CASCADE;');
  await c.end();

  const { SMTPServer } = createRequire(import.meta.url)('smtp-server');
  const { simpleParser } = createRequire(import.meta.url)('mailparser');
  smtp = new SMTPServer({
    authOptional: true,
    disabledCommands: ['STARTTLS'],
    logger: false,
    onData(stream, session, cb) {
      simpleParser(stream).then((m) => {
        outbox.push({ to: session.envelope.rcptTo.map((r) => r.address), subject: m.subject, text: m.text, replyTo: m.replyTo?.text, attachments: (m.attachments ?? []).map((a) => a.filename) });
        cb();
      }, cb);
    },
  });
  await new Promise((r) => smtp.listen(SMTP_PORT, '127.0.0.1', r));

  let apiLog = '';
  api = start(path.join(import.meta.dirname, '..', 'dist', 'main.js'), [], {
    PORT: String(API_PORT), DATABASE_URL: DB, ADMIN_PASSWORD: 'test-admin-1', COMPANY_NAME: 'Testfirma GmbH', DISABLE_JOBS: '1', INBOX_SMTP_PORT: '0',
    MAIL_SMTP_HOST: '127.0.0.1', MAIL_SMTP_PORT: String(SMTP_PORT), MAIL_FROM: 'Kraken Test <kraken@test.example>', APP_URL: 'https://kraken.test',
  }, (d) => (apiLog += d));
  await waitFor(async () => (await fetch(`${API}/health`).catch(() => null))?.ok, 'API startet\n' + apiLog, 60000);
  admin = await login('admin@example.com', 'test-admin-1');

  // Dienstzugang wie in der Anleitung: Benutzer mit Rolle „Prozesse (Node-RED)“ und API-Schlüssel
  const role = ok(await admin.get('/models/role?q=Node-RED')).items[0];
  assert.ok(role.permissions.includes('mail.send') && role.permissions.includes('lead.create') && role.permissions.includes('leave.read'));
  // für den (sonst ausgeschalteten) Ablauf „Vertragsrechnungen versenden“
  ok(await admin.patch(`/models/role/${role.id}`, { permissions: [...role.permissions, 'invoice.write'] }));
  const bot = ok(await admin.post('/models/user', { name: 'Node-RED', login: 'nodered@system.local', password: 'egal-lang-1234', companyId: 1, roleIds: [role.id] }));
  const key = /(kr_[A-Za-z0-9_-]+)/.exec(ok(await admin.post(`/models/user/${bot.id}/actions/apiKey`, { name: 'Node-RED' })).message)[1];

  userDir = mkdtempSync(path.join(tmpdir(), 'kraken-nodered-'));
  nodered = start(path.join(NODERED, 'node_modules', 'node-red', 'red.js'), ['--userDir', userDir, '--settings', path.join(NODERED, 'settings.js')], {
    PORT: String(NR_PORT), KRAKEN_URL: `http://localhost:${API_PORT}`, NODERED_CREDENTIAL_SECRET: 'test-geheim', NODERED_ADMIN_USER: 'notfall', NODERED_ADMIN_PASSWORD: 'notfall-1234', TZ: 'Europe/Berlin',
  }, (d) => (nrLog += d));
  await waitFor(async () => (await fetch(`${NR}/`).catch(() => null))?.ok, 'Node-RED startet', 60000);
  // anmelden wie im Editor: mit dem Kraken-Konto
  const t = await fetch(`${NR}/auth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: 'node-red-admin', grant_type: 'password', scope: '*', username: 'admin@example.com', password: 'test-admin-1' }),
  });
  assert.equal(t.status, 200, 'Anmeldung am Editor mit dem Kraken-Konto');
  nrToken = (await t.json()).access_token;
  const dep = await http(NR, nrToken, 'POST', '/flows', examples(key), { 'Node-RED-Deployment-Type': 'full', 'Node-RED-API-Version': 'v1' });
  assert.equal(dep.status, 204, JSON.stringify(dep.data));
  // Ereignis-Bausteine holen ihren Startpunkt („ab jetzt“)
  await waitFor(() => (nrLog.match(/Started flows/) ? true : null), 'Abläufe gestartet');
  await sleep(2500);
  await approveWebhooks();
});

/**
 * Issue #8: neue öffentliche Webhooks antworten erst nach Freigabe – freigeben dürfen nur Administratoren,
 * nicht die Rolle „Prozessverantwortliche“ (die Abläufe bearbeiten darf).
 */
async function approveWebhooks() {
  const pre = await fetch(`${NR}/hook/anfrage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Vorab' }) });
  assert.equal(pre.status, 403);
  assert.match(await pre.text(), /noch nicht freigegeben/);
  const roles = ok(await admin.get('/models/role?limit=100')).items;
  ok(await admin.post('/models/user', { name: 'Paula Prozess', login: 'paula@example.com', password: 'prozess-1234', companyId: 1, roleIds: [roles.find((r) => r.name === 'Prozessverantwortliche').id] }));
  // anmelden wie der Editor (Rechte = die des Kontos)
  const t = await fetch(`${NR}/auth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: 'node-red-editor', grant_type: 'password', scope: '', username: 'paula@example.com', password: 'prozess-1234' }),
  });
  assert.equal(t.status, 200);
  const paula = (await t.json()).access_token;
  const list = await http(NR, paula, 'GET', '/kraken/webhooks');
  assert.equal(list.status, 200, 'Übersicht für alle, die Abläufe sehen');
  const hooks = list.data.webhooks;
  assert.deepEqual(hooks.map((h) => `${h.method} ${h.url} ${h.state}`).sort(), ['post /anfrage pending', 'post /service pending']);
  assert.ok(list.data.flows.length >= 5 && list.data.lastChange.by === 'admin@example.com', JSON.stringify(list.data.lastChange));
  assert.equal((await http(NR, paula, 'POST', `/kraken/webhooks/${hooks[0].id}/approve`)).status, 401, 'Prozessverantwortliche geben nicht frei');
  assert.equal((await http(NR, paula, 'GET', '/flows')).status, 200);
  for (const h of hooks) {
    const r = await http(NR, nrToken, 'POST', `/kraken/webhooks/${h.id}/approve`);
    assert.equal(r.status, 200, JSON.stringify(r.data));
  }
  const after = (await http(NR, nrToken, 'GET', '/kraken/webhooks')).data.webhooks;
  assert.ok(after.every((h) => h.state === 'approved' && h.approvedBy === 'admin@example.com'));
}

// Prozesse erst beenden lassen, dann aufräumen: Node-RED schreibt beim Beenden noch in sein Verzeichnis (sonst ENOTEMPTY)
const stop = (proc) =>
  new Promise((resolve) => {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return resolve();
    const timer = setTimeout(() => (proc.kill('SIGKILL'), resolve()), 8000);
    proc.once('exit', () => (clearTimeout(timer), resolve()));
    proc.kill();
  });
after(async () => {
  await Promise.all([stop(nodered), stop(api)]);
  smtp?.close();
  if (userDir) rmSync(userDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const inject = (id) => http(NR, nrToken, 'POST', `/inject/${id}`);

describe('Node-RED: Beispielabläufe im echten Node-RED', () => {
  let vendor, customer, product, buyer, dispo, fitterEmp, fitter;

  before(async () => {
    ok(await admin.patch('/models/company/1', { email: 'info@testfirma.example', phone: '0231 123', vatId: 'DE123456789', iban: 'DE89370400440532013000', street: 'Industriestr. 5', zip: '44147', city: 'Dortmund' }));
    vendor = ok(await admin.post('/models/partner', { name: 'Großhandel Nord GmbH', isCompany: true, email: 'bestellung@grosshandel.example', street: 'Hafenweg 1', zip: '20457', city: 'Hamburg' }));
    customer = ok(await admin.post('/models/partner', { name: 'Kundin Kauf GmbH', isCompany: true, email: 'buchhaltung@kundin.example', street: 'Marktplatz 2', zip: '50667', city: 'Köln' }));
    const uom = ok(await admin.get('/models/uom?limit=1')).items[0];
    product = ok(await admin.post('/models/product', { name: 'Servicepauschale', type: 'service', uomId: uom.id, salePrice: '100', taxRate: '19' }));
    const roles = ok(await admin.get('/models/role?limit=100')).items;
    const role = (n) => roles.find((r) => r.name === n).id;
    ok(await admin.post('/models/user', { name: 'Erika Einkauf', login: 'erika@example.com', password: 'einkauf-1234', companyId: 1, roleIds: [role('Einkauf')] }));
    ok(await admin.post('/models/user', { name: 'Dora Dispo', login: 'dora@example.com', password: 'dispo-1234', companyId: 1, roleIds: [role('Disposition')] }));
    const fu = ok(await admin.post('/models/user', { name: 'Max Monteur', login: 'max@example.com', password: 'monteur-1234', companyId: 1, roleIds: [role('Monteur')] }));
    fitterEmp = ok(await admin.post('/models/employee', { firstName: 'Max', lastName: 'Monteur', userId: fu.id }));
    buyer = await login('erika@example.com', 'einkauf-1234');
    dispo = await login('dora@example.com', 'dispo-1234');
    fitter = await login('max@example.com', 'monteur-1234');
  });

  const order = async (expectedDate) => {
    const po = ok(await admin.post('/models/purchase_order', { partnerId: vendor.id }));
    ok(await admin.post('/models/purchase_order_line', { orderId: po.id, productId: product.id, quantity: '2', unitPrice: '40' }));
    ok(await admin.post(`/models/purchase_order/${po.id}/actions/submit`, {}));
    ok(await admin.post(`/models/purchase_order/${po.id}/actions/send`, { expectedDate }));
    return ok(await admin.get(`/models/purchase_order/${po.id}`));
  };

  test('Bestellt → Bestellung als PDF an den Lieferanten; Liefertermin-Erinnerung; überfällige Lieferungen an den Einkauf', async () => {
    const soon = await order(today(2));
    const m = await waitFor(() => outbox.find((x) => x.subject === `Bestellung ${soon.number}`), 'E-Mail an den Lieferanten');
    assert.deepEqual(m.to, ['bestellung@grosshandel.example']);
    assert.equal(m.replyTo, 'info@testfirma.example');
    assert.match(m.text, new RegExp(`unsere Bestellung ${soon.number}`));
    assert.match(m.text, /Testfirma GmbH/);
    assert.equal(m.attachments.length, 1);
    assert.match(m.attachments[0], /\.pdf$/);
    // Versand steht im Verlauf der Bestellung
    await waitFor(async () => JSON.stringify(ok(await admin.get(`/models/purchase_order/${soon.id}/history`))).includes('Per E-Mail gesendet an bestellung@grosshandel.example') || null, 'Vermerk am Datensatz');

    const late = await order(today(-3));
    assert.equal((await inject('i-pr')).status, 200);
    const r = await waitFor(() => outbox.find((x) => x.subject?.startsWith(`Erinnerung: Lieferung zu Bestellung ${soon.number}`)), 'Erinnerung an den Lieferanten');
    assert.match(r.subject, new RegExp(today(2).split('-').reverse().join('\\.')));
    assert.ok(!outbox.some((x) => x.subject?.startsWith(`Erinnerung: Lieferung zu Bestellung ${late.number}`)), 'nur Liefertermin übermorgen');

    assert.equal((await inject('i-pl')).status, 200);
    const n = await waitFor(async () => ok(await buyer.get('/notifications')).items.find((i) => /Lieferung\(en\) überfällig/.test(i.title)), 'Hinweis an den Einkauf');
    assert.equal(n.title, '1 Lieferung(en) überfällig');
    assert.match(n.body, new RegExp(`${late.number}  Großhandel Nord GmbH, Liefertermin ${today(-3).split('-').reverse().join('\\.')}`));
  });

  test('Website-Anfrage → Lead mit Quelle Website; Roboter und Fehler bekommen eine Antwort', async () => {
    const form = new URLSearchParams({ name: 'Petra Pohl', firma: 'Pohl Immobilien', email: 'petra@pohl.example', telefon: '0201 555', strasse: 'Ruhrallee 9', plz: '45138', ort: 'Essen', nachricht: 'Bitte um Angebot für die Wartung unserer Anlagen.', website: '' });
    const r = await fetch(`${NR}/hook/anfrage`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.ok, true);
    assert.match(body.nummer, /^LD-/);
    const lead = ok(await admin.get(`/models/lead?q=${body.nummer}`)).items[0];
    assert.equal(lead.customerType, 'business');
    assert.equal(lead.companyName, 'Pohl Immobilien');
    assert.equal(lead.contactName, 'Petra Pohl');
    assert.equal(lead.city, 'Essen');
    assert.equal(lead._display.sourceId, 'Website');
    assert.match(lead.description, /Wartung unserer Anlagen/);
    const before = ok(await admin.get('/models/lead?limit=1')).total;
    const bot = await fetch(`${NR}/hook/anfrage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Spam', website: 'http://spam.example' }) });
    assert.equal(bot.status, 200);
    const bad = await fetch(`${NR}/hook/anfrage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nachricht: 'ohne Namen' }) });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).ok, false);
    assert.equal(ok(await admin.get('/models/lead?limit=1')).total, before, 'kein Lead für Roboter und unvollständige Anfragen');
  });

  test('Service-Formular → Ticket mit Kategorie und Eingang Webformular', async () => {
    const r = await fetch(`${NR}/hook/service`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Jan Kurz', email: 'jan@kurz.example', telefon: '0231 777', betreff: 'Anlage zeigt Fehler 42', nachricht: 'Seit heute früh blinkt die rote Lampe.', kategorie: 'Störung', website: '' }),
    });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.match(body.nummer, /^TK-/);
    const t = ok(await admin.get(`/models/ticket?q=${body.nummer}`)).items[0];
    assert.equal(t.channel, 'web');
    assert.equal(t._display.categoryId, 'Störung');
    assert.equal(t.contactEmail, 'jan@kurz.example');
    assert.equal(t.state, 'new');
    assert.ok(t.resolveDue, 'Lösungsfrist aus der Kategorie');
    const bad = await fetch(`${NR}/hook/service`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ betreff: 'ohne Kontakt' }) });
    assert.equal(bad.status, 400);
  });

  test('Vertrag endet bald → Lead für ein Verlängerungsangebot und Vermerk am Vertrag', async () => {
    const d = new Date();
    const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 11, 1)).toISOString().slice(0, 10);
    const c = ok(await admin.post('/models/service_contract', { name: 'Wartung Lüftung', partnerId: customer.id, startDate: start, minTermMonths: 12, renewMonths: 0, noticeDays: 30, billingMonths: '0', billingMode: 'advance', serviceMonths: '0' }));
    ok(await admin.post(`/models/service_contract/${c.id}/actions/activate`, {}));
    ok(await admin.post('/models/service_contract/list-actions/run_due', {}));
    const lead = await waitFor(async () => ok(await admin.get(`/models/lead?q=Verlängerung ${c.number}`)).items[0], 'Lead für die Verlängerung');
    assert.equal(lead.partnerId, customer.id);
    assert.equal(lead.customerType, 'business');
    assert.equal(lead.nextAction, 'Verlängerungsangebot schicken');
    assert.equal(lead.nextActionOn, today(7));
    // Verlauf nennt den Ablauf, der den Lead angelegt hat (Issue #10)
    const created = ok(await admin.get(`/models/lead/${lead.id}/history`)).find((e) => e.action === 'create');
    assert.match(created.source ?? '', /^Ablauf .+ · .+ \(.+\)$/, JSON.stringify(created));
    const notes = await waitFor(async () => {
      const h = ok(await admin.get(`/models/service_contract/${c.id}/history`));
      return JSON.stringify(h).includes(`Lead ${lead.number} für ein Verlängerungsangebot angelegt`) ? h : null;
    }, 'Vermerk am Vertrag');
    assert.ok(notes);
  });

  test('Krankmeldung → betroffene Einsätze an die Disposition (ohne Grund)', async () => {
    const at = (day, h) => new Date(`${today(day)}T${String(h).padStart(2, '0')}:00:00+01:00`).toISOString();
    ok(await admin.post('/models/assignment', { employeeId: fitterEmp.id, start: at(1, 7), end: at(1, 16), label: 'Wartung Lüftung' }));
    ok(await admin.post('/models/assignment', { employeeId: fitterEmp.id, start: at(9, 7), end: at(9, 16), label: 'außerhalb' }));
    const sick = ok(await admin.get('/models/leave_type?limit=50')).items.find((t) => t.kind === 'sick');
    const lv = ok(await admin.post('/models/leave', { employeeId: fitterEmp.id, typeId: sick.id, dateFrom: today(0), dateTo: today(2) }));
    assert.equal(lv.state, 'approved');
    const n = await waitFor(async () => ok(await dispo.get('/notifications')).items.find((i) => i.title.startsWith('Max Monteur fehlt')), 'Hinweis an die Disposition');
    assert.match(n.title, /: 1 Einsatz\/Einsätze betroffen$/);
    assert.match(n.body, /Wartung Lüftung/);
    assert.doesNotMatch(n.body + n.title, /außerhalb|Krank/);
    assert.match(n.body, /\d{2}\.\d{2}\.\d{4} 07:00/, 'Zeiten lesbar');
  });

  test('Wochenplan: jede Person bekommt ihre Einsätze der nächsten Woche', async () => {
    assert.equal((await inject('i-wk')).status, 200);
    const n = await waitFor(async () => ok(await fitter.get('/notifications')).items.find((i) => i.title.startsWith('Dein Wochenplan')), 'Wochenplan');
    assert.match(n.title, /\(1 Einsätze\)$/);
    assert.match(n.body, /außerhalb/);
    assert.equal(n.url, '/heute');
  });

  test('Vertragsrechnung (wenn eingeschaltet): wird gebucht und per E-Mail an den Kunden gesendet', async () => {
    const c = ok(await admin.post('/models/service_contract', { name: 'Störungsdienst', partnerId: customer.id, startDate: today(0), minTermMonths: 12, renewMonths: 12, noticeDays: 90, billingMonths: '1', billingMode: 'advance', serviceMonths: '0' }));
    ok(await admin.post('/models/service_contract_line', { contractId: c.id, productId: product.id, quantity: '1' }));
    ok(await admin.post(`/models/service_contract/${c.id}/actions/activate`, {}));
    ok(await admin.post(`/models/service_contract/${c.id}/actions/invoice_now`, { upTo: today(0) }));
    const inv = await waitFor(async () => ok(await admin.get(`/models/invoice?f.serviceContractId=${c.id}`)).items.find((i) => i.state === 'posted'), 'Rechnung gebucht');
    const m = await waitFor(() => outbox.find((x) => x.subject?.includes(inv.number)), 'Rechnung per E-Mail');
    assert.deepEqual(m.to, ['buchhaltung@kundin.example']);
    assert.ok(m.attachments.some((a) => /\.pdf$/.test(a)));
  });

  test('Zahlungserinnerung (wenn eingeschaltet): überfällige, noch nicht gemahnte Rechnung bekommt Stufe 1 per E-Mail', async () => {
    const uom = ok(await admin.get('/models/uom?limit=1')).items[0];
    const mk = async (due) => {
      const inv = ok(await admin.post('/models/invoice', { partnerId: customer.id, invoiceDate: today(-40), dueDate: due }));
      ok(await admin.post('/models/invoice_line', { invoiceId: inv.id, description: 'Leistung', quantity: '1', uomId: uom.id, unitPrice: '100', taxRate: '19' }));
      ok(await admin.post(`/models/invoice/${inv.id}/actions/post`, {}));
      return ok(await admin.get(`/models/invoice/${inv.id}`));
    };
    const late = await mk(today(-10));
    const fresh = await mk(today(-3));
    assert.equal((await inject('i-dn')).status, 200);
    const m = await waitFor(() => outbox.find((x) => x.subject?.includes(late.number) && /erinnerung/i.test(x.subject)), 'Zahlungserinnerung per E-Mail');
    assert.deepEqual(m.to, ['buchhaltung@kundin.example']);
    assert.ok(m.attachments.some((a) => /\.pdf$/.test(a)));
    assert.equal(ok(await admin.get(`/models/invoice/${late.id}`)).dunningLevel, 1);
    assert.equal(ok(await admin.get(`/models/invoice/${fresh.id}`)).dunningLevel ?? 0, 0, 'erst nach 7 Tagen überfällig');
    // zweiter Lauf: nicht noch einmal
    const before = outbox.length;
    assert.equal((await inject('i-dn')).status, 200);
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(outbox.length, before);
  });

  test('Auftrag nicht erledigt → Hinweis an die Disposition; Montagsübersicht offener Aufträge je Projekt', async () => {
    const project = ok(await admin.post('/models/project', { name: 'Vorlagenprojekt' }));
    const unit = ok(await admin.post('/models/work_unit_type', { name: 'Vorlage Einheit', unitLabel: 'Stück', bonusRate: '1' }));
    const wo = ok(await admin.post('/models/work_order', { projectId: project.id, unitTypeId: unit.id, reference: 'V-1', street: 'Testweg 1', zip: '10115', city: 'Berlin' }));
    ok(await admin.post('/performance/orders/assign', { ids: [wo.id], employeeId: fitterEmp.id, day: today(0) }));
    ok(await fitter.post(`/performance/self/orders/${wo.id}/report`, { done: false, reason: 'Zugang verwehrt' }));
    const n = await waitFor(async () => ok(await dispo.get('/notifications')).items.find((i) => i.title.startsWith('Nicht erledigt: V-1')), 'Hinweis an die Disposition');
    assert.match(n.title, /Testweg 1, Berlin/);
    assert.match(n.body, /Grund: Zugang verwehrt/);
    assert.match(n.body, /wieder offen/);
    assert.match(n.url, new RegExp(`projectId=${project.id}`));
    assert.equal((await inject('i-ww')).status, 200);
    const w = await waitFor(async () => ok(await dispo.get('/notifications')).items.find((i) => /Vorlagenprojekt: 1 Aufträge offen/.test(i.title)), 'Übersicht offener Aufträge');
    assert.ok(w);
  });

  test('Neue Anfrage (Lead) → Hinweis an den Vertrieb', async () => {
    const roles = ok(await admin.get('/models/role?limit=100')).items;
    ok(await admin.post('/models/user', { name: 'Vera Vertrieb', login: 'vera@example.com', password: 'vertrieb-1234', companyId: 1, roleIds: [roles.find((r) => r.name === 'Vertrieb').id] }));
    const sales = await login('vera@example.com', 'vertrieb-1234');
    const lead = ok(await admin.post('/models/lead', { customerType: 'private', contactName: 'Anna Anfrage', city: 'Kassel', description: 'Wärmepumpe' }));
    const l = await waitFor(async () => ok(await sales.get('/notifications')).items.find((i) => i.title.startsWith(`Neue Anfrage ${lead.number}`)), 'Hinweis an den Vertrieb');
    assert.match(l.body, /Kassel/);
  });

  test('E-Mail-Baustein: Rechte, Empfänger und Fehler', async () => {
    const r = await fitter.post('/mail', { model: 'partner', recordId: customer.id, toContact: true, subject: 'x', message: 'y' });
    assert.equal(r.status, 403);
    const none = ok(await admin.post('/models/partner', { name: 'Ohne Mail' }));
    const e = await admin.post('/mail', { model: 'partner', recordId: none.id, toContact: true, subject: 'x', message: 'y' });
    assert.equal(e.status, 400);
    assert.match(e.data.message, /Ohne Mail hat keine E-Mail-Adresse/);
    assert.equal((await admin.post('/mail', { model: 'partner', recordId: none.id, subject: 'x', message: 'y' })).status, 400);
    assert.equal((await admin.post('/mail', { model: 'gibt_es_nicht', recordId: 1, to: 'a@b.example', subject: 'x', message: 'y' })).status, 404);
    // Fehler im Ablauf landen im Protokoll von Node-RED, nicht in Kraken
    assert.doesNotMatch(nrLog, /\[error\]/, nrLog.slice(-2000));
  });

  // Das in Node-RED gebündelte npm (mit tar, glob, minimatch – bekannte Sicherheitsmeldungen ohne behobene Version) darf nie
  // laufen: Nachinstallieren und Hochladen von Bausteinen sind abgeschaltet, der Zugang dafür fehlt auch für Administratoren
  test('Bausteine nachinstallieren und hochladen ist abgeschaltet, auch für Administratoren', async () => {
    const install = await http(NR, nrToken, 'POST', '/nodes', { module: 'node-red-contrib-beispiel' }, { 'Node-RED-API-Version': 'v1' });
    assert.equal(install.status, 404, JSON.stringify(install.data));
    const form = new FormData();
    form.append('tarball', new Blob([Buffer.from('kein echtes Paket')]), 'beispiel-1.0.0.tgz');
    const upload = await fetch(`${NR}/nodes`, { method: 'POST', headers: { authorization: `Bearer ${nrToken}`, 'Node-RED-API-Version': 'v1' }, body: form });
    assert.equal(upload.status, 404);
    assert.match(nrLog, /Palette editor disabled/);
    assert.doesNotMatch(nrLog, /npm-cli|Installing module/);
  });
});
