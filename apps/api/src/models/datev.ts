/**
 * Zahlungen an DATEV: jeder Buchungsstapel „Zahlungen“ wird mit Datei als Nachweis abgelegt (unveränderlich).
 */
import { buildDatevPayments } from '../billing/datev-payments';
import { UserError } from '../core/errors';
import { defineModel } from '../core/model';
import { attachments, datevPaymentExports, datevPaymentItems } from '../db/schema';

export const datevPaymentExportModel = defineModel({
  name: 'datev_payment_export',
  label: 'Zahlungsübergabe',
  labelPlural: 'Zahlungen an DATEV',
  app: 'Faktura',
  icon: 'file-text',
  table: datevPaymentExports,
  displayField: 'fileName',
  order: '-id',
  companyField: 'companyId',
  fields: {
    fileName: { label: 'Datei', type: 'char', readonly: true, list: true },
    dateFrom: { label: 'Zahlungen von', type: 'date', readonly: true, list: true },
    dateTo: { label: 'bis', type: 'date', readonly: true, list: true },
    lines: { label: 'Buchungszeilen', type: 'int', readonly: true, list: true },
    customerPayments: { label: 'Kundenzahlungen', type: 'int', readonly: true },
    vendorPayments: { label: 'Lieferantenzahlungen', type: 'int', readonly: true },
    amountIn: { label: 'Eingänge', type: 'money', readonly: true, list: true },
    amountOut: { label: 'Ausgänge', type: 'money', readonly: true, list: true },
    skontoAmount: { label: 'Skonto', type: 'money', readonly: true },
    warnings: { label: 'Hinweise', type: 'text', readonly: true },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  hooks: {
    beforeCreate() {
      throw new UserError('Übergaben entstehen über „Zahlungen übergeben“', 400);
    },
    beforeWrite() {
      throw new UserError('Die Übergabe ist ein Nachweis und bleibt unverändert', 409);
    },
  },
  listActions: [
    {
      key: 'payments',
      label: 'Zahlungen übergeben (DATEV)',
      permission: 'create',
      input: {
        from: { label: 'Zahlungen von', type: 'date', required: true },
        to: { label: 'bis', type: 'date', required: true },
      },
      defaults: () => {
        const n = new Date();
        return { from: new Date(n.getFullYear(), n.getMonth() - 1, 1).toLocaleDateString('sv-SE'), to: new Date(n.getFullYear(), n.getMonth(), 0).toLocaleDateString('sv-SE') };
      },
      async run(input, ctx) {
        const from = input.from as string;
        const to = input.to as string;
        if (to < from) throw new UserError('Das Enddatum liegt vor dem Anfang', 400, { to: 'Vor „von“' });
        const res = await buildDatevPayments(ctx.tx, ctx.user.companyId, from, to);
        const [rec] = await ctx.tx
          .insert(datevPaymentExports)
          .values({
            dateFrom: from,
            dateTo: to,
            fileName: res.fileName,
            lines: res.lines,
            customerPayments: res.customerPayments,
            vendorPayments: res.vendorPayments,
            amountIn: String(res.amountIn),
            amountOut: String(res.amountOut),
            skontoAmount: String(res.skontoAmount),
            warnings: res.warnings.join('\n') || null,
            companyId: ctx.user.companyId,
            createdBy: ctx.user.id,
            updatedBy: ctx.user.id,
          })
          .returning({ id: datevPaymentExports.id });
        const items = [
          ...res.invoicePaymentIds.map((refId) => ({ exportId: rec.id, kind: 'invoice_payment', refId })),
          ...res.vendorPaymentIds.map((refId) => ({ exportId: rec.id, kind: 'vendor_payment', refId })),
        ];
        if (items.length) await ctx.tx.insert(datevPaymentItems).values(items);
        await ctx.tx.insert(attachments).values({ model: 'datev_payment_export', recordId: rec.id, name: res.fileName, mimeType: 'text/csv', size: res.data.length, data: res.data, createdBy: ctx.user.id });
        const hint = res.warnings.length > 1 ? ` – ${res.warnings.length - 1} ${res.warnings.length === 2 ? 'Hinweis' : 'Hinweise'} im Nachweis (bitte ansehen)` : '';
        return {
          message: `${res.lines} Buchungszeilen: ${res.customerPayments} Kunden-, ${res.vendorPayments} Lieferantenzahlungen${res.reversals ? `, ${res.reversals} Rückbuchung(en)` : ''}${res.missingConsultant ? ' – Hinweis: Berater- und Mandantennummer unter Einstellungen › Unternehmen eintragen' : ''}${hint}`,
          file: { name: res.fileName, mimeType: 'text/csv', data: res.data },
        };
      },
    },
  ],
});
