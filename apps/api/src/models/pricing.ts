/**
 * Preislisten (Kundenpreise) und Textbausteine.
 *  - Preisliste: Regeln für ein Produkt, eine Produktkategorie (samt Unterkategorien) oder alle Produkte – Festpreis,
 *    Rabatt auf den Verkaufspreis oder Aufschlag auf den Einkaufspreis, mit Staffel (ab Menge) und Gültigkeit.
 *    Am Kunden hinterlegt; Aufträge und Rechnungen übernehmen sie. Den Preis ermittelt die Datenbank
 *    (price_list_price, Migration 0171): genaueste Regel zuerst, dann die höchste erreichte Staffel.
 *  - Positionen merken sich, aus welcher Regel ihr Preis stammt. Ändert sich die Menge, rechnet Kraken nach (Staffel),
 *    bis jemand Preis oder Rabatt von Hand einträgt.
 *  - Textbausteine: Einleitung, Schlusstext und Positionstexte; je Belegart ein Standardtext. Platzhalter füllt der
 *    Druck (billing/snippets.ts).
 */
import { and, asc, eq, sql } from 'drizzle-orm';
import type { Content, TableCell } from 'pdfmake/interfaces';
import { partners, priceListItems, priceLists, products, textSnippets, uoms } from '../db/schema';
import type { Tx } from '../db/client';
import { defineModel, HookContext, Options } from '../core/model';
import { formatDate, GREY, mm, money } from '../core/pdf';
import { PLACEHOLDER_HELP } from '../billing/snippets';
import { UserError } from '../core/errors';

const APP = 'Faktura';

export const APPLIES_TO: Options = [
  ['product', 'Ein Produkt'],
  ['category', 'Produktkategorie (mit Unterkategorien)'],
  ['all', 'Alle Produkte'],
];

export const PRICE_METHODS: Options = [
  ['fixed', 'Festpreis'],
  ['discount', 'Rabatt auf den Verkaufspreis'],
  ['markup', 'Aufschlag auf den Einkaufspreis'],
];

export const SNIPPET_USAGES: Options = [
  ['intro', 'Einleitung'],
  ['footer', 'Schlusstext'],
  ['line', 'Positions- und Hinweistext'],
];

export const SNIPPET_DOCUMENTS: Options = [
  ['all', 'Alle Belege'],
  ['quote', 'Angebot'],
  ['confirmation', 'Auftragsbestätigung'],
  ['invoice', 'Rechnung (alle Arten)'],
  ['down_payment', 'Abschlagsrechnung'],
  ['final', 'Schlussrechnung'],
];

const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });

export interface ListPrice {
  ruleId: number;
  unitPrice: string;
  discount: string;
}

/** Preis aus der Preisliste für Produkt, Menge und Tag; null = keine Regel (Verkaufspreis des Produkts) */
export async function listPrice(tx: Tx, listId: number | null | undefined, productId: number, qty: unknown, day: string | null | undefined): Promise<ListPrice | null> {
  if (!listId) return null;
  const res = await tx.execute(sql`SELECT rule_id, unit_price, discount FROM price_list_price(${listId}::int, ${productId}::int, ${String(qty ?? 0)}::numeric, ${day || today()}::date)`);
  const r = res.rows[0] as { rule_id: number; unit_price: string; discount: string } | undefined;
  return r ? { ruleId: r.rule_id, unitPrice: String(r.unit_price), discount: String(r.discount) } : null;
}

/** Preisliste des Kunden, sofern sie zum Unternehmen des Belegs passt und nicht archiviert ist */
export async function partnerPriceList(tx: Tx, partnerId: unknown, companyId: unknown): Promise<number | null> {
  if (!partnerId) return null;
  const [r] = await tx
    .select({ id: priceLists.id, company: priceLists.companyId, active: priceLists.active })
    .from(partners)
    .innerJoin(priceLists, eq(priceLists.id, partners.priceListId))
    .where(eq(partners.id, partnerId as number));
  if (!r || !r.active || (r.company && companyId && r.company !== companyId)) return null;
  return r.id;
}

const given = (v: unknown) => v !== undefined;

/**
 * Preis einer Position (Auftrag oder Rechnung) aus der Preisliste des Belegs. Vor fromProduct aufrufen.
 *  - Preis oder Rabatt mitgeschickt: „von Hand“, nichts wird mehr nachgerechnet
 *  - neues Produkt: Preis aus der Liste (sonst Verkaufspreis)
 *  - neue Menge: Staffel neu prüfen, solange der Preis nicht von Hand ist
 * `fixed` = Position aus Auftrag, Aufmaß, Abschlag oder Weiterberechnung: Preis steht fest.
 */
export async function priceFromList(
  data: Record<string, unknown>,
  old: Record<string, unknown> | null,
  ctx: HookContext,
  doc: { listId: number | null; day: string | null; fixed?: boolean },
) {
  if (doc.fixed) return;
  if (given(data.unitPrice) || given(data.discount)) {
    if (!old || data.unitPrice !== old.unitPrice || data.discount !== old.discount) {
      data.priceManual = true;
      data.priceRuleId = null;
    }
    return;
  }
  const productId = (given(data.productId) ? data.productId : old?.productId) as number | null;
  if (!productId) return;
  const productChanged = !old || (given(data.productId) && data.productId !== old.productId);
  const qtyChanged = !!old && given(data.quantity) && Number(data.quantity) !== Number(old.quantity);
  if (!productChanged && !(qtyChanged && !old?.priceManual)) return;
  const qty = given(data.quantity) ? data.quantity : old?.quantity;
  const p = await listPrice(ctx.tx, doc.listId, productId, qty, doc.day);
  if (p) {
    Object.assign(data, { unitPrice: p.unitPrice, discount: p.discount, priceRuleId: p.ruleId, priceManual: false });
  } else if (old && (old.priceRuleId || productChanged)) {
    // keine Regel (mehr): Verkaufspreis des Produkts, Rabatt aus der Liste entfällt
    const [prod] = await ctx.tx.select({ price: products.salePrice }).from(products).where(eq(products.id, productId));
    Object.assign(data, { unitPrice: prod?.price ?? '0', discount: '0', priceRuleId: null, priceManual: false });
  } else {
    data.priceRuleId = null;
    data.priceManual = false;
  }
}

/**
 * Preise aller Positionen eines Belegs neu aus der Preisliste (Liste geändert oder Aktion „Preise aus Preisliste“).
 * Ohne `all` bleiben von Hand gesetzte Preise. Rechnungen: nur freie Positionen, nicht die aus Auftrag, Aufmaß,
 * Abschlag oder Weiterberechnung. Ergebnis: Zahl der geänderten Positionen.
 */
export async function repriceLines(tx: Tx, kind: 'order' | 'invoice', docId: number, opts: { listId: number | null; day: string | null; all?: boolean; userId: number }) {
  const day = opts.day || today();
  const all = !!opts.all;
  const res =
    kind === 'order'
      ? await tx.execute(sql`
          WITH n AS (
            SELECT l.id, coalesce(pp.unit_price, p.sale_price) AS up, coalesce(pp.discount, 0) AS disc, pp.rule_id
            FROM sale_order_lines l JOIN products p ON p.id = l.product_id
            LEFT JOIN LATERAL price_list_price(${opts.listId}::int, l.product_id, l.quantity, ${day}::date) pp ON true
            WHERE l.order_id = ${docId} AND l.active AND l.display_type = 'item' AND (${all} OR NOT l.price_manual))
          UPDATE sale_order_lines l SET unit_price = n.up, discount = n.disc, price_rule_id = n.rule_id, price_manual = false,
            updated_at = now(), updated_by = ${opts.userId}
          FROM n WHERE l.id = n.id
            AND (l.unit_price, l.discount, l.price_rule_id, l.price_manual) IS DISTINCT FROM (n.up, n.disc, n.rule_id, false)
          RETURNING l.id`)
      : await tx.execute(sql`
          WITH n AS (
            SELECT l.id, coalesce(pp.unit_price, p.sale_price) AS up, coalesce(pp.discount, 0) AS disc, pp.rule_id
            FROM invoice_lines l JOIN products p ON p.id = l.product_id
            LEFT JOIN LATERAL price_list_price(${opts.listId}::int, l.product_id, l.quantity, ${day}::date) pp ON true
            WHERE l.invoice_id = ${docId} AND l.active AND NOT l.locked AND (${all} OR NOT l.price_manual)
              AND l.order_line_id IS NULL AND l.measurement_id IS NULL AND l.deducts_invoice_id IS NULL AND l.vendor_bill_line_id IS NULL)
          UPDATE invoice_lines l SET unit_price = n.up, discount = n.disc, price_rule_id = n.rule_id, price_manual = false,
            updated_at = now(), updated_by = ${opts.userId}
          FROM n WHERE l.id = n.id
            AND (l.unit_price, l.discount, l.price_rule_id, l.price_manual) IS DISTINCT FROM (n.up, n.disc, n.rule_id, false)
          RETURNING l.id`);
  return res.rows.length;
}

/* ───────────── Preisliste ───────────── */

const pct = (v: unknown) => `${Number(v).toLocaleString('de-DE', { maximumFractionDigits: 2 })} %`;
const qtyText = (v: unknown) => Number(v).toLocaleString('de-DE', { maximumFractionDigits: 3 });

export const priceListModel = defineModel({
  name: 'price_list',
  label: 'Preisliste',
  labelPlural: 'Preislisten',
  app: APP,
  icon: 'tag',
  table: priceLists,
  displayField: 'name',
  order: 'name',
  companyField: 'companyId',
  groups: [
    { key: 'main', label: 'Preisliste' },
    { key: 'items', label: 'Preise und Rabatte' },
    { key: 'partners', label: 'Kunden' },
  ],
  fields: {
    name: { label: 'Name', type: 'char', required: true, maxLength: 150, list: true, search: true, group: 'main', help: 'z. B. „Rahmenvertrag Stadtwerke 2027“ oder „Wohnungsbau −5 %“' },
    validFrom: { label: 'Gültig ab', type: 'date', list: true, group: 'main', help: 'leer = sofort; maßgeblich ist das Datum des Angebots bzw. der Rechnung' },
    validTo: { label: 'Gültig bis', type: 'date', list: true, group: 'main', help: 'danach gelten wieder die normalen Verkaufspreise' },
    showDiscount: { label: 'Rabatt auf dem Beleg ausweisen', type: 'bool', group: 'main', help: 'An: Listenpreis und Rabatt (%) stehen auf Angebot und Rechnung. Aus: nur der rabattierte Einzelpreis' },
    notes: { label: 'Notizen', type: 'text', group: 'main' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main', help: 'leer = für alle Unternehmen' },
    itemIds: { label: 'Regeln', type: 'one2many', relation: 'price_list_item', inverse: 'priceListId', group: 'items' },
    partnerIds: { label: 'Kunden mit dieser Preisliste', type: 'one2many', relation: 'partner', inverse: 'priceListId', group: 'partners', readonly: true },
  },
  /** Preisliste zum Versenden an den Kunden (Rahmenvertrag): Regeln mit Preis bzw. Rabatt */
  async pdfDocument(record, { tx }) {
    const rows = await tx
      .select({ i: priceListItems, product: products.name, code: products.defaultCode, uom: uoms.symbol })
      .from(priceListItems)
      .leftJoin(products, eq(products.id, priceListItems.productId))
      .leftJoin(uoms, eq(uoms.id, products.uomId))
      .where(and(eq(priceListItems.priceListId, record.id as number), eq(priceListItems.active, true)))
      .orderBy(sql`CASE ${priceListItems.appliesTo} WHEN 'product' THEN 0 WHEN 'category' THEN 1 ELSE 2 END`, asc(products.name), asc(priceListItems.minQuantity));
    const disp = (record._display ?? {}) as Record<string, string>;
    const cats = new Map<number, string>();
    for (const { i } of rows) if (i.categoryId) cats.set(i.categoryId, '');
    if (cats.size) {
      const res = await tx.execute(sql`SELECT id, name FROM product_categories WHERE id = ANY (${`{${[...cats.keys()].join(',')}}`}::int[])`);
      for (const r of res.rows as { id: number; name: string }[]) cats.set(r.id, r.name);
    }
    const day = today();
    const body: Content[] = [];
    if (record.validFrom || record.validTo) {
      body.push({
        text: `Gültig ${record.validFrom ? `vom ${formatDate(record.validFrom)} ` : ''}${record.validTo ? `bis ${formatDate(record.validTo)}` : 'bis auf Weiteres'}.`,
        margin: [0, 0, 0, mm(3)],
      });
    }
    const head = ['Leistung / Produkt', 'ab Menge', 'Preis / Kondition', 'gültig'].map((t) => ({ text: t, bold: true, color: GREY, fontSize: 8.5 }));
    const lines: TableCell[][] = [];
    for (const { i, product, code, uom } of rows) {
      const what =
        i.appliesTo === 'product'
          ? { stack: [{ text: product ?? '' }, ...(code ? [{ text: code, color: GREY, fontSize: 8 }] : [])] }
          : { text: i.appliesTo === 'category' ? `alle Produkte der Kategorie „${cats.get(i.categoryId!) ?? ''}“` : 'alle übrigen Produkte' };
      let cond: string;
      if (i.method === 'fixed') cond = `${money.format(Number(i.fixedPrice))}${uom ? ` / ${uom}` : ''}`;
      else if (i.method === 'discount') cond = `${pct(i.percent)} Rabatt auf den Listenpreis`;
      else if (i.appliesTo === 'product') {
        const p = await listPrice(tx, record.id as number, i.productId!, i.minQuantity, day);
        cond = p && p.ruleId === i.id ? `${money.format(Number(p.unitPrice))}${uom ? ` / ${uom}` : ''} (Tagespreis)` : 'zum Tagespreis';
      } else cond = 'zum Tagespreis';
      const valid = i.validFrom || i.validTo ? `${i.validFrom ? formatDate(i.validFrom) : ''} – ${i.validTo ? formatDate(i.validTo) : ''}` : '';
      lines.push([what, { text: Number(i.minQuantity) > 0 ? `${qtyText(i.minQuantity)}${uom ? ` ${uom}` : ''}` : '', alignment: 'right' }, cond, { text: valid, fontSize: 8.5 }]);
      if (i.note) lines.push([{ text: i.note, colSpan: 4, fontSize: 8, color: GREY }, '', '', '']);
    }
    body.push({ table: { headerRows: 1, widths: ['*', mm(22), mm(52), mm(28)], body: [head, ...lines] }, layout: 'lightHorizontalLines' });
    if (!rows.length) body.push({ text: 'Die Preisliste enthält noch keine Regeln.', color: GREY, margin: [0, mm(2), 0, 0] });
    body.push({
      text: 'Alle Preise netto zuzüglich der gesetzlichen Umsatzsteuer. Für Leistungen und Produkte, die hier nicht genannt sind, gelten unsere allgemeinen Preise.',
      fontSize: 9,
      margin: [0, mm(4), 0, 0],
    });
    const info: [string, string][] = [
      ['Stand', formatDate(day)],
      ...(record.validTo ? [['Gültig bis', formatDate(record.validTo)] as [string, string]] : []),
      ...(disp.companyId ? [['Unternehmen', disp.companyId] as [string, string]] : []),
    ];
    return { subject: `Preisliste: ${record.name}`, recipient: [], info, body, fileName: `Preisliste_${String(record.name).replace(/[^\wÄÖÜäöüß-]+/g, '_')}.pdf` };
  },
});

export const priceListItemModel = defineModel({
  name: 'price_list_item',
  label: 'Preisregel',
  labelPlural: 'Preisregeln',
  app: APP,
  table: priceListItems,
  displayField: 'displayName',
  order: 'priceListId',
  companyVia: 'priceListId',
  hideInMenu: true,
  fields: {
    priceListId: { label: 'Preisliste', type: 'many2one', relation: 'price_list', required: true, list: true },
    displayName: { label: 'Regel', type: 'char', readonly: true, hidden: true },
    appliesTo: { label: 'Gilt für', type: 'selection', required: true, options: APPLIES_TO, list: true },
    productId: { label: 'Produkt', type: 'many2one', relation: 'product', list: true, showIf: { appliesTo: 'product' } },
    categoryId: { label: 'Produktkategorie', type: 'many2one', relation: 'product_category', list: true, showIf: { appliesTo: 'category' } },
    minQuantity: { label: 'Ab Menge', type: 'decimal', digits: 3, list: true, help: 'Staffel: gilt ab dieser Menge je Position; 0 = immer. Die höchste erreichte Staffel gewinnt.' },
    method: {
      label: 'Preis',
      type: 'selection',
      required: true,
      options: PRICE_METHODS,
      list: true,
      help: 'Festpreis nur für ein einzelnes Produkt. Aufschlag auf den Einkaufspreis z. B. für Material (Datanorm-Preise); ohne Einkaufspreis gilt die Regel nicht.',
    },
    fixedPrice: { label: 'Festpreis (netto)', type: 'money', list: true, showIf: { method: 'fixed' } },
    percent: { label: 'Prozent', type: 'decimal', list: true, showIf: { method: { not: 'fixed' } }, help: 'Rabatt bzw. Aufschlag in %' },
    validFrom: { label: 'Gültig ab', type: 'date' },
    validTo: { label: 'Gültig bis', type: 'date', list: true },
    note: { label: 'Hinweis', type: 'char', maxLength: 300, help: 'steht in der Preisliste (PDF) unter der Regel' },
  },
  hooks: {
    beforeCreate(data) {
      if (!data.appliesTo) data.appliesTo = data.categoryId ? 'category' : data.productId ? 'product' : 'all';
      if (!data.method) data.method = data.fixedPrice !== undefined && data.fixedPrice !== null ? 'fixed' : 'discount';
    },
  },
});

/* ───────────── Textbausteine ───────────── */

export const textSnippetModel = defineModel({
  name: 'text_snippet',
  label: 'Textbaustein',
  labelPlural: 'Textbausteine',
  app: APP,
  icon: 'file-text',
  table: textSnippets,
  displayField: 'name',
  order: 'sequence',
  // gemeinsame Stammdaten wie Zahlungsbedingungen: ohne Unternehmen für alle, sonst nur für die eigenen Unternehmen
  rowAccess: (user) => sql`(${textSnippets.companyId} IS NULL OR ${textSnippets.companyId} = ANY (${`{${user.companyIds.join(',')}}`}::int[]))`,
  fields: {
    name: { label: 'Name', type: 'char', required: true, maxLength: 100, list: true, search: true },
    usage: { label: 'Verwendung', type: 'selection', required: true, options: SNIPPET_USAGES, list: true },
    document: { label: 'Belegart', type: 'selection', required: true, options: SNIPPET_DOCUMENTS, list: true },
    isDefault: {
      label: 'Standardtext',
      type: 'bool',
      list: true,
      showIf: { usage: ['intro', 'footer'] },
      help: 'Steht automatisch im Beleg, wenn dort nichts eingetragen ist. Je Belegart (und Geschäftsbereich) einer – ein neuer Standardtext löst den bisherigen ab.',
    },
    body: { label: 'Text', type: 'text', required: true, search: true, help: PLACEHOLDER_HELP },
    businessAreaId: { label: 'Geschäftsbereich', type: 'many2one', relation: 'business_area', list: true, help: 'leer = für alle; sonst Vorrang bei Belegen dieses Geschäftsbereichs' },
    sequence: { label: 'Reihenfolge', type: 'int' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', help: 'leer = für alle Unternehmen; sonst nur in Belegen dieses Unternehmens' },
  },
  hooks: {
    beforeCreate(data, ctx) {
      ownCompany(data.companyId, ctx);
    },
    beforeWrite(data, _old, ctx) {
      ownCompany(data.companyId, ctx);
    },
  },
});

function ownCompany(companyId: unknown, ctx: HookContext) {
  if (companyId != null && !ctx.user.companyIds.includes(companyId as number)) {
    throw new UserError('Kein Zugriff auf dieses Unternehmen', 403, { companyId: 'Nicht erlaubt' });
  }
}

