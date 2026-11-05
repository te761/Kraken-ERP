import { eq } from 'drizzle-orm';
import { maintenanceTags, vehicleAccidents, vehicleMaintenances, vehicleMaintenanceTags, vehicles } from '../db/schema';
import { defineModel } from '../core/model';
import { UserError } from '../core/errors';
import { formatDate } from '../core/pdf';

/** Fahrzeuge mit Wartungsterminen, Unfallberichten und Übergabeprotokollen */
export const vehicleModel = defineModel({
  name: 'vehicle',
  label: 'Fahrzeug',
  labelPlural: 'Fahrzeuge',
  app: 'Fuhrpark',
  icon: 'truck',
  table: vehicles,
  displayField: 'name',
  companyField: 'companyId',
  groups: [
    { key: 'main', label: 'Fahrzeug' },
    { key: 'maintenance', label: 'Wartung' },
    { key: 'accidents', label: 'Unfälle und Schäden' },
    { key: 'forms', label: 'Übergaben' },
  ],
  fields: {
    name: { label: 'Bezeichnung', type: 'char', required: true, maxLength: 100, list: true, search: true, help: 'z. B. „VW Crafter Montage 3“', group: 'main' },
    licensePlate: { label: 'Kennzeichen', type: 'char', maxLength: 20, list: true, search: true, group: 'main' },
    type: {
      label: 'Art',
      type: 'selection',
      required: true,
      list: true,
      group: 'main',
      options: [
        ['car', 'PKW'],
        ['van', 'Transporter'],
        ['truck', 'LKW'],
        ['excavator', 'Bagger / Baumaschine'],
        ['trailer', 'Anhänger'],
      ],
    },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
    maintenanceIds: { label: 'Wartungstermine', type: 'one2many', relation: 'vehicle_maintenance', inverse: 'vehicleId', group: 'maintenance' },
    accidentIds: { label: 'Unfallberichte', type: 'one2many', relation: 'vehicle_accident', inverse: 'vehicleId', group: 'accidents' },
    formIds: { label: 'Übergabeprotokolle und Formulare', type: 'one2many', relation: 'form_entry', inverse: 'vehicleId', group: 'forms' },
  },
  hooks: {
    beforeCreate(data) {
      if (typeof data.licensePlate === 'string') data.licensePlate = data.licensePlate.toUpperCase();
    },
    beforeWrite(data) {
      if (typeof data.licensePlate === 'string') data.licensePlate = data.licensePlate.toUpperCase();
    },
  },
});

export const MAINTENANCE_TYPES: [string, string][] = [
  ['inspection', 'Inspektion'],
  ['hu', 'Hauptuntersuchung (HU/AU)'],
  ['uvv', 'UVV-Prüfung'],
  ['tires', 'Reifenwechsel'],
  ['oil', 'Ölwechsel'],
  ['tacho', 'Tachografenprüfung'],
  ['other', 'Sonstiges'],
];

/** Übliche Abstände je Wartungsart (Tage) – nur Vorbelegung, frei änderbar */
const DEFAULT_INTERVAL: Record<string, number> = { hu: 730, uvv: 365, tacho: 730 };

export const maintenanceTagModel = defineModel({
  name: 'maintenance_tag',
  label: 'Wartungs-Stichwort',
  labelPlural: 'Wartungs-Stichwörter',
  app: 'Einstellungen',
  icon: 'tag',
  table: maintenanceTags,
  displayField: 'name',
  order: 'name',
  fields: {
    name: { label: 'Name', type: 'char', required: true, maxLength: 100, list: true, search: true },
    color: { label: 'Farbe (0–11)', type: 'int', list: true },
  },
});

export const vehicleMaintenanceModel = defineModel({
  name: 'vehicle_maintenance',
  label: 'Wartungstermin',
  labelPlural: 'Wartungstermine',
  app: 'Fuhrpark',
  icon: 'wrench',
  table: vehicleMaintenances,
  displayField: 'name',
  calendar: { start: 'plannedDate', title: ['vehicleId', 'name'], color: 'vehicleId', filter: 'vehicleId', warn: { field: 'state', values: ['planned'], overdue: true, label: 'überfällig' }, muted: { field: 'state', values: ['done', 'cancelled'] }, holidays: true },
  order: 'plannedDate',
  companyField: 'companyId',
  readonlyIf: { state: ['done', 'cancelled'] },
  groups: [
    { key: 'main', label: 'Termin' },
    { key: 'done', label: 'Erledigung' },
    { key: 'notes', label: 'Notizen' },
  ],
  fields: {
    name: { label: 'Beschreibung', type: 'char', required: true, maxLength: 200, list: true, search: true, group: 'main' },
    vehicleId: { label: 'Fahrzeug', type: 'many2one', relation: 'vehicle', required: true, list: true, group: 'main' },
    maintenanceType: { label: 'Wartungsart', type: 'selection', required: true, options: MAINTENANCE_TYPES, list: true, group: 'main' },
    plannedDate: { label: 'Geplant am', type: 'date', required: true, list: true, group: 'main' },
    intervalDays: { label: 'Wiederholen nach (Tagen)', type: 'int', group: 'main', help: 'Beim Erledigen legt Kraken den Folgetermin an' },
    partnerId: { label: 'Werkstatt / Prüfstelle', type: 'many2one', relation: 'partner', list: true, group: 'main' },
    userId: { label: 'Verantwortlich', type: 'many2one', relation: 'user', group: 'main' },
    tagIds: {
      label: 'Stichwörter',
      type: 'many2many',
      relation: 'maintenance_tag',
      through: { table: vehicleMaintenanceTags, from: 'maintenanceId', to: 'tagId' },
      group: 'main',
    },
    state: {
      label: 'Status',
      type: 'selection',
      readonly: true,
      list: true,
      group: 'done',
      options: [
        ['planned', 'Geplant'],
        ['done', 'Erledigt'],
        ['cancelled', 'Abgesagt'],
      ],
    },
    doneDate: { label: 'Erledigt am', type: 'date', readonly: true, group: 'done' },
    nextId: { label: 'Folgetermin', type: 'many2one', relation: 'vehicle_maintenance', readonly: true, group: 'done' },
    notes: { label: 'Notizen', type: 'text', group: 'notes' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  actions: [
    {
      key: 'done',
      label: 'Erledigt',
      primary: true,
      visibleIf: { state: 'planned' },
      input: {
        doneDate: { label: 'Erledigt am', type: 'date', required: true },
        notes: { label: 'Bemerkung', type: 'text' },
      },
      defaults: () => ({ doneDate: new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' }) }),
      async run(record, input, ctx) {
        if ((input.doneDate as string) > new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' })) {
          throw new UserError('Das Datum liegt in der Zukunft', 400, { doneDate: 'In der Zukunft' });
        }
        const notes = [record.notes, input.notes].filter(Boolean).join('\n');
        await ctx.set({ state: 'done', doneDate: input.doneDate, ...(input.notes ? { notes } : {}) });
        const [after] = await ctx.tx
          .select({ nextId: vehicleMaintenances.nextId, plannedDate: vehicleMaintenances.plannedDate })
          .from(vehicleMaintenances)
          .where(eq(vehicleMaintenances.id, record.id as number));
        if (after?.nextId) {
          const [next] = await ctx.tx.select({ plannedDate: vehicleMaintenances.plannedDate }).from(vehicleMaintenances).where(eq(vehicleMaintenances.id, after.nextId));
          await ctx.note(`Folgetermin für den ${formatDate(next.plannedDate)} angelegt.`);
          return { message: `Erledigt – Folgetermin am ${formatDate(next.plannedDate)} angelegt`, open: { model: 'vehicle_maintenance', id: after.nextId } };
        }
        return 'Erledigt';
      },
    },
    {
      key: 'cancel',
      label: 'Absagen',
      visibleIf: { state: 'planned' },
      confirm: 'Termin absagen? Es wird kein Folgetermin angelegt.',
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'cancelled' });
        return 'Abgesagt';
      },
    },
    {
      key: 'reopen',
      label: 'Wieder planen',
      visibleIf: { state: 'cancelled' },
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'planned' });
        return 'Wieder geplant';
      },
    },
  ],
  hooks: {
    beforeCreate(data) {
      if (data.intervalDays === undefined && typeof data.maintenanceType === 'string' && DEFAULT_INTERVAL[data.maintenanceType]) {
        data.intervalDays = DEFAULT_INTERVAL[data.maintenanceType];
      }
    },
  },
});

export const vehicleAccidentModel = defineModel({
  name: 'vehicle_accident',
  label: 'Unfallbericht',
  labelPlural: 'Unfallberichte',
  app: 'Fuhrpark',
  icon: 'crash',
  table: vehicleAccidents,
  displayField: 'number',
  calendar: { start: 'date', title: ['vehicleId', 'name'], color: 'vehicleId', filter: 'vehicleId' },
  order: '-date',
  companyField: 'companyId',
  groups: [
    { key: 'main', label: 'Unfall' },
    { key: 'fault', label: 'Schuld und Schaden' },
    { key: 'claim', label: 'Abwicklung' },
    { key: 'notes', label: 'Hergang und Notizen' },
  ],
  fields: {
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    name: { label: 'Kurzbeschreibung', type: 'char', required: true, maxLength: 200, list: true, search: true, group: 'main' },
    date: { label: 'Datum', type: 'date', required: true, list: true, group: 'main' },
    location: { label: 'Ort', type: 'char', maxLength: 200, search: true, group: 'main' },
    vehicleId: { label: 'Fahrzeug', type: 'many2one', relation: 'vehicle', required: true, list: true, group: 'main' },
    driverId: { label: 'Fahrer', type: 'many2one', relation: 'employee', list: true, group: 'main' },
    supervisorId: { label: 'Vorgesetzter', type: 'many2one', relation: 'employee', group: 'main' },
    accidentType: {
      label: 'Art des Unfalls',
      type: 'selection',
      group: 'main',
      options: [
        ['rear_end', 'Auffahrunfall'],
        ['parking', 'Park- oder Rangierschaden'],
        ['side', 'Seitlicher Zusammenstoß'],
        ['object', 'Anprall an Gegenstand'],
        ['wildlife', 'Wildunfall'],
        ['glass', 'Glasschaden'],
        ['theft', 'Diebstahl / Vandalismus'],
        ['other', 'Sonstiges'],
      ],
    },
    ownFault: { label: 'Eigenverschulden', type: 'bool', group: 'fault' },
    thirdPartyFault: { label: 'Fremdverschulden', type: 'bool', group: 'fault' },
    totalLoss: { label: 'Totalschaden', type: 'bool', group: 'fault' },
    damageValue: { label: 'Schadenshöhe', type: 'money', list: true, group: 'fault' },
    partnerId: { label: 'Unfallgegner / Versicherung', type: 'many2one', relation: 'partner', group: 'claim' },
    claimNumber: { label: 'Schadennummer', type: 'char', maxLength: 50, search: true, group: 'claim' },
    state: {
      label: 'Stand',
      type: 'selection',
      required: true,
      list: true,
      group: 'claim',
      options: [
        ['reported', 'Gemeldet'],
        ['insurance', 'Bei der Versicherung'],
        ['repair', 'In Reparatur'],
        ['closed', 'Abgeschlossen'],
      ],
    },
    userId: { label: 'Verantwortlich', type: 'many2one', relation: 'user', group: 'claim' },
    notes: { label: 'Hergang und Notizen', type: 'text', group: 'notes' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('vehicle_accident');
    },
  },
});
