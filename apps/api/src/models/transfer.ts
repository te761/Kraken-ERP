/**
 * Zahlungsläufe (Faktura): fällige, freigegebene Eingangsrechnungen einsammeln (mit Skonto, solange es gilt), pain.001-Datei
 * fürs Onlinebanking erzeugen und die Zahlungen an die Lieferanten zum Ausführungstag verbuchen. Regeln: billing/transfer.ts.
 */
import { eq } from 'drizzle-orm';
import { cancelRun, collectDue, defaultDueUntil, defaultExecutionDate, executeRun } from '../billing/transfer';
import { UserError } from '../core/errors';
import { defineModel } from '../core/model';
import { hasPermission } from '../core/registry';
import { attachments, paymentRunLines, paymentRuns } from '../db/schema';

const eur = (n: number) => n.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
const de = (d: string) => d.split('-').reverse().join('.');

export const paymentRunModel = defineModel({
  name: 'payment_run',
  table: paymentRuns,
  label: 'Zahlungslauf',
  labelPlural: 'Zahlungsläufe',
  app: 'Faktura',
  icon: 'bank',
  displayField: 'number',
  companyField: 'companyId',
  order: '-id',
  groups: [
    { key: 'main', label: 'Allgemein' },
    { key: 'lines', label: 'Überweisungen' },
  ],
  fields: {
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    state: {
      label: 'Status',
      type: 'selection',
      options: [
        ['draft', 'Entwurf'],
        ['done', 'Verbucht'],
        ['cancelled', 'Storniert'],
      ],
      readonly: true,
      list: true,
      group: 'main',
    },
    executionDate: {
      label: 'Ausführungstag',
      type: 'date',
      list: true,
      group: 'main',
      help: 'Leer = nächster Bankarbeitstag. Tag, an dem die Bank überweist – nur Bankarbeitstage (TARGET2); die Datei vorher bei der Bank einreichen',
    },
    dueUntil: {
      label: 'Fällig bis',
      type: 'date',
      list: true,
      group: 'main',
      help: 'Leer = eine Woche nach dem Ausführungstag. Eingesammelt werden Rechnungen, die bis dahin fällig werden oder deren Skontofrist bis dahin abläuft – also alles, was bis zum nächsten Lauf bezahlt sein muss',
    },
    amountTotal: { label: 'Summe', type: 'money', readonly: true, list: true, group: 'main' },
    discountTotal: { label: 'Skonto genutzt', type: 'money', readonly: true, list: true, group: 'main', help: 'Skonto der Lieferanten (Kontakt › Verkauf & Einkauf), solange es am Ausführungstag noch gilt' },
    taxTotal: { label: 'Bauabzugsteuer einbehalten', type: 'money', readonly: true, group: 'main', help: '15 % bei Bauleistungen ohne Freistellungsbescheinigung – geht nicht an den Lieferanten, sondern an sein Finanzamt (Einkauf › Anmeldungen Bauabzugsteuer)' },
    lineCount: { label: 'Überweisungen', type: 'int', readonly: true, list: true, group: 'main' },
    notes: { label: 'Notizen', type: 'text', group: 'main' },
    cancelReason: { label: 'Stornogrund', type: 'char', readonly: true, group: 'main' },
    fileId: { label: 'Datei', type: 'int', readonly: true, hidden: true },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
    lineIds: { label: 'Überweisungen', type: 'one2many', relation: 'payment_run_line', inverse: 'runId', group: 'lines' },
  },
  readonlyIf: { state: ['done', 'cancelled'] },
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('payment_run');
      data.executionDate ??= defaultExecutionDate();
      data.dueUntil ??= defaultDueUntil(data.executionDate as string);
    },
    beforeWrite(data, old) {
      // neuer Ausführungstag: „fällig bis“ zieht mit, solange es nicht davor liegen würde
      if (typeof data.executionDate === 'string' && data.dueUntil === undefined && (old.dueUntil as string) < data.executionDate) data.dueUntil = defaultDueUntil(data.executionDate);
    },
  },
  actions: [
    {
      key: 'collect',
      label: 'Fällige einsammeln',
      primary: true,
      visibleIf: { state: 'draft' },
      async run(record, _input, ctx) {
        const [run] = await ctx.tx.select().from(paymentRuns).where(eq(paymentRuns.id, record.id as number));
        const r = await collectDue(ctx.tx, ctx.user, run);
        const skipped = r.skipped.length ? ` Übersprungen: ${r.skipped.join('; ')}.` : '';
        const skonto = r.skonto ? `, davon Skonto ${eur(r.skonto)} abgezogen` : '';
        const tax = r.tax ? `, Bauabzugsteuer ${eur(r.tax)} einbehalten` : '';
        const hints = r.hints.length ? ` Achtung: ${r.hints.join('; ')}.` : '';
        if (r.added) await ctx.note(`${r.added} Eingangsrechnung(en) über ${eur(r.total)} in den Lauf übernommen${skonto}${tax}.${skipped}${hints}`);
        return `${r.added} Rechnung${r.added === 1 ? '' : 'en'} übernommen (fällig bis ${de(run.dueUntil)})${skonto}${tax}.${skipped}${hints}`;
      },
    },
    {
      key: 'execute',
      label: 'Datei erzeugen und verbuchen',
      visibleIf: { state: 'draft' },
      confirm:
        'Für alle Zeilen wird eine Zahlung zum Ausführungstag verbucht (mit Skonto) und die pain.001-Datei erzeugt. Danach ist der Lauf unveränderlich. Die Datei muss bei der Bank eingereicht werden – fortfahren?',
      async run(record, _input, ctx) {
        const [run] = await ctx.tx.select().from(paymentRuns).where(eq(paymentRuns.id, record.id as number));
        const r = await executeRun(ctx.tx, ctx.user, run);
        return {
          message: `${r.count} Überweisung(en) über ${eur(r.total)} verbucht${r.skonto ? ` (Skonto ${eur(r.skonto)})` : ''}${r.tax ? `, Bauabzugsteuer ${eur(r.tax)} einbehalten` : ''} – Datei jetzt bei der Bank einreichen${r.dropped.length ? `. Entfernt (inzwischen bezahlt oder nicht mehr freigegeben): ${r.dropped.join(', ')}` : ''}`,
          download: r.fileId,
        };
      },
    },
    {
      key: 'cancel',
      label: 'Lauf stornieren',
      visibleIf: { state: 'done' },
      input: { reason: { label: 'Grund', type: 'char', required: true, maxLength: 300, help: 'z. B. „Datei von der Bank abgelehnt“ oder „nicht eingereicht“' } },
      confirm: 'Alle Zahlungen dieses Laufs werden zurückgenommen, die Rechnungen sind wieder offen. Nur wenn die Bank NICHT überwiesen hat – fortfahren?',
      async run(record, input, ctx) {
        if (!hasPermission(ctx.user.permissions, 'vendor_bill_payment', 'delete')) throw new UserError('Zum Stornieren braucht es das Recht, Zahlungen an Lieferanten zurückzunehmen', 403);
        const [run] = await ctx.tx.select().from(paymentRuns).where(eq(paymentRuns.id, record.id as number)).for('update');
        const r = await cancelRun(ctx.tx, ctx.user, run, String(input.reason).trim());
        return `Lauf storniert – ${r.removed} Zahlung(en) zurückgenommen, die Rechnungen kommen in den nächsten Lauf`;
      },
    },
    {
      key: 'download',
      label: 'pain.001 herunterladen',
      visibleIf: { state: ['done', 'cancelled'] },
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

export const paymentRunLineModel = defineModel({
  name: 'payment_run_line',
  table: paymentRunLines,
  label: 'Überweisung',
  labelPlural: 'Überweisungen',
  app: 'Faktura',
  icon: 'bank',
  displayField: 'remittance',
  companyField: 'companyId',
  hideInMenu: true,
  fields: {
    runId: { label: 'Lauf', type: 'many2one', relation: 'payment_run', required: true },
    billId: { label: 'Eingangsrechnung', type: 'many2one', relation: 'vendor_bill', required: true, list: true, readonly: true },
    partnerId: { label: 'Lieferant', type: 'many2one', relation: 'partner', list: true, readonly: true },
    amount: { label: 'Betrag', type: 'money', list: true, readonly: true },
    discount: { label: 'Skonto', type: 'money', list: true, readonly: true },
    taxWithheld: { label: 'Bauabzugsteuer', type: 'money', list: true, readonly: true },
    iban: { label: 'IBAN', type: 'char', list: true, readonly: true },
    bic: { label: 'BIC', type: 'char', readonly: true },
    accountHolder: { label: 'Empfänger', type: 'char', readonly: true },
    remittance: { label: 'Verwendungszweck', type: 'char', readonly: true },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', hidden: true },
  },
});
