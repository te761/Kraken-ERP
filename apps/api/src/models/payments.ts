/**
 * Zahlungen, Kontoauszüge und E-Mail-Ausgang (Faktura).
 * Zuordnen und Einlesen laufen über den Bankabgleich (src/billing/bank.controller.ts, Seite „Bankabgleich“);
 * hier: Listen, Formulare und Knöpfe.
 */
import { defineModel, Options } from '../core/model';
import { bankStatementLines, bankStatements, invoicePayments, mailOutbox } from '../db/schema';
import { today, undoPayment } from '../billing/payments';
import { UserError } from '../core/errors';

const APP = 'Faktura';

export const WRITEOFF_REASONS: Options = [
  ['skonto', 'Skonto'],
  ['difference', 'Differenz ausbuchen'],
  ['bad_debt', 'Forderungsausfall'],
  ['construction_tax', 'Bauabzugsteuer (vom Kunden einbehalten)'],
];

export const BANK_LINE_STATES: Options = [
  ['open', 'Offen'],
  ['partial', 'Teilweise zugeordnet'],
  ['matched', 'Zugeordnet'],
  ['ignored', 'Ohne Beleg'],
];

export const invoicePaymentModel = defineModel({
  name: 'invoice_payment',
  label: 'Zahlung',
  labelPlural: 'Zahlungen',
  app: APP,
  icon: 'receipt',
  table: invoicePayments,
  displayField: 'date',
  order: '-date',
  companyField: 'companyId',
  fields: {
    invoiceId: { label: 'Rechnung', type: 'many2one', relation: 'invoice', required: true, list: true, search: true },
    date: { label: 'Datum', type: 'date', required: true, list: true },
    amount: { label: 'Betrag', type: 'money', required: true, list: true },
    writeoff: { label: 'Ausgeglichen ohne Zahlung', type: 'money', list: true, help: 'Skonto, Differenz, Forderungsausfall oder vom Kunden einbehaltene Bauabzugsteuer' },
    writeoffReason: { label: 'Grund', type: 'selection', options: WRITEOFF_REASONS, list: true },
    fee: { label: 'Mahngebühren', type: 'money', list: true, help: 'Zusätzlich gezahlte Mahngebühren – höchstens die offenen aus den Mahnschreiben, nicht Teil des Rechnungsbetrags' },
    bankLineId: { label: 'Kontoumsatz', type: 'many2one', relation: 'bank_statement_line', readonly: true, list: true },
    note: { label: 'Bemerkung', type: 'char', maxLength: 300 },
    reversalOfId: { label: 'Rückbuchung zu', type: 'many2one', relation: 'invoice_payment', readonly: true, list: true, help: 'Hebt diese Zahlung auf (z. B. Rücklastschrift nach der DATEV-Übergabe)' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  actions: [
    {
      key: 'remove',
      label: 'Zahlung zurücknehmen',
      permission: 'delete',
      confirm: 'Die Zahlung zurücknehmen? Die Rechnung ist danach wieder (teilweise) offen, ein zugeordneter Kontoumsatz wieder frei. War die Zahlung schon an DATEV übergeben, bleibt sie stehen und wird zum angegebenen Tag rückgebucht.',
      input: {
        date: { label: 'Rückbuchung am', type: 'date', help: 'Nur für Zahlungen, die schon an DATEV übergeben sind (z. B. Buchungstag der Bank); sonst wird die Zahlung einfach gelöscht' },
      },
      defaults: () => ({ date: today() }),
      async run(record, input, ctx) {
        const date = typeof input.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.date) ? input.date : today();
        const r = await undoPayment(ctx.tx, ctx.user, record.id as number, { date, note: 'Zahlung zurückgenommen' });
        return { message: r.mode === 'reversed' ? 'Zahlung rückgebucht – Gegenbuchung im nächsten DATEV-Zahlungsexport' : 'Zahlung zurückgenommen', open: { model: 'invoice', id: r.payment.invoiceId } };
      },
    },
  ],
});

export const bankStatementModel = defineModel({
  name: 'bank_statement',
  label: 'Kontoauszug',
  labelPlural: 'Kontoauszüge',
  app: APP,
  icon: 'bank',
  table: bankStatements,
  displayField: 'name',
  order: '-dateTo',
  companyField: 'companyId',
  readonlyIf: { format: ['camt.052', 'camt.053', 'camt.054'] },
  fields: {
    name: { label: 'Auszug', type: 'char', readonly: true, list: true, search: true },
    iban: { label: 'Konto (IBAN)', type: 'char', readonly: true, list: true },
    dateFrom: { label: 'von', type: 'date', readonly: true, list: true },
    dateTo: { label: 'bis', type: 'date', readonly: true, list: true },
    openingBalance: { label: 'Anfangssaldo', type: 'money', readonly: true },
    closingBalance: { label: 'Endsaldo', type: 'money', readonly: true, list: true },
    lineCount: { label: 'Umsätze', type: 'int', readonly: true, list: true },
    openCount: { label: 'noch offen', type: 'int', readonly: true, list: true },
    format: { label: 'Format', type: 'char', readonly: true },
    statementRef: { label: 'Auszugsnummer der Bank', type: 'char', readonly: true },
    lineIds: { label: 'Umsätze', type: 'one2many', relation: 'bank_statement_line', inverse: 'statementId' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true },
  },
});

export const bankStatementLineModel = defineModel({
  name: 'bank_statement_line',
  madeByFlow: true,
  label: 'Kontoumsatz',
  labelPlural: 'Kontoumsätze',
  app: APP,
  icon: 'bank',
  table: bankStatementLines,
  displayField: 'counterpartyName',
  order: '-bookingDate',
  companyField: 'companyId',
  hideInMenu: true,
  fields: {
    bookingDate: { label: 'Buchungstag', type: 'date', readonly: true, list: true },
    amount: { label: 'Betrag', type: 'money', readonly: true, list: true },
    counterpartyName: { label: 'Auftraggeber/Empfänger', type: 'char', readonly: true, list: true, search: true },
    remittance: { label: 'Verwendungszweck', type: 'char', readonly: true, list: true, search: true },
    counterpartyIban: { label: 'IBAN', type: 'char', readonly: true },
    state: { label: 'Status', type: 'selection', options: BANK_LINE_STATES, readonly: true, list: true },
    matchedAmount: { label: 'Zugeordnet', type: 'money', readonly: true },
    partnerId: { label: 'Kontakt', type: 'many2one', relation: 'partner', readonly: true },
    note: { label: 'Bemerkung', type: 'char', maxLength: 300 },
    endToEndId: { label: 'End-to-End-Referenz', type: 'char', readonly: true },
    bankRef: { label: 'Bankreferenz', type: 'char', readonly: true },
    valueDate: { label: 'Wertstellung', type: 'date', readonly: true },
    statementId: { label: 'Auszug', type: 'many2one', relation: 'bank_statement', readonly: true },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
});

const MAIL_STATES: Options = [
  ['pending', 'Wird gesendet'],
  ['sent', 'Gesendet'],
  ['failed', 'Fehlgeschlagen'],
];

export const mailOutboxModel = defineModel({
  name: 'mail_outbox',
  label: 'Ausgehende E-Mail',
  labelPlural: 'Postausgang',
  app: APP,
  icon: 'file-text',
  table: mailOutbox,
  displayField: 'subject',
  order: '-createdAt',
  companyField: 'companyId',
  readonlyIf: { state: ['pending', 'sent', 'failed'] },
  fields: {
    createdAt: { label: 'Erstellt', type: 'datetime', readonly: true, list: true },
    recipients: { label: 'An', type: 'char', readonly: true, list: true, search: true },
    subject: { label: 'Betreff', type: 'char', readonly: true, list: true, search: true },
    state: { label: 'Status', type: 'selection', options: MAIL_STATES, readonly: true, list: true },
    sentAt: { label: 'Gesendet', type: 'datetime', readonly: true, list: true },
    attempts: { label: 'Versuche', type: 'int', readonly: true },
    lastError: { label: 'Letzter Fehler', type: 'char', readonly: true },
    body: { label: 'Text', type: 'text', readonly: true },
    replyTo: { label: 'Antwort an', type: 'char', readonly: true },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  actions: [
    {
      key: 'retry',
      label: 'Erneut senden',
      visibleIf: { state: 'failed' },
      permission: 'read',
      requires: 'invoice.write',
      async run(_record, _input, ctx) {
        if (!process.env.MAIL_SMTP_HOST) throw new UserError('Der E-Mail-Versand ist nicht eingerichtet', 409);
        await ctx.set({ state: 'pending', attempts: 0, nextAttemptAt: new Date(), lastError: null });
        return 'Wird erneut gesendet';
      },
    },
  ],
});
