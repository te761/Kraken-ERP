/**
 * SEPA-Dateien gegen die offiziellen ISO-20022-Schemas (ohne Datenbank): Überweisung pain.001.001.09 (Zahlungslauf) und
 * Basislastschrift pain.008.001.08 (Lastschrift-Lauf). Geprüft wird mit xmllint oder, wo es fehlt, mit Python und lxml (installiert
 * scripts/test.sh für die E-Rechnungs-Prüfung); ohne beides werden die Schemaprüfungen übersprungen.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { buildPain001, buildPain008 } = require('../dist/billing/sepa');
const XSD = path.join(import.meta.dirname, 'fixtures', 'sepa');

const works = (cmd, args) => {
  try {
    execFileSync(cmd, args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
const LXML = `import sys
from lxml import etree
schema = etree.XMLSchema(etree.parse(sys.argv[1]))
doc = etree.parse(sys.argv[2])
if not schema.validate(doc):
    sys.stderr.write(str(schema.error_log))
    sys.exit(1)`;
const tool = works('xmllint', ['--version']) ? 'xmllint' : works('python3', ['-I', '-c', 'import lxml']) ? 'lxml' : null;
const skip = !tool && 'weder xmllint noch Python mit lxml vorhanden';
const dir = mkdtempSync(path.join(tmpdir(), 'sepa-schema-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

/** liefert null, wenn die Datei zum Schema passt, sonst die Meldungen des Prüfwerkzeugs */
function validate(xml, schema) {
  const file = path.join(dir, `${schema}-${Math.random().toString(36).slice(2)}.xml`);
  writeFileSync(file, xml);
  const xsd = path.join(XSD, `${schema}.xsd`);
  try {
    if (tool === 'xmllint') execFileSync('xmllint', ['--noout', '--schema', xsd, file], { stdio: 'pipe' });
    else execFileSync('python3', ['-I', '-c', LXML, xsd, file], { stdio: 'pipe' });
    return null;
  } catch (e) {
    return String(e.stderr);
  }
}

const transfer = (over = {}) => ({
  debtor: { name: 'Muster Tiefbau GmbH & Co. KG', iban: 'DE02 1203 0000 0000 2020 51', bic: 'BYLADEM1001' },
  executionDate: '2026-12-17',
  messageId: 'UL-00001',
  transactions: [
    { endToEndId: 'UL-00001-1', amount: 1166.2, creditorName: 'Baustoffe Müller & Söhne GmbH', iban: 'DE89370400440532013000', bic: 'COBADEFFXXX', remittance: 'Rechnung 4711 vom 01.12.2026, abzgl. 23,80 EUR Skonto' },
    { endToEndId: 'UL-00001-2', amount: 0.1, creditorName: 'Kies <Sand> "Ruhr"', iban: 'de02100100100006820101', bic: null, remittance: 'Rechnung X-1' },
    { endToEndId: 'UL-00001-3', amount: 0.2, creditorName: 'Ohne gültige BIC', iban: 'DE02100100100006820101', bic: 'falsch', remittance: 'Rechnung X-2' },
  ],
  ...over,
});

test('pain.001: Überweisungen mit und ohne BIC passen zum Schema; Summen in Cent, SEPA-Zeichensatz', { skip }, () => {
  const xml = buildPain001(transfer());
  assert.equal(validate(xml, 'pain.001.001.09'), null);
  assert.match(xml, /<NbOfTxs>3<\/NbOfTxs>/);
  assert.equal(xml.match(/<CtrlSum>1166\.50<\/CtrlSum>/g)?.length, 2, 'Kopf und Sammler: 1166,20 + 0,10 + 0,20 exakt');
  assert.match(xml, /<ReqdExctnDt><Dt>2026-12-17<\/Dt><\/ReqdExctnDt>/);
  assert.match(xml, /<Nm>Baustoffe Mueller \+ Soehne GmbH<\/Nm>/);
  assert.match(xml, /<Nm>Kies Sand Ruhr<\/Nm>/, 'unerlaubte Zeichen entfernt');
  assert.match(xml, /<DbtrAcct><Id><IBAN>DE02120300000000202051<\/IBAN>/, 'IBAN ohne Leerzeichen');
  assert.match(xml, /<IBAN>DE02100100100006820101<\/IBAN>/, 'IBAN in Großbuchstaben');
  assert.equal(xml.match(/<CdtrAgt>/g)?.length, 1, 'Kreditinstitut des Empfängers nur mit gültiger BIC');
});

test('pain.001: Unternehmen ohne BIC (NOTPROVIDED) passt zum Schema', { skip }, () => {
  const xml = buildPain001(transfer({ debtor: { name: 'Firma', iban: 'DE02120300000000202051', bic: null } }));
  assert.equal(validate(xml, 'pain.001.001.09'), null);
  assert.match(xml, /<DbtrAgt><FinInstnId><Othr><Id>NOTPROVIDED<\/Id><\/Othr><\/FinInstnId><\/DbtrAgt>/);
});

test('pain.001: ohne Zeilen, mit ungültiger IBAN oder Betrag 0 keine Datei', () => {
  assert.throws(() => buildPain001(transfer({ transactions: [] })), /Keine Überweisungen/);
  assert.throws(() => buildPain001(transfer({ debtor: { name: 'Firma', iban: 'DE00120300000000202051' } })), /IBAN des Unternehmens/);
  assert.throws(() => buildPain001(transfer({ transactions: [{ ...transfer().transactions[0], iban: 'DE89370400440532013001' }] })), /Ungültige IBAN bei Baustoffe/);
  assert.throws(() => buildPain001(transfer({ transactions: [{ ...transfer().transactions[0], amount: 0 }] })), /größer 0/);
});

test('pain.008: Erst- und Folgelastschrift in zwei Sammlern passen zum Schema', { skip }, () => {
  const xml = buildPain008({
    creditor: { name: 'Muster Tiefbau GmbH', iban: 'DE02120300000000202051', bic: 'BYLADEM1001', creditorId: 'DE98ZZZ09999999999' },
    executionDate: '2026-12-18',
    messageId: 'LL-00001',
    transactions: [
      { endToEndId: 'LL-00001-1', amount: 119, mandateRef: 'K-100042', mandateDate: '2026-01-02', debtorName: 'Bäckerei Müller', iban: 'DE89370400440532013000', bic: null, remittance: 'Rechnung RE-2026-00001', seqType: 'FRST' },
      { endToEndId: 'LL-00001-2', amount: 50, mandateRef: 'K-100043', mandateDate: '2026-01-02', debtorName: 'Kunde B', iban: 'DE02100100100006820101', bic: 'COBADEFFXXX', remittance: 'Rechnung RE-2026-00002' },
    ],
  });
  assert.equal(validate(xml, 'pain.008.001.08'), null);
  assert.match(xml, /<SeqTp>FRST<\/SeqTp>/);
  assert.match(xml, /<SeqTp>RCUR<\/SeqTp>/);
  assert.match(xml, /<PmtInfId>LL-00001-FRST<\/PmtInfId>/);
});
