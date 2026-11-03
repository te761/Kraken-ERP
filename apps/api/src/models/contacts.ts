import { partnerBanks, partners } from '../db/schema';
import { UserError } from '../core/errors';
import { defineModel, HookContext } from '../core/model';
import { COUNTRIES } from './base';

/** DATEV-Personenkonten: Debitoren 10000–69999, Kreditoren 70000–99999 (SKR03/04-Standard). */
async function assignDatevNumbers(data: Record<string, unknown>, old: Record<string, unknown>, ctx: HookContext) {
  const merged = { ...old, ...data };
  if (merged.isCustomer && merged.debitorNumber == null) data.debitorNumber = Number(await ctx.nextSequence('debitor'));
  if (merged.isSupplier && merged.creditorNumber == null) data.creditorNumber = Number(await ctx.nextSequence('creditor'));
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
  groups: [
    { key: 'main', label: 'Allgemein' },
    { key: 'address', label: 'Adresse' },
    { key: 'comm', label: 'Kommunikation' },
    { key: 'sales', label: 'Verkauf & Einkauf' },
    { key: 'contacts', label: 'Ansprechpartner' },
    { key: 'banks', label: 'Bankverbindungen' },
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
    paymentTermDays: { label: 'Zahlungsziel (Tage)', type: 'int', group: 'sales' },
    childIds: {
      label: 'Ansprechpartner',
      type: 'one2many',
      relation: 'partner',
      inverse: 'parentId',
      group: 'contacts',
      showIf: { isCompany: true },
    },
    bankIds: { label: 'Bankkonten', type: 'one2many', relation: 'partner_bank', inverse: 'partnerId', group: 'banks' },
    notes: { label: 'Notizen', type: 'text', group: 'notes' },
  },
  hooks: {
    async beforeCreate(data, ctx) {
      data.isCompany ??= !data.parentId;
      if (!data.ref) data.ref = await ctx.nextSequence('partner');
      await assignDatevNumbers(data, {}, ctx);
    },
    async beforeWrite(data, old, ctx) {
      if (data.parentId != null && data.parentId === old.id) {
        throw new UserError('Ein Kontakt kann nicht zu sich selbst gehören', 400, { parentId: 'Ungültig' });
      }
      if (data.ref === null) data.ref = await ctx.nextSequence('partner');
      await assignDatevNumbers(data, old, ctx);
    },
  },
});

/** IBAN-Prüfziffer nach ISO 13616 (Modulo 97). */
export function isValidIban(raw: string): boolean {
  const iban = raw.replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(iban)) return false;
  const digits = (iban.slice(4) + iban.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let rest = 0;
  for (const d of digits) rest = (rest * 10 + Number(d)) % 97;
  return rest === 1;
}

function normalizeIban(data: Record<string, unknown>) {
  if (typeof data.iban !== 'string') return;
  const iban = data.iban.replace(/\s+/g, '').toUpperCase();
  if (!isValidIban(iban)) throw new UserError('Ungültige IBAN', 400, { iban: 'Prüfziffer stimmt nicht' });
  data.iban = iban;
  if (typeof data.bic === 'string') data.bic = data.bic.replace(/\s+/g, '').toUpperCase();
}

export const partnerBankModel = defineModel({
  name: 'partner_bank',
  label: 'Bankkonto',
  labelPlural: 'Bankkonten',
  app: 'Kontakte',
  icon: 'bank',
  table: partnerBanks,
  displayField: 'iban',
  hideInMenu: true,
  fields: {
    partnerId: { label: 'Kontakt', type: 'many2one', relation: 'partner', required: true, list: true },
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
