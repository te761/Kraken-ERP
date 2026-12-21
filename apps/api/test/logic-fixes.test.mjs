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

test('Preisanpassung unter Sperre: erst die fälligen Zeiträume (Stichtage bis zum Beginn vorher angewendet), dann die übrigen Stichtage', () => {
  const s = src('src/contracts/contracts.ts');
  const job = s.slice(s.indexOf('export async function runContractJobs'));
  assert.ok(job.indexOf('pg_advisory_xact_lock') > -1 && job.indexOf('pg_advisory_xact_lock') < job.indexOf('service_contracts_daily'));
  // Logikprüfung 3, Punkt 3: bisher kam die Anpassung zuerst – ein nachträglich berechnetes Quartal vor dem Stichtag bekam schon den neuen Preis
  assert.ok(job.indexOf('invoiceContract(') > -1 && job.indexOf('invoiceContract(') < job.indexOf('applyPriceAdjustment('), 'Rechnungen vor den übrigen Stichtagen');
  const inv = s.slice(s.indexOf('export async function invoiceContract'), s.indexOf('export async function scheduleContract'));
  assert.ok(inv.indexOf('applyPriceAdjustment(tx, c, start)') > -1 && inv.indexOf('applyPriceAdjustment(tx, c, start)') < inv.indexOf('insert(invoices)'), 'Stichtage bis zum Beginn des Zeitraums vor der Rechnung');
});

test('Logikprüfung 3, Punkt 3: Rechnungszeitraum nach Preisstand – Stichtag mitten im Zeitraum teilt ihn, anteilig nach Tagen', () => {
  const { pricePeriods, adjustDates, openPeriodStart } = createRequire(import.meta.url)('../dist/contracts/contracts.js');
  assert.deepEqual(pricePeriods('2026-01-01', '2026-03-31', '2026-03-31', []), [{ from: '2026-01-01', to: '2026-03-31', steps: 0, share: 1 }]);
  // Stichtag am Beginn: kein Abschnitt (die Anpassung gilt schon für den ganzen Zeitraum)
  assert.equal(pricePeriods('2026-01-01', '2026-03-31', '2026-03-31', ['2026-01-01']).length, 1);
  // jährlich, Stichtag 01.07.: 181 Tage alt, 184 Tage neu; der nächste Stichtag liegt nach dem Zeitraum
  const y = pricePeriods('2026-01-01', '2026-12-31', '2026-12-31', ['2026-07-01', '2027-07-01']);
  assert.deepEqual(y.map((p) => [p.from, p.to, p.steps, Math.round(p.share * 365)]), [['2026-01-01', '2026-06-30', 0, 181], ['2026-07-01', '2026-12-31', 1, 184]]);
  // Vertrag endet am 30.09.: der zweite Abschnitt nur bis dahin, Anteile am vollen Jahr
  const e = pricePeriods('2026-01-01', '2026-09-30', '2026-12-31', ['2026-07-01']);
  assert.deepEqual(e.map((p) => [p.to, Math.round(p.share * 365)]), [['2026-06-30', 181], ['2026-09-30', 92]]);
  assert.deepEqual(adjustDates('2025-11-15', '2026-12-20'), ['2025-11-15', '2026-11-15']);
  assert.deepEqual(adjustDates(null, '2026-12-20'), []);
  assert.equal(openPeriodStart({ billingMonths: 3, billingMode: 'arrears', nextInvoiceOn: '2027-01-01' }), '2026-10-01');
  assert.equal(openPeriodStart({ billingMonths: 3, billingMode: 'advance', nextInvoiceOn: '2027-01-01' }), '2027-01-01');
  assert.equal(openPeriodStart({ billingMonths: 0, billingMode: 'advance', nextInvoiceOn: null }), null);
});

test('Logikprüfung 3, Punkt 2: Vertragsrechnung mit § 13b, Skonto und Preisliste des Kunden', () => {
  const inv = src('src/contracts/contracts.ts');
  for (const f of ['reverseCharge: !!partner?.reverseCharge', 'skontoDays: partner?.skontoDays', 'skontoPercent: partner?.skontoPercent', 'priceListId: await partnerPriceList(']) {
    assert.ok(inv.includes(f), f);
  }
});

test('Logikprüfung 3, Punkte 1, 4, 5: Migration (Pause nach Anwesenheit, halber Krankheitstag, Aufmaß mit Rabatt)', () => {
  const m = src('drizzle/0177_logic_audit_3.sql');
  assert.match(m, /CREATE FUNCTION kraken_required_break\(presence int\)/);
  assert.match(m, /deducted := kraken_break_deduction\(worked, brk\)/);
  assert.doesNotMatch(m, /kraken_required_break\(worked\)|kraken_required_break\(total\)|kraken_required_break\(today_min\)/, 'keine Aufrufe mit der gestempelten Zeit allein');
  assert.match(m, /keep_part := CASE WHEN NEW\.day_part <> 'full' AND v\.day_part = 'full'/);
  assert.match(m, /AND NOT \(r\.day_part <> 'full' AND l\.day_part <> 'full' AND l\.day_part <> r\.day_part\)/);
  assert.match(m, /GENERATED ALWAYS AS \(round\(quantity \* unit_price \* \(1 - discount \/ 100\), 2\)\) STORED/);
  assert.match(src('drizzle/meta/_journal.json'), /"0177_logic_audit_3"/);
  assert.doesNotMatch(src('src/attendance/attendance.controller.ts'), /kraken_required_break/);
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

/* ───────────── Eingangsrechnungen: Steuer je Satz auf mehrere Konten (Issue #17) ───────────── */

const { splitTax } = createRequire(import.meta.url)('../dist/billing/tax-split.js');
const sum = (xs) => Math.round(xs.reduce((a, b) => a + b, 0) * 100);

test('Steuer je Satz: zwei Konten mit gleichem Satz ergeben genau die Rechnungssumme (früher ein Cent daneben)', () => {
  const groups = [
    { rate: '19', account: '3400', net: 10.03 },
    { rate: '19', account: '4930', net: 10.03 },
  ];
  // Rechnung: Steuer = round(20,06 × 19 %) = 3,81 → brutto 23,87. Früher je Konto 1,91 + 1,91 = 3,82 → 23,88.
  const lines = splitTax(groups, false);
  assert.equal(sum(lines.map((l) => l.gross)), 2387);
  assert.deepEqual(lines.map((l) => l.account), ['3400', '4930']);
});

test('Steuer je Satz: Reverse-Charge ohne Steuer, mehrere Sätze getrennt, Gutschriften (negativ) von Null weg gerundet', () => {
  assert.equal(sum(splitTax([{ rate: '19', account: null, net: 100 }, { rate: '19', account: '3120', net: 50.5 }], true).map((l) => l.gross)), 15050);
  const mixed = splitTax([{ rate: '19', account: 'a', net: 100 }, { rate: '7', account: 'b', net: 100 }, { rate: '0', account: 'c', net: 10 }], false);
  assert.deepEqual(mixed.map((l) => l.gross), [119, 107, 10]);
  // −0,05 × 19 % = −0,0095 → −0,01 (von Null weg), brutto −0,06
  assert.equal(sum(splitTax([{ rate: '19', account: 'a', net: -0.05 }], false).map((l) => l.gross)), -6);
  // Nettosumme 0 (Gutschrift hebt Zeile auf): keine Steuer, keine Division durch 0
  assert.equal(sum(splitTax([{ rate: '19', account: 'a', net: 5 }, { rate: '19', account: 'b', net: -5 }], false).map((l) => l.gross)), 0);
});

test('Steuer je Satz: 20.000 Zufallsrechnungen – Summe stimmt immer mit der Rechnung überein', () => {
  let x = 20260101;
  const rnd = (n) => ((x = (Math.imul(x, 1103515245) + 12345) >>> 0), x % n);
  for (let t = 0; t < 20_000; t++) {
    const groups = Array.from({ length: 1 + rnd(5) }, () => ({
      rate: ['19', '7', '0'][rnd(3)],
      account: ['3400', '4930', null][rnd(3)],
      net: (rnd(200_000) - 20_000) / 100,
    }));
    const reverse = rnd(8) === 0;
    // Maßstab: Steuer je Satz aus der Summe aller Netto-Beträge dieses Satzes (wie die Datenbank), kaufmännisch gerundet
    let want = 0;
    for (const rate of new Set(groups.map((g) => g.rate))) {
      const n = Math.round(groups.filter((g) => g.rate === rate).reduce((a, g) => a + Math.round(g.net * 100), 0));
      const tax = reverse ? 0 : Math.sign(n) * Math.floor((Math.abs(n) * Number(rate) + 50) / 100);
      want += n + tax;
    }
    const got = sum(splitTax(groups, reverse).map((l) => l.gross));
    assert.equal(got, want, JSON.stringify({ groups, reverse }));
  }
});

/* ───────────── Kontoauszug: Rücklastschriften, Sammelbuchungen, Saldo (Issue #20) ───────────── */

const { parseCamt } = createRequire(import.meta.url)('../dist/billing/payments.js');
const stmt = (entries, closing = '1000.00') => `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"><BkToCstmrStmt><GrpHdr><MsgId>M</MsgId></GrpHdr>
<Stmt><Id>S1</Id><Acct><Id><IBAN>DE89370400440532013000</IBAN></Id></Acct>
<Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">1000.00</Amt><CdtDbtInd>CRDT</CdtDbtInd></Bal>
<Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">${closing}</Amt><CdtDbtInd>CRDT</CdtDbtInd></Bal>
${entries}</Stmt></BkToCstmrStmt></Document>`;

test('camt: Rücklastschrift wird eingelesen (früher übersprungen) – Kunde, Grund und End-to-End-ID', () => {
  const [s] = parseCamt(stmt(`<Ntry><Amt Ccy="EUR">119.00</Amt><CdtDbtInd>DBIT</CdtDbtInd><RvslInd>true</RvslInd><Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>2026-03-05</Dt></BookgDt>
<NtryDtls><TxDtls><Refs><EndToEndId>LL-00007-42</EndToEndId></Refs><RltdPties><Cdtr><Nm>Wir GmbH</Nm></Cdtr><Dbtr><Nm>Kunde KG</Nm></Dbtr><DbtrAcct><Id><IBAN>DE02120300000000202051</IBAN></Id></DbtrAcct></RltdPties>
<RtrInf><Rsn><Cd>AM04</Cd></Rsn></RtrInf></TxDtls></NtryDtls></Ntry>`, '881.00'));
  assert.equal(s.lines.length, 1);
  const l = s.lines[0];
  assert.equal(l.amount, -119);
  assert.equal(l.reversal, true);
  assert.equal(l.returnReason, 'AM04');
  assert.equal(l.endToEndId, 'LL-00007-42');
  assert.equal(l.counterpartyName, 'Kunde KG', 'der Kunde (Zahler der Lastschrift), nicht wir');
  assert.equal(l.counterpartyIban, 'DE02120300000000202051');
  assert.equal(s.balanceGap, 0);
});

test('camt: Sammelbuchung ohne Einzelbeträge wird ein Umsatz (nicht n-mal der ganze Betrag); Saldo-Lücke wird gemeldet', () => {
  const tx = (n) => `<TxDtls><Refs><EndToEndId>E${n}</EndToEndId></Refs><RltdPties><Dbtr><Nm>K${n}</Nm></Dbtr></RltdPties></TxDtls>`;
  const [s] = parseCamt(stmt(`<Ntry><Amt Ccy="EUR">300.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>2026-03-05</Dt></BookgDt>
<NtryDtls>${tx(1)}${tx(2)}${tx(3)}</NtryDtls></Ntry>`, '1250.00'));
  assert.equal(s.lines.length, 1);
  assert.equal(s.lines[0].amount, 300);
  assert.equal(s.lines[0].reversal, false);
  assert.equal(s.balanceGap, -50, 'Endsaldo 1.250 statt 1.300');
});

test('camt: Sammelbuchung mit Einzelbeträgen wird aufgeteilt', () => {
  const tx = (n, a) => `<TxDtls><Amt Ccy="EUR">${a}</Amt><Refs><EndToEndId>E${n}</EndToEndId></Refs></TxDtls>`;
  const [s] = parseCamt(stmt(`<Ntry><Amt Ccy="EUR">300.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>2026-03-05</Dt></BookgDt>
<NtryDtls>${tx(1, '100.00')}${tx(2, '200.00')}</NtryDtls></Ntry>`, '1300.00'));
  assert.deepEqual(s.lines.map((l) => l.amount), [100, 200]);
  assert.equal(s.balanceGap, 0);
});

test('Dubletten-Schlüssel: gleiche Buchungen im Auszug werden durchgezählt, die erste behält den alten Schlüssel', () => {
  const { dedupeKey, dedupeKeys } = createRequire(import.meta.url)('../dist/billing/payments.js');
  const l = { bookingDate: '2026-03-05', amount: 500, bankRef: null, endToEndId: null, counterpartyIban: null, remittance: 'BAR' };
  const other = { ...l, amount: 20 };
  const keys = dedupeKeys('DE89370400440532013000', [l, other, l, l]);
  assert.equal(new Set(keys).size, 4, 'drei gleiche Bareinzahlungen bleiben drei');
  assert.equal(keys[0], dedupeKey('DE89370400440532013000', l), 'wie bisher gespeichert');
  // ein überlappender Auszug mit denselben Buchungen ergibt dieselben Schlüssel (Dublette)
  assert.deepEqual(dedupeKeys('DE89370400440532013000', [l, l]), [keys[0], keys[2]]);
});

/* ───────────── Skonto: nach welchem Tag die Frist entschieden wird (Issue #20, Punkt 6) ───────────── */

test('Skonto-Tag: Buchungstag (Standard), Wertstellung oder der frühere', () => {
  const { skontoDay, settle } = createRequire(import.meta.url)('../dist/billing/payments.js');
  const l = { bookingDate: '2026-03-11', valueDate: '2026-03-10' };
  assert.equal(skontoDay(l, {}), '2026-03-11');
  assert.equal(skontoDay(l, { SKONTO_DATE: 'value' }), '2026-03-10');
  assert.equal(skontoDay(l, { SKONTO_DATE: 'earlier' }), '2026-03-10');
  assert.equal(skontoDay({ bookingDate: '2026-03-11', valueDate: '2026-03-12' }, { SKONTO_DATE: 'earlier' }), '2026-03-11');
  assert.equal(skontoDay({ bookingDate: '2026-03-11', valueDate: null }, { SKONTO_DATE: 'value' }), '2026-03-11');
  assert.equal(skontoDay(l, { SKONTO_DATE: 'unsinn' }), '2026-03-11');
  // Frist bis 10.03.: am Buchungstag 11.03. kein Skonto, nach Wertstellung schon – die Zahlung trägt dann den 10.03.
  const inv = { amountResidual: '100.00', amountTotal: '100.00', skontoUntil: '2026-03-10', skontoAmount: '2.00' };
  assert.deepEqual(settle(inv, 98, '2026-03-11', '2026-03-11'), { date: '2026-03-11', amount: 98 });
  assert.deepEqual(settle(inv, 98, '2026-03-11', '2026-03-10'), { date: '2026-03-10', amount: 98, writeoff: 2, writeoffReason: 'skonto' });
});

test('Logikprüfung 2, Punkt 10: Skonto insgesamt höchstens der vereinbarte Betrag – schon abgezogenes zählt mit', () => {
  const { skontoAllowed, settle } = createRequire(import.meta.url)('../dist/billing/payments.js');
  const inv = { amountResidual: '500.00', amountTotal: '1190.00', skontoUntil: '2026-03-10', skontoAmount: '23.80' };
  assert.equal(skontoAllowed(inv, '2026-03-10'), 23.8, 'noch nichts abgezogen');
  assert.equal(skontoAllowed({ ...inv, skontoTaken: 23.8 }, '2026-03-10'), 0, 'schon ganz abgezogen');
  assert.equal(skontoAllowed({ ...inv, skontoTaken: 10 }, '2026-03-10'), 13.8, 'Rest');
  assert.equal(skontoAllowed({ ...inv, amountResidual: '5.00', skontoTaken: 10 }, '2026-03-10'), 5, 'höchstens der offene Betrag');
  assert.equal(skontoAllowed({ ...inv, skontoTaken: 30 }, '2026-03-10'), 0, 'nie negativ');
  // 476,20 € auf 500 € offen: mit schon genommenem Skonto eine Teilzahlung, kein zweiter Abzug
  assert.deepEqual(settle({ ...inv, skontoTaken: 23.8 }, 476.2, '2026-03-10'), { date: '2026-03-10', amount: 476.2 });
  assert.deepEqual(settle(inv, 476.2, '2026-03-10'), { date: '2026-03-10', amount: 476.2, writeoff: 23.8, writeoffReason: 'skonto' });
});

test('Handlingsfee: fester Satz 19 % ist dokumentiert', () => {
  assert.match(src('src/billing/invoicing.ts'), /Bewusst immer 19 % USt[\s\S]{0,1200}taxRate: '19'/);
});

/* ───────────── SEPA-Lastschrift: Kalender, Mandat, Erst-/Folgelastschrift (Issue #13) ───────────── */

const target = createRequire(import.meta.url)('../dist/billing/target.js');
const { buildPain008 } = createRequire(import.meta.url)('../dist/billing/sepa.js');

test('TARGET2-Kalender: Ostern, Feiertage, Wochenende, Vorlauf', () => {
  const easter = { 2024: '2024-03-31', 2025: '2025-04-20', 2026: '2026-04-05', 2027: '2027-03-28', 2028: '2028-04-16', 2029: '2029-04-01', 2030: '2030-04-21', 2038: '2038-04-25' };
  for (const [y, d] of Object.entries(easter)) assert.equal(target.easterSunday(Number(y)), d, y);
  for (const d of ['2026-01-01', '2026-04-03', '2026-04-06', '2026-05-01', '2026-12-25', '2026-12-26', '2026-11-21', '2026-11-22']) assert.equal(target.isTargetDay(d), false, d);
  // keine weiteren deutschen Feiertage: Pfingstmontag, 3. Oktober, Heiligabend sind TARGET-Tage
  for (const d of ['2026-05-25', '2026-10-05', '2026-12-24', '2026-12-28', '2026-11-20']) assert.equal(target.isTargetDay(d), true, d);
  assert.equal(target.targetDayAfter('2026-12-24', 1), '2026-12-28', 'über Weihnachten');
  assert.equal(target.targetDayAfter('2026-04-02', 1), '2026-04-07', 'über Ostern');
  assert.equal(target.targetDayAfter('2026-11-21', 0), '2026-11-23', 'Samstag → Montag');
  assert.equal(target.earliestCollection('2026-11-20'), '2026-11-23', 'Freitag eingereicht → Montag frühestens');
});

test('Mandat: 36 Monate nach letztem Einzug (bzw. Unterschrift) erloschen', () => {
  assert.equal(target.mandateExpired(null, '2023-11-20', '2026-11-20'), false, 'genau 36 Monate');
  assert.equal(target.mandateExpired(null, '2023-11-19', '2026-11-20'), true);
  assert.equal(target.mandateExpired('2024-06-01', '2010-01-01', '2026-11-20'), false, 'letzter Einzug zählt');
  assert.equal(target.mandateExpired('2023-06-01', '2010-01-01', '2026-11-20'), true);
});

test('pain.008: Erst- und Folgelastschriften in getrennten Sammlern, Kontrollsummen stimmen (5.000 Zufallsläufe)', () => {
  const creditor = { name: 'Testfirma GmbH', iban: 'DE89370400440532013000', creditorId: 'DE98ZZZ09999999999' };
  const tx = (i, amount, seqType) => ({ endToEndId: `LL-1-${i}`, amount, mandateRef: `M-${i}`, mandateDate: '2026-01-01', debtorName: `K ${i}`, iban: 'DE02120300000000202051', remittance: `RE ${i}`, seqType });
  const parse = (xml) => new XMLParser({ removeNSPrefix: true, isArray: (n) => n === 'PmtInf' || n === 'DrctDbtTxInf' }).parse(xml).Document.CstmrDrctDbtInitn;
  let x = 7;
  const rnd = (n) => ((x = (Math.imul(x, 1103515245) + 12345) >>> 0), x % n);
  for (let t = 0; t < 5000; t++) {
    const txs = Array.from({ length: 1 + rnd(12) }, (_, i) => tx(i, (1 + rnd(500_000)) / 100, rnd(3) === 0 ? 'FRST' : 'RCUR'));
    const doc = parse(buildPain008({ creditor, executionDate: '2026-11-23', messageId: 'LL-1', transactions: txs }));
    const cents = (ts) => ts.reduce((a, b) => a + Math.round(Number(b.amount ?? b.InstdAmt?.['#text'] ?? b.InstdAmt) * 100), 0);
    assert.equal(Math.round(Number(doc.GrpHdr.CtrlSum) * 100), cents(txs));
    assert.equal(Number(doc.GrpHdr.NbOfTxs), txs.length);
    const seqs = doc.PmtInf.map((p) => p.PmtTpInf.SeqTp);
    assert.deepEqual(seqs, ['FRST', 'RCUR'].filter((s) => txs.some((t) => t.seqType === s)));
    for (const p of doc.PmtInf) {
      const mine = txs.filter((t) => t.seqType === p.PmtTpInf.SeqTp);
      assert.equal(Number(p.NbOfTxs), mine.length);
      assert.equal(p.DrctDbtTxInf.length, mine.length);
      assert.equal(Math.round(Number(p.CtrlSum) * 100), cents(mine));
    }
    assert.equal(new Set(doc.PmtInf.map((p) => p.PmtInfId)).size, doc.PmtInf.length, 'eindeutige PmtInfId');
  }
  // ohne Angabe wie bisher: ein Sammler RCUR
  const one = parse(buildPain008({ creditor, executionDate: '2026-11-23', messageId: 'LL-2', transactions: [{ ...tx(1, 10), seqType: undefined }] }));
  assert.deepEqual(one.PmtInf.map((p) => p.PmtTpInf.SeqTp), ['RCUR']);
});

test('Versandgrenze: Standard 200/Stunde und 1000/Tag, 0 = aus, Unsinn fällt auf den Standard', () => {
  const { mailLimits } = createRequire(import.meta.url)('../dist/billing/mailing.js');
  assert.deepEqual(mailLimits({}), { hour: 200, day: 1000 });
  assert.deepEqual(mailLimits({ MAIL_LIMIT_HOUR: '50', MAIL_LIMIT_DAY: '0' }), { hour: 50, day: 0 });
  assert.deepEqual(mailLimits({ MAIL_LIMIT_HOUR: 'viel', MAIL_LIMIT_DAY: '-1' }), { hour: 200, day: 1000 });
  assert.deepEqual(mailLimits({ MAIL_LIMIT_HOUR: ' ', MAIL_LIMIT_DAY: '2.5' }), { hour: 200, day: 1000 });
});

test('Empfänger-Regel: Standard alle; „known“ mit erlaubten Domains (ungültige verworfen)', () => {
  const { recipientPolicy } = createRequire(import.meta.url)('../dist/billing/mailing.js');
  assert.deepEqual(recipientPolicy({}), { mode: 'any', domains: [] });
  assert.deepEqual(recipientPolicy({ MAIL_RECIPIENTS: 'Known', MAIL_ALLOWED_DOMAINS: '@Firma.de, partner.de;kaputt, x' }), { mode: 'known', domains: ['firma.de', 'partner.de'] });
  assert.equal(recipientPolicy({ MAIL_RECIPIENTS: 'irgendwas' }).mode, 'any');
});

/* Issue #2 */
const { taxCents, netPrice } = createRequire(import.meta.url)('../dist/billing/xrechnung.js');

test('XRechnung: Steuer je Satz in ganzen Cent wie die Datenbank, auch bei Sätzen mit Nachkommastellen', () => {
  assert.equal(taxCents(4500n, 10.7), 482n, '45,00 × 10,7 % = 4,815 → 4,82 (Fließkomma ergab 4,81)');
  assert.equal(taxCents(50n, 7), 4n, '0,50 × 7 % = 0,035 → 0,04');
  assert.equal(taxCents(100500n, 19), 19095n);
  assert.equal(taxCents(-4500n, 10.7), -482n, 'negativ symmetrisch (Gutschrift)');
  // gegen exakte Rechnung: alle Beträge bis 3000 € in Cent, übliche und krumme Sätze
  for (const rate of [7, 19, 5.5, 10.7, 16]) {
    for (let c = 1n; c < 300000n; c += 7n) {
      const exact = (c * BigInt(Math.round(rate * 100)) * 2n + 10000n) / 20000n;
      assert.equal(taxCents(c, rate), exact, `${c} Cent zu ${rate} %`);
    }
  }
});

test('XRechnung: Nettopreis nach Rabatt genau, Menge × Nettopreis = Zeilensumme', () => {
  assert.equal(netPrice(0.35, 33), '0.2345');
  assert.equal(netPrice(1.37, 12.5), '1.19875');
  assert.equal(netPrice(100, 0), '100.00');
  assert.equal(netPrice(19.99, 10), '17.991');
  const party = { street: 'Markt 1', zip: '44147', city: 'Dortmund', countryCode: 'DE', email: 'a@b.example', vatId: null };
  const line = (quantity, unitPrice, discount, taxRate, subtotal) => ({ description: 'Pos', quantity, unitSymbol: null, unitPrice, discount, taxRate, subtotal });
  const inv = (lines, amountUntaxed, amountTax) => ({
    number: 'RE-1', kind: 'invoice', invoiceType: 'standard', invoiceDate: '2024-05-06', dueDate: '2024-06-05', serviceStart: null, serviceEnd: null,
    buyerReference: null, customerRef: null, frameOrderRef: null, projectName: null, reverseCharge: false, note: null,
    amountUntaxed, amountTax, amountTotal: Math.round((amountUntaxed + amountTax) * 100) / 100,
    seller: { name: 'Muster GmbH', ...party, vatId: 'DE123456789', iban: 'DE89370400440532013000', bic: null, taxNumber: null, phone: '1', contactName: 'X' },
    buyer: { name: 'Kunde', ...party }, lines,
  });
  // Datenbank: round(3 × 0,35 × 0,67) = 0,70 und round(1234,5 × 1,37 × 0,875) = 1479,86; Steuer round(1480,56 × 19 %) = 281,31
  const ok = buildXRechnung(inv([line(3, 0.35, 33, 19, 0.7), line(1234.5, 1.37, 12.5, 19, 1479.86)], 1480.56, 281.31));
  assert.match(ok.xml, /<ram:NetPriceProductTradePrice><ram:ChargeAmount>0\.2345<\/ram:ChargeAmount>/);
  assert.match(ok.xml, /<ram:ActualAmount>0\.1155<\/ram:ActualAmount>/, 'Nachlass = Brutto − Netto');
  assert.match(ok.xml, /<ram:CalculatedAmount>281\.31<\/ram:CalculatedAmount>/);
  assert.ok(!ok.warnings.some((w) => /Steuer je Satz|Menge × Preis/.test(w)), ok.warnings.join('\n'));
  // passt die Rechnung selbst nicht, sagt es der Export
  const bad = buildXRechnung(inv([line(3, 0.35, 33, 19, 0.69)], 0.69, 0.14));
  assert.ok(bad.warnings.some((w) => /Menge × Preis ergibt 0\.70/.test(w)), bad.warnings.join('\n'));
  assert.ok(bad.warnings.some((w) => /Steuer je Satz \(0\.13\)/.test(w)), bad.warnings.join('\n'));
});

test('Mahnschreiben prüft selbst Fälligkeit und offenen Betrag (nicht nur die Aktion)', () => {
  const f = src('src/billing/invoicing.ts');
  const body = f.slice(f.indexOf('export async function dunningLetter'), f.indexOf('/* ───────────── DATEV: Buchungsstapel'));
  assert.doesNotMatch(body, /dueDate!/, 'kein ! auf dem Fälligkeitsdatum');
  assert.match(body, /ohne Fälligkeit keine Mahnung/);
  assert.match(body, /Gemahnt werden nur gebuchte, offene Rechnungen/);
});

test('Benachrichtigungen ohne Mailserver bleiben offen; nach dem Einrichten wird nur Frisches nachgeschickt (Issue #7)', () => {
  const { backlogDays } = createRequire(import.meta.url)('../dist/notify/mailer.js');
  assert.equal(backlogDays({}), 7);
  assert.equal(backlogDays({ MAIL_BACKLOG_DAYS: '30' }), 30);
  assert.equal(backlogDays({ MAIL_BACKLOG_DAYS: '0' }), 0);
  assert.equal(backlogDays({ MAIL_BACKLOG_DAYS: 'x' }), 7);
  const s = src('src/notify/mailer.ts');
  assert.doesNotMatch(s, /email_state = 'skipped'[^;]*Kein Mailserver/, 'nicht mehr als übersprungen markieren');
  assert.match(s, /if \(!mailConfigured\(\)\) return res;/);
});
