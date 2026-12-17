/**
 * Angebotskalkulation (App Faktura, Modul „quote_costing“): Zuschlagskalkulation mit vorbestimmten Zuschlägen.
 *  - Kalkulationsschema: Mittellohn je Stunde und Zuschläge je Kostenart (Baustellengemeinkosten, Allgemeine
 *    Geschäftskosten, Wagnis und Gewinn) für Lohn, Stoffe, Geräte und Sonstiges/Nachunternehmer
 *  - Kalkulationsansätze je Angebotsposition: Einzelkosten der Teilleistung je Einheit (Stunden, Stoffe, Geräte …)
 *  - am Auftrag: kalkulierter Einheitspreis je Position, Stunden, Einzelkosten, kalkulierte Summe, Deckungsbeitrag;
 *    „Kalkulierte Preise übernehmen“ und Preisblätter angelehnt an die Formblätter 221/223 (sales/calculation.controller.ts)
 * Rechnen, Sätze festhalten (Urkalkulation ab der Beauftragung) und Ansätze aus dem Produkt: Datenbank (Migration 0175).
 * Kosten sieht nur, wer das Recht „sale_order.costing“ hat.
 */
import { eq, sql } from 'drizzle-orm';
import { calcItems, calcSchemes, saleOrders } from '../db/schema';
import { ActionDef, defineModel, FieldDef, Options } from '../core/model';
import { money } from '../core/pdf';

const APP = 'Faktura';
export const COSTING_PERM = 'sale_order.costing';
const COSTING = { perm: COSTING_PERM } as const;

export const CALC_KINDS: Options = [
  ['labor', 'Lohn (Stunden)'],
  ['material', 'Stoffe'],
  ['equipment', 'Geräte'],
  ['other', 'Sonstiges / Nachunternehmer'],
];

const KIND_GROUPS: [string, string][] = [
  ['labor', 'Zuschläge auf Lohn'],
  ['material', 'Zuschläge auf Stoffe'],
  ['equipment', 'Zuschläge auf Geräte'],
  ['other', 'Zuschläge auf Sonstiges / Nachunternehmer'],
];

/** je Kostenart: Baustellengemeinkosten, Allgemeine Geschäftskosten, Wagnis und Gewinn, Summe */
const surchargeFields = (): Record<string, FieldDef> =>
  Object.fromEntries(
    KIND_GROUPS.flatMap(([k]) => [
      [`${k}Site`, { label: 'Baustellengemeinkosten (%)', type: 'decimal', group: k, help: 'Kosten der Baustelle, die keiner Position zugeordnet sind (Einrichtung, Bauleitung, Container …)' }],
      [`${k}Overhead`, { label: 'Allgemeine Geschäftskosten (%)', type: 'decimal', group: k, help: 'Kosten des Betriebs (Verwaltung, Büro, Versicherungen …)' }],
      [`${k}Profit`, { label: 'Wagnis und Gewinn (%)', type: 'decimal', group: k }],
      [`${k}Surcharge`, { label: 'Zuschlag gesamt (%)', type: 'decimal', readonly: true, list: true, group: k }],
    ]),
  );

export const calcSchemeModel = defineModel({
  name: 'calc_scheme',
  label: 'Kalkulationsschema',
  labelPlural: 'Kalkulationsschemata',
  app: APP,
  icon: 'settings',
  table: calcSchemes,
  displayField: 'name',
  order: 'name',
  companyField: 'companyId',
  groups: [
    { key: 'main', label: 'Kalkulationsschema' },
    ...KIND_GROUPS.map(([key, label]) => ({ key, label })),
    { key: 'notes', label: 'Notizen' },
  ],
  fields: {
    name: { label: 'Name', type: 'char', maxLength: 100, required: true, list: true, search: true, group: 'main', help: 'z. B. „Standard 2027“ oder „Öffentliche Ausschreibungen“' },
    isDefault: { label: 'Vorgabe für neue Angebote', type: 'bool', list: true, group: 'main', help: 'Eines je Unternehmen; ein neues als Vorgabe löst das bisherige ab' },
    wageRate: {
      label: 'Mittellohn je Stunde',
      type: 'money',
      list: true,
      group: 'main',
      help: 'Durchschnittlicher Stundenlohn der Kolonne einschließlich Lohnnebenkosten, ohne Zuschläge. Leer = Kostensatz des Unternehmens (wie in der Nachkalkulation)',
    },
    ...surchargeFields(),
    notes: { label: 'Notizen', type: 'text', group: 'notes', help: 'z. B. Grundlage der Sätze (Betriebsabrechnung des Vorjahres)' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main', help: 'Leer = für alle Unternehmen' },
  },
});

export const calcItemModel = defineModel({
  name: 'calc_item',
  label: 'Kalkulationsansatz',
  labelPlural: 'Kalkulationsansätze',
  app: APP,
  table: calcItems,
  companyVia: 'lineId',
  displayField: 'description',
  order: 'sequence',
  hideInMenu: true,
  fields: {
    lineId: { label: 'Position', type: 'many2one', relation: 'sale_order_line', required: true },
    kind: { label: 'Kostenart', type: 'selection', options: CALC_KINDS, required: true, list: true },
    productId: { label: 'Produkt', type: 'many2one', relation: 'product', list: true, showIf: { kind: { not: 'labor' } }, help: 'Stoffe: Bezeichnung, Einheit und Einkaufspreis vom Produkt' },
    description: { label: 'Bezeichnung', type: 'char', maxLength: 200, list: true, help: 'Leer = Produkt bzw. Kostenart' },
    quantity: {
      label: 'Menge je Einheit',
      type: 'decimal',
      digits: 4,
      required: true,
      list: true,
      help: 'Je Einheit der Position – bei Lohn Stunden (z. B. 0,25 Std je m), bei Stoffen z. B. 1,05 m je m',
    },
    uomId: { label: 'Einheit', type: 'many2one', relation: 'uom', list: true, showIf: { kind: { not: 'labor' } } },
    unitCost: {
      label: 'Kosten je Einheit',
      type: 'money',
      digits: 4,
      list: true,
      help: 'Lohn: leer = Mittellohn des Kalkulationsschemas (sonst z. B. ein Meister- oder Fremdstundensatz). Stoffe: leer = Einkaufspreis des Produkts',
    },
    wastePercent: { label: 'Verschnitt / Verlust (%)', type: 'decimal', showIf: { kind: ['material', 'other'] } },
    cost: { label: 'Einzelkosten je Einheit der Position', type: 'money', digits: 4, readonly: true, list: true },
    sequence: { label: 'Reihenfolge', type: 'int' },
  },
});

/* ───────────── am Auftrag und an der Position (Feldrecht „sale_order.costing“) ───────────── */

const calcShown = { calcPrice: { not: null } };

/** Felder der Auftragsposition: je Einheit, von der Datenbank aus den Ansätzen gerechnet */
export const LINE_CALC_FIELDS: Record<string, FieldDef> = {
  calcPrice: {
    restricted: COSTING,
    label: 'Kalkulierter Einheitspreis',
    type: 'money',
    readonly: true,
    list: true,
    showIf: calcShown,
    help: 'Einzelkosten mit den Zuschlägen des Kalkulationsschemas. „Kalkulierte Preise übernehmen“ am Angebot setzt ihn als Einzelpreis',
  },
  calcHours: { restricted: COSTING, label: 'Zeitansatz (Std je Einheit)', type: 'decimal', digits: 4, readonly: true, showIf: calcShown },
  calcCost: { restricted: COSTING, label: 'Einzelkosten je Einheit', type: 'money', digits: 4, readonly: true, showIf: calcShown },
  calcLabor: { restricted: COSTING, label: 'Lohn je Einheit (mit Zuschlag)', type: 'money', digits: 4, readonly: true, showIf: calcShown },
  calcMaterial: { restricted: COSTING, label: 'Stoffe je Einheit (mit Zuschlag)', type: 'money', digits: 4, readonly: true, showIf: calcShown },
  calcEquipment: { restricted: COSTING, label: 'Geräte je Einheit (mit Zuschlag)', type: 'money', digits: 4, readonly: true, showIf: calcShown },
  calcOther: { restricted: COSTING, label: 'Sonstiges je Einheit (mit Zuschlag)', type: 'money', digits: 4, readonly: true, showIf: calcShown },
  calcItemIds: {
    label: 'Kalkulation',
    type: 'one2many',
    relation: 'calc_item',
    inverse: 'lineId',
    showIf: { displayType: 'item' },
    help: 'Einzelkosten je Einheit der Position. Mit der Beauftragung festgeschrieben (Urkalkulation)',
  },
};

const orderCalcShown = { calcLines: { not: 0 } };

/** Felder des Auftrags: Schema und Summen der Kalkulation */
export const ORDER_CALC_FIELDS: Record<string, FieldDef> = {
  calcSchemeId: {
    restricted: COSTING,
    label: 'Kalkulationsschema',
    type: 'many2one',
    relation: 'calc_scheme',
    group: 'calc',
    help: 'Mittellohn und Zuschläge. Leer = Kostensatz des Unternehmens ohne Zuschläge. Mit der Beauftragung festgeschrieben (Urkalkulation)',
  },
  calcHours: { restricted: COSTING, label: 'Stunden (kalkuliert)', type: 'decimal', readonly: true, group: 'calc', showIf: orderCalcShown },
  calcCost: { restricted: COSTING, label: 'Einzelkosten', type: 'money', readonly: true, group: 'calc', showIf: orderCalcShown, help: 'Lohn, Stoffe, Geräte und Sonstiges ohne Zuschläge' },
  calcAmount: { restricted: COSTING, label: 'Kalkulierte Summe (netto)', type: 'money', readonly: true, group: 'calc', showIf: orderCalcShown, help: 'Menge × kalkulierter Einheitspreis der kalkulierten Positionen (ohne Wahlpositionen)' },
  calcMargin: { restricted: COSTING, label: 'Deckungsbeitrag', type: 'money', readonly: true, group: 'calc', showIf: orderCalcShown, help: 'Auftragswert netto minus Einzelkosten – deckt Gemeinkosten, Wagnis und Gewinn' },
  calcMarginPercent: { restricted: COSTING, label: 'Deckungsbeitrag (%)', type: 'decimal', digits: 1, readonly: true, group: 'calc', showIf: orderCalcShown },
  calcMissing: {
    restricted: COSTING,
    label: 'Positionen ohne Kalkulation',
    type: 'int',
    readonly: true,
    group: 'calc',
    showIf: { calcMissing: { not: 0 }, calcLines: { not: 0 } },
    help: 'Zählen im Auftragswert, aber ohne Kosten – der Deckungsbeitrag ist dann zu hoch',
  },
  calcLines: { restricted: COSTING, label: 'Kalkulierte Positionen', type: 'int', readonly: true, hidden: true },
};

/** Aktionen am Auftrag */
export const ORDER_CALC_ACTIONS: ActionDef[] = [
  {
    key: 'applyCalcPrices',
    label: 'Kalkulierte Preise übernehmen',
    module: 'quote_costing',
    requires: COSTING_PERM,
    visibleIf: { state: ['draft', 'sent'], calcLines: { not: 0 } },
    confirm: 'Den Einzelpreis aller kalkulierten Positionen auf den kalkulierten Einheitspreis setzen? Andere Preise dieser Positionen werden überschrieben.',
    async run(record, _input, ctx) {
      const res = await ctx.tx.execute(sql`
        UPDATE sale_order_lines SET unit_price = calc_price, price_manual = true, price_rule_id = NULL, updated_at = now(), updated_by = ${ctx.user.id}
        WHERE order_id = ${record.id as number} AND active AND display_type = 'item' AND calc_price IS NOT NULL AND unit_price IS DISTINCT FROM calc_price
        RETURNING id`);
      const n = res.rows.length;
      if (!n) return 'Alle kalkulierten Positionen haben schon den kalkulierten Preis';
      const [o] = await ctx.tx.select({ amount: saleOrders.amountUntaxed, margin: saleOrders.calcMarginPercent }).from(saleOrders).where(eq(saleOrders.id, record.id as number));
      const msg =
        `${n} ${n === 1 ? 'Einzelpreis' : 'Einzelpreise'} aus der Kalkulation übernommen – Auftragswert ${money.format(Number(o.amount))} netto ` +
        `(vorher ${money.format(Number(record.amountUntaxed))})${o.margin !== null ? `, Deckungsbeitrag ${String(o.margin).replace('.', ',')} %` : ''}`;
      await ctx.note(`${msg}.`);
      return msg;
    },
  },
  {
    key: 'calcSheets',
    label: 'Preisblätter (Kalkulation)',
    module: 'quote_costing',
    permission: 'read',
    requires: COSTING_PERM,
    visibleIf: { calcLines: { not: 0 } },
    async run(record) {
      return { message: 'Preisblätter öffnen', url: `/api/sales/orders/${record.id}/calculation` };
    },
  },
];
