/**
 * Steuerabzug bei Bauleistungen (§§ 48–48d EStG) und Sicherheitseinbehalt – was beim Zahlen einer Eingangsrechnung gilt.
 *
 * Bauleistung (Eingangsrechnung „Bauleistung“, Vorgabe vom Lieferanten): von jeder Zahlung behalten wir 15 % der Gegenleistung
 * (Zahlung samt Abzug, also brutto) ein und führen sie an das Finanzamt des Lieferanten ab. Kein Abzug, wenn am Zahltag
 *  - eine gültige Freistellungsbescheinigung vorliegt (allgemein oder für die Bestellung der Rechnung), oder
 *  - die Gegenleistungen an den Lieferanten im Kalenderjahr voraussichtlich die Freigrenze nicht übersteigen
 *    (Einstellung am Unternehmen, Standard 5.000 €): gezahlt im Jahr plus alles, was bei ihm noch offen ist.
 * Die Datenbank prüft nur die 15 % (vendor_bill_payment_tax) und führt die Anmeldungen je Monat (construction_tax_returns).
 *
 * Sicherheitseinbehalt: überwiesen wird `amount_due` (offen ohne Einbehalt); der Einbehalt erst nach „Einbehalt freigeben“.
 */
import { and, desc, eq, isNull, lte, gte, or, sql } from 'drizzle-orm';
import type { Tx } from '../db/client';
import { companies, taxExemptions, vendorBills } from '../db/schema';

export const CONSTRUCTION_TAX_RATE = 0.15;

const r2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => Number(v ?? 0) || 0;
const eur = (n: number) => n.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
const de = (iso: string) => iso.split('-').reverse().join('.');

/** Gegenleistung (brutto) → Steuerabzug und Überweisung */
export function splitGross(gross: number) {
  const tax = r2(gross * CONSTRUCTION_TAX_RATE);
  return { tax, cash: r2(gross - tax) };
}

/** Überweisung (85 %) → Steuerabzug und Gegenleistung */
export function splitCash(cash: number) {
  const tax = r2((cash * CONSTRUCTION_TAX_RATE) / (1 - CONSTRUCTION_TAX_RATE));
  return { tax, gross: r2(cash + tax) };
}

type Bill = Pick<typeof vendorBills.$inferSelect, 'id' | 'partnerId' | 'purchaseOrderId' | 'companyId' | 'constructionTax' | 'amountTotal'>;

export interface TaxDecision {
  /** 15 % einbehalten? */
  withhold: boolean;
  /** warum (für Meldungen und den Verlauf) */
  reason: string;
  /** Freigrenze überschritten, frühere Zahlungen im Jahr ohne Abzug: Hinweis */
  warning?: string;
}

/** Gilt am Tag `day` der Steuerabzug für Zahlungen auf diese Eingangsrechnung? */
export async function constructionTaxFor(tx: Tx, bill: Bill, day: string): Promise<TaxDecision> {
  if (!bill.constructionTax || !bill.partnerId || num(bill.amountTotal) <= 0) return { withhold: false, reason: 'keine Bauleistung' };
  const [ex] = await tx
    .select()
    .from(taxExemptions)
    .where(
      and(
        eq(taxExemptions.partnerId, bill.partnerId),
        eq(taxExemptions.active, true),
        lte(taxExemptions.validFrom, day),
        gte(taxExemptions.validUntil, day),
        bill.purchaseOrderId ? or(isNull(taxExemptions.purchaseOrderId), eq(taxExemptions.purchaseOrderId, bill.purchaseOrderId)) : isNull(taxExemptions.purchaseOrderId),
      ),
    )
    .orderBy(desc(taxExemptions.validUntil))
    .limit(1);
  if (ex) return { withhold: false, reason: `Freistellungsbescheinigung Nr. ${ex.number} gültig bis ${de(ex.validUntil)}` };

  const [c] = bill.companyId ? await tx.select({ limit: companies.constructionTaxLimit }).from(companies).where(eq(companies.id, bill.companyId)) : [];
  const limit = num(c?.limit ?? 5000);
  const year = day.slice(0, 4);
  // Gegenleistungen im Kalenderjahr: gezahlt (samt Abzug) plus alles, was beim Lieferanten noch offen ist
  const [row] = (
    await tx.execute(sql`
      SELECT coalesce((SELECT sum(p.amount + p.tax_withheld) FROM vendor_bill_payments p JOIN vendor_bills b ON b.id = p.bill_id
                       WHERE b.partner_id = ${bill.partnerId} AND b.construction_tax AND extract(year FROM p.date) = ${Number(year)}), 0)::float8 AS paid,
             coalesce((SELECT sum(p.amount) FROM vendor_bill_payments p JOIN vendor_bills b ON b.id = p.bill_id
                       WHERE b.partner_id = ${bill.partnerId} AND b.construction_tax AND extract(year FROM p.date) = ${Number(year)}
                         AND p.tax_withheld = 0 AND p.amount > 0 AND p.reversal_of_id IS NULL
                         -- mit gültiger Freistellung am Zahltag war kein Abzug nötig
                         AND NOT EXISTS (SELECT 1 FROM tax_exemptions e WHERE e.partner_id = b.partner_id AND e.active
                                           AND p.date BETWEEN e.valid_from AND e.valid_until
                                           AND (e.purchase_order_id IS NULL OR e.purchase_order_id = b.purchase_order_id))), 0)::float8 AS untaxed,
             coalesce((SELECT sum(b.amount_residual) FROM vendor_bills b
                       WHERE b.partner_id = ${bill.partnerId} AND b.construction_tax AND b.active AND b.state = 'approved' AND b.amount_residual > 0), 0)::float8 AS open`)
  ).rows as { paid: number; untaxed: number; open: number }[];
  const expected = r2(row.paid + row.open);
  if (expected <= limit) {
    return { withhold: false, reason: `Freigrenze ${eur(limit)} im Jahr ${year} voraussichtlich nicht überschritten (gezahlt und offen ${eur(expected)})` };
  }
  return {
    withhold: true,
    reason: `keine gültige Freistellungsbescheinigung, Gegenleistungen ${year} über der Freigrenze (${eur(expected)})`,
    warning:
      row.untaxed > 0
        ? `Freigrenze überschritten – Zahlungen ${year} an diesen Lieferanten ohne Steuerabzug über ${eur(r2(row.untaxed))}: bitte mit dem Steuerbüro klären, ob der Abzug nachzuholen ist (Haftung des Auftraggebers, § 48a Abs. 3 EStG)`
        : undefined,
  };
}

/**
 * Zahlung auf eine Eingangsrechnung aufteilen. `gross` = was ausgeglichen werden soll (ohne Skonto); mit Steuerabzug geht
 * 85 % an den Lieferanten.
 */
export function payWithTax(gross: number, withhold: boolean) {
  return withhold ? { amount: splitGross(gross).cash, tax: splitGross(gross).tax } : { amount: r2(gross), tax: 0 };
}
