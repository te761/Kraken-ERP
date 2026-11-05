/**
 * E-Rechnungen lesen: XRechnung und ZUGFeRD/Factur-X (UN/CEFACT CII) sowie XRechnung in UBL (Invoice/CreditNote).
 * Liefert exakte Daten – keine Texterkennung nötig. XML-Parser: fast-xml-parser (MIT), ohne Entitäten-Auflösung.
 */
import { XMLParser } from 'fast-xml-parser';

export interface EInvoiceLine {
  description: string;
  sellerCode: string | null;
  quantity: number;
  unitCode: string | null;
  unitPrice: number;
  net: number;
  taxRate: number;
}

export interface EInvoice {
  format: 'CII' | 'UBL';
  isCreditNote: boolean;
  number: string | null;
  issueDate: string | null;
  dueDate: string | null;
  currency: string | null;
  orderRef: string | null;
  buyerRef: string | null;
  seller: { name: string | null; vatId: string | null; email: string | null; iban: string | null };
  reverseCharge: boolean;
  net: number | null;
  tax: number | null;
  gross: number | null;
  lines: EInvoiceLine[];
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@',
  removeNSPrefix: true,
  parseTagValue: false,
  processEntities: false,
  isArray: (name) =>
    ['IncludedSupplyChainTradeLineItem', 'ApplicableTradeTax', 'SpecifiedTaxRegistration', 'InvoiceLine', 'CreditNoteLine', 'TaxSubtotal', 'PaymentMeans', 'SpecifiedTradeSettlementPaymentMeans', 'TaxTotal', 'TaxTotalAmount'].includes(name),
});

type Node = Record<string, unknown> | string | undefined;

/** Pfad wie „a.b.c“; Arrays → erstes Element */
function at(node: unknown, path: string): Node {
  let cur: unknown = node;
  for (const key of path.split('.')) {
    if (Array.isArray(cur)) cur = cur[0];
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return Array.isArray(cur) ? cur[0] : (cur as Node);
}
function text(node: unknown, path?: string): string | null {
  const n = path ? at(node, path) : node;
  if (n === undefined || n === null) return null;
  const v = typeof n === 'object' ? (n as Record<string, unknown>)['#text'] : n;
  const s = v === undefined || v === null ? '' : String(v).trim();
  return s || null;
}
function attr(node: unknown, path: string, name: string): string | null {
  const n = at(node, path);
  return n && typeof n === 'object' ? ((n as Record<string, unknown>)[`@${name}`] as string) ?? null : null;
}
const num = (v: string | null) => (v === null || v === '' || isNaN(Number(v)) ? null : Number(v));
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);

/** CII-Datum (Format 102: JJJJMMTT) → ISO */
function ciiDate(v: string | null) {
  if (!v) return null;
  const m = /^(\d{4})(\d{2})(\d{2})/.exec(v.replace(/-/g, ''));
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}
const isoDate = (v: string | null) => (v && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);

/** Ist das eine E-Rechnung? Dann gelesen, sonst null. */
export function parseEInvoice(xml: string | Buffer): EInvoice | null {
  const s = (typeof xml === 'string' ? xml : xml.toString('utf8')).replace(/^﻿/, '');
  if (!/<(\w+:)?(CrossIndustryInvoice|Invoice|CreditNote)[\s>]/.test(s)) return null;
  // Keine DTDs/Entitäten (XXE) – E-Rechnungen brauchen keine
  if (/<!DOCTYPE/i.test(s)) return null;
  let doc: Record<string, unknown>;
  try {
    doc = parser.parse(s);
  } catch {
    return null;
  }
  if (doc.CrossIndustryInvoice) return cii(doc.CrossIndustryInvoice as Record<string, unknown>);
  if (doc.Invoice) return ubl(doc.Invoice as Record<string, unknown>, false);
  if (doc.CreditNote) return ubl(doc.CreditNote as Record<string, unknown>, true);
  return null;
}

function cii(d: Record<string, unknown>): EInvoice {
  const tx = at(d, 'SupplyChainTradeTransaction') as Record<string, unknown>;
  const agreement = at(tx, 'ApplicableHeaderTradeAgreement');
  const settlement = at(tx, 'ApplicableHeaderTradeSettlement') as Record<string, unknown>;
  const seller = at(agreement, 'SellerTradeParty') as Record<string, unknown>;
  const vat = arr(seller?.SpecifiedTaxRegistration).map((r) => ({ id: text(r, 'ID'), scheme: attr(r, 'ID', 'schemeID') }));
  const sums = at(settlement, 'SpecifiedTradeSettlementHeaderMonetarySummation');
  const taxes = arr(settlement?.ApplicableTradeTax);
  const typeCode = text(d, 'ExchangedDocument.TypeCode');
  // mehrere TaxTotalAmount (Währungen) möglich – die in Rechnungswährung nehmen
  const currency = text(settlement, 'InvoiceCurrencyCode');
  const taxTotals = arr((sums as Record<string, unknown>)?.TaxTotalAmount);
  const taxTotal = taxTotals.find((t) => !currency || attr({ x: t }, 'x', 'currencyID') === currency || attr({ x: t }, 'x', 'currencyID') === null) ?? taxTotals[0];
  const lines: EInvoiceLine[] = arr(tx?.IncludedSupplyChainTradeLineItem).map((li) => {
    const qty = num(text(li, 'SpecifiedLineTradeDelivery.BilledQuantity')) ?? 1;
    const net = num(text(li, 'SpecifiedLineTradeSettlement.SpecifiedTradeSettlementLineMonetarySummation.LineTotalAmount')) ?? 0;
    const price = num(text(li, 'SpecifiedLineTradeAgreement.NetPriceProductTradePrice.ChargeAmount'));
    const basis = num(text(li, 'SpecifiedLineTradeAgreement.NetPriceProductTradePrice.BasisQuantity')) || 1;
    return {
      description: text(li, 'SpecifiedTradeProduct.Name') ?? 'Position',
      sellerCode: text(li, 'SpecifiedTradeProduct.SellerAssignedID'),
      quantity: qty,
      unitCode: attr(li, 'SpecifiedLineTradeDelivery.BilledQuantity', 'unitCode'),
      unitPrice: price !== null ? price / basis : qty ? net / qty : net,
      net,
      taxRate: num(text(li, 'SpecifiedLineTradeSettlement.ApplicableTradeTax.RateApplicablePercent')) ?? 0,
    };
  });
  return {
    format: 'CII',
    isCreditNote: typeCode === '381',
    number: text(d, 'ExchangedDocument.ID'),
    issueDate: ciiDate(text(d, 'ExchangedDocument.IssueDateTime.DateTimeString')),
    dueDate: ciiDate(text(settlement, 'SpecifiedTradePaymentTerms.DueDateDateTime.DateTimeString')),
    currency,
    orderRef: text(agreement, 'BuyerOrderReferencedDocument.IssuerAssignedID'),
    buyerRef: text(agreement, 'BuyerReference'),
    seller: {
      name: text(seller, 'Name'),
      vatId: vat.find((v) => v.scheme === 'VA')?.id ?? null,
      email: text(seller, 'URIUniversalCommunication.URIID') ?? text(seller, 'DefinedTradeContact.EmailURIUniversalCommunication.URIID'),
      iban: text(settlement, 'SpecifiedTradeSettlementPaymentMeans.PayeePartyCreditorFinancialAccount.IBANID'),
    },
    reverseCharge: taxes.some((t) => text(t, 'CategoryCode') === 'AE'),
    net: num(text(sums, 'TaxBasisTotalAmount')) ?? num(text(sums, 'LineTotalAmount')),
    tax: num(text(taxTotal)),
    gross: num(text(sums, 'GrandTotalAmount')),
    lines,
  };
}

function ubl(d: Record<string, unknown>, credit: boolean): EInvoice {
  const party = at(d, 'AccountingSupplierParty.Party');
  const sums = at(d, 'LegalMonetaryTotal');
  const subtotals = arr(at(d, 'TaxTotal') && (at(d, 'TaxTotal') as Record<string, unknown>).TaxSubtotal);
  const lines: EInvoiceLine[] = arr(credit ? d.CreditNoteLine : d.InvoiceLine).map((li) => {
    const qtyPath = credit ? 'CreditedQuantity' : 'InvoicedQuantity';
    const qty = num(text(li, qtyPath)) ?? 1;
    const net = num(text(li, 'LineExtensionAmount')) ?? 0;
    const price = num(text(li, 'Price.PriceAmount'));
    const basis = num(text(li, 'Price.BaseQuantity')) || 1;
    return {
      description: text(li, 'Item.Name') ?? text(li, 'Item.Description') ?? 'Position',
      sellerCode: text(li, 'Item.SellersItemIdentification.ID'),
      quantity: qty,
      unitCode: attr(li, qtyPath, 'unitCode'),
      unitPrice: price !== null ? price / basis : qty ? net / qty : net,
      net,
      taxRate: num(text(li, 'Item.ClassifiedTaxCategory.Percent')) ?? 0,
    };
  });
  const vatId = [text(party, 'PartyTaxScheme.CompanyID')].find((v) => v && /^[A-Z]{2}/.test(v)) ?? null;
  return {
    format: 'UBL',
    isCreditNote: credit,
    number: text(d, 'ID'),
    issueDate: isoDate(text(d, 'IssueDate')),
    dueDate: isoDate(text(d, 'DueDate')) ?? isoDate(text(d, 'PaymentMeans.PaymentDueDate')),
    currency: text(d, 'DocumentCurrencyCode'),
    orderRef: text(d, 'OrderReference.ID'),
    buyerRef: text(d, 'BuyerReference'),
    seller: {
      name: text(party, 'PartyLegalEntity.RegistrationName') ?? text(party, 'PartyName.Name'),
      vatId,
      email: text(party, 'Contact.ElectronicMail') ?? (attr(party, 'EndpointID', 'schemeID') === 'EM' ? text(party, 'EndpointID') : null),
      iban: text(d, 'PaymentMeans.PayeeFinancialAccount.ID'),
    },
    reverseCharge: subtotals.some((t) => text(t, 'TaxCategory.ID') === 'AE'),
    net: num(text(sums, 'TaxExclusiveAmount')) ?? num(text(sums, 'LineExtensionAmount')),
    tax: num(text(d, 'TaxTotal.TaxAmount')),
    gross: num(text(sums, 'TaxInclusiveAmount')) ?? num(text(sums, 'PayableAmount')),
    lines,
  };
}
