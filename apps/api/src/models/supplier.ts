/**
 * Lieferantenpreise und Datanorm-Import (Einkauf).
 *
 *  Lieferantenartikel  Artikelnummer, Preis und Konditionen eines Lieferanten – mit Produkt verknüpft ein Lieferantenpreis
 *                      des Produkts, sonst ein Katalogartikel aus Datanorm („Als Produkt übernehmen“).
 *  Rabattgruppen       Rabatt je Rabattgruppe des Lieferanten; die Datenbank rechnet die Preise der Gruppe neu.
 *  Datanorm-Import     Dateien des Großhändlers anhängen und „Einlesen“ (stock/datanorm.ts).
 *
 * Den Einkaufspreis je Einheit und den Einkaufspreis des Produkts (= Preis des Hauptlieferanten) pflegt die Datenbank
 * (Migration 0165).
 */
import { eq } from 'drizzle-orm';
import { datanormImports, products, supplierDiscounts, supplierItems } from '../db/schema';
import { UserError } from '../core/errors';
import { defineModel, type FieldDef, type Options } from '../core/model';
import { createProducts, datanormSummary, importDatanorm } from '../stock/datanorm';

const APP = 'Einkauf';

const PRICE_BASIS: Options = [
  ['net', 'Nettopreis des Lieferanten'],
  ['item', 'Listenpreis mit Rabatt des Artikels'],
  ['group', 'Listenpreis mit Rabatt der Rabattgruppe'],
  ['list', 'Listenpreis ohne Rabatt'],
];

const PRODUCT_TYPES: Options = [
  ['consu', 'Verbrauchsmaterial'],
  ['storable', 'Lagerprodukt'],
];

/** Eingaben für neue Produkte (Import und „Als Produkt übernehmen“) */
const productInput = (showIf?: Record<string, unknown>): Record<string, FieldDef> => ({
  productType: { label: 'Produktart', type: 'selection', options: PRODUCT_TYPES, required: !showIf, showIf },
  categoryId: { label: 'Kategorie', type: 'many2one', relation: 'product_category', showIf },
  markup: {
    label: 'Aufschlag auf den Einkaufspreis (%)',
    type: 'decimal',
    showIf,
    help: 'Für den Verkaufspreis; leer = Listenpreis des Lieferanten',
  },
});

function checkPriceUnit(data: Record<string, unknown>) {
  if (data.priceUnit !== undefined && ![1, 10, 100, 1000].includes(Number(data.priceUnit))) {
    throw new UserError('Die Preiseinheit ist 1, 10, 100 oder 1000', 400, { priceUnit: '1, 10, 100 oder 1000' });
  }
}

export const supplierItemModel = defineModel({
  name: 'supplier_item',
  label: 'Lieferantenartikel',
  labelPlural: 'Lieferantenartikel',
  app: APP,
  icon: 'boxes',
  table: supplierItems,
  displayField: 'name',
  order: 'name',
  companyVia: 'partnerId',
  groups: [
    { key: 'main', label: 'Artikel' },
    { key: 'price', label: 'Preis' },
    { key: 'details', label: 'Weitere Angaben' },
  ],
  fields: {
    partnerId: { label: 'Lieferant', type: 'many2one', relation: 'partner', required: true, list: true, group: 'main' },
    code: { label: 'Artikelnummer des Lieferanten', type: 'char', maxLength: 50, list: true, search: true, group: 'main' },
    name: { label: 'Bezeichnung', type: 'char', maxLength: 200, list: true, search: true, group: 'main', help: 'Leer = Name des Produkts' },
    productId: { label: 'Produkt', type: 'many2one', relation: 'product', list: true, group: 'main', help: 'Leer = nur im Katalog des Lieferanten' },
    price: { label: 'Einkaufspreis je Einheit', type: 'money', digits: 4, readonly: true, list: true, group: 'main' },
    uom: { label: 'Einheit des Lieferanten', type: 'char', maxLength: 10, list: true, group: 'main', help: 'Wie in Datanorm, z. B. Stk, m, Rol' },
    priceBasis: { label: 'Preis aus', type: 'selection', options: PRICE_BASIS, readonly: true, group: 'price' },
    netPrice: { label: 'Nettopreis', type: 'money', digits: 4, group: 'price', help: 'Je Preiseinheit; gesetzt = gilt vor Listenpreis und Rabatt' },
    listPrice: { label: 'Listenpreis (brutto)', type: 'money', group: 'price', help: 'Je Preiseinheit' },
    priceUnit: { label: 'Preiseinheit', type: 'int', required: true, group: 'price', help: 'Preise gelten je 1, 10, 100 oder 1000 Einheiten' },
    discountGroup: { label: 'Rabattgruppe', type: 'char', maxLength: 20, list: true, search: true, group: 'price' },
    itemDiscount: { label: 'Rabatt des Artikels (%)', type: 'decimal', digits: 3, group: 'price', help: 'Aus dem Preissatz; leer = Rabatt der Rabattgruppe' },
    discount: { label: 'Rabatt (%)', type: 'decimal', digits: 3, readonly: true, group: 'price' },
    validFrom: { label: 'Preis gültig ab', type: 'date', group: 'price' },
    sequence: { label: 'Reihenfolge', type: 'int', group: 'price', help: 'Bei mehreren Artikeln desselben Lieferanten für ein Produkt gilt der mit der kleinsten Zahl, dann der günstigste' },
    ean: { label: 'EAN', type: 'char', maxLength: 20, search: true, group: 'details' },
    matchcode: { label: 'Matchcode', type: 'char', maxLength: 30, search: true, group: 'details' },
    groupName: { label: 'Warengruppe', type: 'char', readonly: true, list: true, group: 'details' },
    mainGroup: { label: 'Hauptwarengruppe (Nr.)', type: 'char', maxLength: 10, group: 'details' },
    productGroup: { label: 'Warengruppe (Nr.)', type: 'char', maxLength: 20, group: 'details' },
    packQty: { label: 'Verpackungseinheit', type: 'decimal', digits: 3, group: 'details' },
    minQty: { label: 'Mindestbestellmenge', type: 'decimal', digits: 3, group: 'details' },
    leadDays: { label: 'Lieferzeit (Tage)', type: 'int', group: 'details' },
    longText: { label: 'Langtext', type: 'text', group: 'details' },
    source: {
      label: 'Herkunft',
      type: 'selection',
      readonly: true,
      group: 'details',
      options: [
        ['manual', 'Von Hand'],
        ['datanorm', 'Datanorm'],
      ],
    },
    importId: { label: 'Datanorm-Import', type: 'many2one', relation: 'datanorm_import', readonly: true, group: 'details' },
  },
  hooks: {
    async beforeCreate(data, ctx) {
      data.priceUnit ??= 1;
      checkPriceUnit(data);
      if (data.productId && !data.name) {
        const [p] = await ctx.tx.select({ name: products.name }).from(products).where(eq(products.id, data.productId as number));
        if (p) data.name = p.name.slice(0, 200);
      }
      if (!data.productId && (!data.code || !data.name)) {
        throw new UserError('Produkt oder Artikelnummer und Bezeichnung angeben', 400, { productId: 'Pflicht ohne Artikelnummer' });
      }
    },
    beforeWrite(data) {
      checkPriceUnit(data);
    },
  },
  actions: [
    {
      key: 'toProduct',
      label: 'Als Produkt übernehmen',
      bulk: true,
      // nur ohne Produkt (leer zählt als false)
      visibleIf: { productId: false },
      requires: 'product.create',
      input: productInput(),
      defaults: () => ({ productType: 'consu' }),
      async run(record, input, ctx) {
        if (record.productId) throw new UserError('Schon mit einem Produkt verknüpft', 409);
        await createProducts(ctx.tx, [record.id as number], {
          type: String(input.productType ?? 'consu'),
          categoryId: (input.categoryId as number | null) ?? null,
          markup: input.markup == null || input.markup === '' ? null : Number(input.markup),
          userId: ctx.user.id,
        });
        const [it] = await ctx.tx.select({ productId: supplierItems.productId }).from(supplierItems).where(eq(supplierItems.id, record.id as number));
        return { message: 'Produkt angelegt', open: { model: 'product', id: it.productId! } };
      },
    },
  ],
});

export const supplierDiscountModel = defineModel({
  name: 'supplier_discount',
  label: 'Rabattgruppe',
  labelPlural: 'Rabattgruppen',
  app: APP,
  icon: 'tag',
  table: supplierDiscounts,
  displayField: 'code',
  order: 'code',
  companyVia: 'partnerId',
  hideInMenu: true,
  fields: {
    partnerId: { label: 'Lieferant', type: 'many2one', relation: 'partner', required: true, list: true },
    code: { label: 'Rabattgruppe', type: 'char', required: true, maxLength: 20, list: true, search: true },
    name: { label: 'Bezeichnung', type: 'char', maxLength: 100, list: true, search: true },
    discount: { label: 'Rabatt (%)', type: 'decimal', digits: 3, required: true, list: true, help: 'Auf den Listenpreis; negativ = Zuschlag. Die Preise der Artikel dieser Gruppe werden gleich neu gerechnet.' },
  },
});

export const datanormImportModel = defineModel({
  name: 'datanorm_import',
  label: 'Datanorm-Import',
  labelPlural: 'Datanorm-Importe',
  app: APP,
  icon: 'file-text',
  table: datanormImports,
  displayField: 'number',
  order: '-id',
  companyField: 'companyId',
  readonlyIf: { state: 'done' },
  // Datanorm-Dateien heißen DATANORM.001, DATPREIS.001, DATANORM.WRG … oder kommen als ZIP
  attachAccept: null,
  groups: [
    { key: 'main', label: 'Lieferung' },
    { key: 'products', label: 'Neue Produkte' },
    { key: 'result', label: 'Ergebnis' },
  ],
  fields: {
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    partnerId: { label: 'Lieferant', type: 'many2one', relation: 'partner', required: true, list: true, group: 'main' },
    state: {
      label: 'Status',
      type: 'selection',
      readonly: true,
      list: true,
      group: 'main',
      options: [
        ['draft', 'Entwurf'],
        ['done', 'Eingelesen'],
      ],
    },
    fileDate: { label: 'Stand der Daten', type: 'date', readonly: true, list: true, group: 'main' },
    info: { label: 'Angaben des Lieferanten', type: 'char', readonly: true, group: 'main' },
    files: { label: 'Dateien', type: 'char', readonly: true, group: 'main' },
    notes: { label: 'Notizen', type: 'text', group: 'main' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
    createProducts: {
      label: 'Neue Artikel als Produkte anlegen',
      type: 'bool',
      group: 'products',
      help: 'Aus = nur Katalog; einzelne Artikel später mit „Als Produkt übernehmen“. Artikel mit EAN eines vorhandenen Produkts werden immer verknüpft.',
    },
    ...Object.fromEntries(Object.entries(productInput({ createProducts: true })).map(([k, f]) => [k, { ...f, group: 'products' }])),
    articleCount: { label: 'Artikel', type: 'int', readonly: true, list: true, group: 'result' },
    newCount: { label: 'davon neu', type: 'int', readonly: true, group: 'result' },
    changedCount: { label: 'davon aktualisiert', type: 'int', readonly: true, group: 'result' },
    deletedCount: { label: 'entfallen', type: 'int', readonly: true, group: 'result' },
    priceCount: { label: 'Preise', type: 'int', readonly: true, group: 'result' },
    discountCount: { label: 'Rabattgruppen', type: 'int', readonly: true, group: 'result' },
    linkedCount: { label: 'per EAN verknüpft', type: 'int', readonly: true, group: 'result' },
    productCount: { label: 'Produkte angelegt', type: 'int', readonly: true, group: 'result' },
    listOnlyCount: { label: 'ohne Rabatt (Listenpreis)', type: 'int', readonly: true, list: true, group: 'result', help: 'Rabatt der Rabattgruppe beim Lieferanten eintragen – die Preise werden dann neu gerechnet' },
    importedAt: { label: 'Eingelesen am', type: 'datetime', readonly: true, group: 'result' },
  },
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('datanorm_import');
      data.productType ??= 'consu';
    },
  },
  actions: [
    {
      key: 'run',
      label: 'Einlesen',
      primary: true,
      visibleIf: { state: 'draft' },
      async run(record, _input, ctx) {
        const r = await importDatanorm(ctx.tx, record.id as number, ctx.user.id);
        const { parts, hints } = datanormSummary(r);
        await ctx.note(`Datanorm eingelesen: ${parts}.${hints.length ? ` ${hints.join('. ')}.` : ''}`);
        return `Eingelesen: ${parts}${hints.length ? ` – ${hints.join('; ')}` : ''}`;
      },
    },
    {
      key: 'items',
      label: 'Artikel anzeigen',
      permission: 'read',
      visibleIf: { state: 'done' },
      async run(record) {
        return { message: 'Artikel dieser Lieferung', url: `/m/supplier_item?f.importId=${record.id}` };
      },
    },
  ],
});
