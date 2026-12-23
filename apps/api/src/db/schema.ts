/**
 * Datenbankschema – Fundament (Stammdaten).
 *
 * Konventionen (angelehnt an Odoo, damit Migration und Denkweise passen):
 *  - jede Tabelle hat `id`, `created_at/by`, `updated_at/by`
 *  - Stammdaten werden archiviert (`active = false`) statt gelöscht
 *  - mandantenfähige Tabellen haben `company_id` (NULL = für alle Unternehmen sichtbar)
 */
import { sql } from 'drizzle-orm';
import {
  AnyPgColumn,
  bigint,
  bigserial,
  boolean,
  customType,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  serial,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';

const tracking = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: integer('created_by'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  updatedBy: integer('updated_by'),
};

/**
 * Eigene Felder (in der Oberfläche angelegt, siehe custom_fields): Werte als JSONB je Datensatz,
 * Schlüssel = Kürzel des Feldes. Prüfung und Normalisierung macht der Trigger kraken_custom_check.
 */
const custom = {
  custom: jsonb('custom').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
};

/* ───────────── Basis: Unternehmen, Benutzer, Rollen ───────────── */

export const companies = pgTable('companies', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 200 }).notNull(),
  street: varchar('street', { length: 200 }),
  zip: varchar('zip', { length: 20 }),
  city: varchar('city', { length: 100 }),
  countryCode: varchar('country_code', { length: 2 }).notNull().default('DE'),
  vatId: varchar('vat_id', { length: 30 }),
  taxNumber: varchar('tax_number', { length: 30 }),
  email: varchar('email', { length: 200 }),
  phone: varchar('phone', { length: 50 }),
  website: varchar('website', { length: 200 }),
  currency: varchar('currency', { length: 3 }).notNull().default('EUR'),
  // Pflichtangaben für Geschäftsbriefe (§ 35a GmbHG, § 80 AktG) und Bankverbindung im Briefbogen
  registerCourt: varchar('register_court', { length: 100 }),
  registerNumber: varchar('register_number', { length: 30 }),
  managingDirectors: varchar('managing_directors', { length: 300 }),
  iban: varchar('iban', { length: 34 }),
  bic: varchar('bic', { length: 11 }),
  /** Gläubiger-Identifikationsnummer für SEPA-Lastschriften (Bundesbank), z. B. DE98ZZZ09999999999 */
  creditorId: varchar('creditor_id', { length: 35 }),
  /** DATEV-Sachkonto der Bank für den Zahlungs-Buchungsstapel (leer = 1200 bei SKR 03, 1800 bei SKR 04) */
  datevBankAccount: varchar('datev_bank_account', { length: 9 }),
  bankName: varchar('bank_name', { length: 100 }),
  /** Hinweis unter jeder Rechnung, z. B. Factoring-Abtretung */
  invoiceNote: text('invoice_note'),
  /** Vorlage für Rechnungs-E-Mails (Platzhalter {nummer}, {art}, {kunde}, {betrag}, {faellig}, {unternehmen}) */
  invoiceMailText: text('invoice_mail_text'),
  /** Vorlage für Mahn-E-Mails (zusätzlich {stufe}, {offen}) */
  dunningMailText: text('dunning_mail_text'),
  // DATEV-Übergabe der Ausgangsrechnungen
  datevConsultantNumber: varchar('datev_consultant_number', { length: 10 }),
  datevClientNumber: varchar('datev_client_number', { length: 10 }),
  datevChart: varchar('datev_chart', { length: 2 }).notNull().default('03'),
  /** erster Monat des Wirtschaftsjahres (1 = Januar) – DATEV-Kopf; ein Export geht nie über zwei Wirtschaftsjahre */
  fiscalYearStart: smallint('fiscal_year_start').notNull().default(1),
  /** Ausgangsrechnungen sind bis zu diesem Rechnungsdatum an DATEV übergeben (Hinweis beim Buchen älterer Rechnungen) */
  datevInvoicesUntil: date('datev_invoices_until'),
  /** Materialanforderungen und Bestellungen ab diesem Betrag (netto) brauchen eine Freigabe */
  purchaseApprovalThreshold: numeric('purchase_approval_threshold', { precision: 14, scale: 2 }).notNull().default('500'),
    /** E-Mail-Adresse, an die Lieferanten Rechnungen schicken (Posteingang über SMTP) */
    invoiceInbox: varchar('invoice_inbox', { length: 200 }).unique(),
    /** E-Mail-Adresse des Kundendienstes: eingehende Mails werden Tickets */
    supportInbox: varchar('support_inbox', { length: 200 }).unique(),
    /** Zuschlag beim Weiterberechnen von Fremdkosten an Kunden, in % */
    rebillMarkup: numeric('rebill_markup', { precision: 6, scale: 2 }).notNull().default('10'),
    /** Nachkalkulation: Kostensatz je Stunde für Mitarbeiter ohne eigenen Satz */
    defaultHourlyCost: numeric('default_hourly_cost', { precision: 10, scale: 2 }),
    /** Bundesland für die Feiertage (ISO 3166-2 ohne „DE-“, z. B. NW) */
    holidayState: varchar('holiday_state', { length: 2 }).notNull().default('NW'),
    /** Anmeldungen vor dieser Uhrzeit werden markiert (Stunde, Ortszeit) */
    attendanceEarlyHour: integer('attendance_early_hour').notNull().default(7),
    /** offene Anwesenheiten nach so vielen Stunden automatisch beenden */
    attendanceAutoCloseHours: integer('attendance_auto_close_hours').notNull().default(12),
    /** Stempeln am eigenen Handy auch ohne Netz: Zeit vom Handy, wird nachgesendet und zur Prüfung markiert */
    attendanceOffline: boolean('attendance_offline').notNull().default(false),
    /** Urlaubstage im Jahr bei 5-Tage-Woche (Teilzeit mit weniger Tagen anteilig) */
    vacationDays: numeric('vacation_days', { precision: 4, scale: 1 }).notNull().default('30'),
    /** Resturlaub aus dem Vorjahr verfällt nach diesem Tag (MM-TT) */
    vacationCarryUntil: varchar('vacation_carry_until', { length: 5 }).notNull().default('03-31'),
    /** Austritt nach dem 30.6.: statutory = mindestens voller gesetzlicher Jahresurlaub (BUrlG § 5 Abs. 1 c), prorata = immer 1/12 je Monat */
    vacationExitRule: varchar('vacation_exit_rule', { length: 10 }).notNull().default('statutory'),
    /** DATEV LODAS: eigene Lohnart für Arbeitsstunden (Stundenlöhner) */
    lodasHoursWageType: varchar('lodas_hours_wage_type', { length: 10 }),
    /** Steuerabzug bei Bauleistungen: Freigrenze je Leistendem und Jahr (§ 48 Abs. 2 EStG: 5.000 €, bei ausschließlich steuerfreier Vermietung 15.000 €) */
    constructionTaxLimit: numeric('construction_tax_limit', { precision: 14, scale: 2 }).notNull().default('5000'),
    /** DATEV-Konto für einbehaltene Bauabzugsteuer (Verbindlichkeit gegenüber dem Finanzamt); leer = nicht übergeben, Hinweis */
    datevConstructionTaxAccount: varchar('datev_construction_tax_account', { length: 9 }),
    /** DATEV LODAS: Stunden als Monatssumme (sum) oder je Tag im Kalendarium (daily) */
    lodasHoursMode: varchar('lodas_hours_mode', { length: 5 }).notNull().default('sum'),
    /** DATEV LODAS: Lohnart für ausgezahlte Überstunden */
    lodasOvertimeWageType: varchar('lodas_overtime_wage_type', { length: 10 }),
    lodasBonusWageType: varchar('lodas_bonus_wage_type', { length: 10 }),
    /** DATEV LODAS: Stunden und Spesen je Kostenstelle (am Projekt) übergeben */
    lodasCostCenters: boolean('lodas_cost_centers').notNull().default(false),
    /** Kostenstelle für Stunden ohne Einsatz auf einem Projekt */
    lodasDefaultCostCenter: varchar('lodas_default_cost_center', { length: 20 }),
    /** Datenschutz: Ansprechpartner und Hinweise (Zwecke, Empfänger, Rechtsgrundlagen) für die Datenauskunft */
    privacyContact: text('privacy_contact'),
    privacyNotice: text('privacy_notice'),
    /** Löschfristen in Jahren ab Ende des Kalenderjahres: Buchungsbelege, Geschäftsbriefe, Personalunterlagen, Anfragen/Tickets */
    retentionVouchersYears: smallint('retention_vouchers_years').notNull().default(8),
    retentionLettersYears: smallint('retention_letters_years').notNull().default(6),
    retentionStaffYears: smallint('retention_staff_years').notNull().default(6),
    retentionRequestsYears: smallint('retention_requests_years').notNull().default(3),
    /** Kalender-Abos (ICS) für Benutzer mit diesem Hauptunternehmen erlaubt */
    calendarFeeds: boolean('calendar_feeds').notNull().default(true),
    /** Führerscheinkontrolle: Frist in Monaten (Halterhaftung § 21 StVG; üblich halbjährlich) */
    licenseCheckMonths: smallint('license_check_months').notNull().default(6),
  /** Kürzel in Rechnungsnummern weiterer Unternehmen, z. B. „NB“ → RE-NB-2026-00001 */
  numberPrefix: varchar('number_prefix', { length: 10 }),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

export const users = pgTable(
  'users',
  {
  id: serial('id').primaryKey(),
  login: varchar('login', { length: 200 }).notNull().unique(),
  name: varchar('name', { length: 200 }).notNull(),
  passwordHash: text('password_hash'),
  /** Anmeldung über einen Verzeichnisdienst (OIDC, LDAP/Active Directory) statt Kraken-Passwort */
  authProviderId: integer('auth_provider_id').references((): AnyPgColumn => authProviders.id),
  /** Kennung beim Verzeichnisdienst (OIDC „sub“, AD objectGUID, sonst DN) */
  externalId: varchar('external_id', { length: 300 }),
  companyId: integer('company_id').notNull().references(() => companies.id),
  active: boolean('active').notNull().default(true),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
  /** Freigabegrenze für Einkauf (netto); leer = darf nicht freigeben */
  approvalLimit: numeric('approval_limit', { precision: 14, scale: 2 }),
  /** Benachrichtigungen: app / email / both */
  notifyChannel: varchar('notify_channel', { length: 5 }).notNull().default('app'),
  /** abweichende Adresse für Benachrichtigungen (leer = Login) */
  notifyEmail: varchar('notify_email', { length: 200 }),
  /** Sitzungen, die vorher begonnen haben, gelten nicht mehr (Passwort geändert, „überall abmelden“, archiviert) */
  sessionsValidFrom: timestamp('sessions_valid_from', { withTimezone: true }),
  /** Zwei-Faktor (TOTP, Migration 0163): Geheimnis verschlüsselt, nie über die API */
  totpSecretEnc: text('totp_secret_enc'),
  totpEnabledAt: timestamp('totp_enabled_at', { withTimezone: true }),
  /** neues Gerät in Einrichtung – gilt erst nach dem ersten richtigen Code */
  totpPendingEnc: text('totp_pending_enc'),
  /** zuletzt angenommener Zeitschritt (jeder Code gilt nur einmal) */
  totpLastStep: bigint('totp_last_step', { mode: 'number' }),
  /** Wiederherstellungscodes als SHA-256 (hex); benutzte werden entfernt */
  totpRecovery: text('totp_recovery').array(),
  /** Datenschutz: anonymisiert am (danach nicht wieder aktivierbar), Migration 0168 */
  anonymizedAt: timestamp('anonymized_at', { withTimezone: true }),
  ...tracking,
  },
  (t) => [uniqueIndex('users_external_uq').on(t.authProviderId, t.externalId)],
);

/** DATEV-Übergabe je Beleg (Ausgangs- und Eingangsrechnungen) */
export const datevDocExports = pgTable(
  'datev_doc_exports',
  {
    model: varchar('model', { length: 20 }).notNull(),
    recordId: integer('record_id').notNull(),
    companyId: integer('company_id'),
    exportedAt: timestamp('exported_at', { withTimezone: true }).notNull().defaultNow(),
    fileName: varchar('file_name', { length: 200 }),
    createdBy: integer('created_by'),
  },
  (t) => [primaryKey({ name: 'datev_doc_exports_pk', columns: [t.model, t.recordId] })],
);

/** Abgemeldete Sitzungen (Token-Kennung) bis zu ihrem Ablauf */
export const revokedTokens = pgTable('revoked_tokens', {
  jti: varchar('jti', { length: 40 }).primaryKey(),
  userId: integer('user_id').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

/** Zähler (eine Zeile): steigt bei jeder Änderung an Anmeldung und Rechten – die API verwirft dann ihren Zwischenspeicher (auth.ts) */
export const authVersion = pgTable('auth_version', {
  id: integer('id').primaryKey().default(1),
  v: bigint('v', { mode: 'number' }).notNull().default(1),
});

/** Stand des Odoo-Imports (eine Zeile): nach „Umstellung abgeschlossen“ läuft der Import nur noch mit --force */
export const odooImportState = pgTable('odoo_import_state', {
  id: integer('id').primaryKey().default(1),
  cutoverAt: timestamp('cutover_at', { withTimezone: true }),
  cutoverNote: varchar('cutover_note', { length: 300 }),
  lastRunAt: timestamp('last_run_at', { withTimezone: true }),
});

/**
 * Anmeldung über Verzeichnisdienste: OIDC (Microsoft Entra ID, Keycloak, Authentik, Google …) oder
 * LDAP (Active Directory, OpenLDAP). Geheimnisse liegen verschlüsselt (AES-256-GCM, Schlüssel aus SECRET_KEY/JWT_SECRET).
 */
export const authProviders = pgTable('auth_providers', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 100 }).notNull(),
  /** oidc | ldap */
  kind: varchar('kind', { length: 4 }).notNull(),
  buttonLabel: varchar('button_label', { length: 100 }),
  sequence: integer('sequence').notNull().default(10),
  // OIDC
  issuer: varchar('issuer', { length: 300 }),
  clientId: varchar('client_id', { length: 200 }),
  clientSecretEnc: text('client_secret_enc'),
  scopes: varchar('scopes', { length: 300 }).notNull().default('openid profile email'),
  groupsClaim: varchar('groups_claim', { length: 100 }).notNull().default('groups'),
  /** generic | entra (Microsoft Entra ID: Mandanten-ID statt Aussteller, Gruppen über Microsoft Graph) */
  vendor: varchar('vendor', { length: 10 }).notNull().default('generic'),
  tenantId: varchar('tenant_id', { length: 100 }),
  /** Gruppennamen (nicht nur IDs) über Graph lesen – braucht GroupMember.Read.All */
  graphGroupNames: boolean('graph_group_names').notNull().default(false),
  /** täglich abgleichen: im Verzeichnis deaktivierte/gelöschte Personen in Kraken sperren (App-Berechtigung User.Read.All) */
  syncUsers: boolean('sync_users').notNull().default(false),
  /** beim Abmelden auch beim Anbieter abmelden */
  singleLogout: boolean('single_logout').notNull().default(false),
  lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
  lastSyncResult: text('last_sync_result'),
  // LDAP
  /** ad | openldap: Vorgabe für Suchfilter und Attribute */
  directory: varchar('directory', { length: 10 }).notNull().default('ad'),
  url: varchar('url', { length: 300 }),
  startTls: boolean('start_tls').notNull().default(false),
  tlsVerify: boolean('tls_verify').notNull().default(true),
  bindDn: varchar('bind_dn', { length: 300 }),
  bindPasswordEnc: text('bind_password_enc'),
  baseDn: varchar('base_dn', { length: 300 }),
  userFilter: varchar('user_filter', { length: 500 }),
  nestedGroups: boolean('nested_groups').notNull().default(true),
  // gemeinsam
  /** nur Anmeldungen mit diesen E-Mail-Domains (Komma-Liste, leer = alle) */
  emailDomains: varchar('email_domains', { length: 300 }),
  createUsers: boolean('create_users').notNull().default(true),
  requireGroup: boolean('require_group').notNull().default(false),
  syncRoles: boolean('sync_roles').notNull().default(true),
  companyId: integer('company_id').references(() => companies.id),
  lastTestAt: timestamp('last_test_at', { withTimezone: true }),
  lastTestResult: text('last_test_result'),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

/** Gruppe im Verzeichnis → Rolle (und optional Unternehmen); Gruppe „*“ = alle, die sich anmelden */
export const authGroupRoles = pgTable(
  'auth_group_roles',
  {
    id: serial('id').primaryKey(),
    providerId: integer('provider_id')
      .notNull()
      .references(() => authProviders.id, { onDelete: 'cascade' }),
    group: varchar('group_name', { length: 500 }).notNull(),
    roleId: integer('role_id').references(() => roles.id, { onDelete: 'cascade' }),
    companyId: integer('company_id').references(() => companies.id, { onDelete: 'cascade' }),
    ...tracking,
  },
  (t) => [index('auth_group_roles_provider_idx').on(t.providerId)],
);

export const roles = pgTable('roles', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 100 }).notNull().unique(),
  description: text('description'),
  permissions: text('permissions').array().notNull().default(sql`'{}'::text[]`),
  /** Benutzer mit dieser Rolle melden sich mit Passwort nur mit zweitem Faktor an (Migration 0163) */
  requireTwoFactor: boolean('require_two_factor').notNull().default(false),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

export const userRoles = pgTable(
  'user_roles',
  {
    userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    roleId: integer('role_id').notNull().references(() => roles.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.roleId] })],
);

export const userCompanies = pgTable(
  'user_companies',
  {
    userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    companyId: integer('company_id').notNull().references(() => companies.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.companyId] })],
);

/* ───────────── Kontakte ───────────── */

export const partners = pgTable(
  'partners',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 200 }).notNull(),
    isCompany: boolean('is_company').notNull().default(true),
    parentId: integer('parent_id').references((): AnyPgColumn => partners.id),
    ref: varchar('ref', { length: 50 }),
    function: varchar('function', { length: 100 }),
    street: varchar('street', { length: 200 }),
    street2: varchar('street2', { length: 200 }),
    zip: varchar('zip', { length: 20 }),
    city: varchar('city', { length: 100 }),
    countryCode: varchar('country_code', { length: 2 }).default('DE'),
    email: varchar('email', { length: 200 }),
    phone: varchar('phone', { length: 50 }),
    mobile: varchar('mobile', { length: 50 }),
    website: varchar('website', { length: 200 }),
    vatId: varchar('vat_id', { length: 30 }),
    /** Preisliste des Kunden (Kundenpreise, Rabatte); Aufträge und Rechnungen übernehmen sie */
    priceListId: integer('price_list_id').references((): AnyPgColumn => priceLists.id),
    isCustomer: boolean('is_customer').notNull().default(false),
    isSupplier: boolean('is_supplier').notNull().default(false),
    debitorNumber: integer('debitor_number'),
    /** transfer = Überweisung, debit = SEPA-Basislastschrift */
    paymentMethod: varchar('payment_method', { length: 10 }).notNull().default('transfer'),
    mandateRef: varchar('mandate_ref', { length: 35 }),
    mandateDate: date('mandate_date'),
    /** Konto, von dem eingezogen wird (leer = erstes aktives Bankkonto) */
    mandateBankId: integer('mandate_bank_id').references((): AnyPgColumn => partnerBanks.id),
    /** letzter Einzug mit diesem Mandat (leer = noch nie: Erstlastschrift FRST); nach 36 Monaten ohne Einzug erloschen */
    mandateLastUsed: date('mandate_last_used'),
    creditorNumber: integer('creditor_number'),
    paymentTermDays: integer('payment_term_days'),
    /** Bauleistungen nach § 13b UStG: Leistungsempfänger schuldet die Steuer */
    reverseCharge: boolean('reverse_charge').notNull().default(false),
    /** Sicherheitseinbehalt in % (Vorgabe für die Rechnungen; leer = keiner) und Gewährleistung in Jahren (leer = 5) */
    retentionPercent: numeric('retention_percent', { precision: 5, scale: 2 }),
    retentionYears: smallint('retention_years'),
    /** Lieferant erbringt Bauleistungen: Steuerabzug nach § 48 EStG, wenn keine Freistellungsbescheinigung vorliegt */
    constructionServices: boolean('construction_services').notNull().default(false),
    /** zuständiges Finanzamt und Steuernummer (Anmeldung und Abrechnungsbeleg der Bauabzugsteuer) */
    taxOffice: varchar('tax_office', { length: 100 }),
    taxNumber: varchar('tax_number', { length: 30 }),
    /** Leitweg-ID / Käuferreferenz für XRechnung (BT-10) */
    buyerReference: varchar('buyer_reference', { length: 100 }),
    /** Rechnungen und Mahnungen per E-Mail an diese Adresse(n); leer = E-Mail des Kontakts */
    invoiceEmail: varchar('invoice_email', { length: 300 }),
    /** Skonto: Prozent bei Zahlung innerhalb von … Tagen */
    skontoDays: integer('skonto_days'),
    skontoPercent: numeric('skonto_percent', { precision: 5, scale: 2 }),
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id),
    odooRef: varchar('odoo_ref', { length: 150 }),
    active: boolean('active').notNull().default(true),
    ...custom,
    /** Datenschutz: anonymisiert am (danach nicht wieder aktivierbar), Migration 0168 */
    anonymizedAt: timestamp('anonymized_at', { withTimezone: true }),
    ...tracking,
  },
  (t) => [
    uniqueIndex('partners_odoo_ref_uq').on(t.odooRef),
    uniqueIndex('partners_ref_uq').on(t.ref),
    uniqueIndex('partners_debitor_uq').on(t.debitorNumber),
    uniqueIndex('partners_creditor_uq').on(t.creditorNumber),
    index('partners_parent_idx').on(t.parentId),
    index('partners_name_idx').on(t.name),
    index('partners_mandate_bank_idx').on(t.mandateBankId),
  ],
);

export const partnerBanks = pgTable(
  'partner_banks',
  {
    id: serial('id').primaryKey(),
    partnerId: integer('partner_id')
      .notNull()
      .references(() => partners.id, { onDelete: 'cascade' }),
    iban: varchar('iban', { length: 34 }).notNull(),
    bic: varchar('bic', { length: 11 }),
    bankName: varchar('bank_name', { length: 100 }),
    accountHolder: varchar('account_holder', { length: 200 }),
    /** folgt dem Kontakt (Trigger) */
    companyId: integer('company_id').references(() => companies.id),
    odooRef: varchar('odoo_ref', { length: 150 }).unique(),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [index('partner_banks_partner_idx').on(t.partnerId)],
);

/* ───────────── Personal ───────────── */

export const departments = pgTable(
  'departments',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 100 }).notNull(),
    parentId: integer('parent_id').references((): AnyPgColumn => departments.id),
    managerId: integer('manager_id').references((): AnyPgColumn => employees.id),
    costCenter: varchar('cost_center', { length: 20 }),
    companyId: integer('company_id').references(() => companies.id),
    odooRef: varchar('odoo_ref', { length: 150 }).unique(),
    active: boolean('active').notNull().default(true),
    ...custom,
    ...tracking,
  },
  (t) => [
    index('departments_manager_idx').on(t.managerId),
    index('departments_parent_idx').on(t.parentId),
  ],
);

export const employees = pgTable(
  'employees',
  {
    id: serial('id').primaryKey(),
    personnelNumber: varchar('personnel_number', { length: 20 }),
    firstName: varchar('first_name', { length: 100 }),
    lastName: varchar('last_name', { length: 100 }).notNull(),
    fullName: varchar('full_name', { length: 201 }).generatedAlwaysAs(
      sql`trim(coalesce(first_name, '') || ' ' || last_name)`,
    ),
    jobTitle: varchar('job_title', { length: 100 }),
    departmentId: integer('department_id').references(() => departments.id),
    managerId: integer('manager_id').references((): AnyPgColumn => employees.id),
    userId: integer('user_id').references(() => users.id),
    workEmail: varchar('work_email', { length: 200 }),
    workPhone: varchar('work_phone', { length: 50 }),
    mobile: varchar('mobile', { length: 50 }),
    privateStreet: varchar('private_street', { length: 200 }),
    privateHouseNumber: varchar('private_house_number', { length: 20 }),
    privateZip: varchar('private_zip', { length: 20 }),
    privateCity: varchar('private_city', { length: 100 }),
    birthday: date('birthday'),
    entryDate: date('entry_date'),
    exitDate: date('exit_date'),
    employmentType: varchar('employment_type', { length: 20 }),
    /** RFID-Ausweis (Nummer, wie das Lesegerät sie liefert) – normalisiert von der Datenbank */
    badge: varchar('badge', { length: 64 }),
    /** vertragliche Wochenarbeitszeit in Stunden */
    weeklyHours: numeric('weekly_hours', { precision: 5, scale: 2 }),
    /** Arbeitstage als Ziffern 1 = Montag … 7 = Sonntag, z. B. „12345“ */
    workDays: varchar('work_days', { length: 7 }).notNull().default('12345'),
    /** Bundesland des Arbeitsorts für die Feiertage; leer = das des Unternehmens */
    holidayState: varchar('holiday_state', { length: 2 }),
    /** Überstunden-Saldo in Minuten (aus der Tagesübersicht, von der Datenbank gepflegt) */
    overtimeMinutes: integer('overtime_minutes').notNull().default(0),
    /** erhält Zuschläge (Nacht, Sonn-/Feiertag); abwählen z. B. für Leitende */
    surchargeEligible: boolean('surcharge_eligible').notNull().default(true),
    /** Stand der letzten Stammdaten-Übergabe an LODAS (Prüfsumme der übergebenen Felder) */
    lodasSyncHash: varchar('lodas_sync_hash', { length: 32 }),
    lodasSyncedAt: timestamp('lodas_synced_at', { withTimezone: true }),
    /** eigener Urlaubsanspruch im Jahr (leer = Unternehmen, anteilig nach Arbeitstagen) */
    vacationDays: numeric('vacation_days', { precision: 4, scale: 1 }),
    /** genehmigt Abwesenheiten (leer = Benutzer der/des Vorgesetzten, sonst Rolle Personal) */
    leaveApproverId: integer('leave_approver_id').references(() => users.id),
    /** Vertretung während Abwesenheiten: bekommt Genehmigungen und Arbeits-Erinnerungen */
    deputyId: integer('deputy_id').references((): AnyPgColumn => employees.id),
    /** Resturlaub im laufenden Jahr (von der Datenbank gepflegt) */
    vacationDaysLeft: numeric('vacation_days_left', { precision: 5, scale: 1 }).notNull().default('0'),
    /** Entlohnung: hourly = Stundenlohn (Stunden gehen an die Lohnabrechnung), salary = Gehalt (nur Abwesenheiten) */
    wageType: varchar('wage_type', { length: 10 }).notNull().default('hourly'),
    /** Kostensatz je Stunde für die Nachkalkulation (Lohn mit Nebenkosten; leer = Vorgabe des Unternehmens) */
    hourlyCost: numeric('hourly_cost', { precision: 10, scale: 2 }),
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id),
    odooRef: varchar('odoo_ref', { length: 150 }),
    active: boolean('active').notNull().default(true),
    ...custom,
    /** Datenschutz: anonymisiert am (danach nicht wieder aktivierbar), Migration 0168 */
    anonymizedAt: timestamp('anonymized_at', { withTimezone: true }),
    ...tracking,
  },
  (t) => [
    uniqueIndex('employees_odoo_ref_uq').on(t.odooRef),
    uniqueIndex('employees_personnel_number_uq').on(t.companyId, t.personnelNumber),
    uniqueIndex('employees_badge_uq').on(t.badge),
    index('employees_department_idx').on(t.departmentId),
    index('employees_deputy_idx').on(t.deputyId),
    index('employees_manager_idx').on(t.managerId),
    index('employees_user_idx').on(t.userId),
  ],
);

/* ───────────── Produkte ───────────── */

export const uoms = pgTable('uoms', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 50 }).notNull(),
  symbol: varchar('symbol', { length: 10 }).notNull().unique(),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

export const productCategories = pgTable('product_categories', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 100 }).notNull(),
  parentId: integer('parent_id').references((): AnyPgColumn => productCategories.id),
  /** Aufwands-/Wareneingangskonto für Eingangsrechnungen (DATEV); leer = Standard nach Steuersatz */
  expenseAccount: varchar('expense_account', { length: 10 }),
  odooRef: varchar('odoo_ref', { length: 150 }).unique(),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

export const products = pgTable(
  'products',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 200 }).notNull(),
    defaultCode: varchar('default_code', { length: 50 }),
    barcode: varchar('barcode', { length: 50 }),
    type: varchar('type', { length: 20 }).notNull().default('consu'),
    categoryId: integer('category_id').references(() => productCategories.id),
    uomId: integer('uom_id')
      .notNull()
      .references(() => uoms.id),
    salePrice: numeric('sale_price', { precision: 14, scale: 2 }).notNull().default('0'),
    /** Einkaufspreis je Einheit; mit Lieferantenpreisen hält ihn die Datenbank beim Preis des Hauptlieferanten */
    costPrice: numeric('cost_price', { precision: 14, scale: 4 }).notNull().default('0'),
    taxRate: varchar('tax_rate', { length: 5 }).notNull().default('19'),
    /** Art des Geräts beim Kunden (Nachschlagetabelle device_kinds) */
    deviceKindId: integer('device_kind_id').references((): AnyPgColumn => deviceKinds.id),
    /** Steuerhinweis (z. B. Nullsteuersatz mit Pflichttext), gilt für Positionen mit dem Satz des Hinweises */
    taxNoteId: integer('tax_note_id').references((): AnyPgColumn => taxNotes.id),
    /** Garantie in Monaten ab Einbau */
    warrantyMonths: integer('warranty_months'),
    /** Nennleistung in kW */
    powerKw: numeric('power_kw', { precision: 10, scale: 3 }),
    canBeSold: boolean('can_be_sold').notNull().default(true),
    canBePurchased: boolean('can_be_purchased').notNull().default(true),
    supplierId: integer('supplier_id').references((): AnyPgColumn => partners.id),
    /** Bestand an internen Lagerorten und Fahrzeugen, von der Datenbank gepflegt */
    qtyOnHand: numeric('qty_on_hand', { precision: 14, scale: 3 }).notNull().default('0'),
    /** Kabel: jedes Stück einzeln verfolgen (Trommeln, Reste) */
    trackPieces: boolean('track_pieces').notNull().default(false),
    /** Summe der Restlängen verfügbarer Kabelstücke und Abweichung zum Bestand (nur Kontrolle) */
    piecesLength: numeric('pieces_length', { precision: 14, scale: 2 }).notNull().default('0'),
    piecesDeviation: numeric('pieces_deviation', { precision: 14, scale: 3 }).generatedAlwaysAs(sql`qty_on_hand - pieces_length`),
    description: text('description'),
    /** Zeitansatz in Stunden je Einheit für die Angebotskalkulation */
    calcHours: numeric('calc_hours', { precision: 10, scale: 4 }),
    companyId: integer('company_id').references(() => companies.id),
    odooRef: varchar('odoo_ref', { length: 150 }),
    active: boolean('active').notNull().default(true),
    ...custom,
    ...tracking,
  },
  (t) => [
    uniqueIndex('products_odoo_ref_uq').on(t.odooRef),
    uniqueIndex('products_barcode_uq').on(t.barcode),
    index('products_code_idx').on(t.defaultCode),
    index('products_supplier_idx').on(t.supplierId),
  ],
);

/* ───────────── System ───────────── */

/** Nummernkreise (entspricht ir.sequence). */
export const sequences = pgTable('sequences', {
  id: serial('id').primaryKey(),
  code: varchar('code', { length: 50 }).notNull().unique(),
  name: varchar('name', { length: 100 }).notNull(),
  prefix: varchar('prefix', { length: 20 }).notNull().default(''),
  padding: integer('padding').notNull().default(5),
  nextNumber: integer('next_number').notNull().default(1),
  step: integer('step').notNull().default(1),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

/** Änderungsprotokoll (entspricht dem Odoo-Chatter-Tracking, Grundlage für GoBD-Nachvollziehbarkeit). */
/** Datenschutz-Protokoll: Auskünfte und Anonymisierungen (ohne Namen, nur Nummern) – Migration 0168 */
export const privacyLog = pgTable(
  'privacy_log',
  {
    id: serial('id').primaryKey(),
    action: varchar('action', { length: 20 }).notNull(),
    model: varchar('model', { length: 40 }),
    recordId: integer('record_id'),
    label: varchar('label', { length: 200 }).notNull(),
    reason: text('reason'),
    details: text('details'),
    userId: integer('user_id').references((): AnyPgColumn => users.id),
    companyId: integer('company_id').references((): AnyPgColumn => companies.id),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('privacy_log_at_idx').on(t.at), index('privacy_log_user_idx').on(t.userId)],
);

export const auditLog = pgTable(
  'audit_log',
  {
    id: serial('id').primaryKey(),
    model: varchar('model', { length: 50 }).notNull(),
    recordId: integer('record_id').notNull(),
    action: varchar('action', { length: 20 }).notNull(),
    changes: jsonb('changes'),
    userId: integer('user_id'),
    /** Herkunft: Automatisierung, die die Änderung ausgelöst hat, bzw. Angabe eines Dienstzugangs (Kopf „X-Kraken-Source“) */
    source: varchar('source', { length: 120 }),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('audit_log_record_idx').on(t.model, t.recordId)],
);

/* ───────────── Fuhrpark (Grundlage für die Einsatzplanung) ───────────── */

export const vehicles = pgTable(
  'vehicles',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 100 }).notNull(),
    licensePlate: varchar('license_plate', { length: 20 }).unique(),
    type: varchar('type', { length: 20 }).notNull().default('van'),
    companyId: integer('company_id').references(() => companies.id),
    odooRef: varchar('odoo_ref', { length: 150 }).unique(),
    active: boolean('active').notNull().default(true),
    /** Fahrer/in, der/dem das Fahrzeug überwiegend zugeordnet ist (Vorbelegung bei Tankungen) */
    driverId: integer('driver_id').references((): AnyPgColumn => employees.id),
    fuelType: varchar('fuel_type', { length: 10 }),
    /** letzter bekannter Kilometerstand (hält die Datenbank aus den Meldungen aktuell) */
    odometer: integer('odometer'),
    odometerDay: date('odometer_day'),
    /** nötige Fahrerlaubnisklasse (z. B. C1 für 7,5 t): der Fahrer braucht einen geprüften Führerschein mit dieser Klasse */
    requiredLicenseClass: varchar('required_license_class', { length: 4 }),
    ...custom,
    ...tracking,
  },
  (t) => [
    index('vehicles_driver_idx').on(t.driverId),
  ],
);

/* ───────────── Projekte und Aufgaben ───────────── */

export const projects = pgTable(
  'projects',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 200 }).notNull(),
    /** Kurzbezeichnung, erscheint auf der Plantafel (in Odoo: Label der Einsatzplanung) */
    code: varchar('code', { length: 30 }),
    partnerId: integer('partner_id').references(() => partners.id),
    managerId: integer('manager_id').references(() => employees.id),
    departmentId: integer('department_id').references(() => departments.id),
    state: varchar('state', { length: 20 }).notNull().default('active'),
    startDate: date('start_date'),
    endDate: date('end_date'),
    costCenter: varchar('cost_center', { length: 30 }),
    digitalMeasurements: boolean('digital_measurements').notNull().default(false),
    businessAreaId: integer('business_area_id').references((): AnyPgColumn => businessAreas.id),
    templateId: integer('template_id').references((): AnyPgColumn => projectTemplates.id),
    /** Schritte aus der Vorlage: gesamt, erledigt, nächste Frist (Datenbank) */
    stepsTotal: integer('steps_total').notNull().default(0),
    stepsDone: integer('steps_done').notNull().default(0),
    nextDeadline: date('next_deadline'),
    /** installierte Leistung aus den erfassten Geräten, deren Art „Leistung zusammenzählen“ hat (kW, Datenbank) */
    installedPower: numeric('installed_power', { precision: 12, scale: 3 }).notNull().default('0'),
    description: text('description'),
    /** Standort des Projekts (Adresse und Koordinaten für die Karte; Koordinaten aus der Adresse berechnet oder von Hand) */
    street: varchar('street', { length: 200 }),
    zip: varchar('zip', { length: 20 }),
    city: varchar('city', { length: 100 }),
    lat: numeric('lat', { precision: 9, scale: 6 }),
    lng: numeric('lng', { precision: 9, scale: 6 }),
    /** leer = noch nicht berechnet | ok | manual | failed (Adresse nicht gefunden) */
    geoState: varchar('geo_state', { length: 10 }),
    companyId: integer('company_id').references(() => companies.id),
    odooRef: varchar('odoo_ref', { length: 150 }).unique(),
    active: boolean('active').notNull().default(true),
    ...custom,
    ...tracking,
  },
  (t) => [
    uniqueIndex('projects_code_uq').on(t.code),
    index('projects_business_area_idx').on(t.businessAreaId),
    index('projects_department_idx').on(t.departmentId),
    index('projects_manager_idx').on(t.managerId),
    index('projects_partner_idx').on(t.partnerId),
  ],
);

export const taskStages = pgTable('task_stages', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 100 }).notNull(),
  sequence: integer('sequence').notNull().default(10),
  /** Spalte im Board standardmäßig eingeklappt */
  folded: boolean('folded').notNull().default(false),
  /** Aufgaben in dieser Phase gelten als erledigt */
  closed: boolean('closed').notNull().default(false),
  /** abgeschlossen, aber nicht erledigt (z. B. storniert) – „Erledigt“ wählt nie diese Phase */
  cancelled: boolean('cancelled').notNull().default(false),
  odooRef: varchar('odoo_ref', { length: 150 }).unique(),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

export const tasks = pgTable(
  'tasks',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 20 }),
    name: varchar('name', { length: 250 }).notNull(),
    projectId: integer('project_id').references(() => projects.id),
    stageId: integer('stage_id').references(() => taskStages.id),
    parentId: integer('parent_id').references((): AnyPgColumn => tasks.id),
    partnerId: integer('partner_id').references(() => partners.id),
    departmentId: integer('department_id').references(() => departments.id),
    priority: varchar('priority', { length: 1 }).notNull().default('0'),
    deadline: date('deadline'),
    plannedStart: timestamp('planned_start', { withTimezone: true }),
    plannedEnd: timestamp('planned_end', { withTimezone: true }),
    allocatedHours: numeric('allocated_hours', { precision: 8, scale: 2 }),
    // Baustelle
    siteStreet: varchar('site_street', { length: 200 }),
    siteZip: varchar('site_zip', { length: 20 }),
    siteCity: varchar('site_city', { length: 100 }),
    coordinates: varchar('coordinates', { length: 60 }),
    region: varchar('region', { length: 100 }),
    /** Referenz des Kunden für diesen Auftrag (z. B. Beleg- oder Bestellnummer des Auftraggebers) */
    voucherNumber: varchar('voucher_number', { length: 50 }),
    visitMinutes: integer('visit_minutes'),
    arrivalWindowHours: integer('arrival_window_hours'),
    /** Schritt aus der Projektvorlage; Frist und Erledigt-Zeitpunkt pflegt die Datenbank */
    /** vorgesehenes Formular (aus Vorlagenschritt oder Vertrag) – „Mein Tag“ bietet es zuerst an */
    formTemplateId: integer('form_template_id').references((): AnyPgColumn => formTemplates.id),
    /** Termin aus einem Servicevertrag (Wartung o. Ä.) */
    serviceContractId: integer('service_contract_id').references((): AnyPgColumn => serviceContracts.id),
    templateStepId: integer('template_step_id').references((): AnyPgColumn => projectTemplateSteps.id),
    doneAt: timestamp('done_at', { withTimezone: true }),
    /** Erinnerung: 1 = Frist morgen gemeldet, 2 = überfällig gemeldet */
    reminded: integer('reminded').notNull().default(0),
    description: text('description'),
    sequence: integer('sequence').notNull().default(10),
    companyId: integer('company_id').references(() => companies.id),
    odooRef: varchar('odoo_ref', { length: 150 }).unique(),
    active: boolean('active').notNull().default(true),
    ...custom,
    ...tracking,
  },
  (t) => [
    uniqueIndex('tasks_number_uq').on(t.number),
    index('tasks_project_idx').on(t.projectId),
    index('tasks_stage_idx').on(t.stageId),
    index('tasks_department_idx').on(t.departmentId),
    index('tasks_parent_idx').on(t.parentId),
    index('tasks_partner_idx').on(t.partnerId),
  ],
);

export const taskAssignees = pgTable(
  'task_assignees',
  {
    taskId: integer('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
    employeeId: integer('employee_id').notNull().references(() => employees.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.employeeId] }),
    index('task_assignees_employee_idx').on(t.employeeId),
  ],
);

/* ───────────── Einsatzplanung (in Odoo meist ein Studio-Modell, siehe Import-Zuordnung) ───────────── */

export const assignments = pgTable(
  'assignments',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 20 }),
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id),
    projectId: integer('project_id').references(() => projects.id),
    taskId: integer('task_id').references(() => tasks.id),
    vehicleId: integer('vehicle_id').references(() => vehicles.id),
    start: timestamp('start', { withTimezone: true }).notNull(),
    end: timestamp('end', { withTimezone: true }).notNull(),
    label: varchar('label', { length: 60 }),
    note: text('note'),
    /** vor Arbeitsbeginn nötige Genehmigung fehlt oder deckt den Einsatz nicht ab – rechnet die Datenbank */
    permitWarning: text('permit_warning'),
    companyId: integer('company_id').references(() => companies.id),
    odooRef: varchar('odoo_ref', { length: 150 }).unique(),
    active: boolean('active').notNull().default(true),
    ...custom,
    ...tracking,
  },
  (t) => [
    uniqueIndex('assignments_number_uq').on(t.number),
    index('assignments_employee_start_idx').on(t.employeeId, t.start),
    index('assignments_range_idx').on(t.start, t.end),
    index('assignments_project_idx').on(t.projectId),
    index('assignments_task_idx').on(t.taskId),
    index('assignments_vehicle_idx').on(t.vehicleId),
  ],
);

/* ───────────── Anhänge und Notizen an beliebigen Datensätzen (Ersatz für den Odoo-Chatter) ───────────── */

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });

export const attachments = pgTable(
  'attachments',
  {
    id: serial('id').primaryKey(),
    model: varchar('model', { length: 50 }).notNull(),
    recordId: integer('record_id').notNull(),
    name: varchar('name', { length: 255 }).notNull(),
    mimeType: varchar('mime_type', { length: 100 }).notNull(),
    size: integer('size').notNull(),
    /** z. B. "signature" für Unterschriften; leer = normale Datei */
    purpose: varchar('purpose', { length: 30 }),
    data: bytea('data').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: integer('created_by'),
    /** Herkunft beim Odoo-Import (ir.attachment,<id>) – damit ein erneuter Lauf nichts doppelt anlegt */
    odooRef: varchar('odoo_ref', { length: 60 }),
  },
  (t) => [index('attachments_record_idx').on(t.model, t.recordId), uniqueIndex('attachments_odoo_ref_uq').on(t.odooRef).where(sql`${t.odooRef} IS NOT NULL`)],
);

export const messages = pgTable(
  'messages',
  {
    id: serial('id').primaryKey(),
    model: varchar('model', { length: 50 }).notNull(),
    recordId: integer('record_id').notNull(),
    body: text('body').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: integer('created_by'),
    /** Herkunft beim Odoo-Import (mail.message,<id>) */
    odooRef: varchar('odoo_ref', { length: 60 }),
  },
  (t) => [index('messages_record_idx').on(t.model, t.recordId), uniqueIndex('messages_odoo_ref_uq').on(t.odooRef).where(sql`${t.odooRef} IS NOT NULL`)],
);

/* ───────────── Außendienst: Bautagesbericht ───────────── */

export const workReports = pgTable(
  'work_reports',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 20 }),
    taskId: integer('task_id')
      .notNull()
      .references(() => tasks.id),
    projectId: integer('project_id').references(() => projects.id),
    date: date('date').notNull(),
    workStart: varchar('work_start', { length: 5 }),
    workEnd: varchar('work_end', { length: 5 }),
    breakMinutes: integer('break_minutes'),
    weather: varchar('weather', { length: 20 }),
    temperature: integer('temperature'),
    activities: text('activities'),
    obstacles: text('obstacles'),
    state: varchar('state', { length: 20 }).notNull().default('draft'),
    signedBy: varchar('signed_by', { length: 120 }),
    signedAt: timestamp('signed_at', { withTimezone: true }),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    uniqueIndex('work_reports_number_uq').on(t.number),
    index('work_reports_task_idx').on(t.taskId),
    index('work_reports_project_idx').on(t.projectId),
  ],
);

export const workReportCrew = pgTable(
  'work_report_crew',
  {
    reportId: integer('report_id').notNull().references(() => workReports.id, { onDelete: 'cascade' }),
    employeeId: integer('employee_id').notNull().references(() => employees.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.reportId, t.employeeId] }),
    index('work_report_crew_employee_idx').on(t.employeeId),
  ],
);

/** Leistungen und Material je Bericht – Grundlage für das Aufmaß (Stufe 5) */
export const workReportLines = pgTable(
  'work_report_lines',
  {
    id: serial('id').primaryKey(),
    reportId: integer('report_id')
      .notNull()
      .references(() => workReports.id, { onDelete: 'cascade' }),
    productId: integer('product_id').references(() => products.id),
    description: varchar('description', { length: 250 }),
    quantity: numeric('quantity', { precision: 12, scale: 2 }).notNull(),
    uomId: integer('uom_id').references(() => uoms.id),
    /** vom Bericht gespiegelt (Trigger): Bericht unterschrieben */
    locked: boolean('locked').notNull().default(false),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('work_report_lines_report_idx').on(t.reportId),
    index('work_report_lines_product_idx').on(t.productId),
  ],
);

/* ───────────── Faktura: Auftrag → Aufmaß → Rechnung ─────────────
 * Summen, Mengen, Sperren und Rechnungsnummern pflegt die Datenbank selbst (Trigger in 0006_billing.sql),
 * damit sie auch bei direkten SQL-Zugriffen oder Importen stimmen.
 */

const amount = (name: string) => numeric(name, { precision: 14, scale: 2 }).notNull().default('0');
const qty = (name: string) => numeric(name, { precision: 12, scale: 2 }).notNull().default('0');

export const saleOrders = pgTable(
  'sale_orders',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 20 }),
    name: varchar('name', { length: 200 }),
    partnerId: integer('partner_id')
      .notNull()
      .references(() => partners.id),
    projectId: integer('project_id').references(() => projects.id),
    businessAreaId: integer('business_area_id').references((): AnyPgColumn => businessAreas.id),
    /** Angebot zu einem Lead (mehrere Angebote = Varianten oder eigene Leistungen, siehe leadVariant) */
    leadId: integer('lead_id').references((): AnyPgColumn => leads.id),
    /** Variante (Alternative): wird eine Variante beauftragt, verfallen die anderen Varianten des Leads; sonst eigene Leistung, bleibt offen */
    leadVariant: boolean('lead_variant').notNull().default(true),
    date: date('date').notNull().default(sql`current_date`),
    validUntil: date('valid_until'),
    introText: text('intro_text'),
    /** Schlusstext des Angebots bzw. der Auftragsbestätigung; leer = Standardtext (Textbausteine) */
    footerText: text('footer_text'),
    priceListId: integer('price_list_id').references((): AnyPgColumn => priceLists.id),
    state: varchar('state', { length: 20 }).notNull().default('draft'),
    /** measured = nach Aufmaß (Einheitspreise), ordered = nach Auftrag (Pauschal/Festpreis) */
    billingMethod: varchar('billing_method', { length: 20 }).notNull().default('measured'),
    customerRef: varchar('customer_ref', { length: 100 }),
    frameOrderRef: varchar('frame_order_ref', { length: 100 }),
    paymentTermDays: integer('payment_term_days'),
    handlingFeePercent: numeric('handling_fee_percent', { precision: 5, scale: 2 }),
    /** Sicherheitseinbehalt in % (vereinbart; Vorgabe vom Kunden; leer = keiner) und Gewährleistung in Jahren (leer = 5) */
    retentionPercent: numeric('retention_percent', { precision: 5, scale: 2 }),
    retentionYears: smallint('retention_years'),
    amountUntaxed: amount('amount_untaxed'),
    amountInvoiced: amount('amount_invoiced'),
    notes: text('notes'),
    /** Kopf des eingelesenen GAEB-Leistungsverzeichnisses – für die Angebotsabgabe (X84) */
    gaeb: jsonb('gaeb').$type<GaebOrderInfo>(),
    /** Langtexte der Positionen im Angebot drucken (aus = Kurztext-Angebot) */
    printLongText: boolean('print_long_text').notNull().default(true),
    /** Angebotskalkulation: Schema und die daraus festgehaltenen Sätze (mit der Beauftragung eingefroren = Urkalkulation) */
    calcSchemeId: integer('calc_scheme_id').references((): AnyPgColumn => calcSchemes.id),
    calcRates: jsonb('calc_rates').$type<CalcRates>(),
    /** Summen der Kalkulation (Datenbank): Stunden, Einzelkosten, kalkulierte Summe, kalkulierte und fehlende Positionen */
    calcHours: numeric('calc_hours', { precision: 14, scale: 2 }).notNull().default('0'),
    calcCost: amount('calc_cost'),
    calcAmount: amount('calc_amount'),
    calcLines: integer('calc_lines').notNull().default(0),
    calcMissing: integer('calc_missing').notNull().default(0),
    calcMargin: numeric('calc_margin', { precision: 14, scale: 2 }).generatedAlwaysAs(sql`amount_untaxed - calc_cost`),
    calcMarginPercent: numeric('calc_margin_percent', { precision: 7, scale: 1 }).generatedAlwaysAs(
      sql`CASE WHEN amount_untaxed <> 0 THEN round((amount_untaxed - calc_cost) / amount_untaxed * 100, 1) END`,
    ),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...custom,
    ...tracking,
  },
  (t) => [
    uniqueIndex('sale_orders_number_uq').on(t.number),
    index('sale_orders_partner_idx').on(t.partnerId),
    index('sale_orders_project_idx').on(t.projectId),
    index('sale_orders_business_area_idx').on(t.businessAreaId),
    index('sale_orders_calc_scheme_idx').on(t.calcSchemeId),
  ],
);

/** Zuschläge einer Kostenart in % (Baustellengemeinkosten, Allgemeine Geschäftskosten, Wagnis und Gewinn) */
export interface CalcSurcharge {
  site: number;
  overhead: number;
  profit: number;
  total: number;
}
/** Festgehaltene Kalkulationssätze eines Auftrags (calc_rates_of in Migration 0175) */
export interface CalcRates {
  scheme: string | null;
  wage: number | null;
  labor: CalcSurcharge;
  material: CalcSurcharge;
  equipment: CalcSurcharge;
  other: CalcSurcharge;
}

/** Gliederungsstufe der Ordnungszahl (GAEB BoQBkdn) */
export interface GaebBreakdown {
  type: 'Lot' | 'BoQLevel' | 'Item' | 'Index';
  length: number;
  num: boolean;
  label?: string;
}

/** Kopf eines eingelesenen GAEB-Leistungsverzeichnisses */
export interface GaebOrderInfo {
  /** Austauschphase der eingelesenen Datei, z. B. 83 */
  phase: string;
  /** DA-XML-Version, z. B. 3.3 */
  version: string;
  file?: string;
  boqId?: string;
  name?: string;
  label?: string;
  projectName?: string;
  projectLabel?: string;
  projectId?: string;
  awardNo?: string;
  dpNo?: string;
  currency?: string;
  currencyLabel?: string;
  bkdn: GaebBreakdown[];
}

/** GAEB-Angaben einer Zeile */
export interface GaebLineInfo {
  id?: string;
  /** eigener Teil der OZ (RNoPart) */
  rno?: string;
  rnoIndex?: string;
  /** Einheit laut LV (QU), falls keine passende Einheit vorhanden ist */
  qu?: string;
  /** Menge laut LV, wenn genauer als zwei Nachkommastellen (die Angebotsabgabe rechnet damit) */
  qty?: string;
  /** Bedarfsposition (Provis: WithTotal/WithoutTotal), Wahlposition, Pauschalposition, Menge noch offen */
  provis?: string;
  alternative?: boolean;
  lumpSum?: boolean;
  qtyTbd?: boolean;
}

export const saleOrderLines = pgTable(
  'sale_order_lines',
  {
    id: serial('id').primaryKey(),
    orderId: integer('order_id')
      .notNull()
      .references(() => saleOrders.id, { onDelete: 'cascade' }),
    sequence: integer('sequence').notNull().default(10),
    productId: integer('product_id').references(() => products.id),
    description: varchar('description', { length: 500 }).notNull(),
    quantity: qty('quantity'),
    uomId: integer('uom_id').references(() => uoms.id),
    unitPrice: amount('unit_price'),
    discount: numeric('discount', { precision: 5, scale: 2 }).notNull().default('0'),
    taxRate: varchar('tax_rate', { length: 5 }).notNull().default('19'),
    /** Steuerhinweis der Position (Datenbank: aus Produkt, Auftrag oder abgerechneten Positionen) */
    taxNoteId: integer('tax_note_id').references((): AnyPgColumn => taxNotes.id),
    /** Wahlposition: im Angebot gesondert, nicht in der Summe; beim Beauftragen ohne Häkchen entfernt */
    optional: boolean('optional').notNull().default(false),
    /** item = Position, section = Überschrift (Titel/Los), note = Hinweistext – nur Positionen haben Menge und Preis */
    displayType: varchar('display_type', { length: 10 }).notNull().default('item'),
    /** Ordnungszahl wie im Leistungsverzeichnis, z. B. 01.02.0010 */
    positionNo: varchar('position_no', { length: 30 }),
    longText: text('long_text'),
    /** Gliederungsebene einer Überschrift (1 = Titel/Los) */
    level: smallint('level').notNull().default(1),
    /** aus GAEB: ID und RNoPart des Elements, Einheit laut LV, Positionsart */
    gaeb: jsonb('gaeb').$type<GaebLineInfo>(),
    subtotal: numeric('subtotal', { precision: 14, scale: 2 }).generatedAlwaysAs(sql`round(quantity * unit_price * (1 - discount / 100), 2)`),
    qtyMeasured: qty('qty_measured'),
    qtyInvoiced: qty('qty_invoiced'),
    /** Preis aus dieser Regel einer Preisliste; „von Hand“ = Preis oder Rabatt selbst eingetragen */
    priceRuleId: integer('price_rule_id').references((): AnyPgColumn => priceListItems.id),
    priceManual: boolean('price_manual').notNull().default(false),
    /** aus diesem Nachtrag (beim Beauftragen des Nachtrags angelegt) */
    changeOrderId: integer('change_order_id').references((): AnyPgColumn => changeOrders.id),
    /** Angebotskalkulation je Einheit (Datenbank aus calc_items): Zeitansatz, Einzelkosten, Teilkosten einschl. Zuschlägen, Preis */
    calcHours: numeric('calc_hours', { precision: 12, scale: 4 }),
    calcCost: numeric('calc_cost', { precision: 14, scale: 4 }),
    calcLabor: numeric('calc_labor', { precision: 14, scale: 4 }),
    calcMaterial: numeric('calc_material', { precision: 14, scale: 4 }),
    calcEquipment: numeric('calc_equipment', { precision: 14, scale: 4 }),
    calcOther: numeric('calc_other', { precision: 14, scale: 4 }),
    calcPrice: numeric('calc_price', { precision: 14, scale: 2 }),
    active: boolean('active').notNull().default(true),
    ...custom,
    ...tracking,
  },
  (t) => [
    index('sale_order_lines_order_idx').on(t.orderId),
    index('sale_order_lines_product_idx').on(t.productId),
    index('sale_order_lines_change_order_idx').on(t.changeOrderId).where(sql`change_order_id IS NOT NULL`),
  ],
);

export const measurements = pgTable(
  'measurements',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 20 }),
    orderId: integer('order_id')
      .notNull()
      .references(() => saleOrders.id),
    projectId: integer('project_id').references(() => projects.id),
    partnerId: integer('partner_id').references(() => partners.id),
    periodStart: date('period_start'),
    periodEnd: date('period_end'),
    state: varchar('state', { length: 20 }).notNull().default('draft'),
    reviewedBy: integer('reviewed_by').references(() => users.id),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    rejectReason: varchar('reject_reason', { length: 500 }),
    invoiceId: integer('invoice_id'),
    amountUntaxed: amount('amount_untaxed'),
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...custom,
    ...tracking,
  },
  (t) => [
    uniqueIndex('measurements_number_uq').on(t.number),
    index('measurements_order_idx').on(t.orderId),
    index('measurements_invoice_idx').on(t.invoiceId),
    index('measurements_partner_idx').on(t.partnerId),
    index('measurements_project_idx').on(t.projectId),
  ],
);

export const measurementLines = pgTable(
  'measurement_lines',
  {
    id: serial('id').primaryKey(),
    measurementId: integer('measurement_id')
      .notNull()
      .references(() => measurements.id, { onDelete: 'cascade' }),
    orderLineId: integer('order_line_id').references(() => saleOrderLines.id),
    productId: integer('product_id').references(() => products.id),
    description: varchar('description', { length: 500 }).notNull(),
    quantity: qty('quantity'),
    uomId: integer('uom_id').references(() => uoms.id),
    unitPrice: amount('unit_price'),
    /** Rabatt der Auftragsposition (%), wie auf der Rechnung */
    discount: numeric('discount', { precision: 5, scale: 2 }).notNull().default('0'),
    subtotal: numeric('subtotal', { precision: 14, scale: 2 }).generatedAlwaysAs(sql`round(quantity * unit_price * (1 - discount / 100), 2)`),
    taskId: integer('task_id').references(() => tasks.id),
    voucherNumber: varchar('voucher_number', { length: 50 }),
    workReportLineId: integer('work_report_line_id').references(() => workReportLines.id),
    /** Leistung aus einem abgeschlossenen Formular: Eintrag und Feld */
    formEntryId: integer('form_entry_id').references(() => formEntries.id),
    formFieldKey: varchar('form_field_key', { length: 60 }),
    /** aus einem hochgeladenen Aufmaßblatt übernommen */
    sheetId: integer('sheet_id').references((): AnyPgColumn => measurementSheets.id),
    include: boolean('include').notNull().default(true),
    locked: boolean('locked').notNull().default(false),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('measurement_lines_measurement_idx').on(t.measurementId),
    // jede Berichtszeile nur einmal ins Aufmaß
    uniqueIndex('measurement_lines_wrl_uq').on(t.workReportLineId),
    // jede Formular-Leistung nur einmal ins Aufmaß
    uniqueIndex('measurement_lines_form_uq').on(t.formEntryId, t.formFieldKey),
    index('measurement_lines_order_line_idx').on(t.orderLineId),
    index('measurement_lines_product_idx').on(t.productId),
    index('measurement_lines_sheet_idx').on(t.sheetId),
    index('measurement_lines_task_idx').on(t.taskId),
  ],
);

export const invoices = pgTable(
  'invoices',
  {
    id: serial('id').primaryKey(),
    /** wird erst beim Buchen lückenlos vergeben */
    number: varchar('number', { length: 30 }),
    /** Anzeigename: Nummer, solange Entwurf „Entwurf #id“ */
    displayName: varchar('display_name', { length: 40 }).generatedAlwaysAs(sql`coalesce(number, 'Entwurf #' || id)`),
    kind: varchar('kind', { length: 20 }).notNull().default('invoice'),
    invoiceType: varchar('invoice_type', { length: 20 }).notNull().default('standard'),
    partnerId: integer('partner_id')
      .notNull()
      .references(() => partners.id),
    orderId: integer('order_id').references(() => saleOrders.id),
    projectId: integer('project_id').references(() => projects.id),
    /** Rechnung aus einem Servicevertrag (wiederkehrend) */
    serviceContractId: integer('service_contract_id').references((): AnyPgColumn => serviceContracts.id),
    businessAreaId: integer('business_area_id').references((): AnyPgColumn => businessAreas.id),
    invoiceDate: date('invoice_date'),
    serviceStart: date('service_start'),
    serviceEnd: date('service_end'),
    paymentTermDays: integer('payment_term_days'),
    dueDate: date('due_date'),
    customerRef: varchar('customer_ref', { length: 100 }),
    frameOrderRef: varchar('frame_order_ref', { length: 100 }),
    reverseCharge: boolean('reverse_charge').notNull().default(false),
    introText: text('intro_text'),
    priceListId: integer('price_list_id').references((): AnyPgColumn => priceLists.id),
    footerText: text('footer_text'),
    state: varchar('state', { length: 20 }).notNull().default('draft'),
    amountUntaxed: amount('amount_untaxed'),
    amountTax: amount('amount_tax'),
    amountTotal: amount('amount_total'),
    reversalOfId: integer('reversal_of_id').references((): AnyPgColumn => invoices.id),
    postedAt: timestamp('posted_at', { withTimezone: true }),
    paidAt: date('paid_at'),
    /** Mahnstufe: 0 = keine, 1 = Zahlungserinnerung, 2 = 1. Mahnung, 3 = letzte Mahnung */
    dunningLevel: integer('dunning_level').notNull().default(0),
    dunnedAt: date('dunned_at'),
    /** Mahngebühren: mit den Mahnschreiben verlangt bzw. mit Zahlungen eingegangen (gehören nicht zum Rechnungsbetrag) */
    dunningFees: amount('dunning_fees'),
    dunningFeesPaid: amount('dunning_fees_paid'),
    /** Skonto (vom Kunden übernommen, beim Buchen berechnet) */
    skontoDays: integer('skonto_days'),
    skontoPercent: numeric('skonto_percent', { precision: 5, scale: 2 }),
    skontoUntil: date('skonto_until'),
    skontoAmount: amount('skonto_amount'),
    /** Zahlungen (Datenbank: Summe der Zahlungen, offener Rest) */
    amountPaid: amount('amount_paid'),
    amountResidual: amount('amount_residual'),
    /** aus dem Kunden übernommen; debit = wird per Lastschrift eingezogen */
    paymentMethod: varchar('payment_method', { length: 10 }).notNull().default('transfer'),
    debitRunId: integer('debit_run_id').references((): AnyPgColumn => debitRuns.id),
    /** Sicherheitseinbehalt: Prozentsatz, Betrag (beim Buchen vom Bruttobetrag), läuft bis, freigegeben am, abgelöst durch Bürgschaft */
    retentionPercent: numeric('retention_percent', { precision: 5, scale: 2 }),
    retentionAmount: amount('retention_amount'),
    retentionUntil: date('retention_until'),
    retentionReleasedOn: date('retention_released_on'),
    retentionGuaranteeId: integer('retention_guarantee_id').references((): AnyPgColumn => guarantees.id),
    /** noch einbehalten (Datenbank) – und was ohne Einbehalt offen ist: das wird gemahnt, eingezogen bzw. überwiesen */
    retentionHeld: numeric('retention_held', { precision: 14, scale: 2 }).generatedAlwaysAs(
      sql`CASE WHEN state IN ('posted', 'paid') AND retention_released_on IS NULL AND retention_amount > 0 THEN greatest(least(retention_amount, amount_residual), 0) ELSE 0 END`,
    ),
    amountDue: numeric('amount_due', { precision: 14, scale: 2 }).generatedAlwaysAs(
      sql`amount_residual - CASE WHEN state IN ('posted', 'paid') AND retention_released_on IS NULL AND retention_amount > 0 THEN greatest(least(retention_amount, amount_residual), 0) ELSE 0 END`,
    ),
    /** zuletzt per E-Mail versendet */
    sentAt: timestamp('sent_at', { withTimezone: true }),
    sentTo: varchar('sent_to', { length: 300 }),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...custom,
    ...tracking,
  },
  (t) => [
    uniqueIndex('invoices_number_uq').on(t.companyId, t.number),
    index('invoices_partner_idx').on(t.partnerId),
    index('invoices_order_idx').on(t.orderId),
    index('invoices_business_area_idx').on(t.businessAreaId),
    index('invoices_debit_run_idx').on(t.debitRunId),
    index('invoices_project_idx').on(t.projectId),
    index('invoices_reversal_of_idx').on(t.reversalOfId),
  ],
);

export const invoiceLines = pgTable(
  'invoice_lines',
  {
    id: serial('id').primaryKey(),
    invoiceId: integer('invoice_id')
      .notNull()
      .references(() => invoices.id, { onDelete: 'cascade' }),
    sequence: integer('sequence').notNull().default(10),
    productId: integer('product_id').references(() => products.id),
    description: varchar('description', { length: 500 }).notNull(),
    quantity: qty('quantity'),
    uomId: integer('uom_id').references(() => uoms.id),
    unitPrice: amount('unit_price'),
    discount: numeric('discount', { precision: 5, scale: 2 }).notNull().default('0'),
    taxRate: varchar('tax_rate', { length: 5 }).notNull().default('19'),
    subtotal: numeric('subtotal', { precision: 14, scale: 2 }).generatedAlwaysAs(sql`round(quantity * unit_price * (1 - discount / 100), 2)`),
    orderLineId: integer('order_line_id').references(() => saleOrderLines.id),
    measurementId: integer('measurement_id').references(() => measurements.id),
    taskId: integer('task_id').references(() => tasks.id),
    voucherNumber: varchar('voucher_number', { length: 50 }),
    /** Steuerhinweis der Position (Datenbank: aus Produkt, Auftrag oder abgerechneten Positionen) */
    taxNoteId: integer('tax_note_id').references((): AnyPgColumn => taxNotes.id),
    /** Zeile ist selbst ein Abschlag (Abschlagsrechnung) */
    isDownPayment: boolean('is_down_payment').notNull().default(false),
    /** Abzug einer früheren Abschlagsrechnung (Schlussrechnung) */
    deductsInvoiceId: integer('deducts_invoice_id').references(() => invoices.id),
    /** weiterberechnete Kosten aus einer Eingangsrechnung */
    vendorBillLineId: integer('vendor_bill_line_id').references((): AnyPgColumn => vendorBillLines.id),
    locked: boolean('locked').notNull().default(false),
    priceRuleId: integer('price_rule_id').references((): AnyPgColumn => priceListItems.id),
    priceManual: boolean('price_manual').notNull().default(false),
    active: boolean('active').notNull().default(true),
    ...custom,
    ...tracking,
  },
  (t) => [
    index('invoice_lines_invoice_idx').on(t.invoiceId),
    index('invoice_lines_deducts_invoice_idx').on(t.deductsInvoiceId),
    index('invoice_lines_measurement_idx').on(t.measurementId),
    index('invoice_lines_order_line_idx').on(t.orderLineId),
    index('invoice_lines_product_idx').on(t.productId),
    index('invoice_lines_task_idx').on(t.taskId),
    index('invoice_lines_vendor_bill_line_idx').on(t.vendorBillLineId),
  ],
);

/* ───────────── Außendienst-Formulare (Baukasten) ─────────────
 * Eine Vorlage beschreibt Abschnitte und Felder (JSONB). Jede Änderung der Felder erzeugt per Trigger eine neue
 * Version; ein Eintrag merkt sich die Version, mit der er ausgefüllt wurde. Abgeschlossene Einträge sperrt die Datenbank.
 */

export const formTemplates = pgTable('form_templates', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 150 }).notNull(),
  code: varchar('code', { length: 50 }).notNull().unique(),
  /** wofür das Formular ausgefüllt wird: task | vehicle | none */
  appliesTo: varchar('applies_to', { length: 20 }).notNull().default('task'),
  description: text('description'),
  schema: jsonb('schema').notNull().default(sql`'{"sections":[]}'::jsonb`),
  version: integer('version').notNull().default(1),
  sequence: integer('sequence').notNull().default(10),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

export const formTemplateVersions = pgTable(
  'form_template_versions',
  {
    templateId: integer('template_id')
      .notNull()
      .references(() => formTemplates.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    schema: jsonb('schema').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.templateId, t.version] })],
);

export const formEntries = pgTable(
  'form_entries',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 20 }),
    templateId: integer('template_id')
      .notNull()
      .references(() => formTemplates.id),
    templateVersion: integer('template_version').notNull().default(1),
    taskId: integer('task_id').references(() => tasks.id),
    projectId: integer('project_id').references(() => projects.id),
    vehicleId: integer('vehicle_id').references(() => vehicles.id),
    employeeId: integer('employee_id').references(() => employees.id),
    date: date('date').notNull().default(sql`current_date`),
    state: varchar('state', { length: 20 }).notNull().default('draft'),
    data: jsonb('data').notNull().default(sql`'{}'::jsonb`),
    /** Anzahl offener Mängel/„n.i.O.“-Prüfpunkte, beim Speichern berechnet */
    issueCount: integer('issue_count').notNull().default(0),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    completedBy: integer('completed_by').references(() => users.id),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    uniqueIndex('form_entries_number_uq').on(t.number),
    index('form_entries_task_idx').on(t.taskId),
    index('form_entries_template_idx').on(t.templateId),
    index('form_entries_employee_idx').on(t.employeeId),
    index('form_entries_project_idx').on(t.projectId),
    index('form_entries_vehicle_idx').on(t.vehicleId),
  ],
);

/* ───────────── Fuhrpark: Wartung und Unfälle (Studio: Wartungstermin, Unfallbericht) ───────────── */

export const maintenanceTags = pgTable('maintenance_tags', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 100 }).notNull().unique(),
  color: integer('color').notNull().default(0),
  odooRef: varchar('odoo_ref', { length: 150 }).unique(),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

export const vehicleMaintenances = pgTable(
  'vehicle_maintenances',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 200 }).notNull(),
    vehicleId: integer('vehicle_id')
      .notNull()
      .references(() => vehicles.id),
    maintenanceType: varchar('maintenance_type', { length: 20 }).notNull().default('inspection'),
    plannedDate: date('planned_date').notNull(),
    doneDate: date('done_date'),
    /** Folgetermin nach so vielen Tagen; legt die Datenbank beim Erledigen an */
    intervalDays: integer('interval_days'),
    state: varchar('state', { length: 20 }).notNull().default('planned'),
    partnerId: integer('partner_id').references(() => partners.id),
    userId: integer('user_id').references(() => users.id),
    notes: text('notes'),
    nextId: integer('next_id').references((): AnyPgColumn => vehicleMaintenances.id),
    companyId: integer('company_id').references(() => companies.id),
    odooRef: varchar('odoo_ref', { length: 150 }).unique(),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('vehicle_maintenances_vehicle_idx').on(t.vehicleId),
    index('vehicle_maintenances_due_idx').on(t.state, t.plannedDate),
    index('vehicle_maintenances_next_idx').on(t.nextId),
    index('vehicle_maintenances_partner_idx').on(t.partnerId),
    index('vehicle_maintenances_user_idx').on(t.userId),
  ],
);

export const vehicleMaintenanceTags = pgTable(
  'vehicle_maintenance_tags',
  {
    maintenanceId: integer('maintenance_id')
      .notNull()
      .references(() => vehicleMaintenances.id, { onDelete: 'cascade' }),
    tagId: integer('tag_id')
      .notNull()
      .references(() => maintenanceTags.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.maintenanceId, t.tagId] })],
);

export const vehicleAccidents = pgTable(
  'vehicle_accidents',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 20 }),
    name: varchar('name', { length: 200 }).notNull(),
    date: date('date').notNull().default(sql`current_date`),
    location: varchar('location', { length: 200 }),
    vehicleId: integer('vehicle_id')
      .notNull()
      .references(() => vehicles.id),
    driverId: integer('driver_id').references(() => employees.id),
    supervisorId: integer('supervisor_id').references(() => employees.id),
    accidentType: varchar('accident_type', { length: 20 }),
    ownFault: boolean('own_fault').notNull().default(false),
    thirdPartyFault: boolean('third_party_fault').notNull().default(false),
    totalLoss: boolean('total_loss').notNull().default(false),
    damageValue: numeric('damage_value', { precision: 14, scale: 2 }),
    /** Unfallgegner oder Versicherung */
    partnerId: integer('partner_id').references(() => partners.id),
    claimNumber: varchar('claim_number', { length: 50 }),
    state: varchar('state', { length: 20 }).notNull().default('reported'),
    userId: integer('user_id').references(() => users.id),
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id),
    odooRef: varchar('odoo_ref', { length: 150 }).unique(),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    uniqueIndex('vehicle_accidents_number_uq').on(t.number),
    index('vehicle_accidents_vehicle_idx').on(t.vehicleId),
    index('vehicle_accidents_driver_idx').on(t.driverId),
    index('vehicle_accidents_partner_idx').on(t.partnerId),
    index('vehicle_accidents_supervisor_idx').on(t.supervisorId),
    index('vehicle_accidents_user_idx').on(t.userId),
  ],
);

/* ───────────── Arbeitssicherheit (Studio: Begehungen, Feststellungen, Personenschäden, Arbeitssicherheit) ───────────── */

export const inspections = pgTable(
  'inspections',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 20 }).unique(),
    name: varchar('name', { length: 200 }).notNull(),
    date: date('date').notNull().default(sql`current_date`),
    area: varchar('area', { length: 20 }),
    departmentId: integer('department_id').references(() => departments.id),
    projectId: integer('project_id').references(() => projects.id),
    userId: integer('user_id').references(() => users.id),
    participants: text('participants'),
    notes: text('notes'),
    /** von der Datenbank gezählt */
    findingCount: integer('finding_count').notNull().default(0),
    openFindings: integer('open_findings').notNull().default(0),
    companyId: integer('company_id').references(() => companies.id),
    odooRef: varchar('odoo_ref', { length: 150 }).unique(),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('inspections_department_idx').on(t.departmentId),
    index('inspections_project_idx').on(t.projectId),
    index('inspections_user_idx').on(t.userId),
  ],
);

export const findingStages = pgTable('finding_stages', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 100 }).notNull(),
  sequence: integer('sequence').notNull().default(10),
  folded: boolean('folded').notNull().default(false),
  closed: boolean('closed').notNull().default(false),
  odooRef: varchar('odoo_ref', { length: 150 }).unique(),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

export const findings = pgTable(
  'findings',
  {
    id: serial('id').primaryKey(),
    inspectionId: integer('inspection_id')
      .notNull()
      .references(() => inspections.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 200 }).notNull(),
    description: text('description'),
    rating: varchar('rating', { length: 20 }),
    actionNeed: varchar('action_need', { length: 20 }),
    recommendedMeasures: text('recommended_measures'),
    implementedMeasures: text('implemented_measures'),
    deadline: date('deadline'),
    priority: varchar('priority', { length: 1 }).notNull().default('0'),
    stageId: integer('stage_id').references(() => findingStages.id),
    userId: integer('user_id').references(() => users.id),
    effectivenessCheckedAt: date('effectiveness_checked_at'),
    /** gesetzt, sobald die Feststellung in einer abschließenden Phase liegt (Trigger) */
    closedAt: date('closed_at'),
    sequence: integer('sequence').notNull().default(10),
    companyId: integer('company_id').references(() => companies.id),
    odooRef: varchar('odoo_ref', { length: 150 }).unique(),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('findings_inspection_idx').on(t.inspectionId),
    index('findings_open_idx').on(t.deadline).where(sql`closed_at IS NULL`),
    index('findings_user_idx').on(t.userId),
  ],
);

export const bodyParts = pgTable('body_parts', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 100 }).notNull().unique(),
  sequence: integer('sequence').notNull().default(10),
  odooRef: varchar('odoo_ref', { length: 150 }).unique(),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

export const injuryStages = pgTable('injury_stages', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 100 }).notNull(),
  sequence: integer('sequence').notNull().default(10),
  folded: boolean('folded').notNull().default(false),
  closed: boolean('closed').notNull().default(false),
  odooRef: varchar('odoo_ref', { length: 150 }).unique(),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

export const injuries = pgTable(
  'injuries',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 20 }),
    name: varchar('name', { length: 200 }).notNull(),
    employeeId: integer('employee_id').references(() => employees.id),
    departmentId: integer('department_id').references(() => departments.id),
    projectId: integer('project_id').references(() => projects.id),
    incidentType: varchar('incident_type', { length: 20 }).notNull().default('work'),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    location: text('location'),
    course: text('course'),
    cause: varchar('cause', { length: 300 }),
    injuryDescription: text('injury_description'),
    firstAid: text('first_aid'),
    firstAider: varchar('first_aider', { length: 200 }),
    dressingMaterial: text('dressing_material'),
    witnesses: varchar('witnesses', { length: 300 }),
    ppeStatus: varchar('ppe_status', { length: 20 }),
    ppeWorn: text('ppe_worn'),
    firstNoticeBy: varchar('first_notice_by', { length: 200 }),
    reportedOn: date('reported_on').notNull().default(sql`current_date`),
    immediateMeasures: varchar('immediate_measures', { length: 500 }),
    reasons: text('reasons'),
    improvements: text('improvements'),
    trafficAccident: boolean('traffic_accident').notNull().default(false),
    violence: boolean('violence').notNull().default(false),
    policeStation: varchar('police_station', { length: 200 }),
    policeFileNumber: varchar('police_file_number', { length: 100 }),
    travelStart: text('travel_start'),
    travelDestination: text('travel_destination'),
    transport: varchar('transport', { length: 20 }),
    routeDeviation: boolean('route_deviation').notNull().default(false),
    deviationReason: text('deviation_reason'),
    /** Tage Arbeitsunfähigkeit; mehr als drei → Unfallanzeige an die Berufsgenossenschaft */
    daysOff: integer('days_off'),
    bgReportRequired: boolean('bg_report_required').generatedAlwaysAs(sql`coalesce(days_off, 0) > 3`),
    bgReportedOn: date('bg_reported_on'),
    priority: varchar('priority', { length: 1 }).notNull().default('0'),
    stageId: integer('stage_id').references(() => injuryStages.id),
    userId: integer('user_id').references(() => users.id),
    companyId: integer('company_id').references(() => companies.id),
    odooRef: varchar('odoo_ref', { length: 150 }).unique(),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    uniqueIndex('injuries_number_uq').on(t.number),
    index('injuries_employee_idx').on(t.employeeId),
    index('injuries_department_idx').on(t.departmentId),
    index('injuries_project_idx').on(t.projectId),
    index('injuries_user_idx').on(t.userId),
  ],
);

export const injuryBodyParts = pgTable(
  'injury_body_parts',
  {
    injuryId: integer('injury_id')
      .notNull()
      .references(() => injuries.id, { onDelete: 'cascade' }),
    bodyPartId: integer('body_part_id')
      .notNull()
      .references(() => bodyParts.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.injuryId, t.bodyPartId] })],
);

/** Arbeitsmedizinische Vorsorge je Mitarbeiter (Studio-Objekt „Arbeitssicherheit“) */
export const healthChecks = pgTable(
  'health_checks',
  {
    id: serial('id').primaryKey(),
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id),
    kind: varchar('kind', { length: 20 }).notNull().default('offer'),
    checkType: varchar('check_type', { length: 20 }).notNull(),
    name: varchar('name', { length: 200 }),
    offeredOn: date('offered_on'),
    accepted: boolean('accepted').notNull().default(false),
    acceptedOn: date('accepted_on'),
    doneOn: date('done_on'),
    nextDue: date('next_due'),
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id),
    odooRef: varchar('odoo_ref', { length: 150 }).unique(),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [index('health_checks_employee_idx').on(t.employeeId), index('health_checks_due_idx').on(t.nextDue)],
);

/** Prüfpflichtige Arbeitsmittel (Migration 0170): Geräteart mit Prüfverfahren und Frist */
export const equipmentKinds = pgTable('equipment_kinds', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 150 }).notNull(),
  method: varchar('method', { length: 12 }).notNull().default('visual'),
  intervalMonths: integer('interval_months').notNull(),
  siteIntervalMonths: integer('site_interval_months'),
  basis: varchar('basis', { length: 300 }),
  tester: varchar('tester', { length: 200 }),
  userCheck: varchar('user_check', { length: 300 }),
  sequence: integer('sequence').notNull().default(10),
  tests12m: integer('tests_12m').notNull().default(0),
  failed12m: integer('failed_12m').notNull().default(0),
  errorRate: numeric('error_rate', { precision: 5, scale: 1 }),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

/** Arbeitsmittel mit Inventarnummer; Fälligkeit, Zustand und Sperre pflegt die Datenbank */
export const equipment = pgTable(
  'equipment',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 30 }).notNull(),
    name: varchar('name', { length: 200 }).notNull(),
    displayName: varchar('display_name', { length: 240 }),
    kindId: integer('kind_id')
      .notNull()
      .references(() => equipmentKinds.id),
    manufacturer: varchar('manufacturer', { length: 100 }),
    model: varchar('model', { length: 100 }),
    serialNumber: varchar('serial_number', { length: 100 }),
    protectionClass: varchar('protection_class', { length: 3 }),
    cableLengthM: numeric('cable_length_m', { precision: 6, scale: 1 }),
    heating: boolean('heating').notNull().default(false),
    powerKw: numeric('power_kw', { precision: 7, scale: 2 }),
    purchasedOn: date('purchased_on'),
    inServiceOn: date('in_service_on'),
    firstDue: date('first_due'),
    useArea: varchar('use_area', { length: 10 }).notNull().default('site'),
    intervalMonths: integer('interval_months'),
    intervalEffective: integer('interval_effective'),
    employeeId: integer('employee_id').references(() => employees.id),
    vehicleId: integer('vehicle_id').references(() => vehicles.id),
    projectId: integer('project_id').references(() => projects.id),
    location: varchar('location', { length: 200 }),
    lastTestOn: date('last_test_on'),
    lastResult: varchar('last_result', { length: 10 }),
    nextDue: date('next_due'),
    state: varchar('state', { length: 10 }).notNull().default('unknown'),
    blocked: boolean('blocked').notNull().default(false),
    defectReportedAt: timestamp('defect_reported_at', { withTimezone: true }),
    defectReportedBy: integer('defect_reported_by').references(() => users.id),
    defectNote: text('defect_note'),
    retiredOn: date('retired_on'),
    retiredReason: varchar('retired_reason', { length: 300 }),
    notifiedState: varchar('notified_state', { length: 10 }),
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    uniqueIndex('equipment_number_idx').on(t.companyId, t.number),
    index('equipment_employee_idx').on(t.employeeId),
    index('equipment_vehicle_idx').on(t.vehicleId),
    index('equipment_project_idx').on(t.projectId),
    index('equipment_due_idx').on(t.nextDue).where(sql`active`),
  ],
);

/** Prüfprotokoll eines Arbeitsmittels (Sicht-, Funktions- und Messprüfung) */
export const equipmentTests = pgTable(
  'equipment_tests',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 30 }).notNull().unique(),
    equipmentId: integer('equipment_id')
      .notNull()
      .references(() => equipment.id),
    testedOn: date('tested_on').notNull(),
    testType: varchar('test_type', { length: 10 }).notNull().default('repeat'),
    method: varchar('method', { length: 12 }),
    testerName: varchar('tester_name', { length: 150 }).notNull(),
    testerUserId: integer('tester_user_id').references(() => users.id),
    testerPartnerId: integer('tester_partner_id').references(() => partners.id),
    instrument: varchar('instrument', { length: 150 }),
    visualOk: boolean('visual_ok'),
    functionOk: boolean('function_ok'),
    peResistance: numeric('pe_resistance', { precision: 8, scale: 3 }),
    insulation: numeric('insulation', { precision: 9, scale: 2 }),
    peCurrent: numeric('pe_current', { precision: 8, scale: 3 }),
    touchCurrent: numeric('touch_current', { precision: 8, scale: 3 }),
    rcdTripMs: numeric('rcd_trip_ms', { precision: 7, scale: 1 }),
    rcdTripMa: numeric('rcd_trip_ma', { precision: 7, scale: 1 }),
    limitsOk: boolean('limits_ok'),
    limitNotes: text('limit_notes'),
    result: varchar('result', { length: 10 }).notNull(),
    defects: text('defects'),
    nextDue: date('next_due'),
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [index('equipment_tests_equipment_idx').on(t.equipmentId, t.testedOn.desc()), index('equipment_tests_partner_idx').on(t.testerPartnerId)],
);

/** Letzte Sammel-Erinnerung je Unternehmen an die Prüfverantwortlichen */
export const equipmentReminders = pgTable('equipment_reminders', {
  companyId: integer('company_id')
    .primaryKey()
    .references(() => companies.id, { onDelete: 'cascade' }),
  sentOn: date('sent_on').notNull(),
  overdue: integer('overdue').notNull().default(0),
});

/* ───────────── Führerscheinkontrolle (Fuhrpark) ───────────── */

/** Führerschein je Mitarbeiter: Klassen, Befristungen, Kontrollfrist; Stand, Fälligkeit und Sperre pflegt die Datenbank */
export const driverLicenses = pgTable(
  'driver_licenses',
  {
    id: serial('id').primaryKey(),
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id),
    displayName: varchar('display_name', { length: 200 }),
    licenseNumber: varchar('license_number', { length: 40 }),
    classes: text('classes').array().notNull().default(sql`'{}'::text[]`),
    issuedOn: date('issued_on'),
    issuingAuthority: varchar('issuing_authority', { length: 150 }),
    /** Gültigkeit des Dokuments (Feld 4b, Kartenführerschein seit 2013: 15 Jahre) */
    cardValidUntil: date('card_valid_until'),
    /** Klassen C1, C1E, C, CE, D1, D1E, D, DE sind befristet (5 Jahre, Feld 11) */
    heavyValidUntil: date('heavy_valid_until'),
    /** Berufskraftfahrerqualifikation (Schlüsselzahl 95) */
    code95Until: date('code95_until'),
    restrictions: varchar('restrictions', { length: 200 }),
    intervalMonths: smallint('interval_months'),
    intervalEffective: smallint('interval_effective'),
    lastCheckOn: date('last_check_on'),
    lastResult: varchar('last_result', { length: 10 }),
    nextCheckDue: date('next_check_due'),
    state: varchar('state', { length: 10 }).notNull().default('unknown'),
    blocked: boolean('blocked').notNull().default(false),
    notifiedState: varchar('notified_state', { length: 10 }),
    notifiedExpiry: date('notified_expiry'),
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    uniqueIndex('driver_licenses_employee_uq').on(t.employeeId).where(sql`${t.active}`),
    index('driver_licenses_due_idx').on(t.nextCheckDue).where(sql`${t.active}`),
  ],
);

/** Führerscheinkontrolle: Vorlage des Originals oder elektronische Prüfung, Ergebnis, Prüfer */
export const driverLicenseChecks = pgTable(
  'driver_license_checks',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 30 }).notNull().unique(),
    licenseId: integer('license_id')
      .notNull()
      .references(() => driverLicenses.id),
    employeeId: integer('employee_id').references(() => employees.id),
    checkedOn: date('checked_on').notNull(),
    method: varchar('method', { length: 12 }).notNull().default('original'),
    result: varchar('result', { length: 10 }).notNull(),
    checkerName: varchar('checker_name', { length: 150 }).notNull(),
    checkerUserId: integer('checker_user_id').references(() => users.id),
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('driver_license_checks_license_idx').on(t.licenseId, t.checkedOn),
    index('driver_license_checks_employee_idx').on(t.employeeId),
  ],
);

/** Letzte Sammel-Erinnerung je Unternehmen an die Fuhrparkverantwortlichen */
export const driverLicenseReminders = pgTable('driver_license_reminders', {
  companyId: integer('company_id')
    .primaryKey()
    .references(() => companies.id, { onDelete: 'cascade' }),
  sentOn: date('sent_on').notNull(),
  overdue: integer('overdue').notNull().default(0),
});

/* ───────────── Preislisten und Textbausteine ───────────── */

/** Preisliste (Kundenpreise): Regeln je Produkt, Kategorie oder für alle Produkte – Preis ermittelt price_list_price() */
export const priceLists = pgTable(
  'price_lists',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 150 }).notNull(),
    validFrom: date('valid_from'),
    validTo: date('valid_to'),
    /** Rabatt als eigene Spalte auf dem Beleg (sonst gleich im Einzelpreis) */
    showDiscount: boolean('show_discount').notNull().default(true),
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id, { onDelete: 'cascade' }),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [index('price_lists_company_idx').on(t.companyId)],
);

export const priceListItems = pgTable(
  'price_list_items',
  {
    id: serial('id').primaryKey(),
    priceListId: integer('price_list_id')
      .notNull()
      .references(() => priceLists.id, { onDelete: 'cascade' }),
    /** product | category | all */
    appliesTo: varchar('applies_to', { length: 10 }).notNull().default('product'),
    productId: integer('product_id').references(() => products.id, { onDelete: 'cascade' }),
    categoryId: integer('category_id').references(() => productCategories.id, { onDelete: 'cascade' }),
    minQuantity: numeric('min_quantity', { precision: 14, scale: 3 }).notNull().default('0'),
    /** fixed (Festpreis) | discount (Rabatt auf den Verkaufspreis) | markup (Aufschlag auf den Einkaufspreis) */
    method: varchar('method', { length: 10 }).notNull().default('fixed'),
    fixedPrice: numeric('fixed_price', { precision: 14, scale: 2 }),
    percent: numeric('percent', { precision: 6, scale: 2 }),
    validFrom: date('valid_from'),
    validTo: date('valid_to'),
    note: varchar('note', { length: 300 }),
    displayName: varchar('display_name', { length: 400 }),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('price_list_items_list_idx').on(t.priceListId, t.appliesTo),
    index('price_list_items_product_idx').on(t.productId),
    index('price_list_items_category_idx').on(t.categoryId),
  ],
);

/** Textbaustein für Einleitung, Schlusstext oder Positionen; je Belegart ein Standardtext */
export const textSnippets = pgTable(
  'text_snippets',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 100 }).notNull(),
    /** intro | footer | line */
    usage: varchar('usage', { length: 10 }).notNull().default('intro'),
    /** all | quote | confirmation | invoice | down_payment | final */
    document: varchar('document', { length: 20 }).notNull().default('all'),
    body: text('body').notNull(),
    isDefault: boolean('is_default').notNull().default(false),
    businessAreaId: integer('business_area_id').references((): AnyPgColumn => businessAreas.id),
    sequence: integer('sequence').notNull().default(10),
    companyId: integer('company_id').references(() => companies.id, { onDelete: 'cascade' }),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [index('text_snippets_company_idx').on(t.companyId)],
);

/* ───────────── Ereignisse und Dienstzugänge (Automatisierungen und Anbindungen über die API) ───────────── */

const xid8 = customType<{ data: string; driverData: string }>({ dataType: () => 'xid8' });

/**
 * Ereignis-Ausgang (Outbox): Trigger schreiben jede Änderung an Geschäftsdatensätzen hierher, in derselben
 * Transaktion wie die Änderung. Abnehmer lesen geordnet nach Transaktions-ID – so geht auch bei parallelen
 * Transaktionen nichts verloren. Große Werte (Fotos, Unterschriften) stehen nicht im Ereignis.
 */
export const events = pgTable(
  'events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    xactId: xid8('xact_id').notNull().default(sql`pg_current_xact_id()`),
    model: varchar('model', { length: 50 }).notNull(),
    recordId: integer('record_id').notNull(),
    op: varchar('op', { length: 10 }).notNull(),
    changed: text('changed').array(),
    stateFrom: varchar('state_from', { length: 30 }),
    stateTo: varchar('state_to', { length: 30 }),
    data: jsonb('data'),
    companyId: integer('company_id'),
    userId: integer('user_id'),
    /** Änderung durch eine Automatisierung: deren Nummer – die Regel löst sich damit nicht selbst wieder aus */
    automationId: integer('automation_id'),
    /** Tiefe der Kette (Regel löst Regel aus …); ab einer Grenze läuft keine weitere Regel */
    automationDepth: smallint('automation_depth'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('events_cursor_idx').on(t.xactId, t.id), index('events_created_idx').on(t.createdAt)],
);

/** Kalender-Abos (ICS): geheime Adresse je Abo; Nachschlagen über den SHA-256-Wert, die Adresse selbst verschlüsselt für den Besitzer */
export const calendarFeeds = pgTable(
  'calendar_feeds',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 100 }).notNull(),
    /** personal = eigene Termine, view = Kalender eines Modells mit Filtern */
    kind: varchar('kind', { length: 10 }).notNull(),
    model: varchar('model', { length: 50 }),
    filters: jsonb('filters').$type<Record<string, string>>().notNull().default({}),
    sources: text('sources').array().notNull().default(sql`'{}'::text[]`),
    details: boolean('details').notNull().default(true),
    tokenHash: varchar('token_hash', { length: 64 }).notNull().unique(),
    tokenEnc: text('token_enc').notNull(),
    prefix: varchar('prefix', { length: 12 }).notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    lastClient: varchar('last_client', { length: 100 }),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [index('calendar_feeds_user_idx').on(t.userId)],
);

/** Zugangsschlüssel für Dienste und Anbindungen über die API; gespeichert wird nur der SHA-256-Wert. */
export const apiKeys = pgTable(
  'api_keys',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 100 }).notNull(),
    prefix: varchar('prefix', { length: 12 }).notNull(),
    keyHash: varchar('key_hash', { length: 64 }).notNull().unique(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('api_keys_user_idx').on(t.userId),
  ],
);

/* ───────────── Automatisierungen (wie in Odoo Studio, ohne Programmierung) ───────────── */

/**
 * Regel: Auslöser (Datensatz angelegt/geändert, Status wechselt, Zeitplan, Webformular), Bedingungen und Aktionen.
 * Auslöser-Einstellungen, Bedingungen und Aktionen stehen in `spec` (geprüft beim Speichern, siehe automation/spec.ts).
 * Die Regel handelt mit den Rechten von `run_as_id` – der Person, die zuletzt geändert hat, was die Regel tut.
 */
export const automations = pgTable(
  'automations',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 200 }).notNull(),
    description: text('description'),
    /** Regel läuft (aus = gespeichert, aber ohne Wirkung) */
    enabled: boolean('enabled').notNull().default(false),
    /** created | updated | state | schedule | webhook */
    trigger: varchar('trigger', { length: 10 }).notNull(),
    /** Bereich (Modell) des Auslösers; beim Webformular leer */
    model: varchar('model', { length: 50 }),
    spec: jsonb('spec').notNull().default({}),
    runAsId: integer('run_as_id')
      .notNull()
      .references(() => users.id),
    /** Webformular: Adresse /api/hooks/<pfad> */
    hookPath: varchar('hook_path', { length: 60 }).unique(),
    /** Zeitplan: nächster Lauf */
    nextRunAt: timestamp('next_run_at', { withTimezone: true }),
    lastRunAt: timestamp('last_run_at', { withTimezone: true }),
    lastError: text('last_error'),
    runCount: integer('run_count').notNull().default(0),
    sequence: integer('sequence').notNull().default(10),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [index('automations_model_idx').on(t.model, t.trigger), index('automations_next_idx').on(t.nextRunAt)],
);

/** Protokoll: je Ausführung einer Regel eine Zeile (wird nach 90 Tagen gelöscht) */
export const automationRuns = pgTable(
  'automation_runs',
  {
    id: serial('id').primaryKey(),
    automationId: integer('automation_id')
      .notNull()
      .references(() => automations.id, { onDelete: 'cascade' }),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    /** event | schedule | webhook | manual */
    cause: varchar('cause', { length: 10 }).notNull(),
    model: varchar('model', { length: 50 }),
    recordId: integer('record_id'),
    /** Anzeigename des Datensatzes (bleibt lesbar, auch wenn er gelöscht wird) */
    recordName: varchar('record_name', { length: 200 }),
    ok: boolean('ok').notNull(),
    /** done = ausgeführt, skipped = Bedingung nicht erfüllt bzw. nichts zu tun, failed = Fehler */
    outcome: varchar('outcome', { length: 10 }).notNull().default('done'),
    message: text('message'),
    ms: integer('ms'),
  },
  (t) => [index('automation_runs_rule_idx').on(t.automationId, t.at), index('automation_runs_at_idx').on(t.at)],
);

/** Zeitplan mit „nur einmal je Datensatz“: welche Datensätze eine Regel schon bearbeitet hat */
export const automationDone = pgTable(
  'automation_done',
  {
    automationId: integer('automation_id')
      .notNull()
      .references(() => automations.id, { onDelete: 'cascade' }),
    recordId: integer('record_id').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.automationId, t.recordId] })],
);

/** Lesestand der Automatisierungen im Ereignis-Ausgang (eine Zeile) */
export const automationCursor = pgTable('automation_cursor', {
  id: smallint('id').primaryKey(),
  xactId: xid8('xact_id').notNull(),
  eventId: bigint('event_id', { mode: 'number' }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/* ───────────── Lager (Stufe 6) ───────────── */

/** Lagerorte: intern (Lager, Regal), Fahrzeug (rollendes Lager), Baustelle (Verbrauch), Lieferant, Ausschuss, Inventur */
export const stockLocations = pgTable(
  'stock_locations',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 100 }).notNull(),
    code: varchar('code', { length: 20 }).unique(),
    /** voller Pfad, z. B. „Hauptlager / Regal A / Fach 3“ (Trigger) */
    completeName: varchar('complete_name', { length: 400 }),
    /** zum Scannen (Etikett); Vorgabe LP-<Nummer> */
    barcode: varchar('barcode', { length: 60 }).unique(),
    kind: varchar('kind', { length: 20 }).notNull().default('internal'),
    parentId: integer('parent_id').references((): AnyPgColumn => stockLocations.id),
    vehicleId: integer('vehicle_id').references(() => vehicles.id),
    companyId: integer('company_id').references(() => companies.id),
    odooRef: varchar('odoo_ref', { length: 150 }).unique(),
    active: boolean('active').notNull().default(true),
    ...custom,
    ...tracking,
  },
  (t) => [
    index('stock_locations_parent_idx').on(t.parentId),
    index('stock_locations_vehicle_idx').on(t.vehicleId),
  ],
);

/** Bestand je Produkt und Lagerort – nur über Lagerbewegungen veränderbar (Trigger) */
export const stockQuants = pgTable(
  'stock_quants',
  {
    id: serial('id').primaryKey(),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id),
    locationId: integer('location_id')
      .notNull()
      .references(() => stockLocations.id),
    quantity: numeric('quantity', { precision: 14, scale: 3 }).notNull().default('0'),
    /** vom Lagerort übernommen */
    companyId: integer('company_id').references(() => companies.id),
    /** oberster Lagerort (Lager), damit sich der Bestand je Lager inkl. Regale und Fächer zeigen lässt */
    warehouseId: integer('warehouse_id').references((): AnyPgColumn => stockLocations.id),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('stock_quants_product_location_uq').on(t.productId, t.locationId),
    index('stock_quants_location_idx').on(t.locationId),
    index('stock_quants_warehouse_idx').on(t.warehouseId),
  ],
);

export const stockMoves = pgTable(
  'stock_moves',
  {
    id: serial('id').primaryKey(),
    reference: varchar('reference', { length: 100 }),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id),
    quantity: numeric('quantity', { precision: 14, scale: 3 }).notNull(),
    fromLocationId: integer('from_location_id')
      .notNull()
      .references(() => stockLocations.id),
    toLocationId: integer('to_location_id')
      .notNull()
      .references(() => stockLocations.id),
    state: varchar('state', { length: 20 }).notNull().default('draft'),
    doneAt: timestamp('done_at', { withTimezone: true }),
    projectId: integer('project_id').references(() => projects.id),
    taskId: integer('task_id').references(() => tasks.id),
    purchaseLineId: integer('purchase_line_id').references((): AnyPgColumn => purchaseOrderLines.id),
    requestLineId: integer('request_line_id').references((): AnyPgColumn => materialRequestLines.id),
    cablePieceId: integer('cable_piece_id').references((): AnyPgColumn => cablePieces.id),
    note: text('note'),
    companyId: integer('company_id').references(() => companies.id),
    ...tracking,
  },
  (t) => [
    index('stock_moves_product_idx').on(t.productId),
    index('stock_moves_purchase_line_idx').on(t.purchaseLineId),
    index('stock_moves_request_line_idx').on(t.requestLineId),
    index('stock_moves_cable_piece_idx').on(t.cablePieceId),
    index('stock_moves_from_location_idx').on(t.fromLocationId),
    index('stock_moves_project_idx').on(t.projectId),
    index('stock_moves_task_idx').on(t.taskId),
    index('stock_moves_to_location_idx').on(t.toLocationId),
  ],
);

/* ───────────── Einkauf ───────────── */

export const purchaseOrders = pgTable(
  'purchase_orders',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 20 }).unique(),
    partnerId: integer('partner_id')
      .notNull()
      .references(() => partners.id),
    state: varchar('state', { length: 20 }).notNull().default('draft'),
    date: date('date').notNull().default(sql`current_date`),
    expectedDate: date('expected_date'),
    projectId: integer('project_id').references(() => projects.id),
    locationId: integer('location_id').references(() => stockLocations.id),
    supplierRef: varchar('supplier_ref', { length: 100 }),
    requestedBy: integer('requested_by').references(() => users.id),
    approvedBy: integer('approved_by').references(() => users.id),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    rejectReason: varchar('reject_reason', { length: 500 }),
    amountUntaxed: numeric('amount_untaxed', { precision: 14, scale: 2 }).notNull().default('0'),
    amountTotal: numeric('amount_total', { precision: 14, scale: 2 }).notNull().default('0'),
    /** none / partial / full – von der Datenbank aus den Wareneingängen gepflegt */
    receiptState: varchar('receipt_state', { length: 10 }).notNull().default('none'),
    /** none / partial / full – aus den erfassten Eingangsrechnungen */
    billState: varchar('bill_state', { length: 10 }).notNull().default('none'),
    /** Sicherheitseinbehalt in % (vereinbart; Vorgabe vom Lieferanten; leer = keiner) und Gewährleistung in Jahren (leer = 5) */
    retentionPercent: numeric('retention_percent', { precision: 5, scale: 2 }),
    retentionYears: smallint('retention_years'),
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id),
    odooRef: varchar('odoo_ref', { length: 150 }).unique(),
    active: boolean('active').notNull().default(true),
    ...custom,
    ...tracking,
  },
  (t) => [
    index('purchase_orders_partner_idx').on(t.partnerId),
    index('purchase_orders_state_idx').on(t.state),
    index('purchase_orders_location_idx').on(t.locationId),
    index('purchase_orders_project_idx').on(t.projectId),
  ],
);

export const purchaseOrderLines = pgTable(
  'purchase_order_lines',
  {
    id: serial('id').primaryKey(),
    orderId: integer('order_id')
      .notNull()
      .references(() => purchaseOrders.id, { onDelete: 'cascade' }),
    productId: integer('product_id').references(() => products.id),
    description: varchar('description', { length: 500 }).notNull(),
    quantity: numeric('quantity', { precision: 14, scale: 3 }).notNull(),
    uomId: integer('uom_id').references(() => uoms.id),
    unitPrice: numeric('unit_price', { precision: 14, scale: 4 }).notNull().default('0'),
    taxRate: varchar('tax_rate', { length: 5 }).notNull().default('19'),
    subtotal: numeric('subtotal', { precision: 14, scale: 2 }).generatedAlwaysAs(sql`round(quantity * unit_price, 2)`),
    qtyReceived: numeric('qty_received', { precision: 14, scale: 3 }).notNull().default('0'),
    /** in Eingangsrechnungen erfasste Menge (ohne stornierte) */
    qtyBilled: numeric('qty_billed', { precision: 14, scale: 3 }).notNull().default('0'),
    /** Menge, die beim nächsten Wareneingang gebucht wird */
    receiveNow: numeric('receive_now', { precision: 14, scale: 3 }),
    projectId: integer('project_id').references(() => projects.id),
    requestLineId: integer('request_line_id').references((): AnyPgColumn => materialRequestLines.id),
    /** aus einem Meldebestand nachbestellt */
    reorderRuleId: integer('reorder_rule_id').references((): AnyPgColumn => stockReorderRules.id),
    sequence: integer('sequence').notNull().default(10),
    active: boolean('active').notNull().default(true),
    ...custom,
    ...tracking,
  },
  (t) => [
    index('purchase_order_lines_order_idx').on(t.orderId),
    index('purchase_order_lines_request_idx').on(t.requestLineId),
    index('purchase_order_lines_reorder_rule_idx').on(t.reorderRuleId),
    index('purchase_order_lines_product_idx').on(t.productId),
    index('purchase_order_lines_project_idx').on(t.projectId),
  ],
);

/* ───────────── Lieferantenpreise und Datanorm ───────────── */

/** Rabattgruppe eines Lieferanten (Konditionen; aus DATANORM.RAB oder von Hand). Rabatt in %, negativ = Zuschlag. */
export const supplierDiscounts = pgTable(
  'supplier_discounts',
  {
    id: serial('id').primaryKey(),
    partnerId: integer('partner_id')
      .notNull()
      .references(() => partners.id, { onDelete: 'cascade' }),
    code: varchar('code', { length: 20 }).notNull(),
    name: varchar('name', { length: 100 }),
    discount: numeric('discount', { precision: 9, scale: 5 }).notNull().default('0'),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [uniqueIndex('supplier_discounts_uq').on(t.partnerId, t.code)],
);

/** Eine Datanorm-Lieferung des Großhändlers: Dateien als Anhang, Optionen, Zähler nach dem Einlesen. */
export const datanormImports = pgTable(
  'datanorm_imports',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 30 }).notNull().unique(),
    partnerId: integer('partner_id')
      .notNull()
      .references(() => partners.id),
    state: varchar('state', { length: 10 }).notNull().default('draft'),
    createProducts: boolean('create_products').notNull().default(false),
    productType: varchar('product_type', { length: 20 }).notNull().default('consu'),
    categoryId: integer('category_id').references(() => productCategories.id),
    /** Aufschlag in % auf den Einkaufspreis für den Verkaufspreis neuer Produkte; leer = Listenpreis */
    markup: numeric('markup', { precision: 7, scale: 2 }),
    /** aus dem Vorlaufsatz */
    fileDate: date('file_date'),
    info: varchar('info', { length: 300 }),
    version: varchar('version', { length: 5 }),
    files: varchar('files', { length: 500 }),
    articleCount: integer('article_count').notNull().default(0),
    newCount: integer('new_count').notNull().default(0),
    changedCount: integer('changed_count').notNull().default(0),
    deletedCount: integer('deleted_count').notNull().default(0),
    priceCount: integer('price_count').notNull().default(0),
    discountCount: integer('discount_count').notNull().default(0),
    linkedCount: integer('linked_count').notNull().default(0),
    productCount: integer('product_count').notNull().default(0),
    /** Artikel mit Listenpreis ohne Rabatt (Rabattgruppe fehlt) */
    listOnlyCount: integer('list_only_count').notNull().default(0),
    importedAt: timestamp('imported_at', { withTimezone: true }),
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [index('datanorm_imports_partner_idx').on(t.partnerId), index('datanorm_imports_company_idx').on(t.companyId)],
);

/**
 * Artikel eines Lieferanten mit Preis. Mit Produkt = Lieferantenpreis des Produkts, ohne = Katalogartikel (Datanorm).
 * price (je Einheit), discount und priceBasis rechnet die Datenbank aus Netto- oder Listenpreis, Rabatt und Preiseinheit.
 */
export const supplierItems = pgTable(
  'supplier_items',
  {
    id: serial('id').primaryKey(),
    partnerId: integer('partner_id')
      .notNull()
      .references(() => partners.id, { onDelete: 'cascade' }),
    code: varchar('code', { length: 50 }),
    name: varchar('name', { length: 200 }),
    longText: text('long_text'),
    productId: integer('product_id').references(() => products.id, { onDelete: 'set null' }),
    /** Mengeneinheit des Lieferanten (Text aus Datanorm) */
    uom: varchar('uom', { length: 10 }),
    /** Preise gelten je 1, 10, 100 oder 1000 Einheiten */
    priceUnit: integer('price_unit').notNull().default(1),
    listPrice: numeric('list_price', { precision: 14, scale: 2 }),
    netPrice: numeric('net_price', { precision: 14, scale: 4 }),
    /** Rabatt des Artikels aus dem Preissatz (P), % */
    itemDiscount: numeric('item_discount', { precision: 9, scale: 5 }),
    discountGroup: varchar('discount_group', { length: 20 }),
    discount: numeric('discount', { precision: 9, scale: 5 }),
    price: numeric('price', { precision: 14, scale: 4 }),
    priceBasis: varchar('price_basis', { length: 10 }),
    ean: varchar('ean', { length: 20 }),
    matchcode: varchar('matchcode', { length: 30 }),
    mainGroup: varchar('main_group', { length: 10 }),
    productGroup: varchar('product_group', { length: 20 }),
    groupName: varchar('group_name', { length: 200 }),
    packQty: numeric('pack_qty', { precision: 14, scale: 3 }),
    minQty: numeric('min_qty', { precision: 14, scale: 3 }),
    leadDays: integer('lead_days'),
    sequence: integer('sequence').notNull().default(10),
    validFrom: date('valid_from'),
    source: varchar('source', { length: 10 }).notNull().default('manual'),
    importId: integer('import_id').references(() => datanormImports.id, { onDelete: 'set null' }),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    uniqueIndex('supplier_items_code_uq').on(t.partnerId, t.code),
    index('supplier_items_product_idx').on(t.productId),
    index('supplier_items_import_idx').on(t.importId),
    index('supplier_items_ean_idx').on(t.ean),
    index('supplier_items_group_idx').on(t.partnerId, t.discountGroup),
  ],
);

/* ───────────── Materialanforderung (Bedarf aus Projekt/Baustelle) ───────────── */

export const materialRequests = pgTable(
  'material_requests',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 20 }).unique(),
    name: varchar('name', { length: 200 }),
    requestedBy: integer('requested_by').references(() => users.id),
    projectId: integer('project_id').references(() => projects.id),
    taskId: integer('task_id').references(() => tasks.id),
    neededBy: date('needed_by'),
    /** Ziel: Fahrzeug oder Baustelle */
    locationId: integer('location_id').references(() => stockLocations.id),
    /** Quelle für die Kommissionierung */
    sourceLocationId: integer('source_location_id').references(() => stockLocations.id),
    state: varchar('state', { length: 20 }).notNull().default('draft'),
    amountEstimated: numeric('amount_estimated', { precision: 14, scale: 2 }).notNull().default('0'),
    approvedBy: integer('approved_by').references(() => users.id),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    rejectReason: varchar('reject_reason', { length: 500 }),
    readyForPickup: boolean('ready_for_pickup').notNull().default(false),
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...custom,
    ...tracking,
  },
  (t) => [
    index('material_requests_project_idx').on(t.projectId),
    index('material_requests_state_idx').on(t.state),
    index('material_requests_location_idx').on(t.locationId),
    index('material_requests_source_location_idx').on(t.sourceLocationId),
    index('material_requests_task_idx').on(t.taskId),
  ],
);

export const materialRequestLines = pgTable(
  'material_request_lines',
  {
    id: serial('id').primaryKey(),
    requestId: integer('request_id')
      .notNull()
      .references(() => materialRequests.id, { onDelete: 'cascade' }),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id),
    quantity: numeric('quantity', { precision: 14, scale: 3 }).notNull(),
    note: varchar('note', { length: 300 }),
    /** Lieferstatus, von der Datenbank aus Lager und Einkauf berechnet */
    deliveryState: varchar('delivery_state', { length: 20 }).notNull().default('open'),
    expectedDate: date('expected_date'),
    qtyDelivered: numeric('qty_delivered', { precision: 14, scale: 3 }).notNull().default('0'),
    qtyReserved: numeric('qty_reserved', { precision: 14, scale: 3 }).notNull().default('0'),
    qtyOrdered: numeric('qty_ordered', { precision: 14, scale: 3 }).notNull().default('0'),
    /** Nachfüllung aus einem Meldebestand */
    reorderRuleId: integer('reorder_rule_id').references((): AnyPgColumn => stockReorderRules.id),
    sequence: integer('sequence').notNull().default(10),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('material_request_lines_request_idx').on(t.requestId),
    index('material_request_lines_product_idx').on(t.productId),
    index('material_request_lines_reorder_rule_idx').on(t.reorderRuleId),
  ],
);

/**
 * Meldebestand je Produkt und Lagerort (Lager oder Fahrzeug samt Plätzen). Bestand, Erwartet, „nachbestellen“ und die
 * Menge bis zum Höchstbestand rechnet die Datenbank (Migration 0167) und hält sie aktuell.
 */
export const stockReorderRules = pgTable(
  'stock_reorder_rules',
  {
    id: serial('id').primaryKey(),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    locationId: integer('location_id')
      .notNull()
      .references(() => stockLocations.id),
    minQty: numeric('min_qty', { precision: 14, scale: 3 }).notNull().default('0'),
    maxQty: numeric('max_qty', { precision: 14, scale: 3 }).notNull(),
    multiple: numeric('multiple', { precision: 14, scale: 3 }),
    supplierId: integer('supplier_id').references(() => partners.id),
    /** Fahrzeuge: aus diesem Lager nachfüllen (Materialanforderung) statt bestellen */
    sourceLocationId: integer('source_location_id').references(() => stockLocations.id),
    notes: text('notes'),
    /** „Produkt – Lagerort“, von der Datenbank gesetzt */
    displayName: text('display_name'),
    qtyOnHand: numeric('qty_on_hand', { precision: 14, scale: 3 }).notNull().default('0'),
    qtyReserved: numeric('qty_reserved', { precision: 14, scale: 3 }).notNull().default('0'),
    qtyIncoming: numeric('qty_incoming', { precision: 14, scale: 3 }).notNull().default('0'),
    qtyForecast: numeric('qty_forecast', { precision: 14, scale: 3 }).notNull().default('0'),
    triggered: boolean('triggered').notNull().default(false),
    qtyToOrder: numeric('qty_to_order', { precision: 14, scale: 3 }).notNull().default('0'),
    notifiedOn: date('notified_on'),
    refreshedAt: timestamp('refreshed_at', { withTimezone: true }),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('stock_reorder_rules_product_idx').on(t.productId),
    index('stock_reorder_rules_location_idx').on(t.locationId),
    index('stock_reorder_rules_supplier_idx').on(t.supplierId),
    index('stock_reorder_rules_source_idx').on(t.sourceLocationId),
    index('stock_reorder_rules_company_idx').on(t.companyId),
  ],
);

/* ───────────── Kabelstücke (Eigenmodul cable_roll) ───────────── */

export const cablePieces = pgTable(
  'cable_pieces',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 20 }).unique(),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id),
    locationId: integer('location_id').references(() => stockLocations.id),
    lot: varchar('lot', { length: 60 }),
    originalLength: numeric('original_length', { precision: 12, scale: 2 }).notNull(),
    remainingLength: numeric('remaining_length', { precision: 12, scale: 2 }).notNull(),
    state: varchar('state', { length: 20 }).notNull().default('available'),
    note: text('note'),
    companyId: integer('company_id').references(() => companies.id),
    /** Herkunft aus Odoo (cable.roll) für erneute Importläufe */
    odooRef: varchar('odoo_ref', { length: 150 }).unique(),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('cable_pieces_product_idx').on(t.productId),
    index('cable_pieces_location_idx').on(t.locationId),
  ],
);

/** Zuschnittprotokoll – unveränderlich */
export const cableCuts = pgTable(
  'cable_cuts',
  {
    id: serial('id').primaryKey(),
    pieceId: integer('piece_id')
      .notNull()
      .references(() => cablePieces.id),
    length: numeric('length', { precision: 12, scale: 2 }).notNull(),
    taskId: integer('task_id').references(() => tasks.id),
    projectId: integer('project_id').references(() => projects.id),
    reference: varchar('reference', { length: 100 }),
    moveId: integer('move_id').references(() => stockMoves.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    createdBy: integer('created_by'),
  },
  (t) => [
    index('cable_cuts_piece_idx').on(t.pieceId),
    index('cable_cuts_move_idx').on(t.moveId),
    index('cable_cuts_project_idx').on(t.projectId),
    index('cable_cuts_task_idx').on(t.taskId),
  ],
);

/* ───────────── Inventur ───────────── */

export const stockInventories = pgTable(
  'stock_inventories',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 20 }).unique(),
    name: varchar('name', { length: 200 }),
    /** Lager oder Lagerplatz; gezählt werden er und alle Unterplätze */
    locationId: integer('location_id')
      .notNull()
      .references(() => stockLocations.id),
    date: date('date').notNull().default(sql`current_date`),
    state: varchar('state', { length: 20 }).notNull().default('draft'),
    doneAt: timestamp('done_at', { withTimezone: true }),
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('stock_inventories_location_idx').on(t.locationId),
  ],
);

export const stockInventoryLines = pgTable(
  'stock_inventory_lines',
  {
    id: serial('id').primaryKey(),
    inventoryId: integer('inventory_id')
      .notNull()
      .references(() => stockInventories.id, { onDelete: 'cascade' }),
    locationId: integer('location_id')
      .notNull()
      .references(() => stockLocations.id),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id),
    /** Buchbestand beim Erstellen der Zeile bzw. beim Zählen (Vergleichsgröße der Differenz) */
    expectedQty: numeric('expected_qty', { precision: 14, scale: 3 }).notNull().default('0'),
    countedQty: numeric('counted_qty', { precision: 14, scale: 3 }),
    difference: numeric('difference', { precision: 14, scale: 3 }).generatedAlwaysAs(sql`counted_qty - expected_qty`),
    countedAt: timestamp('counted_at', { withTimezone: true }),
    countedBy: integer('counted_by').references(() => users.id),
    /** erst nach dem Start der Zählung in den Bereich gekommen (wird ungezählt nicht auf 0 gebucht) */
    addedAfterStart: boolean('added_after_start').notNull().default(false),
    ...tracking,
  },
  (t) => [
    uniqueIndex('stock_inventory_lines_uq').on(t.inventoryId, t.locationId, t.productId),
    index('stock_inventory_lines_location_idx').on(t.locationId),
    index('stock_inventory_lines_product_idx').on(t.productId),
  ],
);

/* ───────────── Eingangsrechnungen (Lieferantenrechnungen) ───────────── */

export const vendorBills = pgTable(
  'vendor_bills',
  {
    id: serial('id').primaryKey(),
    /** interne Belegnummer ER-… */
    number: varchar('number', { length: 20 }).unique(),
    /** Lieferant, Rechnungsnummer und -datum: Pflicht erst bei der Freigabe (per E-Mail Eingegangenes ist anfangs unvollständig) */
    partnerId: integer('partner_id').references(() => partners.id),
    purchaseOrderId: integer('purchase_order_id').references(() => purchaseOrders.id),
    /** Rechnungsnummer des Lieferanten */
    vendorRef: varchar('vendor_ref', { length: 100 }),
    invoiceDate: date('invoice_date'),
    dueDate: date('due_date'),
    receivedDate: date('received_date').notNull().default(sql`current_date`),
    state: varchar('state', { length: 20 }).notNull().default('draft'),
    /** § 13b UStG: Leistungsempfänger schuldet die Steuer */
    reverseCharge: boolean('reverse_charge').notNull().default(false),
    amountUntaxed: numeric('amount_untaxed', { precision: 14, scale: 2 }).notNull().default('0'),
    amountTax: numeric('amount_tax', { precision: 14, scale: 2 }).notNull().default('0'),
    amountTotal: numeric('amount_total', { precision: 14, scale: 2 }).notNull().default('0'),
    /** none (ohne Bestellung) / ok / deviation – von der Datenbank aus Bestellung und Wareneingang berechnet */
    matchState: varchar('match_state', { length: 20 }).notNull().default('none'),
    matchNotes: text('match_notes'),
    deviationNote: varchar('deviation_note', { length: 500 }),
    /** manual / email / upload */
    source: varchar('source', { length: 20 }).notNull().default('manual'),
    /** Beträge laut Beleg (E-Rechnung oder Texterkennung) – zum Abgleich mit den erfassten Positionen */
    documentNet: numeric('document_net', { precision: 14, scale: 2 }),
    documentTotal: numeric('document_total', { precision: 14, scale: 2 }),
    /** was beim Einlesen erkannt wurde und wie sicher */
    intakeNotes: text('intake_notes'),
    /** Text des Belegs (aus PDF oder Texterkennung) – durchsuchbar */
    documentText: text('document_text'),
    /** SHA-256 des Belegs – derselbe Beleg wird nicht zweimal angelegt */
    documentHash: varchar('document_hash', { length: 64 }),
    inboxMessageId: integer('inbox_message_id').references((): AnyPgColumn => inboxMessages.id),
    approvedBy: integer('approved_by').references(() => users.id),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    /** Tag der letzten Zahlung, sobald nichts mehr offen ist */
    paidAt: date('paid_at'),
    /** Summe der Zahlungen (vendor_bill_payments) – pflegt die Datenbank */
    amountPaid: numeric('amount_paid', { precision: 14, scale: 2 }).notNull().default('0'),
    /** Summe Skonto/Abzug der Zahlungen – pflegt die Datenbank */
    discount: numeric('discount', { precision: 14, scale: 2 }).notNull().default('0'),
    /** Steuerabzug bei Bauleistungen (§ 48 EStG) aus den Zahlungen – pflegt die Datenbank */
    taxWithheld: numeric('tax_withheld', { precision: 14, scale: 2 }).notNull().default('0'),
    /** noch offen: Rechnungsbetrag − gezahlt − Skonto − Steuerabzug */
    amountResidual: numeric('amount_residual', { precision: 14, scale: 2 }).notNull().default('0'),
    /** Bauleistung: bei Zahlungen 15 % Steuerabzug, wenn keine Freistellungsbescheinigung vorliegt (Vorgabe vom Lieferanten) */
    constructionTax: boolean('construction_tax').notNull().default(false),
    /** Sicherheitseinbehalt: Prozentsatz, Betrag (beim Freigeben vom Bruttobetrag), läuft bis, freigegeben am, abgelöst durch Bürgschaft */
    retentionPercent: numeric('retention_percent', { precision: 5, scale: 2 }),
    retentionAmount: amount('retention_amount'),
    retentionUntil: date('retention_until'),
    retentionReleasedOn: date('retention_released_on'),
    retentionGuaranteeId: integer('retention_guarantee_id').references((): AnyPgColumn => guarantees.id),
    /** noch einbehalten (Datenbank) – und was ohne Einbehalt offen ist: das wird gemahnt, eingezogen bzw. überwiesen */
    retentionHeld: numeric('retention_held', { precision: 14, scale: 2 }).generatedAlwaysAs(
      sql`CASE WHEN state IN ('approved', 'paid') AND retention_released_on IS NULL AND retention_amount > 0 THEN greatest(least(retention_amount, amount_residual), 0) ELSE 0 END`,
    ),
    amountDue: numeric('amount_due', { precision: 14, scale: 2 }).generatedAlwaysAs(
      sql`amount_residual - CASE WHEN state IN ('approved', 'paid') AND retention_released_on IS NULL AND retention_amount > 0 THEN greatest(least(retention_amount, amount_residual), 0) ELSE 0 END`,
    ),

    projectId: integer('project_id').references(() => projects.id),
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...custom,
    ...tracking,
  },
  (t) => [
    index('vendor_bills_partner_idx').on(t.partnerId),
    index('vendor_bills_order_idx').on(t.purchaseOrderId),
    index('vendor_bills_state_idx').on(t.state),
    index('vendor_bills_inbox_message_idx').on(t.inboxMessageId),
    index('vendor_bills_project_idx').on(t.projectId),
  ],
);

export const vendorBillLines = pgTable(
  'vendor_bill_lines',
  {
    id: serial('id').primaryKey(),
    billId: integer('bill_id')
      .notNull()
      .references(() => vendorBills.id, { onDelete: 'cascade' }),
    productId: integer('product_id').references(() => products.id),
    description: varchar('description', { length: 500 }).notNull(),
    quantity: numeric('quantity', { precision: 14, scale: 3 }).notNull().default('1'),
    unitPrice: numeric('unit_price', { precision: 14, scale: 4 }).notNull().default('0'),
    taxRate: varchar('tax_rate', { length: 5 }).notNull().default('19'),
    subtotal: numeric('subtotal', { precision: 14, scale: 2 }).generatedAlwaysAs(sql`round(quantity * unit_price, 2)`),
    /** Aufwandskonto (DATEV), vorbelegt aus der Produktkategorie */
    account: varchar('account', { length: 10 }),
    purchaseLineId: integer('purchase_line_id').references(() => purchaseOrderLines.id),
    projectId: integer('project_id').references(() => projects.id),
    /** an den Kunden des Projekts weiterberechnen */
    rebill: boolean('rebill').notNull().default(false),
    /** Zuschlag in %, leer = Vorgabe des Unternehmens */
    rebillMarkup: numeric('rebill_markup', { precision: 6, scale: 2 }),
    /** Ausgangsrechnung, in der die Kosten weiterberechnet sind (von der Datenbank gepflegt; Storno gibt sie frei) */
    rebillInvoiceId: integer('rebill_invoice_id').references((): AnyPgColumn => invoices.id, { onDelete: 'set null' }),
    sequence: integer('sequence').notNull().default(10),
    active: boolean('active').notNull().default(true),
    ...custom,
    ...tracking,
  },
  (t) => [
    index('vendor_bill_lines_bill_idx').on(t.billId),
    index('vendor_bill_lines_po_line_idx').on(t.purchaseLineId),
    index('vendor_bill_lines_rebill_idx').on(t.projectId).where(sql`rebill AND rebill_invoice_id IS NULL`),
    index('vendor_bill_lines_project_idx').on(t.projectId).where(sql`project_id IS NOT NULL`),
    index('vendor_bill_lines_product_idx').on(t.productId),
    index('vendor_bill_lines_rebill_invoice_idx').on(t.rebillInvoiceId),
  ],
);

/* ───────────── Posteingang (E-Mails an die Rechnungsadresse) ───────────── */

export const inboxMessages = pgTable(
  'inbox_messages',
  {
    id: serial('id').primaryKey(),
    messageId: varchar('message_id', { length: 500 }).unique(),
    mailFrom: varchar('mail_from', { length: 320 }),
    mailTo: varchar('mail_to', { length: 1000 }),
    subject: varchar('subject', { length: 500 }),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    /** Größe der Original-E-Mail; die .eml-Datei selbst liegt unverändert als Anhang am Eintrag (GoBD) */
    size: integer('size').notNull(),
    /** new / done / ignored / error */
    state: varchar('state', { length: 20 }).notNull().default('new'),
    note: text('note'),
    attempts: integer('attempts').notNull().default(0),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [index('inbox_messages_state_idx').on(t.state)],
);

/* ───────────── Zeiterfassung (Anwesenheit) ───────────── */

export const attendances = pgTable(
  'attendances',
  {
    id: serial('id').primaryKey(),
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id),
    checkIn: timestamp('check_in', { withTimezone: true }).notNull(),
    checkOut: timestamp('check_out', { withTimezone: true }),
    /** kiosk / terminal / app / manual / auto / offline (App ohne Netz, nachgesendet) */
    source: varchar('source', { length: 20 }).notNull().default('manual'),
    checkOutSource: varchar('check_out_source', { length: 20 }),
    device: varchar('device', { length: 100 }),
    /** Dauer in Minuten (von der Datenbank) */
    minutes: integer('minutes'),
    /** automatisch beendet (Abmeldung vergessen) – bitte prüfen */
    autoClosed: boolean('auto_closed').notNull().default(false),
    note: varchar('note', { length: 500 }),
    /** gebucht auf dieses Projekt (App: beim Kommen gewählt oder gewechselt); leer = nach Einsatzplan verteilt */
    projectId: integer('project_id').references(() => projects.id),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [index('attendances_employee_idx').on(t.employeeId, t.checkIn), index('attendances_project_idx').on(t.projectId).where(sql`project_id IS NOT NULL`)],
);

/** Tagesübersicht je Mitarbeiter – von der Datenbank aus den Anwesenheiten berechnet */
export const attendanceDays = pgTable(
  'attendance_days',
  {
    id: serial('id').primaryKey(),
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id),
    day: date('day').notNull(),
    firstIn: timestamp('first_in', { withTimezone: true }),
    lastOut: timestamp('last_out', { withTimezone: true }),
    /** gestempelte Zeit (ohne gestempelte Pausen) */
    workedMinutes: integer('worked_minutes').notNull().default(0),
    /** gestempelte Pausen (Lücken ab 15 Minuten zählen nach ArbZG) */
    breakMinutes: integer('break_minutes').notNull().default(0),
    /** nach ArbZG § 4 abgezogene Pause, soweit nicht gestempelt */
    deductedMinutes: integer('deducted_minutes').notNull().default(0),
    netMinutes: integer('net_minutes').notNull().default(0),
    targetMinutes: integer('target_minutes').notNull().default(0),
    balanceMinutes: integer('balance_minutes').notNull().default(0),
    holiday: varchar('holiday', { length: 60 }),
    /** genehmigte Abwesenheit an diesem Tag (z. B. Urlaub, halber Tag) */
    leaveName: varchar('leave_name', { length: 80 }),
    /** als gearbeitet angerechnet (Urlaub, Krankheit …) */
    leaveMinutes: integer('leave_minutes').notNull().default(0),
    flags: text('flags').array().notNull().default(sql`'{}'::text[]`),
    /** geprüft (Hinweise erledigt) */
    reviewed: boolean('reviewed').notNull().default(false),
    companyId: integer('company_id').references(() => companies.id),
    ...tracking,
  },
  (t) => [uniqueIndex('attendance_days_uq').on(t.employeeId, t.day), index('attendance_days_day_idx').on(t.day)],
);


/* ───────────── Abwesenheiten (Urlaub, Krankheit …) ───────────── */

/** Abwesenheitsarten – was sie für Soll, Urlaubskonto und Freigabe bedeuten */
export const leaveTypes = pgTable('leave_types', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 60 }).notNull(),
  /** vacation / sick / child_sick / special / overtime / school / unpaid / other */
  kind: varchar('kind', { length: 20 }).notNull().default('other'),
  /** credit = Sollzeit gilt als gearbeitet, none = kein Soll an dem Tag, overtime = Soll bleibt (Zeitkonto sinkt) */
  effect: varchar('effect', { length: 10 }).notNull().default('credit'),
  deductsVacation: boolean('deducts_vacation').notNull().default(false),
  needsApproval: boolean('needs_approval').notNull().default(true),
  /** Mitarbeiter dürfen selbst beantragen bzw. melden */
  selfService: boolean('self_service').notNull().default(false),
  /** Nachweis (z. B. AU) nötig ab so vielen Kalendertagen; 0 = immer, leer = nie */
  certificateAfterDays: integer('certificate_after_days'),
  /** DATEV LODAS: Ausfallschlüssel (wie im Mandanten angelegt, z. B. U, K) – Abwesenheitstage gehen ins Kalendarium */
  lodasAbsenceKey: varchar('lodas_absence_key', { length: 10 }),
  /** DATEV LODAS: Lohnart für die bezahlten Ausfallstunden bei Stundenlöhnern (leer = nur Ausfallschlüssel) */
  lodasWageType: varchar('lodas_wage_type', { length: 10 }),
  sequence: integer('sequence').notNull().default(10),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

export const leaves = pgTable(
  'leaves',
  {
    id: serial('id').primaryKey(),
    /** Bezeichnung, z. B. „Urlaub 03.11.–07.11.2026“ (von der Datenbank) */
    name: varchar('name', { length: 120 }),
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id),
    typeId: integer('type_id')
      .notNull()
      .references(() => leaveTypes.id),
    dateFrom: date('date_from').notNull(),
    dateTo: date('date_to').notNull(),
    /** full / am / pm (halbe Tage nur bei einem Tag) */
    dayPart: varchar('day_part', { length: 4 }).notNull().default('full'),
    /** Arbeitstage ohne Feiertage (von der Datenbank) */
    days: numeric('days', { precision: 5, scale: 1 }).notNull().default('0'),
    /** requested / approved / rejected / cancelled */
    state: varchar('state', { length: 12 }).notNull().default('requested'),
    approverId: integer('approver_id').references(() => users.id),
    decidedBy: integer('decided_by').references(() => users.id),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    rejectReason: varchar('reject_reason', { length: 500 }),
    certificateRequired: boolean('certificate_required').notNull().default(false),
    certificateReceived: boolean('certificate_received').notNull().default(false),
    note: varchar('note', { length: 500 }),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [index('leaves_employee_idx').on(t.employeeId, t.dateFrom), index('leaves_state_idx').on(t.state)],
);

/** Urlaubskorrektur: Startbestand bei Einführung, Sonderregelungen (+/- Tage in einem Jahr) */
export const leaveAdjustments = pgTable('leave_adjustments', {
  id: serial('id').primaryKey(),
  employeeId: integer('employee_id')
    .notNull()
    .references(() => employees.id),
  year: integer('year').notNull(),
  days: numeric('days', { precision: 5, scale: 1 }).notNull(),
  reason: varchar('reason', { length: 200 }).notNull(),
  companyId: integer('company_id').references(() => companies.id),
  ...tracking,
});

/**
 * Hinweis des Arbeitgebers auf den Resturlaub eines Jahres und dessen Verfall (BAG 9 AZR 541/15).
 * Ohne Hinweis vor dem Stichtag verfällt der Übertrag nicht (leave_vacation_balance).
 */
export const vacationNotices = pgTable(
  'vacation_notices',
  {
    id: serial('id').primaryKey(),
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id),
    /** Urlaubsjahr, dessen Rest gemeint ist (verfällt zum Stichtag im Folgejahr) */
    year: integer('year').notNull(),
    notifiedOn: date('notified_on').notNull(),
    /** Resturlaub laut Konto beim Erfassen (von der Datenbank) */
    days: numeric('days', { precision: 5, scale: 1 }),
    note: varchar('note', { length: 300 }),
    companyId: integer('company_id').references(() => companies.id),
    ...tracking,
  },
  (t) => [index('vacation_notices_emp_idx').on(t.employeeId, t.year)],
);

/** Durch eine Krankmeldung herausgenommene Urlaubstage – stehen wieder, wenn die Krankmeldung entfällt (von der Datenbank) */
export const leaveSickCuts = pgTable(
  'leave_sick_cuts',
  {
    id: serial('id').primaryKey(),
    /** ohne Fremdschlüssel: wird beim Löschen der Krankmeldung noch gebraucht */
    sickLeaveId: integer('sick_leave_id').notNull(),
    vacationLeaveId: integer('vacation_leave_id')
      .notNull()
      .references(() => leaves.id, { onDelete: 'cascade' }),
    tailLeaveId: integer('tail_leave_id').references(() => leaves.id, { onDelete: 'set null' }),
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id),
    typeId: integer('type_id')
      .notNull()
      .references(() => leaveTypes.id),
    dateFrom: date('date_from').notNull(),
    dateTo: date('date_to').notNull(),
    dayPart: varchar('day_part', { length: 4 }).notNull(),
    state: varchar('state', { length: 12 }).notNull(),
    approverId: integer('approver_id').references(() => users.id),
    decidedBy: integer('decided_by').references(() => users.id),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    /** true: Urlaub gekürzt (Anfang blieb), false: storniert */
    shortened: boolean('shortened').notNull(),
    restoredLeaveId: integer('restored_leave_id').references(() => leaves.id, { onDelete: 'set null' }),
    restoredAt: timestamp('restored_at', { withTimezone: true }),
    note: varchar('note', { length: 300 }),
    companyId: integer('company_id').references(() => companies.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('leave_sick_cuts_sick_idx').on(t.sickLeaveId),
    index('leave_sick_cuts_vacation_idx').on(t.vacationLeaveId),
    index('leave_sick_cuts_employee_idx').on(t.employeeId),
    index('leave_sick_cuts_restored_leave_idx').on(t.restoredLeaveId),
    index('leave_sick_cuts_tail_leave_idx').on(t.tailLeaveId),
  ],
);


/* ───────────── Benachrichtigungen ───────────── */

/** Benachrichtigung an einen Benutzer – in der App (Glocke) und/oder per E-Mail, je nach Einstellung des Benutzers */
export const notifications = pgTable(
  'notifications',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    title: varchar('title', { length: 200 }).notNull(),
    body: text('body'),
    /** Ziel in der App, z. B. /urlaub oder /m/leave/12 */
    url: varchar('url', { length: 300 }),
    /** Anlass, z. B. leave.requested – für Filter und spätere Einstellungen je Anlass */
    topic: varchar('topic', { length: 60 }),
    model: varchar('model', { length: 60 }),
    recordId: integer('record_id'),
    readAt: timestamp('read_at', { withTimezone: true }),
    /** none / pending / sent / failed / skipped */
    emailState: varchar('email_state', { length: 10 }).notNull().default('none'),
    emailAttempts: integer('email_attempts').notNull().default(0),
    emailNextAt: timestamp('email_next_at', { withTimezone: true }),
    emailError: varchar('email_error', { length: 500 }),
    emailedAt: timestamp('emailed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('notifications_user_idx').on(t.userId, t.createdAt), index('notifications_mail_idx').on(t.emailState, t.emailNextAt)],
);


/* ───────────── Lohnexport (DATEV LODAS) ───────────── */

/** Ein erzeugter Monatsexport – die Datei hängt als Anhang am Datensatz (Nachweis, erneut herunterladen) */
/** übergebene Zahlungen (Buchungsstapel „Zahlungen“ an DATEV) */
export const datevPaymentExports = pgTable('datev_payment_exports', {
  id: serial('id').primaryKey(),
  dateFrom: date('date_from').notNull(),
  dateTo: date('date_to').notNull(),
  fileName: varchar('file_name', { length: 120 }).notNull(),
  lines: integer('lines').notNull().default(0),
  customerPayments: integer('customer_payments').notNull().default(0),
  vendorPayments: integer('vendor_payments').notNull().default(0),
  amountIn: numeric('amount_in', { precision: 14, scale: 2 }).notNull().default('0'),
  amountOut: numeric('amount_out', { precision: 14, scale: 2 }).notNull().default('0'),
  skontoAmount: numeric('skonto_amount', { precision: 14, scale: 2 }).notNull().default('0'),
  warnings: text('warnings'),
  companyId: integer('company_id').references(() => companies.id),
  ...tracking,
});

/** welche Zahlung in welchem Stapel steckt (jede nur einmal) */
export const datevPaymentItems = pgTable(
  'datev_payment_items',
  {
    id: serial('id').primaryKey(),
    exportId: integer('export_id')
      .notNull()
      .references(() => datevPaymentExports.id),
    /** invoice_payment / vendor_bill */
    kind: varchar('kind', { length: 20 }).notNull(),
    refId: integer('ref_id').notNull(),
  },
  (t) => [
    uniqueIndex('datev_payment_items_uq').on(t.kind, t.refId),
    index('datev_payment_items_export_idx').on(t.exportId),
  ],
);

export const payrollMasterExports = pgTable('payroll_master_exports', {
  id: serial('id').primaryKey(),
  /** new = nur neue/geänderte, all = alle */
  scope: varchar('scope', { length: 3 }).notNull().default('new'),
  fileName: varchar('file_name', { length: 120 }).notNull(),
  employees: integer('employees').notNull().default(0),
  warnings: text('warnings'),
  companyId: integer('company_id').references(() => companies.id),
  ...tracking,
});

export const payrollExports = pgTable(
  'payroll_exports',
  {
    id: serial('id').primaryKey(),
    /** Abrechnungsmonat (erster Tag) */
    month: date('month').notNull(),
    /** sum / daily */
    hoursMode: varchar('hours_mode', { length: 5 }).notNull(),
    fileName: varchar('file_name', { length: 120 }).notNull(),
    employees: integer('employees').notNull().default(0),
    lines: integer('lines').notNull().default(0),
    hours: numeric('hours', { precision: 10, scale: 2 }).notNull().default('0'),
    absenceDays: numeric('absence_days', { precision: 8, scale: 1 }).notNull().default('0'),
    /** übergebene Spesen: Einträge und Summe */
    expenseLines: integer('expense_lines').notNull().default(0),
    expenseAmount: numeric('expense_amount', { precision: 10, scale: 2 }).notNull().default('0'),
    /** übergebene Zuschlagsstunden und ausgezahlte Überstunden */
    surchargeHours: numeric('surcharge_hours', { precision: 10, scale: 2 }).notNull().default('0'),
    payoutHours: numeric('payout_hours', { precision: 10, scale: 2 }).notNull().default('0'),
    /** Hinweise beim Erzeugen, eine Zeile je Hinweis */
    warnings: text('warnings'),
    companyId: integer('company_id').references(() => companies.id),
    ...tracking,
  },
  (t) => [index('payroll_exports_month_idx').on(t.companyId, t.month)],
);

/* ───────────── Spesen: Verpflegungspauschalen, Auslöse, Fahrtkosten, Auslagen ───────────── */

/**
 * Sätze mit Gültigkeit ab einem Datum (Pauschalen ändern sich). NULL als Unternehmen = für alle.
 * Codes `meal_8h`, `meal_24h`, `meal_travel`, `mileage_car` und `receipt` braucht die Berechnung; Auslöse-Sätze legt das Büro an.
 */
export const expenseRates = pgTable(
  'expense_rates',
  {
    id: serial('id').primaryKey(),
    code: varchar('code', { length: 20 }).notNull(),
    name: varchar('name', { length: 100 }).notNull(),
    /** meal / tariff / mileage / receipt / lodging / lodging_flat */
    kind: varchar('kind', { length: 12 }).notNull(),
    /** day / km / eur */
    unit: varchar('unit', { length: 4 }).notNull().default('day'),
    amount: numeric('amount', { precision: 10, scale: 4 }).notNull().default('0'),
    /** davon steuerfrei je Einheit; leer = alles steuerfrei */
    taxfreeAmount: numeric('taxfree_amount', { precision: 10, scale: 4 }),
    /** LODAS-Lohnart für den steuerfreien Teil bzw. den steuerpflichtigen Rest */
    wageType: varchar('wage_type', { length: 4 }),
    wageTypeTaxable: varchar('wage_type_taxable', { length: 4 }),
    validFrom: date('valid_from').notNull().default(sql`'2000-01-01'`),
    sequence: integer('sequence').notNull().default(10),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [index('expense_rates_code_idx').on(t.code, t.validFrom)],
);

/** Wann zuletzt an offene Spesen erinnert wurde (je Person und Art; Sammelmeldung höchstens einmal pro Woche) */
export const expenseReminders = pgTable(
  'expense_reminders',
  {
    kind: varchar('kind', { length: 10 }).notNull(), // draft (Mitarbeiter/in) | review (Prüfer/in, user_id)
    targetId: integer('target_id').notNull(),
    sentOn: date('sent_on').notNull(),
  },
  (t) => [primaryKey({ columns: [t.kind, t.targetId] })],
);

/** Auslandspauschalen (BMF-Schreiben, jährlich neu): Verpflegung 24 Std. / An-, Abreisetag und mehr als 8 Std., Übernachtung (nur Arbeitgebererstattung) */
export const expenseCountries = pgTable(
  'expense_countries',
  {
    id: serial('id').primaryKey(),
    /** Land oder „Land – Stadt“ */
    name: varchar('name', { length: 120 }).notNull(),
    meal24h: numeric('meal_24h', { precision: 8, scale: 2 }).notNull(),
    meal8h: numeric('meal_8h', { precision: 8, scale: 2 }).notNull(),
    lodging: numeric('lodging', { precision: 8, scale: 2 }).notNull(),
    validFrom: date('valid_from').notNull().default('2026-01-01'),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [uniqueIndex('expense_countries_name_uq').on(t.name, t.validFrom)],
);

/** Dienstreise: bündelt die Einträge einer mehrtägigen (oder eintägigen) Reise */
export const expenseTrips = pgTable(
  'expense_trips',
  {
    id: serial('id').primaryKey(),
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id),
    name: varchar('name', { length: 160 }).notNull(),
    destination: varchar('destination', { length: 100 }),
    startDay: date('start_day').notNull(),
    endDay: date('end_day').notNull(),
    projectId: integer('project_id').references(() => projects.id),
    /** Reiseziel im Ausland (leer = Inland) */
    countryId: integer('country_id').references(() => expenseCountries.id),
    /** geplant (Vorschuss beantragt, Reise noch nicht abgerechnet) */
    planned: boolean('planned').notNull().default(false),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('expense_trips_employee_idx').on(t.employeeId, t.startDay),
    index('expense_trips_project_idx').on(t.projectId),
  ],
);

/** Reisekostenvorschuss zu einer geplanten Dienstreise: Auszahlung und Verrechnung laufen über die Lohnabrechnung (DATEV LODAS) */
export const expenseAdvances = pgTable(
  'expense_advances',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 200 }),
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id),
    tripId: integer('trip_id')
      .notNull()
      .references(() => expenseTrips.id),
    amount: numeric('amount', { precision: 10, scale: 2 }).notNull(),
    reason: varchar('reason', { length: 300 }),
    /** requested / approved / rejected / cancelled */
    state: varchar('state', { length: 12 }).notNull().default('requested'),
    approverId: integer('approver_id').references(() => users.id),
    decidedBy: integer('decided_by').references(() => users.id),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    rejectReason: varchar('reject_reason', { length: 500 }),
    /** Lohnexport der Auszahlung und der Verrechnung mit der Reiseabrechnung */
    exportedIn: integer('exported_in').references(() => payrollExports.id),
    settledIn: integer('settled_in').references(() => payrollExports.id),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('expense_advances_employee_idx').on(t.employeeId),
    uniqueIndex('expense_advances_trip_uq')
      .on(t.tripId)
      .where(sql`${t.state} IN ('requested', 'approved') AND ${t.active}`),
  ],
);

export const expenses = pgTable(
  'expenses',
  {
    id: serial('id').primaryKey(),
    /** Bezeichnung von der Datenbank, z. B. „Verpflegung 12.11.2026“ */
    name: varchar('name', { length: 160 }),
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id),
    /** meal / tariff / mileage / receipt / lodging / lodging_flat */
    kind: varchar('kind', { length: 12 }).notNull(),
    day: date('day').notNull(),
    projectId: integer('project_id').references(() => projects.id),
    description: varchar('description', { length: 300 }),
    /** draft / submitted / approved / rejected / cancelled */
    state: varchar('state', { length: 12 }).notNull().default('draft'),
    approverId: integer('approver_id').references(() => users.id),
    decidedBy: integer('decided_by').references(() => users.id),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    rejectReason: varchar('reject_reason', { length: 500 }),
    /** Verpflegung: day (eintägig, mehr als 8 Std.) / arrival / departure (mehrtägig) / full (24 Std.) */
    trip: varchar('trip', { length: 10 }),
    timeFrom: varchar('time_from', { length: 5 }),
    timeTo: varchar('time_to', { length: 5 }),
    hours: numeric('hours', { precision: 4, scale: 1 }),
    breakfast: boolean('breakfast').notNull().default(false),
    lunch: boolean('lunch').notNull().default(false),
    dinner: boolean('dinner').notNull().default(false),
    /** Auslöse: Satz; bei Fahrt und Beleg setzt die Datenbank den passenden Satz */
    rateId: integer('rate_id').references(() => expenseRates.id),
    /** Auslöse: Tage; Fahrt: Kilometer */
    quantity: numeric('quantity', { precision: 8, scale: 2 }),
    fromPlace: varchar('from_place', { length: 100 }),
    toPlace: varchar('to_place', { length: 100 }),
    /** Beleg: fuel / parking / material / purchase / train / flight / taxi / rental / other */
    category: varchar('category', { length: 10 }),
    merchant: varchar('merchant', { length: 100 }),
    receiptAmount: numeric('receipt_amount', { precision: 10, scale: 2 }),
    /** Erstattung und davon steuerfrei (von der Datenbank) */
    amount: numeric('amount', { precision: 10, scale: 2 }).notNull().default('0'),
    taxfreeAmount: numeric('taxfree_amount', { precision: 10, scale: 2 }).notNull().default('0'),
    /** Lohnexport, in dem der Eintrag übergeben wurde; danach unveränderlich */
    exportedIn: integer('exported_in').references(() => payrollExports.id),
    /** Dienstreise, zu der der Eintrag gehört */
    tripId: integer('trip_id').references(() => expenseTrips.id),
    /** Verpflegung und Übernachtungspauschale im Ausland: Satz des Reiseziels (leer = Inland) */
    countryId: integer('country_id').references(() => expenseCountries.id),
    /** Übernachtung: employee (selbst bezahlt) | company (von der Firma gebucht, z. B. vom Einkauf) */
    paidBy: varchar('paid_by', { length: 10 }).notNull().default('employee'),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('expenses_employee_idx').on(t.employeeId, t.day),
    index('expenses_state_idx').on(t.state),
    uniqueIndex('expenses_meal_day_uq')
      .on(t.employeeId, t.day)
      .where(sql`${t.kind} = 'meal' AND ${t.state} IN ('draft', 'submitted', 'approved') AND ${t.active}`),
    index('expenses_project_idx').on(t.projectId),
    index('expenses_rate_idx').on(t.rateId),
    index('expenses_trip_idx').on(t.tripId),
  ],
);

/* ───────────── Zahlungen, Kontoauszüge, E-Mail-Ausgang, Aufmaßblätter ───────────── */

/** Zahlungseingang (oder Erstattung bei Gutschriften) zu einer Rechnung; Skonto/Ausbuchung als writeoff */
/* ───────────── SEPA-Lastschrift: Einzugsläufe über fällige Rechnungen ───────────── */

export const debitRuns = pgTable(
  'debit_runs',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 30 }).notNull().unique(),
    /** draft = zusammenstellen, done = Datei erzeugt und Zahlungen verbucht, cancelled = storniert (Zahlungen zurückgenommen) */
    state: varchar('state', { length: 10 }).notNull().default('draft'),
    cancelReason: varchar('cancel_reason', { length: 300 }),
    /** Tag, an dem die Bank einzieht (Fälligkeit der Lastschrift) */
    executionDate: date('execution_date').notNull(),
    amountTotal: amount('amount_total'),
    lineCount: integer('line_count').notNull().default(0),
    /** erzeugte pain.008-Datei */
    fileId: integer('file_id').references((): AnyPgColumn => attachments.id),
    notes: text('notes'),
    companyId: integer('company_id')
      .notNull()
      .references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('debit_runs_state_idx').on(t.state),
    index('debit_runs_file_idx').on(t.fileId),
  ],
);

export const debitRunLines = pgTable(
  'debit_run_lines',
  {
    id: serial('id').primaryKey(),
    runId: integer('run_id')
      .notNull()
      .references(() => debitRuns.id, { onDelete: 'cascade' }),
    invoiceId: integer('invoice_id')
      .notNull()
      .references(() => invoices.id),
    partnerId: integer('partner_id')
      .notNull()
      .references(() => partners.id),
    amount: amount('amount'),
    mandateRef: varchar('mandate_ref', { length: 35 }).notNull(),
    mandateDate: date('mandate_date').notNull(),
    iban: varchar('iban', { length: 34 }).notNull(),
    bic: varchar('bic', { length: 11 }),
    accountHolder: varchar('account_holder', { length: 70 }).notNull(),
    /** Verwendungszweck (Rechnungsnummer) */
    remittance: varchar('remittance', { length: 140 }).notNull(),
    /** FRST = erster Einzug mit dem Mandat, RCUR = Folgelastschrift */
    seqType: varchar('seq_type', { length: 4 }).notNull().default('RCUR'),
    companyId: integer('company_id').references(() => companies.id),
    ...tracking,
  },
  (t) => [
    uniqueIndex('debit_run_lines_uq').on(t.runId, t.invoiceId),
    index('debit_run_lines_invoice_idx').on(t.invoiceId),
    index('debit_run_lines_partner_idx').on(t.partnerId),
  ],
);

/** Zahlungslauf (SEPA-Überweisung, pain.001): fällige Eingangsrechnungen an Lieferanten bezahlen */
export const paymentRuns = pgTable(
  'payment_runs',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 30 }).notNull().unique(),
    /** draft = zusammenstellen, done = Datei erzeugt und Zahlungen verbucht, cancelled = storniert (Zahlungen zurückgenommen) */
    state: varchar('state', { length: 10 }).notNull().default('draft'),
    cancelReason: varchar('cancel_reason', { length: 300 }),
    /** Tag, an dem die Bank überweist */
    executionDate: date('execution_date').notNull(),
    /** Rechnungen, die bis hierhin fällig werden oder deren Skontofrist bis hierhin abläuft (bis zum nächsten Lauf) */
    dueUntil: date('due_until').notNull(),
    amountTotal: amount('amount_total'),
    /** genutztes Skonto aller Überweisungen */
    discountTotal: amount('discount_total'),
    /** einbehaltene Bauabzugsteuer aller Überweisungen */
    taxTotal: amount('tax_total'),
    lineCount: integer('line_count').notNull().default(0),
    /** erzeugte pain.001-Datei */
    fileId: integer('file_id').references((): AnyPgColumn => attachments.id),
    notes: text('notes'),
    companyId: integer('company_id')
      .notNull()
      .references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('payment_runs_state_idx').on(t.state),
    index('payment_runs_file_idx').on(t.fileId),
    index('payment_runs_company_idx').on(t.companyId),
  ],
);

/** eine Überweisung je Eingangsrechnung */
export const paymentRunLines = pgTable(
  'payment_run_lines',
  {
    id: serial('id').primaryKey(),
    runId: integer('run_id')
      .notNull()
      .references(() => paymentRuns.id, { onDelete: 'cascade' }),
    billId: integer('bill_id')
      .notNull()
      .references(() => vendorBills.id),
    partnerId: integer('partner_id')
      .notNull()
      .references(() => partners.id),
    /** überwiesener Betrag */
    amount: amount('amount'),
    /** genutztes Skonto (gilt mit der Überweisung als ausgeglichen) */
    discount: amount('discount'),
    /** einbehaltene Bauabzugsteuer (gilt mit der Überweisung als ausgeglichen) */
    taxWithheld: amount('tax_withheld'),
    iban: varchar('iban', { length: 34 }).notNull(),
    bic: varchar('bic', { length: 11 }),
    accountHolder: varchar('account_holder', { length: 70 }).notNull(),
    /** Verwendungszweck (Rechnungsnummer des Lieferanten) */
    remittance: varchar('remittance', { length: 140 }).notNull(),
    companyId: integer('company_id').references(() => companies.id),
    ...tracking,
  },
  (t) => [
    uniqueIndex('payment_run_lines_uq').on(t.runId, t.billId),
    index('payment_run_lines_bill_idx').on(t.billId),
    index('payment_run_lines_partner_idx').on(t.partnerId),
  ],
);

export const invoicePayments = pgTable(
  'invoice_payments',
  {
    id: serial('id').primaryKey(),
    invoiceId: integer('invoice_id')
      .notNull()
      .references(() => invoices.id),
    date: date('date').notNull(),
    /** gezahlter Betrag (positiv; negativ nur bei einer Rückbuchung) */
    amount: amount('amount'),
    /** zusätzlich ausgeglichen ohne Geldfluss: Skonto, Kleindifferenz, Forderungsausfall */
    writeoff: amount('writeoff'),
    /** skonto / difference / bad_debt */
    writeoffReason: varchar('writeoff_reason', { length: 20 }),
    /** zusätzlich zum Betrag eingegangene Mahngebühren (gleicher Geldfluss, nicht Teil des Rechnungsbetrags) */
    fee: amount('fee'),
    bankLineId: integer('bank_line_id').references((): AnyPgColumn => bankStatementLines.id),
    note: varchar('note', { length: 300 }),
    /** Rückbuchung (z. B. Rücklastschrift nach der DATEV-Übergabe): hebt diese Zahlung mit umgekehrten Beträgen auf */
    reversalOfId: integer('reversal_of_id').references((): AnyPgColumn => invoicePayments.id),
    /** Einzug aus einem Lastschrift-Lauf: der Kontoumsatz wird mit dieser Zahlung verknüpft, statt eine neue anzulegen */
    debitRunLineId: integer('debit_run_line_id').references((): AnyPgColumn => debitRunLines.id),
    companyId: integer('company_id').references(() => companies.id),
    ...tracking,
  },
  (t) => [
    index('invoice_payments_invoice_idx').on(t.invoiceId),
    index('invoice_payments_bank_idx').on(t.bankLineId),
    uniqueIndex('invoice_payments_reversal_uq').on(t.reversalOfId),
    uniqueIndex('invoice_payments_debit_line_uq').on(t.debitRunLineId).where(sql`reversal_of_id IS NULL`),
  ],
);

/** Zahlung an einen Lieferanten (auch Teilzahlung); Vorzeichen wie die Eingangsrechnung, Rückbuchung umgekehrt */
export const vendorBillPayments = pgTable(
  'vendor_bill_payments',
  {
    id: serial('id').primaryKey(),
    billId: integer('bill_id')
      .notNull()
      .references(() => vendorBills.id),
    date: date('date').notNull(),
    /** gezahlter Betrag (bei Gutschriften des Lieferanten negativ = Erstattung) */
    amount: amount('amount'),
    /** zusätzlich ausgeglichen ohne Geldfluss: Skonto oder anderer Abzug */
    discount: amount('discount'),
    /** Steuerabzug bei Bauleistungen: 15 % der Gegenleistung, geht an das Finanzamt des Lieferanten */
    taxWithheld: amount('tax_withheld'),
    bankLineId: integer('bank_line_id').references((): AnyPgColumn => bankStatementLines.id),
    note: varchar('note', { length: 300 }),
    /** Rückbuchung nach der DATEV-Übergabe: hebt diese Zahlung mit umgekehrten Beträgen auf */
    reversalOfId: integer('reversal_of_id').references((): AnyPgColumn => vendorBillPayments.id),
    /** Überweisung aus einem Zahlungslauf (der Kontoumsatz wird nur verknüpft) */
    paymentRunLineId: integer('payment_run_line_id').references((): AnyPgColumn => paymentRunLines.id),
    companyId: integer('company_id').references(() => companies.id),
    ...tracking,
  },
  (t) => [
    index('vendor_bill_payments_bill_idx').on(t.billId),
    index('vendor_bill_payments_bank_idx').on(t.bankLineId),
    uniqueIndex('vendor_bill_payments_reversal_uq').on(t.reversalOfId),
    uniqueIndex('vendor_bill_payments_run_line_uq').on(t.paymentRunLineId).where(sql`reversal_of_id IS NULL`),
  ],
);

/* ───────────── Sicherheiten und Steuerabzug bei Bauleistungen ───────────── */

/** Bürgschaft: gestellt (unsere Bank bürgt gegenüber dem Kunden, Aval) oder erhalten (vom Nachunternehmer) */
export const guarantees = pgTable(
  'guarantees',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 30 }).notNull().unique(),
    /** given = von uns gestellt, received = vom Lieferanten erhalten */
    direction: varchar('direction', { length: 10 }).notNull(),
    /** performance = Vertragserfüllung, warranty = Mängelansprüche, advance = Vorauszahlung/Abschlag, payment = Zahlung (§ 650f BGB) */
    kind: varchar('kind', { length: 20 }).notNull().default('warranty'),
    partnerId: integer('partner_id')
      .notNull()
      .references(() => partners.id),
    /** Bank oder Versicherer und deren Nummer der Bürgschaft */
    guarantor: varchar('guarantor', { length: 200 }),
    guarantorRef: varchar('guarantor_ref', { length: 100 }),
    amount: numeric('amount', { precision: 14, scale: 2 }).notNull(),
    issuedOn: date('issued_on'),
    /** befristet bis (leer = unbefristet) */
    expiresOn: date('expires_on'),
    /** Rückgabe fällig ab (Ende der Gewährleistung bzw. Abnahme) */
    returnDue: date('return_due'),
    projectId: integer('project_id').references(() => projects.id),
    saleOrderId: integer('sale_order_id').references(() => saleOrders.id),
    purchaseOrderId: integer('purchase_order_id').references(() => purchaseOrders.id),
    /** active / returned / claimed (in Anspruch genommen) */
    state: varchar('state', { length: 10 }).notNull().default('active'),
    returnedOn: date('returned_on'),
    /** Avalprovision in % im Jahr (nur gestellte) */
    feePercent: numeric('fee_percent', { precision: 6, scale: 3 }),
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('guarantees_partner_idx').on(t.partnerId),
    index('guarantees_project_idx').on(t.projectId),
    index('guarantees_sale_order_idx').on(t.saleOrderId),
    index('guarantees_purchase_order_idx').on(t.purchaseOrderId),
    index('guarantees_open_idx').on(t.returnDue).where(sql`state = 'active' AND active`),
  ],
);

/* ───────────── Abnahme und Mängel (Gewährleistung) ───────────── */

/** Abnahme einer Leistung (Auftrag oder Projekt): Art, Vertragsgrundlage, Vorbehalte, Gewährleistung bis */
export const acceptances = pgTable(
  'acceptances',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 30 }).notNull().unique(),
    /** Gegenstand, z. B. „Teilabnahme Bauabschnitt 2“ */
    name: varchar('name', { length: 200 }),
    saleOrderId: integer('sale_order_id').references(() => saleOrders.id),
    projectId: integer('project_id').references(() => projects.id),
    /** Kunde (vom Auftrag bzw. Projekt) */
    partnerId: integer('partner_id')
      .notNull()
      .references(() => partners.id),
    /** formal = förmlich, partial = Teilabnahme, fictitious = fiktiv (§ 640 Abs. 2 BGB), implied = durch schlüssiges Verhalten */
    kind: varchar('kind', { length: 12 }).notNull().default('formal'),
    /** vob = VOB/B (4 Jahre), bgb = Werkvertrag (5 Jahre bei Bauwerken) */
    basis: varchar('basis', { length: 4 }).notNull().default('vob'),
    warrantyYears: smallint('warranty_years').notNull(),
    scope: text('scope'),
    /** draft / requested (Abnahme verlangt) / accepted / refused */
    state: varchar('state', { length: 10 }).notNull().default('draft'),
    requestedOn: date('requested_on'),
    deadline: date('deadline'),
    appointmentAt: timestamp('appointment_at', { withTimezone: true }),
    location: varchar('location', { length: 200 }),
    acceptedOn: date('accepted_on'),
    refusedOn: date('refused_on'),
    refusalReason: text('refusal_reason'),
    /** Vorbehalte: bekannte Mängel, Vertragsstrafe (§ 640 Abs. 3, § 341 Abs. 3 BGB) */
    reservations: text('reservations'),
    penaltyReserved: boolean('penalty_reserved').notNull().default(false),
    customerRepresentative: varchar('customer_representative', { length: 150 }),
    ourRepresentative: varchar('our_representative', { length: 150 }),
    participants: text('participants'),
    signedBy: varchar('signed_by', { length: 150 }),
    signedAt: timestamp('signed_at', { withTimezone: true }),
    /** Ende der Gewährleistung = Abnahme + Jahre */
    warrantyEnd: date('warranty_end'),
    openDefects: integer('open_defects').notNull().default(0),
    notifiedDeadline: date('notified_deadline'),
    notifiedWarranty: date('notified_warranty'),
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('acceptances_order_idx').on(t.saleOrderId),
    index('acceptances_project_idx').on(t.projectId),
    index('acceptances_partner_idx').on(t.partnerId),
    index('acceptances_open_idx').on(t.deadline).where(sql`state = 'requested' AND active`),
  ],
);

/** Mangel: bei der Abnahme, in der Gewährleistung oder während der Ausführung */
export const defects = pgTable(
  'defects',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 30 }).notNull().unique(),
    title: varchar('title', { length: 200 }).notNull(),
    description: text('description'),
    location: varchar('location', { length: 200 }),
    acceptanceId: integer('acceptance_id').references(() => acceptances.id),
    saleOrderId: integer('sale_order_id').references(() => saleOrders.id),
    projectId: integer('project_id').references(() => projects.id),
    partnerId: integer('partner_id').references(() => partners.id),
    /** execution / acceptance / warranty / late (nach Ablauf der Gewährleistung) – rechnet die Datenbank */
    phase: varchar('phase', { length: 12 }).notNull().default('execution'),
    essential: boolean('essential').notNull().default(false),
    reportedOn: date('reported_on').notNull(),
    reportedBy: varchar('reported_by', { length: 150 }),
    dueDate: date('due_date'),
    responsibleUserId: integer('responsible_user_id').references(() => users.id),
    subcontractorId: integer('subcontractor_id').references(() => partners.id),
    /** open / in_progress / fixed (behoben) / closed (Beseitigung abgenommen) / rejected (kein Mangel) */
    state: varchar('state', { length: 12 }).notNull().default('open'),
    fixedOn: date('fixed_on'),
    fixNote: text('fix_note'),
    closedOn: date('closed_on'),
    rejectionReason: text('rejection_reason'),
    cost: numeric('cost', { precision: 14, scale: 2 }),
    /** Verjährung dieses Mangels (VOB/B § 13 Abs. 5 Nr. 1), sonst Ende der Gewährleistung */
    warrantyUntil: date('warranty_until'),
    notifiedDue: date('notified_due'),
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('defects_acceptance_idx').on(t.acceptanceId),
    index('defects_order_idx').on(t.saleOrderId),
    index('defects_project_idx').on(t.projectId),
    index('defects_partner_idx').on(t.partnerId),
    index('defects_subcontractor_idx').on(t.subcontractorId),
    index('defects_open_idx').on(t.dueDate).where(sql`state IN ('open', 'in_progress') AND active`),
  ],
);

const surcharge = (name: string) => numeric(name, { precision: 6, scale: 2 }).notNull().default('0');

/** Kalkulationsschema: Mittellohn und Zuschläge je Kostenart für die Angebotskalkulation */
export const calcSchemes = pgTable(
  'calc_schemes',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 100 }).notNull(),
    /** Vorgabe für neue Angebote des Unternehmens (höchstens eine aktive je Unternehmen) */
    isDefault: boolean('is_default').notNull().default(false),
    /** Mittellohn je Stunde mit Lohnnebenkosten; leer = Kostensatz des Unternehmens */
    wageRate: numeric('wage_rate', { precision: 10, scale: 2 }),
    laborSite: surcharge('labor_site'),
    laborOverhead: surcharge('labor_overhead'),
    laborProfit: surcharge('labor_profit'),
    materialSite: surcharge('material_site'),
    materialOverhead: surcharge('material_overhead'),
    materialProfit: surcharge('material_profit'),
    equipmentSite: surcharge('equipment_site'),
    equipmentOverhead: surcharge('equipment_overhead'),
    equipmentProfit: surcharge('equipment_profit'),
    otherSite: surcharge('other_site'),
    otherOverhead: surcharge('other_overhead'),
    otherProfit: surcharge('other_profit'),
    laborSurcharge: numeric('labor_surcharge', { precision: 7, scale: 2 }).generatedAlwaysAs(sql`labor_site + labor_overhead + labor_profit`),
    materialSurcharge: numeric('material_surcharge', { precision: 7, scale: 2 }).generatedAlwaysAs(sql`material_site + material_overhead + material_profit`),
    equipmentSurcharge: numeric('equipment_surcharge', { precision: 7, scale: 2 }).generatedAlwaysAs(sql`equipment_site + equipment_overhead + equipment_profit`),
    otherSurcharge: numeric('other_surcharge', { precision: 7, scale: 2 }).generatedAlwaysAs(sql`other_site + other_overhead + other_profit`),
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [index('calc_schemes_company_idx').on(t.companyId), uniqueIndex('calc_schemes_default_uq').on(sql`coalesce(company_id, 0)`).where(sql`is_default AND active`)],
);

/** Kalkulationsansatz einer Angebotsposition: Lohn (Stunden), Stoffe, Geräte oder Sonstiges je Einheit der Position */
export const calcItems = pgTable(
  'calc_items',
  {
    id: serial('id').primaryKey(),
    lineId: integer('line_id')
      .notNull()
      .references(() => saleOrderLines.id, { onDelete: 'cascade' }),
    sequence: integer('sequence').notNull().default(10),
    /** labor / material / equipment / other */
    kind: varchar('kind', { length: 10 }).notNull().default('labor'),
    productId: integer('product_id').references(() => products.id),
    description: varchar('description', { length: 200 }).notNull(),
    /** je Einheit der Position; bei Lohn Stunden */
    quantity: numeric('quantity', { precision: 12, scale: 4 }).notNull().default('1'),
    uomId: integer('uom_id').references(() => uoms.id),
    /** Kosten je Einheit des Ansatzes; bei Lohn leer = Mittellohn */
    unitCost: numeric('unit_cost', { precision: 14, scale: 4 }),
    wastePercent: numeric('waste_percent', { precision: 5, scale: 2 }).notNull().default('0'),
    /** Einzelkosten je Einheit der Position (Datenbank) */
    cost: numeric('cost', { precision: 14, scale: 4 }).notNull().default('0'),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [index('calc_items_line_idx').on(t.lineId), index('calc_items_product_idx').on(t.productId)],
);

/** Nachtrag zum Auftrag: zusätzliche oder geänderte Leistung, Mengenmehrung, Behinderung – angekündigt, angeboten, entschieden */
/** Genehmigung bzw. Auskunft am Projekt (Leitungsauskunft, verkehrsrechtliche Anordnung, Aufbruch …) */
export const permits = pgTable(
  'permits',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 30 }).notNull().unique(),
    name: varchar('name', { length: 200 }).notNull(),
    projectId: integer('project_id')
      .notNull()
      .references(() => projects.id),
    taskId: integer('task_id').references(() => tasks.id),
    /** utility_info / traffic / road_use / building / water / ordnance / nature / noise / other */
    kind: varchar('kind', { length: 12 }).notNull().default('other'),
    /** vor Arbeitsbeginn nötig: Einsätze ohne gültige Genehmigung bekommen einen Hinweis */
    required: boolean('required').notNull().default(true),
    authorityId: integer('authority_id').references(() => partners.id),
    authorityRef: varchar('authority_ref', { length: 100 }),
    location: varchar('location', { length: 200 }),
    /** draft / requested / granted / rejected / expired / closed */
    state: varchar('state', { length: 10 }).notNull().default('draft'),
    requestedOn: date('requested_on'),
    issuedOn: date('issued_on'),
    validFrom: date('valid_from'),
    validUntil: date('valid_until'),
    conditions: text('conditions'),
    fee: numeric('fee', { precision: 14, scale: 2 }),
    remindDays: integer('remind_days').notNull().default(14),
    responsibleUserId: integer('responsible_user_id').references(() => users.id),
    rejectionReason: text('rejection_reason'),
    notifiedExpiry: date('notified_expiry'),
    notifiedMissing: date('notified_missing'),
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('permits_project_idx').on(t.projectId),
    index('permits_task_idx').on(t.taskId),
    index('permits_authority_idx').on(t.authorityId),
    index('permits_responsible_idx').on(t.responsibleUserId),
    index('permits_open_idx').on(t.validUntil).where(sql`active AND state IN ('granted', 'expired')`),
  ],
);

export const changeOrders = pgTable(
  'change_orders',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 30 }).notNull().unique(),
    name: varchar('name', { length: 200 }).notNull(),
    orderId: integer('order_id')
      .notNull()
      .references(() => saleOrders.id),
    partnerId: integer('partner_id').references(() => partners.id),
    projectId: integer('project_id').references(() => projects.id),
    /** added (zusätzlich) / changed (geändert) / quantity (Mengenänderung) / delay (Behinderung) / other */
    kind: varchar('kind', { length: 12 }).notNull().default('added'),
    reason: text('reason'),
    orderedBy: varchar('ordered_by', { length: 150 }),
    orderedOn: date('ordered_on'),
    startedOn: date('started_on'),
    announcedOn: date('announced_on'),
    /** zusätzliche Leistung bzw. Behinderung nicht vor Beginn angekündigt – rechnet die Datenbank */
    announcementLate: boolean('announcement_late').notNull().default(false),
    /** draft / announced / offered / approved / rejected / cancelled */
    state: varchar('state', { length: 10 }).notNull().default('draft'),
    offeredOn: date('offered_on'),
    responseDue: date('response_due'),
    approvedOn: date('approved_on'),
    customerRef: varchar('customer_ref', { length: 100 }),
    rejectedOn: date('rejected_on'),
    rejectionReason: text('rejection_reason'),
    amount: amount('amount'),
    notifiedDue: date('notified_due'),
    notifiedLate: boolean('notified_late').notNull().default(false),
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('change_orders_order_idx').on(t.orderId),
    index('change_orders_partner_idx').on(t.partnerId),
    index('change_orders_project_idx').on(t.projectId),
    index('change_orders_open_idx').on(t.responseDue).where(sql`state = 'offered' AND active`),
  ],
);

export const changeOrderLines = pgTable(
  'change_order_lines',
  {
    id: serial('id').primaryKey(),
    changeOrderId: integer('change_order_id')
      .notNull()
      .references(() => changeOrders.id, { onDelete: 'cascade' }),
    sequence: integer('sequence').notNull().default(10),
    positionNo: varchar('position_no', { length: 30 }),
    productId: integer('product_id').references(() => products.id),
    description: varchar('description', { length: 500 }).notNull(),
    longText: text('long_text'),
    quantity: qty('quantity'),
    uomId: integer('uom_id').references(() => uoms.id),
    unitPrice: amount('unit_price'),
    taxRate: varchar('tax_rate', { length: 5 }).notNull().default('19'),
    subtotal: numeric('subtotal', { precision: 14, scale: 2 }).generatedAlwaysAs(sql`round(quantity * unit_price, 2)`),
    /** die Auftragsposition, die beim Beauftragen daraus entstanden ist */
    orderLineId: integer('order_line_id').references(() => saleOrderLines.id, { onDelete: 'set null' }),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('change_order_lines_change_order_idx').on(t.changeOrderId),
    index('change_order_lines_product_idx').on(t.productId),
    index('change_order_lines_order_line_idx').on(t.orderLineId),
  ],
);

/** Freistellungsbescheinigung (§ 48b EStG) eines Nachunternehmers – allgemein oder nur für eine Bestellung */
export const taxExemptions = pgTable(
  'tax_exemptions',
  {
    id: serial('id').primaryKey(),
    partnerId: integer('partner_id')
      .notNull()
      .references(() => partners.id, { onDelete: 'cascade' }),
    number: varchar('number', { length: 50 }).notNull(),
    taxOffice: varchar('tax_office', { length: 100 }),
    validFrom: date('valid_from').notNull(),
    validUntil: date('valid_until').notNull(),
    purchaseOrderId: integer('purchase_order_id').references(() => purchaseOrders.id),
    /** beim Bundeszentralamt für Steuern geprüft am */
    checkedOn: date('checked_on'),
    notes: text('notes'),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [index('tax_exemptions_partner_idx').on(t.partnerId, t.validUntil), index('tax_exemptions_order_idx').on(t.purchaseOrderId)],
);

/** Anmeldung des Steuerabzugs je Leistendem und Monat – führt die Datenbank aus den Zahlungen mit Steuerabzug */
export const constructionTaxReturns = pgTable(
  'construction_tax_returns',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 250 }).notNull(),
    partnerId: integer('partner_id')
      .notNull()
      .references(() => partners.id),
    /** Anmeldungszeitraum: erster Tag des Monats */
    period: date('period').notNull(),
    taxOffice: varchar('tax_office', { length: 100 }),
    partnerTaxNumber: varchar('partner_tax_number', { length: 30 }),
    /** Gegenleistungen (gezahlt + Abzug) und Steuerabzug */
    gross: amount('gross'),
    amount: amount('amount'),
    paymentCount: integer('payment_count').notNull().default(0),
    /** 10. des Folgemonats */
    dueDate: date('due_date').notNull(),
    /** open / filed (angemeldet) / paid (abgeführt) */
    state: varchar('state', { length: 10 }).notNull().default('open'),
    filedOn: date('filed_on'),
    paidOn: date('paid_on'),
    /** nach der Anmeldung geändert: berichtigte Anmeldung nötig */
    corrected: boolean('corrected').notNull().default(false),
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    uniqueIndex('construction_tax_returns_uq').on(sql`coalesce(company_id, 0)`, t.partnerId, t.period),
    index('construction_tax_returns_partner_idx').on(t.partnerId),
    index('construction_tax_returns_due_idx').on(t.dueDate).where(sql`state = 'open' OR corrected`),
  ],
);

/** Merker der Erinnerungen (fällige Einbehalte, Bürgschaften, Anmeldungen, Freistellungsbescheinigungen) */
export const billingReminders = pgTable(
  'billing_reminders',
  {
    kind: varchar('kind', { length: 20 }).notNull(),
    targetId: integer('target_id').notNull(),
    sentOn: date('sent_on').notNull(),
  },
  (t) => [primaryKey({ columns: [t.kind, t.targetId] })],
);

/** eingelesener Kontoauszug (camt.053 / camt.052 / camt.054) */
export const bankStatements = pgTable(
  'bank_statements',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 120 }).notNull(),
    format: varchar('format', { length: 20 }).notNull(),
    iban: varchar('iban', { length: 34 }).notNull(),
    statementRef: varchar('statement_ref', { length: 100 }).notNull(),
    dateFrom: date('date_from'),
    dateTo: date('date_to'),
    openingBalance: numeric('opening_balance', { precision: 14, scale: 2 }),
    closingBalance: numeric('closing_balance', { precision: 14, scale: 2 }),
    lineCount: integer('line_count').notNull().default(0),
    openCount: integer('open_count').notNull().default(0),
    companyId: integer('company_id').references(() => companies.id),
    ...tracking,
  },
  (t) => [uniqueIndex('bank_statements_uq').on(t.companyId, t.iban, t.statementRef)],
);

export const bankStatementLines = pgTable(
  'bank_statement_lines',
  {
    id: serial('id').primaryKey(),
    statementId: integer('statement_id')
      .notNull()
      .references(() => bankStatements.id),
    bookingDate: date('booking_date').notNull(),
    valueDate: date('value_date'),
    /** Gutschrift positiv, Lastschrift negativ */
    amount: numeric('amount', { precision: 14, scale: 2 }).notNull(),
    currency: varchar('currency', { length: 3 }).notNull().default('EUR'),
    counterpartyName: varchar('counterparty_name', { length: 200 }),
    counterpartyIban: varchar('counterparty_iban', { length: 34 }),
    remittance: text('remittance'),
    endToEndId: varchar('end_to_end_id', { length: 100 }),
    bankRef: varchar('bank_ref', { length: 100 }),
    /** Rückbuchung (camt RvslInd), z. B. Rücklastschrift: storniert eine frühere Buchung */
    reversal: boolean('reversal').notNull().default(false),
    /** Rückgabegrund der Bank (camt RtrInf/Rsn/Cd, z. B. AM04 = Deckung fehlt, MD06 = Widerspruch) */
    returnReason: varchar('return_reason', { length: 10 }),
    /** gleiche Buchung aus überlappenden Auszügen nur einmal */
    dedupeKey: varchar('dedupe_key', { length: 64 }).notNull(),
    /** open / partial / matched / ignored */
    state: varchar('state', { length: 20 }).notNull().default('open'),
    matchedAmount: amount('matched_amount'),
    partnerId: integer('partner_id').references(() => partners.id),
    /** Vorschläge der Zuordnung: [{ model, id, label, amount, reason }] */
    suggestions: jsonb('suggestions'),
    note: varchar('note', { length: 300 }),
    companyId: integer('company_id').references(() => companies.id),
    ...tracking,
  },
  (t) => [
    uniqueIndex('bank_statement_lines_uq').on(t.companyId, t.dedupeKey),
    index('bank_statement_lines_statement_idx').on(t.statementId),
    index('bank_statement_lines_state_idx').on(t.companyId, t.state),
    index('bank_statement_lines_partner_idx').on(t.partnerId),
  ],
);

/** ausgehende E-Mails mit Anhängen (Rechnungen, Mahnungen); verschickt der Mail-Ausgang */
export const mailOutbox = pgTable(
  'mail_outbox',
  {
    id: serial('id').primaryKey(),
    recipients: varchar('recipients', { length: 500 }).notNull(),
    replyTo: varchar('reply_to', { length: 200 }),
    subject: varchar('subject', { length: 300 }).notNull(),
    body: text('body').notNull(),
    attachmentIds: integer('attachment_ids').array().notNull().default(sql`'{}'::int[]`),
    model: varchar('model', { length: 60 }),
    recordId: integer('record_id'),
    /** invoice / dunning / … */
    purpose: varchar('purpose', { length: 30 }),
    /** pending / sent / failed */
    state: varchar('state', { length: 20 }).notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lastError: varchar('last_error', { length: 500 }),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    messageId: varchar('message_id', { length: 300 }),
    companyId: integer('company_id').references(() => companies.id),
    ...tracking,
  },
  (t) => [
    index('mail_outbox_due_idx').on(t.state, t.nextAttemptAt),
    index('mail_outbox_record_idx').on(t.model, t.recordId),
    // Mengengrenze je Absender (MAIL_LIMIT_HOUR / MAIL_LIMIT_DAY)
    index('mail_outbox_sender_idx').on(t.createdBy, t.createdAt),
  ],
);

/** hochgeladenes Aufmaßblatt (eine Seite oder ein Blatt aus einem Sammelscan) */
export const measurementSheets = pgTable(
  'measurement_sheets',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 20 }),
    fileName: varchar('file_name', { length: 200 }).notNull(),
    /** Stapel: alle Blätter aus einem Hochladen */
    batch: varchar('batch', { length: 40 }),
    pageInBatch: integer('page_in_batch'),
    sha256: varchar('sha256', { length: 64 }).notNull(),
    /** processing / new / assigned / done / ignored / error */
    state: varchar('state', { length: 20 }).notNull().default('processing'),
    ocrText: text('ocr_text'),
    confidence: integer('confidence'),
    /** erkannt: Belegnummer, Auftrag, Adresse, Mengen-Vorschläge, Kandidaten */
    recognized: jsonb('recognized'),
    voucherNumber: varchar('voucher_number', { length: 50 }),
    taskId: integer('task_id').references(() => tasks.id),
    projectId: integer('project_id').references(() => projects.id),
    orderId: integer('order_id').references(() => saleOrders.id),
    partnerId: integer('partner_id').references(() => partners.id),
    measurementId: integer('measurement_id').references(() => measurements.id),
    matchNote: varchar('match_note', { length: 300 }),
    note: text('note'),
    companyId: integer('company_id').references(() => companies.id),
    ...tracking,
  },
  (t) => [
    uniqueIndex('measurement_sheets_number_uq').on(t.companyId, t.number),
    uniqueIndex('measurement_sheets_sha_uq').on(t.companyId, t.sha256),
    index('measurement_sheets_state_idx').on(t.companyId, t.state),
    index('measurement_sheets_task_idx').on(t.taskId),
    index('measurement_sheets_measurement_idx').on(t.measurementId),
    index('measurement_sheets_order_idx').on(t.orderId),
    index('measurement_sheets_partner_idx').on(t.partnerId),
    index('measurement_sheets_project_idx').on(t.projectId),
  ],
);

/* ───────────── Geschäftsbereiche, Projektvorlagen, Geräte beim Kunden ───────────── */

/** Geschäftsbereich (Sparte) – für Vorlagen, Auswertung und Kostenstelle */
export const businessAreas = pgTable(
  'business_areas',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 100 }).notNull(),
    code: varchar('code', { length: 20 }),
    /** DATEV-Kostenstelle (KOST1), wenn das Projekt keine eigene hat */
    costCenter: varchar('cost_center', { length: 36 }),
    description: text('description'),
    sequence: integer('sequence').notNull().default(10),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...custom,
    ...tracking,
  },
  (t) => [uniqueIndex('business_areas_name_uq').on(t.name)],
);

export const projectTemplates = pgTable(
  'project_templates',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 150 }).notNull(),
    businessAreaId: integer('business_area_id').references(() => businessAreas.id),
    description: text('description'),
    sequence: integer('sequence').notNull().default(10),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('project_templates_business_area_idx').on(t.businessAreaId),
  ],
);

export const projectTemplateSteps = pgTable(
  'project_template_steps',
  {
    id: serial('id').primaryKey(),
    templateId: integer('template_id')
      .notNull()
      .references(() => projectTemplates.id, { onDelete: 'cascade' }),
    sequence: integer('sequence').notNull().default(10),
    name: varchar('name', { length: 250 }).notNull(),
    description: text('description'),
    /** office = Büro, field = Außendienst (planbar), milestone = Meilenstein */
    kind: varchar('kind', { length: 20 }).notNull().default('office'),
    /** Frist ab: start = Projektbeginn, step = Erledigung eines anderen Schritts, none = keine Frist */
    dueFrom: varchar('due_from', { length: 10 }).notNull().default('none'),
    afterStepId: integer('after_step_id').references((): AnyPgColumn => projectTemplateSteps.id, { onDelete: 'set null' }),
    dueDays: integer('due_days'),
    formTemplateId: integer('form_template_id').references(() => formTemplates.id),
    ...tracking,
  },
  (t) => [index('project_template_steps_template_idx').on(t.templateId)],
);

/** Gerät mit Seriennummer beim Kunden; Art aus device_kinds */
export const devices = pgTable(
  'devices',
  {
    id: serial('id').primaryKey(),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id),
    serialNumber: varchar('serial_number', { length: 100 }).notNull(),
    kindId: integer('kind_id').references((): AnyPgColumn => deviceKinds.id),
    powerKw: numeric('power_kw', { precision: 10, scale: 3 }),
    partnerId: integer('partner_id').references(() => partners.id),
    projectId: integer('project_id').references(() => projects.id),
    taskId: integer('task_id').references(() => tasks.id),
    siteStreet: varchar('site_street', { length: 200 }),
    siteZip: varchar('site_zip', { length: 20 }),
    siteCity: varchar('site_city', { length: 100 }),
    installedOn: date('installed_on'),
    warrantyUntil: date('warranty_until'),
    /** installed / removed */
    state: varchar('state', { length: 20 }).notNull().default('installed'),
    removedOn: date('removed_on'),
    replacedById: integer('replaced_by_id').references((): AnyPgColumn => devices.id),
    note: text('note'),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...custom,
    ...tracking,
  },
  (t) => [
    index('devices_partner_idx').on(t.partnerId),
    index('devices_project_idx').on(t.projectId),
    index('devices_replaced_by_idx').on(t.replacedById),
    index('devices_task_idx').on(t.taskId),
  ],
);

/* ───────────── Vertrieb: Leads (Anfragen) bis zum Auftrag ───────────── */

/** Phase im Vertriebs-Board; kind: open, visit (Vor-Ort-Termin), quote (Angebot), won, lost */
export const leadStages = pgTable('lead_stages', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 100 }).notNull(),
  sequence: integer('sequence').notNull().default(10),
  kind: varchar('kind', { length: 10 }).notNull().default('open'),
  /** Wahrscheinlichkeit in Prozent, wenn ein Lead in diese Phase kommt */
  probability: integer('probability').notNull().default(10),
  folded: boolean('folded').notNull().default(false),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

export const leadSources = pgTable('lead_sources', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 100 }).notNull(),
  sequence: integer('sequence').notNull().default(10),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

export const leadLostReasons = pgTable('lead_lost_reasons', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 100 }).notNull(),
  sequence: integer('sequence').notNull().default(10),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

export const leads = pgTable(
  'leads',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 20 }),
    name: varchar('name', { length: 200 }).notNull(),
    /** private / business */
    customerType: varchar('customer_type', { length: 10 }).notNull().default('private'),
    partnerId: integer('partner_id').references(() => partners.id),
    /** Angaben aus der Anfrage, solange es noch keinen Kontakt gibt */
    contactName: varchar('contact_name', { length: 200 }),
    companyName: varchar('company_name', { length: 200 }),
    email: varchar('email', { length: 200 }),
    phone: varchar('phone', { length: 50 }),
    street: varchar('street', { length: 200 }),
    zip: varchar('zip', { length: 20 }),
    city: varchar('city', { length: 100 }),
    businessAreaId: integer('business_area_id').references(() => businessAreas.id),
    sourceId: integer('source_id').references(() => leadSources.id),
    stageId: integer('stage_id').references(() => leadStages.id),
    /** open / won / lost (Datenbank, aus der Phase) */
    state: varchar('state', { length: 10 }).notNull().default('open'),
    userId: integer('user_id').references(() => users.id),
    expectedRevenue: numeric('expected_revenue', { precision: 14, scale: 2 }),
    /** höchster Betrag der gültigen Angebote (Datenbank) */
    quotedAmount: amount('quoted_amount'),
    probability: integer('probability').notNull().default(10),
    expectedClose: date('expected_close'),
    /** Wiedervorlage */
    nextActionOn: date('next_action_on'),
    nextAction: varchar('next_action', { length: 200 }),
    remindedOn: date('reminded_on'),
    siteVisitAt: timestamp('site_visit_at', { withTimezone: true }),
    orderId: integer('order_id').references((): AnyPgColumn => saleOrders.id),
    projectId: integer('project_id').references(() => projects.id),
    lostReasonId: integer('lost_reason_id').references(() => leadLostReasons.id),
    lostNote: varchar('lost_note', { length: 500 }),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    description: text('description'),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...custom,
    /** Datenschutz: anonymisiert am (danach nicht wieder aktivierbar), Migration 0168 */
    anonymizedAt: timestamp('anonymized_at', { withTimezone: true }),
    ...tracking,
  },
  (t) => [
    uniqueIndex('leads_number_uq').on(t.number),
    index('leads_partner_idx').on(t.partnerId),
    index('leads_stage_idx').on(t.stageId),
    index('leads_next_action_idx').on(t.nextActionOn),
    index('leads_business_area_idx').on(t.businessAreaId),
    index('leads_order_idx').on(t.orderId),
    index('leads_project_idx').on(t.projectId),
    index('leads_user_idx').on(t.userId),
  ],
);

/* ───────────── Eigene Felder (wie Odoo Studio) ───────────── */

/** Feld, das ein Administrator in der Oberfläche an einem Bereich anlegt; Werte stehen in <tabelle>.custom */
export const customFields = pgTable(
  'custom_fields',
  {
    id: serial('id').primaryKey(),
    /** Modell, z. B. task */
    model: varchar('model', { length: 50 }).notNull(),
    /** Tabelle des Modells (vom Server gesetzt, für Trigger) */
    tableName: varchar('table_name', { length: 63 }).notNull(),
    /** Kürzel: Schlüssel im JSON und Feldname x_<kürzel> in der API */
    code: varchar('code', { length: 40 }).notNull(),
    label: varchar('label', { length: 100 }).notNull(),
    /** char, text, int, decimal, money, date, datetime, bool, selection, many2one, email, phone, url */
    type: varchar('type', { length: 20 }).notNull(),
    /** Auswahlwerte: [[wert, bezeichnung], …] */
    options: jsonb('options').$type<[string, string][]>(),
    /** Auswahl als Text: eine Zeile je Wert, „wert=Bezeichnung“ oder nur die Bezeichnung */
    optionsText: text('options_text'),
    relation: varchar('relation', { length: 50 }),
    relationTable: varchar('relation_table', { length: 63 }),
    digits: integer('digits'),
    required: boolean('required').notNull().default(false),
    inList: boolean('in_list').notNull().default(false),
    searchable: boolean('searchable').notNull().default(false),
    /** Abschnitt im Formular, z. B. „Netzanschluss“; leer = „Weitere Angaben“ */
    section: varchar('section', { length: 100 }),
    sequence: integer('sequence').notNull().default(10),
    help: varchar('help', { length: 300 }),
    /** Nummer, an der Belege (z. B. Aufmaßblätter) dem Datensatz zugeordnet werden */
    reference: boolean('reference').notNull().default(false),
    /** Feldname in einer Fremd-Software für den Import (z. B. ein x_studio_…-Feld aus Odoo) */
    importKey: varchar('import_key', { length: 100 }),
    /** Verweisfeld: beim verknüpften Datensatz als Liste zeigen (z. B. Prüfberichte am Projekt) – Migration 0180 */
    showOnTarget: boolean('show_on_target').notNull().default(false),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [uniqueIndex('custom_fields_model_code_uq').on(t.model, t.code)],
);

/* ───────────── Nachschlagetabellen statt fester Listen ───────────── */

/** Art eines Geräts beim Kunden (z. B. Modul, Speicher, Zähler) */
export const deviceKinds = pgTable('device_kinds', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 100 }).notNull(),
  /** Leistung dieser Geräte am Projekt als „installierte Leistung“ zusammenzählen */
  sumPower: boolean('sum_power').notNull().default(false),
  sequence: integer('sequence').notNull().default(10),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

/** Steuerhinweis: Pflichttext auf der Rechnung für Positionen mit einem bestimmten Steuersatz (z. B. Steuerbefreiung) */
export const taxNotes = pgTable('tax_notes', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 100 }).notNull(),
  /** Steuersatz, für den der Hinweis gilt (wie an der Position, z. B. '0') */
  rate: varchar('rate', { length: 5 }).notNull().default('0'),
  invoiceNote: text('invoice_note').notNull(),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

/** Installierte Vorlagenpakete (Inhalte wie Geschäftsbereiche, Vorlagen, eigene Felder – siehe apps/api/packages) */
export const installedPackages = pgTable('installed_packages', {
  code: varchar('code', { length: 50 }).primaryKey(),
  name: varchar('name', { length: 150 }).notNull(),
  version: integer('version').notNull().default(1),
  installedAt: timestamp('installed_at', { withTimezone: true }).notNull().defaultNow(),
  installedBy: integer('installed_by').references(() => users.id),
});

/** Ausgeschaltete Module (Bereiche wie Aufmaß, Lager, Arbeitssicherheit); fehlt eine Zeile, ist das Modul an */
export const modules = pgTable('modules', {
  code: varchar('code', { length: 40 }).primaryKey(),
  active: boolean('active').notNull().default(true),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  updatedBy: integer('updated_by').references(() => users.id),
});

/* ───────────── Serviceverträge (Wartung, Service, Miete …) ───────────── */

export const serviceContracts = pgTable(
  'service_contracts',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 20 }),
    name: varchar('name', { length: 200 }).notNull(),
    partnerId: integer('partner_id')
      .notNull()
      .references(() => partners.id),
    businessAreaId: integer('business_area_id').references(() => businessAreas.id),
    /** Projekt, in dem die Termine als Aufgaben entstehen (wird beim Aktivieren angelegt, wenn leer) */
    projectId: integer('project_id').references(() => projects.id),
    userId: integer('user_id').references(() => users.id),
    /** draft, active, notice (gekündigt, läuft bis end_date), ended, cancelled */
    state: varchar('state', { length: 10 }).notNull().default('draft'),
    startDate: date('start_date').notNull(),
    /** Mindestlaufzeit in Monaten; 0 = unbefristet */
    minTermMonths: integer('min_term_months').notNull().default(12),
    /** stillschweigende Verlängerung um … Monate; 0 = endet nach der Laufzeit */
    renewMonths: integer('renew_months').notNull().default(12),
    noticeDays: integer('notice_days').notNull().default(90),
    /** Ende der laufenden Vertragsperiode (Datenbank) */
    endDate: date('end_date'),
    noticeReceivedOn: date('notice_received_on'),
    endReminded: boolean('end_reminded').notNull().default(false),
    /** Ende vor der Kündigung (für „Kündigung zurücknehmen“) */
    endBeforeNotice: date('end_before_notice'),
    /** Laufzeitende, zu dem schon an die Kündigungsfrist erinnert wurde */
    renewRemindedFor: date('renew_reminded_for'),
    /** Abrechnung alle … Monate (0 = keine wiederkehrende Rechnung) */
    billingMonths: integer('billing_months').notNull().default(12),
    /** advance = im Voraus, arrears = nachträglich */
    billingMode: varchar('billing_mode', { length: 10 }).notNull().default('advance'),
    nextInvoiceOn: date('next_invoice_on'),
    /** Summe der Positionen je Abrechnungszeitraum und aufs Jahr (Datenbank) */
    amountPerPeriod: amount('amount_per_period'),
    amountPerYear: amount('amount_per_year'),
    /** jährliche Preisanpassung: Prozent und nächster Stichtag (leer = keine) */
    priceAdjustPercent: numeric('price_adjust_percent', { precision: 5, scale: 2 }),
    priceAdjustOn: date('price_adjust_on'),
    /** Stichtag, zu dem schon vorab an die Preisanpassung erinnert wurde */
    priceAdjustRemindedFor: date('price_adjust_reminded_for'),
    /** Termin vor Ort alle … Monate (0 = keine Termine) */
    serviceMonths: integer('service_months').notNull().default(12),
    nextServiceOn: date('next_service_on'),
    /** Aufgabe so viele Tage vor dem Termin anlegen */
    serviceLeadDays: integer('service_lead_days').notNull().default(30),
    serviceTitle: varchar('service_title', { length: 100 }).notNull().default('Wartung'),
    serviceHours: numeric('service_hours', { precision: 6, scale: 2 }),
    formTemplateId: integer('form_template_id').references(() => formTemplates.id),
    siteStreet: varchar('site_street', { length: 200 }),
    siteZip: varchar('site_zip', { length: 20 }),
    siteCity: varchar('site_city', { length: 100 }),
    paymentTermDays: integer('payment_term_days'),
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...custom,
    ...tracking,
  },
  (t) => [
    uniqueIndex('service_contracts_number_uq').on(t.number),
    index('service_contracts_partner_idx').on(t.partnerId),
    index('service_contracts_next_invoice_idx').on(t.nextInvoiceOn),
    index('service_contracts_next_service_idx').on(t.nextServiceOn),
    index('service_contracts_business_area_idx').on(t.businessAreaId),
    index('service_contracts_project_idx').on(t.projectId),
    index('service_contracts_user_idx').on(t.userId),
  ],
);

/** Position eines Servicevertrags – Preis je Abrechnungszeitraum */
export const serviceContractLines = pgTable(
  'service_contract_lines',
  {
    id: serial('id').primaryKey(),
    contractId: integer('contract_id')
      .notNull()
      .references(() => serviceContracts.id, { onDelete: 'cascade' }),
    sequence: integer('sequence').notNull().default(10),
    productId: integer('product_id').references(() => products.id),
    description: varchar('description', { length: 500 }).notNull(),
    quantity: qty('quantity'),
    uomId: integer('uom_id').references(() => uoms.id),
    unitPrice: amount('unit_price'),
    /** ungerundeter Preis nach Preisanpassungen (Datenbank: leer, sobald der Preis von Hand geändert wird) */
    priceExact: numeric('price_exact', { precision: 18, scale: 6 }),
    taxRate: varchar('tax_rate', { length: 5 }).notNull().default('19'),
    subtotal: numeric('subtotal', { precision: 14, scale: 2 }).generatedAlwaysAs(sql`round(quantity * unit_price, 2)`),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('service_contract_lines_contract_idx').on(t.contractId),
    index('service_contract_lines_product_idx').on(t.productId),
  ],
);

/** Geräte, die ein Vertrag abdeckt */
export const serviceContractDevices = pgTable(
  'service_contract_devices',
  {
    contractId: integer('contract_id')
      .notNull()
      .references(() => serviceContracts.id, { onDelete: 'cascade' }),
    deviceId: integer('device_id')
      .notNull()
      .references(() => devices.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.contractId, t.deviceId] }),
    index('service_contract_devices_device_idx').on(t.deviceId),
  ],
);

/* ───────────── Dashboards (Übersicht je App, eigene und geteilte) ───────────── */

export const dashboards = pgTable(
  'dashboards',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 120 }).notNull(),
    description: text('description'),
    /** Übersicht dieser App (erscheint als erster Menüpunkt der App) */
    app: varchar('app', { length: 60 }),
    /** Standard-Übersicht einer App (von Kraken angelegt, änderbar mit dashboard.manage) */
    appDefault: boolean('app_default').notNull().default(false),
    ownerId: integer('owner_id').references(() => users.id),
    /** private = nur Besitzer, roles = Besitzer + Rollen, all = alle */
    visibility: varchar('visibility', { length: 10 }).notNull().default('private'),
    roleIds: integer('role_ids').array().notNull().default(sql`'{}'::int[]`),
    timeRange: varchar('time_range', { length: 10 }).notNull().default('30d'),
    /** Aufbau wie in Grafana: Panels mit Lage im Raster und Abfrage */
    panels: jsonb('panels').$type<unknown[]>().notNull().default(sql`'[]'::jsonb`),
    sequence: integer('sequence').notNull().default(100),
    companyId: integer('company_id').references(() => companies.id),
    /** von Kraken angelegt (z. B. app:Faktura) – gelöscht heißt ausgeblendet, damit sie nicht wiederkommt */
    seedKey: varchar('seed_key', { length: 60 }),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [index('dashboards_app_idx').on(t.app), uniqueIndex('dashboards_seed_key_uq').on(t.seedKey)],
);

/* ───────────── Kundendienst: Tickets ───────────── */

/** Phasen im Board; Art steuert den Status (new, progress, waiting, solved, cancelled) */
export const ticketStages = pgTable('ticket_stages', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 100 }).notNull(),
  sequence: integer('sequence').notNull().default(10),
  kind: varchar('kind', { length: 10 }).notNull().default('progress'),
  folded: boolean('folded').notNull().default(false),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

/** Ticket-Teams je Abteilung: extern (Kunden) oder intern (Mitarbeitende, z. B. IT); eigene Mailadresse, Mitglieder */
export const ticketTeams = pgTable(
  'ticket_teams',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 100 }).notNull(),
    /** intern = Anliegen von Mitarbeitenden (Meine Tickets), sonst Kunden */
    internal: boolean('internal').notNull().default(false),
    /** Mitarbeitende dieser Abteilung gehören automatisch zum Team */
    departmentId: integer('department_id').references(() => departments.id),
    leaderId: integer('leader_id').references(() => users.id),
    /** eingehende Mails an diese Adresse werden Tickets dieses Teams */
    email: varchar('email', { length: 200 }).unique(),
    description: text('description'),
    sequence: integer('sequence').notNull().default(10),
    /** Mitarbeitende dürfen unter „Meine Tickets“ „dringend“ wählen */
    requesterUrgent: boolean('requester_urgent').notNull().default(false),
    /** Geschäftszeiten (HH:MM, deutsche Zeit): Fristen zählen nur darin; leer = rund um die Uhr */
    hoursFrom: varchar('hours_from', { length: 5 }),
    hoursTo: varchar('hours_to', { length: 5 }),
    /** Arbeitstage 1 = Montag … 7 = Sonntag */
    workDays: varchar('work_days', { length: 7 }).notNull().default('12345'),
    /** Feiertage (Bundesland des Unternehmens) zählen nicht */
    skipHolidays: boolean('skip_holidays').notNull().default(true),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('ticket_teams_department_idx').on(t.departmentId),
  ],
);

export const ticketTeamMembers = pgTable(
  'ticket_team_members',
  {
    teamId: integer('team_id')
      .notNull()
      .references(() => ticketTeams.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.teamId, t.userId] }),
    index('ticket_team_members_user_idx').on(t.userId),
  ],
);

/** Kategorien mit Reaktions- und Lösungszeit (Stunden) und zuständiger Person */
export const ticketCategories = pgTable(
  'ticket_categories',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 100 }).notNull(),
    teamId: integer('team_id').references(() => ticketTeams.id),
    responseHours: integer('response_hours'),
    resolveHours: integer('resolve_hours'),
    userId: integer('user_id').references(() => users.id),
    sequence: integer('sequence').notNull().default(10),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('ticket_categories_team_idx').on(t.teamId),
    index('ticket_categories_user_idx').on(t.userId),
  ],
);

export const tickets = pgTable(
  'tickets',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 20 }),
    /** Antwort-Kennung im Betreff („[TK-00012-K7Q2A1]“): ohne sie wird eine Mail nicht an das Ticket gehängt (Issue #9) */
    replyToken: varchar('reply_token', { length: 12 }),
    name: varchar('name', { length: 300 }).notNull(),
    description: text('description'),
    partnerId: integer('partner_id').references(() => partners.id),
    contactName: varchar('contact_name', { length: 200 }),
    contactEmail: varchar('contact_email', { length: 320 }),
    contactPhone: varchar('contact_phone', { length: 50 }),
    teamId: integer('team_id').references(() => ticketTeams.id),
    /** interne Tickets: wer das Anliegen hat (Benutzer) */
    requesterId: integer('requester_id').references(() => users.id),
    categoryId: integer('category_id').references(() => ticketCategories.id),
    stageId: integer('stage_id').references(() => ticketStages.id),
    /** aus der Phase: new, progress, waiting, solved, cancelled */
    state: varchar('state', { length: 10 }).notNull().default('new'),
    /** 0 niedrig, 1 normal, 2 hoch, 3 dringend */
    priority: varchar('priority', { length: 1 }).notNull().default('1'),
    /** email, web, phone, manual */
    channel: varchar('channel', { length: 10 }).notNull().default('manual'),
    userId: integer('user_id').references(() => users.id),
    deviceId: integer('device_id').references(() => devices.id),
    serviceContractId: integer('service_contract_id').references(() => serviceContracts.id),
    projectId: integer('project_id').references(() => projects.id),
    /** Einsatz vor Ort */
    taskId: integer('task_id').references(() => tasks.id),
    businessAreaId: integer('business_area_id').references(() => businessAreas.id),
    responseDue: timestamp('response_due', { withTimezone: true }),
    resolveDue: timestamp('resolve_due', { withTimezone: true }),
    firstResponseAt: timestamp('first_response_at', { withTimezone: true }),
    solvedAt: timestamp('solved_at', { withTimezone: true }),
    /** zuletzt wieder geöffnet: die Lösungsfrist läuft ab hier neu */
    reopenedAt: timestamp('reopened_at', { withTimezone: true }),
    /** Erinnerung wegen überschrittener Frist verschickt (r = Reaktion, l = Lösung) */
    escalated: varchar('escalated', { length: 2 }).notNull().default(''),
    companyId: integer('company_id')
      .notNull()
      .references(() => companies.id),
    ...custom,
    /** Datenschutz: anonymisiert am (danach nicht wieder aktivierbar), Migration 0168 */
    anonymizedAt: timestamp('anonymized_at', { withTimezone: true }),
    ...tracking,
  },
  (t) => [
    index('tickets_partner_idx').on(t.partnerId),
    index('tickets_state_idx').on(t.state),
    index('tickets_team_idx').on(t.teamId),
    index('tickets_requester_idx').on(t.requesterId),
    index('tickets_business_area_idx').on(t.businessAreaId),
    index('tickets_device_idx').on(t.deviceId),
    index('tickets_project_idx').on(t.projectId),
    index('tickets_service_contract_idx').on(t.serviceContractId),
    index('tickets_task_idx').on(t.taskId),
    index('tickets_user_idx').on(t.userId),
  ],
);

/* ───────────── Eigene Bezeichnungen (z. B. „Aufmaß“ → „Leistungsnachweis“) ───────────── */

/** Überschreibt Bezeichnung eines Bereichs (field leer) oder eines Feldes in der ganzen Oberfläche */
export const terms = pgTable(
  'terms',
  {
    id: serial('id').primaryKey(),
    model: varchar('model', { length: 60 }).notNull(),
    field: varchar('field', { length: 60 }),
    label: varchar('label', { length: 120 }).notNull(),
    labelPlural: varchar('label_plural', { length: 120 }),
    ...tracking,
  },
  (t) => [unique('terms_model_field_uq').on(t.model, t.field).nullsNotDistinct()],
);

/** Formulare und Listen anpassen (core/views.ts): je Bereich Aufbau des Formulars und Spalten der Liste */
export const viewSettings = pgTable('view_settings', {
  id: serial('id').primaryKey(),
  model: varchar('model', { length: 60 }).notNull().unique(),
  /** Bezeichnung des Bereichs beim Speichern (Anzeige in der Übersicht) */
  name: varchar('name', { length: 200 }).notNull(),
  form: jsonb('form'),
  list: jsonb('list'),
  ...tracking,
});

/**
 * Eigene Bereiche (Migration 0180): je Bereich eine Tabelle x_<kürzel>, angelegt von der Datenbank (core/areas.ts baut die
 * Drizzle-Tabelle und das Modell zur Laufzeit). Felder darüber hinaus sind eigene Felder.
 */
export const customAreas = pgTable('custom_areas', {
  id: serial('id').primaryKey(),
  code: varchar('code', { length: 40 }).notNull().unique(),
  /** x_<kürzel>: Modell und Tabelle (von der Datenbank gesetzt) */
  model: varchar('model', { length: 50 }).notNull().unique(),
  label: varchar('label', { length: 100 }).notNull(),
  labelPlural: varchar('label_plural', { length: 100 }).notNull(),
  /** Menü (App), z. B. Projekte oder ein neuer Name */
  app: varchar('app', { length: 60 }).notNull(),
  icon: varchar('icon', { length: 30 }),
  nameLabel: varchar('name_label', { length: 60 }).notNull().default('Bezeichnung'),
  /** laufende Nummer mit diesem Präfix (Nummernkreis x_<kürzel>); leer = ohne Nummer */
  numberPrefix: varchar('number_prefix', { length: 20 }),
  stagesText: text('stages_text'),
  /** Phasen [[wert, bezeichnung], …] aus stagesText (von der Datenbank gesetzt); leer = ohne Board */
  stages: jsonb('stages').$type<[string, string][]>(),
  withDate: boolean('with_date').notNull().default(false),
  withUser: boolean('with_user').notNull().default(false),
  ...tracking,
});

export const customAreaRoles = pgTable(
  'custom_area_roles',
  {
    areaId: integer('area_id')
      .notNull()
      .references(() => customAreas.id, { onDelete: 'cascade' }),
    roleId: integer('role_id')
      .notNull()
      .references(() => roles.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.areaId, t.roleId] })],
);

/* ───────────── Druckvorlagen ───────────── */

/** Briefbogen und Aufbau der Belege (core/printLayout.ts); je Unternehmen eine aktive, company_id leer = alle übrigen */
export const printLayouts = pgTable(
  'print_layouts',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 200 }).notNull(),
    companyId: integer('company_id').references(() => companies.id),
    spec: jsonb('spec').$type<Record<string, unknown>>().notNull().default({}),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [uniqueIndex('print_layouts_company_uq').on(sql`coalesce(${t.companyId}, 0)`).where(sql`${t.active}`), index('print_layouts_company_idx').on(t.companyId)],
);

export const printLogos = pgTable('print_logos', {
  id: serial('id').primaryKey(),
  sha256: varchar('sha256', { length: 64 }).notNull().unique(),
  mimeType: varchar('mime_type', { length: 20 }).notNull(),
  data: bytea('data').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: integer('created_by'),
});

/** Ergebnis schreibender Anfragen je Anfragenummer – Wiederholungen nach verlorener Antwort (core/requestOnce.ts) */
export const requestResults = pgTable(
  'request_results',
  {
    userId: integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    requestId: varchar('request_id', { length: 64 }).notNull(),
    path: varchar('path', { length: 300 }).notNull(),
    done: boolean('done').notNull().default(false),
    result: jsonb('result'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.requestId] }), index('request_results_created_idx').on(t.createdAt)],
);

/** Dokumentvorlagen: eigene PDF-Dokumente je Bereich, aufgebaut aus Bausteinen (core/printDocument.ts) */
export const printDocuments = pgTable(
  'print_documents',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 100 }).notNull(),
    model: varchar('model', { length: 60 }).notNull(),
    spec: jsonb('spec').$type<Record<string, unknown>>().notNull().default({}),
    sequence: integer('sequence').notNull().default(10),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [uniqueIndex('print_documents_name_uq').on(t.model, sql`lower(${t.name})`).where(sql`${t.active}`)],
);

/* ───────────── Freigaberegeln ───────────── */

/** Ein Knopf (Modell + Aktion) braucht unter Bedingungen erst die Freigabe einer Rolle oder Person */
export const approvalRules = pgTable(
  'approval_rules',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 200 }).notNull(),
    model: varchar('model', { length: 50 }).notNull(),
    action: varchar('action', { length: 60 }).notNull(),
    /** Bedingungen wie bei den Automatisierungen ({ conditions: [{ field, op, value }] }); leer = immer */
    spec: jsonb('spec').$type<{ conditions: { field: string; op: string; value: string }[] }>().notNull().default({ conditions: [] }),
    roleId: integer('role_id').references(() => roles.id),
    userId: integer('user_id').references(() => users.id),
    /** die eigene Anfrage gibt jemand anderes frei */
    fourEyes: boolean('four_eyes').notNull().default(true),
    /** Freigebende bei einer Anfrage benachrichtigen */
    notify: boolean('notify').notNull().default(true),
    message: text('message'),
    sequence: integer('sequence').notNull().default(10),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [index('approval_rules_user_idx').on(t.userId)],
);

export const approvalRequests = pgTable('approval_requests', {
  id: serial('id').primaryKey(),
  ruleId: integer('rule_id')
    .notNull()
    .references(() => approvalRules.id),
  model: varchar('model', { length: 50 }).notNull(),
  recordId: integer('record_id').notNull(),
  action: varchar('action', { length: 60 }).notNull(),
  recordName: varchar('record_name', { length: 300 }).notNull(),
  actionLabel: varchar('action_label', { length: 100 }).notNull(),
  companyId: integer('company_id').references(() => companies.id),
  /** pending | approved | rejected | withdrawn | used */
  state: varchar('state', { length: 12 }).notNull().default('pending'),
  note: text('note'),
  requestedBy: integer('requested_by')
    .notNull()
    .references(() => users.id),
  decidedBy: integer('decided_by').references(() => users.id),
  decidedAt: timestamp('decided_at', { withTimezone: true }),
  decisionNote: text('decision_note'),
  /** Stand des Datensatzes bei der Freigabe: später geändert = Freigabe gilt nicht mehr */
  recordUpdatedAt: timestamp('record_updated_at', { withTimezone: true }),
  usedAt: timestamp('used_at', { withTimezone: true }),
  ...tracking,
});

/* ───────────── QM: Dokumentenlenkung ───────────── */

export const qmDocTypes = pgTable('qm_doc_types', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 100 }).notNull(),
  /** Nummernkürzel, z. B. VA → VA-001 */
  prefix: varchar('prefix', { length: 10 }).notNull().unique(),
  reviewMonths: integer('review_months').notNull().default(24),
  /** Freigabe nicht durch die Person, die die Version erstellt hat */
  fourEyes: boolean('four_eyes').notNull().default(true),
  readConfirm: boolean('read_confirm').notNull().default(true),
  sequence: integer('sequence').notNull().default(10),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

/** Normkapitel (ISO 9001, ISO 45001 …) */
export const qmChapters = pgTable(
  'qm_chapters',
  {
    id: serial('id').primaryKey(),
    standard: varchar('standard', { length: 30 }).notNull(),
    code: varchar('code', { length: 20 }).notNull(),
    title: varchar('title', { length: 200 }).notNull(),
    sequence: integer('sequence').notNull().default(10),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [uniqueIndex('qm_chapters_uq').on(t.standard, t.code)],
);

export const qmDocuments = pgTable(
  'qm_documents',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 30 }).unique(),
    title: varchar('title', { length: 300 }).notNull(),
    typeId: integer('type_id')
      .notNull()
      .references(() => qmDocTypes.id),
    /** draft (noch nie freigegeben) | valid | withdrawn */
    state: varchar('state', { length: 10 }).notNull().default('draft'),
    ownerId: integer('owner_id').references(() => users.id),
    departmentId: integer('department_id').references(() => departments.id),
    purpose: text('purpose'),
    currentVersionId: integer('current_version_id').references((): AnyPgColumn => qmDocVersions.id),
    validSince: date('valid_since'),
    reviewMonths: integer('review_months'),
    nextReview: date('next_review'),
    reviewReminded: boolean('review_reminded').notNull().default(false),
    readConfirm: boolean('read_confirm'),
    /** alle Mitarbeitenden müssen lesen; sonst Abteilungen/Rollen unten */
    readAll: boolean('read_all').notNull().default(false),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...custom,
    ...tracking,
  },
  (t) => [
    index('qm_documents_type_idx').on(t.typeId),
    index('qm_documents_current_version_idx').on(t.currentVersionId),
    index('qm_documents_department_idx').on(t.departmentId),
  ],
);

export const qmDocumentChapters = pgTable(
  'qm_document_chapters',
  {
    documentId: integer('document_id')
      .notNull()
      .references(() => qmDocuments.id, { onDelete: 'cascade' }),
    chapterId: integer('chapter_id')
      .notNull()
      .references(() => qmChapters.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.documentId, t.chapterId] })],
);

/** Verteiler: diese Abteilungen bzw. Rollen müssen die gültige Fassung zur Kenntnis nehmen */
export const qmDocumentDepartments = pgTable(
  'qm_document_departments',
  {
    documentId: integer('document_id')
      .notNull()
      .references(() => qmDocuments.id, { onDelete: 'cascade' }),
    departmentId: integer('department_id')
      .notNull()
      .references(() => departments.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.documentId, t.departmentId] }),
    index('qm_document_departments_department_idx').on(t.departmentId),
  ],
);

export const qmDocumentRoles = pgTable(
  'qm_document_roles',
  {
    documentId: integer('document_id')
      .notNull()
      .references(() => qmDocuments.id, { onDelete: 'cascade' }),
    roleId: integer('role_id')
      .notNull()
      .references(() => roles.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.documentId, t.roleId] })],
);

export const qmDocVersions = pgTable(
  'qm_doc_versions',
  {
    id: serial('id').primaryKey(),
    documentId: integer('document_id')
      .notNull()
      .references((): AnyPgColumn => qmDocuments.id, { onDelete: 'cascade' }),
    revision: integer('revision').notNull(),
    /** Anzeige, z. B. „VA-003 Fassung 2“ (setzt die Datenbank) */
    name: varchar('name', { length: 60 }),
    /** draft | review | approval | released | superseded | withdrawn */
    state: varchar('state', { length: 10 }).notNull().default('draft'),
    /** text = in Kraken geschrieben, file = Datei (Word, Excel, PDF) */
    contentKind: varchar('content_kind', { length: 4 }).notNull().default('text'),
    content: text('content'),
    changeReason: text('change_reason'),
    reviewerId: integer('reviewer_id').references(() => users.id),
    approverId: integer('approver_id').references(() => users.id),
    /** Quelldatei und daraus erzeugtes PDF (Anhänge dieser Version) */
    fileId: integer('file_id'),
    pdfId: integer('pdf_id'),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    /** wer zuletzt eingereicht hat (Vier-Augen-Prinzip auch bei überarbeiteten fremden Fassungen) */
    submittedBy: integer('submitted_by'),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    reviewedBy: integer('reviewed_by').references(() => users.id),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    approvedBy: integer('approved_by').references(() => users.id),
    validFrom: date('valid_from'),
    /** Prüfsumme des freigegebenen Inhalts (SHA-256) – zeigt spätere Veränderung */
    contentHash: varchar('content_hash', { length: 64 }),
    lastComment: text('last_comment'),
    ...tracking,
  },
  (t) => [uniqueIndex('qm_doc_versions_uq').on(t.documentId, t.revision)],
);

/** Lesebestätigung (Kenntnisnahme) je Person und Fassung */
export const qmReadReceipts = pgTable(
  'qm_read_receipts',
  {
    id: serial('id').primaryKey(),
    versionId: integer('version_id')
      .notNull()
      .references(() => qmDocVersions.id),
    documentId: integer('document_id')
      .notNull()
      .references(() => qmDocuments.id),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id),
    requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
    dueOn: date('due_on'),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    reminded: boolean('reminded').notNull().default(false),
  },
  (t) => [
    uniqueIndex('qm_read_receipts_uq').on(t.versionId, t.userId),
    index('qm_read_receipts_user_idx').on(t.userId),
    index('qm_read_receipts_document_idx').on(t.documentId),
  ],
);

/* ───────────── Schulungen (LMS) ───────────── */

/** Funktionen/Tätigkeiten von Mitarbeitenden, an denen Schulungspflichten hängen (Ersthelfer, Staplerfahrer …) */
export const employeeFunctions = pgTable('employee_functions', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 100 }).notNull().unique(),
  description: text('description'),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

export const employeeFunctionLinks = pgTable(
  'employee_function_links',
  {
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id, { onDelete: 'cascade' }),
    functionId: integer('function_id')
      .notNull()
      .references(() => employeeFunctions.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.employeeId, t.functionId] })],
);

export const lmsCourses = pgTable(
  'lms_courses',
  {
    id: serial('id').primaryKey(),
    title: varchar('title', { length: 200 }).notNull(),
    /** online (Lektionen und Test in Kraken) | scorm | presence (Präsenz mit Unterschrift) | external (Nachweis von außen) */
    kind: varchar('kind', { length: 10 }).notNull().default('online'),
    topic: varchar('topic', { length: 60 }),
    description: text('description'),
    durationMinutes: integer('duration_minutes'),
    /** Test bzw. SCORM: mindestens so viel Prozent */
    passPercent: integer('pass_percent').notNull().default(80),
    /** SCORM: Abschluss zählt erst nach so vielen Minuten (vom Server gemessen, ab Start des Durchgangs); leer = keine Mindestdauer */
    minMinutes: integer('min_minutes'),
    /** nicht bestandene Durchgänge je Tag (online); leer = unbegrenzt */
    maxAttemptsPerDay: integer('max_attempts_per_day').default(3),
    /** Gültigkeit eines Nachweises; leer = unbefristet (Schulungspflichten können kürzer sein) */
    validityMonths: integer('validity_months'),
    /** z. B. die Betriebsanweisung aus dem QM */
    documentId: integer('document_id').references(() => qmDocuments.id),
    ownerId: integer('owner_id').references(() => users.id),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('lms_courses_document_idx').on(t.documentId),
  ],
);

export const lmsLessons = pgTable(
  'lms_lessons',
  {
    id: serial('id').primaryKey(),
    courseId: integer('course_id')
      .notNull()
      .references(() => lmsCourses.id, { onDelete: 'cascade' }),
    sequence: integer('sequence').notNull().default(10),
    title: varchar('title', { length: 200 }).notNull(),
    /** text | document (QM-Dokument lesen) | file (Video/PDF als Anhang) | quiz */
    kind: varchar('kind', { length: 10 }).notNull().default('text'),
    content: text('content'),
    documentId: integer('document_id').references(() => qmDocuments.id),
    ...tracking,
  },
  (t) => [
    index('lms_lessons_course_idx').on(t.courseId),
    index('lms_lessons_document_idx').on(t.documentId),
  ],
);

export const lmsQuestions = pgTable(
  'lms_questions',
  {
    id: serial('id').primaryKey(),
    lessonId: integer('lesson_id')
      .notNull()
      .references(() => lmsLessons.id, { onDelete: 'cascade' }),
    sequence: integer('sequence').notNull().default(10),
    question: text('question').notNull(),
    /** eine Antwort je Zeile, richtige mit * davor */
    answersText: text('answers_text').notNull(),
    explanation: text('explanation'),
    ...tracking,
  },
  (t) => [
    index('lms_questions_lesson_idx').on(t.lessonId),
  ],
);

/** Schulungspflicht: wer welchen Kurs wie oft braucht */
export const lmsRequirements = pgTable(
  'lms_requirements',
  {
    id: serial('id').primaryKey(),
    courseId: integer('course_id')
      .notNull()
      .references(() => lmsCourses.id),
    /** all | departments | functions | employees */
    appliesTo: varchar('applies_to', { length: 12 }).notNull().default('all'),
    /** Wiederholung; leer = einmalig */
    intervalMonths: integer('interval_months'),
    /** Frist für die erste Schulung (ab Eintritt bzw. ab heute) */
    firstDueDays: integer('first_due_days').notNull().default(30),
    remindDays: integer('remind_days').notNull().default(14),
    note: text('note'),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('lms_requirements_course_idx').on(t.courseId),
  ],
);

export const lmsRequirementDepartments = pgTable(
  'lms_requirement_departments',
  {
    requirementId: integer('requirement_id')
      .notNull()
      .references(() => lmsRequirements.id, { onDelete: 'cascade' }),
    departmentId: integer('department_id')
      .notNull()
      .references(() => departments.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.requirementId, t.departmentId] }),
    index('lms_requirement_departments_department_idx').on(t.departmentId),
  ],
);
export const lmsRequirementFunctions = pgTable(
  'lms_requirement_functions',
  {
    requirementId: integer('requirement_id')
      .notNull()
      .references(() => lmsRequirements.id, { onDelete: 'cascade' }),
    functionId: integer('function_id')
      .notNull()
      .references(() => employeeFunctions.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.requirementId, t.functionId] })],
);
export const lmsRequirementEmployees = pgTable(
  'lms_requirement_employees',
  {
    requirementId: integer('requirement_id')
      .notNull()
      .references(() => lmsRequirements.id, { onDelete: 'cascade' }),
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.requirementId, t.employeeId] }),
    index('lms_requirement_employees_employee_idx').on(t.employeeId),
  ],
);

/** Präsenz-Termin mit Teilnehmerliste und Unterschriften */
export const lmsSessions = pgTable(
  'lms_sessions',
  {
    id: serial('id').primaryKey(),
    courseId: integer('course_id')
      .notNull()
      .references(() => lmsCourses.id),
    name: varchar('name', { length: 200 }),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    endsAt: timestamp('ends_at', { withTimezone: true }),
    location: varchar('location', { length: 200 }),
    trainer: varchar('trainer', { length: 200 }),
    content: text('content'),
    /** planned | done | cancelled */
    state: varchar('state', { length: 10 }).notNull().default('planned'),
    companyId: integer('company_id').references(() => companies.id),
    ...tracking,
  },
  (t) => [
    index('lms_sessions_course_idx').on(t.courseId),
  ],
);

export const lmsSessionParticipants = pgTable(
  'lms_session_participants',
  {
    id: serial('id').primaryKey(),
    sessionId: integer('session_id')
      .notNull()
      .references(() => lmsSessions.id, { onDelete: 'cascade' }),
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id),
    attended: boolean('attended').notNull().default(false),
    signedAt: timestamp('signed_at', { withTimezone: true }),
    signatureId: integer('signature_id'),
    ...tracking,
  },
  (t) => [
    uniqueIndex('lms_session_participants_uq').on(t.sessionId, t.employeeId),
    index('lms_session_participants_employee_idx').on(t.employeeId),
  ],
);

/** Schulungsnachweis (Grundlage für Matrix und Audits) */
export const lmsCompletions = pgTable(
  'lms_completions',
  {
    id: serial('id').primaryKey(),
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id),
    courseId: integer('course_id')
      .notNull()
      .references(() => lmsCourses.id),
    completedOn: date('completed_on').notNull(),
    validUntil: date('valid_until'),
    /** online | scorm | presence | external */
    method: varchar('method', { length: 10 }).notNull(),
    score: integer('score'),
    sessionId: integer('session_id').references(() => lmsSessions.id),
    attemptId: integer('attempt_id'),
    /** von Mitarbeitenden hochgeladene Nachweise prüft die Schulungsverwaltung */
    verified: boolean('verified').notNull().default(true),
    note: text('note'),
    companyId: integer('company_id').references(() => companies.id),
    ...tracking,
  },
  (t) => [
    index('lms_completions_emp_idx').on(t.employeeId, t.courseId),
    index('lms_completions_course_idx').on(t.courseId),
    index('lms_completions_session_idx').on(t.sessionId),
  ],
);

/** fällige Schulung je Person (aus Pflicht oder von Hand zugewiesen) */
export const lmsAssignments = pgTable(
  'lms_assignments',
  {
    id: serial('id').primaryKey(),
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id),
    courseId: integer('course_id')
      .notNull()
      .references(() => lmsCourses.id),
    requirementId: integer('requirement_id').references(() => lmsRequirements.id, { onDelete: 'set null' }),
    dueOn: date('due_on').notNull(),
    /** open | done | cancelled */
    state: varchar('state', { length: 10 }).notNull().default('open'),
    completionId: integer('completion_id').references(() => lmsCompletions.id),
    reminded: boolean('reminded').notNull().default(false),
    overdueNotified: boolean('overdue_notified').notNull().default(false),
    companyId: integer('company_id').references(() => companies.id),
    ...tracking,
  },
  (t) => [
    index('lms_assignments_emp_idx').on(t.employeeId),
    index('lms_assignments_completion_idx').on(t.completionId),
    index('lms_assignments_course_idx').on(t.courseId),
    index('lms_assignments_requirement_idx').on(t.requirementId),
  ],
);

/** Durchgang durch einen Online- oder SCORM-Kurs */
export const lmsAttempts = pgTable(
  'lms_attempts',
  {
    id: serial('id').primaryKey(),
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id),
    courseId: integer('course_id')
      .notNull()
      .references(() => lmsCourses.id),
    assignmentId: integer('assignment_id').references(() => lmsAssignments.id),
    /** running | passed | failed */
    state: varchar('state', { length: 10 }).notNull().default('running'),
    lessonsDone: jsonb('lessons_done').$type<number[]>().notNull().default([]),
    answers: jsonb('answers').$type<Record<string, number[]>>(),
    /** gemischte Reihenfolge: Frage-Id → ursprüngliche Antwortnummern in der angezeigten Reihenfolge; „order“ = Frage-Ids */
    layout: jsonb('layout').$type<{ order: number[]; answers: Record<string, number[]> }>(),
    score: integer('score'),
    /** SCORM-Daten je Lerneinheit (SCO) */
    cmi: jsonb('cmi').$type<Record<string, unknown>>(),
    /** SCORM: mit welchem Paket der Durchgang läuft (neues Paket → neue Durchgänge) */
    scormPackageId: integer('scorm_package_id').references(() => lmsScormPackages.id),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    /** SCORM: wann Kraken die erste Seite des Kurses für diesen Durchgang ausgeliefert hat (ohne: kein Abschluss) */
    contentServedAt: timestamp('content_served_at', { withTimezone: true }),
  },
  (t) => [
    index('lms_attempts_assignment_idx').on(t.assignmentId),
    index('lms_attempts_course_idx').on(t.courseId),
    index('lms_attempts_scorm_package_idx').on(t.scormPackageId),
  ],
);

/** SCORM-Paket (1.2 oder 2004) eines Kurses; das neueste aktive gilt */
export const lmsScormPackages = pgTable('lms_scorm_packages', {
  id: serial('id').primaryKey(),
  courseId: integer('course_id')
    .notNull()
    .references(() => lmsCourses.id, { onDelete: 'cascade' }),
  /** 1.2 | 2004 */
  version: varchar('version', { length: 4 }).notNull(),
  title: varchar('title', { length: 300 }).notNull(),
  fileName: varchar('file_name', { length: 300 }).notNull(),
  /** Lerneinheiten: id, Titel, Startdatei mit Parametern, Bestehensgrenze, Startdaten */
  scos: jsonb('scos').$type<{ id: string; title: string; href: string; masteryScore: number | null; launchData: string | null }[]>().notNull(),
  fileCount: integer('file_count').notNull(),
  size: integer('size').notNull(),
  sha256: varchar('sha256', { length: 64 }).notNull(),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

/* ───────────── QM: Prozesslandkarte ───────────── */

/** Prozess der Prozesslandkarte (Führung, Kern, Unterstützung), auch mit Teilprozessen */
export const qmProcesses = pgTable(
  'qm_processes',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 200 }).notNull(),
    /** management | core | support */
    kind: varchar('kind', { length: 12 }).notNull().default('core'),
    sequence: integer('sequence').notNull().default(10),
    parentId: integer('parent_id').references((): AnyPgColumn => qmProcesses.id, { onDelete: 'set null' }),
    ownerId: integer('owner_id').references(() => users.id),
    departmentId: integer('department_id').references(() => departments.id),
    purpose: text('purpose'),
    description: text('description'),
    inputs: text('inputs'),
    outputs: text('outputs'),
    kpis: text('kpis'),
    /** Ablaufdiagramm in BPMN 2.0 (XML mit Diagramm-Daten); nur über /api/qm/processes/:id/bpmn */
    bpmn: text('bpmn'),
    /** QM-Dokument, über das Prüfung und Freigabe laufen (Dokumentart „Prozessbeschreibung“) */
    documentId: integer('document_id').references((): AnyPgColumn => qmDocuments.id),
    bpmnUpdatedAt: timestamp('bpmn_updated_at', { withTimezone: true }),
    bpmnUpdatedBy: integer('bpmn_updated_by').references(() => users.id),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...custom,
    ...tracking,
  },
  (t) => [
    index('qm_processes_department_idx').on(t.departmentId),
    index('qm_processes_document_idx').on(t.documentId),
    index('qm_processes_parent_idx').on(t.parentId),
  ],
);

/** Stand eines Prozesses zum Zeitpunkt der Einreichung (Texte + Diagramm) – gehört zu einer QM-Fassung, nach der Einreichung unveränderlich */
export const qmProcessSnapshots = pgTable(
  'qm_process_snapshots',
  {
    versionId: integer('version_id')
      .primaryKey()
      .references(() => qmDocVersions.id, { onDelete: 'cascade' }),
    processId: integer('process_id')
      .notNull()
      .references(() => qmProcesses.id, { onDelete: 'cascade' }),
    data: jsonb('data').notNull(),
    bpmn: text('bpmn'),
    /** SHA-256 über Texte und Diagramm – zeigt „geändert seit Freigabe“ */
    fingerprint: varchar('fingerprint', { length: 64 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('qm_process_snapshots_process_idx').on(t.processId),
  ],
);

export const qmProcessDocuments = pgTable(
  'qm_process_documents',
  {
    processId: integer('process_id')
      .notNull()
      .references(() => qmProcesses.id, { onDelete: 'cascade' }),
    documentId: integer('document_id')
      .notNull()
      .references(() => qmDocuments.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.processId, t.documentId] }),
    index('qm_process_documents_document_idx').on(t.documentId),
  ],
);

export const qmProcessCourses = pgTable(
  'qm_process_courses',
  {
    processId: integer('process_id')
      .notNull()
      .references(() => qmProcesses.id, { onDelete: 'cascade' }),
    courseId: integer('course_id')
      .notNull()
      .references(() => lmsCourses.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.processId, t.courseId] }),
    index('qm_process_courses_course_idx').on(t.courseId),
  ],
);

/** Automatisierungen, die Schritte des Prozesses erledigen (Prozesslandkarte) */
export const qmProcessAutomations = pgTable(
  'qm_process_automations',
  {
    processId: integer('process_id')
      .notNull()
      .references(() => qmProcesses.id, { onDelete: 'cascade' }),
    automationId: integer('automation_id')
      .notNull()
      .references(() => automations.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.processId, t.automationId] }),
    index('qm_process_automations_automation_idx').on(t.automationId),
  ],
);

/* ───────────── QM: Gefährdungsbeurteilungen und Risiken ───────────── */

/** Gefährdungsbeurteilung (§ 5 ArbSchG) oder QM-Risikobetrachtung (ISO 9001 6.1) */
export const qmAssessments = pgTable(
  'qm_assessments',
  {
    id: serial('id').primaryKey(),
    number: varchar('number', { length: 30 }).unique(),
    /** hazard (Gefährdungsbeurteilung) | risk (Risiken und Chancen) */
    kind: varchar('kind', { length: 10 }).notNull().default('hazard'),
    title: varchar('title', { length: 300 }).notNull(),
    /** Arbeitsplatz, Tätigkeit oder Bereich */
    scope: text('scope'),
    departmentId: integer('department_id').references(() => departments.id),
    processId: integer('process_id').references(() => qmProcesses.id),
    responsibleId: integer('responsible_id').references(() => users.id),
    participants: text('participants'),
    /** draft | active | archived */
    state: varchar('state', { length: 10 }).notNull().default('draft'),
    assessedOn: date('assessed_on'),
    reviewMonths: integer('review_months').notNull().default(12),
    nextReview: date('next_review'),
    reviewReminded: boolean('review_reminded').notNull().default(false),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...custom,
    ...tracking,
  },
  (t) => [
    index('qm_assessments_department_idx').on(t.departmentId),
    index('qm_assessments_process_idx').on(t.processId),
  ],
);

/** Gefährdung bzw. Risiko mit Bewertung vorher/nachher (Wahrscheinlichkeit × Schwere, je 1–5) */
export const qmHazards = pgTable(
  'qm_hazards',
  {
    id: serial('id').primaryKey(),
    assessmentId: integer('assessment_id')
      .notNull()
      .references(() => qmAssessments.id, { onDelete: 'cascade' }),
    sequence: integer('sequence').notNull().default(10),
    /** Gefährdungsfaktor nach GDA-Leitlinie bzw. Risikoart */
    factor: varchar('factor', { length: 30 }).notNull(),
    description: text('description').notNull(),
    affected: varchar('affected', { length: 200 }),
    /** Stufen '1'…'5' (Auswahlfeld); Risiko = Produkt, von PostgreSQL berechnet */
    probability: varchar('probability', { length: 1 }).notNull(),
    severity: varchar('severity', { length: 1 }).notNull(),
    risk: integer('risk').generatedAlwaysAs(sql`probability::int * severity::int`),
    residualProbability: varchar('residual_probability', { length: 1 }),
    residualSeverity: varchar('residual_severity', { length: 1 }),
    residualRisk: integer('residual_risk').generatedAlwaysAs(sql`residual_probability::int * residual_severity::int`),
    /** risk: Chance statt Risiko */
    opportunity: boolean('opportunity').notNull().default(false),
    note: text('note'),
    ...tracking,
  },
  (t) => [index('qm_hazards_assessment_idx').on(t.assessmentId)],
);

/** Maßnahme nach STOP (Substitution, technisch, organisatorisch, persönlich) mit Wirksamkeitskontrolle */
export const qmMeasures = pgTable(
  'qm_measures',
  {
    id: serial('id').primaryKey(),
    hazardId: integer('hazard_id')
      .notNull()
      .references(() => qmHazards.id, { onDelete: 'cascade' }),
    /** S | T | O | P */
    stop: varchar('stop', { length: 1 }).notNull(),
    description: text('description').notNull(),
    responsibleId: integer('responsible_id').references(() => users.id),
    dueOn: date('due_on'),
    /** open | done | effective | ineffective */
    state: varchar('state', { length: 12 }).notNull().default('open'),
    doneOn: date('done_on'),
    checkOn: date('check_on'),
    checkedOn: date('checked_on'),
    checkNote: text('check_note'),
    documentId: integer('document_id').references(() => qmDocuments.id),
    courseId: integer('course_id').references(() => lmsCourses.id),
    reminded: boolean('reminded').notNull().default(false),
    ...tracking,
  },
  (t) => [
    index('qm_measures_hazard_idx').on(t.hazardId),
    index('qm_measures_course_idx').on(t.courseId),
    index('qm_measures_document_idx').on(t.documentId),
  ],
);

/** Entpackte Dateien eines SCORM-Pakets (ausgeliefert in einem abgeschotteten Rahmen) */
export const lmsScormFiles = pgTable(
  'lms_scorm_files',
  {
    packageId: integer('package_id')
      .notNull()
      .references(() => lmsScormPackages.id, { onDelete: 'cascade' }),
    path: varchar('path', { length: 500 }).notNull(),
    mimeType: varchar('mime_type', { length: 120 }).notNull(),
    data: bytea('data').notNull(),
  },
  (t) => [primaryKey({ columns: [t.packageId, t.path] })],
);


/* ───────────── Fuhrpark: Karten, Tankungen, Kilometerstand, Wartungsintervalle, Verträge ───────────── */

/** Vertragsarten (Leasing, Versicherung, Kfz-Steuer …) – frei erweiterbar */
export const vehicleContractTypes = pgTable('vehicle_contract_types', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 100 }).notNull().unique(),
  sequence: integer('sequence').notNull().default(10),
  /** Kündigungsfrist zur Vorbelegung (Tage vor Vertragsende) */
  noticeDays: integer('notice_days'),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

export const vehicleContracts = pgTable(
  'vehicle_contracts',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 200 }).notNull(),
    vehicleId: integer('vehicle_id')
      .notNull()
      .references(() => vehicles.id),
    typeId: integer('type_id')
      .notNull()
      .references(() => vehicleContractTypes.id),
    /** Leasinggeber, Versicherung, Werkstatt, Zulassungsstelle … */
    partnerId: integer('partner_id').references(() => partners.id),
    number: varchar('number', { length: 60 }),
    startDate: date('start_date'),
    endDate: date('end_date'),
    noticeDays: integer('notice_days'),
    autoRenew: boolean('auto_renew').notNull().default(false),
    cost: numeric('cost', { precision: 12, scale: 2 }),
    costPeriod: varchar('cost_period', { length: 10 }).notNull().default('month'),
    /** Jahreskosten (aus Betrag und Zahlweise) */
    yearlyCost: numeric('yearly_cost', { precision: 12, scale: 2 }),
    /** Leasing/Service: erlaubte Kilometer je Jahr und Startstand */
    kmPerYear: integer('km_per_year'),
    startKm: integer('start_km'),
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('vehicle_contracts_vehicle_idx').on(t.vehicleId),
    index('vehicle_contracts_end_idx').on(t.endDate),
    index('vehicle_contracts_partner_idx').on(t.partnerId),
  ],
);

/** Tank-, Service-, Lade- und Mautkarten je Fahrzeug */
export const vehicleCards = pgTable(
  'vehicle_cards',
  {
    id: serial('id').primaryKey(),
    vehicleId: integer('vehicle_id')
      .notNull()
      .references(() => vehicles.id),
    kind: varchar('kind', { length: 10 }).notNull().default('fuel'),
    provider: varchar('provider', { length: 60 }).notNull(),
    number: varchar('number', { length: 60 }).notNull(),
    validUntil: date('valid_until'),
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [uniqueIndex('vehicle_cards_number_uq').on(t.provider, t.number), index('vehicle_cards_vehicle_idx').on(t.vehicleId)],
);

/** Kilometerstände (Meldung durch Fahrer/in, aus Tankung oder Service) */
export const vehicleOdometer = pgTable(
  'vehicle_odometer',
  {
    id: serial('id').primaryKey(),
    vehicleId: integer('vehicle_id')
      .notNull()
      .references(() => vehicles.id),
    day: date('day').notNull().default(sql`current_date`),
    km: integer('km').notNull(),
    source: varchar('source', { length: 10 }).notNull().default('manual'),
    employeeId: integer('employee_id').references(() => employees.id),
    fuelingId: integer('fueling_id'),
    warning: varchar('warning', { length: 200 }),
    /** Auffälligen Stand („Ungewöhnlich viele Kilometer“) als richtig bestätigt – erst dann zählt er als Fahrzeugstand */
    confirmed: boolean('confirmed').notNull().default(false),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('vehicle_odometer_vehicle_idx').on(t.vehicleId, t.day),
    uniqueIndex('vehicle_odometer_fueling_uq').on(t.fuelingId),
    index('vehicle_odometer_employee_idx').on(t.employeeId),
  ],
);

export const vehicleFuelings = pgTable(
  'vehicle_fuelings',
  {
    id: serial('id').primaryKey(),
    vehicleId: integer('vehicle_id')
      .notNull()
      .references(() => vehicles.id),
    cardId: integer('card_id').references(() => vehicleCards.id),
    employeeId: integer('employee_id').references(() => employees.id),
    day: date('day').notNull().default(sql`current_date`),
    fuel: varchar('fuel', { length: 10 }),
    liters: numeric('liters', { precision: 8, scale: 2 }).notNull(),
    amount: numeric('amount', { precision: 10, scale: 2 }).notNull(),
    km: integer('km'),
    fullTank: boolean('full_tank').notNull().default(true),
    station: varchar('station', { length: 120 }),
    source: varchar('source', { length: 10 }).notNull().default('manual'),
    /** Beleg-Nr. / Transaktionsnummer der Kartenabrechnung */
    externalRef: varchar('external_ref', { length: 80 }),
    /** Verbrauch je 100 km (Liter bzw. kWh) und Kosten je km, berechnet von der Datenbank */
    consumption: numeric('consumption', { precision: 6, scale: 2 }),
    costPerKm: numeric('cost_per_km', { precision: 8, scale: 3 }),
    warning: varchar('warning', { length: 200 }),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('vehicle_fuelings_vehicle_idx').on(t.vehicleId, t.day),
    index('vehicle_fuelings_ref_idx').on(t.externalRef),
    index('vehicle_fuelings_card_idx').on(t.cardId),
    index('vehicle_fuelings_employee_idx').on(t.employeeId),
  ],
);

/** Wartungsintervalle: fällig nach Kilometern und/oder Zeit */
export const vehicleServicePlans = pgTable(
  'vehicle_service_plans',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 200 }).notNull(),
    vehicleId: integer('vehicle_id')
      .notNull()
      .references(() => vehicles.id),
    maintenanceType: varchar('maintenance_type', { length: 20 }).notNull().default('inspection'),
    intervalKm: integer('interval_km'),
    intervalDays: integer('interval_days'),
    lastKm: integer('last_km'),
    lastDay: date('last_day'),
    nextKm: integer('next_km'),
    nextDay: date('next_day'),
    warnKm: integer('warn_km').notNull().default(1500),
    warnDays: integer('warn_days').notNull().default(30),
    state: varchar('state', { length: 10 }).notNull().default('ok'),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [index('vehicle_service_plans_vehicle_idx').on(t.vehicleId)],
);

export const vehicleReminders = pgTable(
  'vehicle_reminders',
  {
    kind: varchar('kind', { length: 10 }).notNull(), // plan | card | contract | warn
    targetId: integer('target_id').notNull(),
    sentOn: date('sent_on').notNull(),
  },
  (t) => [primaryKey({ columns: [t.kind, t.targetId] })],
);


/* ───────────── Lohn: Zuschläge und Überstundenauszahlung ───────────── */

/** Zuschlagsarten: Zeitfenster, Wochentage, Feiertag, Datum – je mit eigener LODAS-Lohnart (Stunden) */
export const payrollSurcharges = pgTable('payroll_surcharges', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 100 }).notNull(),
  sequence: integer('sequence').notNull().default(10),
  /** Wochentage als Ziffern 1 = Montag … 7 = Sonntag */
  weekdays: varchar('weekdays', { length: 7 }).notNull().default('1234567'),
  /** any = auch an Feiertagen, exclude = nicht an Feiertagen, only = nur an Feiertagen */
  holidayMode: varchar('holiday_mode', { length: 7 }).notNull().default('any'),
  /** nur an diesem Tag im Jahr (MM-TT), z. B. 12-24 */
  monthDay: varchar('month_day', { length: 5 }),
  timeFrom: varchar('time_from', { length: 5 }).notNull().default('00:00'),
  /** 24:00 = Tagesende; kleiner als „von“ = über Mitternacht */
  timeTo: varchar('time_to', { length: 5 }).notNull().default('24:00'),
  percent: numeric('percent', { precision: 5, scale: 1 }),
  wageType: varchar('wage_type', { length: 10 }),
  companyId: integer('company_id').references(() => companies.id),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

export const overtimePayouts = pgTable(
  'overtime_payouts',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 200 }),
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id),
    /** Abrechnungsmonat (erster Tag) */
    month: date('month').notNull(),
    hours: numeric('hours', { precision: 6, scale: 2 }).notNull(),
    /** requested | approved | rejected | cancelled */
    state: varchar('state', { length: 10 }).notNull().default('requested'),
    note: varchar('note', { length: 300 }),
    decidedBy: integer('decided_by').references(() => users.id),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    exportedIn: integer('exported_in').references(() => payrollExports.id),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [index('overtime_payouts_employee_idx').on(t.employeeId, t.month)],
);

/** Leistungsart: Was gezählt wird (z. B. Stück, Einheiten) und was eine Mehr-Einheit über der Vorgabe an Bonus bringt */
export const workUnitTypes = pgTable('work_unit_types', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 120 }).notNull(),
  unitLabel: varchar('unit_label', { length: 20 }).notNull().default('Stück'),
  /** Bonus je Einheit über der Tagesvorgabe (EUR) */
  bonusRate: numeric('bonus_rate', { precision: 10, scale: 2 }).notNull().default('0'),
  companyId: integer('company_id').references(() => companies.id),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

/** Kontingent: Menge, die im Projekt bis zu einem Termin zu schaffen ist */
export const workQuotas = pgTable(
  'work_quotas',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 200 }),
    projectId: integer('project_id')
      .notNull()
      .references(() => projects.id),
    unitTypeId: integer('unit_type_id')
      .notNull()
      .references(() => workUnitTypes.id),
    quantity: integer('quantity').notNull(),
    dateFrom: date('date_from').notNull(),
    dateTo: date('date_to').notNull(),
    /** bisher erledigt (aus den Tagesleistungen im Zeitraum) */
    done: integer('done').notNull().default(0),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [index('work_quotas_project_idx').on(t.projectId, t.unitTypeId)],
);

/** Tagesvorgabe je Monteur */
export const workTargets = pgTable(
  'work_targets',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 200 }),
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id),
    projectId: integer('project_id')
      .notNull()
      .references(() => projects.id),
    unitTypeId: integer('unit_type_id')
      .notNull()
      .references(() => workUnitTypes.id),
    perDay: integer('per_day').notNull(),
    validFrom: date('valid_from').notNull(),
    validTo: date('valid_to'),
    /** leer = Satz der Leistungsart */
    bonusRate: numeric('bonus_rate', { precision: 10, scale: 2 }),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('work_targets_employee_idx').on(t.employeeId, t.projectId, t.unitTypeId),
    index('work_targets_project_idx').on(t.projectId),
  ],
);

/** Tagesleistung: was ein Monteur an einem Tag geschafft hat – mit Vorgabe und Bonus zum Zeitpunkt der Erfassung */
export const workOutputs = pgTable(
  'work_outputs',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 200 }),
    employeeId: integer('employee_id')
      .notNull()
      .references(() => employees.id),
    projectId: integer('project_id')
      .notNull()
      .references(() => projects.id),
    unitTypeId: integer('unit_type_id')
      .notNull()
      .references(() => workUnitTypes.id),
    day: date('day').notNull(),
    quantity: integer('quantity').notNull(),
    /** Vorgabe des Tages (leer = keine Vorgabe, kein Bonus) */
    target: integer('target'),
    bonusRate: numeric('bonus_rate', { precision: 10, scale: 2 }).notNull().default('0'),
    bonusAmount: numeric('bonus_amount', { precision: 10, scale: 2 }).notNull().default('0'),
    /** entered | approved */
    state: varchar('state', { length: 10 }).notNull().default('entered'),
    approvedBy: integer('approved_by').references(() => users.id),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    exportedIn: integer('exported_in').references(() => payrollExports.id),
    note: varchar('note', { length: 300 }),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    uniqueIndex('work_outputs_uq').on(t.employeeId, t.projectId, t.unitTypeId, t.day),
    index('work_outputs_day_idx').on(t.day),
    index('work_outputs_project_idx').on(t.projectId),
  ],
);

/** Einzelauftrag im Projekt: wird einem Monteur zugeteilt und von ihm als erledigt oder nicht erledigt (mit Grund) gemeldet */
export const workOrders = pgTable(
  'work_orders',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 300 }),
    projectId: integer('project_id')
      .notNull()
      .references(() => projects.id),
    unitTypeId: integer('unit_type_id')
      .notNull()
      .references(() => workUnitTypes.id),
    /** Kennung des Auftrags (z. B. Auftrags- oder Objektnummer) */
    reference: varchar('reference', { length: 80 }),
    street: varchar('street', { length: 200 }),
    zip: varchar('zip', { length: 12 }),
    city: varchar('city', { length: 120 }),
    info: text('info'),
    /** wie viele Einheiten der Auftrag für die Tagesleistung zählt */
    units: integer('units').notNull().default(1),
    /** open (im Pool) | assigned | done */
    state: varchar('state', { length: 10 }).notNull().default('open'),
    employeeId: integer('employee_id').references(() => employees.id),
    plannedDay: date('planned_day'),
    doneDay: date('done_day'),
    doneAt: timestamp('done_at', { withTimezone: true }),
    /** Grund der letzten Rückmeldung „nicht erledigt“ und Zahl der Versuche */
    notDoneReason: varchar('not_done_reason', { length: 300 }),
    notDoneAt: timestamp('not_done_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    lat: numeric('lat', { precision: 9, scale: 6 }),
    lng: numeric('lng', { precision: 9, scale: 6 }),
    geoState: varchar('geo_state', { length: 10 }),
    companyId: integer('company_id').references(() => companies.id),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    index('work_orders_project_idx').on(t.projectId, t.unitTypeId, t.state),
    index('work_orders_employee_idx').on(t.employeeId, t.state),
    uniqueIndex('work_orders_ref_uq').on(t.projectId, t.reference).where(sql`${t.reference} IS NOT NULL AND ${t.active}`),
  ],
);

/** Zwischenspeicher für die Umrechnung Adresse → Koordinaten (jede Adresse wird nur einmal beim Dienst angefragt) */
export const geocodeCache = pgTable('geocode_cache', {
  query: varchar('query', { length: 400 }).primaryKey(),
  lat: numeric('lat', { precision: 9, scale: 6 }),
  lng: numeric('lng', { precision: 9, scale: 6 }),
  found: boolean('found').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Betriebsprotokoll: Datensicherungen und Wiederherstellungen (geschrieben von scripts/backup.sh und restore.sh), Erinnerungen an fehlende Sicherung */
export const backupLog = pgTable('backup_log', {
  id: serial('id').primaryKey(),
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  /** backup | restore | reminder */
  kind: varchar('kind', { length: 10 }).notNull(),
  ok: boolean('ok').notNull().default(true),
  sizeBytes: bigint('size_bytes', { mode: 'number' }),
  location: varchar('location', { length: 300 }),
  note: text('note'),
});
