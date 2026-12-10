/**
 * XRechnung 3.0 (EN 16931) in der CII-Syntax (UN/CEFACT Cross Industry Invoice).
 * Pflicht für Rechnungen an öffentliche Auftraggeber, seit 2025 im B2B-Bereich empfangspflichtig.
 * Eigene Umsetzung ohne Fremdcode; Feldkennungen (BT-…) stehen als Kommentar dabei.
 */

export interface XInvoice {
  number: string;
  kind: 'invoice' | 'credit_note';
  invoiceType: string;
  invoiceDate: string;
  dueDate: string | null;
  serviceStart: string | null;
  serviceEnd: string | null;
  buyerReference: string | null;
  customerRef: string | null;
  frameOrderRef: string | null;
  projectName: string | null;
  reverseCharge: boolean;
  note: string | null;
  precedingInvoice?: { number: string; date: string } | null;
  /** Skonto: Prozent bei Zahlung innerhalb von Tagen (XRechnung-Konvention #SKONTO# in BT-20) */
  skonto?: { days: number; percent: number } | null;
  /** SEPA-Basislastschrift: Zahlart 59 mit Mandat (BT-89), Gläubiger-ID (BT-90) und Konto des Kunden (BT-91) statt Überweisung */
  debit?: { mandateRef: string; creditorId: string; iban: string } | null;
  amountUntaxed: number;
  amountTax: number;
  amountTotal: number;
  seller: XParty & { iban: string | null; bic: string | null; taxNumber: string | null; phone: string | null; contactName: string; registerNumber?: string | null; registerCourt?: string | null };
  buyer: XParty;
  lines: XLine[];
}

interface XParty {
  name: string;
  street: string | null;
  zip: string | null;
  city: string | null;
  countryCode: string;
  email: string | null;
  vatId: string | null;
}

export interface XLine {
  description: string;
  quantity: number;
  unitSymbol: string | null;
  unitPrice: number;
  discount: number;
  taxRate: number;
  subtotal: number;
}

/** Maßeinheit → UN/ECE Recommendation 20 */
const UNIT_CODES: Record<string, string> = {
  Stk: 'H87',
  h: 'HUR',
  Tag: 'DAY',
  m: 'MTR',
  'm²': 'MTK',
  'm³': 'MTQ',
  kg: 'KGM',
  t: 'TNE',
  l: 'LTR',
  psch: 'LS',
};

const esc = (v: unknown) =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
const d102 = (iso: string) => iso.slice(0, 10).replace(/-/g, '');
const amt = (n: number) => n.toFixed(2);

/* Rechnen in ganzen Cent (BigInt) wie die Datenbank (numeric, kaufmännisch gerundet) – keine Fließkomma-Abweichungen. */
const cents = (n: number) => BigInt(Math.round(n * 100));
/** a / b kaufmännisch gerundet (halbe Einheiten von null weg), wie round() in PostgreSQL */
const divRound = (a: bigint, b: bigint) => {
  const neg = a < 0n !== b < 0n;
  const x = a < 0n ? -a : a;
  const y = b < 0n ? -b : b;
  const q = (x * 2n + y) / (2n * y);
  return neg ? -q : q;
};
/** Betrag in Einheiten von 10^-scale als Dezimaltext, mindestens zwei Nachkommastellen */
const fixed = (v: bigint, scale: number) => {
  const neg = v < 0n;
  const digits = (neg ? -v : v).toString().padStart(scale + 1, '0');
  const frac = digits.slice(-scale).replace(/0+$/, '').padEnd(2, '0');
  return `${neg ? '-' : ''}${digits.slice(0, -scale)}.${frac}`;
};
/** Steuer je Satz: round(Basis × Satz / 100, 2) – Satz mit bis zu zwei Nachkommastellen (z. B. 5,5 oder 10,7) */
export const taxCents = (baseCents: bigint, rate: number) => divRound(baseCents * BigInt(Math.round(rate * 100)), 10000n);
/**
 * Nettopreis nach Rabatt genau (Preis × (100 − Rabatt) / 100, höchstens sechs Nachkommastellen), damit
 * Menge × Nettopreis wie in der Datenbank die Zeilensumme ergibt (BT-146 darf mehr als zwei Stellen haben).
 */
export const netPrice = (unitPrice: number, discount: number) => fixed(cents(unitPrice) * BigInt(10000 - Math.round(discount * 100)), 6);
const el = (tag: string, value: unknown, attrs = '') => (value === null || value === undefined || value === '' ? '' : `<${tag}${attrs}>${esc(value)}</${tag}>`);

/** Rechnungsart → UNTDID 1001 */
function typeCode(inv: XInvoice) {
  if (inv.kind === 'credit_note') return '381';
  if (inv.invoiceType === 'down_payment') return '875'; // Abschlagsrechnung (Bauleistung)
  if (inv.invoiceType === 'final') return '877'; // Schlussrechnung (Bauleistung)
  return '380';
}

function category(inv: XInvoice, rate: number) {
  if (inv.reverseCharge) return 'AE';
  return rate > 0 ? 'S' : 'Z';
}

function party(p: XParty, extra = '') {
  return `<ram:Name>${esc(p.name)}</ram:Name>${extra}
      <ram:PostalTradeAddress>${el('ram:PostcodeCode', p.zip)}${el('ram:LineOne', p.street)}${el('ram:CityName', p.city)}<ram:CountryID>${esc(p.countryCode || 'DE')}</ram:CountryID></ram:PostalTradeAddress>
      ${p.email ? `<ram:URIUniversalCommunication><ram:URIID schemeID="EM">${esc(p.email)}</ram:URIID></ram:URIUniversalCommunication>` : ''}`;
}

/** Erzeugt die XML-Datei und meldet fehlende Pflichtangaben (die Datei entsteht trotzdem). */
export function buildXRechnung(inv: XInvoice): { xml: string; warnings: string[] } {
  const warnings: string[] = [];
  const need = (ok: unknown, text: string) => !ok && warnings.push(text);
  need(inv.seller.email, 'E-Mail des eigenen Unternehmens fehlt (BT-34)');
  need(inv.seller.phone, 'Telefon des eigenen Unternehmens fehlt (BT-42)');
  need(inv.seller.vatId || inv.seller.taxNumber, 'USt-IdNr. oder Steuernummer des eigenen Unternehmens fehlt (BT-31/32)');
  need(inv.seller.iban, 'IBAN des eigenen Unternehmens fehlt (BT-84)');
  need(inv.buyer.email, 'E-Mail des Kunden fehlt (BT-49)');
  need(inv.buyer.street && inv.buyer.zip && inv.buyer.city, 'Anschrift des Kunden unvollständig');
  if (inv.reverseCharge) need(inv.buyer.vatId, 'USt-IdNr. des Kunden fehlt – bei § 13b Pflicht (BR-AE-02)');

  const lines = inv.lines
    .map((l, i) => {
      const gross = l.unitPrice;
      const net = netPrice(gross, l.discount);
      // Rabatt je Einheit = Brutto − Netto, ebenfalls genau (BR-LIN: Nettopreis = Bruttopreis − Nachlass)
      const off = fixed(cents(gross) * BigInt(Math.round(l.discount * 100)), 6);
      const allowance = l.discount
        ? `<ram:GrossPriceProductTradePrice><ram:ChargeAmount>${amt(gross)}</ram:ChargeAmount><ram:AppliedTradeAllowanceCharge><ram:ChargeIndicator><udt:Indicator>false</udt:Indicator></ram:ChargeIndicator><ram:ActualAmount>${off}</ram:ActualAmount></ram:AppliedTradeAllowanceCharge></ram:GrossPriceProductTradePrice>`
        : '';
      return `
    <ram:IncludedSupplyChainTradeLineItem>
      <ram:AssociatedDocumentLineDocument><ram:LineID>${i + 1}</ram:LineID></ram:AssociatedDocumentLineDocument>
      <ram:SpecifiedTradeProduct><ram:Name>${esc(l.description)}</ram:Name></ram:SpecifiedTradeProduct>
      <ram:SpecifiedLineTradeAgreement>${allowance}<ram:NetPriceProductTradePrice><ram:ChargeAmount>${net}</ram:ChargeAmount></ram:NetPriceProductTradePrice></ram:SpecifiedLineTradeAgreement>
      <ram:SpecifiedLineTradeDelivery><ram:BilledQuantity unitCode="${UNIT_CODES[l.unitSymbol ?? ''] ?? 'C62'}">${l.quantity}</ram:BilledQuantity></ram:SpecifiedLineTradeDelivery>
      <ram:SpecifiedLineTradeSettlement>
        <ram:ApplicableTradeTax><ram:TypeCode>VAT</ram:TypeCode><ram:CategoryCode>${category(inv, l.taxRate)}</ram:CategoryCode><ram:RateApplicablePercent>${inv.reverseCharge ? 0 : l.taxRate}</ram:RateApplicablePercent></ram:ApplicableTradeTax>
        <ram:SpecifiedTradeSettlementLineMonetarySummation><ram:LineTotalAmount>${amt(l.subtotal)}</ram:LineTotalAmount></ram:SpecifiedTradeSettlementLineMonetarySummation>
      </ram:SpecifiedLineTradeSettlement>
    </ram:IncludedSupplyChainTradeLineItem>`;
    })
    .join('');

  // Steueraufschlüsselung je Satz (BG-23)
  const groups = new Map<number, bigint>();
  for (const l of inv.lines) {
    const rate = inv.reverseCharge ? 0 : l.taxRate;
    groups.set(rate, (groups.get(rate) ?? 0n) + cents(l.subtotal));
  }
  let taxSum = 0n;
  const taxes = [...groups.entries()]
    .map(([rate, baseCents]) => {
      const cat = category(inv, rate);
      const reason = cat === 'AE' ? '<ram:ExemptionReason>Steuerschuldnerschaft des Leistungsempfängers (§ 13b UStG)</ram:ExemptionReason>' : '';
      const reasonCode = cat === 'AE' ? '<ram:ExemptionReasonCode>VATEX-EU-AE</ram:ExemptionReasonCode>' : '';
      const tax = cat === 'S' ? taxCents(baseCents, rate) : 0n;
      taxSum += tax;
      return `
      <ram:ApplicableTradeTax><ram:CalculatedAmount>${fixed(tax, 2)}</ram:CalculatedAmount><ram:TypeCode>VAT</ram:TypeCode>${reason}<ram:BasisAmount>${fixed(baseCents, 2)}</ram:BasisAmount><ram:CategoryCode>${cat}</ram:CategoryCode>${reasonCode}<ram:RateApplicablePercent>${rate}</ram:RateApplicablePercent></ram:ApplicableTradeTax>`;
    })
    .join('');

  // Summe der Steuer je Satz muss die Steuer der Rechnung sein (BR-CO-14); sonst stimmt die Rechnung selbst nicht
  if (taxSum !== cents(inv.amountTax)) warnings.push(`Steuer je Satz (${fixed(taxSum, 2)}) weicht von der Rechnung (${amt(inv.amountTax)}) ab`);
  for (const l of inv.lines) {
    const q = BigInt(Math.round(l.quantity * 100));
    const line = divRound(q * cents(l.unitPrice) * BigInt(10000 - Math.round(l.discount * 100)), 1000000n);
    if (line !== cents(l.subtotal)) warnings.push(`Position „${l.description}“: Menge × Preis ergibt ${fixed(line, 2)}, gespeichert ist ${amt(l.subtotal)}`);
  }

  const s = inv.seller;
  // BT-30: Handelsregisternummer als rechtliche Registrierung (BR-CO-26 braucht sie ohne USt-IdNr.)
  const legal = s.registerNumber
    ? `<ram:SpecifiedLegalOrganization><ram:ID>${esc([s.registerCourt, s.registerNumber].filter(Boolean).join(' '))}</ram:ID></ram:SpecifiedLegalOrganization>`
    : '';
  const sellerExtra = `${legal}
      <ram:DefinedTradeContact><ram:PersonName>${esc(s.contactName)}</ram:PersonName>${s.phone ? `<ram:TelephoneUniversalCommunication><ram:CompleteNumber>${esc(s.phone)}</ram:CompleteNumber></ram:TelephoneUniversalCommunication>` : ''}${s.email ? `<ram:EmailURIUniversalCommunication><ram:URIID>${esc(s.email)}</ram:URIID></ram:EmailURIUniversalCommunication>` : ''}</ram:DefinedTradeContact>`;
  const sellerTax = [s.vatId && `<ram:SpecifiedTaxRegistration><ram:ID schemeID="VA">${esc(s.vatId)}</ram:ID></ram:SpecifiedTaxRegistration>`, s.taxNumber && `<ram:SpecifiedTaxRegistration><ram:ID schemeID="FC">${esc(s.taxNumber)}</ram:ID></ram:SpecifiedTaxRegistration>`]
    .filter(Boolean)
    .join('');
  const buyerTax = inv.buyer.vatId ? `<ram:SpecifiedTaxRegistration><ram:ID schemeID="VA">${esc(inv.buyer.vatId)}</ram:ID></ram:SpecifiedTaxRegistration>` : '';
  const period =
    inv.serviceStart && inv.serviceEnd
      ? `<ram:BillingSpecifiedPeriod><ram:StartDateTime><udt:DateTimeString format="102">${d102(inv.serviceStart)}</udt:DateTimeString></ram:StartDateTime><ram:EndDateTime><udt:DateTimeString format="102">${d102(inv.serviceEnd)}</udt:DateTimeString></ram:EndDateTime></ram:BillingSpecifiedPeriod>`
      : '';
  const termsText = inv.amountTotal < 0
    ? 'Guthaben zu Ihren Gunsten – der Betrag wird erstattet'
    : inv.debit
    ? `Der Betrag wird ${inv.dueDate ? `zum ${inv.dueDate.split('-').reverse().join('.')} ` : 'zur Fälligkeit '}per SEPA-Basislastschrift eingezogen`
    : inv.dueDate
      ? `Zahlbar ohne Abzug bis ${inv.dueDate.split('-').reverse().join('.')}`
      : 'Zahlbar sofort ohne Abzug';
  const skontoText = inv.skonto ? `\n#SKONTO#TAGE=${inv.skonto.days}#PROZENT=${inv.skonto.percent.toFixed(2)}#\n` : '';
  const terms = `<ram:SpecifiedTradePaymentTerms><ram:Description>${esc(termsText)}${skontoText}</ram:Description>${inv.dueDate ? `<ram:DueDateDateTime><udt:DateTimeString format="102">${d102(inv.dueDate)}</udt:DateTimeString></ram:DueDateDateTime>` : ''}${inv.debit ? `<ram:DirectDebitMandateID>${esc(inv.debit.mandateRef)}</ram:DirectDebitMandateID>` : ''}</ram:SpecifiedTradePaymentTerms>`;
  const preceding = inv.precedingInvoice
    ? `<ram:InvoiceReferencedDocument><ram:IssuerAssignedID>${esc(inv.precedingInvoice.number)}</ram:IssuerAssignedID><ram:FormattedIssueDateTime><qdt:DateTimeString format="102">${d102(inv.precedingInvoice.date)}</qdt:DateTimeString></ram:FormattedIssueDateTime></ram:InvoiceReferencedDocument>`
    : '';

  // Zahlart: Überweisung (58) auf das Konto des Verkäufers – bei Lastschrift (59) zieht der Verkäufer vom Konto des Kunden ein
  const means = inv.debit
    ? `<ram:SpecifiedTradeSettlementPaymentMeans><ram:TypeCode>59</ram:TypeCode><ram:PayerPartyDebtorFinancialAccount><ram:IBANID>${esc(inv.debit.iban.replace(/\s/g, ''))}</ram:IBANID></ram:PayerPartyDebtorFinancialAccount></ram:SpecifiedTradeSettlementPaymentMeans>`
    : `<ram:SpecifiedTradeSettlementPaymentMeans><ram:TypeCode>58</ram:TypeCode>${s.iban ? `<ram:PayeePartyCreditorFinancialAccount><ram:IBANID>${esc(s.iban.replace(/\s/g, ''))}</ram:IBANID></ram:PayeePartyCreditorFinancialAccount>` : ''}${s.bic ? `<ram:PayeeSpecifiedCreditorFinancialInstitution><ram:BICID>${esc(s.bic)}</ram:BICID></ram:PayeeSpecifiedCreditorFinancialInstitution>` : ''}</ram:SpecifiedTradeSettlementPaymentMeans>`;

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rsm:CrossIndustryInvoice xmlns:rsm="urn:un:unece:uncefact:data:standard:CrossIndustryInvoice:100" xmlns:ram="urn:un:unece:uncefact:data:standard:ReusableAggregateBusinessInformationEntity:100" xmlns:qdt="urn:un:unece:uncefact:data:standard:QualifiedDataType:100" xmlns:udt="urn:un:unece:uncefact:data:standard:UnqualifiedDataType:100">
  <rsm:ExchangedDocumentContext>
    <ram:BusinessProcessSpecifiedDocumentContextParameter><ram:ID>urn:fdc:peppol.eu:2017:poacc:billing:01:1.0</ram:ID></ram:BusinessProcessSpecifiedDocumentContextParameter>
    <ram:GuidelineSpecifiedDocumentContextParameter><ram:ID>urn:cen.eu:en16931:2017#compliant#urn:xeinkauf.de:kosit:xrechnung_3.0</ram:ID></ram:GuidelineSpecifiedDocumentContextParameter>
  </rsm:ExchangedDocumentContext>
  <rsm:ExchangedDocument>
    <ram:ID>${esc(inv.number)}</ram:ID>
    <ram:TypeCode>${typeCode(inv)}</ram:TypeCode>
    <ram:IssueDateTime><udt:DateTimeString format="102">${d102(inv.invoiceDate)}</udt:DateTimeString></ram:IssueDateTime>
    ${inv.note ? `<ram:IncludedNote><ram:Content>${esc(inv.note)}</ram:Content></ram:IncludedNote>` : ''}
  </rsm:ExchangedDocument>
  <rsm:SupplyChainTradeTransaction>${lines}
    <ram:ApplicableHeaderTradeAgreement>
      <ram:BuyerReference>${esc(inv.buyerReference || inv.customerRef || 'n/a')}</ram:BuyerReference>
      <ram:SellerTradeParty>
      ${party(s, sellerExtra)}
      ${sellerTax}
      </ram:SellerTradeParty>
      <ram:BuyerTradeParty>
      ${party(inv.buyer)}
      ${buyerTax}
      </ram:BuyerTradeParty>
      ${inv.customerRef ? `<ram:BuyerOrderReferencedDocument><ram:IssuerAssignedID>${esc(inv.customerRef)}</ram:IssuerAssignedID></ram:BuyerOrderReferencedDocument>` : ''}
      ${inv.frameOrderRef ? `<ram:ContractReferencedDocument><ram:IssuerAssignedID>${esc(inv.frameOrderRef)}</ram:IssuerAssignedID></ram:ContractReferencedDocument>` : ''}
      ${inv.projectName ? `<ram:SpecifiedProcuringProject><ram:ID>${esc(inv.projectName.slice(0, 30))}</ram:ID><ram:Name>${esc(inv.projectName)}</ram:Name></ram:SpecifiedProcuringProject>` : ''}
    </ram:ApplicableHeaderTradeAgreement>
    <ram:ApplicableHeaderTradeDelivery/>
    <ram:ApplicableHeaderTradeSettlement>
      ${inv.debit ? `<ram:CreditorReferenceID>${esc(inv.debit.creditorId)}</ram:CreditorReferenceID>` : ''}<ram:PaymentReference>${esc(inv.number)}</ram:PaymentReference>
      <ram:InvoiceCurrencyCode>EUR</ram:InvoiceCurrencyCode>
      ${means}${taxes}
      ${period}
      ${terms}
      <ram:SpecifiedTradeSettlementHeaderMonetarySummation>
        <ram:LineTotalAmount>${amt(inv.amountUntaxed)}</ram:LineTotalAmount>
        <ram:TaxBasisTotalAmount>${amt(inv.amountUntaxed)}</ram:TaxBasisTotalAmount>
        <ram:TaxTotalAmount currencyID="EUR">${amt(inv.amountTax)}</ram:TaxTotalAmount>
        <ram:GrandTotalAmount>${amt(inv.amountTotal)}</ram:GrandTotalAmount>
        <ram:DuePayableAmount>${amt(inv.amountTotal)}</ram:DuePayableAmount>
      </ram:SpecifiedTradeSettlementHeaderMonetarySummation>
      ${preceding}
    </ram:ApplicableHeaderTradeSettlement>
  </rsm:SupplyChainTradeTransaction>
</rsm:CrossIndustryInvoice>
`;
  return { xml: xml.replace(/\n\s*\n/g, '\n'), warnings };
}
