import { productCategories, products, uoms } from '../db/schema';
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

/** Arten verbauter Geräte (Gerät mit Seriennummer beim Kunden) */
export const DEVICE_KINDS: [string, string][] = [
  ['pv_module', 'PV-Modul'],
  ['inverter', 'Wechselrichter'],
  ['battery', 'Stromspeicher'],
  ['wallbox', 'Ladestation / Wallbox'],
  ['heat_pump', 'Wärmepumpe'],
  ['meter', 'Zähler'],
  ['other', 'Sonstiges Gerät'],
];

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
    supplierId: { label: 'Lieferant', type: 'many2one', relation: 'partner', group: 'stock', help: 'Wird beim Beschaffen für die Bestellung verwendet' },
    trackPieces: { label: 'Kabelstücke einzeln verfolgen', type: 'bool', group: 'stock' },
    piecesLength: { label: 'Summe Restlängen (Kabelstücke)', type: 'decimal', readonly: true, group: 'stock', showIf: { trackPieces: true } },
    piecesDeviation: { label: 'Abweichung zum Bestand', type: 'decimal', readonly: true, group: 'stock', showIf: { trackPieces: true }, help: 'Bestand minus Restlängen – nur zur Kontrolle' },
    quantIds: { label: 'Bestand je Lagerplatz', type: 'one2many', relation: 'stock_quant', inverse: 'productId', group: 'stock', showIf: { type: 'storable' } },
    salePrice: { label: 'Verkaufspreis (netto)', type: 'money', list: true, group: 'price' },
    costPrice: { label: 'Einkaufspreis (netto)', type: 'money', list: true, group: 'price' },
    taxRate: {
      label: 'Umsatzsteuer',
      type: 'selection',
      required: true,
      options: [
        ['19', '19 %'],
        ['7', '7 %'],
        ['0', '0 % (steuerfrei, PV-Nullsteuersatz, Reverse Charge)'],
      ],
      group: 'price',
    },
    pvZeroRate: {
      label: 'PV-Nullsteuersatz (§ 12 Abs. 3 UStG)',
      type: 'bool',
      group: 'price',
      help: 'Für PV-Module, Wechselrichter, Speicher und deren Montage bei begünstigten Anlagen; gilt für Positionen mit 0 % – auf der Rechnung steht dann der Pflichthinweis',
    },
    deviceKind: {
      label: 'Art des Geräts',
      type: 'selection',
      options: DEVICE_KINDS,
      group: 'device',
      help: 'Gesetzt = verbaute Geräte werden mit Seriennummer beim Kunden erfasst',
    },
    warrantyMonths: { label: 'Garantie (Monate)', type: 'int', group: 'device', showIf: { deviceKind: DEVICE_KINDS.map(([k]) => k) } },
    powerKw: { label: 'Leistung (kW, bei Modulen kWp)', type: 'decimal', digits: 3, group: 'device', showIf: { deviceKind: DEVICE_KINDS.map(([k]) => k) } },
    description: { label: 'Beschreibung', type: 'text', group: 'desc' },
  },
  hooks: {
    beforeCreate(data) {
      // PV-Produkt: Nullsteuersatz vorschlagen
      if (data.pvZeroRate && !data.taxRate) data.taxRate = '0';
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
