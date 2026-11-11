/**
 * Lastschrift-Läufe: fällige Rechnungen mit Zahlart Lastschrift einsammeln, pain.008-Datei erzeugen
 * und die Zahlungen zum Einzugstag verbuchen. Platzt eine Lastschrift, wird die Zahlung an der
 * Rechnung einfach wieder entfernt (wie jede andere Zahlung).
 */
import { and, eq, gt, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import type { Tx } from '../db/client';
import { attachments, companies, debitRunLines, debitRuns, invoices, messages, partnerBanks, partners } from '../db/schema';
import { addPayment } from './payments';
import { buildPain008, validMandateRef } from './sepa';

type Run = typeof debitRuns.$inferSelect;

const num = (v: unknown) => Number(v ?? 0);
const de = (d: string) => d.split('-').reverse().join('.');

/** fällige Lastschrift-Rechnungen in den Lauf übernehmen; meldet, was übersprungen wurde und warum */
export async function collectDue(tx: Tx, user: UserContext, run: Run) {
  if (run.state !== 'draft') throw new UserError('Der Lauf ist schon verbucht', 409);
  const already = tx
    .select({ id: debitRunLines.invoiceId })
    .from(debitRunLines)
    .innerJoin(debitRuns, eq(debitRuns.id, debitRunLines.runId))
    .where(eq(debitRuns.state, 'draft'));
  const due = await tx
    .select({ inv: invoices, p: partners })
    .from(invoices)
    .innerJoin(partners, eq(partners.id, invoices.partnerId))
    .where(
      and(
        eq(invoices.state, 'posted'),
        eq(invoices.kind, 'invoice'),
        eq(invoices.paymentMethod, 'debit'),
        eq(invoices.active, true),
        gt(invoices.amountResidual, '0'),
        eq(invoices.companyId, run.companyId),
        or(isNull(invoices.dueDate), lte(invoices.dueDate, run.executionDate)),
        sql`${invoices.id} NOT IN ${already}`,
      ),
    )
    .orderBy(invoices.number);
  const skipped: string[] = [];
  let added = 0;
  for (const { inv, p } of due) {
    const [bank] = await tx
      .select()
      .from(partnerBanks)
      .where(and(eq(partnerBanks.partnerId, p.id), p.mandateBankId ? eq(partnerBanks.id, p.mandateBankId) : eq(partnerBanks.active, true)))
      .orderBy(partnerBanks.id)
      .limit(1);
    if (!p.mandateRef || !p.mandateDate || !bank) {
      skipped.push(`${inv.number} (${p.name}: Mandat oder Bankkonto fehlt)`);
      continue;
    }
    if (!validMandateRef(p.mandateRef)) {
      skipped.push(`${inv.number} (${p.name}: Mandatsreferenz mit unerlaubten Zeichen)`);
      continue;
    }
    await tx.insert(debitRunLines).values({
      runId: run.id,
      invoiceId: inv.id,
      partnerId: p.id,
      amount: String(num(inv.amountResidual)),
      mandateRef: p.mandateRef,
      mandateDate: p.mandateDate,
      iban: bank.iban,
      bic: bank.bic,
      accountHolder: bank.accountHolder || p.name,
      remittance: `Rechnung ${inv.number}${inv.customerRef ? `, ${inv.customerRef}` : ''}`,
      companyId: run.companyId,
      createdBy: user.id,
      updatedBy: user.id,
    });
    added++;
  }
  return { added, skipped };
}

/** Datei erzeugen und alle Zeilen als Zahlung zum Einzugstag verbuchen */
export async function executeRun(tx: Tx, user: UserContext, run: Run) {
  if (run.state !== 'draft') throw new UserError('Der Lauf ist schon verbucht', 409);
  const [company] = await tx.select().from(companies).where(eq(companies.id, run.companyId));
  if (!company?.iban) throw new UserError('Dem Unternehmen fehlt die IBAN (Einstellungen › Unternehmen)', 400);
  if (!company.creditorId) {
    throw new UserError('Dem Unternehmen fehlt die Gläubiger-ID für Lastschriften (Einstellungen › Unternehmen). Sie wird bei der Bundesbank beantragt.', 400);
  }
  const lines = await tx.select().from(debitRunLines).where(eq(debitRunLines.runId, run.id)).orderBy(debitRunLines.id);
  if (!lines.length) throw new UserError('Der Lauf hat keine Zeilen – erst „Fällige einsammeln“', 400);

  // Beträge auffrischen: Zwischenzahlungen verkleinern den Einzug, ausgeglichene Rechnungen fliegen raus
  const invs = await tx.select().from(invoices).where(inArray(invoices.id, lines.map((l) => l.invoiceId)));
  const open = new Map(invs.map((i) => [i.id, num(i.amountResidual)]));
  const keep = [];
  for (const l of lines) {
    const residual = open.get(l.invoiceId) ?? 0;
    if (residual <= 0) {
      await tx.delete(debitRunLines).where(eq(debitRunLines.id, l.id));
      continue;
    }
    if (residual !== num(l.amount)) await tx.update(debitRunLines).set({ amount: String(residual), updatedAt: new Date() }).where(eq(debitRunLines.id, l.id));
    keep.push({ ...l, amount: String(residual) });
  }
  if (!keep.length) throw new UserError('Alle Rechnungen des Laufs sind inzwischen ausgeglichen', 400);

  const xml = buildPain008({
    creditor: { name: company.name, iban: company.iban, bic: company.bic, creditorId: company.creditorId },
    executionDate: run.executionDate,
    messageId: run.number,
    transactions: keep.map((l) => ({
      endToEndId: `${run.number}-${l.id}`,
      amount: num(l.amount),
      mandateRef: l.mandateRef,
      mandateDate: l.mandateDate,
      debtorName: l.accountHolder,
      iban: l.iban,
      bic: l.bic,
      remittance: l.remittance,
    })),
  });
  const data = Buffer.from(xml, 'utf8');
  const fileName = `Lastschrift_${run.number}_${run.executionDate}.xml`;
  const [file] = await tx
    .insert(attachments)
    .values({ model: 'debit_run', recordId: run.id, name: fileName, mimeType: 'application/xml', size: data.length, purpose: 'sepa', data, createdBy: user.id })
    .returning({ id: attachments.id });

  for (const l of keep) {
    await addPayment(tx, user, l.invoiceId, { date: run.executionDate, amount: num(l.amount), note: `Lastschrift ${run.number}` });
  }
  const total = keep.reduce((a, l) => a + num(l.amount), 0);
  await tx
    .update(debitRuns)
    .set({ state: 'done', fileId: file.id, amountTotal: String(total), lineCount: keep.length, updatedAt: new Date(), updatedBy: user.id })
    .where(eq(debitRuns.id, run.id));
  await tx.insert(messages).values({
    model: 'debit_run',
    recordId: run.id,
    body: `Verbucht: ${keep.length} Einzug/Einzüge über ${total.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' })} zum ${de(run.executionDate)}; Datei ${fileName} erzeugt. Bei der Bank einreichen.`,
    createdBy: user.id,
  });
  return { fileName, fileId: file.id, count: keep.length, total };
}
