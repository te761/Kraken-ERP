/**
 * Faktura (Stufe 5): Auftrag → Aufmaß (Prüfung + Freigabe) → Rechnung.
 * Vorbild sind Odoo Verkauf/Rechnung und das Eigenmodul LHInvoice (Aufmaß-Prüfung, Bestell-/Rahmenbestellnummer,
 * Leistungszeitraum, Handlingsfee). Die Faktura entscheidet bei jeder Rechnung, wie abgerechnet wird.
 */
import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { attachments, invoiceLines, invoices, measurementLines, measurements, messages, partners, products, saleOrderLines, saleOrders, tasks } from '../db/schema';
import { UserError } from '../core/errors';
import { defineModel, FieldDef, HookContext, Options } from '../core/model';
import { addPayment, isRefund, PaymentInput, skontoTakenSql } from '../billing/payments';
import { splitCash } from '../billing/construction-tax';
import { retentionActions } from './securities';
import { partnerPriceList, priceFromList, repriceLines } from './pricing';
import { defaultSnippet, snippetDocuments } from '../billing/snippets';
import { dunningTooSoon } from '../billing/dunning';
import { exportX84, importGaeb, importSummary } from '../billing/gaeb';
import { LINE_CALC_FIELDS, ORDER_CALC_ACTIONS, ORDER_CALC_FIELDS } from './quote-costing';
import { dunningMailDefaults, invoiceMailDefaults, sendDunningMail, sendInvoiceMail } from '../billing/mailing';
import { mailConfigured } from '../notify/mailer';
import { loadLayout } from '../core/printLayout';
import { archivedPdf, archiveInvoice, postedDateHint, postingProblems, createInvoiceFromOrder, openDownPayments, datevExport, datevExportNotes, dunningLetter, importServices, invoiceDocument, withOz, servicesSummary, loadInvoice, openDunningFees, orderDocument, reverseInvoice } from '../billing/invoicing';

export const TAX: Options = [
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
export async function fromProduct(data: Record<string, unknown>, ctx: HookContext, withPrice = true) {
  if (!data.productId) return;
  const [p] = await ctx.tx.select().from(products).where(eq(products.id, data.productId as number));
  if (!p) return;
  if (!data.description) data.description = p.name;
  if (!data.uomId) data.uomId = p.uomId;
  if (withPrice && (data.unitPrice === undefined || data.unitPrice === null)) data.unitPrice = p.salePrice;
  if (withPrice && !data.taxRate) data.taxRate = p.taxRate;
}

export function needDescription(data: Record<string, unknown>) {
  if (!data.description) throw new UserError('Produkt oder Beschreibung angeben', 400, { description: 'Pflicht ohne Produkt' });
}

/** Felder einer Rechnungs-, Aufmaß- oder Auftragsposition; `itemOnly` = Bedingung, unter der Menge und Preis gelten (Auftrag: nur echte Positionen) */
const lineFields = (parent: Record<string, FieldDef>, extra: Record<string, FieldDef> = {}, itemOnly?: Record<string, unknown>): Record<string, FieldDef> => ({
  ...parent,
  productId: { label: 'Produkt / Leistung', type: 'many2one', relation: 'product', showIf: itemOnly },
  description: { label: 'Beschreibung', type: 'char', maxLength: 500, list: true, search: true, help: 'Leer = Produktname' },
  // Pflicht nur für Positionen – Überschriften (Auftrag) haben keine Menge; die Hooks prüfen es
  quantity: { label: 'Menge', type: 'decimal', required: !itemOnly, list: true, showIf: itemOnly },
  uomId: { label: 'Einheit', type: 'many2one', relation: 'uom', list: true, showIf: itemOnly },
  unitPrice: { label: 'Einzelpreis (netto)', type: 'money', list: true, showIf: itemOnly, help: 'Leer = Preis aus der Preisliste des Belegs, sonst Verkaufspreis des Produkts. Von Hand geändert = bleibt beim Nachrechnen stehen' },
  discount: { label: 'Rabatt (%)', type: 'decimal', showIf: itemOnly },
  taxRate: { label: 'Umsatzsteuer', type: 'selection', options: TAX, showIf: itemOnly, help: 'Leer = Steuer des Produkts' },
  subtotal: { label: 'Betrag (netto)', type: 'money', readonly: true, list: true, showIf: itemOnly },
  ...extra,
  sequence: { label: 'Reihenfolge', type: 'int' },
});

/** Herkunft des Preises einer Position (Preisliste oder von Hand) */
const priceSourceFields: Record<string, FieldDef> = {
  priceRuleId: { label: 'Preis aus Preisliste', type: 'many2one', relation: 'price_list_item', readonly: true, showIf: { priceRuleId: { not: null } } },
  priceManual: { label: 'Preis von Hand', type: 'bool', readonly: true, showIf: { priceManual: true }, help: 'Preis oder Rabatt wurde selbst eingetragen – die Preisliste rechnet hier nicht mehr nach' },
};

export const LINE_TYPES: Options = [
  ['item', 'Position'],
  ['section', 'Überschrift (Titel/Los)'],
  ['note', 'Hinweistext'],
];

/* ───────────── Auftrag ───────────── */

/** Angebot nach Ablauf der Gültigkeit beauftragt: Hinweis (Preise und Liefertermine prüfen), keine Sperre (Issue #21) */
export function expiredQuote(validUntil: string | null | undefined, today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' })) {
  if (!validUntil || validUntil >= today) return null;
  return `Hinweis: Das Angebot war nur bis ${validUntil.split('-').reverse().join('.')} gültig – Preise und Termine prüfen`;
}

/**
 * Vor dem Beauftragen eines Angebots zu einem Lead (Logikprüfung 2, Punkt 11): welche anderen offenen Angebote die Datenbank als
 * Varianten storniert und welche als eigene Leistungen offen bleiben – für die Meldung und den Verlauf.
 */
export async function leadSiblings(tx: HookContext['tx'], order: { id: number; leadId: number | null; leadVariant: boolean }) {
  if (!order.leadId) return '';
  const rows = await tx
    .select({ id: saleOrders.id, number: saleOrders.number, variant: saleOrders.leadVariant })
    .from(saleOrders)
    .where(and(eq(saleOrders.leadId, order.leadId), ne(saleOrders.id, order.id), inArray(saleOrders.state, ['draft', 'sent'])))
    .orderBy(saleOrders.id);
  const label = (r: { id: number; number: string | null }) => r.number ?? `#${r.id}`;
  const gone = rows.filter((r) => order.leadVariant && r.variant).map(label);
  const kept = rows.filter((r) => !(order.leadVariant && r.variant)).map(label);
  return [gone.length ? `Varianten storniert: ${gone.join(', ')}` : '', kept.length ? `offen bleiben${order.leadVariant ? ' (eigene Leistungen)' : ''}: ${kept.join(', ')}` : ''].filter(Boolean).join('; ');
}

/**
 * Vor Abschließen/Stornieren eines Auftrags (Issue #21): Rechnungsentwürfe und freigegebene, noch nicht abgerechnete Aufmaße
 * blockieren – sonst ließe sich der Entwurf danach trotzdem buchen bzw. das Aufmaß ginge verloren.
 */
/** Hat der Auftrag mindestens eine echte Position (nicht nur Überschriften und Hinweise)? */
async function hasItems(ctx: HookContext, orderId: number) {
  const lines = await ctx.tx
    .select({ id: saleOrderLines.id })
    .from(saleOrderLines)
    .where(and(eq(saleOrderLines.orderId, orderId), eq(saleOrderLines.active, true), eq(saleOrderLines.displayType, 'item')))
    .limit(1);
  return lines.length > 0;
}

async function openWorkOf(ctx: HookContext, orderId: number, what: string) {
  const res = await ctx.tx.execute(sql`
    SELECT
      -- über den Kopf oder (Sammelrechnung) nur über eine Position; als UNION, damit beide Teile die Indizes nutzen statt alle Rechnungen zu lesen
      (SELECT string_agg('#' || d.id, ', ' ORDER BY d.id) FROM (
        SELECT i.id FROM invoices i WHERE i.order_id = ${orderId} AND i.state = 'draft' AND i.active
        UNION
        SELECT i.id FROM sale_order_lines ol
          JOIN invoice_lines il ON il.order_line_id = ol.id AND il.active
          JOIN invoices i ON i.id = il.invoice_id AND i.state = 'draft' AND i.active
        WHERE ol.order_id = ${orderId}) d) AS drafts,
      (SELECT string_agg(m.number, ', ' ORDER BY m.id) FROM measurements m WHERE m.order_id = ${orderId} AND m.state = 'approved') AS sheets`);
  const { drafts, sheets } = res.rows[0] as { drafts: string | null; sheets: string | null };
  const parts = [drafts && `Rechnungsentwürfe ${drafts} (buchen oder löschen)`, sheets && `freigegebene, nicht abgerechnete Aufmaße ${sheets} (abrechnen oder Freigabe zurücknehmen)`].filter(Boolean);
  if (parts.length) throw new UserError(`Auftrag lässt sich nicht ${what}: es gibt noch ${parts.join(' und ')}`, 409);
}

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
    { key: 'calc', label: 'Kalkulation' },
    { key: 'docs', label: 'Aufmaße und Rechnungen' },
    { key: 'notes', label: 'Notizen' },
  ],
  fields: {
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    name: { label: 'Bezeichnung', type: 'char', maxLength: 200, list: true, search: true, group: 'main' },
    partnerId: { label: 'Kunde', type: 'many2one', relation: 'partner', required: true, list: true, group: 'main' },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', list: true, group: 'main', help: 'Bautagesberichte des Projekts werden ins Aufmaß übernommen' },
    businessAreaId: { label: 'Geschäftsbereich', type: 'many2one', relation: 'business_area', list: true, group: 'main', help: 'Leer = aus dem Projekt' },
    leadId: { label: 'Lead', type: 'many2one', relation: 'lead', group: 'main', help: 'Mehrere Angebote zu einem Lead: Varianten oder eigene Leistungen (siehe „Variante“)' },
    leadVariant: {
      label: 'Variante',
      type: 'bool',
      group: 'main',
      showIf: { state: ['draft', 'sent'] },
      help: 'Nur bei mehreren Angeboten zu einem Lead: Varianten sind Alternativen – wird eine beauftragt, werden die anderen Varianten storniert. Ohne Haken eine eigene Leistung (z. B. anderes Gewerk), die offen bleibt.',
    },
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
    priceListId: {
      label: 'Preisliste',
      type: 'many2one',
      relation: 'price_list',
      group: 'billing',
      help: 'Kundenpreise und Rabatte für neue Positionen; vom Kunden übernommen. Geändert (Angebot): Preise der Positionen werden neu berechnet, außer von Hand gesetzte',
    },
    handlingFeePercent: { label: 'Handlingsfee (%)', type: 'decimal', group: 'billing', help: 'Zuschlag auf jede Rechnung, z. B. bei Weiterberechnung' },
    retentionPercent: { label: 'Sicherheitseinbehalt (%)', type: 'decimal', group: 'billing', help: 'Vom Kunden vereinbarter Einbehalt, z. B. 5 – gilt für die Rechnungen zum Auftrag. Vorgabe vom Kunden' },
    retentionYears: { label: 'Gewährleistung (Jahre)', type: 'int', group: 'billing', showIf: { retentionPercent: { not: null } }, help: 'So lange läuft der Einbehalt ab Leistungsende; leer = Vorgabe des Kunden, sonst 5' },
    amountUntaxed: { label: 'Auftragswert (netto)', type: 'money', readonly: true, list: true, group: 'billing' },
    amountInvoiced: { label: 'Berechnet (netto)', type: 'money', readonly: true, list: true, group: 'billing' },
    lineIds: { label: 'Positionen', type: 'one2many', relation: 'sale_order_line', inverse: 'orderId', group: 'lines' },
    measurementIds: { label: 'Aufmaße', type: 'one2many', relation: 'measurement', inverse: 'orderId', group: 'docs' },
    invoiceIds: { label: 'Rechnungen', type: 'one2many', relation: 'invoice', inverse: 'orderId', group: 'docs' },
    guaranteeIds: { label: 'Bürgschaften', type: 'one2many', relation: 'guarantee', inverse: 'saleOrderId', group: 'docs' },
    acceptanceIds: { label: 'Abnahmen', type: 'one2many', relation: 'acceptance', inverse: 'saleOrderId', group: 'docs' },
    defectIds: { label: 'Mängel', type: 'one2many', relation: 'defect', inverse: 'saleOrderId', group: 'docs' },
    changeOrderIds: { label: 'Nachträge', type: 'one2many', relation: 'change_order', inverse: 'orderId', group: 'docs' },
    printLongText: { label: 'Langtexte drucken', type: 'bool', group: 'lines', help: 'Aus = Kurztext-Angebot: im PDF nur die Beschreibung (Kurztext) der Positionen' },
    introText: {
      label: 'Einleitungstext',
      type: 'text',
      group: 'notes',
      widget: 'snippet:intro:sale_order',
      help: 'Leer = Standardtext für Angebot bzw. Auftragsbestätigung (Textbausteine). Platzhalter wie {kunde} werden beim Drucken gefüllt',
    },
    footerText: { label: 'Schlusstext', type: 'text', group: 'notes', widget: 'snippet:footer:sale_order', help: 'Steht nach der Summe; leer = Standardtext (falls festgelegt)' },
    notes: { label: 'Interne Notizen', type: 'text', group: 'notes' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
    ...ORDER_CALC_FIELDS,
  },
  pdfAddress: (r) => [String((r._display as Record<string, string> | undefined)?.partnerId ?? '')],
  actions: [
    {
      key: 'lv',
      label: 'Leistungsverzeichnis',
      permission: 'read',
      async run(record) {
        return { message: 'Leistungsverzeichnis öffnen', url: `/auftraege/lv/${record.id}` };
      },
    },
    {
      key: 'gaebImport',
      label: 'GAEB-LV einlesen',
      visibleIf: { state: 'draft' },
      input: {
        replace: { label: 'Vorhandene Positionen ersetzen', type: 'bool', help: 'Nur nötig, wenn das Angebot schon Positionen hat – sie werden gelöscht' },
      },
      async run(record, input, ctx) {
        // neueste angehängte GAEB-Datei (X81–X86, auch .xml); GAEB 90/2000 nur, um klar abzulehnen
        const files = await ctx.tx
          .select({ id: attachments.id, name: attachments.name })
          .from(attachments)
          .where(and(eq(attachments.model, 'sale_order'), eq(attachments.recordId, record.id as number)))
          .orderBy(desc(attachments.id));
        const file = files.find((f) => /\.(x8[1-6]|xml|d8[1-6]|p8[1-6])$/i.test(f.name) && !/^GAEB-Angebot/i.test(f.name));
        if (!file) throw new UserError('Bitte zuerst die GAEB-Datei des Leistungsverzeichnisses (z. B. .X83) unter „Fotos und Dateien“ hinzufügen', 400);
        const [content] = await ctx.tx.select({ data: attachments.data }).from(attachments).where(eq(attachments.id, file.id));
        const r = await importGaeb(ctx.tx, record.id as number, { name: file.name, data: Buffer.from(content.data) }, { replace: input.replace === true, userId: ctx.user.id });
        const { parts, hints } = importSummary(r);
        await ctx.note(`GAEB-LV ${file.name} eingelesen (X${r.phase}, DA XML ${r.version}): ${parts}.${hints.length ? ` ${hints.join('. ')}.` : ''}`);
        return {
          message: `LV eingelesen (X${r.phase}): ${parts}${hints.length ? ` – ${hints.join('; ')}` : ''}. Preise unter „Leistungsverzeichnis“ eintragen.`,
          url: `/auftraege/lv/${record.id}`,
        };
      },
    },
    {
      key: 'gaebExport',
      label: 'GAEB-Angebot (X84)',
      visibleIf: { state: ['draft', 'sent'] },
      async run(record, _input, ctx) {
        const x = await exportX84(ctx.tx, record.id as number);
        const [file] = await ctx.tx
          .insert(attachments)
          .values({ model: 'sale_order', recordId: record.id as number, name: `GAEB-Angebot ${x.name}`, mimeType: 'application/xml', size: x.data.length, purpose: 'gaeb', data: x.data, createdBy: ctx.user.id })
          .returning({ id: attachments.id });
        const eur = (v: number) => v.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
        const diff = Math.abs(x.total - Number(record.amountUntaxed)) >= 0.01;
        await ctx.note(`Angebotsabgabe ${x.name} erzeugt: ${x.items} Positionen, Summe ${eur(x.total)} netto.`);
        return {
          message: `Angebotsabgabe (X84) mit ${x.items} Positionen über ${eur(x.total)} netto erzeugt${diff ? ` – weicht von der Angebotssumme ${eur(Number(record.amountUntaxed))} ab, weil die AVA mit den genauen LV-Mengen und Preisen nach Rabatt rechnet` : ''}`,
          download: file.id,
        };
      },
    },
    {
      key: 'send',
      label: 'Angebot versendet',
      visibleIf: { state: 'draft' },
      async run(record, _input, ctx) {
        if (!(await hasItems(ctx, record.id as number))) throw new UserError('Das Angebot hat noch keine Positionen');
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
        if (!(await hasItems(ctx, record.id as number))) throw new UserError('Der Auftrag hat noch keine Positionen');
        const others = await leadSiblings(ctx.tx, { id: record.id as number, leadId: (record.leadId as number) ?? null, leadVariant: record.leadVariant !== false });
        await ctx.set({ state: 'confirmed' });
        const late = expiredQuote(record.validUntil as string | null);
        if (late) await ctx.note(late);
        if (others) await ctx.note(`Andere Angebote zum Lead – ${others}.`);
        return `Auftrag beauftragt – jetzt können Aufmaße und Rechnungen erstellt werden${others ? `. ${others}` : ''}${late ? `. ${late}` : ''}`;
      },
    },
    {
      key: 'measure',
      module: 'measurement',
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
            ['voucher', 'Je Aufgabe / Kundenreferenz einzeln'],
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
        const eur = (v: number) => v.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
        let hint = '';
        if (input.invoiceType === 'final') {
          const [inv] = await ctx.tx.select({ total: invoices.amountTotal }).from(invoices).where(eq(invoices.id, id));
          if (Number(inv.total) < 0) hint = ` – die Abschläge übersteigen die Leistung: Guthaben des Kunden ${eur(-Number(inv.total))}, nach dem Buchen offen als Erstattung`;
        } else if (input.invoiceType !== 'down_payment') {
          // Abschläge zieht nur die Schlussrechnung ab: Wer mit normalen Rechnungen alles abrechnet, muss sie trotzdem stellen
          const ids = [record.id as number, ...((input.extraOrderIds as number[]) ?? [])];
          const dps = await openDownPayments(ctx.tx, ids);
          if (dps.length) {
            const list = dps.map((d) => d.number).join(', ');
            hint = ` – Achtung: ${dps.length === 1 ? 'der Abschlag' : 'die Abschläge'} ${list} ${dps.length === 1 ? 'ist' : 'sind'} noch nicht verrechnet. Abgezogen wird erst mit der Schlussrechnung; ist dies die letzte Rechnung, bitte stattdessen „Schlussrechnung“ wählen`;
            await ctx.tx.insert(messages).values({ model: 'invoice', recordId: id, body: `Hinweis: Abschlag ${list} ist noch nicht verrechnet – er wird erst mit der Schlussrechnung abgezogen.`, createdBy: ctx.user.id });
          }
        }
        return { message: `Rechnungsentwurf erstellt – bitte prüfen und buchen${hint}`, open: { model: 'invoice', id } };
      },
    },
    {
      key: 'done',
      label: 'Abschließen',
      visibleIf: { state: 'confirmed' },
      confirm: 'Auftrag abschließen? Danach sind keine Aufmaße und Rechnungen mehr möglich.',
      async run(record, _input, ctx) {
        await openWorkOf(ctx, record.id as number, 'abschließen');
        // nicht verrechnete Abschläge: nach dem Abschluss ließe sich keine Schlussrechnung mehr buchen – der Kunde zahlte sie doppelt
        const dps = await openDownPayments(ctx.tx, [record.id as number]);
        if (dps.length) {
          throw new UserError(
            `${dps.length === 1 ? 'Der Abschlag' : 'Die Abschläge'} ${dps.map((d) => d.number).join(', ')} ${dps.length === 1 ? 'ist' : 'sind'} noch nicht verrechnet – bitte zuerst die Schlussrechnung erstellen und buchen. Sie zieht die Abschläge ab, auch wenn keine Leistung mehr offen ist.`,
            409,
          );
        }
        await ctx.set({ state: 'done' });
        const open = Number(record.amountUntaxed ?? 0) - Number(record.amountInvoiced ?? 0);
        return open > 0.005
          ? `Auftrag abgeschlossen – ${open.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' })} des Auftragswerts wurden nicht berechnet`
          : 'Auftrag abgeschlossen';
      },
    },
    {
      key: 'reprice',
      label: 'Preise aus Preisliste',
      visibleIf: { state: ['draft', 'sent'] },
      input: { all: { label: 'Auch von Hand gesetzte Preise und Rabatte ersetzen', type: 'bool' } },
      async run(record, input, ctx) {
        const n = await repriceLines(ctx.tx, 'order', record.id as number, { listId: record.priceListId as number | null, day: record.date as string, all: input.all === true, userId: ctx.user.id });
        if (n) await ctx.note(`Preise von ${n} Position${n === 1 ? '' : 'en'} aus der Preisliste übernommen`);
        return n ? `${n} Position${n === 1 ? '' : 'en'} neu berechnet` : 'Alle Preise stimmen schon';
      },
    },
    {
      key: 'cancel',
      label: 'Stornieren',
      visibleIf: { state: ['draft', 'sent', 'confirmed'] },
      confirm: 'Auftrag stornieren?',
      async run(record, _input, ctx) {
        // gebuchte Rechnungen zum Auftrag (auch nur Fremdkosten oder Abschläge), nicht nur der berechnete Auftragswert
        // zwei EXISTS statt OR in einer Abfrage: so nutzt jede Hälfte ihren Index, statt alle gebuchten Rechnungen zu lesen
        const id = record.id as number;
        const [{ billed }] = (
          await ctx.tx.execute(sql`SELECT EXISTS (SELECT 1 FROM invoices i WHERE i.order_id = ${id} AND i.state IN ('posted', 'paid'))
                                   OR EXISTS (SELECT 1 FROM sale_order_lines ol
                                              JOIN invoice_lines il ON il.order_line_id = ol.id AND il.active
                                              JOIN invoices i ON i.id = il.invoice_id AND i.state IN ('posted', 'paid')
                                              WHERE ol.order_id = ${id}) AS billed`)
        ).rows as { billed: boolean }[];
        if (billed || Number(record.amountInvoiced) !== 0) throw new UserError('Der Auftrag ist bereits (teilweise) berechnet und kann nicht storniert werden', 409);
        await openWorkOf(ctx, record.id as number, 'stornieren');
        await ctx.set({ state: 'cancel' });
        return 'Auftrag storniert';
      },
    },
    ...ORDER_CALC_ACTIONS,
  ],
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('sale_order');
      if (data.paymentTermDays == null && data.partnerId) {
        const [p] = await ctx.tx.select({ days: partners.paymentTermDays }).from(partners).where(eq(partners.id, data.partnerId as number));
        data.paymentTermDays = p?.days ?? null;
      }
      if (data.priceListId === undefined) data.priceListId = await partnerPriceList(ctx.tx, data.partnerId, data.companyId);
    },
    async beforeWrite(data, old, ctx) {
      if (['done', 'cancel'].includes(old.state as string)) throw new UserError('Der Auftrag ist abgeschlossen bzw. storniert', 409);
      await followPriceList(data, old, ctx, 'order');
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
  companyVia: 'orderId',
  displayField: 'description',
  order: 'sequence',
  hideInMenu: true,
  fields: lineFields(
    {
      orderId: { label: 'Auftrag', type: 'many2one', relation: 'sale_order', required: true, list: true },
      displayType: {
        label: 'Zeilenart',
        type: 'selection',
        options: LINE_TYPES,
        help: 'Überschrift (Titel, Los) gliedert das Angebot und bekommt eine Zwischensumme; ein Hinweistext steht ohne Menge und Preis zwischen den Positionen',
      },
      positionNo: { label: 'OZ', type: 'char', maxLength: 30, list: true, search: true, help: 'Ordnungszahl wie im Leistungsverzeichnis, z. B. 01.02.0010 – leer = fortlaufend nummeriert' },
    },
    {
      level: { label: 'Gliederungsebene', type: 'int', showIf: { displayType: 'section' }, help: '1 = Titel/Los, 2 = Untertitel …' },
      longText: { label: 'Langtext', type: 'text', widget: 'snippet:line', help: 'Steht im Angebot unter der Beschreibung (Kurztext)' },
      taxNoteId: { label: 'Steuerhinweis', type: 'many2one', relation: 'tax_note', readonly: true, showIf: { displayType: 'item' }, help: 'Aus dem Produkt, wenn der Steuersatz passt – der Hinweis steht dann auf der Rechnung' },
      optional: {
        label: 'Wahlposition',
        type: 'bool',
        list: true,
        showIf: { displayType: 'item' },
        help: 'Steht im Angebot gesondert und zählt nicht zur Summe. Nimmt der Kunde sie dazu, Haken vor dem Beauftragen entfernen – sonst entfällt sie.',
      },
      qtyMeasured: { label: 'Aufgemessen', type: 'decimal', readonly: true, list: true, showIf: { displayType: 'item' } },
      qtyInvoiced: { label: 'Berechnet', type: 'decimal', readonly: true, list: true, showIf: { displayType: 'item' } },
      ...priceSourceFields,
      changeOrderId: { label: 'Aus Nachtrag', type: 'many2one', relation: 'change_order', readonly: true, showIf: { changeOrderId: { not: null } } },
      ...LINE_CALC_FIELDS,
    },
    { displayType: 'item' },
  ),
  hooks: {
    async beforeCreate(data, ctx) {
      await orderOpen(ctx, data.orderId as number);
      if (!data.displayType || data.displayType === 'item') {
        await priceFromList(data, null, ctx, await orderPricing(ctx, data.orderId as number));
        await fromProduct(data, ctx);
        if (data.quantity === undefined || data.quantity === null || data.quantity === '') throw new UserError('Bitte die Menge angeben', 400, { quantity: 'Pflichtfeld' });
      } else structureLine(data);
      needDescription(data);
    },
    async beforeWrite(data, old, ctx) {
      await orderOpen(ctx, (data.orderId ?? old.orderId) as number);
      if ((data.displayType ?? old.displayType) !== 'item') structureLine(data);
      else {
        await priceFromList(data, old, ctx, await orderPricing(ctx, (data.orderId ?? old.orderId) as number));
        if (data.productId && data.productId !== old.productId) await fromProduct(data, ctx);
      }
      if (data.description === '' || (data.description === null && !(data.productId ?? old.productId))) needDescription(data);
    },
  },
});

/** Überschrift oder Hinweistext: ohne Produkt, Menge und Preis (die Datenbank prüft es ebenso) */
function structureLine(data: Record<string, unknown>) {
  Object.assign(data, { productId: null, quantity: '0', unitPrice: '0', discount: '0', optional: false, priceRuleId: null, priceManual: false });
}


async function orderPricing(ctx: HookContext, orderId: number) {
  const [o] = await ctx.tx.select({ listId: saleOrders.priceListId, day: saleOrders.date }).from(saleOrders).where(eq(saleOrders.id, orderId));
  return { listId: o?.listId ?? null, day: o?.day ?? null };
}

/**
 * Auftrag oder Rechnung: neuer Kunde = dessen Preisliste (wenn bisher die des alten Kunden galt); andere Preisliste im
 * Angebot bzw. Rechnungsentwurf = Preise der Positionen neu (außer von Hand gesetzte).
 */
async function followPriceList(data: Record<string, unknown>, old: Record<string, unknown>, ctx: HookContext, kind: 'order' | 'invoice') {
  const company = data.companyId ?? old.companyId;
  if (data.partnerId !== undefined && data.partnerId !== old.partnerId && data.priceListId === undefined) {
    const before = await partnerPriceList(ctx.tx, old.partnerId, company);
    if ((old.priceListId ?? null) === before) data.priceListId = await partnerPriceList(ctx.tx, data.partnerId, company);
  }
  if (data.priceListId === undefined || (data.priceListId ?? null) === (old.priceListId ?? null)) return;
  const open = kind === 'order' ? ['draft', 'sent'].includes(old.state as string) : old.state === 'draft';
  if (!open) return;
  const day = (kind === 'order' ? (data.date ?? old.date) : (data.invoiceDate ?? old.invoiceDate)) as string | null;
  // die Änderung der Preisliste steht im Verlauf des Belegs; die Positionen folgen ihr
  await repriceLines(ctx.tx, kind, old.id as number, { listId: (data.priceListId as number | null) ?? null, day, userId: ctx.user.id });
}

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
    if (ol.displayType !== 'item') throw new UserError('Überschriften und Hinweistexte werden nicht aufgemessen – bitte eine Position wählen', 400, { orderLineId: 'Keine Position' });
    data.unitPrice = ol.unitPrice;
    if (!data.productId && !old.productId) data.productId = ol.productId;
    if (!data.description && !old.description) data.description = withOz(ol).slice(0, 500);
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
  companyVia: 'measurementId',
  displayField: 'description',
  hideInMenu: true,
  readonlyIf: { locked: true },
  fields: {
    measurementId: { label: 'Aufmaß', type: 'many2one', relation: 'measurement', required: true },
    orderLineId: { label: 'Auftragsposition', type: 'many2one', relation: 'sale_order_line', help: 'Leer = Nachtrag, wird nicht berechnet', domain: { orderId: 'measurementId.orderId', displayType: '=item' } },
    productId: { label: 'Produkt / Leistung', type: 'many2one', relation: 'product' },
    description: { label: 'Beschreibung', type: 'char', maxLength: 500, list: true, search: true },
    taskId: { label: 'Aufgabe / Beleg', type: 'many2one', relation: 'task' },
    voucherNumber: { label: 'Belegnummer', type: 'char', maxLength: 50, list: true, search: true },
    formEntryId: { label: 'Aus Formular', type: 'many2one', relation: 'form_entry', readonly: true },
    formFieldKey: { label: 'Formularfeld', type: 'char', readonly: true, hidden: true },
    sheetId: { label: 'Aus Aufmaßblatt', type: 'many2one', relation: 'measurement_sheet', readonly: true },
    quantity: { label: 'Menge', type: 'decimal', required: true, list: true },
    uomId: { label: 'Einheit', type: 'many2one', relation: 'uom', list: true },
    unitPrice: { label: 'Einzelpreis', type: 'money', readonly: true, list: true, help: 'aus der Auftragsposition' },
    discount: { label: 'Rabatt (%)', type: 'decimal', readonly: true, help: 'aus der Auftragsposition' },
    subtotal: { label: 'Betrag', type: 'money', readonly: true, help: 'Menge × Einzelpreis abzüglich Rabatt' },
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
    { key: 'refs', label: 'Bezüge und Zahlungsbedingungen' },
    { key: 'lines', label: 'Positionen' },
    { key: 'security', label: 'Sicherheitseinbehalt' },
    { key: 'payments', label: 'Zahlungen' },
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
    priceListId: { label: 'Preisliste', type: 'many2one', relation: 'price_list', group: 'main', showIf: { state: 'draft' }, help: 'Kundenpreise für frei hinzugefügte Positionen; aus Auftrag bzw. Kunde' },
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
    serviceContractId: { label: 'Aus Vertrag', type: 'many2one', relation: 'service_contract', readonly: true, group: 'refs' },
    paymentMethod: {
      label: 'Zahlart',
      type: 'selection',
      options: [
        ['transfer', 'Überweisung'],
        ['debit', 'SEPA-Lastschrift'],
      ],
      list: true,
      group: 'refs',
      help: 'Kommt vom Kunden; Lastschrift-Rechnungen sammelt der Lastschrift-Lauf ein',
    },
    debitRunId: { label: 'Lastschrift-Lauf', type: 'many2one', relation: 'debit_run', readonly: true, group: 'refs' },
    businessAreaId: { label: 'Geschäftsbereich', type: 'many2one', relation: 'business_area', group: 'refs', help: 'Leer = aus Auftrag oder Projekt' },
    customerRef: { label: 'Bestellnummer des Kunden', type: 'char', maxLength: 100, search: true, group: 'refs' },
    frameOrderRef: { label: 'Rahmenbestellnummer', type: 'char', maxLength: 100, group: 'refs' },
    reverseCharge: { label: 'Steuerschuldnerschaft § 13b UStG', type: 'bool', group: 'refs' },
    paymentTermDays: { label: 'Zahlungsziel (Tage)', type: 'int', group: 'refs' },
    dueDate: { label: 'Fällig am', type: 'date', list: true, group: 'refs', help: 'Leer = Rechnungsdatum + Zahlungsziel' },
    skontoDays: { label: 'Skonto bei Zahlung binnen (Tage)', type: 'int', group: 'refs', help: 'Leer = kein Skonto; vom Kunden übernommen' },
    skontoPercent: { label: 'Skonto (%)', type: 'decimal', group: 'refs' },
    skontoUntil: { label: 'Skonto bis', type: 'date', readonly: true, group: 'refs' },
    skontoAmount: { label: 'Skontobetrag', type: 'money', readonly: true, group: 'refs' },
    sentAt: { label: 'Per E-Mail gesendet', type: 'datetime', readonly: true, group: 'refs' },
    sentTo: { label: 'Gesendet an', type: 'char', readonly: true, group: 'refs' },
    amountPaid: { label: 'Gezahlt', type: 'money', readonly: true, group: 'payments' },
    amountResidual: { label: 'Offen', type: 'money', readonly: true, list: true, group: 'payments', help: 'Brutto abzüglich Zahlungen, Skonto und Ausbuchungen' },
    amountDue: {
      label: 'Jetzt fällig',
      type: 'money',
      readonly: true,
      group: 'payments',
      showIf: { retentionPercent: { not: null }, state: ['posted', 'paid'] },
      help: 'Offen ohne den noch laufenden Sicherheitseinbehalt – das wird gemahnt und eingezogen',
    },
    retentionPercent: {
      label: 'Sicherheitseinbehalt (%)',
      type: 'decimal',
      group: 'security',
      showIf: { kind: 'invoice' },
      help: 'Vom Kunden vereinbarter Einbehalt, z. B. 5 – beim Buchen vom Bruttobetrag berechnet und auf der Rechnung ausgewiesen. Vorgabe aus Auftrag bzw. Kunde',
    },
    retentionAmount: { label: 'Einbehalt', type: 'money', readonly: true, group: 'security', showIf: { retentionPercent: { not: null }, state: ['posted', 'paid'] } },
    retentionHeld: { label: 'Davon noch einbehalten', type: 'money', readonly: true, group: 'security', showIf: { retentionPercent: { not: null }, state: ['posted', 'paid'] } },
    retentionUntil: {
      label: 'Einbehalt bis',
      type: 'date',
      group: 'security',
      showIf: { retentionPercent: { not: null } },
      help: 'Ende der Gewährleistung – leer = Leistungsende (sonst Rechnungsdatum) plus Gewährleistungsjahre aus Auftrag, Kunde, sonst 5',
    },
    retentionReleasedOn: { label: 'Einbehalt freigegeben am', type: 'date', readonly: true, group: 'security', showIf: { retentionReleasedOn: { not: null } } },
    retentionGuaranteeId: { label: 'Abgelöst durch Bürgschaft', type: 'many2one', relation: 'guarantee', readonly: true, group: 'security', showIf: { retentionGuaranteeId: { not: null } } },
    paidAt: { label: 'Bezahlt am', type: 'date', readonly: true, group: 'payments' },
    paymentIds: { label: 'Zahlungen', type: 'one2many', relation: 'invoice_payment', inverse: 'invoiceId', group: 'payments' },
    dunningLevel: { label: 'Mahnstufe', type: 'int', readonly: true, list: true, group: 'refs', help: '1 = Zahlungserinnerung, 2 = 1. Mahnung, 3 = letzte Mahnung' },
    dunnedAt: { label: 'Zuletzt gemahnt am', type: 'date', readonly: true, group: 'refs' },
    dunningFees: { label: 'Mahngebühren verlangt', type: 'money', readonly: true, group: 'refs', help: 'Summe der Gebühren aus den Mahnschreiben – nicht Teil des Rechnungsbetrags' },
    dunningFeesPaid: { label: 'Mahngebühren bezahlt', type: 'money', readonly: true, group: 'refs' },
    postedAt: { label: 'Gebucht am', type: 'datetime', readonly: true, group: 'refs' },
    reversalOfId: { label: 'Storno zu', type: 'many2one', relation: 'invoice', readonly: true, group: 'refs' },
    lineIds: { label: 'Positionen', type: 'one2many', relation: 'invoice_line', inverse: 'invoiceId', group: 'lines' },
    introText: { label: 'Einleitung', type: 'text', group: 'texts', widget: 'snippet:intro:invoice', help: 'Platzhalter wie {nummer} oder {faellig_am} werden beim Drucken gefüllt' },
    footerText: { label: 'Schlusstext', type: 'text', group: 'texts', widget: 'snippet:footer:invoice' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
  },
  actions: [
    {
      key: 'reprice',
      label: 'Preise aus Preisliste',
      visibleIf: { state: 'draft' },
      input: { all: { label: 'Auch von Hand gesetzte Preise und Rabatte ersetzen', type: 'bool' } },
      async run(record, input, ctx) {
        const n = await repriceLines(ctx.tx, 'invoice', record.id as number, { listId: record.priceListId as number | null, day: record.invoiceDate as string | null, all: input.all === true, userId: ctx.user.id });
        if (n) await ctx.note(`Preise von ${n} Position${n === 1 ? '' : 'en'} aus der Preisliste übernommen`);
        return n ? `${n} Position${n === 1 ? '' : 'en'} neu berechnet (Positionen aus Auftrag oder Aufmaß behalten ihren Preis)` : 'Alle Preise stimmen schon';
      },
    },
    {
      key: 'post',
      label: 'Buchen',
      primary: true,
      visibleIf: { state: 'draft' },
      confirm: 'Rechnung jetzt buchen? Sie erhält eine fortlaufende Nummer und ist danach unveränderbar (GoBD). Korrekturen nur noch per Storno.',
      async run(record, _input, ctx) {
        const check = postingProblems(await loadInvoice(ctx.tx, record.id as number));
        if (check.errors.length) throw new UserError(`Noch nicht buchbar: ${check.errors.join('; ')}`, 409);
        await ctx.set({ state: 'posted' });
        const warnings = [...check.hints, ...(await archiveInvoice(ctx.tx, record.id as number, ctx.user)).filter((w) => !/fehlt|unvollständig/.test(w))];
        // Rechnungsdatum in einem schon an DATEV übergebenen Zeitraum: gleich sagen, nicht erst beim nächsten Export
        const late = (
          await ctx.tx.execute(sql`SELECT to_char(c.datev_invoices_until, 'DD.MM.YYYY') AS until FROM invoices i JOIN companies c ON c.id = i.company_id
                                   WHERE i.id = ${record.id as number} AND i.invoice_date <= c.datev_invoices_until`)
        ).rows[0] as { until: string } | undefined;
        const datevHint = late
          ? `Achtung: Ausgangsrechnungen sind bis ${late.until} schon an DATEV übergeben – diese Rechnung liegt davor. Sie kommt nur mit, wenn der nächste Export ihr Datum einschließt; bitte das Steuerbüro informieren.`
          : null;
        if (datevHint) await ctx.note(datevHint);
        // weit zurückdatiert oder außerhalb der Datumsfolge: gleich sagen (Logikprüfung 2, Punkt 9)
        const dateHint = await postedDateHint(ctx.tx, record.id as number);
        if (dateHint) await ctx.note(dateHint);
        const [inv] = await ctx.tx.select({ number: invoices.number }).from(invoices).where(eq(invoices.id, record.id as number));
        await ctx.note(`Gebucht als ${inv.number}. PDF und XRechnung archiviert.${warnings.length ? `\nHinweise: ${warnings.join('; ')}` : ''}`);
        return `Gebucht als ${inv.number}${warnings.length ? ` – ${warnings.length} Hinweis${warnings.length > 1 ? 'e' : ''} im Verlauf` : ''}${dateHint ? ` – ${dateHint}` : ''}${datevHint ? ` – ${datevHint}` : ''}`;
      },
    },
    {
      key: 'pay',
      label: 'Zahlung erfassen',
      primary: true,
      visibleIf: { state: 'posted' },
      requires: 'invoice_payment.create',
      input: {
        date: { label: 'Zahlungseingang am', type: 'date', required: true },
        amount: { label: 'Betrag', type: 'money', required: true, help: 'Teilzahlungen sind möglich. Was über den offenen Betrag hinausgeht, gleicht offene Mahngebühren aus.' },
        rest: {
          label: 'Rest',
          type: 'selection',
          options: [
            ['open', 'bleibt offen'],
            ['skonto', 'ist Skonto'],
            ['difference', 'als Differenz ausbuchen'],
            ['bad_debt', 'Forderungsausfall'],
            ['construction_tax', 'Bauabzugsteuer (Kunde behält 15 % ein)'],
          ],
          help: 'Was mit dem Unterschied zum offenen Betrag passiert. Bauabzugsteuer: der Kunde zahlt 85 % und führt 15 % an unser Finanzamt ab – ausgeglichen wird der zur Zahlung passende Abzug',
        },
        note: { label: 'Bemerkung', type: 'char', maxLength: 300 },
      },
      defaults: async (record, ctx) => {
        const d = today();
        // fällig ohne laufenden Sicherheitseinbehalt (bleibt offen, bis er freigegeben ist)
        const residual = Number(record.amountDue ?? record.amountResidual ?? 0);
        // Skonto insgesamt höchstens einmal: schon abgezogenes zählt mit (Logikprüfung 2, Punkt 10)
        const [{ taken }] = (await ctx.tx.execute(sql`SELECT ${skontoTakenSql(record.id as number)}::float8 AS taken`)).rows as { taken: number }[];
        const sk = record.skontoUntil && d <= (record.skontoUntil as string) ? Math.max(0, Math.min(Number(record.skontoAmount ?? 0) - Number(taken), residual)) : 0;
        // nach Mahnungen: offener Betrag samt Mahngebühren (wie im Mahnschreiben)
        const fees = sk > 0 ? 0 : openDunningFees(record as { dunningFees: string | null; dunningFeesPaid: string | null });
        return { date: d, amount: (residual - sk + fees).toFixed(2), rest: sk > 0 ? 'skonto' : 'open' };
      },
      async run(record, input, ctx) {
        const residual = Number(record.amountResidual ?? 0);
        const amount = Math.round(Number(input.amount) * 100) / 100;
        if (!(amount >= 0)) throw new UserError('Betrag angeben', 400, { amount: 'Pflicht' });
        // über den offenen Betrag hinaus: offene Mahngebühren (mehr lehnt die Datenbank ab)
        const fees = openDunningFees(record as { dunningFees: string | null; dunningFeesPaid: string | null });
        const fee = amount > residual && fees > 0 ? Math.min(fees, Math.round((amount - residual) * 100) / 100) : 0;
        const toInvoice = Math.round((amount - fee) * 100) / 100;
        const rest = Math.round((residual - toInvoice) * 100) / 100;
        const reason = input.rest as string | null;
        // Bauabzugsteuer: 15 % der Gegenleistung zur Zahlung (Zahlung = 85 %); ein größerer Rest bleibt offen
        const writeoff = rest > 0 && reason && reason !== 'open' ? (reason === 'construction_tax' ? Math.min(rest, splitCash(toInvoice).tax) : rest) : 0;
        if (amount === 0 && !writeoff) throw new UserError('Betrag angeben', 400, { amount: 'Pflicht' });
        const { invoice } = await addPayment(ctx.tx, ctx.user, record.id as number, {
          date: input.date as string,
          amount: toInvoice,
          fee,
          writeoff,
          writeoffReason: writeoff ? (reason as NonNullable<PaymentInput['writeoffReason']>) : null,
          note: (input.note as string) || null,
        });
        return invoice.state === 'paid' ? (isRefund(invoice) ? 'Erstattet' : 'Bezahlt') : `${isRefund(invoice) ? 'Teilerstattung' : 'Teilzahlung'} erfasst – offen noch ${Number(invoice.amountResidual).toLocaleString('de-DE', { style: 'currency', currency: 'EUR' })}`;
      },
    },
    {
      key: 'send',
      label: 'Per E-Mail senden',
      visibleIf: { state: ['posted', 'paid', 'cancelled'] },
      input: {
        to: { label: 'An', type: 'char', required: true, maxLength: 500, help: 'Mehrere Adressen mit Komma trennen' },
        subject: { label: 'Betreff', type: 'char', required: true, maxLength: 300 },
        message: { label: 'Text', type: 'text', required: true },
        attachXml: { label: 'XRechnung zusätzlich als XML anhängen', type: 'bool', help: 'Für öffentliche Auftraggeber und Empfänger, die nur XML einlesen' },
      },
      defaults: (record, ctx) => invoiceMailDefaults(ctx.tx, record.id as number),
      async run(record, input, ctx) {
        const m = await sendInvoiceMail(ctx.tx, ctx.user, record.id as number, input as never);
        return `Wird an ${m.to.join(', ')} gesendet`;
      },
    },
    {
      key: 'dun',
      label: 'Mahnen',
      visibleIf: { state: 'posted', kind: 'invoice' },
      input: {
        sendMail: { label: 'Per E-Mail senden', type: 'bool', help: 'Mahnschreiben und Rechnung an die Rechnungsadresse des Kunden' },
        to: { label: 'An', type: 'char', maxLength: 500, showIf: { sendMail: true } },
      },
      defaults: async (record, ctx) => {
        const d = await invoiceMailDefaults(ctx.tx, record.id as number);
        return { sendMail: mailConfigured() && !!d.to, to: d.to };
      },
      async run(record, input, ctx) {
        if (Number(record.amountTotal) < 0) throw new UserError('Die Rechnung ist ein Guthaben des Kunden – offen ist die Erstattung, gemahnt wird nicht', 409);
        const due = record.dueDate as string | null;
        if (!due || due >= today()) throw new UserError('Die Rechnung ist noch nicht fällig', 409);
        if (!(Number(record.amountDue ?? record.amountResidual) > 0)) {
          throw new UserError('Offen ist nur noch der Sicherheitseinbehalt – er ist noch nicht fällig. Nach Ablauf „Einbehalt freigeben“, dann mahnen', 409);
        }
        const level = Number(record.dunningLevel ?? 0);
        if (level >= 3) throw new UserError('Die letzte Mahnung ist bereits verschickt – bitte Inkasso oder Mahnbescheid prüfen', 409);
        const next = (level + 1) as 1 | 2 | 3;
        const tooSoon = level > 0 ? dunningTooSoon(record.dunnedAt as string | null, today()) : null;
        if (tooSoon) throw new UserError(tooSoon, 409);
        // Lastschrift schon in einem Lauf (noch nicht ausgeführt): erst einziehen lassen bzw. herausnehmen, nicht mahnen
        const pending = (
          await ctx.tx.execute(sql`SELECT r.number FROM debit_run_lines l JOIN debit_runs r ON r.id = l.run_id WHERE l.invoice_id = ${record.id as number} AND r.state = 'draft' LIMIT 1`)
        ).rows[0] as { number: string } | undefined;
        if (pending) throw new UserError(`Die Rechnung steht im Lastschrift-Lauf ${pending.number}, der noch nicht ausgeführt ist – erst einziehen oder aus dem Lauf nehmen, dann mahnen`, 409);
        const letter = await dunningLetter(ctx.tx, record.id as number, next);
        const id = await ctx.attach({ name: letter.fileName, mimeType: 'application/pdf', data: letter.pdf, purpose: 'dunning' });
        await ctx.set({ dunningLevel: next, dunnedAt: today(), dunningFees: (Number(record.dunningFees ?? 0) + letter.fee).toFixed(2) });
        await ctx.note(`${letter.title} erstellt${letter.fee ? ` (Mahngebühr ${letter.fee.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' })})` : ''}.`);
        if (input.sendMail) {
          const m = await dunningMailDefaults(ctx.tx, record.id as number, letter.title, letter.open);
          const sent = await sendDunningMail(ctx.tx, ctx.user, record.id as number, id, { ...m, to: (input.to as string) || m.to });
          return { message: `${letter.title} erstellt – wird an ${sent.to.join(', ')} gesendet` };
        }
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
    ...retentionActions('invoice'),
  ],
  listActions: [
    {
      key: 'datev',
      label: 'DATEV-Export',
      input: {
        from: { label: 'Rechnungsdatum von', type: 'date', required: true },
        to: { label: 'bis', type: 'date', required: true },
        includeExported: { label: 'Auch schon übergebene Belege', type: 'bool', help: 'Nur wenn die Datei verloren ging oder das Steuerbüro sie neu braucht – sonst entstehen doppelte Buchungen' },
      },
      defaults: () => {
        const n = new Date();
        const first = new Date(n.getFullYear(), n.getMonth() - 1, 1);
        const last = new Date(n.getFullYear(), n.getMonth(), 0);
        return { from: first.toLocaleDateString('sv-SE'), to: last.toLocaleDateString('sv-SE') };
      },
      async run(input, ctx) {
        if ((input.to as string) < (input.from as string)) throw new UserError('Das Enddatum liegt vor dem Anfang', 400, { to: 'Vor „von“' });
        const res = await datevExport(ctx.tx, ctx.user.companyId, input.from as string, input.to as string, { includeExported: !!input.includeExported, userId: ctx.user.id });
        return {
          message: [
            `${res.count} Buchungen aus ${res.documents} Belegen exportiert`,
            ...datevExportNotes(res),
            res.missingConsultant ? 'Hinweis: Berater- und Mandantennummer unter Einstellungen › Unternehmen eintragen' : '',
          ].filter(Boolean).join(' – '),
          file: { name: res.fileName, mimeType: 'text/csv', data: res.data },
        };
      },
    },
  ],
  async pdfDocument(record, { tx }) {
    const d = await loadInvoice(tx, record.id as number);
    const doc = invoiceDocument(d, (await loadLayout(tx, d.inv.companyId)).doc('invoice'));
    const archived = d.inv.state !== 'draft' ? await archivedPdf(tx, d.inv.id) : undefined;
    return { ...doc, archived };
  },
  hooks: {
    async beforeCreate(data, ctx) {
      if (data.partnerId) {
        const [p] = await ctx.tx.select().from(partners).where(eq(partners.id, data.partnerId as number));
        if (data.reverseCharge === undefined) data.reverseCharge = !!p?.reverseCharge;
        if (data.paymentTermDays == null) data.paymentTermDays = p?.paymentTermDays ?? null;
        if (data.skontoDays === undefined && p?.skontoDays) {
          data.skontoDays = p.skontoDays;
          data.skontoPercent = p.skontoPercent;
        }
      }
      if (data.priceListId === undefined) {
        const [o] = data.orderId ? await ctx.tx.select({ listId: saleOrders.priceListId }).from(saleOrders).where(eq(saleOrders.id, data.orderId as number)) : [];
        data.priceListId = o ? o.listId : await partnerPriceList(ctx.tx, data.partnerId, data.companyId);
      }
      if (data.kind !== 'credit_note') {
        const docs = snippetDocuments({ model: 'invoice', invoiceType: (data.invoiceType as string) ?? 'standard' });
        const area = (data.businessAreaId as number) ?? null;
        if (data.introText === undefined) data.introText = await defaultSnippet(ctx.tx, 'intro', docs, data.companyId as number, area);
        if (data.footerText === undefined) data.footerText = await defaultSnippet(ctx.tx, 'footer', docs, data.companyId as number, area);
      }
    },
    async beforeWrite(data, old, ctx) {
      if (old.state !== 'draft') throw new UserError('Die Rechnung ist gebucht und kann nicht mehr geändert werden', 409);
      await followPriceList(data, old, ctx, 'invoice');
    },
  },
});

export const invoiceLineModel = defineModel({
  name: 'invoice_line',
  label: 'Rechnungsposition',
  labelPlural: 'Rechnungspositionen',
  app: 'Faktura',
  table: invoiceLines,
  companyVia: 'invoiceId',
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
    taxNoteId: { label: 'Steuerhinweis', type: 'many2one', relation: 'tax_note', readonly: true },
    vendorBillLineId: { label: 'Weiterberechnet aus', type: 'many2one', relation: 'vendor_bill_line', readonly: true },
    locked: { label: 'Gesperrt', type: 'bool', readonly: true, hidden: true },
    ...priceSourceFields,
    },
  ),
  hooks: {
    async beforeCreate(data, ctx) {
      await priceFromList(data, null, ctx, await invoicePricing(ctx, data.invoiceId as number));
      await fromProduct(data, ctx);
      needDescription(data);
    },
    async beforeWrite(data, old, ctx) {
      const fixed = !!(old.orderLineId || old.measurementId || old.deductsInvoiceId || old.vendorBillLineId);
      await priceFromList(data, old, ctx, { ...(await invoicePricing(ctx, (data.invoiceId ?? old.invoiceId) as number)), fixed });
      if (data.productId && data.productId !== old.productId) await fromProduct(data, ctx);
    },
  },
});

async function invoicePricing(ctx: HookContext, invoiceId: number) {
  const [i] = await ctx.tx.select({ listId: invoices.priceListId, day: invoices.invoiceDate }).from(invoices).where(eq(invoices.id, invoiceId));
  return { listId: i?.listId ?? null, day: i?.day ?? null };
}
