/**
 * Zahlungen und Kontoauszüge.
 *  - Zahlung erfassen (auch Teilzahlung), Skonto innerhalb der Frist, Rest ausbuchen
 *  - Kontoauszug im ISO-20022-Format einlesen: camt.053 (Tagesauszug), camt.052 (untertägig), camt.054 (Sammler-Einzelposten)
 *  - Zuordnung: Rechnungsnummer im Verwendungszweck, sonst IBAN des Kunden + Betrag; nur Eindeutiges automatisch,
 *    der Rest als Vorschlag für den Bankabgleich.
 * Was gezahlt ist und was offen bleibt, rechnet die Datenbank (drizzle/0038_billing_completion_logic.sql).
 */
import { createHash } from 'node:crypto';
import { and, eq, gt, inArray, isNull, or, SQL, sql } from 'drizzle-orm';
import { XMLParser } from 'fast-xml-parser';
import type { Tx } from '../db/client';
import { bankStatementLines, bankStatements, companies, invoicePayments, invoices, messages, partnerBanks, partners, vendorBillPayments, vendorBills } from '../db/schema';
import { addVendorPayment, removeVendorPayment } from './vendor-payments';
import { constructionTaxFor, splitCash, splitGross } from './construction-tax';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';

const r2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => Number(v ?? 0);
const eur = (n: number) => n.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
export const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });

/* ───────────── Zahlung erfassen ───────────── */

export interface PaymentInput {
  date: string;
  amount: number;
  /** zusätzlich ausgleichen: Skonto, Differenz oder Forderungsausfall */
  writeoff?: number;
  writeoffReason?: 'skonto' | 'difference' | 'bad_debt' | 'construction_tax' | null;
  /** zusätzlich gezahlte Mahngebühren (nicht Teil des Rechnungsbetrags) */
  fee?: number;
  bankLineId?: number | null;
  note?: string | null;
  /** Einzug aus einem Lastschrift-Lauf (Zeile des Laufs) */
  debitRunLineId?: number | null;
}

type InvoiceRow = typeof invoices.$inferSelect;

/**
 * Erstattung statt Forderung: Gutschrift oder Rechnung mit negativem Betrag (Schlussrechnung, deren Abschläge die Leistung
 * übersteigen); beides zusammen (Storno einer negativen Rechnung) ist wieder eine Forderung. Offen ist immer ein positiver Betrag.
 */
export const isRefund = (inv: Pick<InvoiceRow, 'kind' | 'amountTotal'>) => (inv.kind === 'credit_note') !== num(inv.amountTotal) < 0;
/** dieselbe Regel in SQL */
const refundSql = sql`((${invoices.kind} = 'credit_note') <> (${invoices.amountTotal} < 0))`;
const de = (iso: string) => iso.split('-').reverse().join('.');

/** Mahngebühren aus den Mahnschreiben, die noch nicht bezahlt sind */
const openFees = (inv: Pick<InvoiceRow, 'dunningFees' | 'dunningFeesPaid'>) => r2(Math.max(0, num(inv.dunningFees) - num(inv.dunningFeesPaid)));
/** offener Betrag samt offener Mahngebühren – so steht er im letzten Mahnschreiben */
const dueWithFees = (inv: InvoiceRow) => r2(num(inv.amountResidual) + openFees(inv));

/** Rechnung mit dem Skonto, das frühere Zahlungen schon abgezogen haben (netto: Rückbuchungen heben es auf). */
export type InvoiceWithSkonto = InvoiceRow & { skontoTaken?: number };

/**
 * SQL: an der Rechnung schon abgezogenes Skonto – Logikprüfung 2, Punkt 10 (dieselbe Summe prüft invoice_payment_guard).
 * Ohne Nummer für die Zeile der Abfrage auf `invoices` – ausdrücklich mit Tabellennamen, denn Drizzle schreibt Spalten in
 * Abfragen auf nur eine Tabelle ohne ihn, und `"id"` wäre in der Unterabfrage die Zahlung.
 */
export const skontoTakenSql = (invoiceId: number | SQL = sql.raw('"invoices"."id"')) =>
  sql<string>`coalesce((SELECT sum(sp.writeoff) FROM invoice_payments sp WHERE sp.invoice_id = ${invoiceId} AND sp.writeoff_reason = 'skonto'), 0)`;

/** Skonto, das bei Zahlung am Tag `date` abgezogen werden darf (0, wenn nicht vereinbart oder Frist vorbei). */
export function skontoAllowed(inv: Pick<InvoiceRow, 'skontoUntil' | 'skontoAmount' | 'amountResidual' | 'amountTotal'> & { skontoTaken?: number }, date: string) {
  if (!inv.skontoUntil || date > inv.skontoUntil) return 0;
  // Skonto nur auf das, was noch offen ist, und insgesamt höchstens der vereinbarte Betrag – auch über mehrere Zahlungen
  // (z. B. Skonto genommen, eine frühere Teilzahlung platzt, der Rest wird neu gezahlt)
  return Math.max(0, Math.min(r2(num(inv.skontoAmount) - num(inv.skontoTaken)), num(inv.amountResidual)));
}

/**
 * Nach welchem Tag die Skontofrist entschieden wird (`SKONTO_DATE`): `booking` = Buchungstag der Bank (Standard, Zahlungseingang),
 * `value` = Wertstellung, `earlier` = der frühere der beiden (kundenfreundlich). Den Überweisungstag des Kunden liefert der
 * Kontoauszug nicht verlässlich; `earlier` kommt ihm am nächsten.
 */
export function skontoDay(l: { bookingDate: string; valueDate: string | null }, env: Record<string, string | undefined> = process.env) {
  const mode = (env.SKONTO_DATE ?? 'booking').trim().toLowerCase();
  if (mode === 'value') return l.valueDate ?? l.bookingDate;
  if (mode === 'earlier') return l.valueDate && l.valueDate < l.bookingDate ? l.valueDate : l.bookingDate;
  return l.bookingDate;
}

/**
 * Wie viel ein Zahlungsbetrag an einer Rechnung ausgleicht: mit Skonto, wenn die Zahlung genau „Rest − Skonto“ ist.
 * `date` ist das Zahlungsdatum, `skontoOn` der Tag, an dem die Skontofrist geprüft wird (Standard: dasselbe).
 */
export function settle(inv: InvoiceWithSkonto, amount: number, date: string, skontoOn: string = date): PaymentInput {
  const residual = num(inv.amountResidual);
  const sk = skontoAllowed(inv, skontoOn);
  if (sk > 0 && Math.abs(amount - (residual - sk)) < 0.011) {
    // mit Skonto gilt der Tag, nach dem die Frist entschieden wurde (die Datenbank prüft die Frist am Zahlungsdatum)
    return { date: skontoOn, amount: r2(amount), writeoff: r2(residual - amount), writeoffReason: 'skonto' };
  }
  // mehr als offen: der Überschuss gleicht offene Mahngebühren aus (höchstens diese)
  const fee = amount > residual ? Math.min(openFees(inv), r2(amount - residual)) : 0;
  return { date, amount: r2(Math.min(amount, residual)), ...(fee > 0 ? { fee } : {}) };
}

export async function addPayment(tx: Tx, user: UserContext, invoiceId: number, p: PaymentInput) {
  const writeoff = r2(p.writeoff ?? 0);
  const [row] = await tx
    .insert(invoicePayments)
    .values({
      invoiceId,
      date: p.date,
      amount: String(r2(p.amount)),
      writeoff: String(writeoff),
      writeoffReason: writeoff > 0 ? (p.writeoffReason ?? 'difference') : null,
      fee: String(r2(p.fee ?? 0)),
      bankLineId: p.bankLineId ?? null,
      note: p.note ?? null,
      debitRunLineId: p.debitRunLineId ?? null,
      createdBy: user.id,
      updatedBy: user.id,
    })
    .returning();
  const [inv] = await tx.select().from(invoices).where(eq(invoices.id, invoiceId));
  const parts = [`${eur(num(row.amount))} am ${row.date.split('-').reverse().join('.')}`];
  if (writeoff > 0) parts.push(`${WRITEOFF[row.writeoffReason ?? 'difference']} ${eur(writeoff)}`);
  if (num(row.fee) > 0) parts.push(`dazu Mahngebühren ${eur(num(row.fee))}`);
  const state = inv.state === 'paid' ? (isRefund(inv) ? 'erstattet' : 'bezahlt') : `offen noch ${eur(num(inv.amountResidual))}`;
  await tx.insert(messages).values({
    model: 'invoice',
    recordId: invoiceId,
    body: `${isRefund(inv) ? 'Erstattung' : 'Zahlung'} ${parts.join(', ')}${p.bankLineId ? ' (Kontoauszug)' : ''} – ${state}.`,
    createdBy: user.id,
  });
  return { payment: row, invoice: inv };
}

export const WRITEOFF: Record<string, string> = { skonto: 'Skonto', difference: 'Differenz ausgebucht', bad_debt: 'Forderungsausfall', construction_tax: 'Bauabzugsteuer (vom Kunden einbehalten)' };

/** Zahlung zurücknehmen (z. B. falsch zugeordnet); der Kontoumsatz wird wieder offen. */
export async function removePayment(tx: Tx, user: UserContext, paymentId: number) {
  const [p] = await tx.delete(invoicePayments).where(eq(invoicePayments.id, paymentId)).returning();
  if (!p) throw new UserError('Zahlung nicht gefunden', 404);
  await tx.insert(messages).values({
    model: 'invoice',
    recordId: p.invoiceId,
    body: `Zahlung über ${eur(num(p.amount) + num(p.fee))} vom ${p.date.split('-').reverse().join('.')} zurückgenommen.`,
    createdBy: user.id,
  });
  return p;
}

/** Wurde die Zahlung schon im DATEV-Zahlungsexport übergeben? */
export async function paymentExported(tx: Tx, paymentId: number) {
  const r = await tx.execute(sql`SELECT 1 FROM datev_payment_items WHERE kind = 'invoice_payment' AND ref_id = ${paymentId}`);
  return r.rows.length > 0;
}

/**
 * Zahlung rückbuchen: eine eigene Zahlung mit umgekehrten Beträgen (auch Skonto), verknüpft über `reversal_of_id`.
 * Für Zahlungen, die schon an DATEV übergeben sind – der nächste Zahlungsexport übergibt die Rückbuchung als Gegenbuchung.
 */
export async function reversePayment(
  tx: Tx,
  user: UserContext,
  paymentId: number,
  opts: { date: string; bankLineId?: number | null; note: string; why?: string },
) {
  const [p] = await tx.select().from(invoicePayments).where(eq(invoicePayments.id, paymentId)).for('update');
  if (!p) throw new UserError('Zahlung nicht gefunden', 404);
  if (p.reversalOfId) throw new UserError('Eine Rückbuchung kann nicht selbst zurückgebucht werden', 409);
  const [done] = await tx.select({ id: invoicePayments.id }).from(invoicePayments).where(eq(invoicePayments.reversalOfId, p.id));
  if (done) throw new UserError('Die Zahlung ist schon zurückgebucht', 409);
  const [row] = await tx
    .insert(invoicePayments)
    .values({
      invoiceId: p.invoiceId,
      date: opts.date < p.date ? p.date : opts.date,
      amount: String(-num(p.amount)),
      writeoff: String(-num(p.writeoff)),
      writeoffReason: p.writeoffReason,
      fee: String(-num(p.fee)),
      bankLineId: opts.bankLineId ?? null,
      note: opts.note.slice(0, 300),
      reversalOfId: p.id,
      createdBy: user.id,
      updatedBy: user.id,
    })
    .returning();
  const wo = num(p.writeoff) > 0 ? ` (mit ${WRITEOFF[p.writeoffReason ?? 'difference']} ${eur(num(p.writeoff))})` : '';
  await tx.insert(messages).values({
    model: 'invoice',
    recordId: p.invoiceId,
    body: `Zahlung über ${eur(num(p.amount) + num(p.fee))} vom ${p.date.split('-').reverse().join('.')}${wo} zurückgebucht – ${opts.why ?? 'sie war schon an DATEV übergeben, der nächste Zahlungsexport enthält die Gegenbuchung'}.`,
    createdBy: user.id,
  });
  return { payment: p, reversal: row };
}

/**
 * Zahlung aufheben: noch nicht an DATEV übergeben → löschen (als wäre sie nie gebucht), sonst Rückbuchung.
 * Liefert, was passiert ist.
 */
export async function undoPayment(tx: Tx, user: UserContext, paymentId: number, opts: { date: string; bankLineId?: number | null; note: string }) {
  if (await paymentExported(tx, paymentId)) {
    const r = await reversePayment(tx, user, paymentId, opts);
    return { mode: 'reversed' as const, payment: r.payment, reversal: r.reversal };
  }
  return { mode: 'removed' as const, payment: await removePayment(tx, user, paymentId), reversal: null };
}

/* ───────────── Kontoauszug lesen (camt) ───────────── */

export interface CamtLine {
  bookingDate: string;
  valueDate: string | null;
  amount: number;
  currency: string;
  counterpartyName: string | null;
  counterpartyIban: string | null;
  remittance: string | null;
  endToEndId: string | null;
  bankRef: string | null;
  /** Rückbuchung (RvslInd = true), z. B. Rücklastschrift */
  reversal: boolean;
  /** Rückgabegrund (RtrInf/Rsn/Cd), z. B. AM04, MD06 */
  returnReason: string | null;
}

export interface CamtStatement {
  format: string;
  iban: string;
  ref: string;
  from: string | null;
  to: string | null;
  opening: number | null;
  closing: number | null;
  lines: CamtLine[];
  /** Tagesauszug (camt.053) mit Anfangs- und Endsaldo: Endsaldo − (Anfangssaldo + Summe der Umsätze); 0 = vollständig */
  balanceGap: number | null;
}

const camtParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@',
  removeNSPrefix: true,
  parseTagValue: false,
  processEntities: false,
  isArray: (name) => ['Stmt', 'Rpt', 'Ntfctn', 'Ntry', 'NtryDtls', 'TxDtls', 'Bal', 'Ustrd', 'Strd'].includes(name),
});

type X = Record<string, unknown> | undefined;
const at = (o: unknown, ...path: string[]): unknown => path.reduce<unknown>((v, k) => (v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), o);
const txt = (v: unknown): string | null => {
  if (v == null) return null;
  if (typeof v === 'object') return txt((v as Record<string, unknown>)['#text']);
  const s = String(v).trim();
  return s || null;
};
const dateOf = (v: unknown) => txt(at(v, 'Dt')) ?? txt(at(v, 'DtTm'))?.slice(0, 10) ?? null;
const amountOf = (v: unknown) => {
  const s = txt(v);
  return s == null ? null : Number(s);
};
const cleanIban = (s: string | null) => (s ? s.replace(/\s+/g, '').toUpperCase() : null);

/** Liest camt.052/053/054 (alle gängigen Versionen .001.02 bis .001.13). Ein Dokument kann mehrere Konten enthalten. */
export function parseCamt(data: Buffer | string): CamtStatement[] {
  const s = (typeof data === 'string' ? data : data.toString('utf8')).replace(/^﻿/, '');
  if (/<!DOCTYPE/i.test(s)) throw new UserError('Kontoauszug mit DOCTYPE wird nicht gelesen', 400);
  const m = /urn:iso:std:iso:20022:tech:xsd:(camt\.05[234])\.\d{3}\.\d{2}/.exec(s);
  if (!m) throw new UserError('Die Datei ist kein Kontoauszug im camt-Format (camt.052, camt.053 oder camt.054)', 400);
  let doc: Record<string, unknown>;
  try {
    doc = camtParser.parse(s);
  } catch {
    throw new UserError('Der Kontoauszug ist kein gültiges XML', 400);
  }
  const root = (at(doc, 'Document') ?? {}) as Record<string, unknown>;
  const body = (root.BkToCstmrStmt ?? root.BkToCstmrAcctRpt ?? root.BkToCstmrDbtCdtNtfctn) as X;
  const blocks = ((body?.Stmt ?? body?.Rpt ?? body?.Ntfctn) as Record<string, unknown>[] | undefined) ?? [];
  return blocks.map((b) => {
    const iban = cleanIban(txt(at(b, 'Acct', 'Id', 'IBAN')) ?? txt(at(b, 'Acct', 'Id', 'Othr', 'Id')));
    if (!iban) throw new UserError('Im Kontoauszug fehlt die Kontonummer (IBAN)', 400);
    const bal = (code: string) => {
      const x = ((b.Bal as Record<string, unknown>[]) ?? []).find((y) => txt(at(y, 'Tp', 'CdOrPrtry', 'Cd')) === code);
      if (!x) return null;
      const v = amountOf(at(x, 'Amt')) ?? 0;
      return txt(x.CdtDbtInd) === 'DBIT' ? -v : v;
    };
    const lines: CamtLine[] = [];
    for (const e of (b.Ntry as Record<string, unknown>[]) ?? []) {
      // nur gebuchte Umsätze; vorgemerkte (PDNG) später mit dem Tagesauszug
      const status = txt(at(e, 'Sts', 'Cd')) ?? txt(e.Sts);
      if (status && status !== 'BOOK') continue;
      const sign = txt(e.CdtDbtInd) === 'DBIT' ? -1 : 1;
      // Rückbuchungen (RvslInd = true) sind eigene Umsätze, z. B. die Rücklastschrift: Sie stornieren eine frühere Gutschrift
      // und bewegen Geld (die Bank bucht es zurück). Früher wurden sie übersprungen – dann blieb die Rechnung „bezahlt“.
      const reversal = txt(e.RvslInd) === 'true';
      const bookingDate = dateOf(e.BookgDt) ?? dateOf(e.ValDt);
      if (!bookingDate) continue;
      const details = ((e.NtryDtls as Record<string, unknown>[]) ?? []).flatMap((d) => (d.TxDtls as Record<string, unknown>[]) ?? []);
      const entryAmount = amountOf(e.Amt) ?? 0;
      const txAmount = (d: Record<string, unknown>) => amountOf(at(d, 'Amt')) ?? amountOf(at(d, 'AmtDtls', 'TxAmt', 'Amt'));
      // Sammelbuchung ohne Einzelbeträge: als ein Umsatz übernehmen (sonst bekäme jede Einzelzeile den ganzen Betrag)
      const parts = details.length > 1 && details.some((d) => txAmount(d) == null) ? [undefined] : details.length ? details : [undefined];
      for (const d of parts) {
        const txSign = d && txt(d.CdtDbtInd) ? (txt(d.CdtDbtInd) === 'DBIT' ? -1 : 1) : sign;
        const amt = (d && txAmount(d)) ?? entryAmount;
        const incoming = txSign > 0;
        // bei einer Rücklastschrift ist der Kunde der ursprüngliche Zahler (Dbtr), auch wenn das Geld jetzt abgeht
        const party = reversal ? (incoming ? 'Cdtr' : 'Dbtr') : incoming ? 'Dbtr' : 'Cdtr';
        const name = txt(at(d, 'RltdPties', party, 'Nm')) ?? txt(at(d, 'RltdPties', party, 'Pty', 'Nm')) ?? txt(at(d, 'RltdPties', `Ultmt${party}`, 'Nm'));
        const ciban = cleanIban(txt(at(d, 'RltdPties', `${party}Acct`, 'Id', 'IBAN')));
        const ustrd = ((at(d, 'RmtInf', 'Ustrd') as unknown[]) ?? []).map(txt).filter(Boolean);
        const strd = ((at(d, 'RmtInf', 'Strd') as unknown[]) ?? []).map((x) => txt(at(x, 'CdtrRefInf', 'Ref'))).filter(Boolean);
        const info = txt(e.AddtlNtryInf);
        const remittance = [...ustrd, ...strd].join(' ') || info;
        const returnReason = txt(at(d, 'RtrInf', 'Rsn', 'Cd'))?.slice(0, 10) ?? null;
        lines.push({
          bookingDate,
          valueDate: dateOf(e.ValDt),
          amount: r2(txSign * Math.abs(amt)),
          currency: txt(at(e, 'Amt', '@Ccy')) ?? 'EUR',
          counterpartyName: name,
          counterpartyIban: ciban,
          remittance: remittance ? remittance.replace(/\s+/g, ' ').trim() : null,
          endToEndId: ((v) => (v && v !== 'NOTPROVIDED' ? v : null))(txt(at(d, 'Refs', 'EndToEndId'))),
          bankRef: txt(at(d, 'Refs', 'AcctSvcrRef')) ?? txt(e.AcctSvcrRef),
          reversal,
          returnReason,
        });
      }
    }
    const dates = lines.map((l) => l.bookingDate).sort();
    const opening = bal('OPBD') ?? bal('PRCD');
    const closing = bal('CLBD') ?? bal('CLAV');
    const balanceGap = m[1] === 'camt.053' && opening != null && closing != null ? r2(closing - (opening + lines.reduce((a, l) => a + l.amount, 0))) : null;
    return {
      format: m[1],
      iban,
      ref: txt(b.Id) ?? txt(b.ElctrncSeqNb) ?? `${iban}-${dates[0] ?? ''}-${dates.at(-1) ?? ''}`,
      from: dateOf(at(b, 'FrToDt', 'FrDtTm')) ?? txt(at(b, 'FrToDt', 'FrDtTm'))?.slice(0, 10) ?? dates[0] ?? null,
      to: txt(at(b, 'FrToDt', 'ToDtTm'))?.slice(0, 10) ?? dates.at(-1) ?? null,
      opening,
      closing,
      lines,
      balanceGap,
    };
  });
}

/**
 * Schlüssel gegen doppeltes Einlesen überlappender Auszüge. Zwei echte, gleiche Buchungen am selben Tag (ohne Bankreferenz,
 * z. B. zwei Bareinzahlungen über 500 €) bekommen eine Laufnummer: die zweite gleiche Buchung im Auszug „#2“ usw.
 * Ein überlappender Auszug mit denselben Buchungen ergibt dieselben Schlüssel und wird weiter als Dublette erkannt.
 * Die erste Buchung behält den bisherigen Schlüssel (schon gespeicherte Umsätze bleiben gleich).
 */
export const dedupeKey = (iban: string, l: CamtLine, occurrence = 1) =>
  createHash('sha256')
    .update([iban, l.bookingDate, l.amount.toFixed(2), l.bankRef ?? '', l.endToEndId ?? '', l.counterpartyIban ?? '', l.remittance ?? ''].join('|') + (occurrence > 1 ? `#${occurrence}` : ''))
    .digest('hex');

/** Schlüssel für alle Umsätze eines Auszugs (gleiche Buchungen durchgezählt) */
export function dedupeKeys(iban: string, lines: CamtLine[]) {
  const seen = new Map<string, number>();
  return lines.map((l) => {
    const base = dedupeKey(iban, l);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : dedupeKey(iban, l, n);
  });
}

/** Auszug speichern und zuordnen; dieselben Umsätze aus überlappenden Auszügen werden übersprungen. */
export async function importStatement(tx: Tx, user: UserContext, file: { name: string; data: Buffer }) {
  const parsed = parseCamt(file.data);
  if (!parsed.length) throw new UserError('Der Kontoauszug enthält kein Konto', 400);
  const own = await tx
    .select({ id: companies.id, iban: companies.iban, name: companies.name })
    .from(companies)
    .where(inArray(companies.id, user.companyIds));
  const results = [];
  for (const st of parsed) {
    // dasselbe Konto bei mehreren Unternehmen (z. B. Testdaten, Umfirmierung): das aktive Unternehmen zuerst
    const owners = own.filter((c) => cleanIban(c.iban) === st.iban);
    const company = owners.find((c) => c.id === user.companyId) ?? owners[0];
    if (!company) throw new UserError(`Das Konto ${st.iban.replace(/(.{4})/g, '$1 ').trim()} gehört zu keinem Ihrer Unternehmen (IBAN im Unternehmen eintragen)`, 400);
    const [exists] = await tx
      .select({ id: bankStatements.id })
      .from(bankStatements)
      .where(and(eq(bankStatements.companyId, company.id), eq(bankStatements.iban, st.iban), eq(bankStatements.statementRef, st.ref)));
    if (exists) {
      results.push({ id: exists.id, name: file.name, company: company.name, lines: 0, duplicates: st.lines.length, matched: 0, already: true });
      continue;
    }
    const [row] = await tx
      .insert(bankStatements)
      .values({
        name: `${st.from ? st.from.split('-').reverse().join('.') : ''}${st.to && st.to !== st.from ? ` – ${st.to.split('-').reverse().join('.')}` : ''} · ${file.name}`.slice(0, 120),
        format: st.format,
        iban: st.iban,
        statementRef: st.ref.slice(0, 100),
        dateFrom: st.from,
        dateTo: st.to,
        openingBalance: st.opening == null ? null : String(st.opening),
        closingBalance: st.closing == null ? null : String(st.closing),
        companyId: company.id,
        createdBy: user.id,
        updatedBy: user.id,
      })
      .returning();
    let inserted = 0;
    const keys = dedupeKeys(st.iban, st.lines);
    for (const [i, l] of st.lines.entries()) {
      if (!l.amount) continue;
      const res = await tx
        .insert(bankStatementLines)
        .values({
          statementId: row.id,
          bookingDate: l.bookingDate,
          valueDate: l.valueDate,
          amount: String(l.amount),
          currency: l.currency,
          counterpartyName: l.counterpartyName?.slice(0, 200) ?? null,
          counterpartyIban: l.counterpartyIban,
          remittance: l.remittance,
          endToEndId: l.endToEndId?.slice(0, 100) ?? null,
          bankRef: l.bankRef?.slice(0, 100) ?? null,
          reversal: l.reversal,
          returnReason: l.returnReason,
          dedupeKey: keys[i],
          companyId: company.id,
          createdBy: user.id,
          updatedBy: user.id,
        })
        .onConflictDoNothing()
        .returning({ id: bankStatementLines.id });
      inserted += res.length;
    }
    await tx.update(bankStatements).set({ lineCount: inserted, openCount: inserted }).where(eq(bankStatements.id, row.id));
    const matched = await autoMatch(tx, user, { statementId: row.id });
    // Saldoprüfung (Tagesauszug): fehlt etwas, stimmt der Endsaldo nicht mit Anfangssaldo + Umsätzen überein
    const warnings: string[] = [];
    if (st.balanceGap != null && Math.abs(st.balanceGap) >= 0.005) {
      warnings.push(`Der Auszug geht nicht auf: Endsaldo weicht um ${eur(st.balanceGap)} von Anfangssaldo + Umsätzen ab – bitte den vollständigen Auszug bei der Bank holen`);
    }
    const foreign = [...new Set(st.lines.filter((l) => l.currency !== 'EUR').map((l) => l.currency))];
    if (foreign.length) warnings.push(`Umsätze in ${foreign.join(', ')} werden nicht automatisch zugeordnet – Rechnungen sind in EUR`);
    const warning = warnings.length ? warnings.join(' · ') : null;
    results.push({ id: row.id, name: row.name, company: company.name, lines: inserted, duplicates: st.lines.length - inserted, matched, already: false, warning });
  }
  return results;
}

/* ───────────── Zuordnung ───────────── */

/** nur Buchstaben und Ziffern, groß – „RE-2026-00012“ findet auch „RE 2026 00012“ und „re2026/00012“ */
const norm = (s: string | null | undefined) => (s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

export interface Suggestion {
  /**
   * return = Rücklastschrift: die Zahlung (id = Zahlung) wird zurückgenommen, die Rechnung ist wieder offen.
   * debit = Einzug eines Lastschrift-Laufs (id = Zahlung), debit_run = Sammelgutschrift eines Laufs (id = Lauf):
   * die schon gebuchten Zahlungen werden mit dem Umsatz verknüpft, es entsteht keine neue Zahlung.
   * transfer = Überweisung eines Zahlungslaufs (id = Zahlung an den Lieferanten), transfer_run = Sammelbuchung eines Zahlungslaufs
   * (id = Lauf): ebenso nur verknüpfen.
   * set = Verrechnung: mehrere Belege in beide Richtungen auf einmal (`items`, z. B. Rechnung minus Gutschrift); id ist 0.
   */
  model: 'invoice' | 'vendor_bill' | 'return' | 'debit' | 'debit_run' | 'transfer' | 'transfer_run' | 'set';
  id: number;
  label: string;
  /** Betrag, der zugeordnet würde (bei set: netto) */
  amount: number;
  writeoff?: number;
  /** Grund des Ausgleichs ohne Zahlung (Standard Skonto); construction_tax = Kunde hat 15 % Bauabzugsteuer einbehalten */
  writeoffReason?: 'skonto' | 'construction_tax';
  reason: string;
  sure: boolean;
  /** nur bei set: die Belege, zusammen zuzuordnen */
  items?: { model: 'invoice' | 'vendor_bill'; id: number; amount: number }[];
}

type Line = typeof bankStatementLines.$inferSelect;

/** offene Forderungen (Kunde zahlt) bzw. Erstattungen (wir zahlen: Gutschriften, Rechnungen mit negativem Betrag) */
async function openInvoices(tx: Tx, companyId: number | null, direction: 'receivable' | 'refund'): Promise<{ inv: InvoiceWithSkonto; partnerName: string }[]> {
  const rows = await tx
    .select({ inv: invoices, partnerName: partners.name, taken: skontoTakenSql() })
    .from(invoices)
    .innerJoin(partners, eq(partners.id, invoices.partnerId))
    .where(
      and(
        companyId == null ? sql`true` : eq(invoices.companyId, companyId),
        direction === 'refund' ? refundSql : sql`NOT ${refundSql}`,
        eq(invoices.state, 'posted'),
        gt(invoices.amountResidual, '0'),
      ),
    );
  return rows.map(({ inv, partnerName, taken }) => ({ inv: { ...inv, skontoTaken: num(taken) }, partnerName }));
}

const invLabel = (inv: InvoiceRow, partnerName: string) =>
  `${inv.number} · ${partnerName} · offen ${eur(num(inv.amountResidual))}${openFees(inv) ? ` zzgl. Mahngebühren ${eur(openFees(inv))}` : ''}${inv.skontoUntil ? ` (Skonto bis ${inv.skontoUntil.split('-').reverse().join('.')})` : ''}`;

/** Vorschläge für einen Kontoumsatz; `sure` = eindeutig genug für die automatische Zuordnung. */
export async function suggestionsFor(tx: Tx, line: Line): Promise<{ items: Suggestion[]; partnerId: number | null }> {
  if (line.reversal && num(line.amount) < 0) return returnSuggestions(tx, line);
  // Gutschrift aus einem eigenen Lastschrift-Lauf: die Zahlungen sind schon gebucht – verknüpfen, nie eine andere Rechnung bezahlen
  const debit = !line.reversal && num(line.amount) > 0 ? await debitSuggestions(tx, line) : null;
  if (debit?.items.length) return { items: debit.items, partnerId: debit.partnerId };
  // Abbuchung aus einem eigenen Zahlungslauf: ebenso schon gebucht – verknüpfen, nie eine weitere Eingangsrechnung bezahlen
  const transfer = !line.reversal && num(line.amount) < 0 ? await transferSuggestions(tx, line) : null;
  if (transfer?.items.length) return { items: transfer.items, partnerId: transfer.partnerId };
  const res = await matchSuggestions(tx, line);
  if (transfer?.known) {
    for (const i of res.items) {
      i.sure = false;
      i.reason = `${i.reason} · Achtung: Überweisung aus dem Zahlungslauf, deren Zahlung nicht mehr offen ist`;
    }
  }
  if (debit?.known) {
    for (const i of res.items) {
      i.sure = false;
      i.reason = `${i.reason} · Achtung: Einzug aus dem Lastschrift-Lauf, dessen Zahlung nicht mehr offen ist`;
    }
  }
  // Fremdwährung: gleiche Zahl heißt nicht gleicher Betrag – nur als Vorschlag mit Hinweis
  if (line.currency && line.currency !== 'EUR') {
    for (const i of res.items) {
      i.sure = false;
      i.reason = `${i.reason} · Achtung: Umsatz in ${line.currency}, Rechnung in EUR`;
    }
  }
  return res;
}

/**
 * Gutschrift aus einem eigenen Lastschrift-Lauf? Die Zahlungen bucht der Lauf schon zum Einzugstag; der Kontoumsatz belegt sie nur.
 * Erkannt an
 *  1. der End-to-End-ID der Laufzeile („LL-00007-42“ = Lauf und Zeile),
 *  2. der Sammelgutschrift: Betrag = Summe der noch nicht verknüpften Einzüge eines Laufs (sicher, wenn die Laufnummer im Text
 *     steht oder nur ein Lauf passt),
 *  3. Kunde (IBAN) und Betrag eines noch nicht verknüpften Einzugs um den Einzugstag.
 * `known`: die End-to-End-ID gehört zu einem eigenen Lauf, auch wenn es nichts mehr zu verknüpfen gibt – dann nie automatisch zuordnen.
 * Früher bekam eine solche Gutschrift über IBAN und Betrag die nächste offene Rechnung desselben Kunden (Logikprüfung 2, Punkt 1).
 */
async function debitSuggestions(tx: Tx, line: Line): Promise<{ items: Suggestion[]; partnerId: number | null; known: boolean }> {
  const free = r2(Math.abs(num(line.amount)) - num(line.matchedAmount));
  if (free <= 0) return { items: [], partnerId: null, known: false };
  const unlinked = sql`p.reversal_of_id IS NULL AND p.bank_line_id IS NULL AND NOT EXISTS (SELECT 1 FROM invoice_payments rv WHERE rv.reversal_of_id = p.id)`;
  const own = sql`r.state = 'done' AND r.company_id IS NOT DISTINCT FROM ${line.companyId}`;
  const single = async (where: ReturnType<typeof sql>) =>
    (
      await tx.execute(sql`
        SELECT p.id, (p.amount + p.fee)::float8 AS amount, i.number, i.partner_id, pa.name AS partner, r.number AS run, r.execution_date::text AS day
        FROM invoice_payments p JOIN debit_run_lines dl ON dl.id = p.debit_run_line_id JOIN debit_runs r ON r.id = dl.run_id
          JOIN invoices i ON i.id = p.invoice_id JOIN partners pa ON pa.id = i.partner_id
        WHERE ${own} AND ${unlinked} AND abs(p.amount + p.fee - ${free}) < 0.005 AND ${where}
        ORDER BY r.execution_date DESC, p.id`)
    ).rows as { id: number; amount: number; number: string; partner_id: number; partner: string; run: string; day: string }[];
  const toItem = (r: { id: number; amount: number; number: string; partner: string; run: string; day: string }, reason: string, sure: boolean): Suggestion => ({
    model: 'debit',
    id: Number(r.id),
    label: `Lastschrift ${r.run}: ${r.number} · ${r.partner} · ${eur(Number(r.amount))} (Einzug ${de(r.day)})`,
    amount: Number(r.amount),
    reason,
    sure,
  });

  // 1. End-to-End-ID der Laufzeile
  if (line.endToEndId) {
    const [run] = (
      await tx.execute(sql`SELECT dl.id FROM debit_run_lines dl JOIN debit_runs r ON r.id = dl.run_id
                           WHERE r.number || '-' || dl.id = ${line.endToEndId} AND r.company_id IS NOT DISTINCT FROM ${line.companyId} LIMIT 1`)
    ).rows as { id: number }[];
    if (run) {
      const rows = await single(sql`dl.id = ${run.id}`);
      return { items: rows.slice(0, 1).map((r) => toItem(r, 'Einzug aus dem Lastschrift-Lauf (End-to-End-ID) – die Zahlung ist schon gebucht', true)), partnerId: rows[0]?.partner_id ?? null, known: true };
    }
  }

  // 2. Sammelgutschrift: ein Umsatz für alle noch nicht verknüpften Einzüge eines Laufs
  const text = norm(`${line.remittance ?? ''} ${line.endToEndId ?? ''}`);
  const runs = (
    await tx.execute(sql`
      SELECT r.id, r.number, r.execution_date::text AS day, sum(p.amount + p.fee)::float8 AS total, count(*)::int AS n
      FROM debit_runs r JOIN debit_run_lines dl ON dl.run_id = r.id JOIN invoice_payments p ON p.debit_run_line_id = dl.id
      WHERE ${own} AND ${unlinked} AND r.execution_date BETWEEN ${line.bookingDate}::date - 30 AND ${line.bookingDate}::date + 3
      GROUP BY r.id
      HAVING abs(sum(p.amount + p.fee) - ${free}) < 0.005 AND count(*) > 1
      ORDER BY r.execution_date DESC`)
  ).rows as { id: number; number: string; day: string; total: number; n: number }[];
  if (runs.length) {
    const named = runs.filter((r) => text.includes(norm(r.number)));
    const list = named.length ? named : runs;
    return {
      items: list.slice(0, 3).map((r) => ({
        model: 'debit_run' as const,
        id: Number(r.id),
        label: `Lastschrift-Lauf ${r.number}: ${r.n} Einzüge über ${eur(Number(r.total))} (Einzug ${de(r.day)})`,
        amount: Number(r.total),
        reason: named.length ? 'Sammelgutschrift, Laufnummer im Text – die Zahlungen sind schon gebucht' : 'Sammelgutschrift, Summe des Laufs passt – die Zahlungen sind schon gebucht',
        sure: list.length === 1,
      })),
      partnerId: null,
      known: false,
    };
  }

  // 3. Kunde über die IBAN und Betrag eines Einzugs um den Einzugstag
  if (line.counterpartyIban) {
    const rows = await single(sql`r.execution_date BETWEEN ${line.bookingDate}::date - 10 AND ${line.bookingDate}::date + 3
      AND EXISTS (SELECT 1 FROM partner_banks pb WHERE pb.partner_id = i.partner_id AND pb.active AND upper(replace(pb.iban, ' ', '')) = ${line.counterpartyIban})`);
    if (rows.length) {
      return { items: rows.slice(0, 5).map((r) => toItem(r, 'Kunde (IBAN) und Betrag eines Lastschrift-Einzugs passen – die Zahlung ist schon gebucht', rows.length === 1)), partnerId: rows[0].partner_id, known: false };
    }
  }
  return { items: [], partnerId: null, known: false };
}

/**
 * Abbuchung aus einem eigenen Zahlungslauf (SEPA-Überweisung)? Die Zahlungen bucht der Lauf schon zum Ausführungstag; der
 * Kontoumsatz belegt sie nur. Erkannt an
 *  1. der End-to-End-ID der Laufzeile („UL-00003-17“ = Lauf und Zeile),
 *  2. der Sammelbuchung: Betrag = Summe der noch nicht verknüpften Überweisungen eines Laufs (die Datei bittet um eine
 *     Sammelbuchung; sicher, wenn die Laufnummer im Text steht oder nur ein Lauf passt),
 *  3. Lieferant (IBAN) und Betrag einer noch nicht verknüpften Überweisung um den Ausführungstag.
 * `known`: die End-to-End-ID gehört zu einem eigenen Lauf, auch wenn es nichts mehr zu verknüpfen gibt – dann nie automatisch zuordnen.
 */
async function transferSuggestions(tx: Tx, line: Line): Promise<{ items: Suggestion[]; partnerId: number | null; known: boolean }> {
  const free = r2(Math.abs(num(line.amount)) - num(line.matchedAmount));
  if (free <= 0) return { items: [], partnerId: null, known: false };
  const unlinked = sql`p.reversal_of_id IS NULL AND p.bank_line_id IS NULL AND NOT EXISTS (SELECT 1 FROM vendor_bill_payments rv WHERE rv.reversal_of_id = p.id)`;
  const own = sql`r.state = 'done' AND r.company_id IS NOT DISTINCT FROM ${line.companyId}`;
  type Row = { id: number; amount: number; number: string; vendor_ref: string | null; partner_id: number; partner: string; run: string; day: string };
  const single = async (where: ReturnType<typeof sql>) =>
    (
      await tx.execute(sql`
        SELECT p.id, p.amount::float8 AS amount, b.number, b.vendor_ref, b.partner_id, pa.name AS partner, r.number AS run, r.execution_date::text AS day
        FROM vendor_bill_payments p JOIN payment_run_lines rl ON rl.id = p.payment_run_line_id JOIN payment_runs r ON r.id = rl.run_id
          JOIN vendor_bills b ON b.id = p.bill_id JOIN partners pa ON pa.id = b.partner_id
        WHERE ${own} AND ${unlinked} AND abs(p.amount - ${free}) < 0.005 AND ${where}
        ORDER BY r.execution_date DESC, p.id`)
    ).rows as Row[];
  const toItem = (r: Row, reason: string, sure: boolean): Suggestion => ({
    model: 'transfer',
    id: Number(r.id),
    label: `Überweisung ${r.run}: ${r.number}${r.vendor_ref ? ` (Rg. ${r.vendor_ref})` : ''} · ${r.partner} · ${eur(Number(r.amount))} (ausgeführt ${de(r.day)})`,
    amount: Number(r.amount),
    reason,
    sure,
  });

  // 1. End-to-End-ID der Laufzeile
  if (line.endToEndId) {
    const [hit] = (
      await tx.execute(sql`SELECT rl.id FROM payment_run_lines rl JOIN payment_runs r ON r.id = rl.run_id
                           WHERE r.number || '-' || rl.id = ${line.endToEndId} AND r.company_id IS NOT DISTINCT FROM ${line.companyId} LIMIT 1`)
    ).rows as { id: number }[];
    if (hit) {
      const rows = await single(sql`rl.id = ${hit.id}`);
      return { items: rows.slice(0, 1).map((r) => toItem(r, 'Überweisung aus dem Zahlungslauf (End-to-End-ID) – die Zahlung ist schon gebucht', true)), partnerId: rows[0]?.partner_id ?? null, known: true };
    }
  }

  // 2. Sammelbuchung: ein Umsatz für alle noch nicht verknüpften Überweisungen eines Laufs
  const text = norm(`${line.remittance ?? ''} ${line.endToEndId ?? ''}`);
  const runs = (
    await tx.execute(sql`
      SELECT r.id, r.number, r.execution_date::text AS day, sum(p.amount)::float8 AS total, count(*)::int AS n
      FROM payment_runs r JOIN payment_run_lines rl ON rl.run_id = r.id JOIN vendor_bill_payments p ON p.payment_run_line_id = rl.id
      WHERE ${own} AND ${unlinked} AND r.execution_date BETWEEN ${line.bookingDate}::date - 10 AND ${line.bookingDate}::date + 3
      GROUP BY r.id
      HAVING abs(sum(p.amount) - ${free}) < 0.005 AND count(*) > 1
      ORDER BY r.execution_date DESC`)
  ).rows as { id: number; number: string; day: string; total: number; n: number }[];
  if (runs.length) {
    const named = runs.filter((r) => text.includes(norm(r.number)));
    const list = named.length ? named : runs;
    return {
      items: list.slice(0, 3).map((r) => ({
        model: 'transfer_run' as const,
        id: Number(r.id),
        label: `Zahlungslauf ${r.number}: ${r.n} Überweisungen über ${eur(Number(r.total))} (ausgeführt ${de(r.day)})`,
        amount: Number(r.total),
        reason: named.length ? 'Sammelbuchung, Laufnummer im Text – die Zahlungen sind schon gebucht' : 'Sammelbuchung, Summe des Laufs passt – die Zahlungen sind schon gebucht',
        sure: list.length === 1,
      })),
      partnerId: null,
      known: false,
    };
  }

  // 3. Lieferant über die IBAN und Betrag einer Überweisung um den Ausführungstag
  if (line.counterpartyIban) {
    const rows = await single(sql`r.execution_date BETWEEN ${line.bookingDate}::date - 10 AND ${line.bookingDate}::date + 3
      AND upper(replace(rl.iban, ' ', '')) = ${line.counterpartyIban}`);
    if (rows.length) {
      return { items: rows.slice(0, 5).map((r) => toItem(r, 'Lieferant (IBAN) und Betrag einer Überweisung aus dem Zahlungslauf passen – die Zahlung ist schon gebucht', rows.length === 1)), partnerId: rows[0].partner_id, known: false };
    }
  }
  return { items: [], partnerId: null, known: false };
}

/**
 * Vorschläge für Zahlungseingänge und Abbuchungen: Belege einer Richtung (directSuggestions), dazu Erstattungen von Lieferanten
 * (Logikprüfung 2, Punkt 5) und Verrechnungen „Rechnung minus Gutschrift“ in einer Überweisung (Punkt 6).
 */
async function matchSuggestions(tx: Tx, line: Line): Promise<{ items: Suggestion[]; partnerId: number | null }> {
  const res = await directSuggestions(tx, line);
  const free = r2(Math.abs(num(line.amount)) - num(line.matchedAmount));
  if (free <= 0) return res;
  const text = norm(`${line.remittance ?? ''} ${line.endToEndId ?? ''}`);
  const extra = num(line.amount) > 0 ? await vendorRefundSuggestions(tx, line, text, res.partnerId, free) : [];
  const net = await nettingSuggestion(tx, line, text, res.partnerId, free);
  if (net?.sure) {
    // Rechnungs- und Gutschriftnummer genannt, netto passt: nur das zusammen ist eindeutig
    return { items: [net, ...res.items.map((i) => ({ ...i, sure: false })), ...extra.map((i) => ({ ...i, sure: false }))].slice(0, 6), partnerId: res.partnerId };
  }
  if (net) extra.unshift(net);
  if (!extra.length) return res;
  // gezielte Treffer (Erstattung, Verrechnung) zuerst – bloße Betragstreffer gibt es oft viele
  const items = [...extra, ...res.items];
  // eindeutig nur, wenn die sicheren Treffer aus einer Quelle kommen (und bei Erstattungen genau einer ist)
  const sureRes = res.items.some((i) => i.sure);
  const sureExtra = extra.filter((i) => i.sure).length;
  if ((sureRes && sureExtra) || sureExtra > 1) for (const i of items) i.sure = false;
  // sichere Treffer nie abschneiden (die automatische Zuordnung nimmt nur, was hier übrig bleibt)
  items.sort((a, b) => Number(b.sure) - Number(a.sure));
  return { items: items.slice(0, 6), partnerId: res.partnerId };
}

/** Zahlungseingang von einem Lieferanten: Erstattung einer Gutschrift (freigegeben, offen = negativer Rest) */
async function vendorRefundSuggestions(tx: Tx, line: Line, text: string, partnerId: number | null, free: number): Promise<Suggestion[]> {
  const rows = await tx
    .select({ b: vendorBills, partnerName: partners.name })
    .from(vendorBills)
    .leftJoin(partners, eq(partners.id, vendorBills.partnerId))
    .where(and(line.companyId == null ? sql`true` : eq(vendorBills.companyId, line.companyId), eq(vendorBills.state, 'approved'), sql`${vendorBills.amountResidual} < 0`));
  const items: Suggestion[] = [];
  for (const { b, partnerName } of rows) {
    const open = r2(-num(b.amountResidual));
    const amountOk = Math.abs(open - free) < 0.011;
    const refOk = (!!b.vendorRef && norm(b.vendorRef).length >= 4 && text.includes(norm(b.vendorRef))) || (!!b.number && text.includes(norm(b.number)));
    const partnerOk = partnerId != null && b.partnerId === partnerId;
    if (!amountOk && !refOk) continue;
    items.push({
      model: 'vendor_bill',
      id: b.id,
      label: `Erstattung ${b.number} · ${partnerName ?? '—'}${b.vendorRef ? ` · Gutschrift ${b.vendorRef}` : ''} · offen ${eur(open)}`,
      amount: Math.min(open, free),
      reason: refOk && amountOk ? 'Gutschrift des Lieferanten: Nummer und Betrag passen' : partnerOk && amountOk ? 'Gutschrift des Lieferanten: Lieferant (IBAN) und Betrag passen' : refOk ? 'Gutschriftnummer im Verwendungszweck' : 'Gutschrift des Lieferanten: Betrag passt',
      sure: amountOk && (refOk || partnerOk),
    });
  }
  return items;
}

/**
 * Verrechnung in einer Überweisung: Kunde zahlt Rechnungen abzüglich Gutschriften, wir zahlen Eingangsrechnungen abzüglich
 * Gutschriften des Lieferanten. Sicher, wenn alle Nummern im Verwendungszweck stehen und netto der Betrag passt; sonst Vorschlag,
 * wenn alle offenen Belege des Kontakts (IBAN) netto passen.
 */
async function nettingSuggestion(tx: Tx, line: Line, text: string, partnerId: number | null, free: number): Promise<Suggestion | null> {
  type C = { model: 'invoice' | 'vendor_bill'; id: number; number: string; refs: string[]; partnerId: number | null; partnerName: string; open: number; sign: 1 | -1 };
  const cands: C[] = [];
  if (num(line.amount) > 0) {
    for (const dir of ['receivable', 'refund'] as const) {
      for (const { inv, partnerName } of await openInvoices(tx, line.companyId, dir)) {
        if (!inv.number) continue;
        cands.push({ model: 'invoice', id: inv.id, number: inv.number, refs: [norm(inv.number)].filter((r) => r.length >= 6), partnerId: inv.partnerId, partnerName, open: num(inv.amountResidual), sign: dir === 'receivable' ? 1 : -1 });
      }
    }
  } else {
    const bills = await tx
      .select({ b: vendorBills, partnerName: partners.name })
      .from(vendorBills)
      .leftJoin(partners, eq(partners.id, vendorBills.partnerId))
      .where(and(line.companyId == null ? sql`true` : eq(vendorBills.companyId, line.companyId), eq(vendorBills.state, 'approved'), sql`${vendorBills.amountResidual} <> 0`));
    for (const { b, partnerName } of bills) {
      const refs = [norm(b.number), norm(b.vendorRef)].filter((r) => r.length >= 4);
      cands.push({ model: 'vendor_bill', id: b.id, number: b.vendorRef ? `${b.number} (${b.vendorRef})` : (b.number ?? `#${b.id}`), refs, partnerId: b.partnerId, partnerName: partnerName ?? '—', open: Math.abs(num(b.amountResidual)), sign: num(b.amountResidual) > 0 ? 1 : -1 });
    }
  }
  const pick = (set: C[], reason: string, sure: boolean): Suggestion | null => {
    const pos = set.filter((c) => c.sign > 0);
    const neg = set.filter((c) => c.sign < 0);
    if (!pos.length || !neg.length) return null;
    const net = r2(pos.reduce((a, c) => a + c.open, 0) - neg.reduce((a, c) => a + c.open, 0));
    if (Math.abs(net - free) >= 0.011) return null;
    const names = [...new Set(set.map((c) => c.partnerName))].join(', ');
    return {
      model: 'set',
      id: 0,
      label: `Verrechnung ${pos.map((c) => c.number).join(' + ')} − ${neg.map((c) => c.number).join(' − ')} · ${names} · netto ${eur(net)}`,
      amount: net,
      reason,
      sure,
      items: [...neg, ...pos].map((c) => ({ model: c.model, id: c.id, amount: c.open })),
    };
  };
  const named = cands.filter((c) => c.refs.some((r) => text.includes(r)));
  const byName = pick(named, 'Rechnungs- und Gutschriftnummern im Verwendungszweck, netto passt der Betrag', true);
  if (byName) return byName;
  if (partnerId != null) return pick(cands.filter((c) => c.partnerId === partnerId), 'alle offenen Belege des Kontakts (IBAN) netto – Betrag passt', false);
  return null;
}

async function directSuggestions(tx: Tx, line: Line): Promise<{ items: Suggestion[]; partnerId: number | null }> {
  const free = r2(Math.abs(num(line.amount)) - num(line.matchedAmount));
  const sday = skontoDay(line);
  const text = norm(`${line.remittance ?? ''} ${line.endToEndId ?? ''}`);
  const items: Suggestion[] = [];
  // Kunde/Lieferant über die IBAN
  let partnerId: number | null = null;
  if (line.counterpartyIban) {
    const [pb] = await tx
      .select({ partnerId: partnerBanks.partnerId })
      .from(partnerBanks)
      .innerJoin(partners, eq(partners.id, partnerBanks.partnerId))
      .where(and(sql`upper(replace(${partnerBanks.iban}, ' ', '')) = ${line.counterpartyIban}`, eq(partnerBanks.active, true)))
      .limit(1);
    partnerId = pb?.partnerId ?? null;
  }

  if (num(line.amount) > 0) {
    const open = await openInvoices(tx, line.companyId, 'receivable');
    // 1. Rechnungsnummern im Verwendungszweck
    const named = open.filter(({ inv }) => inv.number && norm(inv.number).length >= 6 && text.includes(norm(inv.number)));
    if (named.length) {
      const total = named.reduce((s, { inv }) => s + num(inv.amountResidual), 0);
      const totalSk = named.reduce((s, { inv }) => s + num(inv.amountResidual) - skontoAllowed(inv, sday), 0);
      const totalFees = named.reduce((s, { inv }) => s + dueWithFees(inv), 0);
      // mit laufendem Sicherheitseinbehalt zahlt der Kunde nur, was fällig ist
      const totalDue = named.reduce((s, { inv }) => s + num(inv.amountDue), 0);
      const withFees = Math.abs(totalFees - free) < 0.011 && Math.abs(total - free) >= 0.011;
      const withoutRetention = Math.abs(totalDue - free) < 0.011 && Math.abs(total - free) >= 0.011;
      // eine Rechnung, Kunde behält 15 % Bauabzugsteuer ein (§ 48 EStG): Zahlung = 85 % des Fälligen
      if (named.length === 1 && !withFees && !withoutRetention && Math.abs(total - free) >= 0.011) {
        const { inv, partnerName } = named[0];
        const tax = splitCash(free).tax;
        if (Math.abs(r2(free + tax) - num(inv.amountDue)) < 0.021 || Math.abs(r2(free + tax) - num(inv.amountResidual)) < 0.021) {
          items.push({
            model: 'invoice',
            id: inv.id,
            label: invLabel(inv, partnerName),
            amount: free,
            writeoff: tax,
            writeoffReason: 'construction_tax',
            reason: 'Rechnungsnummer im Verwendungszweck, 15 % Bauabzugsteuer einbehalten – bitte prüfen (Abrechnungsbeleg des Kunden)',
            sure: false,
          });
          return { items, partnerId: partnerId ?? inv.partnerId };
        }
      }
      const exact = Math.abs(total - free) < 0.011 || Math.abs(totalSk - free) < 0.011 || withFees || withoutRetention;
      let rest = free;
      for (const { inv, partnerName } of named.sort((a, b) => (a.inv.number! < b.inv.number! ? -1 : 1))) {
        if (rest <= 0) break;
        const want = withFees
          ? dueWithFees(inv)
          : withoutRetention
            ? num(inv.amountDue)
            : Math.abs(totalSk - free) < 0.011 && Math.abs(total - free) >= 0.011
              ? num(inv.amountResidual) - skontoAllowed(inv, sday)
              : num(inv.amountResidual);
        const s = settle(inv, Math.min(r2(want), rest), line.bookingDate, sday);
        const cash = r2(s.amount + (s.fee ?? 0));
        rest = r2(rest - cash);
        items.push({
          model: 'invoice',
          id: inv.id,
          label: invLabel(inv, partnerName),
          // Geldbetrag samt Mahngebühren; die Zuordnung teilt ihn wieder auf (settle)
          amount: cash,
          writeoff: s.writeoff,
          reason: exact
            ? s.writeoffReason === 'skonto'
              ? 'Rechnungsnummer im Verwendungszweck, Betrag mit Skonto'
              : s.fee
                ? 'Rechnungsnummer im Verwendungszweck, Betrag mit Mahngebühren'
                : withoutRetention
                  ? 'Rechnungsnummer im Verwendungszweck, Betrag ohne Sicherheitseinbehalt'
                  : 'Rechnungsnummer im Verwendungszweck, Betrag passt'
            : s.amount < num(inv.amountResidual) - (s.writeoff ?? 0) ? 'Rechnungsnummer im Verwendungszweck – Teilzahlung' : 'Rechnungsnummer im Verwendungszweck',
          // auch Teilzahlungen und Überzahlungen ordnen wir zu, wenn die Nummer genannt ist
          sure: true,
        });
      }
      return { items, partnerId: partnerId ?? named[0].inv.partnerId };
    }
    // 2. Kunde über IBAN, genau eine Rechnung mit passendem Betrag (auch mit Skonto)
    const sameAmount = (inv: InvoiceRow) =>
      Math.abs(num(inv.amountResidual) - free) < 0.011 ||
      (num(inv.retentionHeld) > 0 && Math.abs(num(inv.amountDue) - free) < 0.011) ||
      Math.abs(num(inv.amountResidual) - skontoAllowed(inv, sday) - free) < 0.011 ||
      (openFees(inv) > 0 && Math.abs(dueWithFees(inv) - free) < 0.011);
    if (partnerId) {
      const mine = open.filter(({ inv }) => inv.partnerId === partnerId);
      const hits = mine.filter(({ inv }) => sameAmount(inv));
      for (const { inv, partnerName } of hits) {
        const s = settle(inv, free, line.bookingDate, sday);
        items.push({ model: 'invoice', id: inv.id, label: invLabel(inv, partnerName), amount: r2(s.amount + (s.fee ?? 0)), writeoff: s.writeoff, reason: s.fee ? 'Kunde (IBAN) und Betrag mit Mahngebühren passen' : 'Kunde (IBAN) und Betrag passen', sure: hits.length === 1 });
      }
      // sonst die offenen Rechnungen des Kunden, älteste zuerst
      if (!hits.length) {
        for (const { inv, partnerName } of mine.sort((a, b) => ((a.inv.dueDate ?? '') < (b.inv.dueDate ?? '') ? -1 : 1)).slice(0, 5)) {
          const s = settle(inv, Math.min(free, num(inv.amountResidual)), line.bookingDate, sday);
          items.push({ model: 'invoice', id: inv.id, label: invLabel(inv, partnerName), amount: s.amount, writeoff: s.writeoff, reason: 'offene Rechnung desselben Kunden', sure: false });
        }
      }
      if (items.length) return { items, partnerId };
    }
    // 3. nur der Betrag passt (oder der Name) – Vorschlag
    const nameKey = norm(line.counterpartyName).slice(0, 8);
    for (const { inv, partnerName } of open) {
      const byAmount = sameAmount(inv);
      const byName = nameKey.length >= 5 && norm(partnerName).includes(nameKey);
      if (!byAmount && !byName) continue;
      const s = settle(inv, Math.min(free, dueWithFees(inv)), line.bookingDate, sday);
      items.push({ model: 'invoice', id: inv.id, label: invLabel(inv, partnerName), amount: r2(s.amount + (s.fee ?? 0)), writeoff: s.writeoff, reason: byAmount && byName ? 'Name und Betrag passen' : byAmount ? 'Betrag passt' : 'Name passt', sure: false });
    }
    items.sort((a, b) => Number(b.reason.includes('Name und')) - Number(a.reason.includes('Name und')));
    return { items: items.slice(0, 6), partnerId };
  }

  // Abbuchung: Eingangsrechnungen (freigegeben, nicht bezahlt) oder Erstattung einer Gutschrift
  const bills = await tx
    .select({ b: vendorBills, partnerName: partners.name, skonto: partners.skontoPercent })
    .from(vendorBills)
    .leftJoin(partners, eq(partners.id, vendorBills.partnerId))
    .where(and(line.companyId == null ? sql`true` : eq(vendorBills.companyId, line.companyId), eq(vendorBills.state, 'approved')));
  for (const { b, partnerName, skonto } of bills) {
    // verglichen wird mit dem, was noch offen ist (nach Teilzahlungen), ohne laufenden Sicherheitseinbehalt
    const residual = num(b.amountResidual);
    if (residual <= 0) continue;
    const open = num(b.amountDue) > 0 ? num(b.amountDue) : residual;
    const partly = num(b.amountPaid) !== 0 || num(b.discount) !== 0 || num(b.taxWithheld) !== 0;
    const label = `${b.number} · ${partnerName ?? '—'}${b.vendorRef ? ` · Rg. ${b.vendorRef}` : ''} · ${eur(num(b.amountTotal))}${partly || open !== residual ? `, fällig ${eur(open)}` : ''}`;
    // Bauleistung: überwiesen wurden 85 % (15 % Bauabzugsteuer) – die Zuordnung rechnet die Steuer dazu
    const amountOk = Math.abs(open - free) < 0.011 || (b.constructionTax && Math.abs(splitGross(open).cash - free) < 0.011);
    // mit dem Skonto des Lieferanten gezahlt (z. B. 2 %, nur vor der ersten Zahlung): Rest als Skonto vorschlagen
    const pct = num(skonto);
    const withSkonto = !amountOk && !partly && pct > 0 && Math.abs(r2(open * (1 - pct / 100)) - free) < 0.011;
    if (withSkonto) {
      items.push({ model: 'vendor_bill', id: b.id, label, amount: free, writeoff: r2(open - free), reason: `Betrag mit ${pct.toLocaleString('de-DE')} % Skonto passt`, sure: false });
      continue;
    }
    const refOk = (b.vendorRef && norm(b.vendorRef).length >= 4 && text.includes(norm(b.vendorRef))) || (b.number && text.includes(norm(b.number)));
    const partnerOk = partnerId != null && b.partnerId === partnerId;
    if (!amountOk && !refOk) continue;
    items.push({
      model: 'vendor_bill',
      id: b.id,
      label,
      // weniger abgebucht als offen: Teilzahlung über den Umsatz (die Bauabzugsteuer rechnet die Zuordnung dazu)
      amount: Math.min(open, free),
      reason: refOk && amountOk ? 'Rechnungsnummer und Betrag passen' : partnerOk && amountOk ? 'Lieferant (IBAN) und Betrag passen' : refOk ? (free < open ? 'Rechnungsnummer im Verwendungszweck (Teilzahlung)' : 'Rechnungsnummer im Verwendungszweck') : 'Betrag passt',
      sure: amountOk && (!!refOk || partnerOk),
    });
  }
  const credits = await openInvoices(tx, line.companyId, 'refund');
  for (const { inv, partnerName } of credits) {
    const refOk = inv.number && text.includes(norm(inv.number));
    const amountOk = Math.abs(num(inv.amountResidual) - free) < 0.011;
    if (!refOk && !(amountOk && partnerId === inv.partnerId)) continue;
    items.push({ model: 'invoice', id: inv.id, label: `Erstattung ${invLabel(inv, partnerName)}`, amount: Math.min(free, num(inv.amountResidual)), reason: refOk ? 'Gutschriftnummer im Verwendungszweck' : 'Kunde und Betrag passen', sure: !!refOk && amountOk });
  }
  // eindeutig nur, wenn genau ein sicherer Treffer
  const sure = items.filter((i) => i.sure);
  if (sure.length > 1) for (const i of items) i.sure = false;
  return { items: items.slice(0, 6), partnerId };
}

/* ───────────── Rücklastschrift ───────────── */

const RETURN_REASONS: Record<string, string> = {
  AM04: 'Deckung fehlt', MD06: 'Widerspruch des Kunden', MS02: 'vom Kunden abgelehnt', MS03: 'Grund nicht angegeben', AC04: 'Konto erloschen',
  AC01: 'IBAN falsch', AC06: 'Konto gesperrt', MD01: 'kein Mandat', MD07: 'Kontoinhaber verstorben', SL01: 'Bank lehnt ab', FF05: 'Lastschriftart falsch',
};
export const returnReasonText = (code: string | null) => (code ? `${code}${RETURN_REASONS[code] ? ` – ${RETURN_REASONS[code]}` : ''}` : null);

/**
 * Welche Zahlung wird mit dieser Rücklastschrift zurückgebucht? Nie automatisch (eine Zahlung zurückzunehmen bestätigt ein Mensch).
 *  1. End-to-End-ID des Einzugslaufs („LL-00007-42“ = Lauf und Zeile) → Rechnung und die Zahlung „Lastschrift LL-00007“
 *  2. dieselbe End-to-End-ID an einem früher zugeordneten Zahlungseingang
 *  3. Zahlung mit gleichem Betrag vom Konto des Kunden (IBAN) in den letzten 120 Tagen
 */
async function returnSuggestions(tx: Tx, line: Line): Promise<{ items: Suggestion[]; partnerId: number | null }> {
  const amount = r2(Math.abs(num(line.amount)));
  const items: Suggestion[] = [];
  const seen = new Set<number>();
  const push = (rows: Record<string, unknown>[], reason: string) => {
    for (const r of rows) {
      const id = Number(r.id);
      if (seen.has(id)) continue;
      seen.add(id);
      items.push({
        model: 'return',
        id,
        label: `Rücklastschrift: ${r.number} · ${r.partner} · Zahlung ${eur(Number(r.amount))} vom ${String(r.date).split('-').reverse().join('.')}`,
        amount: Number(r.amount),
        reason: `${reason}${line.returnReason ? ` · Grund ${returnReasonText(line.returnReason)}` : ''}`,
        sure: false,
      });
    }
  };
  const cols = sql`p.id, (p.amount + p.fee)::float8 AS amount, p.date::text AS date, i.number, pa.name AS partner, i.partner_id`;
  const open = sql`p.reversal_of_id IS NULL AND NOT EXISTS (SELECT 1 FROM invoice_payments rv WHERE rv.reversal_of_id = p.id)`;
  if (line.endToEndId) {
    const run = (await tx.execute(sql`
      SELECT ${cols} FROM debit_run_lines dl JOIN debit_runs r ON r.id = dl.run_id
        JOIN invoice_payments p ON p.debit_run_line_id = dl.id
        JOIN invoices i ON i.id = p.invoice_id JOIN partners pa ON pa.id = i.partner_id
      WHERE r.number || '-' || dl.id = ${line.endToEndId} AND i.company_id IS NOT DISTINCT FROM ${line.companyId} AND ${open}
      ORDER BY p.id DESC LIMIT 3`)).rows as Record<string, unknown>[];
    push(run, 'Einzugslauf (End-to-End-ID)');
    const earlier = (await tx.execute(sql`
      SELECT ${cols} FROM bank_statement_lines b JOIN invoice_payments p ON p.bank_line_id = b.id
        JOIN invoices i ON i.id = p.invoice_id JOIN partners pa ON pa.id = i.partner_id
      WHERE b.end_to_end_id = ${line.endToEndId} AND b.id <> ${line.id} AND b.amount > 0 AND b.company_id IS NOT DISTINCT FROM ${line.companyId} AND ${open}
      ORDER BY p.id DESC LIMIT 3`)).rows as Record<string, unknown>[];
    push(earlier, 'Zahlungseingang mit gleicher End-to-End-ID');
  }
  if (line.counterpartyIban) {
    const byIban = (await tx.execute(sql`
      SELECT ${cols} FROM invoice_payments p JOIN invoices i ON i.id = p.invoice_id JOIN partners pa ON pa.id = i.partner_id
      WHERE abs(p.amount + p.fee - ${amount}) < 0.005 AND p.date >= ${line.bookingDate}::date - 120 AND p.date <= ${line.bookingDate}::date
        AND i.company_id IS NOT DISTINCT FROM ${line.companyId} AND ${open}
        AND EXISTS (SELECT 1 FROM partner_banks pb WHERE pb.partner_id = i.partner_id AND upper(replace(pb.iban, ' ', '')) = ${line.counterpartyIban})
      ORDER BY p.date DESC, p.id DESC LIMIT 5`)).rows as Record<string, unknown>[];
    push(byIban, 'Kunde (IBAN) und Betrag passen');
  }
  return { items: items.slice(0, 6), partnerId: null };
}

/**
 * Rücklastschrift buchen: die Zahlung an der Rechnung zurücknehmen (die Rechnung ist wieder offen und kann gemahnt oder neu
 * eingezogen werden); Rücklastschrift und – falls zugeordnet – der ursprüngliche Zahlungseingang werden als erledigt abgelegt,
 * weil sich beide Bankbuchungen aufheben. War die Zahlung schon an DATEV übergeben, bleibt sie stehen: die Rücklastschrift
 * wird als Rückbuchung zugeordnet, die der nächste Zahlungsexport als Gegenbuchung übergibt.
 */
export async function bookReturn(tx: Tx, user: UserContext, lineId: number, paymentId: number) {
  const [line] = await tx.select().from(bankStatementLines).where(eq(bankStatementLines.id, lineId)).for('update');
  if (!line || (line.companyId != null && !user.companyIds.includes(line.companyId))) throw new UserError('Kontoumsatz nicht gefunden', 404);
  if (!(num(line.amount) < 0)) throw new UserError('Eine Rücklastschrift ist eine Abbuchung', 409);
  if (line.state !== 'open') throw new UserError('Der Umsatz ist schon zugeordnet oder abgelegt', 409);
  const [p] = await tx
    .select({ id: invoicePayments.id, amount: sql<string>`${invoicePayments.amount} + ${invoicePayments.fee}`, bankLineId: invoicePayments.bankLineId, invoiceId: invoicePayments.invoiceId, number: invoices.number, companyId: invoices.companyId })
    .from(invoicePayments)
    .innerJoin(invoices, eq(invoices.id, invoicePayments.invoiceId))
    .where(eq(invoicePayments.id, paymentId));
  if (!p || (p.companyId != null && !user.companyIds.includes(p.companyId)) || p.companyId !== line.companyId) throw new UserError('Zahlung nicht gefunden', 404);
  if (Math.abs(num(p.amount) - Math.abs(num(line.amount))) >= 0.005) {
    throw new UserError(`Die Rücklastschrift (${eur(Math.abs(num(line.amount)))}) passt nicht zur Zahlung (${eur(num(p.amount))})`, 409);
  }
  const reason = returnReasonText(line.returnReason);
  const day = line.bookingDate.split('-').reverse().join('.');
  // Teil einer Sammelgutschrift (der Umsatz trägt weitere Einzüge): Die Gutschrift bleibt stehen, also auch die Zahlung –
  // die Rücklastschrift wird als Rückbuchung zugeordnet, beide Umsätze bleiben ausgeglichen
  const [orig] = p.bankLineId ? await tx.select({ amount: bankStatementLines.amount }).from(bankStatementLines).where(eq(bankStatementLines.id, p.bankLineId)) : [];
  const shared = !!orig && Math.abs(num(orig.amount)) - num(p.amount) > 0.005;
  const exported = await paymentExported(tx, p.id);
  if (exported || shared) {
    // schon an DATEV übergeben: Zahlung bleibt stehen, die Rücklastschrift wird als Rückbuchung zugeordnet (Gegenbuchung im nächsten Export)
    await reversePayment(tx, user, p.id, {
      date: line.bookingDate,
      bankLineId: line.id,
      note: `Rücklastschrift${reason ? ` (${reason})` : ''}`,
      ...(exported ? {} : { why: 'die Sammelgutschrift der Bank bleibt stehen, die Rücklastschrift hebt den Einzug auf' }),
    });
    await tx.insert(messages).values({
      model: 'invoice',
      recordId: p.invoiceId,
      body: `Rücklastschrift am ${day}${reason ? ` (${reason})` : ''} – die Rechnung ist wieder offen.`,
      createdBy: user.id,
    });
    await tx
      .update(bankStatementLines)
      .set({ note: `Rücklastschrift zu ${p.number}${reason ? ` (${reason})` : ''} – zurückgebucht`.slice(0, 300), suggestions: [], updatedBy: user.id, updatedAt: new Date() })
      .where(eq(bankStatementLines.id, line.id));
    return { invoiceId: p.invoiceId, number: p.number, mode: 'reversed' as const };
  }
  await removePayment(tx, user, p.id);
  await tx.insert(messages).values({
    model: 'invoice',
    recordId: p.invoiceId,
    body: `Rücklastschrift am ${day}${reason ? ` (${reason})` : ''}: Zahlung über ${eur(num(p.amount))} zurückgenommen – die Rechnung ist wieder offen.`,
    createdBy: user.id,
  });
  const note = `Rücklastschrift zu ${p.number}${reason ? ` (${reason})` : ''} – Zahlung zurückgenommen`.slice(0, 300);
  await tx.update(bankStatementLines).set({ state: 'ignored', note, suggestions: [], updatedBy: user.id, updatedAt: new Date() }).where(eq(bankStatementLines.id, line.id));
  if (p.bankLineId) {
    // der ursprüngliche Zahlungseingang ist durch die Rückbuchung aufgehoben
    await tx
      .update(bankStatementLines)
      .set({ state: 'ignored', note: `durch Rücklastschrift vom ${day} aufgehoben (${p.number})`.slice(0, 300), updatedBy: user.id, updatedAt: new Date() })
      .where(eq(bankStatementLines.id, p.bankLineId));
  }
  // open_count pflegt der Trigger bank_line_state_changed
  return { invoiceId: p.invoiceId, number: p.number, mode: 'removed' as const };
}

/** Zuordnung ausführen: Zahlungen anlegen bzw. Eingangsrechnungen als bezahlt markieren. */
type AssignItem = { model: 'invoice' | 'vendor_bill' | 'debit' | 'debit_run' | 'transfer' | 'transfer_run'; id: number; amount?: number; writeoff?: number; writeoffReason?: PaymentInput['writeoffReason'] };

export async function assignLine(tx: Tx, user: UserContext, lineId: number, items: AssignItem[]) {
  const [line] = await tx.select().from(bankStatementLines).where(eq(bankStatementLines.id, lineId)).for('update');
  if (!line) throw new UserError('Kontoumsatz nicht gefunden', 404);
  if (line.companyId != null && !user.companyIds.includes(line.companyId)) throw new UserError('Kontoumsatz nicht gefunden', 404);
  // Verrechnung (Logikprüfung 2, Punkt 6): Belege in Gegenrichtung zum Umsatz – z. B. die Gutschrift in „Rechnung minus Gutschrift“ –
  // zuerst zuordnen, sie machen den Umsatz für die übrigen Belege frei. Netto muss die Richtung des Umsatzes herauskommen.
  const opposite = new Set<(typeof items)[number]>();
  for (const it of items) if ((await itemInflow(tx, it)) === !(num(line.amount) > 0)) opposite.add(it);
  const ordered = [...items.filter((i) => opposite.has(i)), ...items.filter((i) => !opposite.has(i))];
  let done = 0;
  for (const it of ordered) {
    if (it.model === 'debit' || it.model === 'debit_run') {
      done += await linkDebit(tx, user, line, it.model, it.id);
      continue;
    }
    if (it.model === 'transfer' || it.model === 'transfer_run') {
      done += await linkTransfer(tx, user, line, it.model, it.id);
      continue;
    }
    if (it.model === 'vendor_bill') {
      // Belege fremder Unternehmen gelten wie in den Listen als nicht vorhanden (dieselbe Antwort wie für eine unbekannte Nummer)
      const [b] = await tx.select().from(vendorBills).where(and(eq(vendorBills.id, it.id), or(isNull(vendorBills.companyId), inArray(vendorBills.companyId, user.companyIds))));
      if (!b) throw new UserError('Eingangsrechnung nicht gefunden', 404);
      if (line.companyId != null && b.companyId !== line.companyId) throw new UserError('Kontoumsatz und Eingangsrechnung gehören zu verschiedenen Unternehmen', 409);
      const [cur] = await tx.select({ matched: bankStatementLines.matchedAmount }).from(bankStatementLines).where(eq(bankStatementLines.id, lineId));
      const free = r2(Math.abs(num(line.amount)) - num(cur.matched));
      if (free <= 0 && !opposite.has(it)) throw new UserError('Der Umsatz ist schon vollständig zugeordnet', 409);
      // Skonto/Abzug: der Rest gilt als ausgeglichen; ohne Betrag so viel wie frei und offen ist (Teilzahlung möglich), in
      // Gegenrichtung (Verrechnung) der ganze offene Betrag. Grenzen (höchstens offen, Skonto kleiner als die Rechnung) prüft die Datenbank.
      const discount = r2(Math.max(0, it.writeoff ?? 0));
      // fällig = offen ohne laufenden Sicherheitseinbehalt (ist nur noch der Einbehalt offen: dieser)
      const residual = Math.abs(num(b.amountResidual));
      const due = Math.abs(num(b.amountDue)) > 0 ? Math.abs(num(b.amountDue)) : residual;
      // Bauleistung ohne Freistellung: überwiesen sind 85 %, die 15 % Bauabzugsteuer gelten mit der Zahlung als ausgeglichen
      const decision = num(b.amountTotal) > 0 ? await constructionTaxFor(tx, b, line.bookingDate) : { withhold: false };
      const rest = r2(due - discount);
      const cashRest = decision.withhold ? splitGross(rest).cash : rest;
      const amount = it.amount ?? (opposite.has(it) ? cashRest : Math.min(free, cashRest));
      let tax = decision.withhold ? splitCash(amount).tax : 0;
      // ganz ohne Abzug überwiesen (mehr als nach Abzug offen): keine Steuer – die Datenbank würde sonst ablehnen
      if (tax > 0 && r2(amount + tax + discount) > residual + 0.005) tax = 0;
      await addVendorPayment(tx, user, b.id, { date: line.bookingDate, amount, discount, taxWithheld: tax, bankLineId: lineId });
      done++;
      continue;
    }
    const [found] = await tx
      .select({ inv: invoices, taken: skontoTakenSql() })
      .from(invoices)
      .where(and(eq(invoices.id, it.id), or(isNull(invoices.companyId), inArray(invoices.companyId, user.companyIds))));
    const inv: InvoiceWithSkonto | undefined = found && { ...found.inv, skontoTaken: num(found.taken) };
    if (!inv) throw new UserError('Rechnung nicht gefunden', 404);
    const [cur] = await tx.select({ matched: bankStatementLines.matchedAmount }).from(bankStatementLines).where(eq(bankStatementLines.id, lineId));
    const free = r2(Math.abs(num(line.amount)) - num(cur.matched));
    if (free <= 0 && !opposite.has(it)) throw new UserError('Der Umsatz ist schon vollständig zugeordnet', 409);
    const amount = it.amount ?? (opposite.has(it) ? dueWithFees(inv) : Math.min(free, dueWithFees(inv)));
    let p: PaymentInput;
    if (it.writeoff !== undefined) {
      // ausdrücklich gewählt; ein Überschuss über den offenen Betrag gleicht offene Mahngebühren aus
      const fee = !(it.writeoff > 0) && amount > num(inv.amountResidual) ? Math.min(openFees(inv), r2(amount - num(inv.amountResidual))) : 0;
      p = { date: it.writeoffReason === 'skonto' ? skontoDay(line) : line.bookingDate, amount: r2(amount - fee), fee, writeoff: it.writeoff, writeoffReason: it.writeoffReason };
    } else p = settle(inv, amount, line.bookingDate, skontoDay(line));
    await addPayment(tx, user, inv.id, { ...p, bankLineId: lineId });
    done++;
  }
  if (opposite.size) {
    // dieselbe Regel prüft die Datenbank beim Abschluss (bank_line_net_check); hier mit verständlicher Meldung vorab
    const [after] = await tx.select({ matched: bankStatementLines.matchedAmount }).from(bankStatementLines).where(eq(bankStatementLines.id, lineId));
    if (!(num(after.matched) > 0.005)) {
      throw new UserError(
        num(line.amount) > 0
          ? 'Gutschriften, Erstattungen und Lieferantenrechnungen gleicht ein Zahlungseingang nur zusammen mit Rechnungen aus, die sie übersteigen (Verrechnung) – bitte die Rechnung mit auswählen'
          : 'Kundenrechnungen und Gutschriften von Lieferanten gleicht eine Abbuchung nur zusammen mit Belegen aus, die sie übersteigen (Verrechnung) – bitte die Eingangsrechnung mit auswählen',
        409,
      );
    }
  }
  return done;
}

/** Fließt mit dem Beleg Geld auf das Konto? Kundenrechnung und Gutschrift des Lieferanten ja; Erstattung an Kunden und Eingangsrechnung nein. */
async function itemInflow(tx: Tx, it: { model: string; id: number }) {
  if (it.model === 'debit' || it.model === 'debit_run') return true;
  if (it.model === 'transfer' || it.model === 'transfer_run') return false;
  if (it.model === 'vendor_bill') {
    const [b] = await tx.select({ total: vendorBills.amountTotal }).from(vendorBills).where(eq(vendorBills.id, it.id));
    return !!b && num(b.total) < 0;
  }
  const [inv] = await tx.select({ kind: invoices.kind, amountTotal: invoices.amountTotal }).from(invoices).where(eq(invoices.id, it.id));
  return !!inv && !isRefund(inv);
}

/**
 * Einzüge eines Lastschrift-Laufs mit dem Kontoumsatz verknüpfen (debit = eine Zahlung, debit_run = alle noch nicht verknüpften
 * Einzüge des Laufs). Es entsteht keine neue Zahlung; Richtung, Unternehmen und freien Betrag prüft die Datenbank.
 */
async function linkDebit(tx: Tx, user: UserContext, line: Line, model: 'debit' | 'debit_run', id: number) {
  const pays = (
    await tx.execute(sql`
      SELECT p.id, p.invoice_id, (p.amount + p.fee)::float8 AS amount, r.number AS run
      FROM invoice_payments p JOIN debit_run_lines dl ON dl.id = p.debit_run_line_id JOIN debit_runs r ON r.id = dl.run_id
      WHERE ${model === 'debit' ? sql`p.id = ${id}` : sql`r.id = ${id}`} AND r.state = 'done'
        AND p.reversal_of_id IS NULL AND p.bank_line_id IS NULL AND NOT EXISTS (SELECT 1 FROM invoice_payments rv WHERE rv.reversal_of_id = p.id)
        AND (p.company_id IS NULL OR p.company_id = ANY(${`{${user.companyIds.filter(Number.isInteger).join(',')}}`}::int[]))
      ORDER BY p.id`)
  ).rows as { id: number; invoice_id: number; amount: number; run: string }[];
  if (!pays.length) throw new UserError(model === 'debit' ? 'Der Einzug ist nicht (mehr) offen oder schon mit einem Umsatz verknüpft' : 'Der Lauf hat keine offenen Einzüge mehr', 409);
  for (const p of pays) {
    await tx.update(invoicePayments).set({ bankLineId: line.id, updatedBy: user.id, updatedAt: new Date() }).where(eq(invoicePayments.id, Number(p.id)));
    await tx.insert(messages).values({
      model: 'invoice',
      recordId: Number(p.invoice_id),
      body: `Lastschrift-Einzug über ${eur(Number(p.amount))} (${p.run}) laut Kontoauszug am ${de(line.bookingDate)} gutgeschrieben.`,
      createdBy: user.id,
    });
  }
  return pays.length;
}

/**
 * Überweisungen eines Zahlungslaufs mit dem Kontoumsatz verknüpfen (transfer = eine Zahlung, transfer_run = alle noch nicht
 * verknüpften Überweisungen des Laufs). Es entsteht keine neue Zahlung; Richtung, Unternehmen und freien Betrag prüft die Datenbank.
 */
async function linkTransfer(tx: Tx, user: UserContext, line: Line, model: 'transfer' | 'transfer_run', id: number) {
  const pays = (
    await tx.execute(sql`
      SELECT p.id, p.bill_id, p.amount::float8 AS amount, r.number AS run
      FROM vendor_bill_payments p JOIN payment_run_lines rl ON rl.id = p.payment_run_line_id JOIN payment_runs r ON r.id = rl.run_id
      WHERE ${model === 'transfer' ? sql`p.id = ${id}` : sql`r.id = ${id}`} AND r.state = 'done'
        AND p.reversal_of_id IS NULL AND p.bank_line_id IS NULL AND NOT EXISTS (SELECT 1 FROM vendor_bill_payments rv WHERE rv.reversal_of_id = p.id)
        AND (p.company_id IS NULL OR p.company_id = ANY(${`{${user.companyIds.filter(Number.isInteger).join(',')}}`}::int[]))
      ORDER BY p.id`)
  ).rows as { id: number; bill_id: number; amount: number; run: string }[];
  if (!pays.length) throw new UserError(model === 'transfer' ? 'Die Überweisung ist nicht (mehr) offen oder schon mit einem Umsatz verknüpft' : 'Der Zahlungslauf hat keine offenen Überweisungen mehr', 409);
  for (const p of pays) {
    await tx.update(vendorBillPayments).set({ bankLineId: line.id, updatedBy: user.id, updatedAt: new Date() }).where(eq(vendorBillPayments.id, Number(p.id)));
    await tx.insert(messages).values({
      model: 'vendor_bill',
      recordId: Number(p.bill_id),
      body: `Überweisung über ${eur(Number(p.amount))} (${p.run}) laut Kontoauszug am ${de(line.bookingDate)} abgebucht.`,
      createdBy: user.id,
    });
  }
  return pays.length;
}

export async function unassignLine(tx: Tx, user: UserContext, lineId: number) {
  const pays = await tx.select({ id: invoicePayments.id, debitRunLineId: invoicePayments.debitRunLineId, reversalOfId: invoicePayments.reversalOfId, invoiceId: invoicePayments.invoiceId }).from(invoicePayments).where(eq(invoicePayments.bankLineId, lineId));
  for (const p of pays) {
    if (p.debitRunLineId && !p.reversalOfId) {
      // Einzug eines Lastschrift-Laufs: nur die Verknüpfung lösen, die Zahlung hat der Lauf gebucht
      await tx.update(invoicePayments).set({ bankLineId: null, updatedBy: user.id, updatedAt: new Date() }).where(eq(invoicePayments.id, p.id));
      await tx.insert(messages).values({ model: 'invoice', recordId: p.invoiceId, body: 'Verknüpfung des Lastschrift-Einzugs mit dem Kontoumsatz gelöst – der Einzug bleibt gebucht.', createdBy: user.id });
    } else await removePayment(tx, user, p.id);
  }
  // Zahlungen an Lieferanten: schon an DATEV übergebene lehnt die Datenbank ab (Rückbuchung an der Zahlung)
  const vpays = await tx
    .select({ id: vendorBillPayments.id, billId: vendorBillPayments.billId, runLineId: vendorBillPayments.paymentRunLineId, reversalOfId: vendorBillPayments.reversalOfId })
    .from(vendorBillPayments)
    .where(eq(vendorBillPayments.bankLineId, lineId));
  for (const p of vpays) {
    if (p.runLineId && !p.reversalOfId) {
      // Überweisung eines Zahlungslaufs: nur die Verknüpfung lösen, die Zahlung hat der Lauf gebucht
      await tx.update(vendorBillPayments).set({ bankLineId: null, updatedBy: user.id, updatedAt: new Date() }).where(eq(vendorBillPayments.id, p.id));
      await tx.insert(messages).values({ model: 'vendor_bill', recordId: p.billId, body: 'Verknüpfung der Überweisung mit dem Kontoumsatz gelöst – die Zahlung bleibt gebucht.', createdBy: user.id });
    } else await removeVendorPayment(tx, user, p.id);
  }
  return pays.length + vpays.length;
}

/** Offene Umsätze zuordnen, wo es eindeutig ist; sonst Vorschläge speichern. Liefert die Zahl der zugeordneten Umsätze. */
export async function autoMatch(tx: Tx, user: UserContext, where: { statementId?: number; lineIds?: number[] } = {}) {
  const lines = await tx
    .select()
    .from(bankStatementLines)
    .where(
      and(
        inArray(bankStatementLines.state, ['open', 'partial']),
        where.statementId ? eq(bankStatementLines.statementId, where.statementId) : sql`true`,
        where.lineIds?.length ? inArray(bankStatementLines.id, where.lineIds) : sql`true`,
        bankStatementLines.companyId ? inArray(bankStatementLines.companyId, user.companyIds) : sql`true`,
      ),
    )
    .orderBy(bankStatementLines.bookingDate, bankStatementLines.id);
  let matched = 0;
  for (const line of lines) {
    const { items, partnerId } = await suggestionsFor(tx, line);
    // Rücklastschriften werden nie automatisch gebucht (eine Zahlung nimmt ein Mensch zurück)
    const sure = items.filter((i) => i.sure && i.model !== 'return');
    if (sure.length && line.state === 'open') {
      await assignLine(
        tx,
        user,
        line.id,
        sure.flatMap((s): AssignItem[] =>
          s.model === 'set'
            ? (s.items ?? [])
            : [{ model: s.model as AssignItem['model'], id: s.id, amount: s.amount, writeoff: s.writeoff, writeoffReason: s.writeoff ? (s.writeoffReason ?? 'skonto') : null }],
        ),
      );
      matched++;
      const [after] = await tx.select().from(bankStatementLines).where(eq(bankStatementLines.id, line.id));
      const rest = r2(Math.abs(num(after.amount)) - num(after.matchedAmount));
      await tx
        .update(bankStatementLines)
        .set({ partnerId, suggestions: [], note: rest > 0 ? `automatisch zugeordnet – ${eur(rest)} noch frei` : 'automatisch zugeordnet' })
        .where(eq(bankStatementLines.id, line.id));
    } else {
      await tx.update(bankStatementLines).set({ partnerId, suggestions: items }).where(eq(bankStatementLines.id, line.id));
    }
  }
  return matched;
}
