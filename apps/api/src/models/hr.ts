import { departments, employeeFunctionLinks, employees } from '../db/schema';
import { UserError } from '../core/errors';
import { defineModel } from '../core/model';
import { nextFreeNumber } from '../core/sequences';
import { recomputeAction } from './attendance';
import { HOLIDAY_STATES } from './base';
import { anonymizedAtField, privacyAction } from './privacy';

/** Privatdaten: nur mit dem Recht „employee.private“ – die eigene Zeile sieht die Person selbst */
const PRIV = { perm: 'employee.private', self: 'userId' } as const;
/** Kostensatz für die Nachkalkulation: nur mit dem Recht „project.costing“ – auch nicht in der eigenen Zeile */
const COSTING = { perm: 'project.costing' } as const;

export const departmentModel = defineModel({
  name: 'department',
  label: 'Abteilung',
  labelPlural: 'Abteilungen',
  app: 'Mitarbeiter',
  icon: 'sitemap',
  table: departments,
  displayField: 'name',
  companyField: 'companyId',
  orgChart: { parent: 'parentId', subtitle: 'managerId', members: { relation: 'employee', inverse: 'departmentId', subtitle: 'jobTitle' } },
  fields: {
    name: { label: 'Name', type: 'char', required: true, list: true, search: true },
    parentId: { label: 'Übergeordnete Abteilung', type: 'many2one', relation: 'department', list: true },
    managerId: { label: 'Leitung', type: 'many2one', relation: 'employee', list: true },
    costCenter: { label: 'Kostenstelle', type: 'char', maxLength: 20, list: true, search: true },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company' },
    employeeIds: { label: 'Mitarbeiter', type: 'one2many', relation: 'employee', inverse: 'departmentId' },
  },
  hooks: {
    beforeWrite(data, old) {
      if (data.parentId != null && data.parentId === old.id) {
        throw new UserError('Eine Abteilung kann nicht sich selbst untergeordnet sein', 400, { parentId: 'Ungültig' });
      }
    },
  },
});

export const employeeModel = defineModel({
  name: 'employee',
  label: 'Mitarbeiter',
  labelPlural: 'Mitarbeiter',
  app: 'Mitarbeiter',
  icon: 'id-card',
  table: employees,
  displayField: 'fullName',
  order: 'lastName',
  companyField: 'companyId',
  orgChart: { parent: 'managerId', subtitle: 'jobTitle' },
  pdfAddress: (r) => [
    r.fullName as string,
    [r.privateStreet, r.privateHouseNumber].filter(Boolean).join(' '),
    [r.privateZip, r.privateCity].filter(Boolean).join(' '),
  ],
  groups: [
    { key: 'main', label: 'Allgemein' },
    { key: 'work', label: 'Arbeit' },
    { key: 'contract', label: 'Beschäftigung' },
    { key: 'time', label: 'Zeiterfassung' },
    { key: 'leave', label: 'Urlaub und Abwesenheiten' },
    { key: 'private', label: 'Privat' },
    { key: 'safety', label: 'Arbeitsmedizinische Vorsorge' },
    { key: 'equipment', label: 'Arbeitsmittel' },
    { key: 'notes', label: 'Notizen' },
  ],
  fields: {
    fullName: { label: 'Name', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    personnelNumber: {
      label: 'Personalnummer',
      type: 'char',
      maxLength: 20,
      list: true,
      search: true,
      group: 'main',
      help: 'Wird automatisch vergeben, wenn leer',
    },
    firstName: { label: 'Vorname', type: 'char', search: true, group: 'main' },
    lastName: { label: 'Nachname', type: 'char', required: true, search: true, group: 'main' },
    jobTitle: { label: 'Stellenbezeichnung', type: 'char', list: true, search: true, group: 'work' },
    departmentId: { label: 'Abteilung', type: 'many2one', relation: 'department', list: true, group: 'work' },
    functionIds: {
      label: 'Funktionen',
      type: 'many2many',
      relation: 'employee_function',
      through: { table: employeeFunctionLinks, from: 'employeeId', to: 'functionId' },
      group: 'work',
      help: 'z. B. Ersthelfer/in, Staplerfahrer/in – bestimmt Schulungspflichten',
    },
    managerId: { label: 'Vorgesetzte/r', type: 'many2one', relation: 'employee', group: 'work' },
    userId: { label: 'Benutzerkonto', type: 'many2one', relation: 'user', group: 'work' },
    workEmail: { label: 'E-Mail (Arbeit)', type: 'email', list: true, search: true, group: 'work' },
    workPhone: { label: 'Telefon (Arbeit)', type: 'phone', group: 'work' },
    mobile: { label: 'Mobil', type: 'phone', list: true, group: 'work' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'work' },
    employmentType: {
      label: 'Beschäftigungsart',
      type: 'selection',
      options: [
        ['full', 'Vollzeit'],
        ['part', 'Teilzeit'],
        ['mini', 'Minijob'],
        ['trainee', 'Auszubildende/r'],
        ['student', 'Werkstudent/in'],
        ['external', 'Extern / Leiharbeit'],
      ],
      group: 'contract',
    },
    entryDate: { label: 'Eintritt', type: 'date', group: 'contract' },
    exitDate: { label: 'Austritt', type: 'date', group: 'contract' },
    weeklyHours: { label: 'Wochenarbeitszeit (Std.)', type: 'decimal', group: 'time', help: 'Grundlage für Soll und Überstunden' },
    lodasSyncedAt: { label: 'Stammdaten an Lohnbüro übergeben', type: 'datetime', readonly: true, group: 'contract', help: 'Stand der letzten Stammdaten-Übergabe (LODAS); leer = noch nie' },
    surchargeEligible: { label: 'Erhält Zuschläge', type: 'bool', help: 'Nacht-, Sonn- und Feiertagszuschläge; abwählen z. B. für Leitende' },
    workDays: {
      label: 'Arbeitstage',
      type: 'char',
      maxLength: 7,
      group: 'time',
      help: 'Ziffern 1 = Montag … 7 = Sonntag, z. B. 12345 für Montag bis Freitag',
    },
    holidayState: {
      label: 'Bundesland (Feiertage)',
      type: 'selection',
      group: 'time',
      options: HOLIDAY_STATES,
      help: 'Arbeitsort, falls nicht im Bundesland des Unternehmens – leer = wie das Unternehmen. Danach „Zeiten neu berechnen“ für vergangene Tage.',
    },
    badge: { restricted: PRIV, label: 'RFID-Ausweis', type: 'char', maxLength: 64, group: 'time', help: 'Nummer wie vom Lesegerät gelesen (am Kiosk wird unbekannte Nummer angezeigt)' },
    overtimeMinutes: { restricted: PRIV, label: 'Überstunden-Saldo', type: 'minutes', readonly: true, list: true, group: 'time', help: 'Summe der abgeschlossenen Tage seit Eintritt' },
    attendanceDayIds: { label: 'Tagesübersicht', type: 'one2many', relation: 'attendance_day', inverse: 'employeeId', group: 'time', readonly: true },
    wageType: { restricted: PRIV,
      label: 'Entlohnung',
      type: 'selection',
      options: [
        ['hourly', 'Stundenlohn (Stunden an die Lohnabrechnung)'],
        ['salary', 'Gehalt (nur Abwesenheiten an die Lohnabrechnung)'],
      ],
      group: 'time',
    },
    hourlyCost: {
      restricted: COSTING,
      label: 'Kostensatz je Stunde',
      type: 'money',
      group: 'contract',
      help: 'Für die Nachkalkulation der Projekte: Lohn mit Lohnnebenkosten je Arbeitsstunde. Leer = Vorgabe des Unternehmens.',
    },
    vacationDays: { restricted: PRIV, label: 'Urlaubstage im Jahr', type: 'decimal', group: 'leave', help: 'Leer = Wert des Unternehmens, anteilig nach Arbeitstagen' },
    vacationDaysLeft: { restricted: PRIV, label: 'Resturlaub (dieses Jahr)', type: 'decimal', readonly: true, list: true, group: 'leave', help: 'Anspruch + Übertrag + Korrekturen − genommen (genehmigt)' },
    leaveApproverId: { label: 'Abwesenheiten genehmigt durch', type: 'many2one', relation: 'user', group: 'leave', help: 'Leer = Benutzer der/des Vorgesetzten, sonst Rolle Personal' },
    deputyId: { label: 'Vertretung', type: 'many2one', relation: 'employee', group: 'leave', help: 'Entscheidet während einer Abwesenheit über Anträge und bekommt Fristen und Wiedervorlagen – private Nachrichten nicht' },
    leaveIds: { label: 'Abwesenheiten', type: 'one2many', relation: 'leave', inverse: 'employeeId', group: 'leave' },
    leaveAdjustmentIds: { label: 'Urlaubskorrekturen', type: 'one2many', relation: 'leave_adjustment', inverse: 'employeeId', group: 'leave' },
    vacationNoticeIds: { label: 'Hinweise auf Resturlaub', type: 'one2many', relation: 'vacation_notice', inverse: 'employeeId', group: 'leave' },
    // Straße und Hausnummer getrennt – so verlangt es der Lohn-Export (DATEV LODAS).
    privateStreet: { restricted: PRIV, label: 'Straße', type: 'char', group: 'private' },
    privateHouseNumber: { restricted: PRIV, label: 'Hausnummer', type: 'char', maxLength: 20, group: 'private' },
    privateZip: { restricted: PRIV, label: 'PLZ', type: 'char', maxLength: 20, group: 'private' },
    privateCity: { restricted: PRIV, label: 'Ort', type: 'char', group: 'private' },
    birthday: { restricted: PRIV, label: 'Geburtsdatum', type: 'date', group: 'private' },
    healthCheckIds: { label: 'Vorsorge', type: 'one2many', relation: 'health_check', inverse: 'employeeId', group: 'safety' },
    equipmentIds: { label: 'Arbeitsmittel', type: 'one2many', relation: 'equipment', inverse: 'employeeId', readonly: true, group: 'equipment' },
    notes: { restricted: PRIV, label: 'Notizen', type: 'text', group: 'notes' },
    anonymizedAt: anonymizedAtField('main'),
  },
  actions: [recomputeAction, privacyAction('employee')],
  hooks: {
    async beforeCreate(data, ctx) {
      if (!data.personnelNumber) data.personnelNumber = await nextFreeNumber(ctx.tx, 'employee', employees.personnelNumber);
      checkDates(data, {});
    },
    beforeWrite(data, old) {
      if (data.managerId != null && data.managerId === old.id) {
        throw new UserError('Niemand ist sich selbst vorgesetzt', 400, { managerId: 'Ungültig' });
      }
      checkDates(data, old);
    },
  },
});

function checkDates(data: Record<string, unknown>, old: Record<string, unknown>) {
  const entry = (data.entryDate !== undefined ? data.entryDate : old.entryDate) as string | null;
  const exit = (data.exitDate !== undefined ? data.exitDate : old.exitDate) as string | null;
  if (entry && exit && exit < entry) throw new UserError('Austritt liegt vor dem Eintritt', 400, { exitDate: 'Vor Eintritt' });
}
