/**
 * Zeiterfassung: Anwesenheiten (Kommen/Gehen) und die Tagesübersicht.
 * Gestempelt wird am Kiosk mit RFID-Ausweis, an Terminals oder in der App; Korrekturen von Hand mit Begründung.
 * In der App lässt sich die Zeit auf ein Projekt buchen (Projektzeit) – sonst verteilt sie sich nach dem Einsatzplan.
 * Alle Regeln (keine Überschneidung, Pausen nach ArbZG, Feiertage, Hinweise, Saldo) rechnet die Datenbank.
 */
import { sql } from 'drizzle-orm';
import { UserError } from '../core/errors';
import { defineModel, Options } from '../core/model';
import { attendanceDays, attendances } from '../db/schema';
import { REVIEW_FLAGS } from '../attendance/review';
import { buildTimesheetPdf, employeesWithTime } from '../attendance/timesheet';

const APP = 'Zeiterfassung';

export const SOURCES: Options = [
  ['kiosk', 'Kiosk (Ausweis)'],
  ['terminal', 'Terminal'],
  ['app', 'App'],
  ['manual', 'Von Hand'],
  ['auto', 'Automatisch'],
  ['offline', 'App ohne Netz (nachgesendet)'],
];

export const DAY_FLAGS: Options = [
  ['early', 'vor Arbeitsbeginn angemeldet'],
  ['open', 'nicht abgemeldet'],
  ['auto', 'automatisch beendet – prüfen'],
  ['offline', 'ohne Netz gestempelt – prüfen'],
  ['break_deducted', 'Pause nach ArbZG abgezogen'],
  ['over10h', 'mehr als 10 Stunden'],
  ['rest', 'Ruhezeit unter 11 Stunden'],
  ['sunday_holiday', 'Sonntag/Feiertag gearbeitet'],
  ['missing', 'keine Anwesenheit'],
  ['leave_work', 'an Urlaubs-/Krankheitstag gearbeitet'],
];

export const attendanceModel = defineModel({
  name: 'attendance',
  label: 'Anwesenheit',
  labelPlural: 'Anwesenheiten',
  app: APP,
  icon: 'calendar',
  table: attendances,
  displayField: 'checkIn',
  order: '-checkIn',
  calendar: { start: 'checkIn', end: 'checkOut', title: ['employeeId', 'minutes'], color: 'employeeId', filter: 'employeeId', initial: 'week', warn: { field: 'autoClosed' }, holidays: true },
  companyField: 'companyId',
  fields: {
    employeeId: { label: 'Mitarbeiter', type: 'many2one', relation: 'employee', required: true, list: true, search: true },
    checkIn: { label: 'Kommen', type: 'datetime', required: true, list: true },
    checkOut: { label: 'Gehen', type: 'datetime', list: true },
    minutes: { label: 'Dauer', type: 'minutes', readonly: true, list: true },
    source: { label: 'Gebucht über', type: 'selection', options: SOURCES, readonly: true, list: true },
    checkOutSource: { label: 'Gehen über', type: 'selection', options: SOURCES, readonly: true },
    device: { label: 'Gerät', type: 'char', readonly: true },
    autoClosed: { label: 'Automatisch beendet', type: 'bool', readonly: true, list: true },
    projectId: {
      label: 'Projekt',
      type: 'many2one',
      relation: 'project',
      list: true,
      help: 'Gebucht auf dieses Projekt (in der App beim Kommen gewählt oder gewechselt). Leer = die Zeit verteilt sich nach dem Einsatzplan des Tages.',
    },
    note: { label: 'Begründung', type: 'char', maxLength: 500, help: 'Bei Korrekturen von Hand Pflicht' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  hooks: {
    beforeCreate(data) {
      data.source = 'manual';
      if (!String(data.note ?? '').trim()) throw new UserError('Bitte begründen, warum die Zeit von Hand erfasst wird', 400, { note: 'Pflicht bei Nachträgen' });
    },
    beforeWrite(data, old) {
      const times = ['checkIn', 'checkOut', 'employeeId'].some((k) => data[k] !== undefined && String(data[k]) !== String(old[k] ?? ''));
      if (times && !String(data.note ?? '').trim()) throw new UserError('Bitte die Korrektur begründen', 400, { note: 'Pflicht bei Korrekturen' });
      if (times && old.autoClosed) data.autoClosed = false;
    },
  },
});

export const attendanceDayModel = defineModel({
  name: 'attendance_day',
  madeByFlow: true,
  label: 'Arbeitstag',
  labelPlural: 'Tagesübersicht',
  app: APP,
  icon: 'clipboard',
  table: attendanceDays,
  displayField: 'day',
  order: '-day',
  calendar: {
    start: 'day',
    title: ['employeeId', 'netMinutes'],
    color: 'employeeId',
    filter: 'employeeId',
    initial: 'month',
    warn: { field: 'flags', values: REVIEW_FLAGS, unless: 'reviewed' },
    holidays: true,
  },
  companyField: 'companyId',
  fields: {
    day: { label: 'Tag', type: 'date', readonly: true, list: true },
    employeeId: { label: 'Mitarbeiter', type: 'many2one', relation: 'employee', readonly: true, list: true, search: true },
    firstIn: { label: 'Kommen', type: 'datetime', readonly: true, list: true },
    lastOut: { label: 'Gehen', type: 'datetime', readonly: true, list: true },
    workedMinutes: { label: 'Gestempelt', type: 'minutes', readonly: true },
    breakMinutes: { label: 'Pausen (gestempelt)', type: 'minutes', readonly: true },
    deductedMinutes: { label: 'Pause abgezogen (ArbZG)', type: 'minutes', readonly: true },
    netMinutes: { label: 'Arbeitszeit', type: 'minutes', readonly: true, list: true },
    targetMinutes: { label: 'Soll', type: 'minutes', readonly: true, list: true },
    balanceMinutes: { label: 'Differenz', type: 'minutes', readonly: true, list: true },
    holiday: { label: 'Feiertag', type: 'char', readonly: true },
    leaveName: { label: 'Abwesenheit', type: 'char', readonly: true, list: true },
    leaveMinutes: { label: 'Angerechnet (Abwesenheit)', type: 'minutes', readonly: true },
    flags: { label: 'Hinweise', type: 'multiselect', options: DAY_FLAGS, readonly: true, list: true },
    reviewed: { label: 'Geprüft', type: 'bool', list: true, help: 'Hinweise erledigt (neue Hinweise heben das wieder auf)' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  hooks: {
    beforeCreate() {
      throw new UserError('Die Tagesübersicht entsteht aus den Anwesenheiten', 400);
    },
    beforeWrite(data, old) {
      // sonst ginge der Tag ohne die Stunden des offenen Stempels und ohne Hinweis in den Lohnexport
      if (data.reviewed === true && !old.reviewed && (old.flags as string[]).includes('open'))
        throw new UserError('Noch nicht abgemeldet – zuerst das Gehen eintragen, dann den Tag bestätigen', 400, { reviewed: 'Gehen fehlt' });
    },
  },
  listActions: [
    {
      key: 'timesheet',
      label: 'Monatslisten (PDF)',
      input: {
        month: { label: 'Monat', type: 'date', required: true, help: 'Ein beliebiger Tag im Monat' },
        employeeId: { label: 'Mitarbeiter', type: 'many2one', relation: 'employee', help: 'Leer = alle mit Zeiten oder Abwesenheiten im Monat' },
      },
      defaults: () => {
        const n = new Date();
        return { month: new Date(n.getFullYear(), n.getMonth() - (n.getDate() < 10 ? 1 : 0), 1).toLocaleDateString('sv-SE') };
      },
      async run(input, ctx) {
        const month = `${String(input.month).slice(0, 7)}-01`;
        const ids = input.employeeId ? [Number(input.employeeId)] : await employeesWithTime(ctx.tx, ctx.user.companyIds, month);
        if (!ids.length) throw new UserError('In diesem Monat gibt es keine Zeiten', 400);
        const { data, count } = await buildTimesheetPdf(ctx.tx, ids, month);
        return {
          message: `${count} ${count === 1 ? 'Arbeitszeitnachweis' : 'Arbeitszeitnachweise'} für ${month.slice(5, 7)}/${month.slice(0, 4)}`,
          file: { name: `Arbeitszeitnachweise_${month.slice(0, 7)}.pdf`, mimeType: 'application/pdf', data },
        };
      },
    },
  ],
});

/** „Tagesübersicht neu berechnen“ am Mitarbeiter (z. B. nach geänderter Wochenarbeitszeit) */
export const recomputeAction = {
  key: 'recompute',
  label: 'Zeiten neu berechnen',
  input: { from: { label: 'Ab', type: 'date' as const, required: true }, to: { label: 'Bis', type: 'date' as const, required: true } },
  defaults: () => {
    const n = new Date();
    return { from: new Date(n.getFullYear(), 0, 1).toLocaleDateString('sv-SE'), to: n.toLocaleDateString('sv-SE') };
  },
  async run(record: Record<string, unknown>, input: Record<string, unknown>, ctx: { tx: import('../db/client').Tx }) {
    if (String(input.to) < String(input.from)) throw new UserError('„Bis“ liegt vor „Ab“', 400, { to: 'Vor „Ab“' });
    const res = await ctx.tx.execute(sql`SELECT attendance_recompute(${record.id as number}, ${input.from as string}::date, ${input.to as string}::date) AS n`);
    return `${(res.rows[0] as { n: number }).n} Tage neu berechnet`;
  },
};
