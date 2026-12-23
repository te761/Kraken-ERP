/**
 * Lohnexporte (DATEV LODAS): jeder erzeugte Monatsexport wird mit Datei als Nachweis abgelegt und bleibt unverändert.
 */
import { sql } from 'drizzle-orm';
import { attachments, overtimePayouts, payrollExports, payrollMasterExports, payrollSurcharges } from '../db/schema';
import { buildLodasExport } from '../attendance/lodas';
import { reviewHint } from '../attendance/review';
import { buildLodasMaster } from '../attendance/lodas-master';
import { UserError } from '../core/errors';
import { defineModel } from '../core/model';

export const payrollMasterExportModel = defineModel({
  name: 'payroll_master_export',
  label: 'Stammdaten-Übergabe',
  labelPlural: 'Stammdaten-Übergaben (LODAS)',
  app: 'Zeiterfassung',
  icon: 'users',
  table: payrollMasterExports,
  displayField: 'fileName',
  order: '-id',
  companyField: 'companyId',
  // Nachweis: immer schreibgeschützt (auch die Datei)
  readonlyIf: { scope: ['new', 'all'] },
  fields: {
    fileName: { label: 'Datei', type: 'char', readonly: true, list: true },
    scope: {
      label: 'Umfang',
      type: 'selection',
      options: [
        ['new', 'Neue und geänderte'],
        ['all', 'Alle Mitarbeiter'],
      ],
      readonly: true,
      list: true,
    },
    employees: { label: 'Mitarbeiter', type: 'int', readonly: true, list: true },
    warnings: { label: 'Hinweise', type: 'text', readonly: true },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  hooks: {
    beforeCreate() {
      throw new UserError('Übergaben entstehen über „Stammdaten übergeben“', 400);
    },
  },
  listActions: [
    {
      key: 'master',
      label: 'Stammdaten übergeben (LODAS)',
      permission: 'create',
      input: {
        scope: {
          label: 'Umfang',
          type: 'selection',
          required: true,
          options: [
            ['new', 'Neue und geänderte Mitarbeiter'],
            ['all', 'Alle Mitarbeiter'],
          ],
        },
      },
      defaults: () => ({ scope: 'new' }),
      async run(input, ctx) {
        const scope = input.scope === 'all' ? 'all' : 'new';
        const res = await buildLodasMaster(ctx.tx, ctx.user.companyId, scope);
        const [rec] = await ctx.tx
          .insert(payrollMasterExports)
          .values({ scope, fileName: res.fileName, employees: res.employees, warnings: res.warnings.join('\n') || null, companyId: ctx.user.companyId, createdBy: ctx.user.id, updatedBy: ctx.user.id })
          .returning({ id: payrollMasterExports.id });
        await ctx.tx.execute(sql`UPDATE employees e SET lodas_sync_hash = lodas_master_hash(e), lodas_synced_at = now() WHERE e.id = ANY (${sql.raw(`ARRAY[${res.ids.map(Number).join(',')}]::int[]`)})`);
        await ctx.tx.insert(attachments).values({ model: 'payroll_master_export', recordId: rec.id, name: res.fileName, mimeType: 'text/plain', size: res.data.length, data: res.data, createdBy: ctx.user.id });
        const hint = res.warnings.length ? ` – ${res.warnings.length} ${res.warnings.length === 1 ? 'Hinweis' : 'Hinweise'} im Export (bitte ansehen)` : '';
        return { message: `Stammdaten-Datei: ${res.employees} ${res.employees === 1 ? 'Mitarbeiter' : 'Mitarbeiter'}${hint}`, file: { name: res.fileName, mimeType: 'text/plain', data: res.data } };
      },
    },
  ],
});

export const payrollExportModel = defineModel({
  name: 'payroll_export',
  label: 'Lohnexport',
  labelPlural: 'Lohnexporte (DATEV)',
  app: 'Zeiterfassung',
  icon: 'file-text',
  table: payrollExports,
  displayField: 'fileName',
  order: '-id',
  companyField: 'companyId',
  // Nachweis: immer schreibgeschützt (auch die Datei)
  readonlyIf: { hoursMode: ['sum', 'daily'] },
  fields: {
    month: { label: 'Abrechnungsmonat', type: 'date', readonly: true, list: true },
    fileName: { label: 'Datei', type: 'char', readonly: true, list: true },
    hoursMode: {
      label: 'Stunden',
      type: 'selection',
      options: [
        ['sum', 'Monatssumme'],
        ['daily', 'Je Tag (Kalendarium)'],
      ],
      readonly: true,
    },
    employees: { label: 'Mitarbeiter', type: 'int', readonly: true, list: true },
    hours: { label: 'Arbeitsstunden', type: 'decimal', readonly: true, list: true },
    absenceDays: { label: 'Abwesenheitstage', type: 'decimal', readonly: true, list: true },
    expenseLines: { label: 'Spesen-Zeilen', type: 'int', readonly: true },
    expenseAmount: { label: 'Spesen', type: 'money', readonly: true, list: true },
    surchargeHours: { label: 'Zuschlagsstunden', type: 'decimal', readonly: true },
    payoutHours: { label: 'Ausgezahlte Überstunden', type: 'decimal', readonly: true },
    lines: { label: 'Buchungszeilen', type: 'int', readonly: true },
    warnings: { label: 'Hinweise', type: 'text', readonly: true },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  hooks: {
    beforeCreate() {
      throw new UserError('Lohnexporte entstehen über „Monat exportieren“', 400);
    },
  },
  listActions: [
    {
      key: 'lodas',
      label: 'Monat exportieren (LODAS)',
      permission: 'create',
      input: {
        month: { label: 'Abrechnungsmonat', type: 'date', required: true, help: 'Ein beliebiger Tag im Monat' },
      },
      defaults: () => {
        const n = new Date();
        return { month: new Date(n.getFullYear(), n.getMonth() - 1, 1).toLocaleDateString('sv-SE') };
      },
      async hint(input, ctx) {
        const m = /^\d{4}-(0[1-9]|1[0-2])/.exec(String(input.month ?? ''));
        return m ? reviewHint(ctx.tx, ctx.user, `${m[0]}-01`) : null;
      },
      async run(input, ctx) {
        const month = `${String(input.month).slice(0, 7)}-01`;
        const res = await buildLodasExport(ctx.tx, ctx.user.companyId, month);
        if (!res.lines) throw new UserError(`Für ${month.slice(5, 7)}/${month.slice(0, 4)} gibt es nichts zu übergeben${res.warnings.length ? ` – ${res.warnings[0]}` : ''}`, 400);
        const [rec] = await ctx.tx
          .insert(payrollExports)
          .values({
            month,
            hoursMode: res.mode,
            fileName: res.fileName,
            employees: res.employees,
            lines: res.lines,
            hours: String(res.hours),
            absenceDays: String(res.absenceDays),
            expenseLines: res.expenseLines,
            expenseAmount: String(res.expenseAmount),
            surchargeHours: String(res.surchargeHours),
            payoutHours: String(res.payoutHours),
            warnings: res.warnings.join('\n') || null,
            companyId: ctx.user.companyId,
            createdBy: ctx.user.id,
            updatedBy: ctx.user.id,
          })
          .returning({ id: payrollExports.id });
        if (res.expenseIds.length) {
          await ctx.tx.execute(sql`UPDATE expenses SET exported_in = ${rec.id} WHERE id = ANY (${sql.raw(`ARRAY[${res.expenseIds.map(Number).join(',')}]::int[]`)})`);
        }
        if (res.bonusIds.length) await ctx.tx.execute(sql`UPDATE work_outputs SET exported_in = ${rec.id} WHERE id = ANY (${sql.raw(`ARRAY[${res.bonusIds.map(Number).join(',')}]::int[]`)})`);
        if (res.payoutIds.length) await ctx.tx.execute(sql`UPDATE overtime_payouts SET exported_in = ${rec.id} WHERE id = ANY (${sql.raw(`ARRAY[${res.payoutIds.map(Number).join(',')}]::int[]`)})`);
        const ids = (xs: number[]) => sql.raw(`ARRAY[${xs.map(Number).join(',')}]::int[]`);
        if (res.advancePaidIds.length) await ctx.tx.execute(sql`UPDATE expense_advances SET exported_in = ${rec.id} WHERE id = ANY (${ids(res.advancePaidIds)})`);
        if (res.advanceSettledIds.length) await ctx.tx.execute(sql`UPDATE expense_advances SET settled_in = ${rec.id} WHERE id = ANY (${ids(res.advanceSettledIds)})`);
        await ctx.tx.insert(attachments).values({
          model: 'payroll_export',
          recordId: rec.id,
          name: res.fileName,
          mimeType: 'text/plain',
          size: res.data.length,
          data: res.data,
          createdBy: ctx.user.id,
        });
        const hint = res.warnings.length ? ` – ${res.warnings.length} ${res.warnings.length === 1 ? 'Hinweis' : 'Hinweise'} im Export (bitte ansehen)` : '';
        return {
          message: `LODAS-Datei für ${month.slice(5, 7)}/${month.slice(0, 4)}: ${res.employees} Mitarbeiter, ${res.hours.toLocaleString('de-DE')} Arbeitsstunden, ${res.absenceDays.toLocaleString('de-DE')} Abwesenheitstage${res.expenseIds.length ? `, Spesen ${res.expenseAmount.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' })}` : ''}${res.surchargeHours ? `, Zuschläge ${res.surchargeHours.toLocaleString('de-DE')} Std.` : ''}${res.payoutIds.length ? `, ${res.payoutHours.toLocaleString('de-DE')} Überstunden ausgezahlt` : ''}${res.bonusIds.length ? `, Leistungsbonus ${res.bonusAmount.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' })}` : ''}${res.advancePaidIds.length || res.advanceSettledIds.length ? `, Vorschüsse: ${res.advancePaidIds.length} ausgezahlt, ${res.advanceSettledIds.length} verrechnet` : ''}${hint}`,
          file: { name: res.fileName, mimeType: 'text/plain', data: res.data },
        };
      },
    },
  ],
});


/** Zuschlagsarten: wann gelten sie (Uhrzeit, Wochentage, Feiertag, Datum) und welche LODAS-Lohnart bekommt die Stunden */
export const payrollSurchargeModel = defineModel({
  name: 'payroll_surcharge',
  label: 'Zuschlagsart',
  labelPlural: 'Zuschläge (Lohn)',
  app: 'Zeiterfassung',
  icon: 'clock',
  table: payrollSurcharges,
  displayField: 'name',
  order: 'sequence',
  companyField: 'companyId',
  fields: {
    name: { label: 'Bezeichnung', type: 'char', required: true, maxLength: 100, list: true, search: true, help: 'z. B. Nachtarbeit, Sonntagsarbeit, Feiertagsarbeit' },
    timeFrom: { label: 'Von (Uhrzeit)', type: 'char', required: true, maxLength: 5, list: true, help: 'HH:MM, z. B. 23:00' },
    timeTo: { label: 'Bis (Uhrzeit)', type: 'char', required: true, maxLength: 5, list: true, help: 'HH:MM oder 24:00; kleiner als „Von“ = über Mitternacht (23:00 bis 06:00)' },
    weekdays: { label: 'Wochentage', type: 'char', required: true, maxLength: 7, list: true, help: 'Ziffern: 1 = Montag … 7 = Sonntag, z. B. 1234567 (alle) oder 7 (Sonntag)' },
    holidayMode: {
      label: 'Feiertage',
      type: 'selection',
      required: true,
      list: true,
      options: [
        ['any', 'egal (gilt auch an Feiertagen)'],
        ['exclude', 'nicht an Feiertagen'],
        ['only', 'nur an Feiertagen'],
      ],
    },
    monthDay: { label: 'Nur am Tag im Jahr', type: 'char', maxLength: 5, help: 'MM-TT, z. B. 12-24 für Heiligabend' },
    percent: { label: 'Zuschlag in % (zur Info)', type: 'decimal', digits: 1, list: true, help: 'LODAS rechnet mit der Lohnart; der Satz steht dort' },
    wageType: { label: 'LODAS-Lohnart (Stunden)', type: 'char', maxLength: 10, list: true, help: 'Ohne Lohnart werden die Stunden nicht übergeben' },
    sequence: { label: 'Reihenfolge', type: 'int' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', help: 'Leer = für alle Unternehmen' },
  },
  hooks: {
    beforeCreate(data) {
      data.timeFrom ??= '00:00';
      data.timeTo ??= '24:00';
      data.weekdays ??= '1234567';
      data.holidayMode ??= 'any';
    },
  },
});

const PAYOUT_STATES: [string, string][] = [
  ['requested', 'Beantragt'],
  ['approved', 'Genehmigt'],
  ['rejected', 'Abgelehnt'],
  ['cancelled', 'Storniert'],
];

const mayApprovePayout = (user: { permissions: Set<string> }) => user.permissions.has('*') || user.permissions.has('payout.approve');

/** Überstundenauszahlung: Stunden aus dem Zeitkonto werden mit der Abrechnung ausgezahlt (Freigabe nötig, Zeitkonto wird gekürzt) */
export const overtimePayoutModel = defineModel({
  name: 'overtime_payout',
  label: 'Überstundenauszahlung',
  labelPlural: 'Überstundenauszahlungen',
  app: 'Zeiterfassung',
  icon: 'clock',
  table: overtimePayouts,
  displayField: 'name',
  order: '-month',
  companyField: 'companyId',
  readonlyIf: { state: ['approved', 'rejected', 'cancelled'] },
  fields: {
    name: { label: 'Bezeichnung', type: 'char', readonly: true, search: true },
    employeeId: { label: 'Mitarbeiter', type: 'many2one', relation: 'employee', required: true, list: true, search: true },
    month: { label: 'Abrechnungsmonat', type: 'date', required: true, list: true, help: 'Ein beliebiger Tag im Monat, in dem ausgezahlt wird' },
    hours: { label: 'Stunden', type: 'decimal', digits: 2, required: true, list: true, help: 'Muss im Zeitkonto vorhanden sein' },
    state: { label: 'Status', type: 'selection', options: PAYOUT_STATES, readonly: true, list: true },
    note: { label: 'Bemerkung', type: 'char', maxLength: 300 },
    decidedBy: { label: 'Entschieden von', type: 'many2one', relation: 'user', readonly: true },
    decidedAt: { label: 'Entschieden am', type: 'datetime', readonly: true },
    exportedIn: { label: 'Übergeben im Lohnexport', type: 'many2one', relation: 'payroll_export', readonly: true },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  actions: [
    {
      key: 'approve',
      label: 'Genehmigen',
      primary: true,
      permission: 'read',
      visibleIf: { state: 'requested' },
      async run(_record, _input, ctx) {
        if (!mayApprovePayout(ctx.user)) throw new UserError('Überstundenauszahlungen genehmigt nur die Personalverwaltung', 403);
        await ctx.set({ state: 'approved', decidedBy: ctx.user.id });
        await ctx.note(`Genehmigt von ${ctx.user.name} – das Zeitkonto ist um die Stunden gekürzt.`);
        return 'Genehmigt – wird mit dem nächsten Lohnexport übergeben';
      },
    },
    {
      key: 'reject',
      label: 'Ablehnen',
      permission: 'read',
      visibleIf: { state: 'requested' },
      input: { reason: { label: 'Grund', type: 'char', required: true, maxLength: 300 } },
      async run(_record, input, ctx) {
        if (!mayApprovePayout(ctx.user)) throw new UserError('Überstundenauszahlungen entscheidet nur die Personalverwaltung', 403);
        await ctx.set({ state: 'rejected', decidedBy: ctx.user.id, note: input.reason });
        await ctx.note(`Abgelehnt von ${ctx.user.name}: ${input.reason}`);
        return 'Abgelehnt';
      },
    },
    {
      key: 'cancel',
      label: 'Stornieren',
      visibleIf: { state: ['requested', 'approved'], exportedIn: [null] },
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'cancelled', decidedBy: ctx.user.id });
        await ctx.note(`Storniert von ${ctx.user.name} – das Zeitkonto ist wieder um die Stunden erhöht.`);
        return 'Storniert';
      },
    },
  ],
});
