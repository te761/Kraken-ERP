/**
 * Lager (Stufe 6): Lagerorte, Bestand, Lagerbewegungen, Kabelstücke.
 * Bestand ändert sich nur über gebuchte Bewegungen; die Datenbank verhindert negativen Bestand,
 * gebuchte Bewegungen bleiben unverändert (Korrektur per Gegenbuchung). Jedes Fahrzeug ist ein Lagerort.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import { cableCuts, cablePieces, stockInventories, stockInventoryLines, stockLocations, stockMoves, stockQuants, tasks } from '../db/schema';
import { UserError } from '../core/errors';
import { defineModel, Options } from '../core/model';
import { renderLabels } from '../core/pdf';
import type { Tx } from '../db/client';
import { copyReorderRulesAction } from './reorder';

const APP = 'Lager';

export const LOCATION_KINDS: Options = [
  ['internal', 'Lager'],
  ['vehicle', 'Fahrzeug'],
  ['site', 'Einsatzort / Verbrauch'],
  ['supplier', 'Lieferant'],
  ['scrap', 'Ausschuss'],
  ['inventory', 'Inventurdifferenz'],
];

export const stockLocationModel = defineModel({
  name: 'stock_location',
  label: 'Lagerort',
  labelPlural: 'Lagerorte',
  app: APP,
  icon: 'building',
  table: stockLocations,
  displayField: 'completeName',
  order: 'completeName',
  companyField: 'companyId',
  groups: [
    { key: 'main', label: 'Lagerort' },
    { key: 'bins', label: 'Regale und Fächer' },
    { key: 'stock', label: 'Bestand an diesem Platz' },
    { key: 'all', label: 'Bestand im ganzen Lager (alle Plätze)' },
    { key: 'reorder', label: 'Meldebestände' },
  ],
  fields: {
    name: { label: 'Name', type: 'char', required: true, maxLength: 100, search: true, group: 'main', help: 'z. B. Hauptlager, Regal A, Fach A-03' },
    completeName: { label: 'Lagerplatz', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    code: { label: 'Kürzel', type: 'char', maxLength: 20, list: true, search: true, group: 'main', help: 'z. B. MSTD' },
    kind: { label: 'Art', type: 'selection', options: LOCATION_KINDS, list: true, group: 'main', help: 'Plätze übernehmen die Art ihres Lagers' },
    parentId: { label: 'Gehört zu', type: 'many2one', relation: 'stock_location', group: 'main', help: 'Regal im Lager, Fach im Regal' },
    barcode: { label: 'Barcode', type: 'char', maxLength: 60, list: true, search: true, group: 'main', help: 'leer lassen: LP-Nummer wird vergeben und steht auf dem Etikett' },
    vehicleId: { label: 'Fahrzeug', type: 'many2one', relation: 'vehicle', readonly: true, group: 'main' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
    childIds: { label: 'Plätze', type: 'one2many', relation: 'stock_location', inverse: 'parentId', group: 'bins' },
    quantIds: { label: 'Bestand an diesem Platz', type: 'one2many', relation: 'stock_quant', inverse: 'locationId', group: 'stock' },
    warehouseQuantIds: {
      label: 'Bestand im ganzen Lager (alle Plätze)',
      type: 'one2many',
      relation: 'stock_quant',
      inverse: 'warehouseId',
      group: 'all',
      showIf: { parentId: false },
    },
    reorderRuleIds: { label: 'Meldebestände', type: 'one2many', relation: 'stock_reorder_rule', inverse: 'locationId', group: 'reorder', showIf: { kind: ['internal', 'vehicle'] } },
  },
  actions: [
    copyReorderRulesAction,
    {
      key: 'labels',
      label: 'Etiketten drucken',
      permission: 'write',
      input: {
        withChildren: { label: 'Mit allen Plätzen darunter', type: 'bool' },
        skip: { label: 'Leere Etiketten am Bogenanfang', type: 'int', help: 'für angebrochene Bögen (3 × 8 Etiketten, 70 × 37 mm)' },
      },
      defaults: () => ({ withChildren: true, skip: 0 }),
      async run(record, input, ctx) {
        const ids = input.withChildren
          ? ((await ctx.tx.execute(sql`SELECT stock_location_tree(${record.id as number}) AS id`)).rows as { id: number }[]).map((r) => r.id)
          : [record.id as number];
        const rows = await ctx.tx
          .select({ name: stockLocations.name, completeName: stockLocations.completeName, barcode: stockLocations.barcode })
          .from(stockLocations)
          .where(and(inArray(stockLocations.id, ids), eq(stockLocations.active, true)))
          .orderBy(stockLocations.completeName);
        const pdf = await renderLabels(
          rows.map((r) => ({ code: r.barcode!, title: r.name, subtitle: r.completeName?.endsWith(` / ${r.name}`) ? r.completeName.slice(0, -(r.name.length + 3)) : null })),
          { skip: Number(input.skip) || 0 },
        );
        const id = await ctx.attach({ name: `Etiketten ${record.name}.pdf`, mimeType: 'application/pdf', data: pdf, purpose: 'labels' });
        return { message: `${rows.length} Etiketten erstellt`, download: id };
      },
    },
  ],
  hooks: {
    async beforeCreate(data, ctx) {
      if (!data.kind) {
        const [p] = data.parentId ? await ctx.tx.select({ kind: stockLocations.kind }).from(stockLocations).where(eq(stockLocations.id, data.parentId as number)) : [];
        data.kind = p?.kind ?? 'internal';
      }
    },
  },
});

export const stockQuantModel = defineModel({
  name: 'stock_quant',
  label: 'Bestand',
  labelPlural: 'Bestand',
  app: APP,
  icon: 'box',
  table: stockQuants,
  displayField: 'productId',
  order: 'productId',
  companyField: 'companyId',
  fields: {
    productId: { label: 'Produkt', type: 'many2one', relation: 'product', readonly: true, list: true, search: true },
    locationId: { label: 'Lagerplatz', type: 'many2one', relation: 'stock_location', readonly: true, list: true },
    warehouseId: { label: 'Lager', type: 'many2one', relation: 'stock_location', readonly: true },
    quantity: { label: 'Menge', type: 'decimal', readonly: true, list: true },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
    updatedAt: { label: 'Letzte Bewegung', type: 'datetime', readonly: true, list: true },
  },
  hooks: {
    beforeCreate() {
      throw new UserError('Bestand entsteht nur durch Lagerbewegungen', 400);
    },
    beforeWrite() {
      throw new UserError('Bestand ändert sich nur durch Lagerbewegungen', 400);
    },
  },
});

export const stockMoveModel = defineModel({
  name: 'stock_move',
  label: 'Lagerbewegung',
  labelPlural: 'Lagerbewegungen',
  app: APP,
  icon: 'truck',
  table: stockMoves,
  displayField: 'reference',
  order: '-id',
  companyField: 'companyId',
  readonlyIf: { state: ['done', 'cancelled'] },
  fields: {
    reference: { label: 'Bezug', type: 'char', maxLength: 100, list: true, search: true, help: 'z. B. Lieferschein, Inventur' },
    productId: { label: 'Produkt', type: 'many2one', relation: 'product', required: true, list: true },
    quantity: { label: 'Menge', type: 'decimal', required: true, list: true },
    fromLocationId: { label: 'Von', type: 'many2one', relation: 'stock_location', required: true, list: true },
    toLocationId: { label: 'Nach', type: 'many2one', relation: 'stock_location', required: true, list: true },
    state: {
      label: 'Status',
      type: 'selection',
      readonly: true,
      list: true,
      options: [
        ['draft', 'Geplant'],
        ['done', 'Gebucht'],
        ['cancelled', 'Verworfen'],
      ],
    },
    doneAt: { label: 'Gebucht am', type: 'datetime', readonly: true, list: true },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project' },
    taskId: { label: 'Aufgabe', type: 'many2one', relation: 'task' },
    purchaseLineId: { label: 'Bestellposition', type: 'many2one', relation: 'purchase_order_line', readonly: true },
    requestLineId: { label: 'Anforderungsposition', type: 'many2one', relation: 'material_request_line', readonly: true },
    cablePieceId: { label: 'Kabelstück', type: 'many2one', relation: 'cable_piece', readonly: true },
    note: { label: 'Notiz', type: 'text' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  actions: [
    {
      key: 'book',
      label: 'Buchen',
      primary: true,
      visibleIf: { state: 'draft' },
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'done' });
        return 'Gebucht';
      },
    },
    {
      key: 'discard',
      label: 'Verwerfen',
      visibleIf: { state: 'draft' },
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'cancelled' });
        return 'Verworfen';
      },
    },
  ],
  hooks: {
    async beforeCreate(data, ctx) {
      if (data.taskId && !data.projectId) {
        const [t] = await ctx.tx.select({ p: tasks.projectId }).from(tasks).where(eq(tasks.id, data.taskId as number));
        data.projectId = t?.p ?? null;
      }
    },
  },
});

/* ───────────── Kabelstücke ───────────── */

export const cablePieceModel = defineModel({
  name: 'cable_piece',
  label: 'Kabelstück',
  labelPlural: 'Kabelstücke',
  app: APP,
  icon: 'tape',
  table: cablePieces,
  displayField: 'number',
  order: '-id',
  companyField: 'companyId',
  groups: [
    { key: 'main', label: 'Kabelstück' },
    { key: 'cuts', label: 'Zuschnitte' },
  ],
  fields: {
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    productId: { label: 'Kabel', type: 'many2one', relation: 'product', required: true, list: true, group: 'main' },
    locationId: { label: 'Lagerort', type: 'many2one', relation: 'stock_location', list: true, group: 'main' },
    lot: { label: 'Charge / Trommel', type: 'char', maxLength: 60, search: true, group: 'main' },
    originalLength: { label: 'Ursprüngliche Länge (m)', type: 'decimal', required: true, group: 'main' },
    remainingLength: { label: 'Restlänge (m)', type: 'decimal', readonly: true, list: true, group: 'main' },
    state: {
      label: 'Status',
      type: 'selection',
      readonly: true,
      list: true,
      group: 'main',
      options: [
        ['available', 'Verfügbar'],
        ['used', 'Aufgebraucht'],
        ['scrap', 'Ausschuss'],
      ],
    },
    note: { label: 'Notiz', type: 'text', group: 'main' },
    cutIds: { label: 'Zuschnitte', type: 'one2many', relation: 'cable_cut', inverse: 'pieceId', group: 'cuts' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  actions: [
    {
      key: 'cut',
      label: 'Zuschnitt',
      primary: true,
      visibleIf: { state: 'available' },
      input: {
        length: { label: 'Länge (m)', type: 'decimal', required: true },
        taskId: { label: 'Für Aufgabe', type: 'many2one', relation: 'task' },
        reference: { label: 'Bezug', type: 'char', maxLength: 100, help: 'z. B. Belegnummer' },
      },
      async run(record, input, ctx) {
        const length = Number(String(input.length ?? '').replace(',', '.'));
        if (!(length > 0)) throw new UserError('Bitte eine Länge angeben', 400, { length: 'Größer als 0' });
        const [cut] = await ctx.tx
          .insert(cableCuts)
          .values({
            pieceId: record.id as number,
            length: length.toFixed(2),
            taskId: (input.taskId as number) ?? null,
            reference: (input.reference as string) ?? null,
            createdBy: ctx.user.id,
          })
          .returning({ moveId: cableCuts.moveId });
        const [p] = await ctx.tx.select({ rest: cablePieces.remainingLength, state: cablePieces.state }).from(cablePieces).where(eq(cablePieces.id, record.id as number));
        const rest = Number(p.rest).toLocaleString('de-DE');
        // Lagerartikel ohne Abbuchung: das Stück liegt an keinem geführten Lagerplatz – sagen statt verschweigen
        const unbooked = !cut.moveId && (await scalar(ctx.tx, sql`SELECT count(*)::int AS n FROM products WHERE id = ${record.productId as number} AND type = 'storable'`)) > 0;
        const hint = unbooked ? ' Nicht vom Bestand abgebucht: das Stück hat keinen Lagerplatz mit Bestandsführung.' : '';
        await ctx.note(`Zuschnitt ${length.toLocaleString('de-DE')} m${input.reference ? ` (${input.reference})` : ''} – Rest ${rest} m.${hint}`);
        return (p.state === 'used' ? 'Zugeschnitten – das Stück ist aufgebraucht' : `Zugeschnitten – Rest ${rest} m`) + hint;
      },
    },
    {
      key: 'scrap',
      label: 'Als Ausschuss markieren',
      visibleIf: { state: 'available' },
      confirm: 'Das Stück als Ausschuss markieren? Die Restlänge zählt dann nicht mehr.',
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'scrap' });
        return 'Als Ausschuss markiert';
      },
    },
    {
      key: 'restore',
      label: 'Wieder verfügbar',
      visibleIf: { state: 'scrap' },
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'available' });
        return 'Wieder verfügbar';
      },
    },
  ],
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('cable_piece');
      if (data.remainingLength === undefined) data.remainingLength = data.originalLength;
    },
  },
});

export const cableCutModel = defineModel({
  name: 'cable_cut',
  label: 'Zuschnitt',
  labelPlural: 'Zuschnitte',
  app: APP,
  icon: 'tape',
  table: cableCuts,
  companyVia: 'pieceId',
  displayField: 'reference',
  order: '-id',
  hideInMenu: true,
  fields: {
    pieceId: { label: 'Kabelstück', type: 'many2one', relation: 'cable_piece', readonly: true, list: true },
    length: { label: 'Länge (m)', type: 'decimal', readonly: true, list: true },
    taskId: { label: 'Aufgabe', type: 'many2one', relation: 'task', readonly: true, list: true },
    reference: { label: 'Bezug', type: 'char', readonly: true, list: true },
    createdAt: { label: 'Zeitpunkt', type: 'datetime', readonly: true, list: true },
  },
  hooks: {
    beforeCreate() {
      throw new UserError('Zuschnitte bitte über „Zuschnitt“ am Kabelstück erfassen', 400);
    },
  },
});


/* ───────────── Inventur ───────────── */

const INVENTORY_STATES: Options = [
  ['draft', 'Entwurf'],
  ['counting', 'Zählung läuft'],
  ['done', 'Abgeschlossen'],
  ['cancelled', 'Abgebrochen'],
];

async function scalar(tx: Tx, q: ReturnType<typeof sql>) {
  const res = await tx.execute(q);
  return Number((res.rows[0] as { n: number }).n);
}

export const stockInventoryModel = defineModel({
  name: 'stock_inventory',
  label: 'Inventur',
  labelPlural: 'Inventuren',
  app: APP,
  icon: 'list',
  table: stockInventories,
  displayField: 'number',
  calendar: { start: 'date', title: ['number', 'name'], muted: { field: 'state', values: ['done', 'cancelled'] }, holidays: true },
  order: '-id',
  companyField: 'companyId',
  readonlyIf: { state: ['done', 'cancelled'] },
  groups: [
    { key: 'main', label: 'Inventur' },
    { key: 'lines', label: 'Zählliste' },
  ],
  fields: {
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    name: { label: 'Bezeichnung', type: 'char', maxLength: 200, list: true, search: true, group: 'main', help: 'z. B. Jahresinventur 2026, Regal A' },
    locationId: {
      label: 'Bereich',
      type: 'many2one',
      relation: 'stock_location',
      required: true,
      list: true,
      group: 'main',
      help: 'Lager, Regal, Fach oder Fahrzeug – gezählt wird mit allen Plätzen darunter',
    },
    date: { label: 'Stichtag', type: 'date', list: true, group: 'main' },
    state: { label: 'Status', type: 'selection', readonly: true, list: true, options: INVENTORY_STATES, group: 'main' },
    doneAt: { label: 'Abgeschlossen am', type: 'datetime', readonly: true, group: 'main' },
    notes: { label: 'Notizen', type: 'text', group: 'main' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
    lineIds: { label: 'Zählliste', type: 'one2many', relation: 'stock_inventory_line', inverse: 'inventoryId', group: 'lines' },
  },
  actions: [
    {
      key: 'start',
      label: 'Zählliste erstellen',
      primary: true,
      visibleIf: { state: 'draft' },
      async run(record, _input, ctx) {
        const n = await scalar(ctx.tx, sql`SELECT stock_inventory_start(${record.id as number}, ${ctx.user.id}) AS n`);
        await ctx.note(`Zählung gestartet – ${n} Positionen mit Buchbestand.`);
        return `Zählliste mit ${n} Positionen erstellt – jetzt zählen`;
      },
    },
    {
      key: 'refresh',
      label: 'Zählliste ergänzen',
      visibleIf: { state: 'counting' },
      async run(record, _input, ctx) {
        const n = await scalar(ctx.tx, sql`SELECT stock_inventory_refresh(${record.id as number}, ${ctx.user.id}) AS n`);
        if (!n) return 'Die Zählliste ist vollständig';
        await ctx.note(`Zählliste um ${n} Positionen ergänzt, die seit dem Start in den Bereich gekommen sind.`);
        return `${n} Positionen ergänzt – bitte noch zählen`;
      },
    },
    {
      key: 'apply',
      label: 'Abschließen und Differenzen buchen',
      primary: true,
      visibleIf: { state: 'counting' },
      input: {
        zeroUncounted: {
          label: 'Nicht gezählte Positionen mit 0 buchen',
          type: 'bool',
          help: 'Sonst bleibt deren Bestand unverändert. Erst während der Zählung Hinzugekommenes wird nie auf 0 gebucht.',
        },
      },
      async run(record, input, ctx) {
        const id = record.id as number;
        const n = await scalar(ctx.tx, sql`SELECT stock_inventory_apply(${id}, ${ctx.user.id}, ${!!input.zeroUncounted}) AS n`);
        // nach dem Abschluss zählen: apply hat die Liste um Nachzügler ergänzt
        const [open] = await ctx.tx
          .select({
            n: sql<number>`count(*) FILTER (WHERE NOT ${stockInventoryLines.addedAfterStart})::int`,
            late: sql<number>`count(*) FILTER (WHERE ${stockInventoryLines.addedAfterStart})::int`,
          })
          .from(stockInventoryLines)
          .where(and(eq(stockInventoryLines.inventoryId, id), sql`${stockInventoryLines.countedQty} IS NULL`));
        let rest = open.n && !input.zeroUncounted ? ` ${open.n} nicht gezählte Positionen blieben unverändert.` : '';
        if (open.late) rest += ` ${open.late} erst während der Zählung hinzugekommene Positionen waren nicht gezählt und blieben unverändert.`;
        await ctx.note(`Inventur abgeschlossen – ${n} Differenzbuchungen gegen „Inventurdifferenz“.${rest}`);
        return `Abgeschlossen – ${n} Differenzen gebucht`;
      },
    },
    {
      key: 'cancel',
      label: 'Abbrechen',
      visibleIf: { state: ['draft', 'counting'] },
      confirm: 'Inventur abbrechen? Es wird nichts gebucht.',
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'cancelled' });
        return 'Abgebrochen';
      },
    },
  ],
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('stock_inventory');
      data.state = 'draft';
    },
    beforeWrite(data, old) {
      if (data.state !== undefined && data.state !== old.state) throw new UserError('Der Status ändert sich über die Knöpfe', 400);
    },
  },
});

export const stockInventoryLineModel = defineModel({
  name: 'stock_inventory_line',
  label: 'Zählposition',
  labelPlural: 'Zählpositionen',
  app: APP,
  icon: 'list',
  table: stockInventoryLines,
  companyVia: 'inventoryId',
  displayField: 'productId',
  order: 'id',
  hideInMenu: true,
  fields: {
    inventoryId: { label: 'Inventur', type: 'many2one', relation: 'stock_inventory', required: true, readonly: true },
    locationId: { label: 'Lagerplatz', type: 'many2one', relation: 'stock_location', list: true, help: 'leer = Bereich der Inventur' },
    productId: { label: 'Produkt', type: 'many2one', relation: 'product', required: true, list: true },
    expectedQty: { label: 'Buchbestand', type: 'decimal', readonly: true, list: true },
    countedQty: { label: 'Gezählt', type: 'decimal', list: true },
    difference: { label: 'Differenz', type: 'decimal', readonly: true, list: true },
    countedBy: { label: 'Gezählt von', type: 'many2one', relation: 'user', readonly: true },
    countedAt: { label: 'Gezählt am', type: 'datetime', readonly: true },
    addedAfterStart: { label: 'Nach Start hinzugekommen', type: 'bool', readonly: true, list: true },
  },
  hooks: {
    async beforeCreate(data, ctx) {
      if (!data.locationId && data.inventoryId) {
        const [inv] = await ctx.tx.select({ l: stockInventories.locationId }).from(stockInventories).where(eq(stockInventories.id, data.inventoryId as number));
        data.locationId = inv?.l;
      }
    },
    beforeWrite(data, old) {
      if ((data.productId !== undefined && data.productId !== old.productId) || (data.locationId !== undefined && data.locationId !== old.locationId)) throw new UserError('Produkt und Platz einer Zählposition sind fest – bitte eine neue Position anlegen', 400);
    },
  },
});
