/**
 * Spesen: Verpflegungspauschalen, Auslöse nach Tarif, Fahrten mit dem Privat-Pkw, Auslagen und Einkäufe gegen Beleg.
 * Beträge, Kürzungen bei gestellten Mahlzeiten, Prüfregeln, Statusfolge und Prüfer ermittelt die Datenbank
 * (drizzle/0090_expenses_logic.sql). Hier: Formulare, Knöpfe und wer entscheiden darf.
 *
 * Grenze: Die Dreimonatsfrist für Verpflegungspauschalen (§ 9 Abs. 4a Satz 6 EStG – nach drei Monaten an derselben
 * Tätigkeitsstätte entfällt die Steuerfreiheit) ist nicht abgebildet, weil die Tätigkeitsstätte je Reise nicht geführt
 * wird. Pauschalen gehen immer steuerfrei an die Lohnabrechnung; der Hinweis am Feld „Abwesenheit“ sagt es.
 */
import { sql } from 'drizzle-orm';
import { UserError } from '../core/errors';
import { defineModel, Options, UserContext } from '../core/model';
import { expenseAdvances, expenseCountries, expenseRates, expenseTrips, expenses } from '../db/schema';
import type { Tx } from '../db/client';

const APP = 'Zeiterfassung';

export const EXPENSE_STATES: Options = [
  ['draft', 'Entwurf'],
  ['submitted', 'Zur Prüfung'],
  ['approved', 'Genehmigt'],
  ['rejected', 'Abgelehnt'],
  ['cancelled', 'Storniert'],
];

export const EXPENSE_KINDS: Options = [
  ['meal', 'Verpflegung'],
  ['tariff', 'Auslöse'],
  ['mileage', 'Fahrt mit Privat-Pkw'],
  ['receipt', 'Beleg / Einkauf'],
  ['lodging', 'Übernachtung'],
  ['lodging_flat', 'Übernachtungspauschale'],
];

export const TRIPS: Options = [
  ['day', 'Eintägig, mehr als 8 Stunden'],
  ['arrival', 'Anreisetag (mehrtägig)'],
  ['departure', 'Abreisetag (mehrtägig)'],
  ['full', 'Ganzer Tag (24 Stunden)'],
];

export const RECEIPT_CATEGORIES: Options = [
  ['fuel', 'Tanken'],
  ['parking', 'Parken / Maut'],
  ['material', 'Material / Werkzeug'],
  ['purchase', 'Einkauf für die Firma'],
  ['train', 'Bahn'],
  ['flight', 'Flug'],
  ['taxi', 'Taxi / ÖPNV'],
  ['rental', 'Mietwagen'],
  ['other', 'Sonstiges'],
];

/** Entscheiden darf: Personal/Admin, die eingetragene Prüferin/der Prüfer – und während deren Abwesenheit die Vertretung */
export async function mayDecideExpense(tx: Tx, user: UserContext, record: Record<string, unknown>) {
  if (user.permissions.has('*') || user.permissions.has('expense.approve')) return true;
  if (record.approverId == null) return false;
  if (record.approverId === user.id) return true;
  const r = await tx.execute(sql`SELECT kraken_stand_in(${record.approverId as number}) AS who`);
  return (r.rows[0] as { who: number | null }).who === user.id;
}

export const expenseRateModel = defineModel({
  name: 'expense_rate',
  label: 'Spesensatz',
  labelPlural: 'Spesensätze',
  app: APP,
  icon: 'settings',
  table: expenseRates,
  displayField: 'name',
  order: 'sequence',
  companyField: 'companyId',
  fields: {
    name: { label: 'Bezeichnung', type: 'char', required: true, maxLength: 100, list: true, search: true },
    code: {
      label: 'Kürzel',
      type: 'char',
      required: true,
      maxLength: 20,
      list: true,
      help: 'meal_8h, meal_24h, meal_travel, mileage_car und receipt braucht die Berechnung. Eigene Auslöse-Sätze: beliebiges Kürzel.',
    },
    kind: {
      label: 'Art',
      type: 'selection',
      required: true,
      options: [
        ['meal', 'Verpflegung'],
        ['tariff', 'Auslöse'],
        ['mileage', 'Kilometer'],
        ['receipt', 'Auslagenersatz'],
        ['lodging', 'Übernachtungspauschale'],
        ['advance', 'Reisekostenvorschuss'],
      ],
      list: true,
    },
    unit: {
      label: 'Einheit',
      type: 'selection',
      required: true,
      options: [
        ['day', 'je Tag'],
        ['km', 'je Kilometer'],
        ['eur', 'in Euro'],
      ],
      list: true,
    },
    amount: { label: 'Betrag je Einheit', type: 'decimal', digits: 4, required: true, list: true },
    taxfreeAmount: { label: 'Davon steuerfrei', type: 'decimal', digits: 4, help: 'Leer = alles steuerfrei. Tarifliche Auslöse über der Pauschale: nur die Pauschale hier eintragen.' },
    wageType: { label: 'LODAS: Lohnart steuerfrei', type: 'char', maxLength: 4, list: true, help: 'Beim Steuerbüro erfragen. Ohne Lohnart wird der Satz nicht übergeben.' },
    wageTypeTaxable: { label: 'LODAS: Lohnart steuerpflichtiger Rest', type: 'char', maxLength: 4 },
    validFrom: { label: 'Gilt ab', type: 'date', required: true, list: true, help: 'Pauschalen ändern sich; neuer Satz = neue Zeile mit neuem Datum' },
    sequence: { label: 'Reihenfolge', type: 'int' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', help: 'Leer = für alle' },
  },
});

export const expenseCountryModel = defineModel({
  name: 'expense_country',
  label: 'Auslandssatz',
  labelPlural: 'Auslandssätze',
  app: APP,
  icon: 'settings',
  table: expenseCountries,
  displayField: 'name',
  order: 'name',
  fields: {
    name: { label: 'Land / Stadt', type: 'char', required: true, maxLength: 120, list: true, search: true, help: 'Wie im BMF-Schreiben, z. B. „Frankreich – Paris“ oder „Österreich“' },
    meal24h: { label: 'Verpflegung 24 Stunden', type: 'money', required: true, list: true },
    meal8h: { label: 'Verpflegung An-/Abreisetag, mehr als 8 Stunden', type: 'money', required: true, list: true },
    lodging: { label: 'Übernachtung (Pauschale)', type: 'money', required: true, list: true, help: 'Nur für die steuerfreie Erstattung durch den Arbeitgeber ohne Beleg' },
    validFrom: { label: 'Gilt ab', type: 'date', required: true, list: true, help: 'Das BMF veröffentlicht die Sätze jährlich neu: neue Zeile mit neuem Datum anlegen' },
    active: { label: 'Aktiv', type: 'bool', list: true },
  },
});

export const expenseTripModel = defineModel({
  name: 'expense_trip',
  label: 'Dienstreise',
  labelPlural: 'Dienstreisen',
  app: APP,
  icon: 'file-text',
  table: expenseTrips,
  displayField: 'name',
  order: '-startDay',
  companyField: 'companyId',
  fields: {
    name: { label: 'Reisezweck', type: 'char', required: true, maxLength: 160, list: true, search: true },
    employeeId: { label: 'Mitarbeiter', type: 'many2one', relation: 'employee', required: true, list: true, search: true },
    destination: { label: 'Reiseziel', type: 'char', maxLength: 100, list: true },
    startDay: { label: 'Von', type: 'date', required: true, list: true },
    endDay: { label: 'Bis', type: 'date', required: true, list: true },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project' },
    countryId: { label: 'Reiseziel Ausland', type: 'many2one', relation: 'expense_country', help: 'Leer = Inland' },
    planned: { label: 'Geplant (noch nicht abgerechnet)', type: 'bool', readonly: true, list: true },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
});

export const expenseAdvanceModel = defineModel({
  name: 'expense_advance',
  label: 'Reisekostenvorschuss',
  labelPlural: 'Reisekostenvorschüsse',
  app: APP,
  icon: 'file-text',
  table: expenseAdvances,
  displayField: 'name',
  order: '-id',
  companyField: 'companyId',
  readonlyIf: { state: ['approved', 'rejected', 'cancelled'] },
  fields: {
    name: { label: 'Bezeichnung', type: 'char', readonly: true, search: true },
    employeeId: { label: 'Mitarbeiter', type: 'many2one', relation: 'employee', required: true, list: true, search: true },
    tripId: { label: 'Dienstreise', type: 'many2one', relation: 'expense_trip', required: true, list: true },
    amount: { label: 'Betrag', type: 'money', required: true, list: true },
    reason: { label: 'Begründung', type: 'char', maxLength: 300 },
    state: {
      label: 'Status',
      type: 'selection',
      options: [
        ['requested', 'Zur Prüfung'],
        ['approved', 'Genehmigt'],
        ['rejected', 'Abgelehnt'],
        ['cancelled', 'Zurückgezogen'],
      ],
      readonly: true,
      list: true,
    },
    approverId: { label: 'Prüfung durch', type: 'many2one', relation: 'user', readonly: true },
    decidedBy: { label: 'Entschieden von', type: 'many2one', relation: 'user', readonly: true },
    decidedAt: { label: 'Entschieden am', type: 'datetime', readonly: true },
    rejectReason: { label: 'Ablehnungsgrund', type: 'char', readonly: true },
    exportedIn: { label: 'Ausgezahlt im Lohnexport', type: 'many2one', relation: 'payroll_export', readonly: true },
    settledIn: { label: 'Verrechnet im Lohnexport', type: 'many2one', relation: 'payroll_export', readonly: true },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  actions: [
    {
      key: 'approve',
      label: 'Genehmigen',
      primary: true,
      permission: 'read',
      visibleIf: { state: 'requested' },
      async run(record, _input, ctx) {
        if (!(await mayDecideExpense(ctx.tx, ctx.user, record))) throw new UserError('Diesen Vorschuss prüft jemand anderes', 403);
        await ctx.set({ state: 'approved', decidedBy: ctx.user.id });
        await ctx.note(`Genehmigt von ${ctx.user.name}.`);
        return 'Genehmigt – wird mit der nächsten Lohnabrechnung ausgezahlt';
      },
    },
    {
      key: 'reject',
      label: 'Ablehnen',
      permission: 'read',
      visibleIf: { state: 'requested' },
      input: { reason: { label: 'Grund', type: 'char', required: true, maxLength: 500 } },
      async run(record, input, ctx) {
        if (!(await mayDecideExpense(ctx.tx, ctx.user, record))) throw new UserError('Diesen Vorschuss prüft jemand anderes', 403);
        await ctx.set({ state: 'rejected', decidedBy: ctx.user.id, rejectReason: input.reason });
        await ctx.note(`Abgelehnt von ${ctx.user.name}: ${input.reason}`);
        return 'Abgelehnt';
      },
    },
    {
      key: 'cancel',
      label: 'Zurückziehen',
      visibleIf: { state: ['requested', 'approved'] },
      confirm: 'Den Vorschuss zurückziehen? Er wird dann nicht ausgezahlt.',
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'cancelled' });
        await ctx.note(`Zurückgezogen von ${ctx.user.name}.`);
        return 'Zurückgezogen';
      },
    },
  ],
});

export const expenseModel = defineModel({
  name: 'expense',
  label: 'Spesen',
  labelPlural: 'Spesen',
  app: APP,
  icon: 'file-text',
  table: expenses,
  displayField: 'name',
  order: '-day',
  companyField: 'companyId',
  readonlyIf: { state: ['submitted', 'approved', 'rejected', 'cancelled'] },
  calendar: { start: 'day', title: ['employeeId', 'kind'], color: 'kind', filter: 'employeeId', warn: { field: 'state', values: ['submitted'], label: 'noch nicht geprüft' }, muted: { field: 'state', values: ['rejected', 'cancelled'] } },
  groups: [
    { key: 'main', label: 'Spesen' },
    { key: 'amount', label: 'Betrag' },
    { key: 'decision', label: 'Prüfung' },
  ],
  fields: {
    name: { label: 'Bezeichnung', type: 'char', readonly: true, search: true, group: 'main' },
    employeeId: { label: 'Mitarbeiter', type: 'many2one', relation: 'employee', required: true, list: true, search: true, group: 'main' },
    kind: { label: 'Art', type: 'selection', options: EXPENSE_KINDS, required: true, list: true, group: 'main' },
    day: { label: 'Tag', type: 'date', required: true, list: true, group: 'main' },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', group: 'main', help: 'Die Projektleitung prüft; ohne Projekt die Vorgesetzten' },
    trip: {
      label: 'Abwesenheit',
      type: 'selection',
      options: TRIPS,
      group: 'main',
      showIf: { kind: 'meal' },
      help: 'Steuerfrei nur in den ersten drei Monaten an derselben Tätigkeitsstätte (§ 9 Abs. 4a EStG). Kraken prüft das nicht – bei langen Einsätzen an einem Ort bitte mit dem Lohnbüro klären.',
    },
    timeFrom: { label: 'Abfahrt', type: 'char', maxLength: 5, group: 'main', showIf: { kind: 'meal', trip: 'day' }, help: 'HH:MM, z. B. 06:30' },
    timeTo: { label: 'Rückkehr', type: 'char', maxLength: 5, group: 'main', showIf: { kind: 'meal', trip: 'day' }, help: 'HH:MM, z. B. 17:15' },
    hours: { label: 'Stunden', type: 'decimal', digits: 1, readonly: true, group: 'main', showIf: { kind: 'meal', trip: 'day' } },
    breakfast: { label: 'Frühstück gestellt', type: 'bool', group: 'main', showIf: { kind: 'meal' }, help: 'Kürzt um 20 % der 24-Stunden-Pauschale' },
    lunch: { label: 'Mittagessen gestellt', type: 'bool', group: 'main', showIf: { kind: 'meal' }, help: 'Kürzt um 40 %' },
    dinner: { label: 'Abendessen gestellt', type: 'bool', group: 'main', showIf: { kind: 'meal' }, help: 'Kürzt um 40 %' },
    rateId: { label: 'Auslöse', type: 'many2one', relation: 'expense_rate', group: 'main', showIf: { kind: 'tariff' } },
    quantity: { label: 'Anzahl / Kilometer', type: 'decimal', group: 'main', showIf: { kind: ['tariff', 'mileage', 'lodging', 'lodging_flat'] }, help: 'Auslöse: Tage; Fahrt: gefahrene Kilometer; Übernachtung: Nächte' },
    fromPlace: { label: 'Von', type: 'char', maxLength: 100, group: 'main', showIf: { kind: 'mileage' } },
    toPlace: { label: 'Nach', type: 'char', maxLength: 100, group: 'main', showIf: { kind: 'mileage' } },
    category: { label: 'Wofür', type: 'selection', options: RECEIPT_CATEGORIES, group: 'main', showIf: { kind: 'receipt' } },
    merchant: { label: 'Gekauft bei / Hotel', type: 'char', maxLength: 100, group: 'main', showIf: { kind: ['receipt', 'lodging'] } },
    receiptAmount: { label: 'Betrag laut Beleg', type: 'money', group: 'main', showIf: { kind: ['receipt', 'lodging'] }, help: 'Beleg als Anhang unten hinzufügen' },
    paidBy: { label: 'Bezahlt von', type: 'selection', options: [['employee', 'Mitarbeiter (wird erstattet)'], ['company', 'Firma (z. B. vom Einkauf gebucht)']], group: 'main', showIf: { kind: 'lodging' } },
    tripId: { label: 'Dienstreise', type: 'many2one', relation: 'expense_trip', group: 'main' },
    countryId: { label: 'Reiseziel Ausland', type: 'many2one', relation: 'expense_country', group: 'main', showIf: { kind: ['meal', 'lodging_flat'] }, help: 'Leer = Inland' },
    description: { label: 'Bemerkung', type: 'char', maxLength: 300, group: 'main' },
    amount: { label: 'Erstattung', type: 'money', readonly: true, list: true, group: 'amount' },
    taxfreeAmount: { label: 'Davon steuerfrei', type: 'money', readonly: true, group: 'amount' },
    state: { label: 'Status', type: 'selection', options: EXPENSE_STATES, readonly: true, list: true, group: 'decision' },
    approverId: { label: 'Prüfung durch', type: 'many2one', relation: 'user', readonly: true, group: 'decision' },
    decidedBy: { label: 'Entschieden von', type: 'many2one', relation: 'user', readonly: true, group: 'decision' },
    decidedAt: { label: 'Entschieden am', type: 'datetime', readonly: true, group: 'decision' },
    rejectReason: { label: 'Ablehnungsgrund', type: 'char', readonly: true, group: 'decision' },
    exportedIn: { label: 'Lohnexport', type: 'many2one', relation: 'payroll_export', readonly: true, group: 'decision' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  hooks: {
    beforeCreate(data) {
      data.day ??= new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
    },
  },
  actions: [
    {
      key: 'submit',
      label: 'Einreichen',
      primary: true,
      visibleIf: { state: 'draft' },
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'submitted' });
        return 'Zur Prüfung eingereicht';
      },
    },
    {
      key: 'withdraw',
      label: 'Zurückziehen',
      visibleIf: { state: ['submitted', 'rejected'] },
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'draft' });
        return 'Zurückgezogen – Sie können es ändern und neu einreichen';
      },
    },
    {
      key: 'approve',
      label: 'Genehmigen',
      primary: true,
      permission: 'read',
      visibleIf: { state: 'submitted' },
      async run(record, _input, ctx) {
        if (!(await mayDecideExpense(ctx.tx, ctx.user, record))) throw new UserError('Diese Spesen prüft jemand anderes', 403);
        await ctx.set({ state: 'approved', decidedBy: ctx.user.id });
        await ctx.note(`Genehmigt von ${ctx.user.name}.`);
        return 'Genehmigt';
      },
    },
    {
      key: 'reject',
      label: 'Ablehnen',
      permission: 'read',
      visibleIf: { state: 'submitted' },
      input: { reason: { label: 'Grund', type: 'char', required: true, maxLength: 500 } },
      async run(record, input, ctx) {
        if (!(await mayDecideExpense(ctx.tx, ctx.user, record))) throw new UserError('Diese Spesen prüft jemand anderes', 403);
        await ctx.set({ state: 'rejected', decidedBy: ctx.user.id, rejectReason: input.reason });
        await ctx.note(`Abgelehnt von ${ctx.user.name}: ${input.reason}`);
        return 'Abgelehnt';
      },
    },
    {
      key: 'cancel',
      label: 'Stornieren',
      visibleIf: { state: ['draft', 'approved'] },
      confirm: 'Diese Spesen stornieren? Sie werden dann nicht mehr abgerechnet.',
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'cancelled' });
        await ctx.note(`Storniert von ${ctx.user.name}.`);
        return 'Storniert';
      },
    },
  ],
});
