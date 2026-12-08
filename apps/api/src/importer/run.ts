/**
 * Odoo-Import für Stammdaten.
 *
 * Läuft durch dieselbe Prüfung, Geschäftslogik und Änderungshistorie wie Eingaben in der Oberfläche.
 * Jeder Datensatz merkt sich seine Odoo-Herkunft (odoo_ref): ein erneuter Lauf aktualisiert statt zu verdoppeln,
 * unveränderte Datensätze erzeugen keinen Verlaufseintrag. So können Odoo und ERP eine Zeit lang parallel laufen.
 *
 * Reihenfolge: Einheiten → Kategorien → Kontakte → Bankkonten → Abteilungen → Mitarbeiter → Produkte
 *   → Fahrzeuge → Aufgabenphasen → Projekte → Aufgaben → Einsatzplanung → Studio-Objekte
 *   → Lagerorte → Bestand → Kabelstücke.
 * Verweise auf Datensätze desselben Typs (übergeordneter Kontakt, Vorgesetzte) werden sofort gesetzt, wenn das Ziel
 * schon importiert ist (in Odoo der Normalfall), sonst in einem zweiten Durchgang – so bleibt der Verlauf sauber.
 */
import { and, eq, getTableName, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import { db } from '../db/client';
import {
  attachments,
  messages,
  customFields,
  companies,
  departments,
  employees,
  partnerBanks,
  partners,
  productCategories,
  products,
  sequences,
  uoms,
  users,
  vehicles,
  taskStages,
  projects,
  tasks,
  assignments,
  bodyParts,
  findings,
  findingStages,
  healthChecks,
  injuries,
  injuryStages,
  inspections,
  maintenanceTags,
  vehicleAccidents,
  vehicleMaintenances,
  cablePieces,
  stockLocations,
  stockMoves,
  stockQuants,
  odooImportState,
} from '../db/schema';
import { ModelDef, UserContext } from '../core/model';
import { RecordsService } from '../core/records.service';
import { allModels, getModel } from '../core/registry';
import { PaymentTerm, parseNumber, parsePaymentTerm, taxRateOf } from './convert';
import { decodeBase64Limited } from './limits';
import { EMPTY_MAPPING, OdooMapping, StudioModel, sectionFields } from './mapping';
import { OdooRecord, Ref, Source } from './source';

/** Datensatz mit den zugeordneten Feldern unter `$` (neutrale Schlüssel, siehe mapping.ts) */
type Mapped = OdooRecord & { $: Record<string, unknown> };

export interface ImportReport {
  source: string;
  startedAt: string;
  finishedAt?: string;
  models: Record<string, { created: number; updated: number; unchanged: number; failed: number }>;
  errors: { model: string; ref: string; name: string; message: string }[];
  /** übernommen, aber mit Anpassung (z. B. unbekannter Auswahlwert) */
  warnings: string[];
}

type Values = Record<string, unknown>;

/* ───────────── kleine Umwandler, tolerant für API (Zahlen/Booleans) und CSV (Text) ───────────── */

const str = (v: unknown) => (v === null || v === undefined || v === false ? null : String(v).trim() || null);
const bool = (v: unknown) => v === true || v === 'True' || v === 'true' || v === '1' || v === 1;
/** Zahl aus API oder CSV, auch „1.234,56“ aus Excel mit deutschem Zahlenformat (convert.ts) */
const num = parseNumber;
const int = (v: unknown) => {
  const n = num(v);
  return n === null ? null : Math.trunc(n);
};
const date = (v: unknown) => {
  const s = str(v);
  return s && /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
};
/** Odoo liefert Zeitpunkte in UTC als "2026-11-04 06:00:00". */
const datetime = (v: unknown) => {
  const s = str(v);
  if (!s) return null;
  const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.replace(' ', 'T')}Z`);
  return isNaN(d.getTime()) ? null : d.toISOString();
};
const money = (v: unknown) => {
  const n = num(v);
  return n === null ? null : n.toFixed(2);
};
const ref = (v: unknown) => (v && typeof v === 'object' && 'ref' in v ? (v as Ref) : null);
const refs = (v: unknown) => (Array.isArray(v) ? (v as Ref[]) : ref(v) ? [ref(v)!] : []);
/** HTML-Notizen aus Odoo in Klartext umwandeln. */
const plain = (v: unknown) => {
  const s = str(v);
  if (!s) return null;
  const text = s
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text || null;
};
/** Nummern, die das ERP selbst vergibt, wenn sie fehlen. */
const AUTO_NUMBERS = ['ref', 'debitorNumber', 'creditorNumber', 'personnelNumber'];

const COUNTRIES = ['DE', 'AT', 'CH', 'NL', 'BE', 'LU', 'FR', 'DK', 'PL', 'CZ', 'IT', 'ES', 'GB', 'US'];

/** Odoo-Einheiten (externe Kennung oder Name) auf unsere Kürzel abbilden. */
const UOM_BY_XMLID: Record<string, string> = {
  'uom.product_uom_unit': 'Stk',
  'uom.product_uom_dozen': 'Stk',
  'uom.product_uom_hour': 'h',
  'uom.product_uom_day': 'Tag',
  'uom.product_uom_meter': 'm',
  'uom.product_uom_km': 'km',
  'uom.uom_square_meter': 'm²',
  'uom.product_uom_cubic_meter': 'm³',
  'uom.product_uom_kgm': 'kg',
  'uom.product_uom_ton': 't',
  'uom.product_uom_litre': 'l',
};
const UOM_BY_NAME: [RegExp, string][] = [
  [/^(units?|stück|stk\.?|einheiten?)$/i, 'Stk'],
  [/^(hours?|stunden?|std\.?|h)$/i, 'h'],
  [/^(days?|tage?)$/i, 'Tag'],
  [/^(m|meter|lfm)$/i, 'm'],
  [/^(m²|m2|qm|quadratmeter)$/i, 'm²'],
  [/^(m³|m3|cbm|kubikmeter)$/i, 'm³'],
  [/^(kg|kilogramm)$/i, 'kg'],
  [/^(t|tonnen?)$/i, 't'],
  [/^(l|liter|litre)$/i, 'l'],
  [/^(psch|pauschal)$/i, 'psch'],
];

/** Zahlungsbedingung: Ziel und Skonto aus dem Namen (sonst der externen Kennung), siehe convert.ts › parsePaymentTerm */
function paymentTerm(v: unknown): (PaymentTerm & { label: string }) | null {
  const r = ref(v);
  if (!r) return null;
  const label = r.name || r.ref;
  return { ...parsePaymentTerm(r.name ? `${r.name}` : r.ref), label };
}

/** "Mehmet Ali Yilmaz" → Vorname "Mehmet Ali", Nachname "Yilmaz". */
function splitName(full: string): [string | null, string] {
  const parts = full.trim().split(/\s+/);
  if (parts.length === 1) return [null, parts[0]];
  return [parts.slice(0, -1).join(' '), parts[parts.length - 1]];
}

/** Odoo-Modell → Kraken-Modell der Datensätze, an denen Anhänge und Notizen hängen können (Studio-Modelle aus der Zuordnung) */
const CHATTER_MODELS: Record<string, string> = {
  'res.partner': 'partner',
  'hr.department': 'department',
  'hr.employee': 'employee',
  'product.template': 'product',
  'fleet.vehicle': 'vehicle',
  'project.project': 'project',
  'project.task': 'task',
};
/** Studio-Bereich → Kraken-Modell, für Anhänge und Notizen */
const CHATTER_STUDIO: Partial<Record<StudioModel, string>> = {
  accident: 'vehicle_accident',
  maintenance: 'vehicle_maintenance',
  inspection: 'inspection',
  finding: 'finding',
  injury: 'injury',
  healthCheck: 'health_check',
};
const MAX_ATTACHMENT = 15 * 1024 * 1024;

/** Odoo-Modell → Kraken-Modell (für eigene Felder mit Importfeld) */
const ODOO_MODELS: Record<string, string> = {
  'res.partner': 'partner',
  'hr.department': 'department',
  'hr.employee': 'employee',
  'product.template': 'product',
  'fleet.vehicle': 'vehicle',
  'project.project': 'project',
  'project.task': 'task',
};

/* ───────────── Umstellung abgeschlossen ───────────── */

export const IMPORT_LOGIN = 'odoo-import@system.local';

export class CutoverError extends Error {}

export async function importState() {
  const [row] = await db.select().from(odooImportState).where(eq(odooImportState.id, 1));
  return { cutoverAt: row?.cutoverAt ?? null, cutoverNote: row?.cutoverNote ?? null, lastRunAt: row?.lastRunAt ?? null };
}

/** „Umstellung abgeschlossen“ setzen (Datum, Vermerk) oder wieder aufheben (null) */
export async function setCutover(done: boolean, note: string | null = null) {
  const values = { cutoverAt: done ? new Date() : null, cutoverNote: done ? (note?.slice(0, 300) ?? null) : null };
  await db.insert(odooImportState).values({ id: 1, ...values }).onConflictDoUpdate({ target: odooImportState.id, set: values });
}

/**
 * Aus Odoo übernommene Datensätze, die danach in Kraken jemand anderes als der Import geändert hat – je Modell.
 * Alle Tabellen mit Herkunft (odoo_ref) und Änderungsvermerk (updated_by).
 */
export async function changedSinceImport(): Promise<{ table: string; label: string; count: number }[]> {
  const [u] = await db.select({ id: users.id }).from(users).where(eq(users.login, IMPORT_LOGIN));
  if (!u) return [];
  const tables = (await db.execute(sql`
    SELECT c.table_name AS t FROM information_schema.columns c
    WHERE c.table_schema = 'public' AND c.column_name = 'odoo_ref'
      AND EXISTS (SELECT 1 FROM information_schema.columns x WHERE x.table_schema = 'public' AND x.table_name = c.table_name AND x.column_name = 'updated_by')
    ORDER BY 1`)).rows as { t: string }[];
  const labels = new Map(allModels().map((m) => [getTableName(m.table), m.labelPlural]));
  const out: { table: string; label: string; count: number }[] = [];
  for (const { t } of tables) {
    const r = (await db.execute(sql`SELECT count(*)::int AS n FROM ${sql.identifier(t)} WHERE odoo_ref IS NOT NULL AND updated_by IS NOT NULL AND updated_by <> ${u.id}`)).rows[0] as { n: number };
    if (r.n > 0) out.push({ table: t, label: labels.get(t) ?? t, count: r.n });
  }
  return out;
}

/* ───────────── Import ───────────── */

export class OdooImport {
  private readonly records = new RecordsService();
  private readonly ids = new Map<string, number>(); // Odoo-ref → unsere ID
  private user!: UserContext;
  private mainCompanyId!: number;
  private companyByName = new Map<string, number>();
  readonly report: ImportReport;

  constructor(
    private readonly source: Source,
    private readonly mapping: OdooMapping = EMPTY_MAPPING,
    private readonly opts: { force?: boolean } = {},
  ) {
    this.report = { source: source.label, startedAt: new Date().toISOString(), models: {}, errors: [], warnings: [] };
  }

  async run(): Promise<ImportReport> {
    // Nach der Umstellung nur mit --force; geänderte Datensätze vorher nennen (sie werden auf den Odoo-Stand gesetzt)
    const state = await importState();
    const changed = await changedSinceImport();
    const total = changed.reduce((a, c) => a + c.count, 0);
    const list = changed.map((c) => `${c.label} ${c.count}`).join(', ');
    if (state.cutoverAt && !this.opts.force) {
      throw new CutoverError(
        `Die Umstellung auf Kraken ist abgeschlossen (${state.cutoverAt.toLocaleDateString('de-DE', { timeZone: 'Europe/Berlin' })}${state.cutoverNote ? `, ${state.cutoverNote}` : ''}). ` +
          `Ein erneuter Import setzt Adressen, Preise, Archivierungen und Bankkonten auf den Odoo-Stand zurück und bucht Lagerdifferenzen` +
          `${total ? ` – betroffen wären ${total} seit dem Import in Kraken geänderte Datensätze (${list})` : ''}. Nur mit --force.`,
      );
    }
    if (state.cutoverAt) this.report.warnings.push('Import trotz abgeschlossener Umstellung (--force)');
    if (total) this.report.warnings.push(`${total} Datensätze waren seit dem letzten Import in Kraken geändert und wurden mit dem Odoo-Stand überschrieben, wo Odoo andere Werte hat (${list})`);

    await this.prepare();

    const banks = new Map(
      (await this.read('res.bank', ['name', 'bic'])).map((b) => [b._key, { name: str(b.name), bic: str(b.bic) }]),
    );
    const [uomRows, categRows, partnerRows, bankRows, deptRows, empRows, productRows] = [
      await this.read('uom.uom', ['name']),
      await this.read('product.category', ['name', 'parent_id']),
      await this.read('res.partner', [
        'name', 'is_company', 'parent_id', 'type', 'function', 'ref', 'street', 'street2', 'zip', 'city', 'country_id',
        'email', 'phone', 'mobile', 'website', 'vat', 'customer_rank', 'supplier_rank', 'l10n_de_datev_identifier',
        'l10n_de_datev_identifier_customer', 'property_payment_term_id', 'comment', 'company_id', 'active',
      ]),
      await this.read('res.partner.bank', ['acc_number', 'acc_holder_name', 'partner_id', 'bank_id', 'active']),
      await this.read('hr.department', ['name', 'parent_id', 'manager_id', 'company_id', 'active']),
      await this.readMapped('employee', 'hr.employee', ['name', 'job_title', 'department_id', 'parent_id', 'work_email', 'work_phone', 'mobile_phone', 'registration_number', 'private_street', 'private_street_name', 'private_street_number', 'private_zip', 'private_city', 'birthday', 'first_contract_date', 'departure_date', 'employee_type', 'notes', 'company_id', 'user_id', 'active']),
      await this.read('product.template', [
        'name', 'default_code', 'barcode', 'type', 'is_storable', 'categ_id', 'uom_id', 'list_price', 'standard_price',
        'taxes_id', 'sale_ok', 'purchase_ok', 'description_sale', 'company_id', 'active', 'is_cable_roll_tracked',
      ]),
    ];

    await this.bumpSequences(partnerRows, empRows);
    await this.importUoms(uomRows);

    // Kategorien
    const categ = getModel('product_category')!;
    for (const r of categRows) {
      await this.upsert(categ, r, str(r.name) ?? r._key, { name: str(r.name) ?? 'Ohne Namen', parentId: this.idOf(r.parent_id) ?? undefined });
    }
    for (const r of categRows) await this.link(categ, r, { parentId: this.idOf(r.parent_id) });

    // Kontakte: erst alle anlegen, dann Zugehörigkeit setzen
    const partner = getModel('partner')!;
    for (const r of partnerRows) {
      const isCompany = bool(r.is_company);
      await this.upsert(partner, r, str(r.name) ?? r._key, {
        name: str(r.name) ?? str(ref(r.parent_id)?.name) ?? 'Ohne Namen',
        isCompany,
        parentId: this.idOf(r.parent_id) ?? undefined,
        function: isCompany ? null : str(r.function),
        ref: str(r.ref),
        street: str(r.street),
        street2: str(r.street2),
        zip: str(r.zip),
        city: str(r.city),
        countryCode: COUNTRIES.includes(ref(r.country_id)?.code ?? '') ? ref(r.country_id)!.code : null,
        email: str(r.email),
        phone: str(r.phone),
        mobile: str(r.mobile),
        website: str(r.website),
        vatId: str(r.vat),
        isCustomer: (num(r.customer_rank) ?? 0) > 0 || int(r.l10n_de_datev_identifier_customer) !== null,
        isSupplier: (num(r.supplier_rank) ?? 0) > 0 || int(r.l10n_de_datev_identifier) !== null,
        debitorNumber: int(r.l10n_de_datev_identifier_customer),
        creditorNumber: int(r.l10n_de_datev_identifier),
        ...this.termValues(r.property_payment_term_id),
        notes: plain(r.comment),
        companyId: this.company(r.company_id, null),
        active: r.active === undefined ? true : bool(r.active),
      });
    }
    for (const r of partnerRows) await this.link(partner, r, { parentId: this.idOf(r.parent_id) });

    // Bankkonten
    const bank = getModel('partner_bank')!;
    for (const r of bankRows) {
      const partnerId = this.idOf(r.partner_id);
      if (!partnerId) {
        this.fail(bank, r, str(r.acc_number) ?? r._key, 'Zugehöriger Kontakt wurde nicht importiert');
        continue;
      }
      await this.upsert(bank, r, str(r.acc_number) ?? r._key, {
        partnerId,
        iban: str(r.acc_number),
        bic: banks.get(ref(r.bank_id)?.ref ?? '')?.bic ?? null,
        bankName: banks.get(ref(r.bank_id)?.ref ?? '')?.name ?? str(ref(r.bank_id)?.name),
        accountHolder: str(r.acc_holder_name),
        active: r.active === undefined ? true : bool(r.active),
      });
    }

    // Abteilungen (Leitung erst nach den Mitarbeitern)
    const dept = getModel('department')!;
    for (const r of deptRows) {
      await this.upsert(dept, r, str(r.name) ?? r._key, {
        name: str(r.name) ?? 'Ohne Namen',
        parentId: this.idOf(r.parent_id) ?? undefined,
        companyId: this.company(r.company_id, null),
        active: r.active === undefined ? true : bool(r.active),
      });
    }
    for (const r of deptRows) await this.link(dept, r, { parentId: this.idOf(r.parent_id) });

    // Mitarbeiter
    const emp = getModel('employee')!;
    for (const r of empRows) {
      const [firstName, lastName] = splitName(str(r.name) ?? 'Unbekannt');
      const hours = num(r.$.weeklyHours);
      const type = str(r.employee_type);
      // Straße und Hausnummer: getrennte Felder (Odoo-Erweiterung) bevorzugen, sonst aus "Musterstr. 12a" trennen
      let street = str(r.private_street_name);
      let houseNo = str(r.private_street_number);
      if (!street && str(r.private_street)) {
        const m = /^(.*?)\s+(\d+\s*[a-zA-Z]?(?:\s*[-/]\s*\d+\s*[a-zA-Z]?)?)$/.exec(str(r.private_street)!);
        [street, houseNo] = m ? [m[1], m[2]] : [str(r.private_street), null];
      }
      await this.upsert(emp, r, str(r.name) ?? r._key, {
        firstName,
        lastName,
        personnelNumber: str(r.$.personnelNumber) ?? str(r.registration_number),
        jobTitle: str(r.job_title),
        departmentId: this.idOf(r.department_id),
        managerId: this.idOf(r.parent_id) ?? undefined,
        workEmail: str(r.work_email),
        workPhone: str(r.work_phone),
        mobile: str(r.mobile_phone),
        privateStreet: street,
        privateHouseNumber: houseNo,
        privateZip: str(r.private_zip),
        privateCity: str(r.private_city),
        birthday: date(r.birthday),
        entryDate: date(r.$.entryDate) ?? date(r.$.firstEntryDate) ?? date(r.first_contract_date),
        exitDate: date(r.departure_date),
        employmentType:
          type === 'student' ? 'student'
          : type === 'trainee' ? 'trainee'
          : type === 'contractor' || type === 'freelance' ? 'external'
          : hours === null ? null
          : hours >= 35 ? 'full'
          : hours > 12 ? 'part'
          : 'mini',
        notes: plain(r.notes),
        companyId: this.company(r.company_id, this.mainCompanyId),
        active: r.active === undefined ? true : bool(r.active),
      });
    }
    for (const r of empRows) await this.link(emp, r, { managerId: this.idOf(r.parent_id) });
    for (const r of deptRows) await this.link(dept, r, { managerId: this.idOf(r.manager_id) });

    // Produkte
    const product = getModel('product')!;
    const fallbackUom = this.ids.get('__uom:Stk')!;
    for (const r of productRows) {
      const t = str(r.type);
      await this.upsert(product, r, str(r.name) ?? r._key, {
        name: str(r.name) ?? 'Ohne Namen',
        defaultCode: str(r.default_code),
        barcode: str(r.barcode),
        type: t === 'service' ? 'service' : bool(r.is_storable) || t === 'product' ? 'storable' : 'consu',
        categoryId: this.idOf(r.categ_id),
        uomId: this.uomOf(r.uom_id) ?? fallbackUom,
        salePrice: money(r.list_price) ?? '0.00',
        costPrice: money(r.standard_price) ?? '0.00',
        taxRate: this.productTax(r),
        canBeSold: r.sale_ok === undefined ? true : bool(r.sale_ok),
        canBePurchased: r.purchase_ok === undefined ? true : bool(r.purchase_ok),
        description: plain(r.description_sale),
        // Eigenmodul cable_roll: Kabelstücke einzeln verfolgen
        trackPieces: r.is_cable_roll_tracked === undefined ? undefined : bool(r.is_cable_roll_tracked),
        companyId: this.company(r.company_id, null),
        active: r.active === undefined ? true : bool(r.active),
      });
    }

    await this.importProjects(empRows);
    await this.importSafety();
    await this.importStock();
    await this.importChatter();

    this.report.finishedAt = new Date().toISOString();
    await db
      .insert(odooImportState)
      .values({ id: 1, lastRunAt: new Date() })
      .onConflictDoUpdate({ target: odooImportState.id, set: { lastRunAt: new Date() } });
    return this.report;
  }

  /* ───────────── Projekte, Aufgaben, Fahrzeuge, Einsatzplanung ───────────── */

  private async importProjects(empRows: Mapped[]) {
    // Odoo ordnet Aufgaben Benutzern zu, die Plantafel Mitarbeitern: Benutzer → Mitarbeiter
    const employeeByUser = new Map<string, number>();
    for (const e of empRows) {
      const u = ref(e.user_id);
      const id = this.ids.get(e._key);
      if (u && id) employeeByUser.set(u.ref, id);
    }

    const vehicleRows = await this.read('fleet.vehicle', ['name', 'license_plate', 'model_id', 'category_id', 'company_id', 'active']);
    const vehicle = getModel('vehicle')!;
    for (const r of vehicleRows) {
      const plate = str(r.license_plate);
      // Odoo-Anzeigename "Marke/Modell/Kennzeichen" → "Marke Modell"
      const fromName = str(r.name)
        ?.split('/')
        .map((p) => p.trim())
        .filter((p) => p && p !== plate)
        .join(' ');
      const category = `${ref(r.category_id)?.name ?? ''} ${ref(r.model_id)?.name ?? ''} ${str(r.name) ?? ''}`;
      await this.upsert(vehicle, r, str(r.name) ?? r._key, {
        name: (str(ref(r.model_id)?.name) ?? fromName ?? 'Fahrzeug').slice(0, 100),
        licensePlate: plate?.toUpperCase() ?? null,
        type: /bagger|excavator|radlader|baumaschine/i.test(category)
          ? 'excavator'
          : /anhänger|trailer/i.test(category)
            ? 'trailer'
            : /lkw|truck|kipper|tgl|tgm|actros|atego/i.test(category)
              ? 'truck'
              : /pkw|\bcar\b|golf|passat|octavia|caddy/i.test(category)
                ? 'car'
                : 'van',
        companyId: this.company(r.company_id, null),
        active: r.active === undefined ? true : bool(r.active),
      });
    }

    const stageRows = await this.read('project.task.type', ['name', 'sequence', 'fold', 'active']);
    const stage = getModel('task_stage')!;
    for (const r of stageRows) {
      const name = str(r.name) ?? 'Phase';
      await this.upsert(stage, r, name, {
        name,
        sequence: int(r.sequence) ?? 10,
        folded: bool(r.fold),
        closed: /erledigt|abgeschlossen|abgerechnet|fakturiert|done|invoiced|storn|cancel|abgebrochen/i.test(name),
        active: r.active === undefined ? true : bool(r.active),
      });
    }

    // Kommen Phasen aus Odoo, die mitgelieferten Standardphasen ausblenden, solange keine Aufgabe sie nutzt
    if (stageRows.length) {
      await db.execute(
        sql`update task_stages set active = false where odoo_ref is null and active and not exists (select 1 from tasks where tasks.stage_id = task_stages.id)`,
      );
    }

    const projectRows = await this.readMapped('project', 'project.project', ['name', 'partner_id', 'date_start', 'date', 'stage_id', 'description', 'company_id', 'active']);
    const project = getModel('project')!;
    for (const r of projectRows) {
      const stageName = ref(r.stage_id)?.name ?? '';
      await this.upsert(project, r, str(r.name) ?? r._key, {
        name: str(r.name) ?? 'Ohne Namen',
        partnerId: this.idOf(r.partner_id),
        state: /storn|cancel/i.test(stageName)
          ? 'cancelled'
          : /abgeschlossen|erledigt|done/i.test(stageName)
            ? 'done'
            : /angebot|offer|entwurf|draft/i.test(stageName)
              ? 'offer'
              : /pause|wartet|hold/i.test(stageName)
                ? 'paused'
                : 'active',
        startDate: this.shift(date(r.date_start)),
        endDate: this.shift(date(r.date)),
        digitalMeasurements: bool(r.$.digitalMeasurements),
        description: plain(r.description),
        companyId: this.company(r.company_id, null),
        active: r.active === undefined ? true : bool(r.active),
      });
    }

    const taskRows = await this.readMapped('task', 'project.task', ['name', 'project_id', 'stage_id', 'parent_id', 'partner_id', 'user_ids', 'priority', 'date_deadline', 'planned_date_begin', 'date_end', 'allocated_hours', 'description', 'sequence', 'company_id', 'active']);
    const task = getModel('task')!;
    for (const r of taskRows) {
      const assignees = refs(r.user_ids)
        .map((u) => employeeByUser.get(u.ref))
        .filter((v): v is number => !!v);
      await this.upsert(task, r, str(r.name) ?? r._key, {
        name: (str(r.name) ?? 'Ohne Titel').slice(0, 250),
        projectId: this.idOf(r.project_id),
        stageId: this.idOf(r.stage_id) ?? undefined,
        parentId: this.idOf(r.parent_id) ?? undefined,
        // kein Kunde in Odoo → das ERP übernimmt ihn vom Projekt; bei erneutem Lauf nicht wieder leeren
        partnerId: this.idOf(r.partner_id) ?? undefined,
        assigneeIds: assignees,
        priority: str(r.priority) === '1' ? '1' : '0',
        deadline: this.shift(date(r.date_deadline)),
        plannedStart: this.shiftTime(datetime(r.planned_date_begin)),
        plannedEnd: this.shiftTime(datetime(r.date_end)),
        allocatedHours: num(r.allocated_hours) ? num(r.allocated_hours)!.toFixed(2) : null,
        description: plain(r.description),
        voucherNumber: str(r.$.voucherNumber),
        region: str(r.$.region),
        coordinates: str(r.$.coordinates),
        visitMinutes: int(r.$.visitMinutes),
        arrivalWindowHours: int(r.$.arrivalWindowHours),
        departmentId: this.idOf(r.$.department),
        companyId: this.company(r.company_id, this.mainCompanyId),
        active: r.active === undefined ? true : bool(r.active),
      });
    }
    for (const r of taskRows) await this.link(task, r, { parentId: this.idOf(r.parent_id) });

    // Einsatzplanung (Studio-Modell, siehe Zuordnung „assignment“)
    const slotRows = await this.readStudio('assignment');
    const assignment = getModel('assignment')!;
    for (const r of slotRows) {
      const employeeId = this.idOf(r.$.employee);
      const name = str(r.$.label) ?? str(r.$.name) ?? r._key;
      if (!employeeId) {
        this.fail(assignment, r, name, 'Mitarbeiter fehlt oder wurde nicht importiert');
        continue;
      }
      // Nur Datum gepflegt → ganzer Arbeitstag
      let start = datetime(r.$.start);
      let end = datetime(r.$.stop);
      const day = date(r.$.date);
      if ((!start || !end) && day) {
        start = new Date(`${day}T07:00:00`).toISOString();
        end = new Date(`${day}T16:00:00`).toISOString();
      }
      if (!start || !end) {
        this.fail(assignment, r, name, 'Beginn und Ende fehlen');
        continue;
      }
      await this.upsert(assignment, r, name, {
        employeeId,
        projectId: this.idOf(r.$.project),
        vehicleId: this.idOf(r.$.vehicle),
        start: this.shiftTime(start),
        end: this.shiftTime(end),
        // kein Label in Odoo → das ERP nimmt die Projekt-Kurzbezeichnung; bei erneutem Lauf nicht wieder leeren
        label: str(r.$.label) ?? undefined,
        note: str(r.$.name),
        active: r.$.active === undefined ? true : bool(r.$.active),
      });
    }
  }

  /* ───────────── Fuhrpark-Wartung, Unfälle, Arbeitssicherheit (Studio-Objekte) ───────────── */

  /**
   * Auswahlwerte der Studio-Felder stehen nicht im Datenmodell-Export; sie werden über Text erkannt
   * (Schlüssel oder Beschriftung). Unbekannte Werte landen auf dem Ausweichwert und erscheinen als Hinweis.
   */
  private pick(label: string, v: unknown, choices: [RegExp, string][], fallback: string | null): string | null {
    const raw = str(v);
    if (!raw) return fallback;
    const hit = choices.find(([re]) => re.test(raw));
    if (hit) return hit[1];
    const msg = `${label}: Wert „${raw}“ nicht zugeordnet – übernommen als ${fallback ?? 'leer'}`;
    if (!this.report.warnings.includes(msg)) this.report.warnings.push(msg);
    return fallback;
  }

  /** Datum in deutscher Zeit aus einem Odoo-Zeitpunkt oder Datum */
  private day(v: unknown): string | null {
    const t = datetime(v);
    if (!t) return this.shift(date(v));
    return this.shift(new Date(t).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' }));
  }

  /** Vorhandenen Datensatz gleichen Namens übernehmen statt doppelt anzulegen (z. B. mitgelieferte Körperteile). */
  private async adoptByName(table: typeof bodyParts | typeof maintenanceTags, r: OdooRecord, name: string | null) {
    if (!name || this.ids.has(r._key)) return;
    const [hit] = await db.select({ id: table.id, ref: table.odooRef }).from(table).where(eq(table.name, name));
    if (hit && !hit.ref) {
      await db.update(table).set({ odooRef: r._key }).where(eq(table.id, hit.id));
      this.ids.set(r._key, hit.id);
    }
  }

  /** Phasen aus Odoo; mitgelieferte Standardphasen danach ausblenden, solange nichts sie nutzt. */
  private async importStages(section: 'findingStage' | 'injuryStage', modelName: string, table: 'finding_stages' | 'injury_stages', users: 'findings' | 'injuries') {
    const rows = await this.readStudio(section);
    const def = getModel(modelName)!;
    for (const r of rows) {
      const name = str(r.$.name) ?? 'Phase';
      await this.upsert(def, r, name, {
        name,
        sequence: int(r.$.sequence) ?? 10,
        folded: bool(r.$.fold ?? r.$.foldAlt),
        closed: /erledigt|abgeschlossen|geschlossen|done|closed|beendet/i.test(name),
        active: r.$.active === undefined ? true : bool(r.$.active),
      });
    }
    if (rows.length) {
      await db.execute(
        sql`update ${sql.identifier(table)} set active = false where odoo_ref is null and active and not exists (select 1 from ${sql.identifier(users)} u where u.stage_id = ${sql.identifier(table)}.id)`,
      );
    }
    return rows.length;
  }

  private async importSafety() {
    /* Wartung */
    const tagRows = await this.readStudio('maintenanceTag');
    const tag = getModel('maintenance_tag')!;
    for (const r of tagRows) {
      const name = str(r.$.name)?.slice(0, 100) ?? null;
      await this.adoptByName(maintenanceTags, r, name);
      await this.upsert(tag, r, name ?? r._key, { name: name ?? 'Ohne Namen', color: Math.min(11, Math.max(0, int(r.$.color) ?? 0)) });
    }

    const mRows = await this.readStudio('maintenance');
    const maint = getModel('vehicle_maintenance')!;
    for (const r of mRows) {
      const name = str(r.$.name) ?? 'Wartung';
      const vehicleId = this.idOf(r.$.vehicle);
      const planned = this.day(r.$.plannedDate) ?? this.day(r.$.start);
      if (!vehicleId || !planned) {
        this.fail(maint, r, name, !vehicleId ? 'Fahrzeug fehlt oder wurde nicht importiert' : 'Geplantes Datum fehlt');
        continue;
      }
      const done = this.day(r.$.doneOn);
      const state = this.pick('Wartungstermin Status', r.$.status, [
        [/erledigt|done|abgeschlossen|durchgef/i, 'done'],
        [/abgesagt|storn|cancel|entf/i, 'cancelled'],
        [/geplant|offen|neu|new|draft|planned|fällig|faellig|überfällig|ueberfaellig|overdue/i, 'planned'],
      ], done ? 'done' : 'planned');
      const interval = int(r.$.intervalDays);
      await this.upsert(
        maint,
        r,
        name,
        {
          name: name.slice(0, 200),
          vehicleId,
          maintenanceType: this.pick('Wartungstyp', r.$.type, [
            [/\bhu\b|haupt|tüv|tuev|\bau\b|abgas/i, 'hu'],
            [/uvv|unfallverh/i, 'uvv'],
            [/reifen|tire|tyre/i, 'tires'],
            [/öl|oel|\boil/i, 'oil'],
            [/tacho/i, 'tacho'],
            [/inspekt|service|wartung|kundendienst/i, 'inspection'],
          ], 'other'),
          plannedDate: planned,
          intervalDays: interval && interval > 0 && interval <= 3650 ? interval : null,
          partnerId: this.idOf(r.$.partner),
          tagIds: refs(r.$.tags).map((t) => this.ids.get(t.ref)).filter((v): v is number => !!v),
          active: r.$.active === undefined ? true : bool(r.$.active),
        },
        { state: state === 'done' && !done ? 'done' : state, doneDate: state === 'done' ? (done ?? planned) : null },
      );
    }

    /* Unfallberichte */
    const aRows = await this.readStudio('accident');
    const acc = getModel('vehicle_accident')!;
    for (const r of aRows) {
      const name = str(r.$.name) ?? 'Unfall';
      const vehicleId = this.idOf(r.$.vehicle);
      if (!vehicleId) {
        this.fail(acc, r, name, 'Fahrzeug fehlt oder wurde nicht importiert');
        continue;
      }
      const value = num(r.$.value);
      await this.upsert(acc, r, name, {
        name: name.slice(0, 200),
        date: this.day(r.$.date) ?? undefined,
        location: str(r.$.location)?.slice(0, 200) ?? null,
        vehicleId,
        supervisorId: this.idOf(r.$.supervisor),
        accidentType: this.pick('Art des Unfalls', r.$.type, [
          [/auffahr|heck/i, 'rear_end'],
          [/park|rangier/i, 'parking'],
          [/seit|kreuz|vorfahrt/i, 'side'],
          [/wild|tier/i, 'wildlife'],
          [/glas|scheibe|stein/i, 'glass'],
          [/diebstahl|vandal|einbruch/i, 'theft'],
          [/anprall|gegenstand|poller|mauer|baum/i, 'object'],
          [/sonst|other|andere/i, 'other'],
        ], str(r.$.type) ? 'other' : null),
        ownFault: bool(r.$.ownFault),
        thirdPartyFault: bool(r.$.thirdPartyFault),
        totalLoss: bool(r.$.totalLoss),
        damageValue: value !== null && value >= 0 ? value.toFixed(2) : null,
        partnerId: this.idOf(r.$.partner),
        state: this.pick('Unfallbericht Status', r.$.state, [
          [/abgeschlossen|erledigt|done|closed|reguliert/i, 'closed'],
          [/reparatur|werkstatt|repair/i, 'repair'],
          [/versicherung|gutacht|insurance|meldung an/i, 'insurance'],
          [/gemeldet|neu|new|offen|draft|aufgenommen/i, 'reported'],
        ], 'reported'),
        notes: [plain(r.$.notes), str(r.$.notesText)].filter(Boolean).join('\n\n') || null,
        active: r.$.active === undefined ? true : bool(r.$.active),
      });
    }

    /* Begehungen und Feststellungen */
    const iRows = await this.readStudio('inspection');
    const insp = getModel('inspection')!;
    const AREA: [RegExp, string][] = [
      [/baustell|site/i, 'site'],
      [/lager|bauhof|depot/i, 'depot'],
      [/werkstatt|workshop/i, 'workshop'],
      [/büro|buero|office|verwaltung/i, 'office'],
      [/fahrzeug|fuhrpark|kfz|vehicle/i, 'vehicle'],
      [/sonst|other/i, 'other'],
    ];
    for (const r of iRows) {
      const name = str(r.$.name) ?? 'Begehung';
      const number = str(r.$.number)?.slice(0, 20);
      await this.upsert(
        insp,
        r,
        name,
        {
          name: name.slice(0, 200),
          date: this.day(r.$.date) ?? this.day(r.$.start) ?? undefined,
          area: this.pick('Bereich der Begehung', r.$.area, AREA, str(r.$.area) ? 'other' : null),
          departmentId: this.idOf(r.$.department),
          projectId: this.idOf(r.$.project),
          companyId: this.company(r.$.company, this.mainCompanyId),
          active: r.$.active === undefined ? true : bool(r.$.active),
        },
        number ? { number } : {},
      );
    }

    await this.importStages('findingStage', 'finding_stage', 'finding_stages', 'findings');
    const stageRows = await db.select().from(findingStages).where(eq(findingStages.active, true));
    stageRows.sort((a, b) => a.sequence - b.sequence || a.id - b.id);
    const lastOpen = [...stageRows].reverse().find((x) => !x.closed);

    const fRows = await this.readStudio('finding');
    const finding = getModel('finding')!;
    for (const r of fRows) {
      const name = str(r.$.name) ?? str(r.$.description)?.slice(0, 80) ?? 'Feststellung';
      const inspectionId = this.idOf(r.$.inspection) ?? this.idOf(r.$.inspectionAlt);
      if (!inspectionId) {
        this.fail(finding, r, name, 'Begehung fehlt oder wurde nicht importiert');
        continue;
      }
      const rating = this.pick('Bewertung der Feststellung', r.$.rating, [
        [/gefähr|gefaehr|kritisch|hoch|danger|critical/i, 'danger'],
        [/mangel|defect|mittel/i, 'defect'],
        [/hinweis|note|gering|niedrig|low/i, 'note'],
        [/ordnung|\bok\b|positiv|gut|keine/i, 'ok'],
      ], null);
      const implemented = str(r.$.implementedMeasures);
      const checked = this.day(r.$.checkedOn);
      let stageId = this.idOf(r.$.stage);
      // In Odoo abgeschlossen, aber ohne die Angaben, die Kraken zum Abschluss verlangt → in die letzte offene Phase
      const target = stageRows.find((x) => x.id === stageId);
      if (target?.closed && lastOpen && ((rating === 'defect' || rating === 'danger') && !implemented || (rating === 'danger' && !checked))) {
        stageId = lastOpen.id;
        this.report.warnings.push(`Feststellung „${name}“: in Odoo abgeschlossen, aber ohne ${!implemented ? 'umgesetzte Maßnahme' : 'Wirksamkeitskontrolle'} – steht jetzt in „${lastOpen.name}“`);
      }
      const closedHere = stageRows.find((x) => x.id === stageId)?.closed;
      await this.upsert(finding, r, name, {
        inspectionId,
        name: name.slice(0, 200),
        description: str(r.$.description),
        rating,
        actionNeed: this.pick('Handlungsbedarf', r.$.actionNeed, [
          [/sofort|umgehend|now|immediate/i, 'now'],
          [/kein|nein|none|no\b/i, 'none'],
          [/frist|kurz|mittel|later|ja|yes|bald/i, 'later'],
        ], null),
        recommendedMeasures: str(r.$.recommendedMeasures),
        implementedMeasures: implemented,
        deadline: this.day(r.$.deadline),
        priority: bool(r.$.priority) ? '1' : '0',
        stageId: stageId ?? undefined,
        effectivenessCheckedAt: checked,
        sequence: int(r.$.sequence) ?? 10,
        active: r.$.active === undefined ? true : bool(r.$.active),
      }, closedHere && checked ? { closedAt: checked } : {});
    }

    /* Personenschäden */
    const bpRows = await this.readStudio('bodyPart');
    const bp = getModel('body_part')!;
    for (const r of bpRows) {
      const name = str(r.$.name)?.slice(0, 100) ?? null;
      await this.adoptByName(bodyParts, r, name);
      await this.upsert(bp, r, name ?? r._key, { name: name ?? 'Ohne Namen', sequence: int(r.$.sequence) ?? 10, active: r.$.active === undefined ? true : bool(r.$.active) });
    }
    await this.importStages('injuryStage', 'injury_stage', 'injury_stages', 'injuries');

    const pRows = await this.readStudio('injury');
    const inj = getModel('injury')!;
    for (const r of pRows) {
      const name = str(r.$.name) ?? str(r.$.cause) ?? 'Personenschaden';
      const occurredAt = this.shiftTime(datetime(r.$.occurredAt)) ?? (date(r.$.reportedOn) ? new Date(`${this.shift(date(r.$.reportedOn))}T12:00:00`).toISOString() : null);
      if (!occurredAt) {
        this.fail(inj, r, name, 'Unfallzeitpunkt fehlt');
        continue;
      }
      await this.upsert(inj, r, name, {
        name: name.slice(0, 200),
        employeeId: this.idOf(r.$.employee),
        departmentId: this.idOf(r.$.department) ?? undefined,
        projectId: this.idOf(r.$.project),
        companyId: this.company(r.$.company, this.mainCompanyId),
        incidentType: this.pick('Vorfallart', r.$.incidentType, [
          [/beinah|near/i, 'near_miss'],
          [/wege/i, 'commute'],
          [/dienst|reise|business/i, 'business_trip'],
          [/erste.?hilfe|verbandbuch|bagatell/i, 'first_aid'],
          [/arbeit|work|unfall/i, 'work'],
        ], 'work'),
        occurredAt,
        reportedOn: this.day(r.$.reportedOn) ?? undefined,
        location: str(r.$.location),
        course: str(r.$.course),
        cause: str(r.$.cause)?.slice(0, 300) ?? null,
        injuryDescription: str(r.$.injuryDescription),
        bodyPartIds: refs(r.$.bodyParts).map((t) => this.ids.get(t.ref)).filter((v): v is number => !!v),
        firstAid: str(r.$.firstAid),
        firstAider: str(r.$.firstAider)?.slice(0, 200) ?? null,
        dressingMaterial: str(r.$.dressingMaterial),
        witnesses: str(r.$.witnesses)?.slice(0, 300) ?? null,
        ppeStatus: this.pick('PSA-Status', r.$.ppeStatus, [
          [/teil|partial|unvollst/i, 'partial'],
          [/keine|nicht|none|no\b|nein/i, 'none'],
          [/vollst|komplett|complete|ja|yes|getragen/i, 'complete'],
        ], null),
        ppeWorn: str(r.$.ppeWorn),
        firstNoticeBy: str(r.$.firstNoticeBy)?.slice(0, 200) ?? null,
        immediateMeasures: str(r.$.immediateMeasures)?.slice(0, 500) ?? null,
        reasons: str(r.$.reasons),
        improvements: str(r.$.improvements),
        trafficAccident: bool(r.$.trafficAccident),
        violence: bool(r.$.violence),
        policeStation: str(r.$.policeStation)?.slice(0, 200) ?? null,
        policeFileNumber: str(r.$.policeFileNumber)?.slice(0, 100) ?? null,
        travelStart: str(r.$.travelStart),
        travelDestination: str(r.$.travelDestination),
        transport: this.pick('Verkehrsmittel', r.$.transport, [
          [/firm|dienst|company/i, 'company_car'],
          [/pkw|auto|car|privat/i, 'car'],
          [/bus|bahn|öpnv|oepnv|zug|public|tram/i, 'public'],
          [/rad|bike|fahrrad/i, 'bike'],
          [/fuß|fuss|foot|zu fu/i, 'foot'],
        ], str(r.$.transport) ? 'other' : null),
        routeDeviation: /^(ja|yes|true|1)$/i.test(str(r.$.routeDeviation) ?? ''),
        deviationReason: str(r.$.deviationReason),
        priority: bool(r.$.priority) || /hoch|high|dringend|urgent|^[23]$/i.test(str(r.$.priorityText) ?? '') ? '1' : '0',
        stageId: this.idOf(r.$.stage) ?? undefined,
        active: r.$.active === undefined ? true : bool(r.$.active),
      });
    }

    /* Arbeitsmedizinische Vorsorge (Studio-Objekt „Arbeitssicherheit“) */
    const hRows = await this.readStudio('healthCheck');
    const hc = getModel('health_check')!;
    let proofs = 0;
    for (const r of hRows) {
      const name = str(r.$.name);
      const employeeId = this.idOf(r.$.employee);
      if (!employeeId) {
        this.fail(hc, r, name ?? r._key, 'Mitarbeiter fehlt oder wurde nicht importiert');
        continue;
      }
      if (str(r.$.proofFile)) proofs++;
      const accepted = bool(r.$.accepted) || !!date(r.$.acceptedOn);
      const kind = this.pick('Vorsorge', r.$.kind, [
        [/pflicht|mandatory/i, 'mandatory'],
        [/wunsch|request/i, 'request'],
        [/angebot|offer/i, 'offer'],
      ], 'offer');
      await this.upsert(hc, r, name ?? r._key, {
        employeeId,
        kind,
        checkType: this.pick('Vorsorgeart', r.$.checkType ?? r.$.name, [
          [/g\s*25|fahr|steuer|überwach|ueberwach/i, 'driving'],
          [/g\s*26|atemschutz/i, 'respiratory'],
          [/g\s*20|lärm|laerm|noise/i, 'noise'],
          [/g\s*37|bildschirm/i, 'screen'],
          [/g\s*41|absturz|höhe|hoehe/i, 'heights'],
          [/g\s*24|haut|feucht/i, 'skin'],
          [/g\s*46|vibration/i, 'vibration'],
        ], 'other'),
        name: name?.slice(0, 200) ?? undefined,
        offeredOn: this.day(r.$.offeredOn),
        accepted: kind === 'mandatory' || accepted,
        acceptedOn: accepted ? this.day(r.$.acceptedOn) : null,
        active: r.$.active === undefined ? true : bool(r.$.active),
      });
    }
    if (proofs) this.report.warnings.push(`Vorsorge: ${proofs} Nachweisdatei(en) liegen in Odoo – Dateianhänge werden noch nicht übernommen`);
  }

  /* ───────────── Lager: Lagerorte, Bestand, Kabelstücke ───────────── */

  /**
   * Lagerorte aus Odoo: interne Orte werden Lager › Regal › Fach. Odoos Sichtorte („MSTD“, „Physische Orte“) entfallen,
   * ihre internen Kinder werden zu Lagern; der Bestandsort eines Odoo-Lagers trägt dessen Namen und Kürzel und übernimmt
   * beim ersten Lauf das mitgelieferte Hauptlager. Orte, deren Name ein Kennzeichen enthält, werden das Fahrzeuglager.
   * Lieferanten-, Kunden-, Inventur- und Ausschussorte zeigen auf die vorhandenen technischen Orte.
   *
   * Bestand: Odoo-Mengen je Produkt und Platz werden als gebuchte Bewegung gegen „Inventurdifferenz“ übernommen –
   * ein erneuter Lauf bucht nur die Differenz. Bis zur Umstellung gilt damit Odoo für die übernommenen Orte.
   */
  private async importStock() {
    const locRows = await this.read('stock.location', ['name', 'complete_name', 'location_id', 'usage', 'barcode', 'company_id', 'active', 'scrap_location']);
    if (!locRows.length) return;
    const whRows = await this.read('stock.warehouse', ['name', 'code', 'lot_stock_id', 'company_id', 'active']);
    const def = getModel('stock_location')!;
    const stats = this.stats('stock_location');
    const byKey = new Map(locRows.map((r) => [r._key, r]));
    const whByStock = new Map(whRows.filter((w) => ref(w.lot_stock_id)).map((w) => [ref(w.lot_stock_id)!.ref, w]));
    const norm = (v: string | null | undefined) => (v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

    const technical = await db
      .select({ id: stockLocations.id, kind: stockLocations.kind })
      .from(stockLocations)
      .where(and(isNull(stockLocations.parentId), isNull(stockLocations.vehicleId), inArray(stockLocations.kind, ['supplier', 'site', 'scrap', 'inventory'])))
      .orderBy(stockLocations.id);
    const technicalOf = (kind: string) => technical.find((t) => t.kind === kind)?.id ?? null;
    const vehicleLocs = await db
      .select({ id: stockLocations.id, plate: vehicles.licensePlate, ref: stockLocations.odooRef })
      .from(stockLocations)
      .innerJoin(vehicles, eq(vehicles.id, stockLocations.vehicleId));

    /** interne Orte (Lager, Regale, Fächer, Fahrzeuge), deren Bestand aus Odoo kommt */
    const managed = new Set<number>();
    const depth = (r: OdooRecord) => (str(r.complete_name) ?? str(r.name) ?? '').split('/').length;
    for (const r of [...locRows].sort((a, b) => depth(a) - depth(b))) {
      const usage = str(r.usage);
      const name = str(r.name) ?? 'Lagerort';
      if (usage === 'supplier' || usage === 'customer' || usage === 'inventory') {
        const kind = usage === 'supplier' ? 'supplier' : usage === 'customer' ? 'site' : bool(r.scrap_location) || /scrap|ausschuss|verschrott/i.test(name) ? 'scrap' : 'inventory';
        const id = technicalOf(kind);
        if (id) this.ids.set(r._key, id);
        continue;
      }
      if (usage !== 'internal') continue; // Sichtorte, Transit, Fertigung

      const parentRec = byKey.get(ref(r.location_id)?.ref ?? '');
      const parentId = parentRec && str(parentRec.usage) === 'internal' ? this.idOf(r.location_id) : null;

      // Fahrzeuglager: gibt es in Kraken schon (eins je Fahrzeug)
      const plate = vehicleLocs.find((v) => v.plate && norm(v.plate).length >= 4 && norm(name).includes(norm(v.plate)));
      if (plate) {
        if (!plate.ref) {
          await db.update(stockLocations).set({ odooRef: r._key }).where(eq(stockLocations.id, plate.id));
          plate.ref = r._key;
          stats.updated++;
        } else stats.unchanged++;
        this.ids.set(r._key, plate.id);
        managed.add(plate.id);
        continue;
      }

      const wh = whByStock.get(r._key);
      const companyId = this.company(r.company_id ?? wh?.company_id, null);
      // erster Lauf: mitgeliefertes, noch leeres Hauptlager übernehmen statt ein zweites anzulegen
      if (wh && !this.ids.has(r._key) && (companyId ?? this.mainCompanyId) === this.mainCompanyId) {
        const [seed] = await db
          .select({ id: stockLocations.id })
          .from(stockLocations)
          .where(and(eq(stockLocations.code, 'LAGER'), isNull(stockLocations.odooRef)));
        if (seed) {
          await db.update(stockLocations).set({ odooRef: r._key }).where(eq(stockLocations.id, seed.id));
          this.ids.set(r._key, seed.id);
        }
      }
      // Lager ohne Odoo-Lager darüber (z. B. „MSTD/Eingang“): Pfad als Name, damit es unterscheidbar bleibt
      const topName = (str(r.complete_name) ?? name).split('/').map((x) => x.trim()).filter(Boolean).join(' – ');
      await this.upsert(def, r, str(r.complete_name) ?? name, {
        name: (wh ? (str(wh.name) ?? name) : parentId ? name : topName).slice(0, 100),
        code: wh ? (str(wh.code)?.slice(0, 20) ?? undefined) : undefined,
        kind: parentId ? undefined : 'internal',
        parentId,
        barcode: str(r.barcode)?.slice(0, 60) ?? undefined,
        companyId,
        active: r.active === undefined ? true : bool(r.active),
      });
      const id = this.ids.get(r._key);
      if (id) managed.add(id);
    }

    await this.importQuants(managed, technicalOf('inventory'));
    await this.importCablePieces();
  }

  /** Odoo-Varianten (product.product) auf unsere Produkte abbilden: über die Vorlage, sonst „[Referenz] Name“. */
  private async productResolver() {
    const variants = await this.read('product.product', ['product_tmpl_id', 'default_code']);
    const tmplOf = new Map(variants.map((v) => [v._key, ref(v.product_tmpl_id)?.ref]));
    const ours = await db.select({ id: products.id, code: products.defaultCode, name: products.name, type: products.type }).from(products);
    const byCode = new Map(ours.filter((p) => p.code).map((p) => [p.code!.toUpperCase(), p]));
    const byName = new Map(ours.map((p) => [p.name.toLowerCase(), p]));
    const byId = new Map(ours.map((p) => [p.id, p]));
    return (v: unknown) => {
      const r = ref(v);
      if (!r) return null;
      const viaTmpl = tmplOf.get(r.ref) ?? undefined;
      const id = (viaTmpl && this.ids.get(viaTmpl)) || this.ids.get(r.ref);
      if (id) return byId.get(id) ?? null;
      const m = /^\[([^\]]+)\]\s*(.*)$/.exec(r.name ?? '');
      return (m && byCode.get(m[1].toUpperCase())) || byName.get((m ? m[2] : (r.name ?? '')).toLowerCase()) || null;
    };
  }

  private async importQuants(managed: Set<number>, inventoryLoc: number | null) {
    const rows = await this.read('stock.quant', ['product_id', 'location_id', 'quantity', 'lot_id']);
    if (!rows.length || !managed.size) return;
    const stats = this.stats('stock_quant');
    if (!inventoryLoc) {
      this.report.warnings.push('Bestand nicht übernommen: es fehlt ein Lagerort der Art „Inventurdifferenz“');
      return;
    }
    const productOf = await this.productResolver();
    const target = new Map<string, number>();
    const warned = new Set<string>();
    const warn = (msg: string) => {
      if (!warned.has(msg)) {
        warned.add(msg);
        this.report.warnings.push(msg);
      }
    };
    for (const r of rows) {
      const loc = this.idOf(r.location_id);
      if (!loc || !managed.has(loc)) continue; // Lieferanten-, Kunden-, Sichtorte: kein Bestand
      const p = productOf(r.product_id);
      if (!p) {
        warn(`Bestand: Produkt „${ref(r.product_id)?.name ?? '?'}“ nicht gefunden – Menge nicht übernommen`);
        continue;
      }
      if (p.type !== 'storable') {
        warn(`Bestand: „${p.name}“ ist in Kraken kein Lagerprodukt – Menge nicht übernommen`);
        continue;
      }
      const key = `${p.id}:${loc}`;
      target.set(key, (target.get(key) ?? 0) + (num(r.quantity) ?? 0)); // mehrere Lose je Platz zusammenfassen
    }
    // Was Kraken an den übernommenen Orten hat, Odoo aber nicht mehr, geht auf 0
    const current = await db
      .select({ productId: stockQuants.productId, locationId: stockQuants.locationId, quantity: stockQuants.quantity })
      .from(stockQuants)
      .where(inArray(stockQuants.locationId, [...managed]));
    const have = new Map(current.map((q) => [`${q.productId}:${q.locationId}`, Number(q.quantity)]));
    for (const key of have.keys()) if (!target.has(key)) target.set(key, 0);

    const today = new Date().toLocaleDateString('de-DE', { timeZone: 'Europe/Berlin', day: '2-digit', month: '2-digit', year: 'numeric' });
    for (const [key, raw] of target) {
      const [productId, locationId] = key.split(':').map(Number);
      let want = Math.round(raw * 1000) / 1000;
      if (want < 0) {
        const [p] = await db.select({ name: products.name }).from(products).where(eq(products.id, productId));
        warn(`Bestand: „${p?.name}“ ist in Odoo negativ (${want.toLocaleString('de-DE')}) – in Kraken mit 0 übernommen`);
        want = 0;
      }
      const now = have.get(key) ?? 0;
      const diff = Math.round((want - now) * 1000) / 1000;
      if (diff === 0) {
        stats.unchanged++;
        continue;
      }
      try {
        await db.insert(stockMoves).values({
          reference: `Übernahme aus Odoo ${today}`,
          productId,
          quantity: String(Math.abs(diff)),
          fromLocationId: diff > 0 ? inventoryLoc : locationId,
          toLocationId: diff > 0 ? locationId : inventoryLoc,
          state: 'done',
          createdBy: this.user.id,
          updatedBy: this.user.id,
        });
        if (now === 0) stats.created++;
        else stats.updated++;
      } catch (err) {
        stats.failed++;
        const pg = (err as { cause?: { message?: string } }).cause;
        this.report.errors.push({ model: 'Bestand', ref: key, name: `Produkt ${productId} an Ort ${locationId}`, message: pg?.message ?? describe(err) });
      }
    }
  }

  /** Kabelstücke aus dem Eigenmodul cable_roll – mit Restlänge; das Zuschnittprotokoll kommt als Text in die Notiz. */
  private async importCablePieces() {
    const rows = await this.read('cable.roll', [
      'name', 'product_id', 'lot_id', 'initial_length', 'remaining_length', 'location_id', 'state', 'note', 'company_id', 'active',
    ]);
    if (!rows.length) return;
    const cutRows = await this.read('cable.roll.cut.log', ['roll_id', 'date', 'length', 'reference']);
    const cutsOf = new Map<string, OdooRecord[]>();
    for (const c of cutRows) {
      const k = ref(c.roll_id)?.ref;
      if (k) cutsOf.set(k, [...(cutsOf.get(k) ?? []), c]);
    }
    const productOf = await this.productResolver();
    const def = getModel('cable_piece')!;
    const fmt = (n: number) => n.toLocaleString('de-DE', { maximumFractionDigits: 2 });
    for (const r of rows) {
      const name = str(r.name) ?? r._key;
      const p = productOf(r.product_id);
      if (!p) {
        this.fail(def, r, name, 'Kabel (Produkt) wurde nicht importiert');
        continue;
      }
      const original = num(r.initial_length) ?? 0;
      const rest = Math.min(Math.max(num(r.remaining_length) ?? 0, 0), original);
      const cuts = (cutsOf.get(r._key) ?? [])
        .sort((a, b) => String(a.date).localeCompare(String(b.date)))
        .map((c) => {
          const d = this.day(c.date);
          return `- ${d ? d.split('-').reverse().join('.') : '?'}: ${fmt(num(c.length) ?? 0)} m${str(c.reference) ? ` (${str(c.reference)})` : ''}`;
        });
      const note = [plain(r.note), cuts.length ? `Zuschnitte in Odoo:\n${cuts.join('\n')}` : null].filter(Boolean).join('\n\n') || null;
      const locationId = this.idOf(r.location_id);
      const [loc] = locationId ? await db.select({ c: stockLocations.companyId }).from(stockLocations).where(eq(stockLocations.id, locationId)) : [];
      const state = str(r.state);
      await this.upsert(
        def,
        r,
        name,
        {
          productId: p.id,
          locationId,
          lot: str(ref(r.lot_id) ? ref(r.lot_id)!.name : r.lot_id)?.slice(0, 60) ?? null,
          originalLength: original.toFixed(2),
          note,
        },
        {
          number: name.slice(0, 20),
          remainingLength: rest.toFixed(2),
          state: state === 'scrap' ? 'scrap' : state === 'empty' || rest === 0 ? 'used' : 'available',
          companyId: loc?.c ?? this.company(r.company_id, this.mainCompanyId),
        },
      );
    }
    // eigene Nummern direkt hinter der höchsten vorhandenen Nummer weiterführen (erst danach, das Anlegen zieht selbst Nummern)
    const highest = Math.max(0, ...rows.map((r) => int(/(\d+)\s*$/.exec(str(r.name) ?? '')?.[1]) ?? 0));
    const [{ used }] = await db.select({ used: sql<number>`coalesce(max(substring(number from '(\\d+)$')::int), 0)` }).from(cablePieces);
    await db
      .update(sequences)
      .set({ nextNumber: Math.max(highest, Number(used)) + 1 })
      .where(eq(sequences.code, 'cable_piece'));
  }

  /** Demodaten: alle Termine um ganze Wochen verschieben, sodass die Demo-Woche die aktuelle Woche ist. */
  private shiftDays = 0;

  setDemoAnchor(anchorMonday: string) {
    const [y, m, d] = anchorMonday.split('-').map(Number);
    const anchor = Date.UTC(y, m - 1, d);
    const now = new Date();
    const monday = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7));
    this.shiftDays = Math.round((monday - anchor) / (7 * 24 * 3600 * 1000)) * 7;
    return this;
  }

  private shift(day: string | null): string | null {
    if (!day || !this.shiftDays) return day;
    const [y, m, d] = day.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d + this.shiftDays)).toISOString().slice(0, 10);
  }

  private shiftTime(t: string | null): string | null {
    if (!t || !this.shiftDays) return t;
    // in Ortszeit verschieben, damit 7:00 auch über die Zeitumstellung hinweg 7:00 bleibt
    const d = new Date(t);
    d.setDate(d.getDate() + this.shiftDays);
    return d.toISOString();
  }

  /* ───────────── Hilfsfunktionen ───────────── */

  /** Systembenutzer "Odoo-Import" – erscheint so im Verlauf; kann sich nicht anmelden. */
  /** Eigene Felder mit „Feld beim Import“: werden mitgelesen und übernommen (Modell → Felder) */
  private customImport: (typeof customFields.$inferSelect)[] = [];

  /** Standardmodell lesen, dazu die zugeordneten eigenen Felder des Bereichs (unter r.$) */
  private async readMapped(section: string, odooModel: string, std: string[]): Promise<Mapped[]> {
    const f = sectionFields(this.mapping, section);
    const rows = await this.read(odooModel, [...std, ...Object.values(f)]);
    return rows.map((r) => Object.assign(r, { $: Object.fromEntries(Object.entries(f).map(([k, src]) => [k, (r as Record<string, unknown>)[src]])) }));
  }

  /** Studio-Modell lesen – ohne Eintrag in der Zuordnung gibt es den Bereich nicht */
  private async readStudio(section: StudioModel): Promise<Mapped[]> {
    const model = this.mapping.models[section];
    return model ? this.readMapped(section, model, []) : [];
  }

  private read(odooModel: string, fields: string[]) {
    const ours = ODOO_MODELS[odooModel];
    const extra = ours ? this.customImport.filter((f) => f.model === ours).map((f) => f.importKey!) : [];
    return this.source.read(odooModel, [...new Set([...fields, ...extra])]);
  }

  /** Werte der eigenen Felder aus dem Odoo-Datensatz, umgewandelt nach Feldtyp */
  private customValues(model: string, r: OdooRecord): Values {
    const out: Values = {};
    for (const f of this.customImport.filter((x) => x.model === model)) {
      const v = (r as Record<string, unknown>)[f.importKey!];
      if (v === undefined) continue;
      let val: unknown;
      switch (f.type) {
        case 'date':
          val = this.shift(date(v));
          break;
        case 'datetime':
          val = this.shiftTime(datetime(v));
          break;
        case 'bool':
          val = bool(v) || null;
          break;
        case 'int':
          val = int(v);
          break;
        case 'decimal':
        case 'money':
          val = num(v)?.toFixed(f.digits ?? 2) ?? null;
          break;
        case 'many2one':
          val = this.idOf(v);
          break;
        case 'text':
          val = plain(v);
          break;
        case 'selection': {
          const s = str(v);
          const hit = (f.options ?? []).find(([k, l]) => k === s || l.toLowerCase() === s?.toLowerCase());
          if (s && !hit) this.report.warnings.push(`${f.label}: Wert „${s}“ gibt es in der Auswahl nicht – leer gelassen`);
          val = hit?.[0] ?? null;
          break;
        }
        default:
          val = str(v);
      }
      out[`x_${f.code}`] = val;
    }
    return out;
  }

  private async prepare() {
    // „Feld beim Import“ aus den Einstellungen; die Zuordnungsdatei (customFields) geht vor
    const overrides = this.mapping.customFields;
    this.customImport = (await db.select().from(customFields).where(eq(customFields.active, true)))
      .map((f) => ({ ...f, importKey: overrides[`${f.model}.${f.code}`] ?? f.importKey }))
      .filter((f) => !!f.importKey);
    const unknownCustom = Object.keys(overrides).filter((k) => !this.customImport.some((f) => `${f.model}.${f.code}` === k));
    if (unknownCustom.length) this.report.warnings.push(`Zuordnung: eigene Felder ${unknownCustom.join(', ')} gibt es nicht (Vorlagenpaket installiert?) – übersprungen`);
    const [main] = await db.select().from(companies).orderBy(companies.id).limit(1);
    if (!main) throw new Error('Kein Unternehmen vorhanden – bitte zuerst die API einmal starten');
    this.mainCompanyId = main.id;
    const all = await db.select({ id: companies.id, name: companies.name }).from(companies);
    this.companyByName = new Map(all.map((c) => [c.name.toLowerCase(), c.id]));

    let [u] = await db.select().from(users).where(eq(users.login, IMPORT_LOGIN));
    if (!u) {
      [u] = await db
        .insert(users)
        .values({ login: IMPORT_LOGIN, name: 'Odoo-Import', companyId: main.id, active: false, passwordHash: null })
        .returning();
    }
    this.user = {
      id: u.id,
      name: u.name,
      login: u.login,
      companyId: main.id,
      companyIds: all.map((c) => c.id),
      permissions: new Set(['*']),
    };

    // bereits importierte Datensätze kennen (für erneute Läufe)
    const known: [PgTable, PgColumn, PgColumn][] = [
      [productCategories, productCategories.id, productCategories.odooRef],
      [partners, partners.id, partners.odooRef],
      [partnerBanks, partnerBanks.id, partnerBanks.odooRef],
      [departments, departments.id, departments.odooRef],
      [employees, employees.id, employees.odooRef],
      [products, products.id, products.odooRef],
      [vehicles, vehicles.id, vehicles.odooRef],
      [taskStages, taskStages.id, taskStages.odooRef],
      [projects, projects.id, projects.odooRef],
      [tasks, tasks.id, tasks.odooRef],
      [assignments, assignments.id, assignments.odooRef],
      [maintenanceTags, maintenanceTags.id, maintenanceTags.odooRef],
      [vehicleMaintenances, vehicleMaintenances.id, vehicleMaintenances.odooRef],
      [vehicleAccidents, vehicleAccidents.id, vehicleAccidents.odooRef],
      [inspections, inspections.id, inspections.odooRef],
      [findingStages, findingStages.id, findingStages.odooRef],
      [findings, findings.id, findings.odooRef],
      [bodyParts, bodyParts.id, bodyParts.odooRef],
      [injuryStages, injuryStages.id, injuryStages.odooRef],
      [injuries, injuries.id, injuries.odooRef],
      [healthChecks, healthChecks.id, healthChecks.odooRef],
      [stockLocations, stockLocations.id, stockLocations.odooRef],
      [cablePieces, cablePieces.id, cablePieces.odooRef],
    ];
    for (const [table, id, odooRef] of known) {
      const rows = await db.select({ id, ref: odooRef }).from(table).where(isNotNull(odooRef));
      for (const r of rows) this.ids.set(r.ref as string, r.id as number);
    }
  }

  /** Nummernkreise hinter die höchsten Nummern aus Odoo setzen, damit neue Nummern nicht kollidieren. */
  private async bumpSequences(partnerRows: OdooRecord[], empRows: Mapped[]) {
    const max = (vals: (number | null)[]) => Math.max(0, ...vals.filter((v): v is number => v !== null));
    const targets: [string, number][] = [
      ['debitor', max(partnerRows.map((r) => int(r.l10n_de_datev_identifier_customer)))],
      ['creditor', max(partnerRows.map((r) => int(r.l10n_de_datev_identifier)))],
      ['employee', max(empRows.map((r) => int(str(r.$.personnelNumber) ?? str(r.registration_number))))],
    ];
    for (const [code, highest] of targets) {
      if (highest <= 0) continue;
      await db
        .update(sequences)
        .set({ nextNumber: sql`greatest(${sequences.nextNumber}, ${highest + 1})` })
        .where(eq(sequences.code, code));
    }
    // Personalnummern im gewohnten Format weiterführen (z. B. 4-stellig "1021" statt "01021")
    const pnLengths = empRows
      .map((r) => str(r.$.personnelNumber) ?? str(r.registration_number))
      .filter((v): v is string => !!v && /^\d+$/.test(v))
      .map((v) => v.length);
    if (pnLengths.length) {
      await db.update(sequences).set({ padding: Math.max(...pnLengths) }).where(eq(sequences.code, 'employee'));
    }
  }

  private uomBySymbol = new Map<string, number>();

  private uomOf(v: unknown): number | null {
    const r = ref(v);
    if (!r) return null;
    const symbol = UOM_BY_XMLID[r.ref] ?? UOM_BY_NAME.find(([re]) => re.test(r.name ?? ''))?.[1];
    return this.idOf(v) ?? (symbol ? (this.uomBySymbol.get(symbol) ?? null) : null);
  }

  private async importUoms(rows: OdooRecord[]) {
    const ours = await db.select().from(uoms);
    const bySymbol = (this.uomBySymbol = new Map(ours.map((u) => [u.symbol, u.id])));
    this.ids.set('__uom:Stk', bySymbol.get('Stk')!);
    const stats = this.stats('uom');
    for (const r of rows) {
      const name = str(r.name) ?? '';
      const symbol = UOM_BY_XMLID[r._key] ?? UOM_BY_NAME.find(([re]) => re.test(name))?.[1] ?? name.slice(0, 10);
      if (!symbol) continue;
      let id = bySymbol.get(symbol);
      if (!id) {
        [{ id }] = await db.insert(uoms).values({ name: name.slice(0, 50), symbol }).returning({ id: uoms.id });
        bySymbol.set(symbol, id);
        stats.created++;
      } else stats.unchanged++;
      this.ids.set(r._key, id);
    }
  }

  private company(v: unknown, fallback: number | null) {
    const name = ref(v)?.name?.toLowerCase();
    if (!ref(v)) return fallback;
    return (name && this.companyByName.get(name)) || this.mainCompanyId;
  }

  private idOf(v: unknown): number | null {
    const r = ref(v);
    return r ? (this.ids.get(r.ref) ?? null) : null;
  }

  private stats(model: string) {
    return (this.report.models[model] ??= { created: 0, updated: 0, unchanged: 0, failed: 0 });
  }

  private fail(def: ModelDef, r: OdooRecord, name: string, message: string) {
    this.stats(def.name).failed++;
    this.report.errors.push({ model: def.labelPlural, ref: r._key, name, message });
  }

  /** Anlegen oder aktualisieren über den normalen Weg (Prüfung, Geschäftslogik, Verlauf). */
  private termNotes = new Set<string>();
  /** Zahlungsziel und Skonto des Kontakts; bei mehreren Fristen im Namen ein Hinweis je Bedingung */
  private termValues(v: unknown): Values {
    const t = paymentTerm(v);
    if (!t) return { paymentTermDays: null };
    if (t.note && !this.termNotes.has(t.label)) {
      this.termNotes.add(t.label);
      this.report.warnings.push(`Zahlungsbedingung „${t.label}“: ${t.note}`);
    }
    if (t.days === null && !this.termNotes.has(t.label)) {
      this.termNotes.add(t.label);
      this.report.warnings.push(`Zahlungsbedingung „${t.label}“: kein Zahlungsziel erkannt – bitte am Kontakt eintragen`);
    }
    return {
      paymentTermDays: t.days,
      skontoDays: t.skontoDays,
      skontoPercent: t.skontoPercent === null ? null : String(t.skontoPercent),
    };
  }

  /** Steuersatz des Produkts; ohne oder mit unbekannter Steuer 19 % und ein Hinweis (steuerfrei, § 13b, Ausland prüfen) */
  private productTax(r: OdooRecord): string {
    const taxes = refs(r.taxes_id);
    const rate = taxRateOf(taxes);
    if (rate) return rate;
    const what = taxes.length ? `Steuer „${taxes.map((t) => t.name || t.ref).join(', ')}“ nicht erkannt` : 'in Odoo ohne Steuer';
    this.report.warnings.push(`Produkt „${str(r.name) ?? r._key}“: ${what} – mit 19 % übernommen, bitte prüfen`);
    return '19';
  }

  private async upsert(def: ModelDef, r: OdooRecord, name: string, values: Values, system: Values = {}) {
    const stats = this.stats(def.name);
    Object.assign(values, this.customValues(def.name, r));
    // Felder, die die Quelle gar nicht liefert, nicht überschreiben
    for (const [k, v] of Object.entries(values)) if (v === undefined) delete values[k];
    try {
      const existing = this.ids.get(r._key);
      if (existing) {
        // Im ERP vergebene Nummern behalten, wenn Odoo dafür keinen Wert hat
        for (const k of AUTO_NUMBERS) if (values[k] === null) delete values[k];
        await this.records.update(def, this.user, existing, values, {
          system,
          onResult: (changed) => (changed ? stats.updated++ : stats.unchanged++),
        });
      } else {
        const rec = await this.records.create(def, this.user, values, { system: { ...system, odooRef: r._key } });
        this.ids.set(r._key, rec.id as number);
        stats.created++;
      }
    } catch (err) {
      this.fail(def, r, name, describe(err));
    }
  }

  /* ───────────── Anhänge und Notizen (Odoo-Chatter) ───────────── */

  /**
   * Dateien (ir.attachment) und Notizen/Nachrichten (mail.message) an den übernommenen Datensätzen.
   * Nur über die Odoo-API: Im CSV-Export fehlt die Zuordnung zu den Datensätzen. Erneute Läufe legen nichts doppelt an
   * (Herkunft steht in odoo_ref). Systemmeldungen ohne Text (Statuswechsel, Verfolgung) werden nicht übernommen.
   */
  private async importChatter() {
    const src = this.source;
    if (!src.readEach) {
      this.report.warnings.push('Anhänge und Notizen: nur über die Odoo-API möglich (der CSV-Export enthält keine Zuordnung zu den Datensätzen) – übersprungen');
      return;
    }
    const chatterModels: Record<string, string> = { ...CHATTER_MODELS };
    for (const [section, ours] of Object.entries(CHATTER_STUDIO)) {
      const odoo = this.mapping.models[section as StudioModel];
      if (odoo) chatterModels[odoo] = ours;
    }
    const target = (resModel: unknown, resId: unknown) => {
      const m = str(resModel);
      const ours = m ? chatterModels[m] : undefined;
      const id = ours ? this.ids.get(`${m},${int(resId)}`) : undefined;
      return ours && id ? { model: ours, id } : null;
    };
    const known = async (table: typeof attachments | typeof messages) => {
      const rows = await db.select({ ref: table.odooRef }).from(table).where(isNotNull(table.odooRef));
      return new Set(rows.map((r) => r.ref as string));
    };
    const label = (model: string) => getModel(model)?.labelPlural ?? model;
    const bump = (key: string, field: 'created' | 'unchanged' | 'failed') => {
      this.stats(key)[field]++;
    };

    // Dateien: in kleinen Paketen, jede Datei nur einmal
    const haveFiles = await known(attachments);
    const skipped = { url: 0, unknown: 0, large: 0 };
    // Erst nur die Angaben zu den Dateien (ohne Inhalt), den Inhalt je Datei erst, wenn sie gebraucht wird und nicht zu groß ist:
    // sonst liegen 20 große Dateien als Base64 gleichzeitig im Speicher, bevor die Größe geprüft werden kann
    await src.readEach(
      'ir.attachment',
      ['name', 'res_model', 'res_id', 'mimetype', 'type', 'file_size', 'create_date'],
      async (rows) => {
        for (const r of rows) {
          const t = target(r.res_model, r.res_id);
          if (!t) {
            if (str(r.res_model) && chatterModels[str(r.res_model)!] === undefined && str(r.res_model) !== 'ir.ui.view') skipped.unknown++;
            continue;
          }
          if (str(r.type) === 'url' || num(r.file_size) === 0) {
            skipped.url++;
            continue;
          }
          if (haveFiles.has(r._key)) {
            bump('attachment', 'unchanged');
            continue;
          }
          const tooLarge = () => {
            skipped.large++;
            this.report.warnings.push(`Anhang „${str(r.name) ?? r._key}“ (${label(t.model)} #${t.id}) ist größer als ${MAX_ATTACHMENT / 1024 / 1024} MB – nicht übernommen`);
          };
          const declared = num(r.file_size);
          if (declared !== null && declared > MAX_ATTACHMENT) {
            tooLarge();
            continue;
          }
          try {
            const content = src.readField ? await src.readField('ir.attachment', Number(r._key.split(',')[1]), 'datas') : null;
            if (!str(content)) {
              skipped.url++;
              continue;
            }
            const data = decodeBase64Limited(String(content), MAX_ATTACHMENT);
            if (!data) {
              tooLarge();
              continue;
            }
            await db.insert(attachments).values({
              model: t.model,
              recordId: t.id,
              name: (str(r.name) ?? 'Anhang').slice(0, 255),
              mimeType: (str(r.mimetype) ?? 'application/octet-stream').slice(0, 100),
              size: data.length,
              data,
              createdAt: datetime(r.create_date) ? new Date(datetime(r.create_date)!) : undefined,
              createdBy: this.user.id,
              odooRef: r._key,
            });
            haveFiles.add(r._key);
            bump('attachment', 'created');
          } catch (err) {
            bump('attachment', 'failed');
            this.report.errors.push({ model: 'Anhänge', ref: r._key, name: str(r.name) ?? r._key, message: describe(err) });
          }
        }
      },
      200,
    );
    if (skipped.url) this.report.warnings.push(`${skipped.url} Anhänge ohne Datei (Verweise auf Webadressen) nicht übernommen`);

    // Notizen und Nachrichten mit Text
    const haveNotes = await known(messages);
    await src.readEach('mail.message', ['model', 'res_id', 'body', 'message_type', 'author_id', 'date', 'subject'], async (rows) => {
      for (const r of rows) {
        const type = str(r.message_type);
        if (type !== 'comment' && type !== 'email') continue;
        const t = target(r.model, r.res_id);
        const text = plain(r.body);
        if (!t || !text) continue;
        if (haveNotes.has(r._key)) {
          bump('message', 'unchanged');
          continue;
        }
        try {
          const when = datetime(r.date);
          const who = str(ref(r.author_id)?.name);
          const head = [who, when ? new Date(when).toLocaleDateString('de-DE', { timeZone: 'Europe/Berlin', day: '2-digit', month: '2-digit', year: 'numeric' }) : null].filter(Boolean).join(', ');
          const subject = str(r.subject);
          const body = `${head ? `${head}: ` : ''}${subject && !text.startsWith(subject) ? `${subject} – ` : ''}${text}`.slice(0, 10_000);
          await db.insert(messages).values({
            model: t.model,
            recordId: t.id,
            body,
            createdAt: when ? new Date(when) : undefined,
            createdBy: this.user.id,
            odooRef: r._key,
          });
          haveNotes.add(r._key);
          bump('message', 'created');
        } catch (err) {
          bump('message', 'failed');
          this.report.errors.push({ model: 'Notizen', ref: r._key, name: r._key, message: describe(err) });
        }
      }
    }, 500);
  }

  /** Zweiter Durchgang für Verweise innerhalb desselben Modells. */
  private async link(def: ModelDef, r: OdooRecord, values: Values) {
    const id = this.ids.get(r._key);
    if (!id) return;
    try {
      await this.records.update(def, this.user, id, values);
    } catch (err) {
      this.fail(def, r, r._key, describe(err));
    }
  }
}

function describe(err: unknown): string {
  const resp = (err as { getResponse?: () => { message?: string; fields?: Record<string, string> } }).getResponse?.();
  if (resp) {
    const fields = resp.fields ? ` (${Object.entries(resp.fields).map(([k, v]) => `${k}: ${v}`).join(', ')})` : '';
    return `${resp.message ?? 'Fehler'}${fields}`;
  }
  if (err && typeof err === 'object' && 'issues' in err) {
    return (err as { issues: { path: unknown[]; message: string }[] }).issues
      .map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message))
      .join(', ');
  }
  const pg = (err as { cause?: { code?: string; detail?: string } }).cause;
  if (pg?.code === '23505') return `Wert bereits vergeben${pg.detail ? `: ${pg.detail}` : ''}`;
  return err instanceof Error ? err.message : String(err);
}

