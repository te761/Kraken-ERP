/**
 * Leistungsvorgaben: Im Projekt ist eine Menge bis zu einem Termin zu schaffen (Kontingent), die Mitarbeiter bekommen
 * eine Tagesvorgabe, tragen ihre Tagesleistung ein, und Mehrleistung über der Vorgabe bringt einen Bonus je Einheit.
 * Ausgelegt für jede Art von zählbarer Arbeit – die Leistungsart ist frei benennbar.
 */
import { sql } from 'drizzle-orm';
import { UserError } from '../core/errors';
import { defineModel } from '../core/model';
import { workOutputs, workQuotas, workTargets, workUnitTypes } from '../db/schema';

const mayApprove = (user: { permissions: Set<string> }) => user.permissions.has('*') || user.permissions.has('performance.approve');

export const workUnitTypeModel = defineModel({
  name: 'work_unit_type',
  label: 'Leistungsart',
  labelPlural: 'Leistungsarten',
  app: 'Projekte',
  icon: 'clipboard',
  table: workUnitTypes,
  displayField: 'name',
  order: 'name',
  companyField: 'companyId',
  fields: {
    name: { label: 'Bezeichnung', type: 'char', required: true, maxLength: 120, list: true, search: true },
    unitLabel: { label: 'Einheit', type: 'char', required: true, maxLength: 20, list: true, help: 'Wie gezählt wird, z. B. Stück oder Einheiten' },
    bonusRate: { label: 'Bonus je Mehr-Einheit (€)', type: 'money', list: true, help: 'Wird für jede Einheit über der Tagesvorgabe gezahlt; bei der Tagesvorgabe überschreibbar' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  hooks: {
    beforeCreate(data) {
      data.unitLabel ??= 'Stück';
    },
  },
});

export const workQuotaModel = defineModel({
  name: 'work_quota',
  label: 'Kontingent',
  labelPlural: 'Kontingente',
  app: 'Projekte',
  icon: 'chart',
  table: workQuotas,
  displayField: 'name',
  order: '-dateFrom',
  companyField: 'companyId',
  fields: {
    name: { label: 'Bezeichnung', type: 'char', readonly: true, search: true },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', required: true, list: true, search: true },
    unitTypeId: { label: 'Leistungsart', type: 'many2one', relation: 'work_unit_type', required: true, list: true },
    quantity: { label: 'Gesamtmenge', type: 'int', required: true, list: true },
    dateFrom: { label: 'Von', type: 'date', required: true, list: true },
    dateTo: { label: 'Bis', type: 'date', required: true, list: true, help: 'Bis zu diesem Tag muss die Menge geschafft sein' },
    done: { label: 'Erledigt', type: 'int', readonly: true, list: true, help: 'Summe der eingetragenen Tagesleistungen im Zeitraum' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
});

export const workTargetModel = defineModel({
  name: 'work_target',
  label: 'Tagesvorgabe',
  labelPlural: 'Tagesvorgaben',
  app: 'Projekte',
  icon: 'clock',
  table: workTargets,
  displayField: 'name',
  order: '-validFrom',
  companyField: 'companyId',
  fields: {
    name: { label: 'Bezeichnung', type: 'char', readonly: true, search: true },
    employeeId: { label: 'Mitarbeiter', type: 'many2one', relation: 'employee', required: true, list: true, search: true },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', required: true, list: true },
    unitTypeId: { label: 'Leistungsart', type: 'many2one', relation: 'work_unit_type', required: true, list: true },
    perDay: { label: 'Vorgabe je Tag', type: 'int', required: true, list: true },
    validFrom: { label: 'Gilt ab', type: 'date', required: true, list: true },
    validTo: { label: 'Gilt bis', type: 'date', list: true, help: 'Leer = bis auf Weiteres' },
    bonusRate: { label: 'Bonus je Mehr-Einheit (€)', type: 'money', help: 'Leer = Satz der Leistungsart' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
});

export const workOutputModel = defineModel({
  name: 'work_output',
  label: 'Tagesleistung',
  labelPlural: 'Tagesleistungen',
  app: 'Projekte',
  icon: 'clipboard',
  table: workOutputs,
  displayField: 'name',
  order: '-day',
  companyField: 'companyId',
  readonlyIf: { state: ['approved'] },
  fields: {
    name: { label: 'Bezeichnung', type: 'char', readonly: true, search: true },
    employeeId: { label: 'Mitarbeiter', type: 'many2one', relation: 'employee', required: true, list: true, search: true },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', required: true, list: true },
    unitTypeId: { label: 'Leistungsart', type: 'many2one', relation: 'work_unit_type', required: true, list: true },
    day: { label: 'Tag', type: 'date', required: true, list: true },
    quantity: { label: 'Geschafft', type: 'int', required: true, list: true },
    target: { label: 'Vorgabe', type: 'int', readonly: true, list: true, help: 'Leer = für diesen Tag gibt es keine Vorgabe (kein Bonus)' },
    bonusRate: { label: 'Satz (€ je Mehr-Einheit)', type: 'money', readonly: true },
    bonusAmount: { label: 'Bonus (€)', type: 'money', readonly: true, list: true },
    state: {
      label: 'Status',
      type: 'selection',
      options: [
        ['entered', 'Eingetragen'],
        ['approved', 'Freigegeben'],
      ],
      readonly: true,
      list: true,
    },
    approvedBy: { label: 'Freigegeben von', type: 'many2one', relation: 'user', readonly: true },
    approvedAt: { label: 'Freigegeben am', type: 'datetime', readonly: true },
    exportedIn: { label: 'Übergeben im Lohnexport', type: 'many2one', relation: 'payroll_export', readonly: true },
    note: { label: 'Bemerkung', type: 'char', maxLength: 300 },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  actions: [
    {
      key: 'approve',
      label: 'Freigeben',
      primary: true,
      permission: 'read',
      visibleIf: { state: 'entered' },
      async run(_record, _input, ctx) {
        if (!mayApprove(ctx.user)) throw new UserError('Leistungen gibt nur die Disposition oder Personalverwaltung frei', 403);
        await ctx.set({ state: 'approved', approvedBy: ctx.user.id });
        return 'Freigegeben – der Bonus geht mit dem nächsten Lohnexport an die Abrechnung';
      },
    },
    {
      key: 'reopen',
      label: 'Freigabe zurücknehmen',
      permission: 'read',
      visibleIf: { state: 'approved', exportedIn: [null] },
      async run(_record, _input, ctx) {
        if (!mayApprove(ctx.user)) throw new UserError('Nur die Disposition oder Personalverwaltung nimmt Freigaben zurück', 403);
        await ctx.set({ state: 'entered' });
        return 'Freigabe zurückgenommen';
      },
    },
  ],
  listActions: [
    {
      key: 'approve_month',
      label: 'Monat freigeben',
      permission: 'read',
      input: {
        month: { label: 'Monat', type: 'date', required: true, help: 'Ein beliebiger Tag im Monat' },
        employeeId: { label: 'Nur dieser Mitarbeiter', type: 'many2one', relation: 'employee' },
      },
      defaults: () => {
        const n = new Date();
        return { month: new Date(n.getFullYear(), n.getMonth() - 1, 1).toLocaleDateString('sv-SE') };
      },
      async run(input, ctx) {
        if (!mayApprove(ctx.user)) throw new UserError('Leistungen gibt nur die Disposition oder Personalverwaltung frei', 403);
        const month = String(input.month).slice(0, 7) + '-01';
        const emp = input.employeeId ? Number(input.employeeId) : null;
        const res = await ctx.tx.execute(sql`
          UPDATE work_outputs SET state = 'approved', approved_by = ${ctx.user.id}
          WHERE active AND state = 'entered' AND day >= ${month}::date AND day < (${month}::date + interval '1 month')
            AND company_id = ${ctx.user.companyId} AND (${emp}::int IS NULL OR employee_id = ${emp}::int)
          RETURNING bonus_amount::float AS bonus`);
        const total = res.rows.reduce((n, r) => n + Number((r as { bonus: number }).bonus), 0);
        return { message: res.rows.length ? `${res.rows.length} Tagesleistungen freigegeben, Bonus zusammen ${total.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' })}` : 'Nichts freizugeben – alles ist schon freigegeben oder es gibt keine Einträge' };
      },
    },
  ],
});
