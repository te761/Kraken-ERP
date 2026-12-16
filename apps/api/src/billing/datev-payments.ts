/**
 * DATEV-Buchungsstapel „Zahlungen“: Bankbuchungen zu Kunden- und Lieferantenzahlungen, Skonto getrennt.
 *
 *   Kundenzahlung      Bank (S) an Debitor            Belegfeld 1 = Rechnungsnummer
 *   Erstattung         Bank (H) an Debitor            (Zahlung auf eine Gutschrift oder auf eine Rechnung mit negativem Betrag)
 *   Skonto (Kunde)     Debitor (H) an „Gewährte Skonti“ – Automatikkonto je Steuersatz, bei gemischten Sätzen anteilig
 *   Mahngebühren       Bank (S) an „Sonstige betriebliche Erträge“ (nicht umsatzsteuerbar, Schadensersatz), mit der Zahlung
 *   Lieferantenzahlung Kreditor (S) an Bank           je Zahlung (auch Teilzahlung), Belegfeld 1 = Rechnungsnummer des Lieferanten
 *   Skonto (Lieferant) Kreditor (S) an „Erhaltene Skonti“ – je Steuersatz der Eingangsrechnung anteilig
 *   Erstattung         Bank (S) an Kreditor           (Zahlung des Lieferanten auf eine Gutschrift)
 *   Bauabzugsteuer     Kreditor (S) an Konto „einbehaltene Bauabzugsteuer“ (Einstellung am Unternehmen; ohne Konto Hinweis)
 *                      – die 15 %, die wir bei Bauleistungen für den Lieferanten an sein Finanzamt abführen (§ 48 EStG)
 *   Rückbuchung        dieselben Zeilen mit vertauschtem Soll/Haben (Rücklastschrift oder storniertes Einzug nach der
 *                      Übergabe; die ursprüngliche Zahlung bleibt in DATEV stehen)
 *
 * Jede Zahlung wird nur einmal übergeben (datev_payment_items). Kleindifferenz, Forderungsausfall und vom Kunden einbehaltene
 * Bauabzugsteuer übergibt Kraken nicht, das entscheidet das Steuerbüro (Hinweis). Gedacht für Büros, die die Bank nicht selbst aus dem Kontoauszug buchen.
 */
import { eq, sql } from 'drizzle-orm';
import { UserError } from '../core/errors';
import type { Tx } from '../db/client';
import { companies } from '../db/schema';
import { checkFiscalYear, extfFile, q } from './invoicing';

const r2 = (n: number) => Math.round(n * 100) / 100;
const dec = (n: number) => n.toFixed(2).replace('.', ',');
const ddmm = (iso: string) => iso.slice(8, 10) + iso.slice(5, 7);
const de = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;

/** Konto „Gewährte Skonti“ je Steuersatz (Automatikkonten, Standardkontenrahmen) */
const SKONTO: Record<string, Record<string, string>> = {
  '03': { '19': '8736', '7': '8731', '0': '8730' },
  '04': { '19': '4736', '7': '4731', '0': '4730' },
};
/** Konto „Erhaltene Skonti“ je Steuersatz (Vorsteuer-Automatik, Standardkontenrahmen) – Skonto bei Lieferantenzahlungen */
const SKONTO_RECEIVED: Record<string, Record<string, string>> = {
  '03': { '19': '3736', '7': '3731', '0': '3730' },
  '04': { '19': '5736', '7': '5731', '0': '5730' },
};
const DEFAULT_BANK: Record<string, string> = { '03': '1200', '04': '1800' };
/** Erhaltene Mahngebühren: sonstige betriebliche Erträge ohne Umsatzsteuer */
const FEES: Record<string, string> = { '03': '2700', '04': '4830' };

export interface PaymentsResult {
  fileName: string;
  data: Buffer;
  count: number;
  lines: number;
  customerPayments: number;
  vendorPayments: number;
  /** Rückbuchungen (Gegenbuchungen zu schon übergebenen Zahlungen) */
  reversals: number;
  amountIn: number;
  amountOut: number;
  skontoAmount: number;
  invoicePaymentIds: number[];
  vendorPaymentIds: number[];
  warnings: string[];
  missingConsultant: boolean;
}

type Row = Record<string, string | number | boolean | null>;

export async function buildDatevPayments(tx: Tx, companyId: number, from: string, to: string): Promise<PaymentsResult> {
  const [company] = await tx.select().from(companies).where(eq(companies.id, companyId));
  checkFiscalYear(company, from, to);
  const chart = company.datevChart ?? '03';
  const bank = company.datevBankAccount || DEFAULT_BANK[chart] || '1200';
  const skontoAcc = SKONTO[chart] ?? SKONTO['03'];
  const feeAcc = FEES[chart] ?? FEES['03'];

  const pays = (await tx.execute(sql`
    SELECT p.id, p.date::text AS date, p.amount::float8 AS amount, p.fee::float8 AS fee, p.writeoff::float8 AS writeoff, p.writeoff_reason AS reason,
           p.reversal_of_id IS NOT NULL AS reversal,
           i.id AS invoice_id, i.number, (i.kind = 'credit_note') <> (i.amount_total < 0) AS refund, i.reverse_charge, pa.name AS partner, pa.debitor_number AS debitor
    FROM invoice_payments p
    JOIN invoices i ON i.id = p.invoice_id
    JOIN partners pa ON pa.id = i.partner_id
    WHERE p.company_id = ${companyId} AND p.date BETWEEN ${from} AND ${to}
      AND NOT EXISTS (SELECT 1 FROM datev_payment_items x WHERE x.kind = 'invoice_payment' AND x.ref_id = p.id)
    ORDER BY p.date, p.id`)).rows as Row[];
  const bills = (await tx.execute(sql`
    SELECT p.id, p.date::text AS date, p.amount::float8 AS amount, p.discount::float8 AS discount, p.tax_withheld::float8 AS tax, p.reversal_of_id IS NOT NULL AS reversal,
           b.id AS bill_id, b.reverse_charge, b.number, b.vendor_ref, pa.name AS partner, pa.creditor_number AS creditor
    FROM vendor_bill_payments p
    JOIN vendor_bills b ON b.id = p.bill_id
    JOIN partners pa ON pa.id = b.partner_id
    WHERE p.company_id = ${companyId} AND p.date BETWEEN ${from} AND ${to}
      AND NOT EXISTS (SELECT 1 FROM datev_payment_items x WHERE x.kind = 'vendor_payment' AND x.ref_id = p.id)
    ORDER BY p.date, p.id`)).rows as Row[];

  const noDeb = [...new Set(pays.filter((p) => !p.debitor).map((p) => String(p.partner)))];
  if (noDeb.length) throw new UserError(`Ohne Debitorennummer: ${noDeb.join(', ')} – bitte beim Kontakt „Ist Kunde“ setzen`, 400);
  const noCred = [...new Set(bills.filter((b) => !b.creditor).map((b) => String(b.partner)))];
  if (noCred.length) throw new UserError(`Ohne Kreditorennummer: ${noCred.join(', ')} – bitte beim Kontakt „Ist Lieferant“ setzen`, 400);

  const warnings: string[] = [];
  const lines: string[] = [];
  let amountIn = 0;
  let amountOut = 0;
  let skontoTotal = 0;
  let feeTotal = 0;
  const row = (amount: number, sh: 'S' | 'H', konto: string | number, gegen: string | number, date: string, beleg: string, text: string) =>
    [dec(amount), q(sh), q('EUR'), '', '', '', String(konto), String(gegen), '', ddmm(date), q(beleg.slice(0, 36)), '', '', q(text.slice(0, 60))].join(';');

  const flip = (sh: 'S' | 'H', rev: boolean): 'S' | 'H' => (rev ? (sh === 'S' ? 'H' : 'S') : sh);
  let reversals = 0;
  for (const p of pays) {
    // Erstattung: Gutschrift oder Rechnung mit negativem Betrag (Schlussrechnung mit Guthaben)
    const isCredit = p.refund === true;
    // Rückbuchungen sind mit negativen Beträgen gespeichert: gleiche Zeilen, Soll und Haben vertauscht
    const rev = p.reversal === true;
    if (rev) reversals++;
    const amount = Math.abs(Number(p.amount));
    if (amount > 0) {
      const what = rev ? (isCredit ? 'Rückbuchung Erstattung' : 'Rücklastschrift') : isCredit ? 'Erstattung' : 'Zahlung';
      lines.push(row(amount, flip(isCredit ? 'H' : 'S', rev), bank, String(p.debitor), String(p.date), String(p.number), `${what} ${p.partner}`));
      // Geld kommt herein: Zahlung einer Rechnung oder Rückbuchung einer Erstattung
      if (isCredit !== rev) amountOut = r2(amountOut + amount);
      else amountIn = r2(amountIn + amount);
    }
    const fee = Math.abs(Number(p.fee ?? 0));
    if (fee > 0) {
      lines.push(row(fee, flip('S', rev), bank, feeAcc, String(p.date), String(p.number), `${rev ? 'Rückbuchung Mahngebühren' : 'Mahngebühren'} ${p.partner}`));
      if (rev) amountOut = r2(amountOut + fee);
      else amountIn = r2(amountIn + fee);
      feeTotal = r2(feeTotal + (rev ? -fee : fee));
    }
    const wo = Math.abs(Number(p.writeoff));
    if (wo > 0) {
      if (p.reason === 'skonto') {
        // Skonto anteilig auf die Steuersätze der Rechnung (brutto), Rest auf den größten Anteil
        const groups = (await tx.execute(sql`SELECT tax_rate::text AS rate, sum(subtotal)::float8 AS net FROM invoice_lines WHERE invoice_id = ${Number(p.invoice_id)} AND active GROUP BY tax_rate`)).rows as Row[];
        const parts = groups.map((g) => ({ rate: p.reverse_charge ? '0' : String(Number(g.rate)), gross: p.reverse_charge ? Number(g.net) : Number(g.net) * (1 + Number(g.rate) / 100) })).filter((g) => g.gross > 0);
        const sum = parts.reduce((a, g) => a + g.gross, 0);
        const split = parts.length && sum > 0 ? parts.map((g) => ({ rate: g.rate, amount: r2((wo * g.gross) / sum) })) : [{ rate: '19', amount: wo }];
        const diff = r2(wo - split.reduce((a, g) => a + g.amount, 0));
        split.sort((a, b) => b.amount - a.amount)[0].amount = r2(split[0].amount + diff);
        for (const s of split) {
          if (s.amount <= 0) continue;
          lines.push(row(s.amount, flip(isCredit ? 'S' : 'H', rev), String(p.debitor), skontoAcc[s.rate] ?? skontoAcc['19'], String(p.date), String(p.number), `${rev ? 'Storno Skonto' : 'Skonto'} ${p.partner}`));
        }
        skontoTotal = r2(skontoTotal + (rev ? -wo : wo));
      } else if (p.reason === 'construction_tax') {
        // Anrechnung auf unsere Steuern (§ 48c EStG): Konto wählt das Steuerbüro
        warnings.push(
          `${p.number} (${p.partner}): vom Kunden einbehaltene Bauabzugsteuer über ${dec(wo)} EUR vom ${de(String(p.date))}${rev ? ' (Rückbuchung)' : ''} nicht übergeben – ` +
            'bitte im Steuerbüro als anzurechnende Bauabzugsteuer buchen lassen (Abrechnungsbeleg des Kunden beilegen).',
        );
      } else {
        const what = p.reason === 'bad_debt' ? 'Forderungsausfall' : 'Kleindifferenz';
        warnings.push(
          rev
            ? `${p.number} (${p.partner}): ${what} über ${dec(wo)} EUR wurde mit der Zahlung am ${de(String(p.date))} zurückgebucht – bitte im Steuerbüro rückgängig machen lassen.`
            : `${p.number} (${p.partner}): ${what} über ${dec(wo)} EUR vom ${de(String(p.date))} nicht übergeben – bitte im Steuerbüro ausbuchen lassen.`,
        );
      }
    }
  }
  const vSkontoAcc = SKONTO_RECEIVED[chart] ?? SKONTO_RECEIVED['03'];
  const taxAcc = company.datevConstructionTaxAccount || '';
  let taxTotal = 0;
  const missingTaxAcc: string[] = [];
  for (const b of bills) {
    // je Zahlung; Vorzeichen wie gespeichert: positiv = an den Lieferanten gezahlt, negativ = Erstattung oder Rückbuchung
    const rev = b.reversal === true;
    if (rev) reversals++;
    const amount = Number(b.amount);
    const discount = Number(b.discount ?? 0);
    const ref = String(b.vendor_ref || b.number);
    if (amount) {
      const what = rev ? 'Rückbuchung Zahlung' : amount < 0 ? 'Erstattung' : 'Zahlung';
      lines.push(row(Math.abs(amount), amount < 0 ? 'H' : 'S', String(b.creditor), bank, String(b.date), ref, `${what} ${b.partner}`));
      if (amount > 0) amountOut = r2(amountOut + amount);
      else amountIn = r2(amountIn + Math.abs(amount));
    }
    if (discount) {
      // Skonto anteilig auf die Steuersätze der Rechnung (brutto), Rest auf den größten Anteil; Kreditor an „Erhaltene Skonti“
      const d = Math.abs(discount);
      const groups = (await tx.execute(sql`SELECT tax_rate::text AS rate, sum(subtotal)::float8 AS net FROM vendor_bill_lines WHERE bill_id = ${Number(b.bill_id)} AND active GROUP BY tax_rate`)).rows as Row[];
      const parts = groups.map((g) => ({ rate: b.reverse_charge ? '0' : String(Number(g.rate)), gross: b.reverse_charge ? Number(g.net) : Number(g.net) * (1 + Number(g.rate) / 100) })).filter((g) => g.gross > 0);
      const sum = parts.reduce((a, g) => a + g.gross, 0);
      const split = parts.length && sum > 0 ? parts.map((g) => ({ rate: g.rate, amount: r2((d * g.gross) / sum) })) : [{ rate: '19', amount: d }];
      const diff = r2(d - split.reduce((a, g) => a + g.amount, 0));
      split.sort((a, c) => c.amount - a.amount)[0].amount = r2(split[0].amount + diff);
      for (const s of split) {
        if (s.amount > 0) lines.push(row(s.amount, discount < 0 ? 'H' : 'S', String(b.creditor), vSkontoAcc[s.rate] ?? vSkontoAcc['19'], String(b.date), ref, `${rev ? 'Storno Skonto' : 'Skonto'} ${b.partner}`));
      }
      if (b.reverse_charge) warnings.push(`${b.number} (${b.partner}): Skonto bei § 13b – Vorsteuer und Umsatzsteuer bitte im Steuerbüro ${rev ? 'wieder erhöhen' : 'mindern'} lassen.`);
    }
    const tax = Number(b.tax ?? 0);
    if (tax) {
      // Bauabzugsteuer: gilt gegenüber dem Lieferanten als gezahlt, geschuldet ist sie dem Finanzamt
      if (taxAcc) {
        lines.push(row(Math.abs(tax), tax < 0 ? 'H' : 'S', String(b.creditor), taxAcc, String(b.date), ref, `${rev ? 'Storno Bauabzugsteuer' : 'Bauabzugsteuer'} ${b.partner}`));
        taxTotal = r2(taxTotal + tax);
      } else {
        missingTaxAcc.push(`${ref} (${b.partner}, ${dec(tax)} EUR)`);
      }
    }
  }
  if (taxTotal) warnings.push(`Bauabzugsteuer ${dec(taxTotal)} EUR auf Konto ${taxAcc} (Verbindlichkeit gegenüber dem Finanzamt) – die Zahlung an das Finanzamt bucht das Steuerbüro aus dem Kontoauszug.`);
  if (missingTaxAcc.length) {
    warnings.push(
      `Bauabzugsteuer nicht übergeben, weil kein Konto eingetragen ist (Einstellungen › Unternehmen › DATEV-Konto Bauabzugsteuer): ${missingTaxAcc.join(', ')} – ` +
        'bitte im Steuerbüro buchen lassen, sonst bleibt beim Kreditor ein Rest offen.',
    );
  }
  if (!lines.length && !warnings.length) throw new UserError(`Im Zeitraum ${de(from)}–${de(to)} gibt es keine neuen Zahlungen zu übergeben`, 400);
  if (feeTotal) warnings.push(`Mahngebühren ${dec(feeTotal)} EUR auf Konto ${feeAcc} (sonstige betriebliche Erträge, ohne Umsatzsteuer) – das Steuerbüro kann sie umbuchen.`);
  if (reversals) warnings.push(`${reversals} Rückbuchung(en) (z. B. Rücklastschrift) als Gegenbuchung enthalten – die ursprünglichen Zahlungen wurden schon früher übergeben.`);
  warnings.unshift(`Alle Bankbuchungen laufen auf Konto ${bank}${company.datevBankAccount ? '' : ' (Standard – eigenes Konto unter Einstellungen › Unternehmen › DATEV-Bankkonto)'}.`);

  const file = extfFile(company, from, to, 'Zahlungen', 'EXTF_Zahlungen', lines, lines.length);
  return {
    fileName: file.fileName,
    data: file.data,
    count: lines.length,
    lines: lines.length,
    customerPayments: pays.filter((p) => Number(p.amount) + Number(p.fee ?? 0) > 0).length,
    reversals,
    vendorPayments: bills.filter((b) => b.reversal !== true).length,
    amountIn,
    amountOut,
    skontoAmount: skontoTotal,
    invoicePaymentIds: pays.map((p) => Number(p.id)),
    vendorPaymentIds: bills.map((b) => Number(b.id)),
    warnings,
    missingConsultant: !company.datevConsultantNumber || !company.datevClientNumber,
  };
}
