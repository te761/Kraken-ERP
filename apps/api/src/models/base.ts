import { companies, roles, sequences, userCompanies, userRoles, users } from '../db/schema';
import { UserError } from '../core/errors';
import { defineModel, Options } from '../core/model';
import { permissionOptions } from '../core/registry';
import { normalizeIban } from './iban';

export const COUNTRIES: Options = [
  ['DE', 'Deutschland'],
  ['AT', 'Österreich'],
  ['CH', 'Schweiz'],
  ['NL', 'Niederlande'],
  ['BE', 'Belgien'],
  ['LU', 'Luxemburg'],
  ['FR', 'Frankreich'],
  ['DK', 'Dänemark'],
  ['PL', 'Polen'],
  ['CZ', 'Tschechien'],
  ['IT', 'Italien'],
  ['ES', 'Spanien'],
  ['GB', 'Vereinigtes Königreich'],
  ['US', 'Vereinigte Staaten'],
];

export const companyModel = defineModel({
  name: 'company',
  label: 'Unternehmen',
  labelPlural: 'Unternehmen',
  app: 'Einstellungen',
  icon: 'building',
  table: companies,
  displayField: 'name',
  companyField: 'id',
  groups: [
    { key: 'main', label: 'Allgemein' },
    { key: 'address', label: 'Adresse' },
    { key: 'tax', label: 'Steuer & Kontakt' },
    { key: 'legal', label: 'Briefbogen: Register & Bank' },
  ],
  fields: {
    name: { label: 'Name', type: 'char', required: true, list: true, search: true, group: 'main' },
    street: { label: 'Straße', type: 'char', group: 'address' },
    zip: { label: 'PLZ', type: 'char', maxLength: 20, group: 'address' },
    city: { label: 'Ort', type: 'char', list: true, group: 'address' },
    countryCode: { label: 'Land', type: 'selection', options: COUNTRIES, required: true, group: 'address' },
    vatId: { label: 'USt-IdNr.', type: 'char', maxLength: 30, list: true, group: 'tax' },
    taxNumber: { label: 'Steuernummer', type: 'char', maxLength: 30, group: 'tax' },
    email: { label: 'E-Mail', type: 'email', group: 'tax' },
    phone: { label: 'Telefon', type: 'phone', group: 'tax' },
    website: { label: 'Website', type: 'url', group: 'tax' },
    currency: { label: 'Währung', type: 'selection', options: [['EUR', 'Euro']], required: true, group: 'main' },
    registerCourt: { label: 'Registergericht', type: 'char', maxLength: 100, group: 'legal', help: 'z. B. Amtsgericht Essen' },
    registerNumber: { label: 'Registernummer', type: 'char', maxLength: 30, group: 'legal', help: 'z. B. HRB 12345' },
    managingDirectors: { label: 'Geschäftsführung', type: 'char', maxLength: 300, group: 'legal' },
    iban: { label: 'IBAN', type: 'char', maxLength: 34, group: 'legal' },
    bic: { label: 'BIC', type: 'char', maxLength: 11, group: 'legal' },
    bankName: { label: 'Bank', type: 'char', group: 'legal' },
    invoiceNote: { label: 'Hinweis auf Rechnungen', type: 'text', group: 'legal', help: 'z. B. Factoring-Abtretung; erscheint unter jeder Rechnung' },
    datevConsultantNumber: { label: 'DATEV Beraternummer', type: 'char', maxLength: 10, group: 'legal' },
    datevClientNumber: { label: 'DATEV Mandantennummer', type: 'char', maxLength: 10, group: 'legal' },
    datevChart: {
      label: 'Kontenrahmen',
      type: 'selection',
      required: true,
      group: 'legal',
      options: [
        ['03', 'SKR 03'],
        ['04', 'SKR 04'],
      ],
    },
  },
  hooks: {
    beforeCreate: normalizeIban,
    beforeWrite: (data) => normalizeIban(data),
    // Wer ein Unternehmen anlegt, darf es auch sehen.
    async afterCreate(record, { tx, user }) {
      await tx.insert(userCompanies).values({ userId: user.id, companyId: record.id as number }).onConflictDoNothing();
      user.companyIds.push(record.id as number); // gilt sofort, nicht erst ab der nächsten Anfrage
    },
  },
});

export const userModel = defineModel({
  name: 'user',
  label: 'Benutzer',
  labelPlural: 'Benutzer',
  app: 'Einstellungen',
  icon: 'user',
  table: users,
  displayField: 'name',
  companyField: 'companyId',
  groups: [
    { key: 'main', label: 'Zugang' },
    { key: 'access', label: 'Rechte & Unternehmen' },
  ],
  fields: {
    name: { label: 'Name', type: 'char', required: true, list: true, search: true, group: 'main' },
    login: { label: 'Login (E-Mail)', type: 'email', required: true, list: true, search: true, group: 'main' },
    password: {
      label: 'Neues Passwort',
      type: 'password',
      hashColumn: 'passwordHash',
      help: 'Leer lassen, um das Passwort nicht zu ändern',
      group: 'main',
    },
    lastLoginAt: { label: 'Letzte Anmeldung', type: 'datetime', readonly: true, list: true, group: 'main' },
    roleIds: {
      label: 'Rollen',
      type: 'many2many',
      relation: 'role',
      through: { table: userRoles, from: 'userId', to: 'roleId' },
      group: 'access',
    },
    companyId: { label: 'Hauptunternehmen', type: 'many2one', relation: 'company', required: true, list: true, group: 'access' },
    companyIds: {
      label: 'Weitere Unternehmen',
      type: 'many2many',
      relation: 'company',
      through: { table: userCompanies, from: 'userId', to: 'companyId' },
      group: 'access',
    },
  },
  hooks: {
    beforeWrite(data, old, { user }) {
      if (old.id === user.id && data.active === false) throw new UserError('Sie können sich nicht selbst archivieren');
    },
  },
});

export const roleModel = defineModel({
  name: 'role',
  label: 'Rolle',
  labelPlural: 'Rollen',
  app: 'Einstellungen',
  icon: 'shield',
  table: roles,
  displayField: 'name',
  fields: {
    name: { label: 'Name', type: 'char', required: true, list: true, search: true },
    description: { label: 'Beschreibung', type: 'text', list: true },
    permissions: {
      label: 'Rechte',
      type: 'multiselect',
      options: permissionOptions,
      help: '"Vollzugriff" schließt alle anderen Rechte ein',
    },
  },
});

export const sequenceModel = defineModel({
  name: 'sequence',
  label: 'Nummernkreis',
  labelPlural: 'Nummernkreise',
  app: 'Einstellungen',
  icon: 'hash',
  table: sequences,
  displayField: 'name',
  order: 'code',
  fields: {
    name: { label: 'Bezeichnung', type: 'char', required: true, list: true, search: true },
    code: { label: 'Code', type: 'char', required: true, maxLength: 50, list: true, search: true },
    prefix: { label: 'Präfix', type: 'char', maxLength: 20, list: true },
    padding: { label: 'Stellen', type: 'int', list: true },
    nextNumber: { label: 'Nächste Nummer', type: 'int', required: true, list: true },
    step: { label: 'Schrittweite', type: 'int' },
  },
});
