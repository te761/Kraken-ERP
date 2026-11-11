/**
 * Lastschrift-Läufe (Faktura): fällige Rechnungen mit Zahlart „SEPA-Lastschrift“ einsammeln,
 * pain.008-Datei fürs Onlinebanking erzeugen und die Zahlungen zum Einzugstag verbuchen.
 */
import { eq } from 'drizzle-orm';
import { collectDue, executeRun } from '../billing/debit';
import { UserError } from '../core/errors';
import { defineModel } from '../core/model';
import { attachments, debitRunLines, debitRuns } from '../db/schema';

const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
const plusDays = (d: number) => new Date(Date.now() + d * 86400000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });

export const debitRunModel = defineModel({
  name: 'debit_run',
  table: debitRuns,
  label: 'Lastschrift-Lauf',
  labelPlural: 'Lastschrift-Läufe',
  app: 'Faktura',
  icon: 'bank',
  displayField: 'number',
  companyField: 'companyId',
  groups: [
    { key: 'main', label: 'Allgemein' },
    { key: 'lines', label: 'Einzüge' },
  ],
  fields: {
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    state: {
      label: 'Status',
      type: 'selection',
      options: [
        ['draft', 'Entwurf'],
        ['done', 'Verbucht'],
      ],
      readonly: true,
      list: true,
      group: 'main',
    },
    executionDate: {
      label: 'Einzugstag',
      type: 'date',
      list: true,
      group: 'main',
      help: 'Leer = übermorgen. Tag, an dem die Bank einzieht – bei Einreichung mindestens 1–2 Bankarbeitstage Vorlauf',
    },
    amountTotal: { label: 'Summe', type: 'money', readonly: true, list: true, group: 'main' },
    lineCount: { label: 'Einzüge', type: 'int', readonly: true, list: true, group: 'main' },
    notes: { label: 'Notizen', type: 'text', group: 'main' },
    fileId: { label: 'Datei', type: 'int', readonly: true, hidden: true },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
    lineIds: { label: 'Einzüge', type: 'one2many', relation: 'debit_run_line', inverse: 'runId', group: 'lines' },
  },
  readonlyIf: { state: 'done' },
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('debit_run');
      data.executionDate ??= plusDays(2);
    },
  },
  actions: [
    {
      key: 'collect',
      label: 'Fällige einsammeln',
      primary: true,
      visibleIf: { state: 'draft' },
      async run(record, _input, ctx) {
        const [run] = await ctx.tx.select().from(debitRuns).where(eq(debitRuns.id, record.id as number));
        const r = await collectDue(ctx.tx, ctx.user, run);
        const skipped = r.skipped.length ? ` Übersprungen: ${r.skipped.join('; ')}.` : '';
        if (r.added) await ctx.note(`${r.added} fällige Rechnung(en) in den Lauf übernommen.${skipped}`);
        return `${r.added} Rechnung${r.added === 1 ? '' : 'en'} übernommen (fällig bis ${run.executionDate.split('-').reverse().join('.')}).${skipped}`;
      },
    },
    {
      key: 'execute',
      label: 'Datei erzeugen und verbuchen',
      visibleIf: { state: 'draft' },
      confirm:
        'Für alle Zeilen wird eine Zahlung zum Einzugstag verbucht und die pain.008-Datei erzeugt. Danach ist der Lauf unveränderlich. Die Datei muss bei der Bank eingereicht werden – fortfahren?',
      async run(record, _input, ctx) {
        const [run] = await ctx.tx.select().from(debitRuns).where(eq(debitRuns.id, record.id as number));
        const r = await executeRun(ctx.tx, ctx.user, run);
        return {
          message: `${r.count} Einzug/Einzüge über ${r.total.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' })} verbucht – Datei jetzt bei der Bank einreichen`,
          download: r.fileId,
        };
      },
    },
    {
      key: 'download',
      label: 'pain.008 herunterladen',
      visibleIf: { state: 'done' },
      async run(record, _input, ctx) {
        const [file] = await ctx.tx
          .select({ id: attachments.id, name: attachments.name })
          .from(attachments)
          .where(eq(attachments.id, (record.fileId as number) ?? -1));
        if (!file) throw new UserError('Keine Datei am Lauf', 404);
        return { message: file.name, download: file.id };
      },
    },
  ],
});

export const debitRunLineModel = defineModel({
  name: 'debit_run_line',
  table: debitRunLines,
  label: 'Einzug',
  labelPlural: 'Einzüge',
  app: 'Faktura',
  icon: 'bank',
  displayField: 'remittance',
  companyField: 'companyId',
  hideInMenu: true,
  fields: {
    runId: { label: 'Lauf', type: 'many2one', relation: 'debit_run', required: true },
    invoiceId: { label: 'Rechnung', type: 'many2one', relation: 'invoice', required: true, list: true, readonly: true },
    partnerId: { label: 'Kunde', type: 'many2one', relation: 'partner', list: true, readonly: true },
    amount: { label: 'Betrag', type: 'money', list: true, readonly: true },
    mandateRef: { label: 'Mandatsreferenz', type: 'char', list: true, readonly: true },
    mandateDate: { label: 'Mandat vom', type: 'date', readonly: true },
    iban: { label: 'IBAN', type: 'char', list: true, readonly: true },
    bic: { label: 'BIC', type: 'char', readonly: true },
    accountHolder: { label: 'Kontoinhaber', type: 'char', readonly: true },
    remittance: { label: 'Verwendungszweck', type: 'char', readonly: true },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', hidden: true },
  },
});
