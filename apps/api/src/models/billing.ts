/**
 * Faktura (Stufe 5): Auftrag → Aufmaß (Prüfung + Freigabe) → Rechnung.
 * Vorbild sind Odoo Verkauf/Rechnung und das Eigenmodul LHInvoice (Aufmaß-Prüfung, Bestell-/Rahmenbestellnummer,
 * Leistungszeitraum, Handlingsfee). Die Faktura entscheidet bei jeder Rechnung, wie abgerechnet wird.
 */
import { and, eq } from 'drizzle-orm';
import { invoiceLines, invoices, measurementLines, measurements, partners, products, saleOrderLines, saleOrders, tasks } from '../db/schema';
import { UserError } from '../core/errors';
import { defineModel, FieldDef, HookContext, Options } from '../core/model';
import { archivedPdf, archiveInvoice, createInvoiceFromOrder, datevExport, dunningLetter, importServices, invoiceDocument, servicesSummary, loadInvoice, orderDocument, reverseInvoice } from '../billing/invoicing';

const TAX: Options = [
  ['19', '19 %'],
  ['7', '7 %'],
  ['0', '0 %'],
];

const BILLING_METHODS: Options = [
  ['measured', 'Nach Aufmaß (Einheitspreise)'],
  ['ordered', 'Nach Auftrag (Pauschal / Festpreis)'],
];

const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });

/** Beschreibung, Einheit, Preis und Steuer aus dem Produkt, soweit nicht angegeben */
async function fromProduct(data: Record<string, unknown>, ctx: HookContext, withPrice = true) {
  if (!data.productId) return;
  const [p] = await ctx.tx.select().from(products).where(eq(products.id, data.productId as number));
  if (!p) return;
  if (!data.description) data.description = p.name;
  if (!data.uomId) data.uomId = p.uomId;
  if (withPrice && (data.unitPrice === undefined || data.unitPrice === null)) data.unitPrice = p.salePrice;
  if (withPrice && !data.taxRate) data.taxRate = p.taxRate;
}

function needDescription(data: Record<string, unknown>) {
  if (!data.description) throw new UserError('Produkt oder Beschreibung angeben', 400, { description: 'Pflicht ohne Produkt' });
}

const lineFields = (parent: Record<string, FieldDef>, extra: Record<string, FieldDef> = {}): Record<string, FieldDef> => ({
  ...parent,
  productId: { label: 'Produkt / Leistung', type: 'many2one', relation: 'product' },
  description: { label: 'Beschreibung', type: 'char', maxLength: 500, list: true, search: true, help: 'Leer = Produktname' },
  quantity: { label: 'Menge', type: 'decimal', required: true, list: true },
  uomId: { label: 'Einheit', type: 'many2one', relation: 'uom', list: true },
  unitPrice: { label: 'Einzelpreis (netto)', type: 'money', list: true, help: 'Leer = Verkaufspreis des Produkts' },
  discount: { label: 'Rabatt (%)', type: 'decimal' },
  taxRate: { label: 'Umsatzsteuer', type: 'selection', options: TAX, help: 'Leer = Steuer des Produkts' },
  subtotal: { label: 'Betrag (netto)', type: 'money', readonly: true, list: true },
  ...extra,
  sequence: { label: 'Reihenfolge', type: 'int' },
});

/* ───────────── Auftrag ───────────── */

export const saleOrderModel = defineModel({
  name: 'sale_order',
  label: 'Auftrag',
  labelPlural: 'Aufträge',
  app: 'Faktura',
  icon: 'file-text',
  table: saleOrders,
  displayField: 'number',
  order: '-date',
  companyField: 'companyId',
  readonlyIf: { state: ['done', 'cancel'] },
  async pdfDocument(record, { tx }) {
    return orderDocument(tx, record.id as number);
  },
  groups: [
    { key: 'main', label: 'Auftrag' },
    { key: 'billing', label: 'Abrechnung' },
    { key: 'lines', label: 'Positionen' },
    { key: 'docs', label: 'Aufmaße und Rechnungen' },
    { key: 'notes', label: 'Notizen' },
  ],
  fields: {
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    name: { label: 'Bezeichnung', type: 'char', maxLength: 200, list: true, search: true, group: 'main' },
    partnerId: { label: 'Kunde', type: 'many2one', relation: 'partner', required: true, list: true, group: 'main' },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', list: true, group: 'main', help: 'Bautagesberichte des Projekts werden ins Aufmaß übernommen' },
    date: { label: 'Datum', type: 'date', list: true, group: 'main' },
    validUntil: { label: 'Angebot gültig bis', type: 'date', group: 'main', showIf: { state: ['draft', 'sent'] } },
    state: {
      label: 'Status',
      type: 'selection',
      readonly: true,
      list: true,
      group: 'main',
      options: [
        ['draft', 'Angebot'],
        ['sent', 'Angebot versendet'],
        ['confirmed', 'Beauftragt'],
        ['done', 'Abgeschlossen'],
        ['cancel', 'Storniert'],
      ],
    },
    billingMethod: { label: 'Abrechnung', type: 'selection', required: true, options: BILLING_METHODS, group: 'billing', help: 'Vorschlag beim Erstellen einer Rechnung – die Faktura kann jedes Mal anders entscheiden' },
    customerRef: { label: 'Bestellnummer des Kunden', type: 'char', maxLength: 100, search: true, group: 'billing' },
    frameOrderRef: { label: 'Rahmenbestellnummer', type: 'char', maxLength: 100, search: true, group: 'billing' },
    paymentTermDays: { label: 'Zahlungsziel (Tage)', type: 'int', group: 'billing', help: 'Leer = Zahlungsziel des Kunden' },
    handlingFeePercent: { label: 'Handlingsfee (%)', type: 'decimal', group: 'billing', help: 'Zuschlag auf jede Rechnung, z. B. bei Weiterberechnung' },
    amountUntaxed: { label: 'Auftragswert (netto)', type: 'money', readonly: true, list: true, group: 'billing' },
    amountInvoiced: { label: 'Berechnet (netto)', type: 'money', readonly: true, list: true, group: 'billing' },
    lineIds: { label: 'Positionen', type: 'one2many', relation: 'sale_order_line', inverse: 'orderId', group: 'lines' },
    measurementIds: { label: 'Aufmaße', type: 'one2many', relation: 'measurement', inverse: 'orderId', group: 'docs' },
    invoiceIds: { label: 'Rechnungen', type: 'one2many', relation: 'invoice', inverse: 'orderId', group: 'docs' },
    introText: { label: 'Einleitungstext (Angebot)', type: 'text', group: 'notes', help: 'Leer = Standardtext' },
    notes: { label: 'Interne Notizen', type: 'text', group: 'notes' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
  },
  pdfAddress: (r) => [String((r._display as Record<string, string> | undefined)?.partnerId ?? '')],
  actions: [
    {
      key: 'send',
      label: 'Angebot versendet',
      visibleIf: { state: 'draft' },
      async run(record, _input, ctx) {
        const lines = await ctx.tx.select({ id: saleOrderLines.id }).from(saleOrderLines).where(and(eq(saleOrderLines.orderId, record.id as number), eq(saleOrderLines.active, true))).limit(1);
        if (!lines.length) throw new UserError('Das Angebot hat noch keine Positionen');
        await ctx.set({ state: 'sent', validUntil: record.validUntil ?? new Date(Date.now() + 30 * 86_400_000).toLocaleDateString('sv-SE') });
        return 'Als versendet markiert – „Drucken“ erzeugt das Angebot als PDF';
      },
    },
    {
      key: 'confirm',
      label: 'Beauftragen',
      primary: true,
      visibleIf: { state: ['draft', 'sent'] },
      async run(record, _input, ctx) {
        const lines = await ctx.tx.select({ id: saleOrderLines.id }).from(saleOrderLines).where(and(eq(saleOrderLines.orderId, record.id as number), eq(saleOrderLines.active, true))).limit(1);
        if (!lines.length) throw new UserError('Der Auftrag hat noch keine Positionen');
        await ctx.set({ state: 'confirmed' });
        return 'Auftrag beauftragt – jetzt können Aufmaße und Rechnungen erstellt werden';
      },
    },
    {
      key: 'measure',
      label: 'Aufmaß erstellen',
      visibleIf: { state: 'confirmed', billingMethod: 'measured' },
      input: {
        periodStart: { label: 'Zeitraum von', type: 'date', help: 'Leer = alle noch nicht übernommenen Berichte' },
        periodEnd: { label: 'Zeitraum bis', type: 'date' },
      },
      defaults: () => ({ periodEnd: today() }),
      async run(record, input, ctx) {
        const number = await ctx.nextSequence('measurement');
        const [m] = await ctx.tx
          .insert(measurements)
          .values({
            number,
            orderId: record.id as number,
            projectId: (record.projectId as number) ?? null,
            partnerId: record.partnerId as number,
            periodStart: (input.periodStart as string) ?? null,
            periodEnd: (input.periodEnd as string) ?? null,
            companyId: (record.companyId as number) ?? null,
            createdBy: ctx.user.id,
            updatedBy: ctx.user.id,
          })
          .returning();
        const res = await importServices(ctx.tx, m);
        await ctx.note(`Aufmaß ${number} erstellt (${res.added} Positionen${res.added ? `: ${servicesSummary(res)}` : ''}).`);
        return {
          message: res.added
            ? `Aufmaß ${number} mit ${res.added} Positionen erstellt (${servicesSummary(res)})${res.unmatched ? ` – ${res.unmatched} davon ohne passende Auftragsposition` : ''}`
            : `Aufmaß ${number} erstellt – keine neuen Berichte oder Formulare gefunden, Positionen bitte erfassen`,
          open: { model: 'measurement', id: m.id },
        };
      },
    },
    {
      key: 'invoice',
      label: 'Rechnung erstellen',
      primary: true,
      visibleIf: { state: 'confirmed' },
      input: {
        invoiceType: {
          label: 'Rechnungsart',
          type: 'selection',
          required: true,
          options: [
            ['standard', 'Rechnung über erbrachte Leistungen'],
            ['down_payment', 'Abschlagsrechnung'],
            ['final', 'Schlussrechnung (abzüglich Abschläge)'],
          ],
        },
        basis: { label: 'Abrechnen nach', type: 'selection', options: BILLING_METHODS, showIf: { invoiceType: ['standard', 'final'] } },
        layout: {
          label: 'Gliederung',
          type: 'selection',
          options: [
            ['position', 'Je Auftragsposition (Mengen zusammengefasst)'],
            ['voucher', 'Je Beleg / Hausanschluss einzeln'],
          ],
          showIf: { basis: 'measured' },
        },
        dpMode: {
          label: 'Abschlag als',
          type: 'selection',
          options: [
            ['percent', 'Prozent vom Auftragswert'],
            ['amount', 'Betrag (netto)'],
          ],
          showIf: { invoiceType: 'down_payment' },
        },
        dpValue: { label: 'Abschlag', type: 'decimal', showIf: { invoiceType: 'down_payment' }, help: 'z. B. 30 (%) oder 5000,00 (€)' },
        extraOrderIds: {
          label: 'Weitere Aufträge (Sammelrechnung)',
          type: 'many2many',
          relation: 'sale_order',
          showIf: { invoiceType: ['standard', 'final'] },
          help: 'Nur Aufträge desselben Kunden',
        },
        rebill: {
          label: 'Weiterzuberechnende Kosten übernehmen',
          type: 'bool',
          showIf: { invoiceType: ['standard', 'final'] },
          help: 'Freigegebene Eingangsrechnungs-Positionen des Projekts, die „an Kunden weiterberechnen“ sind – mit Zuschlag',
        },
        invoiceDate: { label: 'Rechnungsdatum', type: 'date', help: 'Leer = Tag des Buchens' },
      },
      defaults: (record) => ({ invoiceType: 'standard', basis: record.billingMethod, layout: 'position', dpMode: 'percent', rebill: true }),
      async run(record, input, ctx) {
        const id = await createInvoiceFromOrder(ctx.tx, ctx.user, record, {
          invoiceType: input.invoiceType as 'standard',
          basis: (input.basis as 'measured') ?? undefined,
          layout: (input.layout as 'position') ?? 'position',
          dpMode: (input.dpMode as 'percent') ?? 'percent',
          dpValue: input.dpValue as string,
          invoiceDate: input.invoiceDate as string,
          extraOrderIds: (input.extraOrderIds as number[]) ?? [],
          rebill: input.rebill !== false,
        });
        await ctx.note('Rechnungsentwurf erstellt.');
        return { message: 'Rechnungsentwurf erstellt – bitte prüfen und buchen', open: { model: 'invoice', id } };
      },
    },
    {
      key: 'done',
      label: 'Abschließen',
      visibleIf: { state: 'confirmed' },
      confirm: 'Auftrag abschließen? Danach sind keine Aufmaße und Rechnungen mehr möglich.',
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'done' });
        return 'Auftrag abgeschlossen';
      },
    },
    {
      key: 'cancel',
      label: 'Stornieren',
      visibleIf: { state: ['draft', 'sent', 'confirmed'] },
      confirm: 'Auftrag stornieren?',
      async run(record, _input, ctx) {
        if (Number(record.amountInvoiced) !== 0) throw new UserError('Der Auftrag ist bereits (teilweise) berechnet und kann nicht storniert werden', 409);
        await ctx.set({ state: 'cancel' });
        return 'Auftrag storniert';
      },
    },
  ],
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('sale_order');
      if (data.paymentTermDays == null && data.partnerId) {
        const [p] = await ctx.tx.select({ days: partners.paymentTermDays }).from(partners).where(eq(partners.id, data.partnerId as number));
        data.paymentTermDays = p?.days ?? null;
      }
    },
    beforeWrite(data, old) {
      if (['done', 'cancel'].includes(old.state as string)) throw new UserError('Der Auftrag ist abgeschlossen bzw. storniert', 409);
    },
  },
});

async function orderOpen(ctx: HookContext, orderId: number) {
  const [o] = await ctx.tx.select({ state: saleOrders.state }).from(saleOrders).where(eq(saleOrders.id, orderId));
  if (o && ['done', 'cancel'].includes(o.state)) throw new UserError('Der Auftrag ist abgeschlossen bzw. storniert', 409);
}

export const saleOrderLineModel = defineModel({
  name: 'sale_order_line',
  label: 'Auftragsposition',
  labelPlural: 'Auftragspositionen',
  app: 'Faktura',
  table: saleOrderLines,
  displayField: 'description',
  order: 'sequence',
  hideInMenu: true,
  fields: lineFields(
    { orderId: { label: 'Auftrag', type: 'many2one', relation: 'sale_order', required: true, list: true } },
    {
      qtyMeasured: { label: 'Aufgemessen', type: 'decimal', readonly: true, list: true },
      qtyInvoiced: { label: 'Berechnet', type: 'decimal', readonly: true, list: true },
    },
  ),
  hooks: {
    async beforeCreate(data, ctx) {
      await orderOpen(ctx, data.orderId as number);
      await fromProduct(data, ctx);
      needDescription(data);
    },
    async beforeWrite(data, old, ctx) {
      await orderOpen(ctx, (data.orderId ?? old.orderId) as number);
      if (data.productId && data.productId !== old.productId) await fromProduct(data, ctx);
    },
  },
});

/* ───────────── Aufmaß ───────────── */

const MEASUREMENT_STATES: Options = [
  ['draft', 'Erfasst'],
  ['submitted', 'Zur Prüfung'],
  ['approved', 'Freigegeben'],
  ['rejected', 'Abgelehnt'],
  ['invoiced', 'Abgerechnet'],
];

export const measurementModel = defineModel({
  name: 'measurement',
  label: 'Aufmaß',
  labelPlural: 'Aufmaße',
  app: 'Faktura',
  icon: 'tape',
  table: measurements,
  displayField: 'number',
  order: '-id',
  companyField: 'companyId',
  readonlyIf: { state: ['approved', 'invoiced'] },
  groups: [
    { key: 'main', label: 'Aufmaß' },
    { key: 'lines', label: 'Positionen' },
    { key: 'review', label: 'Prüfung und Freigabe' },
  ],
  fields: {
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    orderId: { label: 'Auftrag', type: 'many2one', relation: 'sale_order', required: true, list: true, group: 'main' },
    partnerId: { label: 'Kunde', type: 'many2one', relation: 'partner', readonly: true, list: true, group: 'main' },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', readonly: true, group: 'main' },
    periodStart: { label: 'Zeitraum von', type: 'date', list: true, group: 'main' },
    periodEnd: { label: 'Zeitraum bis', type: 'date', list: true, group: 'main' },
    state: { label: 'Status', type: 'selection', readonly: true, list: true, options: MEASUREMENT_STATES, group: 'main' },
    amountUntaxed: { label: 'Wert (netto)', type: 'money', readonly: true, list: true, group: 'main' },
    lineIds: { label: 'Positionen', type: 'one2many', relation: 'measurement_line', inverse: 'measurementId', group: 'lines' },
    reviewedBy: { label: 'Geprüft von', type: 'many2one', relation: 'user', readonly: true, group: 'review' },
    reviewedAt: { label: 'Geprüft am', type: 'datetime', readonly: true, group: 'review' },
    rejectReason: { label: 'Ablehnungsgrund', type: 'char', readonly: true, group: 'review' },
    invoiceId: { label: 'Rechnung', type: 'many2one', relation: 'invoice', readonly: true, list: true, group: 'review' },
    notes: { label: 'Notizen', type: 'text', group: 'review' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
  },
  actions: [
    {
      key: 'fetch',
      label: 'Leistungen übernehmen',
      visibleIf: { state: ['draft', 'rejected'] },
      async run(record, _input, ctx) {
        const res = await importServices(ctx.tx, record);
        if (!res.added) return 'Keine neuen unterschriebenen Bautagesberichte oder abgeschlossenen Formulare im Zeitraum';
        return `${res.added} Positionen übernommen (${servicesSummary(res)})${res.unmatched ? ` – ${res.unmatched} ohne passende Auftragsposition (nicht berechnet)` : ''}`;
      },
    },
    {
      key: 'submit',
      label: 'Zur Prüfung geben',
      primary: true,
      visibleIf: { state: ['draft', 'rejected'] },
      async run(record, _input, ctx) {
        const [line] = await ctx.tx.select({ id: measurementLines.id }).from(measurementLines).where(eq(measurementLines.measurementId, record.id as number)).limit(1);
        if (!line) throw new UserError('Das Aufmaß hat keine Positionen');
        await ctx.set({ state: 'submitted', rejectReason: null });
        return 'Zur Prüfung gegeben';
      },
    },
    {
      key: 'approve',
      label: 'Freigeben',
      primary: true,
      visibleIf: { state: 'submitted' },
      async run(record, _input, ctx) {
        const lines = await ctx.tx.select().from(measurementLines).where(and(eq(measurementLines.measurementId, record.id as number), eq(measurementLines.active, true)));
        const loose = lines.filter((l) => l.include && !l.orderLineId);
        if (loose.length) {
          throw new UserError(`${loose.length} Position(en) ohne Auftragsposition – bitte zuordnen oder „Berechnen“ abwählen (Nachtrag)`, 400);
        }
        if (!lines.some((l) => l.include)) throw new UserError('Keine Position ist zum Berechnen ausgewählt');
        await ctx.set({ state: 'approved', reviewedBy: ctx.user.id, reviewedAt: new Date() });
        await ctx.note(`Freigegeben von ${ctx.user.name}.`);
        return 'Aufmaß freigegeben – es kann jetzt abgerechnet werden';
      },
    },
    {
      key: 'reject',
      label: 'Ablehnen',
      visibleIf: { state: 'submitted' },
      input: { rejectReason: { label: 'Grund', type: 'char', required: true, maxLength: 500 } },
      async run(_record, input, ctx) {
        await ctx.set({ state: 'rejected', rejectReason: input.rejectReason, reviewedBy: ctx.user.id, reviewedAt: new Date() });
        await ctx.note(`Abgelehnt: ${input.rejectReason}`);
        return 'Aufmaß abgelehnt';
      },
    },
    {
      key: 'reopen',
      label: 'Freigabe zurücknehmen',
      visibleIf: { state: 'approved' },
      confirm: 'Freigabe zurücknehmen und das Aufmaß wieder bearbeitbar machen?',
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'draft', reviewedBy: null, reviewedAt: null });
        return 'Freigabe zurückgenommen';
      },
    },
  ],
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('measurement');
      await fromOrder(data, ctx);
    },
    async beforeWrite(data, old, ctx) {
      if (data.orderId && data.orderId !== old.orderId) await fromOrder(data, ctx);
    },
  },
});

async function fromOrder(data: Record<string, unknown>, ctx: HookContext) {
  const [o] = await ctx.tx.select().from(saleOrders).where(eq(saleOrders.id, data.orderId as number));
  if (!o) return;
  if (o.state !== 'confirmed') throw new UserError('Aufmaße nur zu beauftragten Aufträgen', 400, { orderId: 'Nicht beauftragt' });
  data.partnerId = o.partnerId;
  data.projectId = o.projectId;
  data.companyId = o.companyId;
}

async function measurementLineDefaults(data: Record<string, unknown>, old: Record<string, unknown>, ctx: HookContext) {
  const orderLineId = (data.orderLineId !== undefined ? data.orderLineId : old.orderLineId) as number | null;
  if (data.orderLineId !== undefined && orderLineId) {
    const [m] = await ctx.tx.select({ orderId: measurements.orderId }).from(measurements).where(eq(measurements.id, (data.measurementId ?? old.measurementId) as number));
    const [ol] = await ctx.tx.select().from(saleOrderLines).where(eq(saleOrderLines.id, orderLineId));
    if (!ol || ol.orderId !== m?.orderId) throw new UserError('Die Position gehört nicht zum Auftrag dieses Aufmaßes', 400, { orderLineId: 'Anderer Auftrag' });
    data.unitPrice = ol.unitPrice;
    if (!data.productId && !old.productId) data.productId = ol.productId;
    if (!data.description && !old.description) data.description = ol.description;
    if (!data.uomId && !old.uomId) data.uomId = ol.uomId;
  }
  if (data.taskId) {
    const [t] = await ctx.tx.select({ voucher: tasks.voucherNumber }).from(tasks).where(eq(tasks.id, data.taskId as number));
    if (!data.voucherNumber && t?.voucher) data.voucherNumber = t.voucher;
  }
}

export const measurementLineModel = defineModel({
  name: 'measurement_line',
  label: 'Aufmaßposition',
  labelPlural: 'Aufmaßpositionen',
  app: 'Faktura',
  table: measurementLines,
  displayField: 'description',
  hideInMenu: true,
  readonlyIf: { locked: true },
  fields: {
    measurementId: { label: 'Aufmaß', type: 'many2one', relation: 'measurement', required: true },
    orderLineId: { label: 'Auftragsposition', type: 'many2one', relation: 'sale_order_line', help: 'Leer = Nachtrag, wird nicht berechnet' },
    productId: { label: 'Produkt / Leistung', type: 'many2one', relation: 'product' },
    description: { label: 'Beschreibung', type: 'char', maxLength: 500, list: true, search: true },
    taskId: { label: 'Aufgabe / Beleg', type: 'many2one', relation: 'task' },
    voucherNumber: { label: 'Belegnummer', type: 'char', maxLength: 50, list: true, search: true },
    formEntryId: { label: 'Aus Formular', type: 'many2one', relation: 'form_entry', readonly: true },
    formFieldKey: { label: 'Formularfeld', type: 'char', readonly: true, hidden: true },
    quantity: { label: 'Menge', type: 'decimal', required: true, list: true },
    uomId: { label: 'Einheit', type: 'many2one', relation: 'uom', list: true },
    unitPrice: { label: 'Einzelpreis', type: 'money', readonly: true, list: true, help: 'aus der Auftragsposition' },
    subtotal: { label: 'Betrag', type: 'money', readonly: true },
    include: { label: 'Berechnen', type: 'bool', list: true },
    locked: { label: 'Gesperrt', type: 'bool', readonly: true, hidden: true },
  },
  hooks: {
    async beforeCreate(data, ctx) {
      await measurementLineDefaults(data, {}, ctx);
      await fromProduct(data, ctx, false);
      needDescription(data);
      if (!data.orderLineId && data.include === undefined) data.include = false;
    },
    async beforeWrite(data, old, ctx) {
      await measurementLineDefaults(data, old, ctx);
    },
  },
});

/* ───────────── Rechnung ───────────── */

export const invoiceModel = defineModel({
  name: 'invoice',
  label: 'Rechnung',
  labelPlural: 'Rechnungen',
  app: 'Faktura',
  icon: 'receipt',
  table: invoices,
  displayField: 'displayName',
  calendar: { start: 'dueDate', title: ['displayName', 'partnerId'], color: 'partnerId', filter: 'partnerId', warn: { field: 'state', values: ['posted'], overdue: true, label: 'überfällig' }, muted: { field: 'state', values: ['paid', 'cancelled'] }, holidays: true },
  order: '-id',
  companyField: 'companyId',
  readonlyIf: { state: ['posted', 'paid', 'cancelled'] },
  groups: [
    { key: 'main', label: 'Rechnung' },
    { key: 'refs', label: 'Bezüge und Zahlung' },
    { key: 'lines', label: 'Positionen' },
    { key: 'texts', label: 'Texte' },
  ],
  fields: {
    displayName: { label: 'Nummer', type: 'char', readonly: true, list: true, group: 'main', help: 'wird beim Buchen lückenlos vergeben' },
    number: { label: 'Rechnungsnummer', type: 'char', readonly: true, search: true, hidden: true },
    kind: {
      label: 'Belegart',
      type: 'selection',
      readonly: true,
      group: 'main',
      options: [
        ['invoice', 'Rechnung'],
        ['credit_note', 'Gutschrift (Storno)'],
      ],
    },
    invoiceType: {
      label: 'Rechnungsart',
      type: 'selection',
      required: true,
      list: true,
      group: 'main',
      options: [
        ['standard', 'Rechnung'],
        ['down_payment', 'Abschlagsrechnung'],
        ['final', 'Schlussrechnung'],
      ],
    },
    partnerId: { label: 'Kunde', type: 'many2one', relation: 'partner', required: true, list: true, group: 'main' },
    invoiceDate: { label: 'Rechnungsdatum', type: 'date', list: true, group: 'main', help: 'Leer = Tag des Buchens' },
    serviceStart: { label: 'Leistung von', type: 'date', group: 'main' },
    serviceEnd: { label: 'Leistung bis', type: 'date', group: 'main' },
    state: {
      label: 'Status',
      type: 'selection',
      readonly: true,
      list: true,
      group: 'main',
      options: [
        ['draft', 'Entwurf'],
        ['posted', 'Gebucht'],
        ['paid', 'Bezahlt'],
        ['cancelled', 'Storniert'],
      ],
    },
    amountUntaxed: { label: 'Netto', type: 'money', readonly: true, list: true, group: 'main' },
    amountTax: { label: 'Umsatzsteuer', type: 'money', readonly: true, group: 'main' },
    amountTotal: { label: 'Brutto', type: 'money', readonly: true, list: true, group: 'main' },
    orderId: { label: 'Auftrag', type: 'many2one', relation: 'sale_order', list: true, group: 'refs' },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', group: 'refs' },
    customerRef: { label: 'Bestellnummer des Kunden', type: 'char', maxLength: 100, search: true, group: 'refs' },
    frameOrderRef: { label: 'Rahmenbestellnummer', type: 'char', maxLength: 100, group: 'refs' },
    reverseCharge: { label: 'Steuerschuldnerschaft § 13b UStG', type: 'bool', group: 'refs' },
    paymentTermDays: { label: 'Zahlungsziel (Tage)', type: 'int', group: 'refs' },
    dueDate: { label: 'Fällig am', type: 'date', list: true, group: 'refs', help: 'Leer = Rechnungsdatum + Zahlungsziel' },
    paidAt: { label: 'Bezahlt am', type: 'date', readonly: true, group: 'refs' },
    dunningLevel: { label: 'Mahnstufe', type: 'int', readonly: true, list: true, group: 'refs', help: '1 = Zahlungserinnerung, 2 = 1. Mahnung, 3 = letzte Mahnung' },
    dunnedAt: { label: 'Zuletzt gemahnt am', type: 'date', readonly: true, group: 'refs' },
    postedAt: { label: 'Gebucht am', type: 'datetime', readonly: true, group: 'refs' },
    reversalOfId: { label: 'Storno zu', type: 'many2one', relation: 'invoice', readonly: true, group: 'refs' },
    lineIds: { label: 'Positionen', type: 'one2many', relation: 'invoice_line', inverse: 'invoiceId', group: 'lines' },
    introText: { label: 'Einleitung', type: 'text', group: 'texts' },
    footerText: { label: 'Schlusstext', type: 'text', group: 'texts' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
  },
  actions: [
    {
      key: 'post',
      label: 'Buchen',
      primary: true,
      visibleIf: { state: 'draft' },
      confirm: 'Rechnung jetzt buchen? Sie erhält eine fortlaufende Nummer und ist danach unveränderbar (GoBD). Korrekturen nur noch per Storno.',
      async run(record, _input, ctx) {
        await ctx.set({ state: 'posted' });
        const warnings = await archiveInvoice(ctx.tx, record.id as number, ctx.user);
        const [inv] = await ctx.tx.select({ number: invoices.number }).from(invoices).where(eq(invoices.id, record.id as number));
        await ctx.note(`Gebucht als ${inv.number}. PDF und XRechnung archiviert.${warnings.length ? `\nXRechnung unvollständig: ${warnings.join('; ')}` : ''}`);
        return `Gebucht als ${inv.number}${warnings.length ? ` – Hinweis: XRechnung unvollständig (${warnings.length} fehlende Angaben, siehe Verlauf)` : ''}`;
      },
    },
    {
      key: 'paid',
      label: 'Zahlung erfassen',
      visibleIf: { state: 'posted', kind: 'invoice' },
      input: { paidAt: { label: 'Zahlungseingang am', type: 'date', required: true } },
      defaults: () => ({ paidAt: today() }),
      async run(_record, input, ctx) {
        await ctx.set({ state: 'paid', paidAt: input.paidAt });
        return 'Als bezahlt markiert';
      },
    },
    {
      key: 'dun',
      label: 'Mahnen',
      visibleIf: { state: 'posted', kind: 'invoice' },
      async run(record, _input, ctx) {
        const due = record.dueDate as string | null;
        if (!due || due >= today()) throw new UserError('Die Rechnung ist noch nicht fällig', 409);
        const level = Number(record.dunningLevel ?? 0);
        if (level >= 3) throw new UserError('Die letzte Mahnung ist bereits verschickt – bitte Inkasso oder Mahnbescheid prüfen', 409);
        const next = (level + 1) as 1 | 2 | 3;
        const letter = await dunningLetter(ctx.tx, record.id as number, next);
        const id = await ctx.attach({ name: letter.fileName, mimeType: 'application/pdf', data: letter.pdf, purpose: 'dunning' });
        await ctx.set({ dunningLevel: next, dunnedAt: today() });
        await ctx.note(`${letter.title} erstellt.`);
        return { message: `${letter.title} erstellt`, download: id };
      },
    },
    {
      key: 'reverse',
      label: 'Stornieren',
      visibleIf: { state: ['posted', 'paid'], kind: 'invoice' },
      confirm: 'Rechnung stornieren? Es wird eine Gutschrift über den vollen Betrag gebucht; freigegebene Aufmaße werden wieder abrechenbar.',
      async run(record, _input, ctx) {
        const cn = await reverseInvoice(ctx.tx, ctx.user, record.id as number);
        await ctx.note(`Storniert durch Gutschrift ${cn.number}.`);
        return { message: `Storniert – Gutschrift ${cn.number} gebucht`, open: { model: 'invoice', id: cn.id } };
      },
    },
  ],
  listActions: [
    {
      key: 'datev',
      label: 'DATEV-Export',
      input: {
        from: { label: 'Rechnungsdatum von', type: 'date', required: true },
        to: { label: 'bis', type: 'date', required: true },
      },
      defaults: () => {
        const n = new Date();
        const first = new Date(n.getFullYear(), n.getMonth() - 1, 1);
        const last = new Date(n.getFullYear(), n.getMonth(), 0);
        return { from: first.toLocaleDateString('sv-SE'), to: last.toLocaleDateString('sv-SE') };
      },
      async run(input, ctx) {
        if ((input.to as string) < (input.from as string)) throw new UserError('Das Enddatum liegt vor dem Anfang', 400, { to: 'Vor „von“' });
        const res = await datevExport(ctx.tx, ctx.user.companyId, input.from as string, input.to as string);
        return {
          message: `${res.count} Buchungen exportiert${res.missingConsultant ? ' – Hinweis: Berater- und Mandantennummer unter Einstellungen › Unternehmen eintragen' : ''}`,
          file: { name: res.fileName, mimeType: 'text/csv', data: res.data },
        };
      },
    },
  ],
  async pdfDocument(record, { tx }) {
    const d = await loadInvoice(tx, record.id as number);
    const doc = invoiceDocument(d);
    const archived = d.inv.state !== 'draft' ? await archivedPdf(tx, d.inv.id) : undefined;
    return { ...doc, archived };
  },
  hooks: {
    async beforeCreate(data, ctx) {
      if (data.partnerId) {
        const [p] = await ctx.tx.select().from(partners).where(eq(partners.id, data.partnerId as number));
        if (data.reverseCharge === undefined) data.reverseCharge = !!p?.reverseCharge;
        if (data.paymentTermDays == null) data.paymentTermDays = p?.paymentTermDays ?? null;
      }
    },
    beforeWrite(_data, old) {
      if (old.state !== 'draft') throw new UserError('Die Rechnung ist gebucht und kann nicht mehr geändert werden', 409);
    },
  },
});

export const invoiceLineModel = defineModel({
  name: 'invoice_line',
  label: 'Rechnungsposition',
  labelPlural: 'Rechnungspositionen',
  app: 'Faktura',
  table: invoiceLines,
  displayField: 'description',
  order: 'sequence',
  hideInMenu: true,
  readonlyIf: { locked: true },
  fields: lineFields(
    { invoiceId: { label: 'Rechnung', type: 'many2one', relation: 'invoice', required: true } },
    {
    voucherNumber: { label: 'Belegnummer', type: 'char', maxLength: 50, search: true },
    orderLineId: { label: 'Auftragsposition', type: 'many2one', relation: 'sale_order_line', readonly: true },
    measurementId: { label: 'Aufmaß', type: 'many2one', relation: 'measurement', readonly: true },
    deductsInvoiceId: { label: 'Verrechneter Abschlag', type: 'many2one', relation: 'invoice', readonly: true },
    vendorBillLineId: { label: 'Weiterberechnet aus', type: 'many2one', relation: 'vendor_bill_line', readonly: true },
    locked: { label: 'Gesperrt', type: 'bool', readonly: true, hidden: true },
    },
  ),
  hooks: {
    async beforeCreate(data, ctx) {
      await fromProduct(data, ctx);
      needDescription(data);
    },
    async beforeWrite(data, old, ctx) {
      if (data.productId && data.productId !== old.productId) await fromProduct(data, ctx);
    },
  },
});
