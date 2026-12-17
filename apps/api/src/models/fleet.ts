import { eq } from 'drizzle-orm';
import { maintenanceTags, vehicleAccidents, vehicleCards, vehicleContracts, vehicleContractTypes, vehicleFuelings, vehicleMaintenances, vehicleMaintenanceTags, vehicleOdometer, vehicleServicePlans, vehicles } from '../db/schema';
import { defineModel } from '../core/model';
import { UserError } from '../core/errors';
import { formatDate } from '../core/pdf';
import { LICENSE_CLASSES } from './drivers';

export const FUEL_TYPES: [string, string][] = [
  ['diesel', 'Diesel'],
  ['petrol', 'Benzin'],
  ['electric', 'Strom'],
  ['hybrid', 'Hybrid'],
  ['lpg', 'Autogas'],
];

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
    { key: 'fuel', label: 'Tanken und Kilometer' },
    { key: 'plans', label: 'Wartungsintervalle' },
    { key: 'contracts', label: 'Verträge' },
    { key: 'maintenance', label: 'Wartung' },
    { key: 'accidents', label: 'Unfälle und Schäden' },
    { key: 'forms', label: 'Übergaben' },
    { key: 'equipment', label: 'Arbeitsmittel an Bord' },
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
    driverId: { label: 'Fahrer/in', type: 'many2one', relation: 'employee', group: 'main', help: 'Wird bei Tankungen vorgeschlagen und bekommt Erinnerungen. Mit erfasstem Führerschein: nur, wenn er kontrolliert und nicht gesperrt ist.' },
    requiredLicenseClass: {
      label: 'Nötige Führerscheinklasse',
      type: 'selection',
      options: LICENSE_CLASSES,
      group: 'main',
      help: 'z. B. C1 für einen 7,5-Tonner oder BE mit schwerem Anhänger – ein neuer Fahrer braucht dann einen kontrollierten Führerschein mit dieser Klasse (eingeschlossene Klassen zählen mit)',
    },
    fuelType: { label: 'Kraftstoff', type: 'selection', options: FUEL_TYPES, group: 'main' },
    odometer: { label: 'Kilometerstand', type: 'int', readonly: true, list: true, group: 'fuel', help: 'Letzter gemeldeter Stand' },
    odometerDay: { label: 'Stand vom', type: 'date', readonly: true, group: 'fuel' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
    cardIds: { label: 'Tank- und Servicekarten', type: 'one2many', relation: 'vehicle_card', inverse: 'vehicleId', group: 'fuel' },
    fuelingIds: { label: 'Tankungen', type: 'one2many', relation: 'vehicle_fueling', inverse: 'vehicleId', group: 'fuel' },
    odometerIds: { label: 'Kilometerstände', type: 'one2many', relation: 'vehicle_odometer', inverse: 'vehicleId', group: 'fuel' },
    planIds: { label: 'Wartungsintervalle', type: 'one2many', relation: 'vehicle_service_plan', inverse: 'vehicleId', group: 'plans' },
    contractIds: { label: 'Verträge', type: 'one2many', relation: 'vehicle_contract', inverse: 'vehicleId', group: 'contracts' },
    maintenanceIds: { label: 'Wartungstermine', type: 'one2many', relation: 'vehicle_maintenance', inverse: 'vehicleId', group: 'maintenance' },
    accidentIds: { label: 'Unfallberichte', type: 'one2many', relation: 'vehicle_accident', inverse: 'vehicleId', group: 'accidents' },
    formIds: { label: 'Übergabeprotokolle und Formulare', type: 'one2many', relation: 'form_entry', inverse: 'vehicleId', group: 'forms' },
    equipmentIds: { label: 'Arbeitsmittel', type: 'one2many', relation: 'equipment', inverse: 'vehicleId', readonly: true, group: 'equipment' },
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


const todayBerlin = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });

export const vehicleContractTypeModel = defineModel({
  name: 'vehicle_contract_type',
  label: 'Vertragsart',
  labelPlural: 'Vertragsarten (Fahrzeuge)',
  app: 'Einstellungen',
  icon: 'tag',
  table: vehicleContractTypes,
  displayField: 'name',
  order: 'sequence',
  fields: {
    name: { label: 'Name', type: 'char', required: true, maxLength: 100, list: true, search: true, help: 'z. B. Leasing, Kfz-Haftpflicht, Kfz-Steuer – eigene Arten lassen sich jederzeit ergänzen' },
    noticeDays: { label: 'Übliche Kündigungsfrist (Tage)', type: 'int', list: true },
    sequence: { label: 'Reihenfolge', type: 'int' },
  },
});

export const vehicleContractModel = defineModel({
  name: 'vehicle_contract',
  label: 'Fahrzeugvertrag',
  labelPlural: 'Fahrzeugverträge',
  app: 'Fuhrpark',
  icon: 'clipboard',
  table: vehicleContracts,
  displayField: 'name',
  order: 'endDate',
  companyField: 'companyId',
  calendar: { start: 'endDate', title: ['vehicleId', 'name'], color: 'typeId', filter: 'vehicleId', holidays: true },
  groups: [
    { key: 'main', label: 'Vertrag' },
    { key: 'cost', label: 'Kosten und Kilometer' },
    { key: 'notes', label: 'Notizen' },
  ],
  fields: {
    name: { label: 'Bezeichnung', type: 'char', required: true, maxLength: 200, list: true, search: true, group: 'main', help: 'z. B. „Leasing Crafter 3“' },
    vehicleId: { label: 'Fahrzeug', type: 'many2one', relation: 'vehicle', required: true, list: true, group: 'main' },
    typeId: { label: 'Vertragsart', type: 'many2one', relation: 'vehicle_contract_type', required: true, list: true, group: 'main' },
    partnerId: { label: 'Vertragspartner', type: 'many2one', relation: 'partner', list: true, group: 'main', help: 'Leasinggeber, Versicherung, Werkstatt, Zulassungsstelle …' },
    number: { label: 'Vertragsnummer', type: 'char', maxLength: 60, search: true, group: 'main' },
    startDate: { label: 'Beginn', type: 'date', group: 'main' },
    endDate: { label: 'Ende', type: 'date', list: true, group: 'main' },
    noticeDays: { label: 'Kündigungsfrist (Tage vor Ende)', type: 'int', group: 'main' },
    autoRenew: { label: 'Verlängert sich automatisch', type: 'bool', group: 'main' },
    cost: { label: 'Betrag', type: 'money', group: 'cost' },
    costPeriod: {
      label: 'Zahlweise',
      type: 'selection',
      required: true,
      group: 'cost',
      options: [
        ['month', 'monatlich'],
        ['quarter', 'vierteljährlich'],
        ['half', 'halbjährlich'],
        ['year', 'jährlich'],
        ['once', 'einmalig'],
      ],
    },
    yearlyCost: { label: 'Kosten pro Jahr', type: 'money', readonly: true, list: true, group: 'cost' },
    kmPerYear: { label: 'Kilometer je Jahr (Leasing/Service)', type: 'int', group: 'cost' },
    startKm: { label: 'Kilometerstand bei Beginn', type: 'int', group: 'cost' },
    notes: { label: 'Notizen', type: 'text', group: 'notes' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  hooks: {
    beforeCreate(data) {
      if (data.costPeriod === undefined) data.costPeriod = 'month';
    },
  },
});

export const vehicleCardModel = defineModel({
  name: 'vehicle_card',
  label: 'Tank- / Servicekarte',
  labelPlural: 'Tank- und Servicekarten',
  app: 'Fuhrpark',
  icon: 'tag',
  table: vehicleCards,
  displayField: 'number',
  order: 'vehicleId',
  companyField: 'companyId',
  fields: {
    vehicleId: { label: 'Fahrzeug', type: 'many2one', relation: 'vehicle', required: true, list: true },
    kind: {
      label: 'Art',
      type: 'selection',
      required: true,
      list: true,
      options: [
        ['fuel', 'Tankkarte'],
        ['service', 'Servicekarte'],
        ['charge', 'Ladekarte'],
        ['toll', 'Mautkarte'],
        ['other', 'Sonstige'],
      ],
    },
    provider: { label: 'Anbieter', type: 'char', required: true, maxLength: 60, list: true, search: true, help: 'z. B. DKV, Shell, UTA, Aral' },
    number: { label: 'Kartennummer', type: 'char', required: true, maxLength: 60, list: true, search: true },
    validUntil: { label: 'Gültig bis', type: 'date', list: true, help: 'Kraken erinnert 30 Tage vorher' },
    notes: { label: 'Notizen', type: 'text' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  hooks: {
    beforeCreate(data) {
      if (data.kind === undefined) data.kind = 'fuel';
    },
  },
});

export const vehicleFuelingModel = defineModel({
  name: 'vehicle_fueling',
  label: 'Tankung',
  labelPlural: 'Tankungen',
  app: 'Fuhrpark',
  icon: 'receipt',
  table: vehicleFuelings,
  displayField: 'day',
  order: '-day',
  companyField: 'companyId',
  groups: [
    { key: 'main', label: 'Tankung' },
    { key: 'calc', label: 'Auswertung' },
  ],
  fields: {
    vehicleId: { label: 'Fahrzeug', type: 'many2one', relation: 'vehicle', required: true, list: true, group: 'main' },
    day: { label: 'Datum', type: 'date', required: true, list: true, group: 'main' },
    liters: { label: 'Menge (Liter / kWh)', type: 'decimal', digits: 2, required: true, list: true, group: 'main' },
    amount: { label: 'Betrag (€)', type: 'money', required: true, list: true, group: 'main' },
    km: { label: 'Kilometerstand', type: 'int', list: true, group: 'main' },
    fullTank: { label: 'Vollgetankt', type: 'bool', group: 'main', help: 'Nur zwischen zwei Volltankungen lässt sich der Verbrauch berechnen' },
    fuel: { label: 'Kraftstoff', type: 'selection', options: FUEL_TYPES, group: 'main' },
    cardId: { label: 'Karte', type: 'many2one', relation: 'vehicle_card', group: 'main' },
    employeeId: { label: 'Fahrer/in', type: 'many2one', relation: 'employee', list: true, group: 'main' },
    station: { label: 'Tankstelle', type: 'char', maxLength: 120, group: 'main' },
    consumption: { label: 'Verbrauch je 100 km', type: 'decimal', digits: 2, readonly: true, list: true, group: 'calc' },
    costPerKm: { label: 'Kosten je km (€)', type: 'decimal', digits: 3, readonly: true, list: true, group: 'calc' },
    warning: { label: 'Auffälligkeit', type: 'char', readonly: true, list: true, group: 'calc' },
    source: {
      label: 'Quelle',
      type: 'selection',
      readonly: true,
      group: 'calc',
      options: [
        ['manual', 'Von Hand erfasst'],
        ['import', 'Kartenabrechnung'],
        ['both', 'Beides abgeglichen'],
      ],
    },
    externalRef: { label: 'Transaktionsnummer', type: 'char', readonly: true, group: 'calc' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  hooks: {
    beforeCreate(data) {
      if (data.day === undefined) data.day = todayBerlin();
    },
  },
});

export const vehicleOdometerModel = defineModel({
  name: 'vehicle_odometer',
  label: 'Kilometerstand',
  labelPlural: 'Kilometerstände',
  app: 'Fuhrpark',
  icon: 'ruler',
  table: vehicleOdometer,
  displayField: 'km',
  order: '-day',
  companyField: 'companyId',
  fields: {
    vehicleId: { label: 'Fahrzeug', type: 'many2one', relation: 'vehicle', required: true, list: true },
    day: { label: 'Datum', type: 'date', required: true, list: true },
    km: { label: 'Kilometerstand', type: 'int', required: true, list: true },
    source: {
      label: 'Quelle',
      type: 'selection',
      readonly: true,
      list: true,
      options: [
        ['manual', 'Gemeldet'],
        ['fuel', 'Tankung'],
        ['service', 'Werkstatt'],
      ],
    },
    employeeId: { label: 'Gemeldet von', type: 'many2one', relation: 'employee', list: true },
    warning: { label: 'Auffälligkeit', type: 'char', readonly: true, list: true },
    confirmed: { label: 'Bestätigt', type: 'bool', readonly: true, help: 'Ein Stand mit „Ungewöhnlich viele Kilometer“ zählt erst nach Bestätigung als Fahrzeugstand' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  actions: [
    {
      key: 'confirm',
      label: 'Stand bestätigen',
      visibleIf: { confirmed: false },
      confirm: 'Ist der Kilometerstand wirklich richtig? Er wird dann der aktuelle Stand des Fahrzeugs.',
      async run(record, _input, ctx) {
        if (!String(record.warning ?? '').startsWith('Ungewöhnlich')) throw new UserError('Nur ein ungewöhnlich hoher Stand muss bestätigt werden', 400);
        await ctx.set({ confirmed: true });
        await ctx.note(`Kilometerstand ${record.km} km bestätigt.`);
        return 'Bestätigt – jetzt der Stand des Fahrzeugs';
      },
    },
  ],
  hooks: {
    beforeCreate(data) {
      if (data.day === undefined) data.day = todayBerlin();
    },
  },
});

export const vehicleServicePlanModel = defineModel({
  name: 'vehicle_service_plan',
  label: 'Wartungsintervall',
  labelPlural: 'Wartungsintervalle',
  app: 'Fuhrpark',
  icon: 'wrench',
  table: vehicleServicePlans,
  displayField: 'name',
  order: 'nextDay',
  companyField: 'companyId',
  groups: [
    { key: 'main', label: 'Intervall' },
    { key: 'next', label: 'Nächste Fälligkeit' },
  ],
  fields: {
    name: { label: 'Bezeichnung', type: 'char', required: true, maxLength: 200, list: true, search: true, group: 'main', help: 'z. B. „Inspektion“, „Hauptuntersuchung“, „Ölwechsel“' },
    vehicleId: { label: 'Fahrzeug', type: 'many2one', relation: 'vehicle', required: true, list: true, group: 'main' },
    maintenanceType: { label: 'Wartungsart', type: 'selection', required: true, options: MAINTENANCE_TYPES, group: 'main' },
    intervalKm: { label: 'Alle … Kilometer', type: 'int', group: 'main' },
    intervalDays: { label: 'Alle … Tage', type: 'int', group: 'main', help: 'HU: 730 (2 Jahre), UVV: 365' },
    lastKm: { label: 'Zuletzt bei km', type: 'int', group: 'main', help: 'Leer = aktueller Kilometerstand' },
    lastDay: { label: 'Zuletzt am', type: 'date', group: 'main', help: 'Leer = heute' },
    warnKm: { label: 'Vorwarnung (km)', type: 'int', group: 'main' },
    warnDays: { label: 'Vorwarnung (Tage)', type: 'int', group: 'main' },
    nextKm: { label: 'Fällig bei km', type: 'int', readonly: true, list: true, group: 'next' },
    nextDay: { label: 'Fällig am', type: 'date', readonly: true, list: true, group: 'next' },
    state: {
      label: 'Status',
      type: 'selection',
      readonly: true,
      list: true,
      group: 'next',
      options: [
        ['ok', 'In Ordnung'],
        ['due', 'Bald fällig'],
        ['overdue', 'Überfällig'],
      ],
    },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  actions: [
    {
      key: 'done',
      label: 'Erledigt',
      primary: true,
      input: {
        doneDate: { label: 'Erledigt am', type: 'date', required: true },
        km: { label: 'Kilometerstand', type: 'int' },
        partnerId: { label: 'Werkstatt / Prüfstelle', type: 'many2one', relation: 'partner' },
        notes: { label: 'Bemerkung', type: 'text' },
      },
      defaults: () => ({ doneDate: todayBerlin() }),
      async run(record, input, ctx) {
        if ((input.doneDate as string) > todayBerlin()) throw new UserError('Das Datum liegt in der Zukunft', 400, { doneDate: 'In der Zukunft' });
        const [veh] = await ctx.tx.select({ odometer: vehicles.odometer }).from(vehicles).where(eq(vehicles.id, record.vehicleId as number));
        const km = (input.km as number | undefined) ?? veh?.odometer ?? undefined;
        if (input.km !== undefined && input.km !== null) {
          await ctx.tx.insert(vehicleOdometer).values({ vehicleId: record.vehicleId as number, day: input.doneDate as string, km: input.km as number, source: 'service' });
        }
        await ctx.set({ lastDay: input.doneDate, lastKm: km ?? null });
        await ctx.tx.insert(vehicleMaintenances).values({
          name: record.name as string,
          vehicleId: record.vehicleId as number,
          maintenanceType: (record.maintenanceType as string) ?? 'inspection',
          plannedDate: input.doneDate as string,
          doneDate: input.doneDate as string,
          state: 'done',
          partnerId: (input.partnerId as number | undefined) ?? null,
          notes: (input.notes as string | undefined) ?? null,
          companyId: (record.companyId as number | null) ?? null,
        });
        await ctx.note(`Erledigt am ${formatDate(input.doneDate as string)}${km ? ` bei ${km} km` : ''}.`);
        return 'Erledigt – der nächste Termin ist berechnet';
      },
    },
  ],
  hooks: {
    beforeCreate(data) {
      if (data.warnKm === undefined) data.warnKm = 1500;
      if (data.warnDays === undefined) data.warnDays = 30;
    },
  },
});
