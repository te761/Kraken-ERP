/**
 * Sicherheiten und Steuerabzug bei Bauleistungen:
 *  - Sicherheitseinbehalt an Rechnungen und Eingangsrechnungen (Aktionen freigeben, durch Bürgschaft ablösen, verlängern),
 *  - Bürgschaften (von uns gestellt bzw. vom Nachunternehmer erhalten),
 *  - Freistellungsbescheinigungen der Nachunternehmer (§ 48b EStG),
 *  - Anmeldungen des Steuerabzugs je Leistendem und Monat (§ 48a EStG) mit Abrechnungsbeleg für den Leistenden.
 * Beträge, Fristen und Statuswechsel prüft die Datenbank (Migration 0166).
 */
import { eq, sql } from 'drizzle-orm';
import type { Content } from 'pdfmake/interfaces';
import type { Tx } from '../db/client';
import { ActionDef, defineModel, Options } from '../core/model';
import { UserError } from '../core/errors';
import { formatDate, GREY, mm, money } from '../core/pdf';
import { constructionTaxReturns, guarantees, partners, taxExemptions } from '../db/schema';
import { today } from '../billing/payments';

export const SECURITIES_MODULE = 'securities';

const num = (v: unknown) => Number(v ?? 0) || 0;
const eur = (v: unknown) => money.format(num(v));
const isDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const amountOf = (v: unknown) => (v === null || v === undefined || String(v).trim() === '' ? null : Number(String(v).replace(',', '.')));
/** „Finanzamt Essen-Süd“ – auch wenn am Kontakt nur „Essen-Süd“ steht */
const office = (v: unknown) => {
  const t = typeof v === 'string' ? v.trim() : '';
  return !t ? 'zuständigen Finanzamt' : /^finanzamt\b/i.test(t) ? t : `Finanzamt ${t}`;
};
const monthOf = (iso: unknown) => (typeof iso === 'string' ? `${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '');

export const GUARANTEE_DIRECTIONS: Options = [
  ['given', 'Von uns gestellt'],
  ['received', 'Vom Lieferanten erhalten'],
];

export const GUARANTEE_KINDS: Options = [
  ['performance', 'Vertragserfüllung'],
  ['warranty', 'Mängelansprüche (Gewährleistung)'],
  ['advance', 'Vorauszahlung/Abschlag'],
  ['payment', 'Zahlung (§ 650f BGB)'],
];

const GUARANTEE_STATES: Options = [
  ['active', 'Aktiv'],
  ['returned', 'Zurückgegeben'],
  ['claimed', 'In Anspruch genommen'],
];

const RETURN_STATES: Options = [
  ['open', 'Offen'],
  ['filed', 'Angemeldet'],
  ['paid', 'Bezahlt'],
];

/**
 * Aktionen zum Sicherheitseinbehalt an Rechnung (`invoice`, Kunde behält ein) und Eingangsrechnung (`vendor_bill`, wir behalten
 * ein). Sichtbar, solange der Einbehalt läuft; ob einer gebucht ist, prüft run() (Prozentsatz gesetzt, Betrag > 0).
 */
export function retentionActions(model: 'invoice' | 'vendor_bill'): ActionDef[] {
  const sales = model === 'invoice';
  const visibleIf = { state: sales ? ['posted', 'paid'] : ['approved', 'paid'], retentionPercent: { not: null }, retentionReleasedOn: null };
  const requireRetention = (record: Record<string, unknown>) => {
    if (num(record.retentionAmount) <= 0) throw new UserError(`${sales ? 'Die Rechnung' : 'Die Eingangsrechnung'} hat keinen Sicherheitseinbehalt`, 409);
  };
  return [
    {
      key: 'releaseRetention',
      label: 'Einbehalt freigeben',
      visibleIf,
      input: {
        releasedOn: {
          label: 'Freigegeben am',
          type: 'date',
          required: true,
          help: sales
            ? 'Ab diesem Tag ist der Einbehalt fällig: Mahnung, Lastschrift und offene Posten rechnen ihn mit'
            : 'Ab diesem Tag wird der Einbehalt überwiesen (Zahlungslauf oder „Zahlung erfassen“)',
        },
        note: { label: 'Bemerkung', type: 'char', maxLength: 300, help: 'z. B. „Gewährleistung abgelaufen, keine Mängel“' },
      },
      defaults: () => ({ releasedOn: today() }),
      async run(record, input, ctx) {
        requireRetention(record);
        if (!isDate(input.releasedOn)) throw new UserError('Bitte das Datum angeben', 400, { releasedOn: 'Pflicht' });
        const held = num(record.retentionHeld);
        await ctx.set({ retentionReleasedOn: input.releasedOn });
        const note = typeof input.note === 'string' && input.note.trim() ? ` – ${input.note.trim()}` : '';
        await ctx.note(`Sicherheitseinbehalt ${eur(held)} freigegeben zum ${formatDate(input.releasedOn)}${note}.`);
        if (held <= 0) return 'Einbehalt freigegeben – er war schon ausgeglichen';
        return sales ? `Einbehalt ${eur(held)} freigegeben – jetzt fällig` : `Einbehalt ${eur(held)} freigegeben – kann jetzt überwiesen werden`;
      },
    },
    {
      key: 'guaranteeRetention',
      label: 'Durch Bürgschaft ablösen',
      module: SECURITIES_MODULE,
      requires: 'guarantee.create',
      visibleIf,
      input: {
        guaranteeId: {
          label: 'Bürgschaft',
          type: 'many2one',
          relation: 'guarantee',
          domain: { partnerId: 'partnerId', direction: sales ? '=given' : '=received', state: '=active' },
          help: 'Leer = neue Bürgschaft anlegen',
        },
        guarantor: { label: sales ? 'Bürge (unsere Bank oder Versicherung)' : 'Bürge (Bank oder Versicherung des Lieferanten)', type: 'char', maxLength: 200, showIf: { guaranteeId: false } },
        guarantorRef: { label: 'Nummer der Bürgschaft', type: 'char', maxLength: 100, showIf: { guaranteeId: false } },
        amount: { label: 'Betrag der Bürgschaft', type: 'money', showIf: { guaranteeId: false }, help: 'Mindestens der Einbehalt' },
        issuedOn: { label: 'Ausgestellt am', type: 'date', showIf: { guaranteeId: false } },
        expiresOn: { label: 'Befristet bis', type: 'date', showIf: { guaranteeId: false }, help: 'Leer = unbefristet' },
        releasedOn: { label: 'Abgelöst am', type: 'date', required: true, help: sales ? 'Ab dann ist der Einbehalt fällig' : 'Ab dann wird der Einbehalt überwiesen' },
      },
      defaults: (record) => ({ amount: num(record.retentionHeld).toFixed(2), issuedOn: today(), releasedOn: today() }),
      async run(record, input, ctx) {
        requireRetention(record);
        if (!isDate(input.releasedOn)) throw new UserError('Bitte das Datum angeben', 400, { releasedOn: 'Pflicht' });
        const held = num(record.retentionHeld);
        const direction = sales ? 'given' : 'received';
        let g: typeof guarantees.$inferSelect;
        if (typeof input.guaranteeId === 'number') {
          [g] = await ctx.tx.select().from(guarantees).where(eq(guarantees.id, input.guaranteeId));
          if (!g) throw new UserError('Bürgschaft nicht gefunden', 404);
          if (g.partnerId !== record.partnerId || g.direction !== direction) {
            throw new UserError(`Die Bürgschaft ${g.number} gehört nicht zu diesem ${sales ? 'Kunden' : 'Lieferanten'}`, 400, { guaranteeId: 'Anderer Kontakt' });
          }
          if (g.state !== 'active') throw new UserError(`Die Bürgschaft ${g.number} ist nicht mehr aktiv`, 409, { guaranteeId: 'Nicht aktiv' });
        } else {
          const amount = amountOf(input.amount) ?? held;
          if (!Number.isFinite(amount) || amount <= 0) throw new UserError('Bitte den Betrag der Bürgschaft angeben', 400, { amount: 'Pflicht' });
          const guarantor = typeof input.guarantor === 'string' ? input.guarantor.trim() : '';
          if (!guarantor) throw new UserError('Bitte den Bürgen angeben (Bank oder Versicherung)', 400, { guarantor: 'Pflicht' });
          [g] = await ctx.tx
            .insert(guarantees)
            .values({
              number: await ctx.nextSequence('guarantee'),
              direction,
              kind: 'warranty',
              partnerId: record.partnerId as number,
              guarantor,
              guarantorRef: typeof input.guarantorRef === 'string' && input.guarantorRef.trim() ? input.guarantorRef.trim() : null,
              amount: amount.toFixed(2),
              issuedOn: isDate(input.issuedOn) ? input.issuedOn : null,
              expiresOn: isDate(input.expiresOn) ? input.expiresOn : null,
              returnDue: (record.retentionUntil as string | null) ?? null,
              projectId: (record.projectId as number | null) ?? null,
              saleOrderId: sales ? ((record.orderId as number | null) ?? null) : null,
              purchaseOrderId: sales ? null : ((record.purchaseOrderId as number | null) ?? null),
              notes: `Löst den Sicherheitseinbehalt der ${sales ? 'Rechnung' : 'Eingangsrechnung'} ${record.number ?? ''} ab.`,
              companyId: (record.companyId as number | null) ?? null,
              createdBy: ctx.user.id,
              updatedBy: ctx.user.id,
            })
            .returning();
        }
        if (num(g.amount) + 0.005 < held) {
          throw new UserError(`Die Bürgschaft über ${eur(g.amount)} deckt den Einbehalt von ${eur(held)} nicht`, 400, { [typeof input.guaranteeId === 'number' ? 'guaranteeId' : 'amount']: 'Zu niedrig' });
        }
        await ctx.set({ retentionGuaranteeId: g.id, retentionReleasedOn: input.releasedOn });
        await ctx.note(`Sicherheitseinbehalt ${eur(held)} durch Bürgschaft ${g.number} (${eur(g.amount)}${g.guarantor ? `, ${g.guarantor}` : ''}) abgelöst zum ${formatDate(input.releasedOn)}.`);
        return { message: `Einbehalt durch Bürgschaft ${g.number} abgelöst – ${eur(held)} ${sales ? 'jetzt fällig' : 'kann überwiesen werden'}` };
      },
    },
    {
      key: 'retentionUntil',
      label: 'Einbehalt verlängern',
      visibleIf,
      input: {
        retentionUntil: { label: 'Einbehalt bis', type: 'date', required: true, help: 'z. B. nach einer Mängelrüge (Hemmung der Verjährung)' },
      },
      defaults: (record) => ({ retentionUntil: record.retentionUntil ?? null }),
      async run(record, input, ctx) {
        requireRetention(record);
        if (!isDate(input.retentionUntil)) throw new UserError('Bitte das Datum angeben', 400, { retentionUntil: 'Pflicht' });
        const before = record.retentionUntil as string | null;
        await ctx.set({ retentionUntil: input.retentionUntil });
        await ctx.note(`Sicherheitseinbehalt läuft jetzt bis ${formatDate(input.retentionUntil)}${before ? ` (bisher ${formatDate(before)})` : ''}.`);
        return `Einbehalt läuft bis ${formatDate(input.retentionUntil)}`;
      },
    },
  ];
}

export const guaranteeModel = defineModel({
  name: 'guarantee',
  label: 'Bürgschaft',
  labelPlural: 'Bürgschaften',
  app: 'Faktura',
  icon: 'shield',
  table: guarantees,
  displayField: 'number',
  order: '-id',
  companyField: 'companyId',
  readonlyIf: { state: ['returned', 'claimed'] },
  calendar: {
    start: 'returnDue',
    title: ['number', 'partnerId'],
    color: 'partnerId',
    filter: 'partnerId',
    warn: { field: 'state', values: ['active'], overdue: true, label: 'Rückgabe fällig' },
    muted: { field: 'state', values: ['returned', 'claimed'] },
  },
  groups: [
    { key: 'main', label: 'Bürgschaft' },
    { key: 'refs', label: 'Bezüge' },
    { key: 'retention', label: 'Abgelöste Einbehalte' },
  ],
  fields: {
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    direction: { label: 'Richtung', type: 'selection', options: GUARANTEE_DIRECTIONS, required: true, list: true, group: 'main' },
    kind: { label: 'Art', type: 'selection', options: GUARANTEE_KINDS, required: true, list: true, group: 'main' },
    partnerId: { label: 'Kunde bzw. Lieferant', type: 'many2one', relation: 'partner', required: true, list: true, group: 'main' },
    guarantor: { label: 'Bürge (Bank oder Versicherung)', type: 'char', maxLength: 200, list: true, search: true, group: 'main' },
    guarantorRef: { label: 'Nummer beim Bürgen', type: 'char', maxLength: 100, search: true, group: 'main' },
    amount: { label: 'Betrag', type: 'money', required: true, list: true, group: 'main' },
    issuedOn: { label: 'Ausgestellt am', type: 'date', group: 'main' },
    expiresOn: { label: 'Befristet bis', type: 'date', group: 'main', help: 'Leer = unbefristet' },
    returnDue: { label: 'Rückgabe fällig ab', type: 'date', list: true, group: 'main', help: 'z. B. Ende der Gewährleistung – die Erinnerung kommt 30 Tage vorher' },
    state: { label: 'Status', type: 'selection', options: GUARANTEE_STATES, readonly: true, list: true, group: 'main' },
    returnedOn: { label: 'Zurückgegeben am', type: 'date', readonly: true, group: 'main', showIf: { state: 'returned' } },
    feePercent: { label: 'Avalprovision (% im Jahr)', type: 'decimal', digits: 3, group: 'main', showIf: { direction: 'given' }, help: 'Was die Bank für die Bürgschaft berechnet – läuft bis zur Rückgabe' },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', group: 'refs' },
    saleOrderId: { label: 'Auftrag', type: 'many2one', relation: 'sale_order', group: 'refs', showIf: { direction: 'given' }, domain: { partnerId: 'partnerId' } },
    purchaseOrderId: { label: 'Bestellung', type: 'many2one', relation: 'purchase_order', group: 'refs', showIf: { direction: 'received' }, domain: { partnerId: 'partnerId' } },
    notes: { label: 'Notizen', type: 'text', group: 'refs' },
    invoiceIds: { label: 'Rechnungen', type: 'one2many', relation: 'invoice', inverse: 'retentionGuaranteeId', readonly: true, group: 'retention', showIf: { direction: 'given' } },
    vendorBillIds: { label: 'Eingangsrechnungen', type: 'one2many', relation: 'vendor_bill', inverse: 'retentionGuaranteeId', readonly: true, group: 'retention', showIf: { direction: 'received' } },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
  },
  actions: [
    {
      key: 'returned',
      label: 'Rückgabe erfassen',
      primary: true,
      visibleIf: { state: 'active' },
      input: {
        returnedOn: { label: 'Zurückgegeben am', type: 'date', required: true, help: 'Gestellte Bürgschaft: Urkunde zurückerhalten (der Bank melden, die Avalprovision endet); erhaltene: an den Lieferanten zurückgeschickt' },
      },
      defaults: () => ({ returnedOn: today() }),
      async run(record, input, ctx) {
        if (!isDate(input.returnedOn)) throw new UserError('Bitte das Datum angeben', 400, { returnedOn: 'Pflicht' });
        await ctx.set({ state: 'returned', returnedOn: input.returnedOn });
        await ctx.note(`Zurückgegeben am ${formatDate(input.returnedOn)}.`);
        return record.direction === 'given' ? 'Rückgabe erfasst – bitte der Bank melden, damit die Avalprovision endet' : 'Rückgabe an den Lieferanten erfasst';
      },
    },
    {
      key: 'claim',
      label: 'In Anspruch genommen',
      visibleIf: { state: 'active' },
      confirm: 'Die Bürgschaft als in Anspruch genommen markieren?',
      input: { note: { label: 'Bemerkung', type: 'char', maxLength: 300, help: 'z. B. Mangel, Betrag, Schreiben an den Bürgen' } },
      async run(_record, input, ctx) {
        await ctx.set({ state: 'claimed' });
        await ctx.note(`In Anspruch genommen${typeof input.note === 'string' && input.note.trim() ? `: ${input.note.trim()}` : ''}.`);
        return 'Als in Anspruch genommen markiert';
      },
    },
    {
      key: 'reactivate',
      label: 'Wieder aktiv',
      visibleIf: { state: ['returned', 'claimed'] },
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'active' });
        await ctx.note('Wieder aktiv gesetzt.');
        return 'Wieder aktiv';
      },
    },
  ],
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('guarantee');
    },
  },
});

export const taxExemptionModel = defineModel({
  name: 'tax_exemption',
  label: 'Freistellungsbescheinigung',
  labelPlural: 'Freistellungsbescheinigungen',
  app: 'Einkauf',
  icon: 'file-signature',
  table: taxExemptions,
  displayField: 'number',
  order: '-validUntil',
  // sichtbar wie der Lieferant (Kontakte eines Unternehmens oder gemeinsame)
  companyVia: 'partnerId',
  fields: {
    partnerId: { label: 'Lieferant', type: 'many2one', relation: 'partner', required: true, list: true },
    number: { label: 'Nummer der Bescheinigung', type: 'char', maxLength: 50, required: true, list: true, search: true },
    taxOffice: { label: 'Ausstellendes Finanzamt', type: 'char', maxLength: 100, list: true },
    validFrom: { label: 'Gültig ab', type: 'date', required: true, list: true },
    validUntil: { label: 'Gültig bis', type: 'date', required: true, list: true, help: 'Höchstens drei Jahre; die Erinnerung kommt 30 Tage vorher' },
    purchaseOrderId: { label: 'Nur für Bestellung', type: 'many2one', relation: 'purchase_order', domain: { partnerId: 'partnerId' }, help: 'Leer = allgemein für alle Aufträge an diesen Lieferanten' },
    checkedOn: { label: 'Geprüft am', type: 'date', list: true, help: 'Gültigkeit beim Bundeszentralamt für Steuern abgefragt (eine Abfrage im Internet ist möglich) – das schützt vor der Haftung' },
    notes: { label: 'Notizen', type: 'text' },
  },
});

/** Abrechnungsbeleg für den Leistenden (§ 48a Abs. 2 EStG): je Zahlung Rechnung, Rechnungsdatum, Zahltag, Abzug; Finanzamt */
async function returnPayments(tx: Tx, r: Record<string, unknown>) {
  return (
    await tx.execute(sql`
      SELECT b.number, b.vendor_ref, b.invoice_date, b.amount_total::float8 AS total, p.date, p.amount::float8 AS amount,
             p.tax_withheld::float8 AS tax, p.reversal_of_id IS NOT NULL AS reversal
      FROM vendor_bill_payments p
      JOIN vendor_bills b ON b.id = p.bill_id
      LEFT JOIN vendor_bill_payments o ON o.id = p.reversal_of_id
      WHERE p.tax_withheld <> 0 AND b.partner_id = ${r.partnerId as number}
        AND p.company_id IS NOT DISTINCT FROM ${(r.companyId as number | null) ?? null}::int
        AND date_trunc('month', coalesce(o.date, p.date))::date = ${r.period as string}::date
      ORDER BY p.date, p.id`)
  ).rows as { number: string; vendor_ref: string | null; invoice_date: string | null; total: number; date: string; amount: number; tax: number; reversal: boolean }[];
}

export const constructionTaxReturnModel = defineModel({
  name: 'construction_tax_return',
  madeByFlow: true,
  label: 'Anmeldung Bauabzugsteuer',
  labelPlural: 'Anmeldungen Bauabzugsteuer',
  app: 'Einkauf',
  icon: 'bank',
  table: constructionTaxReturns,
  displayField: 'name',
  order: '-period',
  companyField: 'companyId',
  calendar: {
    start: 'dueDate',
    title: ['name'],
    color: 'partnerId',
    filter: 'partnerId',
    warn: { field: 'state', values: ['open'], overdue: true, label: 'überfällig' },
    muted: { field: 'state', values: ['paid'] },
  },
  fields: {
    name: { label: 'Anmeldung', type: 'char', readonly: true, list: true, search: true },
    partnerId: { label: 'Leistender (Lieferant)', type: 'many2one', relation: 'partner', readonly: true, list: true },
    period: { label: 'Monat', type: 'date', readonly: true, help: 'Anmeldezeitraum = Monat der Zahlungen' },
    taxOffice: { label: 'Finanzamt des Leistenden', type: 'char', readonly: true, list: true, help: 'Aus dem Kontakt des Lieferanten – dort wird angemeldet und gezahlt' },
    partnerTaxNumber: { label: 'Steuernummer des Leistenden', type: 'char', readonly: true },
    gross: { label: 'Gegenleistung (brutto)', type: 'money', readonly: true, list: true, help: 'Gezahlt samt Steuerabzug, ohne Skonto' },
    amount: { label: 'Abzugsbetrag (15 %)', type: 'money', readonly: true, list: true },
    paymentCount: { label: 'Zahlungen', type: 'int', readonly: true },
    dueDate: { label: 'Anmelden und zahlen bis', type: 'date', readonly: true, list: true, help: '10. des Folgemonats (ELSTER, Vordruck „Anmeldung über den Steuerabzug bei Bauleistungen“)' },
    state: { label: 'Status', type: 'selection', options: RETURN_STATES, readonly: true, list: true },
    filedOn: { label: 'Angemeldet am', type: 'date', readonly: true },
    paidOn: { label: 'Bezahlt am', type: 'date', readonly: true },
    corrected: { label: 'Berichtigung nötig', type: 'bool', readonly: true, list: true, help: 'Nach der Anmeldung haben sich Zahlungen geändert – berichtigte Anmeldung abgeben' },
    notes: { label: 'Notizen', type: 'text' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true },
  },
  actions: [
    {
      key: 'file',
      label: 'Angemeldet',
      primary: true,
      visibleIf: { state: 'open' },
      input: { filedOn: { label: 'Angemeldet am', type: 'date', required: true, help: 'Tag der Übermittlung über ELSTER' } },
      defaults: () => ({ filedOn: today() }),
      async run(record, input, ctx) {
        if (!isDate(input.filedOn)) throw new UserError('Bitte das Datum angeben', 400, { filedOn: 'Pflicht' });
        await ctx.set({ state: 'filed', filedOn: input.filedOn });
        await ctx.note(`Angemeldet am ${formatDate(input.filedOn)} beim ${office(record.taxOffice)}: ${eur(record.amount)}.`);
        return `Als angemeldet vermerkt – ${eur(record.amount)} bis ${formatDate(record.dueDate)} an das ${office(record.taxOffice)} zahlen; Abrechnungsbeleg für den Lieferanten unter „PDF“`;
      },
    },
    {
      key: 'pay',
      label: 'Bezahlt',
      primary: true,
      visibleIf: { state: 'filed', corrected: false },
      input: { paidOn: { label: 'Bezahlt am', type: 'date', required: true } },
      defaults: () => ({ paidOn: today() }),
      async run(record, input, ctx) {
        if (!isDate(input.paidOn)) throw new UserError('Bitte das Datum angeben', 400, { paidOn: 'Pflicht' });
        await ctx.set({ state: 'paid', paidOn: input.paidOn });
        await ctx.note(`${eur(record.amount)} an das Finanzamt gezahlt am ${formatDate(input.paidOn)}.`);
        return 'Als bezahlt vermerkt';
      },
    },
    {
      key: 'corrected',
      label: 'Berichtigung angemeldet',
      primary: true,
      visibleIf: { corrected: true },
      input: { filedOn: { label: 'Berichtigt angemeldet am', type: 'date', required: true } },
      defaults: () => ({ filedOn: today() }),
      async run(record, input, ctx) {
        if (!isDate(input.filedOn)) throw new UserError('Bitte das Datum angeben', 400, { filedOn: 'Pflicht' });
        // schon bezahlt: Differenz noch offen → zurück auf „angemeldet“, bis sie gezahlt bzw. erstattet ist
        // vor ctx.set merken: set schreibt die Werte auch in record
        const wasPaid = record.state === 'paid';
        await ctx.set(wasPaid ? { state: 'filed', corrected: false, filedOn: input.filedOn } : { corrected: false, filedOn: input.filedOn });
        await ctx.note(`Berichtigte Anmeldung am ${formatDate(input.filedOn)}: ${eur(record.amount)}.`);
        return wasPaid ? 'Berichtigung vermerkt – nach Ausgleich der Differenz wieder „Bezahlt“' : 'Berichtigung vermerkt';
      },
    },
    {
      key: 'reopen',
      label: 'Zurück auf offen',
      visibleIf: { state: 'filed' },
      confirm: 'Die Anmeldung wieder auf offen setzen (z. B. versehentlich als angemeldet markiert)?',
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'open' });
        return 'Wieder offen';
      },
    },
  ],
  async pdfDocument(record, { tx }) {
    const [p] = await tx.select().from(partners).where(eq(partners.id, record.partnerId as number));
    const rows = await returnPayments(tx, record);
    const month = monthOf(record.period);
    const body: Content[] = [];
    if (record.state === 'open') body.push({ text: 'ENTWURF – noch nicht angemeldet', color: '#b3261e', bold: true, margin: [0, 0, 0, mm(3)] });
    body.push({ text: 'Abrechnung über den Steuerabzug bei Bauleistungen (§ 48a Abs. 2 EStG)', bold: true, margin: [0, 0, 0, mm(2)] });
    body.push({ text: 'Sehr geehrte Damen und Herren,', margin: [0, 0, 0, mm(2)] });
    body.push({
      text:
        `für Ihre Bauleistungen haben wir von den folgenden Zahlungen 15 % der Gegenleistung einbehalten und für ${month} ` +
        `beim ${office(record.taxOffice)}${record.partnerTaxNumber ? ` (Ihre Steuernummer ${record.partnerTaxNumber})` : ''} angemeldet und abgeführt:`,
      margin: [0, 0, 0, mm(3)],
    });
    const head = ['Ihre Rechnung', 'Rechnungsdatum', 'Rechnungsbetrag', 'Zahlungstag', 'Gezahlt', 'Steuerabzug'].map((t, i) => ({ text: t, bold: true, color: GREY, fontSize: 8.5, alignment: i >= 2 && i !== 3 ? 'right' : undefined }));
    body.push({
      table: {
        headerRows: 1,
        widths: ['*', mm(24), mm(28), mm(22), mm(26), mm(24)],
        body: [
          head,
          ...rows.map((r) => [
            { text: `${r.vendor_ref ?? r.number}${r.reversal ? ' (Rückbuchung)' : ''}`, fontSize: 9 },
            { text: formatDate(r.invoice_date), fontSize: 9 },
            { text: money.format(r.total), alignment: 'right', fontSize: 9 },
            { text: formatDate(r.date), fontSize: 9 },
            { text: money.format(r.amount), alignment: 'right', fontSize: 9 },
            { text: money.format(r.tax), alignment: 'right', fontSize: 9 },
          ]),
          [
            { text: 'Summe', bold: true, colSpan: 4 },
            {},
            {},
            {},
            { text: money.format(rows.reduce((s, r) => s + r.amount, 0)), alignment: 'right', bold: true },
            { text: eur(record.amount), alignment: 'right', bold: true },
          ],
        ],
      },
      layout: 'lightHorizontalLines',
    } as Content);
    body.push({
      text:
        `Gegenleistung gesamt (gezahlt samt Steuerabzug): ${eur(record.gross)}. Der Abzugsbetrag wird auf Ihre Steuern angerechnet ` +
        '(§ 48c EStG); bitte bewahren Sie diesen Beleg auf.',
      fontSize: 9,
      margin: [0, mm(3), 0, 0],
    });
    body.push({ text: 'Mit freundlichen Grüßen', margin: [0, mm(4), 0, 0] });
    const info: [string, string][] = [
      ['Zeitraum', month],
      ['Finanzamt', String(record.taxOffice ?? '–')],
      ...(record.partnerTaxNumber ? [['Ihre Steuernummer', String(record.partnerTaxNumber)] as [string, string]] : []),
      ...(record.filedOn ? [['Angemeldet am', formatDate(record.filedOn)] as [string, string]] : []),
      ['Abzugsbetrag', eur(record.amount)],
    ];
    const recipient = p ? [p.name, p.street, p.street2, [p.zip, p.city].filter(Boolean).join(' ')].filter((x): x is string => !!x) : [];
    const period = String(record.period ?? '').slice(0, 7);
    return { subject: `Abrechnung Steuerabzug bei Bauleistungen ${month}`, recipient, info, body, fileName: `Bauabzugsteuer_${period}_${String(p?.name ?? '').replace(/\W+/g, '_')}.pdf` };
  },
});
