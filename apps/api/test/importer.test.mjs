/**
 * Odoo-Import: Schutz des API-Schlüssels, Zeit- und Größengrenzen, Anhänge, Demodaten-Schutz – ohne Datenbank.
 * (Der Ablauf mit Datenbank steht in import.test.mjs.)
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';

const { OdooApiSource } = createRequire(import.meta.url)('../dist/importer/source.js');
const { checkOdooUrl, decodeBase64Limited } = createRequire(import.meta.url)('../dist/importer/limits.js');
const { demoBlockedBy } = createRequire(import.meta.url)('../dist/demo/guard.js');

const servers = [];
after(() => Promise.all(servers.map((s) => new Promise((r) => { s.closeAllConnections?.(); s.close(r); }))));
async function serve(handler) {
  const s = http.createServer(handler);
  servers.push(s);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${s.address().port}`;
}
const cfg = (url, extra = {}) => ({ url, db: 'firma', user: 'import@firma.de', apiKey: 'GEHEIM-123', ...extra });
const json = (res, result) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result })); };

test('Adresse: https immer, http nur für den eigenen Rechner oder mit ausdrücklicher Erlaubnis', () => {
  assert.equal(checkOdooUrl('https://firma.odoo.com').hostname, 'firma.odoo.com');
  for (const ok of ['http://localhost:8069', 'http://127.0.0.1:8069', 'http://[::1]:8069']) assert.ok(checkOdooUrl(ok));
  assert.throws(() => checkOdooUrl('http://odoo.firma.example'), /unverschlüsselt/);
  assert.throws(() => checkOdooUrl('http://10.0.0.5:8069'), /ODOO_ALLOW_HTTP=1/);
  assert.ok(checkOdooUrl('http://10.0.0.5:8069', true), 'mit Erlaubnis (internes Netz)');
  assert.throws(() => checkOdooUrl('ftp://firma.example'), /https:\/\//);
  assert.throws(() => checkOdooUrl('firma.odoo.com'), /keine gültige Adresse/);
  assert.throws(() => new OdooApiSource(cfg('http://odoo.firma.example')), /unverschlüsselt/, 'schon beim Anlegen, bevor etwas gesendet wird');
});

test('API-Schlüssel wird nie an eine http-Adresse im Netz gesendet', async () => {
  let got = '';
  const url = await serve((req, res) => { req.on('data', (c) => (got += c)); req.on('end', () => json(res, 1)); });
  // 127.0.0.1 als „fremder“ Name: über den Namen localhost.localdomain – hier genügt: ein nicht-loopback-Host wird abgelehnt, ohne Verbindung
  assert.throws(() => new OdooApiSource(cfg(url.replace('127.0.0.1', '192.0.2.10'))), /unverschlüsselt/);
  assert.equal(got, '', 'nichts gesendet');
});

test('Zeitgrenze: ein Server, der nie antwortet, wird abgebrochen', async () => {
  const url = await serve(() => undefined);
  const t = Date.now();
  await assert.rejects(new OdooApiSource(cfg(url, { timeoutMs: 400 })).read('res.partner', ['name']), /antwortet nicht innerhalb von 0 Sekunden|nicht innerhalb/);
  assert.ok(Date.now() - t < 3000);
});

test('Zeitgrenze gilt auch für eine Antwort, die mittendrin stockt', async () => {
  const url = await serve((req, res) => { req.resume(); res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"jsonrpc":"2.0","result":['); /* nie fertig */ });
  const t = Date.now();
  await assert.rejects(new OdooApiSource(cfg(url, { timeoutMs: 500 })).read('res.partner', ['name']));
  assert.ok(Date.now() - t < 4000);
});

test('Größengrenze: zu große Antwort wird abgebrochen (angekündigt oder beim Lesen)', async () => {
  const big = 'x'.repeat(3 * 1024 * 1024);
  const declared = await serve((req, res) => { req.resume(); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ result: big })); });
  await assert.rejects(new OdooApiSource(cfg(declared, { maxResponseBytes: 1024 * 1024 })).read('res.partner', ['name']), /zu groß/);
  const streamed = await serve((req, res) => { req.resume(); res.writeHead(200, { 'content-type': 'application/json', 'transfer-encoding': 'chunked' }); res.write('{"result":"'); const t = setInterval(() => res.write('y'.repeat(256 * 1024)), 1); res.on('close', () => clearInterval(t)); });
  await assert.rejects(new OdooApiSource(cfg(streamed, { maxResponseBytes: 2 * 1024 * 1024 })).read('res.partner', ['name']), /zu groß/);
});

test('Weiterleitung: der API-Schlüssel folgt keiner Umleitung', async () => {
  let reached = 0;
  const target = await serve((req, res) => { reached++; req.resume(); json(res, 1); });
  const url = await serve((req, res) => { req.resume(); res.writeHead(307, { location: target + '/jsonrpc' }); res.end(); });
  await assert.rejects(new OdooApiSource(cfg(url)).read('res.partner', ['name']), /leitet weiter/);
  assert.equal(reached, 0, 'das Ziel der Umleitung wurde nie angefragt');
});

test('Einzelfeld nachladen (Anhang-Inhalt) und Normalfall unverändert', async () => {
  const calls = [];
  const url = await serve((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      const { params } = JSON.parse(b); calls.push(params);
      if (params.service === 'common') return json(res, 2);
      const [, , , model, method, args, kw] = params.args;
      if (method === 'read') return json(res, args[0].map((id) => ({ id, [kw.fields[0]]: id === 9 ? 'SGFsbG8=' : false })));
      json(res, []);
    });
  });
  const src = new OdooApiSource(cfg(url));
  assert.equal(await src.readField('ir.attachment', 9, 'datas'), 'SGFsbG8=');
  assert.equal(await src.readField('ir.attachment', 10, 'datas'), null, 'Odoo liefert false für leer');
  assert.deepEqual(calls.filter((c) => c.args[4] === 'read')[0].args.slice(3, 6), ['ir.attachment', 'read', [[9]]]);
});

test('Base64 wird nur entpackt, wenn das Ergebnis in die Grenze passt', () => {
  const MAX = 1000;
  const ok = Buffer.alloc(1000, 7);
  assert.equal(decodeBase64Limited(ok.toString('base64'), MAX).length, 1000);
  assert.equal(decodeBase64Limited(Buffer.alloc(1001).toString('base64'), MAX), null);
  // riesiger Text: Länge allein genügt zur Ablehnung – es wird nichts entpackt (Speicher bleibt unberührt)
  const huge = 'A'.repeat(400 * 1024 * 1024);
  const rss0 = process.memoryUsage.rss();
  assert.equal(decodeBase64Limited(huge, 15 * 1024 * 1024), null);
  assert.ok(process.memoryUsage.rss() - rss0 < 50 * 1024 * 1024, 'keine 300 MB für das Entpacken belegt');
  assert.equal(decodeBase64Limited('', MAX).length, 0);
});

test('Demodaten-Schutz: Hinweis nennt, was schon vorhanden ist', () => {
  assert.equal(demoBlockedBy({ partners: 0, employees: 0, projects: 0, products: 0 }), null);
  const m = demoBlockedBy({ partners: 12, employees: 3, projects: 0, products: 1 });
  assert.match(m, /12 Kontakte, 3 Mitarbeiter, 1 Produkte/);
  assert.match(m, /--force/);
  assert.ok(!/Projekte/.test(m));
});

/* Issue #6 */
const { parseNumber, parsePaymentTerm, taxRateOf } = createRequire(import.meta.url)('../dist/importer/convert.js');

test('Zahlen: Dezimalkomma, Tausenderpunkt aus Excel, Odoo-Punkt, Zahlen aus der API', () => {
  assert.equal(parseNumber('1.234,56'), 1234.56);
  assert.equal(parseNumber('1,234.56'), 1234.56);
  assert.equal(parseNumber('1.234.567'), 1234567);
  assert.equal(parseNumber('12,5'), 12.5);
  assert.equal(parseNumber('-3,25'), -3.25);
  assert.equal(parseNumber('1.234'), 1.234, 'ein Punkt ohne Komma bleibt Dezimalpunkt (Odoo-Export)');
  assert.equal(parseNumber('€ 1.000,00'), 1000);
  assert.equal(parseNumber('1 234,56'), 1234.56);
  assert.equal(parseNumber(12.5), 12.5);
  assert.equal(parseNumber(''), null);
  assert.equal(parseNumber('abc'), null);
  assert.equal(parseNumber(false), null);
});

test('Zahlungsbedingung: Ziel netto, Skonto getrennt, Hinweis bei mehreren Fristen', () => {
  assert.deepEqual(parsePaymentTerm('30 Tage netto'), { days: 30, skontoDays: null, skontoPercent: null, note: null });
  assert.equal(parsePaymentTerm('Sofort zahlbar').days, 0);
  assert.equal(parsePaymentTerm('account.account_payment_term_14days').days, 14);
  const a = parsePaymentTerm('10 Tage 2 % Skonto, 30 Tage netto');
  assert.deepEqual([a.days, a.skontoDays, a.skontoPercent], [30, 10, 2]);
  assert.match(a.note, /Ziel 30 Tage, Skonto 2 % binnen 10 Tagen/);
  const b = parsePaymentTerm('2,5 % Skonto innerhalb 14 Tagen, 45 Tage rein netto');
  assert.deepEqual([b.days, b.skontoDays, b.skontoPercent], [45, 14, 2.5]);
  const c = parsePaymentTerm('14 Tage 3%, 30 Tage');
  assert.deepEqual([c.days, c.skontoDays, c.skontoPercent], [30, 14, 3], 'ohne „netto“ die längste Frist');
  assert.equal(parsePaymentTerm('Zahlbar in 60 Tagen ohne Abzug').days, 60);
  const d = parsePaymentTerm('2/10 net 30');
  assert.equal(d.days, 30);
  assert.match(d.note, /Skonto nicht erkannt/);
  assert.equal(parsePaymentTerm('25 % Skonto in 10 Tagen, 30 Tage').skontoPercent, null, 'unplausibles Skonto nicht übernehmen');
});

test('Steuersatz: 19/7/0 aus Name oder Kennung, steuerfrei/§ 13b = 0, sonst unbekannt', () => {
  assert.equal(taxRateOf([{ ref: 'account.1_tax_ust_19_skr03' }]), '19');
  assert.equal(taxRateOf([{ ref: 'x', name: '7% USt' }]), '7');
  assert.equal(taxRateOf([{ ref: 'x', name: '0% EU' }]), '0');
  assert.equal(taxRateOf([{ ref: 'x', name: 'Steuerfreie Umsätze' }]), '0');
  assert.equal(taxRateOf([{ ref: 'x', name: '§13b Bauleistung' }]), '0');
  assert.equal(taxRateOf([{ ref: 'x', name: '16% USt' }]), null);
  assert.equal(taxRateOf([]), null);
});
