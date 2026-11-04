import { productCategories, products, uoms } from '../db/schema';
import { UserError } from '../core/errors';
import { defineModel } from '../core/model';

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
    supplierId: { label: 'Lieferant', type: 'many2one', relation: 'partner', group: 'stock', help: 'Wird beim Beschaffen für die Bestellung verwendet' },
    trackPieces: { label: 'Kabelstücke einzeln verfolgen', type: 'bool', group: 'stock' },
    piecesLength: { label: 'Summe Restlängen (Kabelstücke)', type: 'decimal', readonly: true, group: 'stock', showIf: { trackPieces: true } },
    piecesDeviation: { label: 'Abweichung zum Bestand', type: 'decimal', readonly: true, group: 'stock', showIf: { trackPieces: true }, help: 'Bestand minus Restlängen – nur zur Kontrolle' },
    salePrice: { label: 'Verkaufspreis (netto)', type: 'money', list: true, group: 'price' },
    costPrice: { label: 'Einkaufspreis (netto)', type: 'money', list: true, group: 'price' },
    taxRate: {
      label: 'Umsatzsteuer',
      type: 'selection',
      required: true,
      options: [
        ['19', '19 %'],
        ['7', '7 %'],
        ['0', '0 % (steuerfrei / Reverse Charge)'],
      ],
      group: 'price',
    },
    description: { label: 'Beschreibung', type: 'text', group: 'desc' },
  },
});
