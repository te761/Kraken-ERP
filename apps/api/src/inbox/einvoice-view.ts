/**
 * Lesbare Ansicht einer E-Rechnung (XRechnung/ZUGFeRD-XML) als PDF – zum Prüfen und Ablegen.
 * Rechtlich maßgeblich bleibt die XML-Datei; die Ansicht sagt das auch.
 */
import type { Content, TableCell, TDocumentDefinitions } from 'pdfmake/interfaces';
import pdfmake = require('pdfmake');
import { BRAND, dateFmt, formatIban, GREY, mm } from '../core/pdf'; // lädt auch die Schriften
import type { EInvoice, EParty } from './einvoice';

const TYPES: Record<string, string> = {
  '380': 'Rechnung',
  '381': 'Gutschrift',
  '384': 'Rechnungskorrektur',
  '389': 'Gutschrift (Abrechnung durch den Empfänger)',
  '326': 'Teilrechnung',
  '386': 'Vorauszahlungsrechnung',
  '875': 'Abschlagsrechnung (Bauleistung)',
  '876': 'Teilschlussrechnung (Bauleistung)',
  '877': 'Schlussrechnung (Bauleistung)',
};

const CATEGORIES: Record<string, string> = {
  S: 'Umsatzsteuer',
  Z: 'Nullsatz',
  E: 'steuerbefreit',
  AE: 'Steuerschuldnerschaft des Leistungsempfängers (§ 13b UStG)',
  K: 'innergemeinschaftliche Lieferung, steuerfrei',
  G: 'Ausfuhr, steuerfrei',
  O: 'nicht steuerbar',
  L: 'Kanarische Inseln',
  M: 'Ceuta und Melilla',
};

/** häufige Einheiten (UN/ECE Rec. 20) */
const UNITS: Record<string, string> = {
  C62: 'Stk', H87: 'Stk', EA: 'Stk', XPP: 'Stk', MTR: 'm', KMT: 'km', CMT: 'cm', MTK: 'm²', MTQ: 'm³', LTR: 'l', KGM: 'kg', TNE: 't',
  HUR: 'h', MIN: 'min', DAY: 'Tag', WEE: 'Woche', MON: 'Monat', ANN: 'Jahr', LS: 'pauschal', SET: 'Satz', XPK: 'Packung', XRO: 'Rolle', XBX: 'Karton',
};

const COUNTRIES: Record<string, string> = { DE: 'Deutschland', AT: 'Österreich', CH: 'Schweiz', NL: 'Niederlande', BE: 'Belgien', FR: 'Frankreich', PL: 'Polen', LU: 'Luxemburg', DK: 'Dänemark', CZ: 'Tschechien', IT: 'Italien' };

function fmtMoney(n: number | null | undefined, currency: string | null) {
  if (n === null || n === undefined) return '—';
  return new Intl.NumberFormat('de-DE', { style: 'currency', currency: currency || 'EUR' }).format(n);
}
const fmtNum = (n: number) => n.toLocaleString('de-DE', { maximumFractionDigits: 4 });
const fmtDate = (iso: string | null) => (iso ? dateFmt.format(new Date(`${iso}T12:00:00Z`)) : '—');

function partyBlock(title: string, p: EParty, extra: [string, string | null][] = []): Content {
  const lines = [
    p.street,
    p.street2,
    [p.zip, p.city].filter(Boolean).join(' ') || null,
    p.country && p.country !== 'DE' ? (COUNTRIES[p.country] ?? p.country) : null,
  ].filter(Boolean) as string[];
  const facts: [string, string | null][] = [
    ['USt-IdNr.', p.vatId],
    ['Steuernummer', p.taxNumber],
    ['Kontakt', p.contactName],
    ['Telefon', p.phone],
    ['E-Mail', p.email],
    ...extra,
  ];
  const rows = facts.filter(([, v]) => v).map(([k, v]) => [{ text: k, color: GREY }, { text: v! }]);
  return {
    stack: [
      { text: title, color: GREY, fontSize: 8, margin: [0, 0, 0, mm(1)] },
      { text: p.name ?? '—', bold: true, fontSize: 11 },
      ...lines.map((l) => ({ text: l })),
      ...(rows.length ? [{ margin: [0, mm(2), 0, 0], table: { widths: [mm(24), '*'], body: rows }, layout: 'noBorders', fontSize: 8.5 }] : []),
    ],
  } as Content;
}

export function renderEInvoice(e: EInvoice, fileName: string): Promise<Buffer> {
  const d = e.details;
  const cur = e.currency;
  const title = TYPES[e.typeCode ?? ''] ?? (e.isCreditNote ? 'Gutschrift' : 'Rechnung');
  const period = d.periodStart || d.periodEnd ? `${fmtDate(d.periodStart)} – ${fmtDate(d.periodEnd)}` : null;
  const info: [string, string | null][] = [
    ['Rechnungsnummer', e.number],
    ['Rechnungsdatum', e.issueDate ? fmtDate(e.issueDate) : null],
    ['Fällig am', e.dueDate ? fmtDate(e.dueDate) : null],
    ['Leistungsdatum', d.deliveryDate ? fmtDate(d.deliveryDate) : null],
    ['Leistungszeitraum', period],
    ['Bestellnummer', e.orderRef],
    ['Käuferreferenz (Leitweg-ID)', e.buyerRef],
  ];

  const infoRows: TableCell[][] = info.filter(([, v]) => v).map(([k, v]) => [{ text: k, color: GREY }, { text: v!, bold: k === 'Rechnungsnummer' }]);
  const head: TableCell[] = ['Pos.', 'Bezeichnung', 'Menge', 'Einzelpreis', 'USt', 'Betrag'].map((t, i) => ({
    text: t,
    bold: true,
    color: '#ffffff',
    fillColor: BRAND,
    alignment: i >= 2 ? 'right' : 'left',
  }));
  const rows: TableCell[][] = e.lines.map((l, i) => [
    { text: l.id ?? String(i + 1), color: GREY },
    {
      stack: [
        { text: l.description },
        ...(l.sellerCode ? [{ text: `Art.-Nr. ${l.sellerCode}`, fontSize: 7.5, color: GREY }] : []),
        ...(l.note ? [{ text: l.note, fontSize: 7.5, color: GREY }] : []),
      ],
    },
    { text: `${fmtNum(l.quantity)} ${l.unitCode ? (UNITS[l.unitCode] ?? l.unitCode) : ''}`.trim(), alignment: 'right', noWrap: true },
    { text: fmtMoney(l.unitPrice, cur), alignment: 'right', noWrap: true },
    { text: `${fmtNum(l.taxRate)} %`, alignment: 'right', noWrap: true },
    { text: fmtMoney(l.net, cur), alignment: 'right', noWrap: true },
  ]);

  const totals: [string, string, boolean?][] = [];
  if (d.lineTotal !== null && (d.charges.length || d.lineTotal !== e.net)) totals.push(['Summe Positionen', fmtMoney(d.lineTotal, cur)]);
  for (const c of d.charges) {
    const label = `${c.charge ? 'Zuschlag' : 'Nachlass'}${c.reason ? `: ${c.reason}` : ''}${c.percent ? ` (${fmtNum(c.percent)} %)` : ''}`;
    totals.push([label, fmtMoney(c.charge ? c.amount : -c.amount, cur)]);
  }
  totals.push(['Summe netto', fmtMoney(e.net, cur)]);
  for (const t of d.taxes) {
    const cat = CATEGORIES[t.category ?? ''] ?? t.category ?? 'Umsatzsteuer';
    const label = t.category === 'S' || !t.category ? `${fmtNum(t.rate ?? 0)} % Umsatzsteuer auf ${fmtMoney(t.basis, cur)}` : `${cat}${t.basis !== null ? ` auf ${fmtMoney(t.basis, cur)}` : ''}`;
    // Befreiungsgrund nur, wenn er mehr sagt als die Kategorie
    const reason = t.reason && !label.toLowerCase().includes(t.reason.toLowerCase().slice(0, 30)) ? ` – ${t.reason}` : '';
    totals.push([label + reason, fmtMoney(t.amount, cur)]);
  }
  if (!d.taxes.length) totals.push(['Umsatzsteuer', fmtMoney(e.tax, cur)]);
  totals.push(['Gesamtbetrag', fmtMoney(e.gross, cur), true]);
  if (d.prepaid) totals.push(['bereits gezahlt', fmtMoney(-d.prepaid, cur)]);
  if (d.payable !== null && (d.prepaid || d.payable !== e.gross)) totals.push(['zu zahlen', fmtMoney(d.payable, cur), true]);

  const payment: [string, string | null][] = [
    ['IBAN', e.seller.iban ? formatIban(e.seller.iban) : null],
    ['BIC', d.bic],
    ['Kontoinhaber', d.accountName],
    ['Zahlungsbedingungen', d.paymentTerms],
  ];

  const content: Content[] = [
    { text: 'Ansicht einer E-Rechnung', color: GREY, fontSize: 8 },
    {
      columns: [
        { text: `${title} ${e.number ?? ''}`.trim(), fontSize: 18, bold: true, color: '#173235' },
        { text: `${d.specification?.includes('xrechnung') ? 'XRechnung' : 'E-Rechnung'} (${e.format === 'CII' ? 'UN/CEFACT CII' : 'UBL'})`, alignment: 'right', color: GREY, fontSize: 8, margin: [0, mm(2), 0, 0] },
      ],
      margin: [0, 0, 0, mm(6)],
    },
    {
      columns: [partyBlock('Rechnungssteller', d.seller), partyBlock('Rechnungsempfänger', d.buyer)],
      columnGap: mm(10),
      margin: [0, 0, 0, mm(6)],
    },
    {
      table: { widths: [mm(48), '*'], body: infoRows.length ? infoRows : [['', '']] },
      layout: 'noBorders',
      margin: [0, 0, 0, mm(6)],
    },
    rows.length ? { text: '' } : { text: 'Die E-Rechnung enthält keine Positionen.', color: GREY },
    {
      table: { headerRows: 1, widths: [mm(10), '*', mm(22), mm(24), mm(12), mm(26)], body: [head, ...rows] },
      layout: {
        hLineWidth: (i: number) => (i === 0 ? 0 : 0.5),
        vLineWidth: () => 0,
        hLineColor: () => '#d6dfe0',
        paddingTop: () => 4,
        paddingBottom: () => 4,
      },
      fontSize: 9,
    },
    {
      margin: [0, mm(4), 0, mm(6)],
      columns: [
        { width: '*', text: '' },
        {
          width: mm(95),
          table: {
            widths: ['*', mm(30)],
            body: totals.map(([k, v, strong]) => [
              { text: k, bold: !!strong, fontSize: strong ? 10.5 : 9 },
              { text: v, alignment: 'right', bold: !!strong, fontSize: strong ? 10.5 : 9 },
            ]),
          },
          layout: { hLineWidth: (i: number, node: { table: { body: unknown[] } }) => (i === node.table.body.length - (d.prepaid ? 2 : 1) ? 0.8 : 0), vLineWidth: () => 0, hLineColor: () => BRAND },
        },
      ],
    },
  ];
  if (payment.some(([, v]) => v)) {
    content.push({ text: 'Zahlung', bold: true, color: BRAND, margin: [0, 0, 0, mm(1.5)] });
    content.push({ table: { widths: [mm(40), '*'], body: payment.filter(([, v]) => v).map(([k, v]) => [{ text: k, color: GREY }, { text: v! }]) }, layout: 'noBorders', margin: [0, 0, 0, mm(4)] });
  }
  if (d.notes.length) {
    content.push({ text: 'Bemerkungen', bold: true, color: BRAND, margin: [0, 0, 0, mm(1.5)] });
    for (const n of d.notes) content.push({ text: n.replace(/^#[A-Z]+#/, ''), fontSize: 9, margin: [0, 0, 0, mm(1.5)] });
  }

  const created = dateFmt.format(new Date());
  const doc: TDocumentDefinitions = {
    pageSize: 'A4',
    pageMargins: [mm(20), mm(16), mm(16), mm(18)],
    defaultStyle: { font: 'Barlow', fontSize: 9.5, color: '#1b2a2c' },
    info: { title: `${title} ${e.number ?? ''}`, creator: 'Kraken ERP' },
    footer: (page: number, pages: number) => ({
      columns: [
        { text: `Ansicht erzeugt von Kraken am ${created} aus „${fileName}“. Rechtlich maßgeblich ist die XML-Datei.`, fontSize: 7, color: GREY },
        { text: `Seite ${page} von ${pages}`, alignment: 'right', fontSize: 7, color: GREY, width: mm(25) },
      ],
      margin: [mm(20), mm(6), mm(16), 0],
    }),
    content,
  };
  return pdfmake.createPdf(doc).getBuffer();
}
