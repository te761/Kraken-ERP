/**
 * Zahlungen an Lieferanten (auch Teilzahlungen) – wie Zahlungen von Kunden (payments.ts).
 * Was gezahlt und offen ist, ob die Eingangsrechnung „bezahlt“ ist und wann, rechnet die Datenbank
 * (drizzle/0153_vendor_bill_payments.sql). Vorzeichen: wie die Eingangsrechnung (Gutschrift des Lieferanten negativ);
 * Eingaben in der Oberfläche sind immer positiv und werden hier umgerechnet.
 */
import { eq, sql } from 'drizzle-orm';
import type { Tx } from '../db/client';
import { messages, vendorBillPayments, vendorBills } from '../db/schema';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';

const r2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => Number(v ?? 0);
const eur = (n: number) => n.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
const dmy = (iso: string) => iso.split('-').reverse().join('.');

export interface VendorPaymentInput {
  date: string;
  /** gezahlt bzw. erstattet (Betrag, immer positiv) */
  amount: number;
  /** Skonto/Abzug (nur bei Rechnungen, nicht bei Gutschriften) */
  discount?: number;
  /** Steuerabzug bei Bauleistungen (15 % der Gegenleistung, geht an das Finanzamt des Lieferanten) */
  taxWithheld?: number;
  bankLineId?: number | null;
  note?: string | null;
  /** Überweisung aus einem Zahlungslauf */
  paymentRunLineId?: number | null;
}

/** Zahlung zur Eingangsrechnung erfassen; liefert Zahlung und Rechnung danach. Grenzen (offen, Skonto, Kontoumsatz) prüft die Datenbank. */
export async function addVendorPayment(tx: Tx, user: UserContext, billId: number, p: VendorPaymentInput) {
  const [bill] = await tx.select().from(vendorBills).where(eq(vendorBills.id, billId));
  if (!bill) throw new UserError('Eingangsrechnung nicht gefunden', 404);
  if (p.amount < 0) throw new UserError('Bitte den Betrag ohne Vorzeichen eintragen', 400, { amount: 'Negativ' });
  if ((p.discount ?? 0) < 0) throw new UserError('Skonto/Abzug kann nicht negativ sein', 400, { discount: 'Negativ' });
  if ((p.taxWithheld ?? 0) < 0) throw new UserError('Der Steuerabzug kann nicht negativ sein', 400, { taxWithheld: 'Negativ' });
  const sign = num(bill.amountTotal) < 0 ? -1 : 1;
  const [row] = await tx
    .insert(vendorBillPayments)
    .values({
      billId,
      date: p.date,
      amount: String(r2(sign * p.amount)),
      discount: String(r2(p.discount ?? 0)),
      taxWithheld: String(r2(p.taxWithheld ?? 0)),
      bankLineId: p.bankLineId ?? null,
      note: p.note?.slice(0, 300) ?? null,
      paymentRunLineId: p.paymentRunLineId ?? null,
      createdBy: user.id,
      updatedBy: user.id,
    })
    .returning();
  const [after] = await tx.select().from(vendorBills).where(eq(vendorBills.id, billId));
  const what = sign < 0 ? 'Erstattung' : 'Zahlung';
  const parts = [eur(Math.abs(num(row.amount)))];
  if (num(row.discount)) parts.push(`Skonto/Abzug ${eur(num(row.discount))}`);
  if (num(row.taxWithheld)) parts.push(`Bauabzugsteuer ${eur(num(row.taxWithheld))} einbehalten (an das Finanzamt des Lieferanten)`);
  const held = num(after.retentionHeld);
  const state =
    after.state === 'paid'
      ? 'ausgeglichen'
      : held > 0 && Math.abs(num(after.amountDue)) < 0.005
        ? `offen nur noch der Sicherheitseinbehalt ${eur(held)}${after.retentionUntil ? ` bis ${dmy(after.retentionUntil)}` : ''}`
        : `offen noch ${eur(Math.abs(num(after.amountResidual)))}`;
  await tx.insert(messages).values({
    model: 'vendor_bill',
    recordId: billId,
    body: `${what} vom ${dmy(row.date)}: ${parts.join(', ')}${p.bankLineId ? ' (Kontoauszug)' : p.note && p.paymentRunLineId ? ` (${p.note})` : ''} – ${state}.`,
    createdBy: user.id,
  });
  return { payment: row, bill: after };
}

/** Wurde die Zahlung schon im DATEV-Zahlungsexport übergeben? */
export async function vendorPaymentExported(tx: Tx, paymentId: number) {
  const r = await tx.execute(sql`SELECT 1 FROM datev_payment_items WHERE kind = 'vendor_payment' AND ref_id = ${paymentId}`);
  return r.rows.length > 0;
}

/** Zahlung löschen (noch nicht an DATEV übergeben); der Kontoumsatz wird wieder frei. */
export async function removeVendorPayment(tx: Tx, user: UserContext, paymentId: number) {
  const [p] = await tx.delete(vendorBillPayments).where(eq(vendorBillPayments.id, paymentId)).returning();
  if (!p) throw new UserError('Zahlung nicht gefunden', 404);
  await tx.insert(messages).values({
    model: 'vendor_bill',
    recordId: p.billId,
    body: `Zahlung über ${eur(Math.abs(num(p.amount)))}${num(p.discount) ? ` (Skonto/Abzug ${eur(Math.abs(num(p.discount)))})` : ''}${num(p.taxWithheld) ? ` (Bauabzugsteuer ${eur(Math.abs(num(p.taxWithheld)))})` : ''} vom ${dmy(p.date)} zurückgenommen.`,
    createdBy: user.id,
  });
  return p;
}

/** Zahlung rückbuchen (schon an DATEV übergeben): eigene Zahlung mit umgekehrten Beträgen, Gegenbuchung im nächsten Zahlungsexport. */
export async function reverseVendorPayment(tx: Tx, user: UserContext, paymentId: number, opts: { date: string; note: string }) {
  const [p] = await tx.select().from(vendorBillPayments).where(eq(vendorBillPayments.id, paymentId)).for('update');
  if (!p) throw new UserError('Zahlung nicht gefunden', 404);
  if (p.reversalOfId) throw new UserError('Eine Rückbuchung kann nicht selbst zurückgebucht werden', 409);
  const [done] = await tx.select({ id: vendorBillPayments.id }).from(vendorBillPayments).where(eq(vendorBillPayments.reversalOfId, p.id));
  if (done) throw new UserError('Die Zahlung ist schon zurückgebucht', 409);
  const [row] = await tx
    .insert(vendorBillPayments)
    .values({
      billId: p.billId,
      date: opts.date < p.date ? p.date : opts.date,
      amount: String(-num(p.amount)),
      discount: String(-num(p.discount)),
      taxWithheld: String(-num(p.taxWithheld)),
      note: opts.note.slice(0, 300),
      reversalOfId: p.id,
      createdBy: user.id,
      updatedBy: user.id,
    })
    .returning();
  await tx.insert(messages).values({
    model: 'vendor_bill',
    recordId: p.billId,
    body: `Zahlung über ${eur(Math.abs(num(p.amount)))} vom ${dmy(p.date)} zurückgebucht – sie war schon an DATEV übergeben, der nächste Zahlungsexport enthält die Gegenbuchung.`,
    createdBy: user.id,
  });
  return { payment: p, reversal: row };
}

/** Zahlung aufheben: noch nicht übergeben → löschen, sonst Rückbuchung. */
export async function undoVendorPayment(tx: Tx, user: UserContext, paymentId: number, opts: { date: string; note: string }) {
  if (await vendorPaymentExported(tx, paymentId)) {
    const r = await reverseVendorPayment(tx, user, paymentId, opts);
    return { mode: 'reversed' as const, payment: r.payment };
  }
  return { mode: 'removed' as const, payment: await removeVendorPayment(tx, user, paymentId) };
}
