/**
 * Zahlungsläufe (SEPA-Überweisung): fällige, freigegebene Eingangsrechnungen einsammeln, pain.001-Datei erzeugen und die
 * Zahlungen an die Lieferanten zum Ausführungstag verbuchen – das Gegenstück zum Lastschrift-Lauf (debit.ts).
 *
 * Einsammeln: Rechnungen, die bis „fällig bis“ fällig werden (Standard: eine Woche nach dem Ausführungstag, also bis zum nächsten
 * Lauf), und Rechnungen, deren Skontofrist bis dahin abläuft – Skonto wird genutzt, solange es am Ausführungstag noch gilt.
 * Skonto nach den Konditionen am Lieferanten (Kontakt › Verkauf & Einkauf: Skonto-Tage und -Prozent ab Rechnungsdatum), nur vor
 * der ersten Zahlung. Übersprungen (mit Grund): Lieferant ohne Bankkonto oder mit ungültiger IBAN. Gutschriften des Lieferanten
 * zahlt kein Lauf – sie erstattet der Lieferant bzw. sie werden im Bankabgleich verrechnet.
 *
 * Sicherheitseinbehalt: überwiesen wird nur, was ohne Einbehalt offen ist (amount_due); der Einbehalt kommt nach der Freigabe dran.
 * Bauleistungen ohne Freistellung (construction-tax.ts): 85 % werden überwiesen, 15 % als Bauabzugsteuer einbehalten.
 *
 * Verbuchen legt je Zeile eine Zahlung „Überweisung UL-…“ an (mit Skonto), die Rechnung ist damit bezahlt. Der Kontoumsatz belegt
 * die Zahlung später nur (Bankabgleich: End-to-End-ID, Sammelbuchung des Laufs oder IBAN und Betrag). Lehnt die Bank die Datei ab oder
 * wird sie nie eingereicht, storniert „Lauf stornieren“ alle Zahlungen; schon an DATEV übergebene werden rückgebucht.
 */
import { and, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import type { Tx } from '../db/client';
import { attachments, companies, messages, partnerBanks, partners, paymentRunLines, paymentRuns, vendorBillPayments, vendorBills } from '../db/schema';
import { isValidIban } from '../models/iban';
import { buildPain001 } from './sepa';
import { addDays, isTargetDay, targetDayAfter } from './target';
import { addVendorPayment, undoVendorPayment } from './vendor-payments';
import { constructionTaxFor, payWithTax } from './construction-tax';

type Run = typeof paymentRuns.$inferSelect;
type Bill = typeof vendorBills.$inferSelect;
type Partner = Pick<typeof partners.$inferSelect, 'skontoDays' | 'skontoPercent'>;

const num = (v: unknown) => Number(v ?? 0);
const r2 = (n: number) => Math.round(n * 100) / 100;
const de = (d: string) => d.split('-').reverse().join('.');
const eur = (n: number) => n.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });

/** Vorschlag für einen neuen Lauf: nächster Bankarbeitstag, eingesammelt wird bis eine Woche danach */
export const defaultExecutionDate = () => targetDayAfter(today(), 1);
export const defaultDueUntil = (executionDate: string) => addDays(executionDate, 7);

/**
 * Skonto bei Zahlung am Tag `on`: Frist und Betrag nach den Konditionen des Lieferanten (ab Rechnungsdatum), nur solange
 * noch nichts gezahlt ist. null = kein Skonto vereinbart oder schon gezahlt; `ok` = am Tag `on` noch innerhalb der Frist.
 */
export function skontoFor(b: Pick<Bill, 'invoiceDate' | 'amountTotal' | 'amountResidual' | 'amountPaid' | 'discount'> & { amountDue?: string | null }, p: Partner | null, on: string) {
  const pct = num(p?.skontoPercent);
  if (!p || !(pct > 0) || p.skontoDays == null || !b.invoiceDate) return null;
  if (num(b.amountTotal) <= 0 || num(b.amountPaid) !== 0 || num(b.discount) !== 0) return null;
  const until = addDays(b.invoiceDate, p.skontoDays);
  // Skonto auf das, was jetzt gezahlt wird – ein Sicherheitseinbehalt bleibt außen vor
  return { until, percent: pct, amount: r2((num(b.amountDue ?? b.amountResidual) * pct) / 100), ok: on <= until };
}

const money = (n: number) => n.toFixed(2).replace('.', ',');
const remittanceOf = (b: Bill, discount: number, tax = 0) =>
  `Rechnung ${b.vendorRef ?? b.number}${b.invoiceDate ? ` vom ${de(b.invoiceDate)}` : ''}${discount > 0 ? `, abzgl. ${money(discount)} EUR Skonto` : ''}` +
  `${num(b.retentionHeld) > 0 ? `, abzgl. Sicherheitseinbehalt ${money(num(b.retentionHeld))} EUR` : ''}${tax > 0 ? `, abzgl. Bauabzugsteuer ${money(tax)} EUR` : ''}`;

/** Überweisung für eine Rechnung am Ausführungstag: offen ohne Einbehalt, Skonto, Steuerabzug */
async function transferFor(tx: Tx, b: Bill, p: Partner | null, on: string) {
  const sk = skontoFor(b, p, on);
  const discount = sk?.ok ? sk.amount : 0;
  const tax = await constructionTaxFor(tx, b, on);
  const { amount, tax: withheld } = payWithTax(r2(num(b.amountDue) - discount), tax.withhold);
  return { sk, discount, amount, tax: withheld, decision: tax };
}

/** fällige Eingangsrechnungen in den Lauf übernehmen; meldet, was übersprungen wurde und warum */
export async function collectDue(tx: Tx, user: UserContext, run: Run) {
  if (run.state !== 'draft') throw new UserError('Der Lauf ist schon verbucht', 409);
  // in einem offenen Lauf (auch diesem) schon enthalten
  const already = tx
    .select({ id: paymentRunLines.billId })
    .from(paymentRunLines)
    .innerJoin(paymentRuns, eq(paymentRuns.id, paymentRunLines.runId))
    .where(eq(paymentRuns.state, 'draft'));
  const open = await tx
    .select({ b: vendorBills, p: partners })
    .from(vendorBills)
    .innerJoin(partners, eq(partners.id, vendorBills.partnerId))
    .where(
      and(
        eq(vendorBills.state, 'approved'),
        eq(vendorBills.active, true),
        // ohne Sicherheitseinbehalt noch offen
        gt(vendorBills.amountDue, '0'),
        // Gutschrift des Lieferanten: wir bekommen Geld, es wird nichts überwiesen
        gt(vendorBills.amountTotal, '0'),
        eq(vendorBills.companyId, run.companyId),
        sql`${vendorBills.id} NOT IN ${already}`,
      ),
    )
    .orderBy(vendorBills.dueDate, vendorBills.number);
  const skipped: string[] = [];
  let added = 0;
  let total = 0;
  let skonto = 0;
  let taxTotal = 0;
  const hints: string[] = [];
  for (const { b, p } of open) {
    const sk = skontoFor(b, p, run.executionDate);
    // ein freigegebener Einbehalt ist sofort dran, sonst die Fälligkeit der Rechnung
    const due = num(b.retentionAmount) > 0 && b.retentionReleasedOn && num(b.amountDue) <= num(b.retentionAmount) ? b.retentionReleasedOn : (b.dueDate ?? b.invoiceDate ?? run.executionDate);
    // fällig bis zum nächsten Lauf, oder das Skonto ginge bis dahin verloren
    if (!(due <= run.dueUntil || (sk?.ok && sk.until <= run.dueUntil))) continue;
    const label = `${b.number}${b.vendorRef ? ` (${b.vendorRef})` : ''}`;
    const [bank] = await tx
      .select()
      .from(partnerBanks)
      .where(and(eq(partnerBanks.partnerId, p.id), eq(partnerBanks.active, true)))
      .orderBy(partnerBanks.id)
      .limit(1);
    if (!bank) {
      skipped.push(`${label} (${p.name}: kein Bankkonto beim Lieferanten)`);
      continue;
    }
    if (!isValidIban(bank.iban)) {
      skipped.push(`${label} (${p.name}: IBAN ${bank.iban} ist ungültig)`);
      continue;
    }
    const t = await transferFor(tx, b, p, run.executionDate);
    const { discount, amount } = t;
    if (t.decision.warning) hints.push(`${label}: ${t.decision.warning}`);
    await tx.insert(paymentRunLines).values({
      runId: run.id,
      billId: b.id,
      partnerId: p.id,
      amount: String(amount),
      discount: String(discount),
      taxWithheld: String(t.tax),
      iban: bank.iban,
      bic: bank.bic,
      accountHolder: (bank.accountHolder || p.name).slice(0, 70),
      remittance: remittanceOf(b, discount, t.tax).slice(0, 140),
      companyId: run.companyId,
      createdBy: user.id,
      updatedBy: user.id,
    });
    added++;
    total += amount;
    skonto += discount;
    taxTotal += t.tax;
  }
  return { added, skipped, total: r2(total), skonto: r2(skonto), tax: r2(taxTotal), hints };
}

/** Datei erzeugen und alle Zeilen als Zahlung zum Ausführungstag verbuchen */
export async function executeRun(tx: Tx, user: UserContext, run: Run) {
  if (run.state !== 'draft') throw new UserError('Der Lauf ist schon verbucht', 409);
  const [company] = await tx.select().from(companies).where(eq(companies.id, run.companyId));
  if (!company?.iban) throw new UserError('Dem Unternehmen fehlt die IBAN (Einstellungen › Unternehmen)', 400);
  if (!isTargetDay(run.executionDate)) {
    throw new UserError(`Der ${de(run.executionDate)} ist kein Bankarbeitstag – nächster: ${de(targetDayAfter(run.executionDate, 0))}`, 400, { executionDate: 'Kein Bankarbeitstag' });
  }
  if (run.executionDate < today()) {
    throw new UserError(`Der Ausführungstag ${de(run.executionDate)} ist vorbei – bitte einen neuen wählen`, 400, { executionDate: 'Vorbei' });
  }
  const lines = await tx.select().from(paymentRunLines).where(eq(paymentRunLines.runId, run.id)).orderBy(paymentRunLines.id);
  if (!lines.length) throw new UserError('Der Lauf hat keine Überweisungen – erst „Fällige einsammeln“', 400);

  // Beträge auffrischen: Zahlungen zwischendurch verkleinern die Überweisung (ohne Skonto), Bezahltes und Zurückgenommenes fliegt raus
  const rows = await tx
    .select({ b: vendorBills, p: { skontoDays: partners.skontoDays, skontoPercent: partners.skontoPercent } })
    .from(vendorBills)
    .leftJoin(partners, eq(partners.id, vendorBills.partnerId))
    .where(inArray(vendorBills.id, lines.map((l) => l.billId)));
  const bills = new Map(rows.map((r) => [r.b.id, r]));
  const keep: (typeof lines)[number][] = [];
  const dropped: string[] = [];
  for (const l of lines) {
    const r = bills.get(l.billId)!;
    if (r.b.state !== 'approved' || num(r.b.amountDue) <= 0) {
      dropped.push(r.b.number ?? `#${r.b.id}`);
      await tx.delete(paymentRunLines).where(eq(paymentRunLines.id, l.id));
      continue;
    }
    const { discount, amount, tax } = await transferFor(tx, r.b, r.p, run.executionDate);
    const remittance = remittanceOf(r.b, discount, tax).slice(0, 140);
    if (amount !== num(l.amount) || discount !== num(l.discount) || tax !== num(l.taxWithheld)) {
      await tx
        .update(paymentRunLines)
        .set({ amount: String(amount), discount: String(discount), taxWithheld: String(tax), remittance, updatedAt: new Date(), updatedBy: user.id })
        .where(eq(paymentRunLines.id, l.id));
    }
    keep.push({ ...l, amount: String(amount), discount: String(discount), taxWithheld: String(tax), remittance });
  }
  if (!keep.length) throw new UserError('Alle Rechnungen des Laufs sind inzwischen bezahlt oder nicht mehr freigegeben', 400);

  const xml = buildPain001({
    debtor: { name: company.name, iban: company.iban, bic: company.bic },
    executionDate: run.executionDate,
    messageId: run.number,
    transactions: keep.map((l) => ({
      endToEndId: `${run.number}-${l.id}`,
      amount: num(l.amount),
      creditorName: l.accountHolder,
      iban: l.iban,
      bic: l.bic,
      remittance: l.remittance,
    })),
  });
  const data = Buffer.from(xml, 'utf8');
  const fileName = `Ueberweisung_${run.number}_${run.executionDate}.xml`;
  const [file] = await tx
    .insert(attachments)
    .values({ model: 'payment_run', recordId: run.id, name: fileName, mimeType: 'application/xml', size: data.length, purpose: 'sepa', data, createdBy: user.id })
    .returning({ id: attachments.id });

  for (const l of keep) {
    await addVendorPayment(tx, user, l.billId, { date: run.executionDate, amount: num(l.amount), discount: num(l.discount), taxWithheld: num(l.taxWithheld), note: `Überweisung ${run.number}`, paymentRunLineId: l.id });
  }
  const total = r2(keep.reduce((a, l) => a + num(l.amount), 0));
  const skonto = r2(keep.reduce((a, l) => a + num(l.discount), 0));
  const taxTotal = r2(keep.reduce((a, l) => a + num(l.taxWithheld), 0));
  await tx
    .update(paymentRuns)
    .set({ state: 'done', fileId: file.id, amountTotal: String(total), discountTotal: String(skonto), taxTotal: String(taxTotal), lineCount: keep.length, updatedAt: new Date(), updatedBy: user.id })
    .where(eq(paymentRuns.id, run.id));
  await tx.insert(messages).values({
    model: 'payment_run',
    recordId: run.id,
    body:
      `Verbucht: ${keep.length} Überweisung(en) über ${eur(total)} zum ${de(run.executionDate)}${skonto ? `, Skonto genutzt ${eur(skonto)}` : ''}` +
      `${taxTotal ? `, Bauabzugsteuer einbehalten ${eur(taxTotal)} (anmelden und abführen bis zum 10. des Folgemonats)` : ''}; Datei ${fileName} erzeugt. Bei der Bank einreichen.` +
      (dropped.length ? ` Inzwischen bezahlt oder nicht mehr freigegeben, daher entfernt: ${dropped.join(', ')}.` : ''),
    createdBy: user.id,
  });
  return { fileName, fileId: file.id, count: keep.length, total, skonto, tax: taxTotal, dropped };
}

/**
 * Verbuchten Lauf stornieren (Bank hat die Datei abgelehnt, sie wurde nie eingereicht …): alle Zahlungen „Überweisung UL-…“
 * werden zurückgenommen, die Rechnungen sind wieder offen und kommen in den nächsten Lauf. Schon an DATEV übergebene Zahlungen
 * werden rückgebucht (Gegenbuchung im nächsten Zahlungsexport). Hat der Kontoauszug eine Überweisung schon belegt, hat die Bank
 * die Datei ausgeführt – dann kein Storno; eine einzelne zurückgekommene Überweisung nimmt man an der Zahlung zurück.
 */
export async function cancelRun(tx: Tx, user: UserContext, run: Run, reason: string) {
  if (run.state !== 'done') throw new UserError(run.state === 'cancelled' ? 'Der Lauf ist schon storniert' : 'Nur verbuchte Läufe werden storniert – einen Entwurf einfach löschen', 409);
  const lines = await tx.select().from(paymentRunLines).where(eq(paymentRunLines.runId, run.id));
  const pays = lines.length
    ? await tx
        .select({ id: vendorBillPayments.id, billId: vendorBillPayments.billId, bankLineId: vendorBillPayments.bankLineId })
        .from(vendorBillPayments)
        .where(
          and(
            inArray(vendorBillPayments.paymentRunLineId, lines.map((l) => l.id)),
            isNull(vendorBillPayments.reversalOfId),
            sql`NOT EXISTS (SELECT 1 FROM vendor_bill_payments rv WHERE rv.reversal_of_id = ${vendorBillPayments.id})`,
          ),
        )
    : [];
  if (pays.some((p) => p.bankLineId)) {
    throw new UserError(
      'Laut Kontoauszug ist schon überwiesen – der Lauf lässt sich nicht stornieren. Eine zurückgekommene Überweisung bitte an der Zahlung der Eingangsrechnung zurücknehmen.',
      409,
    );
  }
  for (const p of pays) await undoVendorPayment(tx, user, p.id, { date: today(), note: `Storno Zahlungslauf ${run.number}` });
  for (const billId of new Set(lines.map((l) => l.billId))) {
    await tx.insert(messages).values({ model: 'vendor_bill', recordId: billId, body: `Zahlungslauf ${run.number} storniert (${reason}) – die Rechnung ist wieder offen.`, createdBy: user.id });
  }
  await tx.update(paymentRuns).set({ state: 'cancelled', cancelReason: reason.slice(0, 300), updatedAt: new Date(), updatedBy: user.id }).where(eq(paymentRuns.id, run.id));
  await tx.insert(messages).values({ model: 'payment_run', recordId: run.id, body: `Storniert: ${reason}. ${pays.length} Zahlung(en) zurückgenommen.`, createdBy: user.id });
  return { removed: pays.length, count: lines.length };
}
