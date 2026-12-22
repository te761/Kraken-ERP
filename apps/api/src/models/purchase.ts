/**
 * Einkauf und Materialanforderung (Stufe 6), angelehnt an Odoo Einkauf/Genehmigungen
 * (Freigabe erst ab Betrag, Lieferstatus fehlender Positionen).
 *
 *  Materialanforderung (Baustelle) → Freigabe ab Betrag → Beschaffen: aus dem Lager kommissionieren, Rest bestellen
 *  Bestellung → Freigabe ab Betrag (Vier-Augen, Freigabegrenze je Benutzer) → bestellt → Wareneingang
 *
 * Freigaberegeln, Sperren, Bestand und Lieferstatus setzt die Datenbank durch (Migration 0019).
 */
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Content } from 'pdfmake/interfaces';
import {
  materialRequestLines,
  materialRequests,
  partners,
  products,
  purchaseOrderLines,
  purchaseOrders,
  stockLocations,
  stockMoves,
  tasks,
  uoms,
} from '../db/schema';
import { UserError } from '../core/errors';
import { defineModel, HookContext, Options } from '../core/model';
import { addressOf, positionsTable, totalsBlock } from '../billing/invoicing';
import { formatDate, mm } from '../core/pdf';
import { arrange, infoRows, loadLayout, type ResolvedDoc } from '../core/printLayout';
import type { Tx } from '../db/client';
import { createBillAction } from './vendorbills';
import { bestSupplierItem } from '../stock/datanorm';

const TAX: Options = [
  ['19', '19 %'],
  ['7', '7 %'],
  ['0', '0 %'],
];
const num = (v: unknown) => Number(v ?? 0);

export const PURCHASE_STATES: Options = [
  ['draft', 'Entwurf'],
  ['to_approve', 'Wartet auf Freigabe'],
  ['approved', 'Freigegeben'],
  ['sent', 'Bestellt'],
  ['received', 'Geliefert'],
  ['cancelled', 'Storniert'],
];

export const DELIVERY_STATES: Options = [
  ['open', 'Noch nicht angefordert'],
  ['not_ordered', 'Nicht bestellt'],
  ['requested', 'Bestellung in Vorbereitung'],
  ['awaiting_approval', 'Wartet auf Freigabe'],
  ['ordered', 'Bestellt'],
  ['partial', 'Teilweise da'],
  ['in_stock', 'Im Lager verfügbar'],
  ['ready', 'Kommissioniert / abholbereit'],
  ['delivered', 'Ausgegeben'],
  ['cancelled', 'Abgebrochen'],
];

/* ───────────── Bestellung ───────────── */

/** Hauptlager des Unternehmens (oberster interner Lagerort) */
async function defaultLocation(tx: Tx, companyId: number | null | undefined) {
  const [l] = await tx
    .select({ id: stockLocations.id })
    .from(stockLocations)
    .where(and(eq(stockLocations.kind, 'internal'), eq(stockLocations.active, true), sql`(${stockLocations.companyId} = ${companyId ?? null} or ${stockLocations.companyId} is null or ${companyId ?? null}::int is null)`))
    .orderBy(sql`(${stockLocations.companyId} is not distinct from ${companyId ?? null}::int) desc`, sql`${stockLocations.parentId} nulls first`, asc(stockLocations.id))
    .limit(1);
  return l?.id ?? null;
}

async function loadPurchase(tx: Tx, id: number) {
  const [o] = await tx.select().from(purchaseOrders).where(eq(purchaseOrders.id, id));
  const [partner] = await tx.select().from(partners).where(eq(partners.id, o.partnerId));
  // Artikelnummer des Lieferanten, sonst die eigene Referenz
  const supplierCode = sql<string | null>`(SELECT si.code FROM supplier_items si WHERE si.product_id = ${purchaseOrderLines.productId}
    AND si.partner_id = ${o.partnerId} AND si.active AND si.code IS NOT NULL ORDER BY si.sequence, si.price NULLS LAST, si.id LIMIT 1)`;
  const lines = await tx
    .select({ l: purchaseOrderLines, uom: uoms.symbol, code: sql<string | null>`coalesce(${supplierCode}, ${products.defaultCode})` })
    .from(purchaseOrderLines)
    .leftJoin(uoms, eq(uoms.id, purchaseOrderLines.uomId))
    .leftJoin(products, eq(products.id, purchaseOrderLines.productId))
    .where(and(eq(purchaseOrderLines.orderId, id), eq(purchaseOrderLines.active, true)))
    .orderBy(asc(purchaseOrderLines.sequence), asc(purchaseOrderLines.id));
  const [loc] = o.locationId ? await tx.select().from(stockLocations).where(eq(stockLocations.id, o.locationId)) : [];
  return { o, partner, lines, loc };
}
export type LoadedPurchase = Awaited<ReturnType<typeof loadPurchase>>;

async function purchaseDocument(tx: Tx, id: number) {
  const d = await loadPurchase(tx, id);
  return buildPurchase(d, (await loadLayout(tx, d.o.companyId)).doc('purchase'));
}

export function buildPurchase({ o, partner, lines, loc }: LoadedPurchase, layout: ResolvedDoc) {
  const draft = ['draft', 'to_approve'].includes(o.state);
  const title = draft ? 'Anfrage' : 'Bestellung';
  const info = infoRows(
    layout,
    {
      number: o.number ?? '',
      date: formatDate(o.date),
      supplierRef: partner.creditorNumber ? (partner.ref ?? String(partner.creditorNumber)) : null,
      expectedDate: o.expectedDate ? formatDate(o.expectedDate) : null,
      location: loc?.name,
    },
    o.custom,
    { number: `${title}s-Nr.` },
  );
  // Artikelnummer steht vor der Beschreibung, solange sie keine eigene Spalte hat
  const codeColumn = layout.columns.some((c) => c.key === 'code');
  const body = arrange<Content>(layout, {
    salutation: [{ text: 'Sehr geehrte Damen und Herren,', margin: [0, 0, 0, mm(2)] }],
    intro: [{ text: draft ? 'bitte senden Sie uns ein Angebot über folgende Positionen:' : 'hiermit bestellen wir verbindlich:', margin: [0, 0, 0, mm(4)] }],
    positions: [
      positionsTable(
        lines.map(({ l, uom, code }) => ({
          description: code && !codeColumn ? `[${code}] ${l.description}` : l.description,
          discount: null,
          quantity: l.quantity,
          unitPrice: l.unitPrice,
          subtotal: l.subtotal,
          taxRate: l.taxRate,
          custom: l.custom,
          code,
          uom,
        })),
        layout,
      ),
    ],
    totals: [
      totalsBlock(
        lines.map(({ l }) => l),
        num(o.amountUntaxed),
        null,
        false,
        'Bestellwert',
      ),
    ],
    notes: [
      {
        stack: [
          'Bitte geben Sie unsere Bestellnummer auf Lieferschein und Rechnung an.',
          ...(o.expectedDate ? [`Bitte liefern Sie bis zum ${formatDate(o.expectedDate)}.`] : []),
          ...(o.notes ? [o.notes] : []),
        ].map((t) => ({ text: t, margin: [0, 0, 0, mm(1.5)] })),
        fontSize: 9,
      },
    ],
    greeting: [{ text: 'Mit freundlichen Grüßen', margin: [0, mm(3), 0, 0] }],
  });
  return { subject: `${title} ${o.number}`, recipient: addressOf(partner), info, body, fileName: `${title}_${o.number}.pdf` };
}

export const purchaseOrderModel = defineModel({
  name: 'purchase_order',
  label: 'Bestellung',
  labelPlural: 'Bestellungen',
  app: 'Einkauf',
  icon: 'cart',
  table: purchaseOrders,
  displayField: 'number',
  calendar: { start: 'expectedDate', title: ['partnerId', 'number'], color: 'partnerId', filter: 'partnerId', warn: { field: 'state', values: ['approved', 'sent'], overdue: true, label: 'überfällig' }, muted: { field: 'state', values: ['received', 'cancelled'] }, holidays: true },
  order: '-id',
  companyField: 'companyId',
  // „bestellt“ bleibt offen: Liefertermin, Notizen und „jetzt erhalten“ in den Positionen (den Rest sperrt die Datenbank)
  readonlyIf: { state: ['to_approve', 'approved', 'received', 'cancelled'] },
  groups: [
    { key: 'main', label: 'Bestellung' },
    { key: 'lines', label: 'Positionen' },
    { key: 'approval', label: 'Freigabe und Lieferung' },
  ],
  fields: {
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    partnerId: { label: 'Lieferant', type: 'many2one', relation: 'partner', required: true, list: true, group: 'main' },
    date: { label: 'Datum', type: 'date', required: true, list: true, group: 'main' },
    expectedDate: { label: 'Liefertermin', type: 'date', list: true, group: 'main' },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', list: true, group: 'main' },
    locationId: { label: 'Lieferort', type: 'many2one', relation: 'stock_location', group: 'main' },
    supplierRef: { label: 'Auftragsnummer des Lieferanten', type: 'char', maxLength: 100, search: true, group: 'main' },
    retentionPercent: { label: 'Sicherheitseinbehalt (%)', type: 'decimal', group: 'main', help: 'Vereinbarter Einbehalt, z. B. 5 – Vorgabe für die Eingangsrechnungen zur Bestellung. Vorgabe vom Lieferanten' },
    retentionYears: { label: 'Gewährleistung (Jahre)', type: 'int', group: 'main', showIf: { retentionPercent: { not: null } }, help: 'So lange läuft der Einbehalt ab Rechnungsdatum; leer = Vorgabe des Lieferanten, sonst 5' },
    amountUntaxed: { label: 'Netto', type: 'money', readonly: true, list: true, group: 'main' },
    amountTotal: { label: 'Brutto', type: 'money', readonly: true, group: 'main' },
    state: { label: 'Status', type: 'selection', readonly: true, options: PURCHASE_STATES, list: true, group: 'main' },
    receiptState: {
      label: 'Wareneingang',
      type: 'selection',
      readonly: true,
      list: true,
      group: 'main',
      options: [
        ['none', 'Offen'],
        ['partial', 'Teilweise'],
        ['full', 'Vollständig'],
      ],
    },
    billState: {
      label: 'Rechnung',
      type: 'selection',
      readonly: true,
      list: true,
      group: 'main',
      options: [
        ['none', 'Offen'],
        ['partial', 'Teilweise berechnet'],
        ['full', 'Berechnet'],
      ],
    },
    lineIds: { label: 'Positionen', type: 'one2many', relation: 'purchase_order_line', inverse: 'orderId', group: 'lines' },
    billIds: { label: 'Eingangsrechnungen', type: 'one2many', relation: 'vendor_bill', inverse: 'purchaseOrderId', group: 'approval' },
    guaranteeIds: { label: 'Bürgschaften', type: 'one2many', relation: 'guarantee', inverse: 'purchaseOrderId', group: 'approval' },
    requestedBy: { label: 'Angefordert von', type: 'many2one', relation: 'user', readonly: true, group: 'approval' },
    approvedBy: { label: 'Freigegeben von', type: 'many2one', relation: 'user', readonly: true, group: 'approval' },
    approvedAt: { label: 'Freigegeben am', type: 'datetime', readonly: true, group: 'approval' },
    rejectReason: { label: 'Ablehnungsgrund', type: 'char', readonly: true, group: 'approval' },
    notes: { label: 'Notizen', type: 'text', group: 'approval' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
  },
  pdfDocument: (record, { tx }) => purchaseDocument(tx, record.id as number),
  actions: [
    {
      key: 'submit',
      label: 'Bestellen',
      primary: true,
      visibleIf: { state: 'draft' },
      async run(record, _input, ctx) {
        const [line] = await ctx.tx.select({ id: purchaseOrderLines.id }).from(purchaseOrderLines).where(and(eq(purchaseOrderLines.orderId, record.id as number), eq(purchaseOrderLines.active, true))).limit(1);
        if (!line) throw new UserError('Die Bestellung hat keine Positionen');
        // unter der Schwelle direkt freigegeben (die Datenbank prüft), sonst zur Freigabe
        const [o] = await ctx.tx.select({ amount: purchaseOrders.amountUntaxed, company: purchaseOrders.companyId }).from(purchaseOrders).where(eq(purchaseOrders.id, record.id as number));
        const threshold = await approvalThreshold(ctx.tx, o.company);
        if (num(o.amount) < threshold) {
          await ctx.set({ state: 'approved' });
          await ctx.note(`Ohne Freigabe (unter ${threshold.toLocaleString('de-DE')} € netto).`);
          return { message: 'Freigegeben (unter der Freigabegrenze) – jetzt an den Lieferanten senden' };
        }
        await ctx.set({ state: 'to_approve' });
        await ctx.note(`Zur Freigabe gegeben (${num(o.amount).toLocaleString('de-DE', { style: 'currency', currency: 'EUR' })} netto, Freigabe ab ${threshold.toLocaleString('de-DE')} €).`);
        return 'Zur Freigabe gegeben';
      },
    },
    {
      key: 'approve',
      label: 'Freigeben',
      primary: true,
      visibleIf: { state: 'to_approve' },
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'approved' });
        await ctx.note(`Freigegeben von ${ctx.user.name}.`);
        return 'Freigegeben';
      },
    },
    {
      key: 'reject',
      label: 'Ablehnen',
      visibleIf: { state: 'to_approve' },
      input: { rejectReason: { label: 'Grund', type: 'char', required: true, maxLength: 500 } },
      async run(_record, input, ctx) {
        await ctx.set({ state: 'draft', rejectReason: input.rejectReason });
        await ctx.note(`Abgelehnt: ${input.rejectReason}`);
        return 'Abgelehnt – zurück im Entwurf';
      },
    },
    {
      key: 'send',
      label: 'Als bestellt markieren',
      primary: true,
      visibleIf: { state: 'approved' },
      input: { expectedDate: { label: 'Liefertermin', type: 'date' }, supplierRef: { label: 'Auftragsnummer des Lieferanten', type: 'char', maxLength: 100 } },
      defaults: (record) => ({ expectedDate: record.expectedDate ?? null, supplierRef: record.supplierRef ?? null }),
      async run(_record, input, ctx) {
        await ctx.set({ state: 'sent', ...(input.expectedDate ? { expectedDate: input.expectedDate } : {}), ...(input.supplierRef ? { supplierRef: input.supplierRef } : {}) });
        return 'Bestellt – PDF über „Drucken“';
      },
    },
    {
      key: 'receive',
      label: 'Wareneingang buchen',
      primary: true,
      visibleIf: { state: 'sent' },
      input: {
        mode: {
          label: 'Was ist angekommen?',
          type: 'selection',
          required: true,
          options: [
            ['all', 'Alles Offene'],
            ['marked', 'Nur „jetzt erhalten“ aus den Positionen'],
          ],
        },
        reference: { label: 'Lieferschein-Nr.', type: 'char', maxLength: 60 },
      },
      defaults: () => ({ mode: 'all' }),
      async run(record, input, ctx) {
        const n = await receive(ctx, record, input.mode === 'marked', (input.reference as string) || null);
        if (!n) throw new UserError(input.mode === 'marked' ? 'Bei keiner Position ist „jetzt erhalten“ eingetragen' : 'Es ist nichts mehr offen');
        const [o] = await ctx.tx.select({ state: purchaseOrders.state }).from(purchaseOrders).where(eq(purchaseOrders.id, record.id as number));
        await ctx.note(`Wareneingang gebucht (${n} Position${n === 1 ? '' : 'en'}${input.reference ? `, Lieferschein ${input.reference}` : ''}).`);
        return o.state === 'received' ? 'Wareneingang gebucht – vollständig geliefert' : 'Wareneingang gebucht – Rest bleibt offen';
      },
    },
    createBillAction,
    {
      key: 'cancel',
      label: 'Stornieren',
      visibleIf: { state: ['draft', 'to_approve', 'approved', 'sent'] },
      confirm: 'Bestellung stornieren?',
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'cancelled' });
        return 'Storniert';
      },
    },
    {
      key: 'reset',
      label: 'Zurück in den Entwurf',
      visibleIf: { state: 'cancelled' },
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'draft' });
        return 'Wieder im Entwurf';
      },
    },
  ],
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('purchase_order');
      if (!data.companyId) data.companyId = ctx.user.companyId;
      if (!data.locationId) data.locationId = await defaultLocation(ctx.tx, data.companyId as number);
    },
  },
});

async function approvalThreshold(tx: Tx, companyId: number | null) {
  const res = await tx.execute(sql`select purchase_approval_threshold as t from companies where id = coalesce(${companyId}, (select min(id) from companies))`);
  return num((res.rows[0] as { t: string } | undefined)?.t);
}

/** Wareneingang: je offene Position eine gebuchte Bewegung Lieferant → Lieferort */
async function receive(ctx: HookContext, order: Record<string, unknown>, onlyMarked: boolean, reference: string | null) {
  const [supplier] = await ctx.tx.select({ id: stockLocations.id }).from(stockLocations).where(and(eq(stockLocations.kind, 'supplier'), eq(stockLocations.active, true))).limit(1);
  if (!supplier) throw new UserError('Es fehlt ein Lagerort der Art „Lieferant“');
  const target = (order.locationId as number) ?? (await defaultLocation(ctx.tx, order.companyId as number));
  if (!target) throw new UserError('Die Bestellung hat keinen Lieferort');
  const lines = await ctx.tx
    .select({ l: purchaseOrderLines, type: products.type })
    .from(purchaseOrderLines)
    .leftJoin(products, eq(products.id, purchaseOrderLines.productId))
    .where(and(eq(purchaseOrderLines.orderId, order.id as number), eq(purchaseOrderLines.active, true)));
  let n = 0;
  for (const { l, type } of lines) {
    const open = num(l.quantity) - num(l.qtyReceived);
    const qty = onlyMarked ? Math.min(num(l.receiveNow), open) : open;
    if (!(qty > 0)) continue;
    // Positionen ohne Produkt (Fracht, Montage, Sondermaterial) wie Leistungen: Menge direkt als erhalten vermerken (Issue #21)
    if (l.productId && type === 'storable') {
      await ctx.tx.insert(stockMoves).values({
        reference: [order.number, reference].filter(Boolean).join(' / '),
        productId: l.productId,
        quantity: String(qty),
        fromLocationId: supplier.id,
        toLocationId: target,
        state: 'done',
        projectId: l.projectId ?? (order.projectId as number) ?? null,
        purchaseLineId: l.id,
        createdBy: ctx.user.id,
        updatedBy: ctx.user.id,
      });
    } else {
      // Verbrauchsmaterial/Leistung: kein Bestand, nur Menge als erhalten vermerken
      await ctx.tx.update(purchaseOrderLines).set({ qtyReceived: String(num(l.qtyReceived) + qty) }).where(eq(purchaseOrderLines.id, l.id));
    }
    n++;
  }
  await ctx.tx
    .update(purchaseOrderLines)
    .set({ receiveNow: null })
    .where(and(eq(purchaseOrderLines.orderId, order.id as number), sql`${purchaseOrderLines.receiveNow} is not null`));
  // Lieferstand auch bei Positionen ohne Bestand aktualisieren
  await ctx.tx.execute(sql`select purchase_receipt_refresh(${order.id as number})`);
  return n;
}

export const purchaseOrderLineModel = defineModel({
  name: 'purchase_order_line',
  label: 'Bestellposition',
  labelPlural: 'Bestellpositionen',
  app: 'Einkauf',
  table: purchaseOrderLines,
  companyVia: 'orderId',
  displayField: 'description',
  hideInMenu: true,
  fields: {
    orderId: { label: 'Bestellung', type: 'many2one', relation: 'purchase_order', required: true },
    productId: { label: 'Produkt', type: 'many2one', relation: 'product' },
    description: { label: 'Beschreibung', type: 'char', maxLength: 500, list: true, search: true, help: 'Leer = Produktname' },
    quantity: { label: 'Menge', type: 'decimal', required: true, list: true },
    uomId: { label: 'Einheit', type: 'many2one', relation: 'uom', list: true },
    unitPrice: { label: 'Einzelpreis (netto)', type: 'money', digits: 4, list: true, help: 'Leer = Preis des Lieferanten (Lieferantenpreis), sonst Einkaufspreis des Produkts' },
    taxRate: { label: 'Umsatzsteuer', type: 'selection', options: TAX },
    subtotal: { label: 'Betrag', type: 'money', readonly: true, list: true },
    qtyReceived: { label: 'Erhalten', type: 'decimal', readonly: true, list: true },
    qtyBilled: { label: 'Berechnet', type: 'decimal', readonly: true, list: true },
    receiveNow: { label: 'Jetzt erhalten', type: 'decimal', list: true, help: 'Für einen Teil-Wareneingang' },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project' },
    requestLineId: { label: 'Für Anforderung', type: 'many2one', relation: 'material_request_line', readonly: true },
    reorderRuleId: { label: 'Aus Meldebestand', type: 'many2one', relation: 'stock_reorder_rule', readonly: true, showIf: { reorderRuleId: { not: null } } },
    sequence: { label: 'Reihenfolge', type: 'int', hidden: true },
  },
  hooks: {
    async beforeCreate(data, ctx) {
      await purchaseLineDefaults(data, ctx);
    },
    async beforeWrite(data, old, ctx) {
      if (data.productId) await purchaseLineDefaults(data, ctx, old);
    },
  },
});

async function purchaseLineDefaults(data: Record<string, unknown>, ctx: HookContext, old: Record<string, unknown> = {}) {
  if (data.productId) {
    const [p] = await ctx.tx.select().from(products).where(eq(products.id, data.productId as number));
    if (p) {
      if (!data.description) data.description = p.name;
      if (!data.uomId) data.uomId = p.uomId;
      if (data.unitPrice === undefined || data.unitPrice === null) {
        // Preis des Lieferanten dieser Bestellung, sonst Einkaufspreis des Produkts
        const orderId = (data.orderId ?? old.orderId) as number | undefined;
        const [o] = orderId ? await ctx.tx.select({ partnerId: purchaseOrders.partnerId }).from(purchaseOrders).where(eq(purchaseOrders.id, orderId)) : [];
        const item = o ? await bestSupplierItem(ctx.tx, p.id, o.partnerId) : null;
        data.unitPrice = item?.price ?? p.costPrice;
      }
      if (!data.taxRate) data.taxRate = p.taxRate;
    }
  }
  if (data.description === undefined || data.description === '') {
    if (!data.productId) throw new UserError('Produkt oder Beschreibung angeben', 400, { description: 'Pflicht ohne Produkt' });
  }
}

/* ───────────── Materialanforderung ───────────── */

export const materialRequestModel = defineModel({
  name: 'material_request',
  label: 'Materialanforderung',
  labelPlural: 'Materialanforderungen',
  app: 'Einkauf',
  icon: 'clipboard',
  table: materialRequests,
  displayField: 'number',
  calendar: { start: 'neededBy', title: ['number', 'name'], color: 'projectId', filter: 'projectId', warn: { field: 'state', values: ['draft', 'to_approve', 'approved'], overdue: true, label: 'überfällig' }, muted: { field: 'state', values: ['done', 'cancelled'] }, holidays: true },
  order: '-id',
  companyField: 'companyId',
  readonlyIf: { state: ['to_approve', 'approved', 'done', 'cancelled'] },
  groups: [
    { key: 'main', label: 'Anforderung' },
    { key: 'lines', label: 'Material und Lieferstatus' },
    { key: 'approval', label: 'Freigabe' },
  ],
  fields: {
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    name: { label: 'Wofür', type: 'char', maxLength: 200, list: true, search: true, group: 'main', help: 'z. B. „HA Ginsterweg 7“' },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', list: true, group: 'main' },
    taskId: { label: 'Aufgabe', type: 'many2one', relation: 'task', group: 'main' },
    neededBy: { label: 'Benötigt bis', type: 'date', list: true, group: 'main' },
    locationId: { label: 'Liefern an (Fahrzeug / Einsatzort)', type: 'many2one', relation: 'stock_location', required: true, group: 'main' },
    sourceLocationId: { label: 'Aus Lager', type: 'many2one', relation: 'stock_location', group: 'main', help: 'Leer = Hauptlager' },
    state: {
      label: 'Status',
      type: 'selection',
      readonly: true,
      list: true,
      group: 'main',
      options: [
        ['draft', 'Entwurf'],
        ['to_approve', 'Wartet auf Freigabe'],
        ['approved', 'Freigegeben'],
        ['done', 'Erledigt'],
        ['cancelled', 'Abgebrochen'],
      ],
    },
    readyForPickup: { label: 'Abholbereit', type: 'bool', readonly: true, list: true, group: 'main' },
    amountEstimated: { label: 'Wert (Einkaufspreise)', type: 'money', readonly: true, list: true, group: 'main' },
    lineIds: { label: 'Material', type: 'one2many', relation: 'material_request_line', inverse: 'requestId', group: 'lines' },
    requestedBy: { label: 'Angefordert von', type: 'many2one', relation: 'user', readonly: true, group: 'approval' },
    approvedBy: { label: 'Freigegeben von', type: 'many2one', relation: 'user', readonly: true, group: 'approval' },
    approvedAt: { label: 'Freigegeben am', type: 'datetime', readonly: true, group: 'approval' },
    rejectReason: { label: 'Ablehnungsgrund', type: 'char', readonly: true, group: 'approval' },
    notes: { label: 'Notizen', type: 'text', group: 'approval' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
  },
  actions: [
    {
      key: 'submit',
      label: 'Anfordern',
      primary: true,
      visibleIf: { state: 'draft' },
      async run(record, _input, ctx) {
        const [r] = await ctx.tx.select({ amount: materialRequests.amountEstimated, company: materialRequests.companyId }).from(materialRequests).where(eq(materialRequests.id, record.id as number));
        const threshold = await approvalThreshold(ctx.tx, r.company);
        if (num(r.amount) < threshold) {
          await ctx.set({ state: 'approved' });
          await ctx.note(`Ohne Freigabe (unter ${threshold.toLocaleString('de-DE')} €).`);
          return 'Angefordert – unter der Freigabegrenze, kann sofort beschafft werden';
        }
        await ctx.set({ state: 'to_approve' });
        await ctx.note(`Zur Freigabe (${num(r.amount).toLocaleString('de-DE', { style: 'currency', currency: 'EUR' })}, Freigabe ab ${threshold.toLocaleString('de-DE')} €).`);
        return 'Angefordert – wartet auf Freigabe';
      },
    },
    {
      key: 'approve',
      label: 'Freigeben',
      primary: true,
      visibleIf: { state: 'to_approve' },
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'approved' });
        await ctx.note(`Freigegeben von ${ctx.user.name}.`);
        return 'Freigegeben';
      },
    },
    {
      key: 'reject',
      label: 'Ablehnen',
      visibleIf: { state: 'to_approve' },
      input: { rejectReason: { label: 'Grund', type: 'char', required: true, maxLength: 500 } },
      async run(_record, input, ctx) {
        await ctx.set({ state: 'draft', rejectReason: input.rejectReason });
        await ctx.note(`Abgelehnt: ${input.rejectReason}`);
        return 'Abgelehnt – zurück im Entwurf';
      },
    },
    {
      key: 'procure',
      label: 'Beschaffen',
      primary: true,
      visibleIf: { state: 'approved' },
      async run(record, _input, ctx) {
        const r = await procure(ctx, record.id as number);
        const parts = [];
        if (r.picked) parts.push(`${r.picked} aus dem Lager kommissioniert`);
        if (r.orders.length) parts.push(`${r.ordered} in Bestellung ${r.orders.join(', ')}`);
        if (r.noSupplier.length) parts.push(`ohne Lieferant: ${r.noSupplier.join(', ')}`);
        if (!parts.length) return 'Nichts zu beschaffen – alles ist kommissioniert, bestellt oder ausgegeben';
        await ctx.note(`Beschafft: ${parts.join('; ')}.`);
        return `Beschafft: ${parts.join('; ')}`;
      },
    },
    {
      key: 'issue',
      label: 'Ausgeben',
      visibleIf: { state: 'approved', readyForPickup: true },
      confirm: 'Kommissioniertes Material an Fahrzeug bzw. Einsatzort ausgeben (Bestand wird gebucht)?',
      async run(record, _input, ctx) {
        const moves = await ctx.tx
          .select({ id: stockMoves.id })
          .from(stockMoves)
          .innerJoin(materialRequestLines, eq(materialRequestLines.id, stockMoves.requestLineId))
          .where(and(eq(materialRequestLines.requestId, record.id as number), eq(stockMoves.state, 'draft')));
        if (!moves.length) throw new UserError('Es ist nichts kommissioniert');
        await ctx.tx
          .update(stockMoves)
          .set({ state: 'done', updatedBy: ctx.user.id, updatedAt: new Date() })
          .where(inArray(stockMoves.id, moves.map((m) => m.id)));
        await ctx.note(`${moves.length} Position${moves.length === 1 ? '' : 'en'} ausgegeben.`);
        return 'Ausgegeben';
      },
    },
    {
      key: 'cancel',
      label: 'Abbrechen',
      visibleIf: { state: ['draft', 'to_approve', 'approved'] },
      confirm: 'Anforderung abbrechen? Offene Kommissionierungen werden verworfen; Bestellungen bleiben bestehen.',
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'cancelled' });
        return 'Abgebrochen';
      },
    },
  ],
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('material_request');
      if (data.taskId && !data.projectId) {
        const [t] = await ctx.tx.select({ p: tasks.projectId }).from(tasks).where(eq(tasks.id, data.taskId as number));
        data.projectId = t?.p ?? null;
      }
    },
  },
});

/**
 * Beschaffen: je offene Position zuerst aus dem Quelllager kommissionieren (geplante Bewegung), den Rest beim
 * Lieferanten des Produkts bestellen – je Lieferant ein Bestellentwurf, ausdrücklich mit der Position verknüpft.
 */
async function procure(ctx: HookContext, requestId: number) {
  const [req] = await ctx.tx.select().from(materialRequests).where(eq(materialRequests.id, requestId));
  const source = req.sourceLocationId ?? (await defaultLocation(ctx.tx, req.companyId));
  const lines = await ctx.tx
    .select({ l: materialRequestLines, p: products })
    .from(materialRequestLines)
    .innerJoin(products, eq(products.id, materialRequestLines.productId))
    .where(and(eq(materialRequestLines.requestId, requestId), eq(materialRequestLines.active, true)))
    .orderBy(asc(materialRequestLines.sequence), asc(materialRequestLines.id));
  let picked = 0;
  let ordered = 0;
  const orders = new Map<number, { id: number; number: string }>();
  const noSupplier: string[] = [];
  for (const { l, p } of lines) {
    // offen = angefordert − ausgegeben − kommissioniert − schon in Bestellungen (nicht storniert)
    const res = await ctx.tx.execute(sql`
      select coalesce(sum(pl.quantity - pl.qty_received), 0) as open_po
      from purchase_order_lines pl join purchase_orders o on o.id = pl.order_id
      where pl.request_line_id = ${l.id} and pl.active and o.state not in ('cancelled', 'received')`);
    const openPo = num((res.rows[0] as { open_po: string }).open_po);
    let need = num(l.quantity) - num(l.qtyDelivered) - num(l.qtyReserved);
    if (need <= 0) continue;
    if (p.type === 'storable' && source) {
      // frei je Platz im Quelllager (inkl. Regale und Fächer) minus schon Kommissioniertes; erst die vollsten Plätze
      const bins = await ctx.tx.execute(sql`
        select q.location_id as loc, q.quantity - coalesce((select sum(m.quantity) from stock_moves m
          where m.product_id = q.product_id and m.from_location_id = q.location_id and m.state = 'draft'), 0) as free
        from stock_quants q
        where q.product_id = ${p.id} and q.location_id in (select stock_location_tree(${source}))
        order by 2 desc, q.location_id`);
      let took = false;
      for (const b of bins.rows as { loc: number; free: string }[]) {
        const take = Math.min(num(b.free), need);
        if (take <= 0) continue;
        await ctx.tx.insert(stockMoves).values({
          reference: req.number,
          productId: p.id,
          quantity: String(take),
          fromLocationId: b.loc,
          toLocationId: req.locationId!,
          state: 'draft',
          projectId: req.projectId,
          taskId: req.taskId,
          requestLineId: l.id,
          createdBy: ctx.user.id,
          updatedBy: ctx.user.id,
        });
        need -= take;
        took = true;
        if (need <= 0) break;
      }
      if (took) {
        await ctx.tx.execute(sql`select material_line_refresh(${l.id})`);
        picked++;
      }
    }
    need -= openPo;
    if (need <= 0 || !p.canBePurchased) continue;
    // beim Hauptlieferanten bestellen, sonst beim günstigsten Lieferanten mit Preis
    const item = p.supplierId ? await bestSupplierItem(ctx.tx, p.id, p.supplierId) : await bestSupplierItem(ctx.tx, p.id);
    const supplierId = p.supplierId ?? item?.partnerId;
    if (!supplierId) {
      noSupplier.push(p.name);
      continue;
    }
    let po = orders.get(supplierId);
    if (!po) {
      const [existing] = await ctx.tx
        .select({ id: purchaseOrders.id, number: purchaseOrders.number })
        .from(purchaseOrders)
        // nur einen eigenen Entwurf ergänzen – den Entwurf einer anderen Person für etwas anderes nicht still erweitern (Issue #21)
        .where(and(eq(purchaseOrders.partnerId, supplierId), eq(purchaseOrders.state, 'draft'), eq(purchaseOrders.active, true), eq(purchaseOrders.createdBy, ctx.user.id), sql`${purchaseOrders.projectId} is not distinct from ${req.projectId}`, sql`${purchaseOrders.companyId} is not distinct from ${req.companyId}`))
        .limit(1);
      if (existing) po = { id: existing.id, number: existing.number! };
      else {
        const number = await ctx.nextSequence('purchase_order');
        const [created] = await ctx.tx
          .insert(purchaseOrders)
          .values({
            number,
            partnerId: supplierId,
            projectId: req.projectId,
            locationId: source,
            expectedDate: req.neededBy,
            notes: `Für Materialanforderung ${req.number}`,
            companyId: req.companyId,
            createdBy: ctx.user.id,
            updatedBy: ctx.user.id,
          })
          .returning({ id: purchaseOrders.id, number: purchaseOrders.number });
        po = { id: created.id, number: created.number! };
      }
      orders.set(supplierId, po);
    }
    await ctx.tx.insert(purchaseOrderLines).values({
      orderId: po.id,
      productId: p.id,
      description: p.name,
      quantity: String(need),
      uomId: p.uomId,
      unitPrice: item?.price ?? p.costPrice,
      taxRate: p.taxRate,
      projectId: req.projectId,
      requestLineId: l.id,
      createdBy: ctx.user.id,
      updatedBy: ctx.user.id,
    });
    ordered++;
  }
  return { picked, ordered, orders: [...orders.values()].map((o) => o.number), noSupplier };
}

export const materialRequestLineModel = defineModel({
  name: 'material_request_line',
  label: 'Anforderungsposition',
  labelPlural: 'Anforderungspositionen',
  app: 'Einkauf',
  table: materialRequestLines,
  companyVia: 'requestId',
  displayField: 'note',
  hideInMenu: true,
  fields: {
    requestId: { label: 'Anforderung', type: 'many2one', relation: 'material_request', required: true },
    productId: { label: 'Material', type: 'many2one', relation: 'product', required: true, list: true },
    quantity: { label: 'Menge', type: 'decimal', required: true, list: true },
    deliveryState: { label: 'Lieferstatus', type: 'selection', readonly: true, options: DELIVERY_STATES, list: true },
    expectedDate: { label: 'Erwartet am', type: 'date', readonly: true, list: true },
    qtyDelivered: { label: 'Ausgegeben', type: 'decimal', readonly: true, list: true },
    qtyReserved: { label: 'Kommissioniert', type: 'decimal', readonly: true },
    qtyOrdered: { label: 'Bestellt', type: 'decimal', readonly: true },
    note: { label: 'Hinweis', type: 'char', maxLength: 300 },
    reorderRuleId: { label: 'Aus Meldebestand', type: 'many2one', relation: 'stock_reorder_rule', readonly: true, showIf: { reorderRuleId: { not: null } } },
    sequence: { label: 'Reihenfolge', type: 'int', hidden: true },
  },
});

