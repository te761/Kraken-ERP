/** Welche Absender dürfen an ein Ticket antworten (helpdesk/sender.ts) – ohne Datenbank. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { normalizeEmail, splitAddresses, senderBelongs, stripTicketRef } = createRequire(import.meta.url)('../dist/helpdesk/sender.js');
const { TICKET_REF } = createRequire(import.meta.url)('../dist/helpdesk/helpdesk.js');

test('Adressen werden vereinheitlicht (Name, Groß/klein, Leerzeichen)', () => {
  assert.equal(normalizeEmail('Anna Meier <Anna.Meier@Firma.DE>'), 'anna.meier@firma.de');
  assert.equal(normalizeEmail('  hans@x.de '), 'hans@x.de');
  assert.equal(normalizeEmail('"Meier, Anna" <a@x.de>'), 'a@x.de');
  for (const bad of ['', null, undefined, 'kein mail', '@x.de', 'a@', 'a b@x.de c']) assert.equal(normalizeEmail(bad), '', String(bad));
  assert.deepEqual(splitAddresses('rechnung@a.de, Buchhaltung@A.de; extra@a.de'), ['rechnung@a.de', 'buchhaltung@a.de', 'extra@a.de']);
});

test('Absender gehört zum Ticket nur mit einer Adresse des Tickets', () => {
  const addr = ['kontakt@kunde.example', 'Chef@Kunde.example', 'support@testfirma.example'];
  assert.equal(senderBelongs(addr, 'Kontakt@Kunde.example'), true);
  assert.equal(senderBelongs(addr, 'Der Chef <chef@kunde.example>'), true);
  assert.equal(senderBelongs(addr, 'fremd@angreifer.example'), false, 'Ticketnummer allein genügt nicht');
  assert.equal(senderBelongs(addr, 'kontakt@kunde.example.angreifer.example'), false, 'keine Teiltreffer');
  assert.equal(senderBelongs(addr, 'xkontakt@kunde.example'), false);
  assert.equal(senderBelongs(addr, null), false);
  assert.equal(senderBelongs(addr, ''), false, 'ohne erkennbaren Absender nie');
  assert.equal(senderBelongs([], 'kontakt@kunde.example'), false, 'Ticket ohne bekannte Adressen: keine Anlagerung');
});

test('Fremde Ticketnummer wird aus dem Titel des neuen Tickets genommen', () => {
  assert.equal(stripTicketRef('AW: [TK-00012] Heizung fällt aus', TICKET_REF), 'AW: Heizung fällt aus');
  assert.equal(stripTicketRef('[TK-00012]', TICKET_REF), '');
  assert.equal(stripTicketRef('Heizung', TICKET_REF), 'Heizung');
});
