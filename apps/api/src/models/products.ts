import { eq } from 'drizzle-orm';
import { productCategories, products, taxNotes, uoms } from '../db/schema';
import { UserError } from '../core/errors';
import { defineModel } from '../core/model';
import { renderLabels } from '../core/pdf';

export const uomModel = defineModel({
  name: 'uom',
  label: 'Maßeinheit',
  labelPlural: 'Maßeinheiten',
  app: 'Produkte',
  icon: 'ruler',
  table: uoms,
  displayField: 'symbol',
  fields: {
    name: { label: 'Bezeichnung', type: 'char', required: true, maxLength: 50, list: true, search: true },
    symbol: { label: 'Kürzel', type: 'char', required: true, maxLength: 10, list: true, search: true },
  },
});

export const productCategoryModel = defineModel({
  name: 'product_category',
  label: 'Produktkategorie',
  labelPlural: 'Produktkategorien',
  app: 'Produkte',
  icon: 'tag',
  table: productCategories,
  displayField: 'name',
  fields: {
    name: { label: 'Name', type: 'char', required: true, list: true, search: true },
    parentId: { label: 'Übergeordnete Kategorie', type: 'many2one', relation: 'product_category', list: true },
    expenseAccount: {
      label: 'Aufwandskonto (Eingangsrechnungen)',
      type: 'char',
      maxLength: 10,
      list: true,
      help: 'DATEV-Konto, z. B. 3400; leer = von der übergeordneten Kategorie bzw. Wareneingang nach Steuersatz',
    },
    productIds: { label: 'Produkte', type: 'one2many', relation: 'product', inverse: 'categoryId' },
  },
  hooks: {
    beforeWrite(data, old) {
      if (data.parentId != null && data.parentId === old.id) {
        throw new UserError('Eine Kategorie kann nicht sich selbst untergeordnet sein', 400, { parentId: 'Ungültig' });
      }
    },
  },
});

export const productModel = defineModel({
  name: 'product',
  label: 'Produkt',
  labelPlural: 'Produkte',
  app: 'Produkte',
  icon: 'box',
  table: products,
  displayField: 'name',
  companyField: 'companyId',
  groups: [
    { key: 'main', label: 'Allgemein' },
    { key: 'price', label: 'Preise & Steuer' },
    { key: 'stock', label: 'Lager und Einkauf' },
    { key: 'device', label: 'Gerät beim Kunden' },
    { key: 'desc', label: 'Beschreibung' },
  ],
  fields: {
    name: { label: 'Name', type: 'char', required: true, list: true, search: true, group: 'main' },
    defaultCode: { label: 'Interne Referenz', type: 'char', maxLength: 50, list: true, search: true, group: 'main' },
    barcode: { label: 'Barcode', type: 'char', maxLength: 50, search: true, group: 'main' },
    type: {
      label: 'Produktart',
      type: 'selection',
      required: true,
      options: [
        ['storable', 'Lagerprodukt'],
        ['consu', 'Verbrauchsmaterial'],
        ['service', 'Dienstleistung'],
      ],
      list: true,
      group: 'main',
    },
    categoryId: { label: 'Kategorie', type: 'many2one', relation: 'product_category', list: true, group: 'main' },
    uomId: { label: 'Einheit', type: 'many2one', relation: 'uom', required: true, list: true, group: 'main' },
    canBeSold: { label: 'Kann verkauft werden', type: 'bool', group: 'main' },
    canBePurchased: { label: 'Kann eingekauft werden', type: 'bool', group: 'main' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main', help: 'Leer = in allen Unternehmen verfügbar' },
    qtyOnHand: { label: 'Bestand', type: 'decimal', readonly: true, list: true, group: 'stock', help: 'Summe aller Lager und Fahrzeuge' },
    supplierId: {
      label: 'Hauptlieferant',
      type: 'many2one',
      relation: 'partner',
      group: 'stock',
      help: 'Bei ihm wird beim Beschaffen bestellt; mit Lieferantenpreis gilt dessen Preis als Einkaufspreis',
    },
    supplierItemIds: { label: 'Lieferantenpreise', type: 'one2many', relation: 'supplier_item', inverse: 'productId', group: 'stock' },
    trackPieces: { label: 'Kabelstücke einzeln verfolgen', type: 'bool', group: 'stock' },
    piecesLength: { label: 'Summe Restlängen (Kabelstücke)', type: 'decimal', readonly: true, group: 'stock', showIf: { trackPieces: true } },
    piecesDeviation: { label: 'Abweichung zum Bestand', type: 'decimal', readonly: true, group: 'stock', showIf: { trackPieces: true }, help: 'Bestand minus Restlängen – nur zur Kontrolle' },
    quantIds: { label: 'Bestand je Lagerplatz', type: 'one2many', relation: 'stock_quant', inverse: 'productId', group: 'stock', showIf: { type: 'storable' } },
    reorderRuleIds: { label: 'Meldebestände', type: 'one2many', relation: 'stock_reorder_rule', inverse: 'productId', group: 'stock', showIf: { type: 'storable' } },
    salePrice: { label: 'Verkaufspreis (netto)', type: 'money', list: true, group: 'price' },
    costPrice: { label: 'Einkaufspreis (netto)', type: 'money', digits: 4, list: true, group: 'price', help: 'Je Einheit; mit Lieferantenpreisen der Preis des Hauptlieferanten (wird bei neuen Preisen nachgeführt)' },
    calcHours: {
      label: 'Zeitansatz (Std je Einheit)',
      type: 'decimal',
      digits: 4,
      group: 'price',
      help: 'Angebotskalkulation: Arbeitszeit je Einheit, z. B. 0,25 für 15 Minuten je Stück. Neue Angebotspositionen bekommen daraus den Lohn und aus dem Einkaufspreis die Stoffe',
    },
    customerPriceIds: { label: 'Kundenpreise (Preislisten)', type: 'one2many', relation: 'price_list_item', inverse: 'productId', group: 'price', readonly: true },
    taxRate: {
      label: 'Umsatzsteuer',
      type: 'selection',
      required: true,
      options: [
        ['19', '19 %'],
        ['7', '7 %'],
        ['0', '0 % (steuerfrei, Nullsteuersatz, Reverse Charge)'],
      ],
      group: 'price',
    },
    taxNoteId: {
      label: 'Steuerhinweis',
      type: 'many2one',
      relation: 'tax_note',
      group: 'price',
      help: 'Pflichttext auf der Rechnung (z. B. für eine Steuerbefreiung); gilt für Positionen mit dem Steuersatz des Hinweises',
    },
    deviceKindId: {
      label: 'Art des Geräts',
      type: 'many2one',
      relation: 'device_kind',
      group: 'device',
      help: 'Gesetzt = verbaute Geräte werden mit Seriennummer beim Kunden erfasst',
    },
    warrantyMonths: { label: 'Garantie (Monate)', type: 'int', group: 'device' },
    powerKw: { label: 'Nennleistung (kW)', type: 'decimal', digits: 3, group: 'device' },
    description: { label: 'Beschreibung', type: 'text', group: 'desc' },
  },
  hooks: {
    async beforeCreate(data, ctx) {
      // Steuerhinweis gewählt: dessen Satz vorschlagen
      if (data.taxNoteId && !data.taxRate) {
        const [n] = await ctx.tx.select({ rate: taxNotes.rate }).from(taxNotes).where(eq(taxNotes.id, data.taxNoteId as number));
        if (n) data.taxRate = n.rate;
      }
    },
  },
  actions: [
    {
      key: 'labels',
      label: 'Etiketten drucken',
      permission: 'write',
      input: {
        count: { label: 'Anzahl', type: 'int', required: true },
        skip: { label: 'Leere Etiketten am Bogenanfang', type: 'int', help: 'für angebrochene Bögen (3 × 8 Etiketten, 70 × 37 mm)' },
      },
      defaults: () => ({ count: 1, skip: 0 }),
      async run(record, input, ctx) {
        const code = (record.barcode as string) || (record.defaultCode as string);
        if (!code) throw new UserError('Für das Etikett bitte zuerst Barcode oder Interne Referenz eintragen', 400);
        const count = Math.min(Math.max(Number(input.count) || 1, 1), 240);
        const label = { code, title: String(record.name), subtitle: record.defaultCode && record.defaultCode !== code ? String(record.defaultCode) : null };
        const pdf = await renderLabels(Array(count).fill(label), { skip: Number(input.skip) || 0 });
        const id = await ctx.attach({ name: `Etiketten ${record.name}.pdf`, mimeType: 'application/pdf', data: pdf, purpose: 'labels' });
        return { message: `${count} Etiketten erstellt`, download: id };
      },
    },
  ],
});
