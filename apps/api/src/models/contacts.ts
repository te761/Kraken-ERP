import { partnerBanks, partners } from '../db/schema';
import { UserError } from '../core/errors';
import { defineModel, HookContext } from '../core/model';
import { nextFreeNumber } from '../core/sequences';
import { COUNTRIES } from './base';
import { anonymizedAtField, privacyAction } from './privacy';

const COUNTRY_NAME = (code: string) => (COUNTRIES.find(([k]) => k === code)?.[1] ?? code).toUpperCase();
import { normalizeIban } from './iban';
import { validMandateRef } from '../billing/sepa';

/** Mandatsreferenz: nur SEPA-Zeichen (sonst lehnt die Bank die Datei ab) */
function checkMandate(data: Record<string, unknown>) {
  if (typeof data.mandateRef === 'string' && data.mandateRef.trim() && !validMandateRef(data.mandateRef.trim())) {
    throw new UserError('Die Mandatsreferenz darf nur Buchstaben, Ziffern und + ? / - : ( ) . , \' enthalten (höchstens 35 Zeichen)', 400, { mandateRef: 'Unerlaubte Zeichen' });
  }
  if (typeof data.mandateRef === 'string') data.mandateRef = data.mandateRef.trim() || null;
}

/** DATEV-Personenkonten: Debitoren 10000–69999, Kreditoren 70000–99999 (SKR03/04-Standard). */
async function assignDatevNumbers(data: Record<string, unknown>, old: Record<string, unknown>, ctx: HookContext) {
  const merged = { ...old, ...data };
  if (merged.isCustomer && merged.debitorNumber == null) data.debitorNumber = Number(await nextFreeNumber(ctx.tx, 'debitor', partners.debitorNumber));
  if (merged.isSupplier && merged.creditorNumber == null) data.creditorNumber = Number(await nextFreeNumber(ctx.tx, 'creditor', partners.creditorNumber));
}

export const partnerModel = defineModel({
  name: 'partner',
  label: 'Kontakt',
  labelPlural: 'Kontakte',
  app: 'Kontakte',
  icon: 'users',
  table: partners,
  displayField: 'name',
  companyField: 'companyId',
  pdfAddress: (r) => [
    r.parentId ? (r._display as Record<string, string>)?.parentId : null,
    r.parentId ? `z. Hd. ${r.name}` : (r.name as string),
    r.street as string,
    r.street2 as string,
    [r.zip, r.city].filter(Boolean).join(' '),
    r.countryCode && r.countryCode !== 'DE' ? COUNTRY_NAME(r.countryCode as string) : null,
  ],
  groups: [
    { key: 'main', label: 'Allgemein' },
    { key: 'address', label: 'Adresse' },
    { key: 'comm', label: 'Kommunikation' },
    { key: 'sales', label: 'Verkauf & Einkauf' },
    { key: 'contacts', label: 'Ansprechpartner' },
    { key: 'banks', label: 'Bankverbindungen' },
    { key: 'payment', label: 'Zahlung (Lastschrift)' },
    { key: 'security', label: 'Sicherheitseinbehalt und Bauabzugsteuer' },
    { key: 'devices', label: 'Geräte beim Kunden' },
    { key: 'leads', label: 'Vertrieb' },
    { key: 'notes', label: 'Notizen' },
  ],
  fields: {
    name: { label: 'Name', type: 'char', required: true, list: true, search: true, group: 'main' },
    isCompany: { label: 'Ist ein Unternehmen', type: 'bool', group: 'main' },
    parentId: {
      label: 'Gehört zu',
      type: 'many2one',
      relation: 'partner',
      list: true,
      group: 'main',
      showIf: { isCompany: false },
    },
    function: { label: 'Funktion', type: 'char', group: 'main', showIf: { isCompany: false } },
    ref: {
      label: 'Kontaktnummer',
      type: 'char',
      maxLength: 50,
      list: true,
      search: true,
      group: 'main',
      help: 'Wird automatisch vergeben, wenn leer',
    },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main', help: 'Leer = in allen Unternehmen sichtbar' },
    street: { label: 'Straße', type: 'char', group: 'address' },
    street2: { label: 'Adresszusatz', type: 'char', group: 'address' },
    zip: { label: 'PLZ', type: 'char', maxLength: 20, list: true, search: true, group: 'address' },
    city: { label: 'Ort', type: 'char', list: true, search: true, group: 'address' },
    countryCode: { label: 'Land', type: 'selection', options: COUNTRIES, group: 'address' },
    email: { label: 'E-Mail', type: 'email', list: true, search: true, group: 'comm' },
    phone: { label: 'Telefon', type: 'phone', list: true, search: true, group: 'comm' },
    mobile: { label: 'Mobil', type: 'phone', search: true, group: 'comm' },
    website: { label: 'Website', type: 'url', group: 'comm' },
    isCustomer: { label: 'Kunde', type: 'bool', list: true, group: 'sales' },
    isSupplier: { label: 'Lieferant', type: 'bool', list: true, group: 'sales' },
    vatId: { label: 'USt-IdNr.', type: 'char', maxLength: 30, search: true, group: 'sales' },
    debitorNumber: { label: 'Debitorennummer (DATEV)', type: 'int', group: 'sales', help: 'Wird für Kunden automatisch vergeben' },
    creditorNumber: { label: 'Kreditorennummer (DATEV)', type: 'int', group: 'sales', help: 'Wird für Lieferanten automatisch vergeben' },
    supplierDiscountIds: { label: 'Rabattgruppen (Einkauf)', type: 'one2many', relation: 'supplier_discount', inverse: 'partnerId', group: 'sales', showIf: { isSupplier: true } },
    paymentTermDays: { label: 'Zahlungsziel (Tage)', type: 'int', group: 'sales' },
    priceListId: {
      label: 'Preisliste',
      type: 'many2one',
      relation: 'price_list',
      group: 'sales',
      showIf: { isCustomer: true },
      // der Name verrät oft schon den Rabatt („Wohnungsbau −5 %“): nur wer Preislisten sieht
      restricted: { perm: 'price_list.read' },
      help: 'Kundenpreise und Rabatte (z. B. Rahmenvertrag oder Kundengruppe) – gilt für neue Angebote, Rechnungen und Vertragspositionen',
    },
    skontoDays: { label: 'Skonto bei Zahlung binnen (Tage)', type: 'int', group: 'sales', help: 'z. B. 10 Tage ab Rechnungsdatum – gilt für neue Rechnungen; bei Lieferanten zieht der Zahlungslauf das Skonto ab, solange die Frist läuft' },
    skontoPercent: { label: 'Skonto (%)', type: 'decimal', group: 'sales', help: 'z. B. 2' },
    invoiceEmail: {
      label: 'Rechnungen an (E-Mail)',
      type: 'char',
      maxLength: 300,
      group: 'sales',
      help: 'Rechnungen und Mahnungen per E-Mail; mehrere Adressen mit Komma. Leer = E-Mail oben',
    },
    reverseCharge: {
      label: 'Bauleistung § 13b UStG',
      type: 'bool',
      group: 'sales',
      help: 'Kunde ist selbst Bauleister: Rechnungen ohne Umsatzsteuer (Reverse Charge)',
    },
    buyerReference: { label: 'Leitweg-ID / Käuferreferenz', type: 'char', maxLength: 100, group: 'sales', help: 'Für XRechnung an öffentliche Auftraggeber' },
    retentionPercent: {
      label: 'Sicherheitseinbehalt (%)',
      type: 'decimal',
      group: 'security',
      help: 'Vereinbarter Einbehalt, z. B. 5 – Vorgabe für neue Aufträge, Bestellungen und Rechnungen. Kunde: er behält ihn von unseren Rechnungen ein; Lieferant: wir von seinen',
    },
    retentionYears: { label: 'Gewährleistung (Jahre)', type: 'int', group: 'security', showIf: { retentionPercent: { not: null } }, help: 'So lange läuft der Einbehalt; leer = 5 (VOB/B: 4)' },
    constructionServices: {
      label: 'Erbringt Bauleistungen (§ 48 EStG)',
      type: 'bool',
      group: 'security',
      showIf: { isSupplier: true },
      help: 'Eingangsrechnungen sind Bauleistungen: ohne gültige Freistellungsbescheinigung und über der Freigrenze behalten wir 15 % Bauabzugsteuer ein',
    },
    taxOffice: { label: 'Zuständiges Finanzamt', type: 'char', maxLength: 100, group: 'security', showIf: { constructionServices: true }, help: 'z. B. „Finanzamt Essen-Süd“ – dort wird die einbehaltene Bauabzugsteuer angemeldet und gezahlt' },
    taxNumber: { label: 'Steuernummer', type: 'char', maxLength: 30, group: 'security', showIf: { constructionServices: true } },
    taxExemptionIds: { label: 'Freistellungsbescheinigungen', type: 'one2many', relation: 'tax_exemption', inverse: 'partnerId', group: 'security', showIf: { constructionServices: true } },
    childIds: {
      label: 'Ansprechpartner',
      type: 'one2many',
      relation: 'partner',
      inverse: 'parentId',
      group: 'contacts',
      showIf: { isCompany: true },
    },
    bankIds: { label: 'Bankkonten', type: 'one2many', relation: 'partner_bank', inverse: 'partnerId', group: 'banks' },
    paymentMethod: {
      label: 'Zahlart',
      type: 'selection',
      options: [
        ['transfer', 'Überweisung'],
        ['debit', 'SEPA-Lastschrift'],
      ],
      group: 'payment',
      help: 'Neue Rechnungen übernehmen die Zahlart; Lastschrift braucht Mandat und Bankkonto',
    },
    mandateRef: { label: 'Mandatsreferenz', type: 'char', maxLength: 35, group: 'payment', showIf: { paymentMethod: 'debit' }, help: 'Steht auf dem unterschriebenen SEPA-Mandat, z. B. die Kundennummer' },
    mandateDate: { label: 'Mandat unterschrieben am', type: 'date', group: 'payment', showIf: { paymentMethod: 'debit' } },
    mandateLastUsed: {
      label: 'Mandat zuletzt genutzt',
      type: 'date',
      readonly: true,
      group: 'payment',
      showIf: { paymentMethod: 'debit' },
      help: 'Leer = noch nie eingezogen (der erste Einzug geht als Erstlastschrift). 36 Monate ohne Einzug: Mandat erloschen, neues einholen',
    },
    mandateBankId: { label: 'Einzug vom Konto', type: 'many2one', relation: 'partner_bank', group: 'payment', showIf: { paymentMethod: 'debit' }, domain: { partnerId: '$id' }, help: 'Leer = erstes aktives Bankkonto' },
    deviceIds: { label: 'Geräte beim Kunden', type: 'one2many', relation: 'device', inverse: 'partnerId', group: 'devices' },
    leadIds: { label: 'Leads', type: 'one2many', relation: 'lead', inverse: 'partnerId', group: 'leads' },
    notes: { label: 'Notizen', type: 'text', group: 'notes' },
    anonymizedAt: anonymizedAtField('main'),
  },
  actions: [privacyAction('partner')],
  hooks: {
    async beforeCreate(data, ctx) {
      checkMandate(data);
      data.isCompany ??= !data.parentId;
      if (!data.ref) data.ref = await nextFreeNumber(ctx.tx, 'partner', partners.ref);
      await assignDatevNumbers(data, {}, ctx);
    },
    async beforeWrite(data, old, ctx) {
      if (data.parentId != null && data.parentId === old.id) {
        throw new UserError('Ein Kontakt kann nicht zu sich selbst gehören', 400, { parentId: 'Ungültig' });
      }
      if (data.ref === null) data.ref = await nextFreeNumber(ctx.tx, 'partner', partners.ref);
      checkMandate(data);
      await assignDatevNumbers(data, old, ctx);
    },
  },
});

export const partnerBankModel = defineModel({
  name: 'partner_bank',
  label: 'Bankkonto',
  labelPlural: 'Bankkonten',
  app: 'Kontakte',
  icon: 'bank',
  table: partnerBanks,
  displayField: 'iban',
  hideInMenu: true,
  companyField: 'companyId',
  fields: {
    partnerId: { label: 'Kontakt', type: 'many2one', relation: 'partner', required: true, list: true },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
    iban: { label: 'IBAN', type: 'char', required: true, maxLength: 34, list: true, search: true },
    bic: { label: 'BIC', type: 'char', maxLength: 11, list: true },
    bankName: { label: 'Bank', type: 'char', list: true, search: true },
    accountHolder: { label: 'Kontoinhaber', type: 'char', help: 'Leer = Name des Kontakts' },
  },
  hooks: {
    beforeCreate: normalizeIban,
    beforeWrite: (data) => normalizeIban(data),
  },
});
