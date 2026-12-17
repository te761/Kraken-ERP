/**
 * Eingangsrechnungen (Lieferantenrechnungen).
 * Erfassen → Abgleich mit Bestellung und Wareneingang (Datenbank) → Freigabe „sachlich und rechnerisch richtig“
 * (Freigabegrenze, Vier-Augen-Prinzip ab der Schwelle des Unternehmens, Abweichungen nur mit Begründung)
 * → bezahlt → DATEV-Buchungsstapel. Die Rechnung des Lieferanten (PDF/XRechnung) hängt als Datei am Beleg.
 */
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { datevExportBills, datevExportedAt, datevExportNotes } from '../billing/invoicing';
import { billFromDocument, queueMessage } from '../inbox/intake';
import { isImage, isPdf, isXml } from '../inbox/reader';
import { UserError } from '../core/errors';
import { defineModel, HookContext, Options } from '../core/model';
import { attachments, inboxMessages, purchaseOrderLines, purchaseOrders, vendorBillLines, vendorBillPayments, vendorBills } from '../db/schema';
import { addVendorPayment, removeVendorPayment, undoVendorPayment, vendorPaymentExported } from '../billing/vendor-payments';
import { today } from '../billing/payments';
import { constructionTaxFor, payWithTax, splitCash } from '../billing/construction-tax';
import { retentionActions } from './securities';

const APP = 'Einkauf';

export const BILL_STATES: Options = [
  ['draft', 'In Prüfung'],
  ['approved', 'Freigegeben'],
  ['paid', 'Bezahlt'],
  ['cancelled', 'Storniert'],
];

const MATCH_STATES: Options = [
  ['none', 'Ohne Bestellung'],
  ['ok', 'Passt zur Bestellung'],
  ['deviation', 'Abweichung'],
];

export const TAX_RATES: Options = [
  ['19', '19 %'],
  ['7', '7 %'],
  ['0', '0 %'],
];

const num = (v: unknown) => Number(v ?? 0) || 0;
const eur = (v: unknown) => num(v).toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });

/** Geliefert, aber noch nicht berechnet → Rechnungspositionen. */
export async function linesFromOrder(ctx: HookContext, billId: number, orderId: number) {
  const open = await ctx.tx
    .select()
    .from(purchaseOrderLines)
    .where(and(eq(purchaseOrderLines.orderId, orderId), eq(purchaseOrderLines.active, true)))
    .orderBy(asc(purchaseOrderLines.sequence), asc(purchaseOrderLines.id));
  let n = 0;
  for (const l of open) {
    const qty = Math.round((num(l.qtyReceived) - num(l.qtyBilled)) * 1000) / 1000;
    if (qty <= 0) continue;
    await ctx.tx.insert(vendorBillLines).values({
      billId,
      purchaseLineId: l.id,
      productId: l.productId,
      description: l.description,
      quantity: String(qty),
      unitPrice: l.unitPrice,
      taxRate: l.taxRate,
      projectId: l.projectId,
      sequence: l.sequence,
      createdBy: ctx.user.id,
      updatedBy: ctx.user.id,
    });
    n++;
  }
  return n;
}

export const vendorBillModel = defineModel({
  name: 'vendor_bill',
  label: 'Eingangsrechnung',
  labelPlural: 'Eingangsrechnungen',
  app: APP,
  icon: 'receipt',
  table: vendorBills,
  displayField: 'number',
  calendar: { start: 'dueDate', title: ['partnerId', 'vendorRef'], color: 'partnerId', filter: 'partnerId', warn: { field: 'state', values: ['draft', 'approved'], overdue: true, label: 'überfällig' }, muted: { field: 'state', values: ['paid', 'cancelled'] }, holidays: true },
  order: '-id',
  companyField: 'companyId',
  readonlyIf: { state: ['approved', 'paid', 'cancelled'] },
  groups: [
    { key: 'main', label: 'Rechnung' },
    { key: 'lines', label: 'Positionen' },
    { key: 'check', label: 'Prüfung und Freigabe' },
    { key: 'security', label: 'Sicherheitseinbehalt und Bauabzugsteuer' },
    { key: 'payments', label: 'Zahlungen' },
  ],
  fields: {
    number: { label: 'Beleg', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    // Pflicht erst bei der Freigabe (per E-Mail Eingegangenes ist anfangs oft unvollständig)
    partnerId: { label: 'Lieferant', type: 'many2one', relation: 'partner', list: true, group: 'main' },
    vendorRef: { label: 'Rechnungsnummer des Lieferanten', type: 'char', maxLength: 100, list: true, search: true, group: 'main' },
    invoiceDate: { label: 'Rechnungsdatum', type: 'date', list: true, group: 'main' },
    dueDate: { label: 'Fällig am', type: 'date', list: true, group: 'main', help: 'leer = Zahlungsziel des Lieferanten' },
    receivedDate: { label: 'Eingegangen am', type: 'date', group: 'main' },
    purchaseOrderId: { label: 'Bestellung', type: 'many2one', relation: 'purchase_order', list: true, group: 'main' },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', group: 'main' },
    reverseCharge: { label: 'Steuerschuldnerschaft (§ 13b UStG)', type: 'bool', group: 'main', help: 'Bauleistung – der Lieferant weist keine Umsatzsteuer aus' },
    amountUntaxed: { label: 'Netto', type: 'money', readonly: true, list: true, group: 'main' },
    amountTax: { label: 'Umsatzsteuer', type: 'money', readonly: true, group: 'main' },
    amountTotal: { label: 'Brutto', type: 'money', readonly: true, list: true, group: 'main' },
    documentTotal: { label: 'Summe laut Beleg (brutto)', type: 'money', readonly: true, group: 'main' },
    source: {
      label: 'Eingang',
      type: 'selection',
      readonly: true,
      list: true,
      group: 'main',
      options: [
        ['manual', 'Von Hand'],
        ['email', 'E-Mail'],
        ['upload', 'Beleg eingelesen'],
      ],
    },
    inboxMessageId: { label: 'E-Mail', type: 'many2one', relation: 'inbox_message', readonly: true, group: 'main', showIf: { source: 'email' } },
    state: { label: 'Status', type: 'selection', readonly: true, options: BILL_STATES, list: true, group: 'main' },
    lineIds: { label: 'Positionen', type: 'one2many', relation: 'vendor_bill_line', inverse: 'billId', group: 'lines' },
    intakeNotes: { label: 'Beim Einlesen erkannt', type: 'text', readonly: true, group: 'check', showIf: { source: ['email', 'upload'] } },
    matchState: { label: 'Abgleich', type: 'selection', readonly: true, options: MATCH_STATES, list: true, group: 'check' },
    matchNotes: { label: 'Abweichungen', type: 'text', readonly: true, group: 'check', showIf: { matchState: 'deviation' } },
    deviationNote: { label: 'Begründung der Abweichung', type: 'char', maxLength: 500, group: 'check', showIf: { matchState: 'deviation' } },
    approvedBy: { label: 'Freigegeben von', type: 'many2one', relation: 'user', readonly: true, group: 'check' },
    approvedAt: { label: 'Freigegeben am', type: 'datetime', readonly: true, group: 'check' },
    constructionTax: {
      label: 'Bauleistung (§ 48 EStG)',
      type: 'bool',
      group: 'security',
      help: 'Von jeder Zahlung 15 % Bauabzugsteuer einbehalten und an das Finanzamt des Lieferanten abführen – außer mit gültiger Freistellungsbescheinigung oder unter der Freigrenze. Vorgabe vom Lieferanten',
    },
    retentionPercent: {
      label: 'Sicherheitseinbehalt (%)',
      type: 'decimal',
      group: 'security',
      help: 'Vereinbarter Einbehalt, z. B. 5 – bei der Freigabe vom Bruttobetrag berechnet; überwiesen wird er erst nach „Einbehalt freigeben“. Vorgabe aus Bestellung bzw. Lieferant',
    },
    retentionAmount: { label: 'Einbehalt', type: 'money', readonly: true, group: 'security', showIf: { retentionPercent: { not: null }, state: ['approved', 'paid'] } },
    retentionHeld: { label: 'Davon noch einbehalten', type: 'money', readonly: true, group: 'security', showIf: { retentionPercent: { not: null }, state: ['approved', 'paid'] } },
    retentionUntil: {
      label: 'Einbehalt bis',
      type: 'date',
      group: 'security',
      showIf: { retentionPercent: { not: null } },
      help: 'Ende der Gewährleistung – leer = Rechnungsdatum plus Gewährleistungsjahre (Bestellung, sonst Lieferant, sonst 5)',
    },
    retentionReleasedOn: { label: 'Einbehalt freigegeben am', type: 'date', readonly: true, group: 'security', showIf: { retentionReleasedOn: { not: null } } },
    retentionGuaranteeId: { label: 'Abgelöst durch Bürgschaft', type: 'many2one', relation: 'guarantee', readonly: true, group: 'security', showIf: { retentionGuaranteeId: { not: null } } },
    amountPaid: { label: 'Gezahlt', type: 'money', readonly: true, group: 'payments' },
    discount: { label: 'Skonto/Abzug', type: 'money', readonly: true, group: 'payments', help: 'Beim Bezahlen abgezogen – DATEV bucht es auf „Erhaltene Skonti“' },
    taxWithheld: { label: 'Bauabzugsteuer einbehalten', type: 'money', readonly: true, group: 'payments', showIf: { constructionTax: true }, help: 'Gilt als bezahlt; geht mit der monatlichen Anmeldung an das Finanzamt des Lieferanten' },
    amountResidual: { label: 'Offen', type: 'money', readonly: true, list: true, group: 'payments' },
    amountDue: {
      label: 'Jetzt fällig',
      type: 'money',
      readonly: true,
      group: 'payments',
      showIf: { retentionPercent: { not: null }, state: ['approved', 'paid'] },
      help: 'Offen ohne den noch laufenden Sicherheitseinbehalt – das wird überwiesen',
    },
    paidAt: { label: 'Bezahlt am', type: 'date', readonly: true, group: 'payments', help: 'Tag der letzten Zahlung, sobald nichts mehr offen ist' },
    paymentIds: { label: 'Zahlungen', type: 'one2many', relation: 'vendor_bill_payment', inverse: 'billId', group: 'payments' },
    notes: { label: 'Notizen', type: 'text', group: 'check' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
  },
  actions: [
    {
      key: 'read',
      label: 'Beleg einlesen',
      visibleIf: { state: 'draft' },
      async run(record, _input, ctx) {
        // neuester angehängter Beleg (PDF, XRechnung, Foto); zum Erkennen reicht der Anfang jeder Datei,
        // ganz geladen wird nur der gewählte Beleg (nicht alle Fotos und Dateien der Rechnung)
        const files = await ctx.tx
          .select({ id: attachments.id, name: attachments.name, mimeType: attachments.mimeType, data: sql<Buffer>`substring(${attachments.data} from 1 for 100)` })
          .from(attachments)
          .where(and(eq(attachments.model, 'vendor_bill'), eq(attachments.recordId, record.id as number)))
          .orderBy(desc(attachments.id));
        const file = files.find((f) => isXml(f) || isPdf(f) || isImage(f));
        if (!file) throw new UserError('Bitte zuerst den Beleg (PDF, XRechnung oder Foto) unter „Fotos und Dateien“ hinzufügen', 400);
        const [content] = await ctx.tx.select({ data: attachments.data }).from(attachments).where(eq(attachments.id, file.id));
        const r = await billFromDocument(
          { name: file.name, mimeType: file.mimeType, data: Buffer.from(content.data) },
          { companyId: (record.companyId as number) ?? ctx.user.companyId, source: 'upload', user: ctx.user, billId: record.id as number, tx: ctx.tx },
        );
        if (r.status === 'skipped') throw new UserError(`Nichts erkannt: ${r.reason}`, 400);
        if (r.status === 'duplicate') throw new UserError(`${r.reason} (${r.number})`, 409);
        if (record.source === 'manual') await ctx.set({ source: 'upload' });
        // die Datei hängt schon an der Rechnung – das zweite Exemplar vom Einlesen entfernen
        await ctx.tx.execute(sql`DELETE FROM attachments WHERE id = (SELECT max(id) FROM attachments WHERE model = 'vendor_bill' AND record_id = ${record.id as number} AND purpose = 'invoice_document') AND id <> ${file.id}`);
        return 'Beleg eingelesen – leere Felder sind ausgefüllt, bitte prüfen';
      },
    },
    {
      key: 'fromOrder',
      label: 'Positionen aus Bestellung',
      visibleIf: { state: 'draft' },
      async run(record, _input, ctx) {
        if (!record.purchaseOrderId) throw new UserError('Bitte zuerst die Bestellung eintragen', 400, { purchaseOrderId: 'Bestellung wählen' });
        const n = await linesFromOrder(ctx, record.id as number, record.purchaseOrderId as number);
        return n ? `${n} Positionen übernommen (gelieferte, noch nicht berechnete Mengen)` : 'Nichts offen – alles Gelieferte ist schon berechnet';
      },
    },
    {
      key: 'approve',
      label: 'Freigeben',
      primary: true,
      visibleIf: { state: 'draft' },
      input: {
        deviationNote: {
          label: 'Begründung, falls die Rechnung abweicht',
          type: 'char',
          maxLength: 500,
          help: 'z. B. „Mehrmenge telefonisch vereinbart“',
        },
      },
      defaults: (record) => ({ deviationNote: record.deviationNote ?? null }),
      async run(record, input, ctx) {
        const note = typeof input.deviationNote === 'string' && input.deviationNote.trim() ? input.deviationNote.trim() : undefined;
        if (note) await ctx.set({ deviationNote: note });
        // Freigabegrenze, Vier-Augen-Prinzip und Abweichungen prüft die Datenbank
        await ctx.set({ state: 'approved' });
        const [b] = await ctx.tx
          .select({ total: vendorBills.amountTotal, match: vendorBills.matchState, retention: vendorBills.retentionAmount, until: vendorBills.retentionUntil })
          .from(vendorBills)
          .where(eq(vendorBills.id, record.id as number));
        const retention = num(b.retention) > 0 ? `Sicherheitseinbehalt ${eur(b.retention)} bis ${String(b.until).split('-').reverse().join('.')}` : '';
        await ctx.note(
          `Sachlich und rechnerisch richtig – freigegeben von ${ctx.user.name} (${eur(b.total)})${b.match === 'deviation' ? ` trotz Abweichung: ${note ?? record.deviationNote}` : ''}.${retention ? `\n${retention}.` : ''}`,
        );
        return retention ? `Freigegeben – bereit zur Zahlung; ${retention} bleibt stehen` : 'Freigegeben – bereit zur Zahlung';
      },
    },
    {
      key: 'pay',
      label: 'Zahlung erfassen',
      primary: true,
      visibleIf: { state: 'approved' },
      input: {
        paidAt: { label: 'Bezahlt am', type: 'date', required: true },
        amount: {
          label: 'Gezahlt',
          type: 'money',
          help: 'Leer = alles, was jetzt fällig ist (ohne Sicherheitseinbehalt, abzüglich Skonto und Bauabzugsteuer). Weniger eintragen für eine Teilzahlung – der Rest bleibt offen.',
        },
        discount: { label: 'Skonto/Abzug', type: 'money', help: 'Nur wenn der Lieferant weniger bekommt und der Rest damit ausgeglichen ist (z. B. 2 % Skonto)' },
        constructionTax: { label: 'Bauleistung', type: 'bool', hidden: true },
        taxWithheld: {
          label: 'Bauabzugsteuer (15 %)',
          type: 'money',
          showIf: { constructionTax: true },
          help: 'Geht an das Finanzamt des Lieferanten (Anmeldung bis zum 10. des Folgemonats). 0 mit Freistellungsbescheinigung oder unter der Freigrenze; passt nicht zum Betrag = neu berechnet',
        },
      },
      async defaults(record, ctx) {
        const day = today();
        const due = Math.abs(Number(record.amountDue ?? record.amountResidual ?? 0));
        const decision = await constructionTaxFor(ctx.tx, record as never, day);
        const p = payWithTax(due, decision.withhold);
        return { paidAt: day, amount: p.amount.toFixed(2), discount: '0', constructionTax: !!record.constructionTax, taxWithheld: p.tax.toFixed(2) };
      },
      async run(record, input, ctx) {
        const money = (v: unknown) => (v === null || v === undefined || String(v).trim() === '' ? null : Number(String(v).replace(',', '.')));
        const discount = money(input.discount) ?? 0;
        if (!Number.isFinite(discount)) throw new UserError('Skonto/Abzug ist keine Zahl', 400, { discount: 'Keine Zahl' });
        const day = String(input.paidAt);
        // fällig = offen ohne den laufenden Sicherheitseinbehalt
        const due = Math.abs(Number(record.amountDue ?? record.amountResidual ?? 0));
        const decision = await constructionTaxFor(ctx.tx, record as never, day);
        let amount = money(input.amount);
        let tax = record.constructionTax ? money(input.taxWithheld) : 0;
        if (amount !== null && !Number.isFinite(amount)) throw new UserError('Der Betrag ist keine Zahl', 400, { amount: 'Keine Zahl' });
        if (tax !== null && !Number.isFinite(tax)) throw new UserError('Die Bauabzugsteuer ist keine Zahl', 400, { taxWithheld: 'Keine Zahl' });
        if (amount === null) {
          const gross = Math.round((due - discount) * 100) / 100;
          if (gross <= 0 && Number(record.retentionHeld ?? 0) > 0) {
            throw new UserError(
              `Offen ist nur noch der Sicherheitseinbehalt (${eur(record.retentionHeld)}${record.retentionUntil ? ` bis ${String(record.retentionUntil).split('-').reverse().join('.')}` : ''}) – erst „Einbehalt freigeben“ oder den Betrag eintragen`,
              409,
              { amount: 'Nur Einbehalt offen' },
            );
          }
          if (tax === null) ({ amount, tax } = payWithTax(gross, decision.withhold));
          else amount = Math.round((gross - tax) * 100) / 100;
        } else if (tax === null) {
          tax = decision.withhold ? splitCash(amount).tax : 0;
        } else if (tax > 0 && Math.abs(tax - Math.round((amount + tax) * 15) / 100) > 0.01) {
          // Teilzahlung eingetragen, Steuer noch vom vollen Betrag: zur Zahlung passend neu rechnen
          tax = splitCash(amount).tax;
        }
        // Grenzen (höchstens offen, 15 %, Skonto kleiner als die Rechnung, nicht bei Gutschriften) prüft die Datenbank
        const { bill } = await addVendorPayment(ctx.tx, ctx.user, record.id as number, { date: day, amount, discount, taxWithheld: tax });
        if (record.constructionTax) {
          const why = tax > 0 ? `15 % Bauabzugsteuer einbehalten (${eur(tax)}): ${decision.reason}` : `ohne Steuerabzug gezahlt${decision.withhold ? ' – obwohl nach den Daten einzubehalten wäre' : ''}: ${decision.reason}`;
          await ctx.note(`Steuerabzug bei Bauleistungen: ${why}.${decision.warning ? `\n${decision.warning}` : ''}`);
        }
        const hint = [tax > 0 ? `Bauabzugsteuer ${eur(tax)} einbehalten` : '', record.constructionTax && !tax && decision.withhold ? 'Achtung: ohne Steuerabzug, obwohl keine Freistellung vorliegt' : '', decision.warning ?? '']
          .filter(Boolean)
          .join(' – ');
        const credit = Number(bill.amountTotal) < 0;
        let msg: string;
        if (bill.state !== 'paid') {
          const held = Number(bill.retentionHeld ?? 0);
          msg =
            held > 0 && Math.abs(Number(bill.amountDue)) < 0.005
              ? `Zahlung über ${eur(amount)} erfasst – offen nur noch der Sicherheitseinbehalt ${eur(held)}`
              : `Teilzahlung über ${eur(amount)} erfasst – offen noch ${eur(Math.abs(Number(bill.amountResidual)))}`;
        } else if (credit) msg = `Erstattung über ${eur(amount)} erfasst – ausgeglichen`;
        else msg = discount ? `Als bezahlt markiert – gezahlt ${eur(amount)}, Skonto ${eur(discount)}` : 'Als bezahlt markiert';
        return hint ? `${msg} – ${hint}` : msg;
      },
    },
    {
      key: 'unpay',
      label: 'Zahlungen zurücknehmen',
      visibleIf: { state: 'paid' },
      confirm: 'Alle Zahlungen zurücknehmen? Die Rechnung ist dann wieder offen. Schon an DATEV übergebene Zahlungen bitte einzeln an der Zahlung zurücknehmen (Rückbuchung).',
      async run(record, _input, ctx) {
        const pays = await ctx.tx.select().from(vendorBillPayments).where(eq(vendorBillPayments.billId, record.id as number)).orderBy(desc(vendorBillPayments.id));
        for (const p of pays) {
          if (await vendorPaymentExported(ctx.tx, p.id)) {
            throw new UserError(
              `Die Zahlung vom ${p.date.split('-').reverse().join('.')} wurde schon an DATEV übergeben – bitte unter „Zahlungen“ an der Zahlung „Zahlung zurücknehmen“ (Rückbuchung zum gewählten Tag)`,
              409,
            );
          }
        }
        for (const p of pays) await removeVendorPayment(ctx.tx, ctx.user, p.id);
        return pays.length === 1 ? 'Zahlung zurückgenommen – wieder offen' : `${pays.length} Zahlungen zurückgenommen – wieder offen`;
      },
    },
    {
      key: 'reset',
      label: 'Freigabe zurücknehmen',
      visibleIf: { state: 'approved' },
      confirm: 'Die Freigabe zurücknehmen? Die Rechnung geht zurück in die Prüfung.',
      async run(record, _input, ctx) {
        // Nach der DATEV-Übergabe nicht mehr: Kraken und Steuerbüro hätten sonst verschiedene Beträge (die Datenbank prüft das ebenso)
        const sent = await datevExportedAt(ctx.tx, 'vendor_bill', record.id as number);
        if (sent) {
          throw new UserError(
            `Schon am ${sent.at.toLocaleDateString('de-DE', { timeZone: 'Europe/Berlin' })} an DATEV übergeben (${sent.file ?? 'Export'}) – Korrekturen bitte als Gutschrift des Lieferanten (negative Eingangsrechnung) oder als weitere Rechnung erfassen`,
            409,
          );
        }
        await ctx.set({ state: 'draft' });
        await ctx.note(`Freigabe zurückgenommen von ${ctx.user.name}.`);
        return 'Zurück in Prüfung (noch nicht an DATEV übergeben)';
      },
    },
    {
      key: 'cancel',
      label: 'Stornieren',
      visibleIf: { state: 'draft' },
      input: { reason: { label: 'Grund', type: 'char', required: true, maxLength: 200, help: 'z. B. doppelt erfasst, Lieferant schickt Korrektur' } },
      async run(_record, input, ctx) {
        await ctx.set({ state: 'cancelled' });
        await ctx.note(`Storniert: ${input.reason}`);
        return 'Storniert';
      },
    },
    {
      key: 'restore',
      label: 'Wieder in Prüfung',
      visibleIf: { state: 'cancelled' },
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'draft' });
        return 'Wieder in Prüfung';
      },
    },
    ...retentionActions('vendor_bill'),
  ],
  listActions: [
    {
      key: 'datev',
      label: 'DATEV-Export',
      input: {
        from: { label: 'Rechnungsdatum von', type: 'date', required: true },
        to: { label: 'bis', type: 'date', required: true },
        includeExported: { label: 'Auch schon übergebene Belege', type: 'bool', help: 'Nur wenn die Datei verloren ging oder das Steuerbüro sie neu braucht – sonst entstehen doppelte Buchungen' },
      },
      defaults: () => {
        const n = new Date();
        const first = new Date(n.getFullYear(), n.getMonth() - 1, 1);
        const last = new Date(n.getFullYear(), n.getMonth(), 0);
        return { from: first.toLocaleDateString('sv-SE'), to: last.toLocaleDateString('sv-SE') };
      },
      async run(input, ctx) {
        if ((input.to as string) < (input.from as string)) throw new UserError('Das Enddatum liegt vor dem Anfang', 400, { to: 'Vor „von“' });
        const res = await datevExportBills(ctx.tx, ctx.user.companyId, input.from as string, input.to as string, { includeExported: !!input.includeExported, userId: ctx.user.id });
        return {
          message: [
            `${res.count} Buchungen aus ${res.documents} freigegebenen Eingangsrechnungen exportiert`,
            ...datevExportNotes(res),
            res.missingConsultant ? 'Hinweis: Berater- und Mandantennummer unter Einstellungen › Unternehmen eintragen' : '',
          ].filter(Boolean).join(' – '),
          file: { name: res.fileName, mimeType: 'text/csv', data: res.data },
        };
      },
    },
  ],
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('vendor_bill');
      data.state = 'draft';
      if (data.purchaseOrderId && !data.partnerId) {
        const [o] = await ctx.tx.select({ p: purchaseOrders.partnerId }).from(purchaseOrders).where(eq(purchaseOrders.id, data.purchaseOrderId as number));
        data.partnerId = o?.p;
      }
    },
    async afterCreate(record, ctx) {
      // mit Bestellung: Gelieferte gleich als Positionen vorschlagen
      if (record.purchaseOrderId) await linesFromOrder(ctx, record.id as number, record.purchaseOrderId as number);
    },
    beforeWrite(data, old) {
      if (data.state !== undefined && data.state !== old.state) throw new UserError('Der Status ändert sich über die Knöpfe', 400);
    },
  },
});

/** Zahlung an einen Lieferanten (auch Teilzahlung) – erfasst über „Zahlung erfassen“ an der Eingangsrechnung oder den Bankabgleich */
export const vendorBillPaymentModel = defineModel({
  name: 'vendor_bill_payment',
  label: 'Zahlung an Lieferanten',
  labelPlural: 'Zahlungen an Lieferanten',
  app: APP,
  icon: 'receipt',
  table: vendorBillPayments,
  displayField: 'date',
  order: '-date',
  companyField: 'companyId',
  hideInMenu: true,
  fields: {
    billId: { label: 'Eingangsrechnung', type: 'many2one', relation: 'vendor_bill', required: true, list: true, search: true },
    date: { label: 'Datum', type: 'date', required: true, list: true },
    amount: { label: 'Betrag', type: 'money', required: true, list: true, help: 'Bei Gutschriften des Lieferanten negativ (Erstattung)' },
    discount: { label: 'Skonto/Abzug', type: 'money', list: true },
    taxWithheld: { label: 'Bauabzugsteuer', type: 'money', list: true, help: 'Steuerabzug bei Bauleistungen (15 % der Gegenleistung) – gilt als gezahlt, geht an das Finanzamt des Lieferanten' },
    bankLineId: { label: 'Kontoumsatz', type: 'many2one', relation: 'bank_statement_line', readonly: true, list: true },
    note: { label: 'Bemerkung', type: 'char', maxLength: 300 },
    reversalOfId: { label: 'Rückbuchung zu', type: 'many2one', relation: 'vendor_bill_payment', readonly: true, list: true, help: 'Hebt diese Zahlung auf (nach der DATEV-Übergabe)' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  actions: [
    {
      key: 'remove',
      label: 'Zahlung zurücknehmen',
      permission: 'delete',
      confirm: 'Die Zahlung zurücknehmen? Die Eingangsrechnung ist danach wieder (teilweise) offen, ein zugeordneter Kontoumsatz wieder frei. War die Zahlung schon an DATEV übergeben, bleibt sie stehen und wird zum angegebenen Tag rückgebucht.',
      input: {
        date: { label: 'Rückbuchung am', type: 'date', help: 'Nur für Zahlungen, die schon an DATEV übergeben sind; sonst wird die Zahlung einfach gelöscht' },
      },
      defaults: () => ({ date: today() }),
      async run(record, input, ctx) {
        const date = typeof input.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.date) ? input.date : today();
        const r = await undoVendorPayment(ctx.tx, ctx.user, record.id as number, { date, note: 'Zahlung zurückgenommen' });
        return { message: r.mode === 'reversed' ? 'Zahlung rückgebucht – Gegenbuchung im nächsten DATEV-Zahlungsexport' : 'Zahlung zurückgenommen', open: { model: 'vendor_bill', id: r.payment.billId } };
      },
    },
  ],
});

export const vendorBillLineModel = defineModel({
  name: 'vendor_bill_line',
  label: 'Rechnungsposition',
  labelPlural: 'Rechnungspositionen',
  app: APP,
  icon: 'receipt',
  table: vendorBillLines,
  companyVia: 'billId',
  displayField: 'description',
  order: 'sequence',
  hideInMenu: true,
  fields: {
    billId: { label: 'Eingangsrechnung', type: 'many2one', relation: 'vendor_bill', required: true },
    purchaseLineId: { label: 'Bestellposition', type: 'many2one', relation: 'purchase_order_line' },
    productId: { label: 'Produkt', type: 'many2one', relation: 'product' },
    description: { label: 'Beschreibung', type: 'char', maxLength: 500, list: true, help: 'leer = aus Bestellposition bzw. Produkt' },
    quantity: { label: 'Menge', type: 'decimal', required: true, list: true },
    unitPrice: { label: 'Einzelpreis (netto)', type: 'money', list: true },
    taxRate: { label: 'USt', type: 'selection', options: TAX_RATES, list: true },
    subtotal: { label: 'Netto', type: 'money', readonly: true, list: true },
    account: { label: 'Aufwandskonto', type: 'char', maxLength: 10, list: true, help: 'leer = aus der Produktkategorie bzw. Wareneingang nach Steuersatz' },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', help: 'Nötig zum Weiterberechnen' },
    rebill: { label: 'An Kunden weiterberechnen', type: 'bool', list: true, help: 'Erscheint bei der nächsten Rechnung zum Auftrag des Projekts' },
    rebillMarkup: { label: 'Zuschlag (%)', type: 'decimal', showIf: { rebill: true }, help: 'leer = Vorgabe des Unternehmens' },
    rebillInvoiceId: { label: 'Weiterberechnet in', type: 'many2one', relation: 'invoice', readonly: true, list: true },
    sequence: { label: 'Reihenfolge', type: 'int', hidden: true },
  },
  hooks: {
    beforeCreate(data) {
      if (data.quantity === undefined) data.quantity = '1';
    },
  },
});

/** Bestellung: „Rechnung erfassen“ – legt die Eingangsrechnung mit allem Gelieferten an. */
export const createBillAction = {
  key: 'bill',
  label: 'Rechnung erfassen',
  visibleIf: { state: ['sent', 'received'] },
  // wer Eingangsrechnungen erfassen darf, braucht an der Bestellung nur Leserecht
  permission: 'read' as const,
  requires: 'vendor_bill.create',
  input: {
    vendorRef: { label: 'Rechnungsnummer des Lieferanten', type: 'char' as const, required: true, maxLength: 100 },
    invoiceDate: { label: 'Rechnungsdatum', type: 'date' as const, required: true },
  },
  defaults: () => ({ invoiceDate: new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' }) }),
  async run(record: Record<string, unknown>, input: Record<string, unknown>, ctx: HookContext & { note: (t: string) => Promise<void> }) {
    const number = await ctx.nextSequence('vendor_bill');
    const [b] = await ctx.tx
      .insert(vendorBills)
      .values({
        number,
        partnerId: record.partnerId as number,
        purchaseOrderId: record.id as number,
        vendorRef: String(input.vendorRef),
        invoiceDate: String(input.invoiceDate),
        companyId: (record.companyId as number) ?? ctx.user.companyId,
        createdBy: ctx.user.id,
        updatedBy: ctx.user.id,
      })
      .returning({ id: vendorBills.id });
    const n = await linesFromOrder(ctx, b.id, record.id as number);
    await ctx.note(`Eingangsrechnung ${number} (${String(input.vendorRef)}) erfasst.`);
    const [{ total }] = await ctx.tx.select({ total: sql<string>`amount_total` }).from(vendorBills).where(eq(vendorBills.id, b.id));
    return {
      message: n ? `${number} erfasst – ${n} Positionen, ${eur(total)} brutto. Bitte mit der Rechnung vergleichen und freigeben.` : `${number} erfasst – noch nichts geliefert, Positionen bitte von Hand eintragen`,
      open: { model: 'vendor_bill', id: b.id },
    };
  },
};

/* ───────────── Posteingang ───────────── */

export const inboxMessageModel = defineModel({
  name: 'inbox_message',
  label: 'E-Mail',
  labelPlural: 'Rechnungseingang (E-Mail)',
  app: APP,
  icon: 'folder',
  table: inboxMessages,
  displayField: 'subject',
  order: '-id',
  companyField: 'companyId',
  fields: {
    receivedAt: { label: 'Eingegangen', type: 'datetime', readonly: true, list: true },
    mailFrom: { label: 'Von', type: 'char', readonly: true, list: true, search: true },
    subject: { label: 'Betreff', type: 'char', readonly: true, list: true, search: true },
    mailTo: { label: 'An', type: 'char', readonly: true },
    state: {
      label: 'Status',
      type: 'selection',
      readonly: true,
      list: true,
      options: [
        ['new', 'Wird verarbeitet'],
        ['done', 'Verarbeitet'],
        ['ignored', 'Kein Beleg'],
        ['error', 'Fehler'],
      ],
    },
    note: { label: 'Ergebnis', type: 'text', readonly: true, list: true },
    size: { label: 'Größe (Byte)', type: 'int', readonly: true },
    billIds: { label: 'Eingangsrechnungen', type: 'one2many', relation: 'vendor_bill', inverse: 'inboxMessageId' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true },
  },
  actions: [
    {
      key: 'reprocess',
      label: 'Erneut verarbeiten',
      visibleIf: { state: ['error', 'ignored'] },
      async run(record) {
        // erst nach dem Ende dieser Aktion verarbeiten (die Aktion sperrt den Eintrag)
        setImmediate(() => void queueMessage(record.id as number));
        return 'Wird neu verarbeitet – das Ergebnis steht in wenigen Sekunden hier';
      },
    },
  ],
  hooks: {
    beforeCreate() {
      throw new UserError('E-Mails kommen über die Rechnungsadresse herein', 400);
    },
    beforeWrite() {
      throw new UserError('E-Mails bleiben unverändert (Aufbewahrung)', 400);
    },
  },
});
