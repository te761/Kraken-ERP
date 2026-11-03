/**
 * Odoo-Import für Stammdaten.
 *
 * Läuft durch dieselbe Prüfung, Geschäftslogik und Änderungshistorie wie Eingaben in der Oberfläche.
 * Jeder Datensatz merkt sich seine Odoo-Herkunft (odoo_ref): ein erneuter Lauf aktualisiert statt zu verdoppeln,
 * unveränderte Datensätze erzeugen keinen Verlaufseintrag. So können Odoo und ERP eine Zeit lang parallel laufen.
 *
 * Reihenfolge: Einheiten → Kategorien → Kontakte → Bankkonten → Abteilungen → Mitarbeiter → Produkte
 *   → Fahrzeuge → Aufgabenphasen → Projekte → Aufgaben → Einsatzplanung.
 * Verweise auf Datensätze desselben Typs (übergeordneter Kontakt, Vorgesetzte) werden sofort gesetzt, wenn das Ziel
 * schon importiert ist (in Odoo der Normalfall), sonst in einem zweiten Durchgang – so bleibt der Verlauf sauber.
 */
import { eq, isNotNull, sql } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import { db } from '../db/client';
import {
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
} from '../db/schema';
import { ModelDef, UserContext } from '../core/model';
import { RecordsService } from '../core/records.service';
import { getModel } from '../core/registry';
import { OdooRecord, Ref, Source } from './source';

export interface ImportReport {
  source: string;
  startedAt: string;
  finishedAt?: string;
  models: Record<string, { created: number; updated: number; unchanged: number; failed: number }>;
  errors: { model: string; ref: string; name: string; message: string }[];
}

type Values = Record<string, unknown>;

/* ───────────── kleine Umwandler, tolerant für API (Zahlen/Booleans) und CSV (Text) ───────────── */

const str = (v: unknown) => (v === null || v === undefined || v === false ? null : String(v).trim() || null);
const bool = (v: unknown) => v === true || v === 'True' || v === 'true' || v === '1' || v === 1;
const num = (v: unknown) => {
  const s = str(v);
  if (s === null) return null;
  const n = Number(s.replace(',', '.'));
  return Number.isFinite(n) ? n : null;
};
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
const refs = (v: unknown) => (Array.isArray(v) ? (v as Ref[]) : []);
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

/** "30 Tage netto" → 30, "Sofort zahlbar" → 0. */
function paymentDays(v: unknown): number | null {
  const r = ref(v);
  if (!r) return null;
  const text = `${r.name ?? ''} ${r.ref}`;
  if (/sofort|immediate/i.test(text)) return 0;
  const m = /(\d{1,3})\s*(tage|days)/i.exec(text) ?? /(\d{1,3})/.exec(r.name ?? '');
  return m ? Number(m[1]) : null;
}

/** "19% USt" bzw. "account.1_tax_ust_19_skr03" → "19". */
function taxRate(v: unknown): string | null {
  for (const t of refs(v)) {
    const m = /(\d{1,2})\s*%/.exec(t.name ?? '') ?? /_(19|7|0)(?:_|$)/.exec(t.ref);
    if (m && ['19', '7', '0'].includes(m[1])) return m[1];
  }
  return null;
}

/** "Mehmet Ali Yilmaz" → Vorname "Mehmet Ali", Nachname "Yilmaz". */
function splitName(full: string): [string | null, string] {
  const parts = full.trim().split(/\s+/);
  if (parts.length === 1) return [null, parts[0]];
  return [parts.slice(0, -1).join(' '), parts[parts.length - 1]];
}

/* ───────────── Import ───────────── */

export class OdooImport {
  private readonly records = new RecordsService();
  private readonly ids = new Map<string, number>(); // Odoo-ref → unsere ID
  private user!: UserContext;
  private mainCompanyId!: number;
  private companyByName = new Map<string, number>();
  readonly report: ImportReport;

  constructor(private readonly source: Source) {
    this.report = { source: source.label, startedAt: new Date().toISOString(), models: {}, errors: [] };
  }

  async run(): Promise<ImportReport> {
    await this.prepare();

    const banks = new Map(
      (await this.source.read('res.bank', ['name', 'bic'])).map((b) => [b._key, { name: str(b.name), bic: str(b.bic) }]),
    );
    const [uomRows, categRows, partnerRows, bankRows, deptRows, empRows, productRows] = [
      await this.source.read('uom.uom', ['name']),
      await this.source.read('product.category', ['name', 'parent_id']),
      await this.source.read('res.partner', [
        'name', 'is_company', 'parent_id', 'type', 'function', 'ref', 'street', 'street2', 'zip', 'city', 'country_id',
        'email', 'phone', 'mobile', 'website', 'vat', 'customer_rank', 'supplier_rank', 'l10n_de_datev_identifier',
        'l10n_de_datev_identifier_customer', 'property_payment_term_id', 'comment', 'company_id', 'active',
      ]),
      await this.source.read('res.partner.bank', ['acc_number', 'acc_holder_name', 'partner_id', 'bank_id', 'active']),
      await this.source.read('hr.department', ['name', 'parent_id', 'manager_id', 'company_id', 'active']),
      await this.source.read('hr.employee', [
        'name', 'job_title', 'department_id', 'parent_id', 'work_email', 'work_phone', 'mobile_phone',
        'x_studio_personnel_number', 'registration_number', 'private_street', 'private_street_name',
        'private_street_number', 'private_zip', 'private_city', 'birthday', 'x_studio_entry_date',
        'x_studio_first_entry_date', 'first_contract_date', 'departure_date', 'employee_type', 'x_studio_weekly_hours',
        'notes', 'company_id', 'user_id', 'active',
      ]),
      await this.source.read('product.template', [
        'name', 'default_code', 'barcode', 'type', 'is_storable', 'categ_id', 'uom_id', 'list_price', 'standard_price',
        'taxes_id', 'sale_ok', 'purchase_ok', 'description_sale', 'company_id', 'active',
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
        paymentTermDays: paymentDays(r.property_payment_term_id),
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
      const hours = num(r.x_studio_weekly_hours);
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
        personnelNumber: str(r.x_studio_personnel_number) ?? str(r.registration_number),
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
        entryDate: date(r.x_studio_entry_date) ?? date(r.x_studio_first_entry_date) ?? date(r.first_contract_date),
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
        taxRate: taxRate(r.taxes_id) ?? '19',
        canBeSold: r.sale_ok === undefined ? true : bool(r.sale_ok),
        canBePurchased: r.purchase_ok === undefined ? true : bool(r.purchase_ok),
        description: plain(r.description_sale),
        companyId: this.company(r.company_id, null),
        active: r.active === undefined ? true : bool(r.active),
      });
    }

    await this.importProjects(empRows);

    this.report.finishedAt = new Date().toISOString();
    return this.report;
  }

  /* ───────────── Projekte, Aufgaben, Fahrzeuge, Einsatzplanung ───────────── */

  private async importProjects(empRows: OdooRecord[]) {
    // Odoo ordnet Aufgaben Benutzern zu, die Plantafel Mitarbeitern: Benutzer → Mitarbeiter
    const employeeByUser = new Map<string, number>();
    for (const e of empRows) {
      const u = ref(e.user_id);
      const id = this.ids.get(e._key);
      if (u && id) employeeByUser.set(u.ref, id);
    }

    const vehicleRows = await this.source.read('fleet.vehicle', ['name', 'license_plate', 'model_id', 'category_id', 'company_id', 'active']);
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

    const stageRows = await this.source.read('project.task.type', ['name', 'sequence', 'fold', 'active']);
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

    const projectRows = await this.source.read('project.project', [
      'name', 'partner_id', 'date_start', 'date', 'stage_id', 'x_studio_digital_measurements', 'description', 'company_id', 'active',
    ]);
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
        digitalMeasurements: bool(r.x_studio_digital_measurements),
        description: plain(r.description),
        companyId: this.company(r.company_id, null),
        active: r.active === undefined ? true : bool(r.active),
      });
    }

    const taskRows = await this.source.read('project.task', [
      'name', 'project_id', 'stage_id', 'parent_id', 'partner_id', 'user_ids', 'priority', 'date_deadline',
      'planned_date_begin', 'date_end', 'allocated_hours', 'description', 'sequence', 'company_id', 'active',
      'x_studio_grid_operator', 'x_studio_voucher_number', 'x_studio_object_ref', 'x_studio_region', 'x_studio_coordinates',
      'x_studio_connection_commitment_until', 'x_studio_offer_sent_on', 'x_studio_offer_accepted_on',
      'x_studio_nvp_requested_on', 'x_studio_nvp_approved', 'x_studio_nvp_rejected', 'x_studio_visit_minutes',
      'x_studio_arrival_window_hours', 'x_studio_department',
    ]);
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
        gridOperator: str(r.x_studio_grid_operator),
        voucherNumber: str(r.x_studio_voucher_number),
        objectId: str(r.x_studio_object_ref),
        region: str(r.x_studio_region),
        coordinates: str(r.x_studio_coordinates),
        connectionCommitmentUntil: this.shift(date(r.x_studio_connection_commitment_until)),
        offerSentAt: this.shift(date(r.x_studio_offer_sent_on)),
        offerAcceptedAt: this.shift(date(r.x_studio_offer_accepted_on)),
        nvpRequestedAt: this.shift(date(r.x_studio_nvp_requested_on)),
        nvpStatus: bool(r.x_studio_nvp_rejected)
          ? 'rejected'
          : bool(r.x_studio_nvp_approved)
            ? 'approved'
            : date(r.x_studio_nvp_requested_on)
              ? 'requested'
              : null,
        visitMinutes: int(r.x_studio_visit_minutes),
        arrivalWindowHours: int(r.x_studio_arrival_window_hours),
        departmentId: this.idOf(r.x_studio_department),
        companyId: this.company(r.company_id, this.mainCompanyId),
        active: r.active === undefined ? true : bool(r.active),
      });
    }
    for (const r of taskRows) await this.link(task, r, { parentId: this.idOf(r.parent_id) });

    // Einsatzplanung (Studio-Objekt x_assignment)
    const slotRows = await this.source.read('x_assignment', [
      'x_name', 'x_studio_employee', 'x_studio_project', 'x_studio_vehicle', 'x_studio_date',
      'x_studio_date_start', 'x_studio_date_stop', 'x_studio_slot_label', 'x_active',
    ]);
    const assignment = getModel('assignment')!;
    for (const r of slotRows) {
      const employeeId = this.idOf(r.x_studio_employee);
      const name = str(r.x_studio_slot_label) ?? str(r.x_name) ?? r._key;
      if (!employeeId) {
        this.fail(assignment, r, name, 'Mitarbeiter fehlt oder wurde nicht importiert');
        continue;
      }
      // Nur Datum gepflegt → ganzer Arbeitstag
      let start = datetime(r.x_studio_date_start);
      let end = datetime(r.x_studio_date_stop);
      const day = date(r.x_studio_date);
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
        projectId: this.idOf(r.x_studio_project),
        vehicleId: this.idOf(r.x_studio_vehicle),
        start: this.shiftTime(start),
        end: this.shiftTime(end),
        // kein Label in Odoo → das ERP nimmt die Projekt-Kurzbezeichnung; bei erneutem Lauf nicht wieder leeren
        label: str(r.x_studio_slot_label) ?? undefined,
        note: str(r.x_name),
        active: r.x_active === undefined ? true : bool(r.x_active),
      });
    }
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
  private async prepare() {
    const [main] = await db.select().from(companies).orderBy(companies.id).limit(1);
    if (!main) throw new Error('Kein Unternehmen vorhanden – bitte zuerst die API einmal starten');
    this.mainCompanyId = main.id;
    const all = await db.select({ id: companies.id, name: companies.name }).from(companies);
    this.companyByName = new Map(all.map((c) => [c.name.toLowerCase(), c.id]));

    let [u] = await db.select().from(users).where(eq(users.login, 'odoo-import@system.local'));
    if (!u) {
      [u] = await db
        .insert(users)
        .values({ login: 'odoo-import@system.local', name: 'Odoo-Import', companyId: main.id, active: false, passwordHash: null })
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
    ];
    for (const [table, id, odooRef] of known) {
      const rows = await db.select({ id, ref: odooRef }).from(table).where(isNotNull(odooRef));
      for (const r of rows) this.ids.set(r.ref as string, r.id as number);
    }
  }

  /** Nummernkreise hinter die höchsten Nummern aus Odoo setzen, damit neue Nummern nicht kollidieren. */
  private async bumpSequences(partnerRows: OdooRecord[], empRows: OdooRecord[]) {
    const max = (vals: (number | null)[]) => Math.max(0, ...vals.filter((v): v is number => v !== null));
    const targets: [string, number][] = [
      ['debitor', max(partnerRows.map((r) => int(r.l10n_de_datev_identifier_customer)))],
      ['creditor', max(partnerRows.map((r) => int(r.l10n_de_datev_identifier)))],
      ['employee', max(empRows.map((r) => int(str(r.x_studio_personnel_number) ?? str(r.registration_number))))],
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
      .map((r) => str(r.x_studio_personnel_number) ?? str(r.registration_number))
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
  private async upsert(def: ModelDef, r: OdooRecord, name: string, values: Values) {
    const stats = this.stats(def.name);
    // Felder, die die Quelle gar nicht liefert, nicht überschreiben
    for (const [k, v] of Object.entries(values)) if (v === undefined) delete values[k];
    try {
      const existing = this.ids.get(r._key);
      if (existing) {
        // Im ERP vergebene Nummern behalten, wenn Odoo dafür keinen Wert hat
        for (const k of AUTO_NUMBERS) if (values[k] === null) delete values[k];
        await this.records.update(def, this.user, existing, values, {
          onResult: (changed) => (changed ? stats.updated++ : stats.unchanged++),
        });
      } else {
        const rec = await this.records.create(def, this.user, values, { system: { odooRef: r._key } });
        this.ids.set(r._key, rec.id as number);
        stats.created++;
      }
    } catch (err) {
      this.fail(def, r, name, describe(err));
    }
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

