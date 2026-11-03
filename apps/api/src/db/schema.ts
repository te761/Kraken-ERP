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
  boolean,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
  varchar,
} from 'drizzle-orm/pg-core';

const tracking = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: integer('created_by'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  updatedBy: integer('updated_by'),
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
  bankName: varchar('bank_name', { length: 100 }),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  login: varchar('login', { length: 200 }).notNull().unique(),
  name: varchar('name', { length: 200 }).notNull(),
  passwordHash: text('password_hash'),
  companyId: integer('company_id').notNull().references(() => companies.id),
  active: boolean('active').notNull().default(true),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
  ...tracking,
});

export const roles = pgTable('roles', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 100 }).notNull().unique(),
  description: text('description'),
  permissions: text('permissions').array().notNull().default(sql`'{}'::text[]`),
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
    isCustomer: boolean('is_customer').notNull().default(false),
    isSupplier: boolean('is_supplier').notNull().default(false),
    debitorNumber: integer('debitor_number'),
    creditorNumber: integer('creditor_number'),
    paymentTermDays: integer('payment_term_days'),
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id),
    odooRef: varchar('odoo_ref', { length: 150 }),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    uniqueIndex('partners_odoo_ref_uq').on(t.odooRef),
    uniqueIndex('partners_ref_uq').on(t.ref),
    uniqueIndex('partners_debitor_uq').on(t.debitorNumber),
    uniqueIndex('partners_creditor_uq').on(t.creditorNumber),
    index('partners_parent_idx').on(t.parentId),
    index('partners_name_idx').on(t.name),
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
    odooRef: varchar('odoo_ref', { length: 150 }).unique(),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [index('partner_banks_partner_idx').on(t.partnerId)],
);

/* ───────────── Personal ───────────── */

export const departments = pgTable('departments', {
  id: serial('id').primaryKey(),
  name: varchar('name', { length: 100 }).notNull(),
  parentId: integer('parent_id').references((): AnyPgColumn => departments.id),
  managerId: integer('manager_id').references((): AnyPgColumn => employees.id),
  costCenter: varchar('cost_center', { length: 20 }),
  companyId: integer('company_id').references(() => companies.id),
  odooRef: varchar('odoo_ref', { length: 150 }).unique(),
  active: boolean('active').notNull().default(true),
  ...tracking,
});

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
    notes: text('notes'),
    companyId: integer('company_id').references(() => companies.id),
    odooRef: varchar('odoo_ref', { length: 150 }),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [
    uniqueIndex('employees_odoo_ref_uq').on(t.odooRef),
    uniqueIndex('employees_personnel_number_uq').on(t.companyId, t.personnelNumber),
    index('employees_department_idx').on(t.departmentId),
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
    costPrice: numeric('cost_price', { precision: 14, scale: 2 }).notNull().default('0'),
    taxRate: varchar('tax_rate', { length: 5 }).notNull().default('19'),
    canBeSold: boolean('can_be_sold').notNull().default(true),
    canBePurchased: boolean('can_be_purchased').notNull().default(true),
    description: text('description'),
    companyId: integer('company_id').references(() => companies.id),
    odooRef: varchar('odoo_ref', { length: 150 }),
    active: boolean('active').notNull().default(true),
    ...tracking,
  },
  (t) => [uniqueIndex('products_odoo_ref_uq').on(t.odooRef), uniqueIndex('products_barcode_uq').on(t.barcode), index('products_code_idx').on(t.defaultCode)],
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
export const auditLog = pgTable(
  'audit_log',
  {
    id: serial('id').primaryKey(),
    model: varchar('model', { length: 50 }).notNull(),
    recordId: integer('record_id').notNull(),
    action: varchar('action', { length: 20 }).notNull(),
    changes: jsonb('changes'),
    userId: integer('user_id'),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('audit_log_record_idx').on(t.model, t.recordId)],
);
