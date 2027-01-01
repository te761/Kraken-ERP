/** Fehlerantworten verraten keine Datenbank-Werte (Issue #7). Ohne Datenbank: der echte ErrorFilter mit nachgebauten pg-Fehlern. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { ErrorFilter, uniqueField } = createRequire(import.meta.url)('../dist/core/errors.js');

const run = (cause) => {
  let status = 0;
  let body;
  const res = { status(s) { status = s; return this; }, json(b) { body = b; return this; } };
  const host = { switchToHttp: () => ({ getResponse: () => res }) };
  new ErrorFilter().catch(Object.assign(new Error('Failed query: insert into …'), { cause }), host);
  return { status, body, text: JSON.stringify(body) };
};

test('Eindeutigkeit verletzt: 409, Feld markiert, aber kein Wert, keine Tabelle, keine Bedingung', () => {
  const r = run({ code: '23505', constraint: 'partners_vat_id_unique', table: 'partners', detail: 'Key (vat_id)=(DE811234567) already exists.' });
  assert.equal(r.status, 409);
  assert.deepEqual(r.body, { message: 'Dieser Wert ist bereits vergeben', fields: { vatId: 'Dieser Wert ist bereits vergeben' } });
  for (const leak of ['DE811234567', 'partners', 'vat_id', 'Key', 'detail']) assert.ok(!r.text.includes(leak), leak);
  const login = run({ code: '23505', constraint: 'users_login_uq', detail: 'Key (lower((login)::text))=(chef@andere-firma.de) already exists.' });
  assert.ok(!login.text.includes('andere-firma'));
  assert.deepEqual(login.body.fields, { login: 'Dieser Wert ist bereits vergeben' });
});

test('Prüfbedingung und Fremdschlüssel: keine Zeile, kein Wert', () => {
  const check = run({ code: '23514', constraint: 'debit_runs_state_ck', detail: 'Failing row contains (7, LL-00005, x, 2026-11-23, 307.00).' });
  assert.equal(check.status, 400);
  assert.deepEqual(check.body, { message: 'Ein Wert passt nicht zu den Regeln (z. B. Datum vor Beginn oder negativer Betrag)' });
  const fk = run({ code: '23503', detail: 'Key (partner_id)=(4711) is not present in table "partners".' });
  assert.equal(fk.status, 409);
  assert.ok(!fk.text.includes('4711') && !fk.text.includes('partners'));
});

test('Feld aus dem Schlüssel: Unternehmensspalte übersprungen, Ausdrücke erkannt, Unbekanntes ohne Feld', () => {
  assert.equal(uniqueField('Key (company_id, debitor_number)=(1, 10001) already exists.'), 'debitorNumber');
  assert.equal(uniqueField('Key (lower(login))=(x) already exists.'), 'login');
  assert.equal(uniqueField('Key (md5(name))=(x) already exists.'), undefined);
  assert.equal(uniqueField(undefined), undefined);
});

test('Ungültige Nummer in der Adresse: deutsche Meldung statt der englischen von Nest', async () => {
  const { ParseIntPipe } = createRequire(import.meta.url)('@nestjs/common');
  const err = await new ParseIntPipe().transform('abc', { type: 'param' }).catch((e) => e);
  let body;
  const res = { status: () => res, json: (b) => (body = b) };
  new ErrorFilter().catch(err, { switchToHttp: () => ({ getResponse: () => res }) });
  assert.deepEqual(body, { message: 'Diese Adresse ist ungültig' });
});
