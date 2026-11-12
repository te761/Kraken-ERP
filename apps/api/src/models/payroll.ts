/**
 * Lohnexporte (DATEV LODAS): jeder erzeugte Monatsexport wird mit Datei als Nachweis abgelegt und bleibt unverändert.
 */
import { sql } from 'drizzle-orm';
import { attachments, payrollExports } from '../db/schema';
import { buildLodasExport } from '../attendance/lodas';
import { UserError } from '../core/errors';
import { defineModel } from '../core/model';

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
            warnings: res.warnings.join('\n') || null,
            companyId: ctx.user.companyId,
            createdBy: ctx.user.id,
            updatedBy: ctx.user.id,
          })
          .returning({ id: payrollExports.id });
        if (res.expenseIds.length) {
          await ctx.tx.execute(sql`UPDATE expenses SET exported_in = ${rec.id} WHERE id = ANY (${sql.raw(`ARRAY[${res.expenseIds.map(Number).join(',')}]::int[]`)})`);
        }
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
          message: `LODAS-Datei für ${month.slice(5, 7)}/${month.slice(0, 4)}: ${res.employees} Mitarbeiter, ${res.hours.toLocaleString('de-DE')} Arbeitsstunden, ${res.absenceDays.toLocaleString('de-DE')} Abwesenheitstage${res.expenseIds.length ? `, Spesen ${res.expenseAmount.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' })}` : ''}${res.advancePaidIds.length || res.advanceSettledIds.length ? `, Vorschüsse: ${res.advancePaidIds.length} ausgezahlt, ${res.advanceSettledIds.length} verrechnet` : ''}${hint}`,
          file: { name: res.fileName, mimeType: 'text/plain', data: res.data },
        };
      },
    },
  ],
});
