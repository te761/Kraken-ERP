/**
 * Lager (Stufe 6): Lagerorte, Bestand, Lagerbewegungen, Kabelstücke.
 * Bestand ändert sich nur über gebuchte Bewegungen; die Datenbank verhindert negativen Bestand,
 * gebuchte Bewegungen bleiben unverändert (Korrektur per Gegenbuchung). Jedes Fahrzeug ist ein Lagerort.
 */
import { eq } from 'drizzle-orm';
import { cableCuts, cablePieces, stockLocations, stockMoves, stockQuants, tasks } from '../db/schema';
import { UserError } from '../core/errors';
import { defineModel, Options } from '../core/model';

const APP = 'Lager';

export const LOCATION_KINDS: Options = [
  ['internal', 'Lager'],
  ['vehicle', 'Fahrzeug'],
  ['site', 'Baustelle / Verbrauch'],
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
  displayField: 'name',
  order: 'name',
  companyField: 'companyId',
  fields: {
    name: { label: 'Name', type: 'char', required: true, maxLength: 100, list: true, search: true },
    code: { label: 'Kürzel', type: 'char', maxLength: 20, list: true, search: true, help: 'z. B. MSTD' },
    kind: { label: 'Art', type: 'selection', required: true, options: LOCATION_KINDS, list: true },
    parentId: { label: 'Gehört zu', type: 'many2one', relation: 'stock_location', list: true },
    vehicleId: { label: 'Fahrzeug', type: 'many2one', relation: 'vehicle', readonly: true },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company' },
    quantIds: { label: 'Bestand', type: 'one2many', relation: 'stock_quant', inverse: 'locationId' },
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
    locationId: { label: 'Lagerort', type: 'many2one', relation: 'stock_location', readonly: true, list: true },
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
        taskId: { label: 'Für Aufgabe / Hausanschluss', type: 'many2one', relation: 'task' },
        reference: { label: 'Bezug', type: 'char', maxLength: 100, help: 'z. B. Belegnummer' },
      },
      async run(record, input, ctx) {
        const length = Number(String(input.length ?? '').replace(',', '.'));
        if (!(length > 0)) throw new UserError('Bitte eine Länge angeben', 400, { length: 'Größer als 0' });
        await ctx.tx.insert(cableCuts).values({
          pieceId: record.id as number,
          length: length.toFixed(2),
          taskId: (input.taskId as number) ?? null,
          reference: (input.reference as string) ?? null,
          createdBy: ctx.user.id,
        });
        const [p] = await ctx.tx.select({ rest: cablePieces.remainingLength, state: cablePieces.state }).from(cablePieces).where(eq(cablePieces.id, record.id as number));
        const rest = Number(p.rest).toLocaleString('de-DE');
        await ctx.note(`Zuschnitt ${length.toLocaleString('de-DE')} m${input.reference ? ` (${input.reference})` : ''} – Rest ${rest} m.`);
        return p.state === 'used' ? 'Zugeschnitten – das Stück ist aufgebraucht' : `Zugeschnitten – Rest ${rest} m`;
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


