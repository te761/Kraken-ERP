/**
 * Leistungsvorgaben: Im Projekt ist eine Menge bis zu einem Termin zu schaffen (Kontingent), die Mitarbeiter bekommen
 * eine Tagesvorgabe, tragen ihre Tagesleistung ein, und Mehrleistung über der Vorgabe bringt einen Bonus je Einheit.
 * Ausgelegt für jede Art von zählbarer Arbeit – die Leistungsart ist frei benennbar.
 */
import { sql } from 'drizzle-orm';
import { UserError } from '../core/errors';
import { defineModel, type HookContext } from '../core/model';
import { workOrders, workOutputs, workQuotas, workTargets, workUnitTypes } from '../db/schema';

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
            -- die eigene Leistung gibt eine andere Person frei (die Datenbank erzwingt es)
            AND employee_id NOT IN (SELECT e.id FROM employees e WHERE e.user_id = ${ctx.user.id})
          RETURNING bonus_amount::float AS bonus`);
        const total = res.rows.reduce((n, r) => n + Number((r as { bonus: number }).bonus), 0);
        return { message: res.rows.length ? `${res.rows.length} Tagesleistungen freigegeben, Bonus zusammen ${total.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' })}` : 'Nichts freizugeben – alles ist schon freigegeben oder es gibt keine Einträge' };
      },
    },
  ],
});

export const workOrderModel = defineModel({
  name: 'work_order',
  label: 'Auftrag im Projekt',
  labelPlural: 'Aufträge im Projekt',
  app: 'Projekte',
  icon: 'clipboard',
  table: workOrders,
  displayField: 'name',
  order: '-id',
  companyField: 'companyId',
  fields: {
    name: { label: 'Bezeichnung', type: 'char', readonly: true, search: true },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', required: true, list: true, search: true },
    unitTypeId: { label: 'Leistungsart', type: 'many2one', relation: 'work_unit_type', required: true, list: true },
    reference: { label: 'Kennung', type: 'char', maxLength: 80, list: true, search: true, help: 'Auftrags- oder Objektnummer; je Projekt nur einmal' },
    street: { label: 'Straße und Nr.', type: 'char', maxLength: 200, list: true, search: true },
    zip: { label: 'PLZ', type: 'char', maxLength: 12, list: true },
    city: { label: 'Ort', type: 'char', maxLength: 120, list: true, search: true },
    lat: { label: 'Breitengrad', type: 'decimal', digits: 6, help: 'Wird aus der Adresse berechnet (Karte → Adressen abgleichen) oder von Hand eingetragen' },
    lng: { label: 'Längengrad', type: 'decimal', digits: 6 },
    info: { label: 'Hinweis', type: 'text' },
    units: { label: 'Einheiten', type: 'int', help: 'Wie viele Einheiten der Auftrag für die Tagesleistung zählt (Standard 1)' },
    state: {
      label: 'Status',
      type: 'selection',
      options: [
        ['open', 'Offen'],
        ['assigned', 'Zugeteilt'],
        ['done', 'Erledigt'],
      ],
      readonly: true,
      list: true,
    },
    employeeId: { label: 'Monteur', type: 'many2one', relation: 'employee', list: true, search: true },
    plannedDay: { label: 'Geplanter Tag', type: 'date', list: true },
    doneDay: { label: 'Erledigt am', type: 'date', readonly: true, list: true },
    notDoneReason: { label: 'Letzter Grund „nicht erledigt“', type: 'char', readonly: true },
    notDoneAt: { label: 'Zuletzt nicht erledigt am', type: 'datetime', readonly: true },
    attempts: { label: 'Fehlversuche', type: 'int', readonly: true },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  hooks: {
    async beforeCreate(data, ctx) {
      data.units ??= 1;
      await projectInMyCompanies(ctx, data.projectId);
    },
    async beforeWrite(data, _old, ctx) {
      if ('projectId' in data) await projectInMyCompanies(ctx, data.projectId);
    },
  },
});

/** Das Unternehmen des Auftrags kommt vom Projekt – also nur Projekte der eigenen Unternehmen (Issue #18) */
export async function projectInMyCompanies(ctx: HookContext, projectId: unknown) {
  if (projectId == null) return;
  const res = await ctx.tx.execute(sql`SELECT company_id FROM projects WHERE id = ${Number(projectId)}`);
  const row = res.rows[0] as { company_id: number | null } | undefined;
  if (!row || (row.company_id != null && !ctx.user.companyIds.includes(row.company_id))) {
    throw new UserError('Projekt nicht gefunden', 400, { projectId: 'Unbekanntes Projekt' });
  }
}
