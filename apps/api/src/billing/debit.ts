/**
 * Lastschrift-Läufe: fällige Rechnungen mit Zahlart Lastschrift einsammeln, pain.008-Datei erzeugen
 * und die Zahlungen zum Einzugstag verbuchen. Platzt eine einzelne Lastschrift, bucht der Bankabgleich die
 * Rücklastschrift (die Zahlung wird zurückgenommen). Lehnt die Bank die ganze Datei ab oder wird sie nie
 * eingereicht, storniert „Lauf stornieren“ alle Zahlungen des Laufs. Schon an DATEV übergebene Zahlungen werden in
 * beiden Fällen nicht gelöscht, sondern rückgebucht (payments.ts › reversePayment, Gegenbuchung im nächsten Export).
 *
 * Regeln der Banken: Einzugstag an einem TARGET2-Bankarbeitstag, Datei spätestens einen Bankarbeitstag vorher bei
 * der Bank (CORE); erster Einzug eines Mandats als FRST, danach RCUR; ein Mandat ohne Einzug seit 36 Monaten ist erloschen.
 *
 * Vorabankündigung (Pre-Notification): Die Rechnung kündigt den Einzug an. Zwischen Ankündigung und Einzugstag liegen
 * mindestens SEPA_PRENOTICE_DAYS Kalendertage (Standard 14 nach dem SEPA-Regelwerk; mit dem Kunden kürzer vereinbart, z. B. im
 * Mandat oder in den AGB, entsprechend kleiner einstellen). Angekündigt ist mit dem E-Mail-Versand der Rechnung; ohne E-Mail
 * zählt das Rechnungsdatum (Versand per Post) – solche Rechnungen nennt „Fällige einsammeln“ zur Kontrolle.
 */
import { and, eq, gt, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import type { Tx } from '../db/client';
import { attachments, companies, debitRunLines, debitRuns, invoicePayments, invoices, messages, partnerBanks, partners } from '../db/schema';
import { addPayment, undoPayment } from './payments';
import { buildPain008, validMandateRef } from './sepa';
import { addDays, earliestCollection, isTargetDay, mandateExpired, targetDayAfter } from './target';

type Run = typeof debitRuns.$inferSelect;

const num = (v: unknown) => Number(v ?? 0);
const de = (d: string) => d.split('-').reverse().join('.');
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });

/** Mindestabstand in Kalendertagen zwischen Vorabankündigung und Einzug (SEPA_PRENOTICE_DAYS, Standard 14, 0–60) */
export const prenoticeDays = (env: NodeJS.ProcessEnv = process.env) => {
  const n = Number(env.SEPA_PRENOTICE_DAYS ?? 14);
  return Number.isInteger(n) && n >= 0 && n <= 60 ? n : 14;
};

type Notice = { sentAt: Date | null; invoiceDate: string | null };

/** Tag der Vorabankündigung: E-Mail-Versand der Rechnung, sonst das Rechnungsdatum (Postversand) */
export const noticeDay = (inv: Notice) => (inv.sentAt ? inv.sentAt.toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' }) : inv.invoiceDate);

/** Warum der Einzug am Tag `executionDate` zu früh wäre; null = Vorlauf eingehalten */
export function prenoticeProblem(inv: Notice, executionDate: string, days = prenoticeDays()): string | null {
  const from = noticeDay(inv);
  if (!from) return 'ohne Rechnungsdatum keine Vorabankündigung';
  const earliest = addDays(from, days);
  if (executionDate >= earliest) return null;
  return `angekündigt am ${de(from)} ${inv.sentAt ? 'per E-Mail' : '(Rechnungsdatum)'}, Einzug frühestens am ${de(earliest)} (${days} Tage Vorlauf)`;
}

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
        // fällig ohne laufenden Sicherheitseinbehalt (der wird erst nach der Freigabe eingezogen)
        gt(invoices.amountDue, '0'),
        // Rechnung mit negativem Betrag (Guthaben): wir erstatten, es wird nichts eingezogen
        gt(invoices.amountTotal, '0'),
        eq(invoices.companyId, run.companyId),
        or(isNull(invoices.dueDate), lte(invoices.dueDate, run.executionDate)),
        sql`${invoices.id} NOT IN ${already}`,
      ),
    )
    .orderBy(invoices.number);
  const skipped: string[] = [];
  const unsent: string[] = [];
  let added = 0;
  for (const { inv, p } of due) {
    const early = prenoticeProblem(inv, run.executionDate);
    if (early) {
      skipped.push(`${inv.number} (${p.name}: ${early})`);
      continue;
    }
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
    if (p.mandateDate > run.executionDate) {
      skipped.push(`${inv.number} (${p.name}: Mandat erst am ${de(p.mandateDate)} unterschrieben, nach dem Einzugstag)`);
      continue;
    }
    if (mandateExpired(p.mandateLastUsed, p.mandateDate, run.executionDate)) {
      skipped.push(`${inv.number} (${p.name}: Mandat erloschen – 36 Monate ohne Einzug seit ${de(p.mandateLastUsed ?? p.mandateDate)}, bitte neues Mandat einholen)`);
      continue;
    }
    await tx.insert(debitRunLines).values({
      runId: run.id,
      invoiceId: inv.id,
      partnerId: p.id,
      amount: String(num(inv.amountDue)),
      mandateRef: p.mandateRef,
      mandateDate: p.mandateDate,
      iban: bank.iban,
      bic: bank.bic,
      accountHolder: bank.accountHolder || p.name,
      remittance: `Rechnung ${inv.number}${inv.customerRef ? `, ${inv.customerRef}` : ''}`,
      seqType: p.mandateLastUsed ? 'RCUR' : 'FRST',
      companyId: run.companyId,
      createdBy: user.id,
      updatedBy: user.id,
    });
    if (!inv.sentAt) unsent.push(inv.number!);
    added++;
  }
  return { added, skipped, unsent };
}

/** Datei erzeugen und alle Zeilen als Zahlung zum Einzugstag verbuchen */
export async function executeRun(tx: Tx, user: UserContext, run: Run) {
  if (run.state !== 'draft') throw new UserError('Der Lauf ist schon verbucht', 409);
  const [company] = await tx.select().from(companies).where(eq(companies.id, run.companyId));
  if (!company?.iban) throw new UserError('Dem Unternehmen fehlt die IBAN (Einstellungen › Unternehmen)', 400);
  if (!company.creditorId) {
    throw new UserError('Dem Unternehmen fehlt die Gläubiger-ID für Lastschriften (Einstellungen › Unternehmen). Sie wird bei der Bundesbank beantragt.', 400);
  }
  if (!isTargetDay(run.executionDate)) {
    throw new UserError(`Der ${de(run.executionDate)} ist kein Bankarbeitstag – nächster: ${de(targetDayAfter(run.executionDate, 0))}`, 400, { executionDate: 'Kein Bankarbeitstag' });
  }
  const earliest = earliestCollection(today());
  if (run.executionDate < earliest) {
    throw new UserError(
      `Die Bank braucht die Datei mindestens einen Bankarbeitstag vor dem Einzug – bitte den Einzugstag auf den ${de(earliest)} oder später setzen`,
      400,
      { executionDate: `Frühestens ${de(earliest)}` },
    );
  }
  const lines = await tx.select().from(debitRunLines).where(eq(debitRunLines.runId, run.id)).orderBy(debitRunLines.id);
  if (!lines.length) throw new UserError('Der Lauf hat keine Zeilen – erst „Fällige einsammeln“', 400);
  // Erst-/Folgelastschrift nach dem Stand beim Verbuchen (ein anderer Lauf kann das Mandat inzwischen genutzt haben)
  const used = new Map(
    (await tx.select({ id: partners.id, ref: partners.mandateRef, last: partners.mandateLastUsed }).from(partners).where(inArray(partners.id, [...new Set(lines.map((l) => l.partnerId))]))).map((p) => [p.id, p]),
  );
  for (const l of lines) {
    const p = used.get(l.partnerId);
    const seq = p?.last && p.ref === l.mandateRef ? 'RCUR' : 'FRST';
    if (seq !== l.seqType) {
      await tx.update(debitRunLines).set({ seqType: seq, updatedAt: new Date() }).where(eq(debitRunLines.id, l.id));
      l.seqType = seq;
    }
  }

  // Beträge auffrischen: Zwischenzahlungen verkleinern den Einzug, ausgeglichene Rechnungen fliegen raus
  const invs = await tx.select().from(invoices).where(inArray(invoices.id, lines.map((l) => l.invoiceId)));
  const open = new Map(invs.map((i) => [i.id, num(i.amountDue)]));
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
  // Vorabankündigung noch einmal prüfen: der Einzugstag kann nach dem Einsammeln geändert worden sein
  const early = keep
    .map((l) => {
      const inv = invs.find((i) => i.id === l.invoiceId)!;
      const why = prenoticeProblem(inv, run.executionDate);
      return why ? `${inv.number}: ${why}` : null;
    })
    .filter(Boolean);
  if (early.length) {
    throw new UserError(`Vorabankündigung zu kurz – Einzugstag später setzen oder die Zeilen entfernen: ${early.join('; ')}`, 409, { executionDate: 'Zu früh' });
  }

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
      seqType: l.seqType === 'FRST' ? 'FRST' : 'RCUR',
    })),
  });
  const data = Buffer.from(xml, 'utf8');
  const fileName = `Lastschrift_${run.number}_${run.executionDate}.xml`;
  const [file] = await tx
    .insert(attachments)
    .values({ model: 'debit_run', recordId: run.id, name: fileName, mimeType: 'application/xml', size: data.length, purpose: 'sepa', data, createdBy: user.id })
    .returning({ id: attachments.id });

  for (const l of keep) {
    await addPayment(tx, user, l.invoiceId, { date: run.executionDate, amount: num(l.amount), note: `Lastschrift ${run.number}`, debitRunLineId: l.id });
  }
  // Mandate gelten ab jetzt als genutzt (nächster Einzug RCUR, 36-Monats-Frist beginnt neu)
  for (const pid of new Set(keep.map((l) => l.partnerId))) {
    await tx.update(partners).set({ mandateLastUsed: run.executionDate }).where(eq(partners.id, pid));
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

/**
 * Verbuchten Lauf stornieren (Bank hat die Datei abgelehnt, sie wurde nie eingereicht …): alle Zahlungen „Lastschrift LL-…“
 * werden zurückgenommen, die Rechnungen sind wieder offen und kommen in den nächsten Lauf. Schon an DATEV übergebene Zahlungen
 * werden rückgebucht (Gegenbuchung im nächsten Zahlungsexport); einzeln zurückgebuchte (Rücklastschrift) werden übersprungen.
 */
export async function cancelRun(tx: Tx, user: UserContext, run: Run, reason: string) {
  if (run.state !== 'done') throw new UserError(run.state === 'cancelled' ? 'Der Lauf ist schon storniert' : 'Nur verbuchte Läufe werden storniert – einen Entwurf einfach löschen', 409);
  const lines = await tx.select().from(debitRunLines).where(eq(debitRunLines.runId, run.id));
  // laut Kontoauszug schon gutgeschrieben: dann hat die Bank die Datei ausgeführt – Rückläufer bucht der Bankabgleich
  const [credited] = lines.length
    ? await tx
        .select({ id: invoicePayments.id })
        .from(invoicePayments)
        .where(and(inArray(invoicePayments.debitRunLineId, lines.map((l) => l.id)), isNotNull(invoicePayments.bankLineId), isNull(invoicePayments.reversalOfId)))
        .limit(1)
    : [];
  if (credited) {
    throw new UserError('Laut Kontoauszug ist der Einzug schon gutgeschrieben – der Lauf lässt sich nicht stornieren. Geplatzte Lastschriften bucht der Bankabgleich (Rücklastschrift).', 409);
  }
  let removed = 0;
  for (const l of lines) {
    const pays = await tx
      .select({ id: invoicePayments.id })
      .from(invoicePayments)
      .where(
        and(
          eq(invoicePayments.debitRunLineId, l.id),
          isNull(invoicePayments.reversalOfId),
          sql`NOT EXISTS (SELECT 1 FROM invoice_payments rv WHERE rv.reversal_of_id = ${invoicePayments.id})`,
        ),
      );
    for (const p of pays) {
      await undoPayment(tx, user, p.id, { date: today(), note: `Storno Lastschrift-Lauf ${run.number}` });
      removed++;
    }
    await tx.insert(messages).values({ model: 'invoice', recordId: l.invoiceId, body: `Lastschrift-Lauf ${run.number} storniert (${reason}) – die Rechnung ist wieder offen.`, createdBy: user.id });
  }
  await tx.update(debitRuns).set({ state: 'cancelled', cancelReason: reason.slice(0, 300), updatedAt: new Date(), updatedBy: user.id }).where(eq(debitRuns.id, run.id));
  // „zuletzt genutzt“ auf den letzten verbleibenden Einzug zurücksetzen (sonst falsches RCUR bzw. falsche 36-Monats-Frist)
  for (const pid of new Set(lines.map((l) => l.partnerId))) {
    await tx.execute(sql`
      UPDATE partners p SET mandate_last_used = (
        SELECT max(r.execution_date) FROM debit_run_lines l JOIN debit_runs r ON r.id = l.run_id
        WHERE l.partner_id = p.id AND l.mandate_ref = p.mandate_ref AND r.state = 'done')
      WHERE p.id = ${pid}`);
  }
  await tx.insert(messages).values({ model: 'debit_run', recordId: run.id, body: `Storniert: ${reason}. ${removed} Zahlung(en) zurückgenommen.`, createdBy: user.id });
  return { removed, count: lines.length };
}
