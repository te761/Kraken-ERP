/**
 * Abwesenheiten: Urlaub, Krankheit, Sonderurlaub, Überstundenabbau …
 * Tage, Überschneidung, Genehmiger, AU-Pflicht, Urlaubskonto und die Wirkung auf die Tagesübersicht rechnet die Datenbank
 * (drizzle/0032_leave_logic.sql). Hier: Formulare, Freigabe-Knöpfe und wer was darf.
 */
import { sql } from 'drizzle-orm';
import { UserError } from '../core/errors';
import { defineModel, Options, UserContext } from '../core/model';
import { leaveAdjustments, leaves, leaveTypes } from '../db/schema';
import type { Tx } from '../db/client';

const APP = 'Zeiterfassung';

export const LEAVE_STATES: Options = [
  ['requested', 'Beantragt'],
  ['approved', 'Genehmigt'],
  ['rejected', 'Abgelehnt'],
  ['cancelled', 'Storniert'],
];

export const DAY_PARTS: Options = [
  ['full', 'Ganzer Tag'],
  ['am', 'Vormittags (halber Tag)'],
  ['pm', 'Nachmittags (halber Tag)'],
];

const KINDS: Options = [
  ['vacation', 'Urlaub'],
  ['sick', 'Krankheit'],
  ['child_sick', 'Kind krank'],
  ['special', 'Sonderurlaub'],
  ['overtime', 'Überstundenabbau'],
  ['school', 'Berufsschule / Schulung'],
  ['unpaid', 'Unbezahlt'],
  ['other', 'Sonstiges'],
];

const EFFECTS: Options = [
  ['credit', 'Sollzeit gilt als gearbeitet'],
  ['none', 'Kein Soll an diesen Tagen (unbezahlt)'],
  ['overtime', 'Soll bleibt – geht vom Zeitkonto ab'],
];

/** Darf diese Person über den Antrag entscheiden? Eingetragene/r Genehmiger/in, Rolle Personal (leave.approve) oder Admin. */
/** Entscheiden darf: Personal/Admin, die eingetragene Person – und während ihrer Abwesenheit ihre Vertretung */
export async function mayDecide(tx: Tx, user: UserContext, record: Record<string, unknown>) {
  if (user.permissions.has('*') || user.permissions.has('leave.approve')) return true;
  if (record.approverId == null) return false;
  if (record.approverId === user.id) return true;
  const r = await tx.execute(sql`SELECT kraken_stand_in(${record.approverId as number}) AS who`);
  return (r.rows[0] as { who: number | null }).who === user.id;
}

export const leaveTypeModel = defineModel({
  name: 'leave_type',
  label: 'Abwesenheitsart',
  labelPlural: 'Abwesenheitsarten',
  app: APP,
  icon: 'settings',
  table: leaveTypes,
  displayField: 'name',
  order: 'sequence',
  fields: {
    name: { label: 'Name', type: 'char', required: true, maxLength: 60, list: true, search: true },
    kind: { label: 'Art', type: 'selection', required: true, options: KINDS, list: true },
    effect: { label: 'Wirkung auf die Arbeitszeit', type: 'selection', required: true, options: EFFECTS, list: true },
    deductsVacation: { label: 'Zählt als Urlaubstag', type: 'bool', list: true },
    needsApproval: { label: 'Braucht Genehmigung', type: 'bool', list: true, help: 'Ohne Genehmigung gilt der Eintrag sofort (z. B. Krankmeldung)' },
    selfService: { label: 'Mitarbeiter dürfen selbst eintragen', type: 'bool', list: true, help: 'In der App unter „Mein Urlaub“' },
    certificateAfterDays: {
      label: 'Nachweis nötig ab Tag',
      type: 'int',
      help: 'Kalendertage, ab denen ein Nachweis (z. B. AU) fehlt; 0 = immer, leer = nie. Krankheit: 3 (EntgFG § 5)',
    },
    lodasAbsenceKey: {
      label: 'LODAS: Ausfallschlüssel',
      type: 'char',
      maxLength: 4,
      list: true,
      help: 'Wie im LODAS-Mandanten angelegt (beim Steuerbüro erfragen). Ohne Schlüssel wird die Art nicht übergeben.',
    },
    lodasWageType: {
      label: 'LODAS: Lohnart (Stundenlöhner)',
      type: 'char',
      maxLength: 4,
      help: 'Lohnart für die bezahlten Ausfallstunden, z. B. Urlaubslohn oder Lohnfortzahlung; leer = nur Ausfallschlüssel',
    },
    sequence: { label: 'Reihenfolge', type: 'int' },
  },
});

export const leaveModel = defineModel({
  name: 'leave',
  label: 'Abwesenheit',
  labelPlural: 'Abwesenheiten',
  app: APP,
  icon: 'calendar',
  table: leaves,
  displayField: 'name',
  order: '-dateFrom',
  companyField: 'companyId',
  readonlyIf: { state: ['approved', 'rejected', 'cancelled'] },
  calendar: {
    start: 'dateFrom',
    end: 'dateTo',
    title: ['employeeId', 'typeId'],
    color: 'typeId',
    filter: 'employeeId',
    warn: { field: 'state', values: ['requested'], label: 'noch nicht genehmigt' },
    muted: { field: 'state', values: ['rejected', 'cancelled'] },
    holidays: true,
  },
  groups: [
    { key: 'main', label: 'Abwesenheit' },
    { key: 'decision', label: 'Genehmigung' },
  ],
  fields: {
    name: { label: 'Bezeichnung', type: 'char', readonly: true, list: false, search: true, group: 'main' },
    employeeId: { label: 'Mitarbeiter', type: 'many2one', relation: 'employee', required: true, list: true, search: true, group: 'main' },
    typeId: { label: 'Art', type: 'many2one', relation: 'leave_type', required: true, list: true, group: 'main' },
    dateFrom: { label: 'Von', type: 'date', required: true, list: true, group: 'main' },
    dateTo: { label: 'Bis', type: 'date', required: true, list: true, group: 'main' },
    dayPart: { label: 'Umfang', type: 'selection', options: DAY_PARTS, group: 'main', help: 'Halbe Tage nur, wenn Von = Bis' },
    days: { label: 'Arbeitstage', type: 'decimal', readonly: true, list: true, group: 'main', help: 'ohne Wochenenden und Feiertage' },
    state: { label: 'Status', type: 'selection', options: LEAVE_STATES, readonly: true, list: true, group: 'main' },
    certificateRequired: { label: 'Nachweis (AU) nötig', type: 'bool', readonly: true, group: 'main' },
    certificateReceived: { label: 'Nachweis liegt vor', type: 'bool', readonly: true, list: true, group: 'main' },
    note: { label: 'Bemerkung', type: 'char', maxLength: 500, group: 'main', help: 'Keine Diagnosen eintragen' },
    approverId: { label: 'Genehmigt durch', type: 'many2one', relation: 'user', group: 'decision', help: 'Leer = Rolle Personal' },
    decidedBy: { label: 'Entschieden von', type: 'many2one', relation: 'user', readonly: true, group: 'decision' },
    decidedAt: { label: 'Entschieden am', type: 'datetime', readonly: true, group: 'decision' },
    rejectReason: { label: 'Ablehnungsgrund', type: 'char', readonly: true, group: 'decision' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  hooks: {
    beforeCreate(data) {
      data.dayPart ??= 'full';
      if (data.dayPart !== 'full' && data.dateFrom !== data.dateTo) {
        throw new UserError('Halbe Tage gehen nur bei einem einzelnen Tag', 400, { dayPart: 'Nur wenn Von = Bis' });
      }
    },
  },
  actions: [
    {
      key: 'approve',
      label: 'Genehmigen',
      primary: true,
      permission: 'read',
      visibleIf: { state: 'requested' },
      async run(record, _input, ctx) {
        if (!(await mayDecide(ctx.tx, ctx.user, record))) throw new UserError('Diesen Antrag genehmigt jemand anderes', 403);
        await ctx.set({ state: 'approved', decidedBy: ctx.user.id });
        await ctx.note(`Genehmigt von ${ctx.user.name}.`);
        return 'Genehmigt';
      },
    },
    {
      key: 'reject',
      label: 'Ablehnen',
      permission: 'read',
      visibleIf: { state: 'requested' },
      input: { reason: { label: 'Grund', type: 'char', required: true, maxLength: 500 } },
      async run(record, input, ctx) {
        if (!(await mayDecide(ctx.tx, ctx.user, record))) throw new UserError('Über diesen Antrag entscheidet jemand anderes', 403);
        await ctx.set({ state: 'rejected', decidedBy: ctx.user.id, rejectReason: input.reason });
        await ctx.note(`Abgelehnt von ${ctx.user.name}: ${input.reason}`);
        return 'Abgelehnt';
      },
    },
    {
      key: 'certificate',
      label: 'Nachweis eingegangen',
      visibleIf: { certificateRequired: true, certificateReceived: false, state: 'approved' },
      async run(_record, _input, ctx) {
        await ctx.set({ certificateReceived: true });
        await ctx.note(`Nachweis (AU) eingegangen – vermerkt von ${ctx.user.name}.`);
        return 'Vermerkt';
      },
    },
    {
      key: 'cancel',
      label: 'Stornieren',
      visibleIf: { state: ['requested', 'approved'] },
      input: { reason: { label: 'Grund', type: 'char', maxLength: 300 } },
      async run(_record, input, ctx) {
        await ctx.set({ state: 'cancelled' });
        await ctx.note(`Storniert von ${ctx.user.name}${input.reason ? `: ${input.reason}` : ''}.`);
        return 'Storniert';
      },
    },
  ],
});

export const leaveAdjustmentModel = defineModel({
  name: 'leave_adjustment',
  label: 'Urlaubskorrektur',
  labelPlural: 'Urlaubskorrekturen',
  app: APP,
  icon: 'edit',
  table: leaveAdjustments,
  displayField: 'reason',
  order: '-year',
  companyField: 'companyId',
  fields: {
    employeeId: { label: 'Mitarbeiter', type: 'many2one', relation: 'employee', required: true, list: true, search: true },
    year: { label: 'Jahr', type: 'int', required: true, list: true },
    days: { label: 'Tage (+/-)', type: 'decimal', required: true, list: true, help: 'z. B. Resturlaub bei Einführung oder Zusatzurlaub (Schwerbehinderung: 5 Tage)' },
    reason: { label: 'Grund', type: 'char', required: true, maxLength: 200, list: true, search: true },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  hooks: {
    beforeCreate(data) {
      data.year ??= new Date().getFullYear();
    },
  },
});

/** Urlaubskonto eines Jahres (Datenbankfunktion) */
export async function vacationBalance(tx: { execute: (q: ReturnType<typeof sql>) => Promise<{ rows: unknown[] }> }, employeeId: number, year: number) {
  const res = await tx.execute(sql`SELECT * FROM leave_vacation_balance(${employeeId}::int, ${year}::int)`);
  const r = res.rows[0] as Record<string, string | number> | undefined;
  if (!r) return null;
  const n = (v: unknown) => Number(v ?? 0);
  return {
    year: n(r.year),
    entitlement: n(r.entitlement),
    adjusted: n(r.adjusted),
    carried: n(r.carried),
    expired: n(r.expired),
    taken: n(r.taken),
    planned: n(r.planned),
    remaining: n(r.remaining),
    carryUntil: String(r.carry_until).slice(0, 10),
  };
}
