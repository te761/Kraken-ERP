/**
 * E-Rechnungen lesen: XRechnung und ZUGFeRD/Factur-X (UN/CEFACT CII) sowie XRechnung in UBL (Invoice/CreditNote).
 * Liefert exakte Daten – keine Texterkennung nötig. XML-Parser: fast-xml-parser (MIT), ohne Entitäten-Auflösung.
 */
import { XMLParser } from 'fast-xml-parser';

export interface EInvoiceLine {
  id: string | null;
  note: string | null;
  description: string;
  sellerCode: string | null;
  quantity: number;
  unitCode: string | null;
  unitPrice: number;
  net: number;
  taxRate: number;
}

export interface EParty {
  name: string | null;
  street: string | null;
  street2: string | null;
  zip: string | null;
  city: string | null;
  country: string | null;
  vatId: string | null;
  taxNumber: string | null;
  contactName: string | null;
  phone: string | null;
  email: string | null;
}

export interface ETax {
  category: string | null;
  rate: number | null;
  basis: number | null;
  amount: number | null;
  reason: string | null;
}

export interface ECharge {
  /** true = Zuschlag, false = Nachlass */
  charge: boolean;
  amount: number;
  reason: string | null;
  percent: number | null;
  taxRate: number | null;
}

export interface EInvoice {
  format: 'CII' | 'UBL';
  isCreditNote: boolean;
  typeCode: string | null;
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
  /** für die Ansicht */
  details: {
    seller: EParty;
    buyer: EParty;
    notes: string[];
    paymentTerms: string | null;
    bic: string | null;
    accountName: string | null;
    deliveryDate: string | null;
    periodStart: string | null;
    periodEnd: string | null;
    taxes: ETax[];
    charges: ECharge[];
    lineTotal: number | null;
    prepaid: number | null;
    payable: number | null;
    specification: string | null;
  };
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@',
  removeNSPrefix: true,
  parseTagValue: false,
  processEntities: false,
  isArray: (name) =>
    [
      'IncludedSupplyChainTradeLineItem', 'ApplicableTradeTax', 'SpecifiedTaxRegistration', 'InvoiceLine', 'CreditNoteLine', 'TaxSubtotal',
      'PaymentMeans', 'SpecifiedTradeSettlementPaymentMeans', 'TaxTotal', 'TaxTotalAmount', 'IncludedNote', 'Note', 'AllowanceCharge',
      'SpecifiedTradeAllowanceCharge', 'PartyTaxScheme', 'SpecifiedTradePaymentTerms', 'PaymentTerms',
    ].includes(name),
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
/** die fünf vordefinierten XML-Entitäten und Zeichenreferenzen – ohne DTD-Auflösung (kein XXE) */
function decode(s: string) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[e.toLowerCase()];
  });
}
function text(node: unknown, path?: string): string | null {
  const n = path ? at(node, path) : node;
  if (n === undefined || n === null) return null;
  const v = typeof n === 'object' ? (n as Record<string, unknown>)['#text'] : n;
  const s = v === undefined || v === null ? '' : decode(String(v)).trim();
  return s || null;
}
/** Kennung wie die Rechnungsnummer: einzeilig – Zeilenumbrüche und Steuerzeichen werden zu einem Leerzeichen */
function oneLine(node: unknown, path?: string): string | null {
  return text(node, path)?.replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ').trim() || null;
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
    const lineDoc = at(li, 'AssociatedDocumentLineDocument');
    const lineNotes = arr((lineDoc as Record<string, unknown>)?.IncludedNote).map((n) => text(n, 'Content')).filter(Boolean);
    const net = num(text(li, 'SpecifiedLineTradeSettlement.SpecifiedTradeSettlementLineMonetarySummation.LineTotalAmount')) ?? 0;
    const price = num(text(li, 'SpecifiedLineTradeAgreement.NetPriceProductTradePrice.ChargeAmount'));
    const basis = num(text(li, 'SpecifiedLineTradeAgreement.NetPriceProductTradePrice.BasisQuantity')) || 1;
    return {
      id: text(lineDoc, 'LineID'),
      note: [text(li, 'SpecifiedTradeProduct.Description'), ...lineNotes].filter(Boolean).join('\n') || null,
      description: text(li, 'SpecifiedTradeProduct.Name') ?? 'Position',
      sellerCode: text(li, 'SpecifiedTradeProduct.SellerAssignedID'),
      quantity: qty,
      unitCode: attr(li, 'SpecifiedLineTradeDelivery.BilledQuantity', 'unitCode'),
      unitPrice: price !== null ? price / basis : qty ? net / qty : net,
      net,
      taxRate: num(text(li, 'SpecifiedLineTradeSettlement.ApplicableTradeTax.RateApplicablePercent')) ?? 0,
    };
  });
  const ciiParty = (p: unknown): EParty => {
    const regs = arr((p as Record<string, unknown>)?.SpecifiedTaxRegistration).map((r) => ({ id: text(r, 'ID'), scheme: attr(r, 'ID', 'schemeID') }));
    return {
      name: text(p, 'Name'),
      street: text(p, 'PostalTradeAddress.LineOne'),
      street2: text(p, 'PostalTradeAddress.LineTwo'),
      zip: text(p, 'PostalTradeAddress.PostcodeCode'),
      city: text(p, 'PostalTradeAddress.CityName'),
      country: text(p, 'PostalTradeAddress.CountryID'),
      vatId: regs.find((r) => r.scheme === 'VA')?.id ?? null,
      taxNumber: regs.find((r) => r.scheme === 'FC')?.id ?? null,
      contactName: text(p, 'DefinedTradeContact.PersonName') ?? text(p, 'DefinedTradeContact.DepartmentName'),
      phone: text(p, 'DefinedTradeContact.TelephoneUniversalCommunication.CompleteNumber'),
      email: text(p, 'DefinedTradeContact.EmailURIUniversalCommunication.URIID') ?? text(p, 'URIUniversalCommunication.URIID'),
    };
  };
  const means = at(settlement, 'SpecifiedTradeSettlementPaymentMeans');
  const details: EInvoice['details'] = {
    seller: ciiParty(seller),
    buyer: ciiParty(at(agreement, 'BuyerTradeParty')),
    notes: arr((at(d, 'ExchangedDocument') as Record<string, unknown>)?.IncludedNote).map((n) => text(n, 'Content')).filter((x): x is string => !!x),
    paymentTerms: arr(settlement?.SpecifiedTradePaymentTerms).map((t) => text(t, 'Description')).filter(Boolean).join('\n') || null,
    bic: text(means, 'PayeeSpecifiedCreditorFinancialInstitution.BICID'),
    accountName: text(means, 'PayeePartyCreditorFinancialAccount.AccountName'),
    deliveryDate: ciiDate(text(tx, 'ApplicableHeaderTradeDelivery.ActualDeliverySupplyChainEvent.OccurrenceDateTime.DateTimeString')),
    periodStart: ciiDate(text(settlement, 'BillingSpecifiedPeriod.StartDateTime.DateTimeString')),
    periodEnd: ciiDate(text(settlement, 'BillingSpecifiedPeriod.EndDateTime.DateTimeString')),
    taxes: taxes.map((t) => ({
      category: text(t, 'CategoryCode'),
      rate: num(text(t, 'RateApplicablePercent')),
      basis: num(text(t, 'BasisAmount')),
      amount: num(text(t, 'CalculatedAmount')),
      reason: text(t, 'ExemptionReason'),
    })),
    charges: arr(settlement?.SpecifiedTradeAllowanceCharge).map((c) => ({
      charge: text(c, 'ChargeIndicator.Indicator') === 'true',
      amount: num(text(c, 'ActualAmount')) ?? 0,
      reason: text(c, 'Reason'),
      percent: num(text(c, 'CalculationPercent')),
      taxRate: num(text(c, 'CategoryTradeTax.RateApplicablePercent')),
    })),
    lineTotal: num(text(sums, 'LineTotalAmount')),
    prepaid: num(text(sums, 'TotalPrepaidAmount')),
    payable: num(text(sums, 'DuePayableAmount')),
    specification: text(d, 'ExchangedDocumentContext.GuidelineSpecifiedDocumentContextParameter.ID'),
  };
  return {
    format: 'CII',
    typeCode,
    details,
    isCreditNote: typeCode === '381',
    number: oneLine(d, 'ExchangedDocument.ID'),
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
      id: text(li, 'ID'),
      note: [text(li, 'Item.Description'), ...arr((li as Record<string, unknown>)?.Note).map((n) => text(n))].filter(Boolean).join('\n') || null,
      description: text(li, 'Item.Name') ?? text(li, 'Item.Description') ?? 'Position',
      sellerCode: text(li, 'Item.SellersItemIdentification.ID'),
      quantity: qty,
      unitCode: attr(li, qtyPath, 'unitCode'),
      unitPrice: price !== null ? price / basis : qty ? net / qty : net,
      net,
      taxRate: num(text(li, 'Item.ClassifiedTaxCategory.Percent')) ?? 0,
    };
  });
  const ublParty = (p: unknown): EParty => {
    const schemes = arr((p as Record<string, unknown>)?.PartyTaxScheme).map((t) => ({ id: text(t, 'CompanyID'), scheme: text(t, 'TaxScheme.ID') }));
    return {
      name: text(p, 'PartyLegalEntity.RegistrationName') ?? text(p, 'PartyName.Name'),
      street: text(p, 'PostalAddress.StreetName'),
      street2: text(p, 'PostalAddress.AdditionalStreetName'),
      zip: text(p, 'PostalAddress.PostalZone'),
      city: text(p, 'PostalAddress.CityName'),
      country: text(p, 'PostalAddress.Country.IdentificationCode'),
      vatId: schemes.find((x) => x.scheme === 'VAT')?.id ?? null,
      taxNumber: schemes.find((x) => x.scheme !== 'VAT')?.id ?? null,
      contactName: text(p, 'Contact.Name'),
      phone: text(p, 'Contact.Telephone'),
      email: text(p, 'Contact.ElectronicMail') ?? (attr(p, 'EndpointID', 'schemeID') === 'EM' ? text(p, 'EndpointID') : null),
    };
  };
  const vatId = ublParty(party).vatId ?? null;
  const account = at(d, 'PaymentMeans.PayeeFinancialAccount');
  const details: EInvoice['details'] = {
    seller: ublParty(party),
    buyer: ublParty(at(d, 'AccountingCustomerParty.Party')),
    notes: arr(d.Note).map((n) => text(n)).filter((x): x is string => !!x),
    paymentTerms: arr(d.PaymentTerms).map((t) => text(t, 'Note')).filter(Boolean).join('\n') || null,
    bic: text(account, 'FinancialInstitutionBranch.ID'),
    accountName: text(account, 'Name'),
    deliveryDate: isoDate(text(d, 'Delivery.ActualDeliveryDate')),
    periodStart: isoDate(text(d, 'InvoicePeriod.StartDate')),
    periodEnd: isoDate(text(d, 'InvoicePeriod.EndDate')),
    taxes: subtotals.map((t) => ({
      category: text(t, 'TaxCategory.ID'),
      rate: num(text(t, 'TaxCategory.Percent')),
      basis: num(text(t, 'TaxableAmount')),
      amount: num(text(t, 'TaxAmount')),
      reason: text(t, 'TaxCategory.TaxExemptionReason'),
    })),
    charges: arr(d.AllowanceCharge).map((c) => ({
      charge: text(c, 'ChargeIndicator') === 'true',
      amount: num(text(c, 'Amount')) ?? 0,
      reason: text(c, 'AllowanceChargeReason'),
      percent: num(text(c, 'MultiplierFactorNumeric')),
      taxRate: num(text(c, 'TaxCategory.Percent')),
    })),
    lineTotal: num(text(sums, 'LineExtensionAmount')),
    prepaid: num(text(sums, 'PrepaidAmount')),
    payable: num(text(sums, 'PayableAmount')),
    specification: text(d, 'CustomizationID'),
  };
  return {
    format: 'UBL',
    typeCode: text(d, credit ? 'CreditNoteTypeCode' : 'InvoiceTypeCode'),
    details,
    isCreditNote: credit,
    number: oneLine(d, 'ID'),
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
