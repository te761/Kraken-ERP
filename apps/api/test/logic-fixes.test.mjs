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
  assert.ok(j.entries.some((e) => e.tag === '0121_logic_fixes'), '0121 im Journal');
  assert.ok(j.entries.some((e) => e.tag === '0122_inventory_close_logic'), '0122 im Journal');
});

test('Monatsfreigabe überspringt die eigene Leistung', () => {
  assert.match(src('src/models/performance.ts'), /employee_id NOT IN \(SELECT e\.id FROM employees e WHERE e\.user_id = \$\{ctx\.user\.id\}\)/);
});

/* ───────────── XRechnung bei Lastschrift (Issue #17) ───────────── */

const { buildXRechnung } = createRequire(import.meta.url)('../dist/billing/xrechnung.js');
const { XMLParser } = createRequire(import.meta.url)('fast-xml-parser');

const party = { name: 'Muster GmbH', street: 'Weg 1', zip: '12345', city: 'Stadt', countryCode: 'DE', email: 'a@b.de', vatId: 'DE123456789' };
const invoice = (extra = {}) => ({
  number: 'RE-2026-00001', kind: 'invoice', invoiceType: 'standard', invoiceDate: '2026-03-01', dueDate: '2026-03-15',
  serviceStart: null, serviceEnd: null, buyerReference: null, customerRef: null, frameOrderRef: null, projectName: null,
  reverseCharge: false, note: null, amountUntaxed: 100, amountTax: 19, amountTotal: 119,
  seller: { ...party, name: 'Verkäufer', iban: 'DE02120300000000202051', bic: 'BYLADEM1001', taxNumber: null, phone: '1', contactName: 'V' },
  buyer: party,
  lines: [{ description: 'Leistung', quantity: 1, unitSymbol: 'h', unitPrice: 100, discount: 0, taxRate: 19, subtotal: 100 }],
  ...extra,
});

test('XRechnung: Überweisung nennt das Konto des Verkäufers (Zahlart 58)', () => {
  const { xml } = buildXRechnung(invoice());
  assert.match(xml, /<ram:TypeCode>58<\/ram:TypeCode><ram:PayeePartyCreditorFinancialAccount><ram:IBANID>DE02120300000000202051/);
  assert.doesNotMatch(xml, /DirectDebitMandateID|CreditorReferenceID|PayerPartyDebtorFinancialAccount/);
  assert.match(xml, /Zahlbar ohne Abzug bis 15\.03\.2026/);
});

test('XRechnung: Lastschrift nennt Mandat, Gläubiger-ID und Konto des Kunden (Zahlart 59) statt Überweisung', () => {
  const { xml } = buildXRechnung(invoice({ debit: { mandateRef: 'M-0001', creditorId: 'DE98ZZZ09999999999', iban: 'DE89 3704 0044 0532 0130 00' } }));
  assert.match(xml, /<ram:TypeCode>59<\/ram:TypeCode><ram:PayerPartyDebtorFinancialAccount><ram:IBANID>DE89370400440532013000<\/ram:IBANID>/);
  assert.match(xml, /<ram:CreditorReferenceID>DE98ZZZ09999999999<\/ram:CreditorReferenceID>/);
  assert.match(xml, /<ram:DirectDebitMandateID>M-0001<\/ram:DirectDebitMandateID>/);
  assert.match(xml, /zum 15\.03\.2026 per SEPA-Basislastschrift eingezogen/);
  assert.doesNotMatch(xml, /<ram:TypeCode>58<\/ram:TypeCode>|Zahlbar ohne Abzug|PayeePartyCreditorFinancialAccount/, 'keine Überweisungsangaben mehr');
  // Reihenfolge nach dem Schema: CreditorReferenceID vor PaymentReference, Mandat innerhalb der Zahlungsbedingungen
  assert.ok(xml.indexOf('CreditorReferenceID') < xml.indexOf('<ram:PaymentReference>'));
  assert.ok(xml.indexOf('<ram:DueDateDateTime>') < xml.indexOf('DirectDebitMandateID'));
  assert.ok(new XMLParser({ removeNSPrefix: true }).parse(xml).CrossIndustryInvoice, 'wohlgeformtes XML');
});
