/**
 * Meldebestände: je Produkt und Lagerort (Lager oder Fahrzeug) Meldebestand und Höchstbestand. Die Datenbank rechnet
 * Bestand, Erwartet und „nachbestellen“ (Migration 0167); Vorschläge und Belege: stock/replenish.ts, Seite „Nachbestellen“.
 */
import { and, eq } from 'drizzle-orm';
import { stockReorderRules } from '../db/schema';
import { UserError } from '../core/errors';
import { ActionDef, defineModel } from '../core/model';
import { replenish } from '../stock/replenish';

export const stockReorderRuleModel = defineModel({
  name: 'stock_reorder_rule',
  label: 'Meldebestand',
  labelPlural: 'Meldebestände',
  app: 'Lager',
  icon: 'boxes',
  table: stockReorderRules,
  displayField: 'displayName',
  order: 'productId',
  companyField: 'companyId',
  groups: [
    { key: 'main', label: 'Meldebestand' },
    { key: 'stock', label: 'Bestand und Bedarf' },
  ],
  fields: {
    displayName: { label: 'Bezeichnung', type: 'char', readonly: true, hidden: true },
    productId: { label: 'Produkt', type: 'many2one', relation: 'product', required: true, list: true, search: true, group: 'main', domain: { type: '=storable' } },
    locationId: {
      label: 'Lagerort',
      type: 'many2one',
      relation: 'stock_location',
      required: true,
      list: true,
      group: 'main',
      help: 'Lager oder Fahrzeug – gezählt wird der Bestand samt Regalen und Fächern',
    },
    minQty: { label: 'Meldebestand', type: 'decimal', digits: 3, required: true, list: true, group: 'main', help: 'Erreicht oder unterschreitet der erwartete Bestand diese Menge, wird nachbestellt' },
    maxQty: { label: 'Höchstbestand', type: 'decimal', digits: 3, required: true, list: true, group: 'main', help: 'Aufgefüllt wird bis zu dieser Menge' },
    multiple: { label: 'In Vielfachen von', type: 'decimal', digits: 3, group: 'main', help: 'z. B. 100 für Ringe zu 100 m oder die Verpackungseinheit; leer = genau bis zum Höchstbestand' },
    sourceLocationId: {
      label: 'Nachfüllen aus Lager',
      type: 'many2one',
      relation: 'stock_location',
      group: 'main',
      help: 'Für Fahrzeuge: statt zu bestellen eine Materialanforderung aus diesem Lager; was dort fehlt, bestellt „Beschaffen“',
    },
    supplierId: {
      label: 'Lieferant',
      type: 'many2one',
      relation: 'partner',
      group: 'main',
      showIf: { sourceLocationId: false },
      help: 'Leer = Hauptlieferant des Produkts, sonst der günstigste Lieferantenpreis',
    },
    notes: { label: 'Notizen', type: 'text', group: 'main' },
    qtyOnHand: { label: 'Bestand', type: 'decimal', digits: 3, readonly: true, list: true, group: 'stock' },
    qtyReserved: { label: 'Kommissioniert, noch nicht ausgegeben', type: 'decimal', digits: 3, readonly: true, group: 'stock', help: 'Geplante Bewegungen aus diesem Ort (z. B. für Materialanforderungen) – nicht mehr verfügbar' },
    qtyIncoming: { label: 'Unterwegs', type: 'decimal', digits: 3, readonly: true, group: 'stock', help: 'Offene Bestellungen an diesen Ort (auch Entwürfe; ohne die für Materialanforderungen) und laufende Nachfüllungen' },
    qtyForecast: { label: 'Erwartet', type: 'decimal', digits: 3, readonly: true, list: true, group: 'stock', help: 'Bestand − kommissioniert + unterwegs' },
    triggered: { label: 'Nachbestellen', type: 'bool', readonly: true, list: true, group: 'stock' },
    qtyToOrder: { label: 'Menge bis Höchstbestand', type: 'decimal', digits: 3, readonly: true, list: true, group: 'stock', showIf: { triggered: true } },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, group: 'main' },
  },
  actions: [
    {
      key: 'replenish',
      label: 'Jetzt nachbestellen',
      primary: true,
      visibleIf: { triggered: true },
      input: { qty: { label: 'Menge', type: 'decimal', digits: 3, required: true } },
      defaults: (record) => ({ qty: record.qtyToOrder }),
      async run(record, input, ctx) {
        const res = await replenish(ctx.tx, ctx.user, [{ ruleId: record.id as number, qty: input.qty as string }]);
        await ctx.note(`Nachbestellt: ${res.docs.map((d) => d.number).join(', ')}.`);
        const d = res.docs[0];
        return { message: res.message, open: d ? { model: d.model, id: d.id } : undefined };
      },
    },
  ],
});

/** Aktion am Lagerort: Meldebestände eines anderen Ortes übernehmen (z. B. Sollbestand eines Fahrzeugs für alle) */
export const copyReorderRulesAction: ActionDef = {
  key: 'copyReorderRules',
  label: 'Meldebestände übernehmen',
  module: 'purchase',
  requires: 'stock_reorder_rule.create',
  input: {
    fromLocationId: { label: 'Von Lagerort', type: 'many2one', relation: 'stock_location', required: true, help: 'z. B. ein Fahrzeug mit vollständigem Sollbestand' },
  },
  async run(record, input, ctx) {
    const from = Number(input.fromLocationId);
    if (from === record.id) throw new UserError('Bitte einen anderen Lagerort wählen', 400, { fromLocationId: 'Gleicher Ort' });
    const rules = await ctx.tx.select().from(stockReorderRules).where(and(eq(stockReorderRules.locationId, from), eq(stockReorderRules.active, true)));
    if (!rules.length) throw new UserError('Dort sind keine Meldebestände eingetragen', 404, { fromLocationId: 'Keine Meldebestände' });
    const have = new Set(
      (await ctx.tx.select({ p: stockReorderRules.productId }).from(stockReorderRules).where(and(eq(stockReorderRules.locationId, record.id as number), eq(stockReorderRules.active, true)))).map((x) => x.p),
    );
    let n = 0;
    for (const r of rules) {
      if (have.has(r.productId)) continue;
      await ctx.tx.insert(stockReorderRules).values({
        productId: r.productId,
        locationId: record.id as number,
        minQty: r.minQty,
        maxQty: r.maxQty,
        multiple: r.multiple,
        supplierId: r.supplierId,
        // ein Lager füllt sich nicht aus sich selbst
        sourceLocationId: r.sourceLocationId === record.id ? null : r.sourceLocationId,
        notes: r.notes,
        createdBy: ctx.user.id,
        updatedBy: ctx.user.id,
      });
      n++;
    }
    const skipped = rules.length - n;
    await ctx.note(`${n} Meldebestände übernommen${skipped ? `, ${skipped} schon vorhanden` : ''}.`);
    return `${n} Meldebestände übernommen${skipped ? ` – ${skipped} gab es hier schon` : ''}`;
  },
};
