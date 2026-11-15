/**
 * Rechnungsdaten aus Text (PDF-Text oder Texterkennung) – Regeln für deutsche Rechnungen.
 * Bewusst vorsichtig: lieber ein Feld leer lassen als falsch füllen; alles Erkannte steht im Prüfprotokoll am Beleg.
 */
import { isValidIban } from '../models/iban';

export interface Extracted {
  number: string | null;
  issueDate: string | null;
  dueDate: string | null;
  dueDays: number | null;
  net: number | null;
  tax: number | null;
  gross: number | null;
  /** Nettobeträge je Steuersatz, wenn ausgewiesen */
  taxRates: { rate: number; tax: number | null; net: number | null }[];
  vatIds: string[];
  ibans: string[];
  reverseCharge: boolean;
  isCreditNote: boolean;
}

/** „1.234,56“, „1234,56“, „1 234,56“, auch „-12,00“ → Zahl */
export function parseAmount(s: string): number | null {
  const m = /(-)?\s{0,3}(\d{1,3}(?:[.\s']\d{3})+|\d+)[,](\d{2})(?!\d)/.exec(s);
  if (!m) return null;
  return (m[1] ? -1 : 1) * Number(`${m[2].replace(/[.\s']/g, '')}.${m[3]}`);
}

const AMOUNT = String.raw`(-?\s?(?:\d{1,3}(?:[.\s']\d{3})+|\d+),\d{2})(?!\d)`;
const DATE = String.raw`(\d{1,2})\s?\.\s?(\d{1,2})\s?\.\s?(\d{2,4})`;

function isoFrom(d: string, m: string, y: string): string | null {
  const year = y.length === 2 ? 2000 + Number(y) : Number(y);
  const month = Number(m);
  const day = Number(d);
  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 2000 || year > 2100) return null;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** letzter Treffer eines Betrags hinter einer der Bezeichnungen (Summen stehen unten) */
function amountAfter(text: string, labels: string): number | null {
  const re = new RegExp(String.raw`(?:${labels})\b[^\n\d-]{0,40}` + AMOUNT, 'gim');
  let last: number | null = null;
  for (const m of text.matchAll(re)) last = parseAmount(m[1]) ?? last;
  return last;
}

/** so viel Text wird höchstens ausgewertet (eine Rechnung hat nicht mehr; schützt auch vor Absturz-Eingaben) */
export const MAX_EXTRACT_CHARS = 300_000;

export function extractFromText(raw: string): Extracted {
  // OCR-Eigenheiten glätten: „|“ als Tabellenlinie, typografische Zeichen
  const text = raw.slice(0, MAX_EXTRACT_CHARS).replace(/[|]/g, ' ').replace(/[  ]/g, ' ').replace(/[–—]/g, '-');

  const numberRe =
    /(?:Rechnungs?\s{0,10}-?\s{0,10}(?:nummer|nr\.?|no\.?)|Rechnung\s+(?:Nr\.?|Nummer)|Gutschrift(?:s)?\s{0,10}-?\s{0,10}(?:nummer|nr\.?)|Beleg\s{0,10}-?\s{0,10}(?:nummer|nr\.?)|Invoice\s{0,10}(?:No\.?|Number|#))\s{0,40}[:#.]?\s{0,40}([A-Z0-9][A-Z0-9\-/._]{1,30}[A-Z0-9])/i;
  const number = numberRe.exec(text)?.[1] ?? null;

  const dateLabel = new RegExp(String.raw`(?:Rechnungsdatum|Belegdatum|Datum der Rechnung|Invoice date|Datum)\s{0,40}:?\s{0,40}` + DATE, 'i').exec(text);
  const anyDate = new RegExp(DATE).exec(text);
  const issueDate = dateLabel ? isoFrom(dateLabel[1], dateLabel[2], dateLabel[3]) : anyDate ? isoFrom(anyDate[1], anyDate[2], anyDate[3]) : null;

  const dueLabel = new RegExp(String.raw`(?:zahlbar\s+(?:bis|spätestens)(?:\s+zum)?|fällig\s+(?:am|bis|zum)|Fälligkeit(?:sdatum)?|Zahlungsziel)\s{0,40}:?\s{0,40}` + DATE, 'i').exec(text);
  const dueDate = dueLabel ? isoFrom(dueLabel[1], dueLabel[2], dueLabel[3]) : null;
  const dueDaysM = /(?:innerhalb|binnen)\s+(?:von\s+)?(\d{1,3})\s+Tag/i.exec(text) ?? /(\d{1,3})\s+Tage\s+netto/i.exec(text);
  const dueDays = dueDaysM ? Number(dueDaysM[1]) : null;

  const gross = amountAfter(text, String.raw`Gesamtbetrag|Rechnungsbetrag|Endbetrag|Gesamtsumme|Bruttobetrag|Summe\s+brutto|Brutto(?:summe)?|zu\s+zahlen(?:der\s+Betrag)?|Zahlbetrag|Total`);
  const net = amountAfter(text, String.raw`Nettobetrag|Summe\s+netto|Netto(?:summe|betrag)?|Warenwert|Zwischensumme`);

  const taxRates: Extracted['taxRates'] = [];
  const taxRe = new RegExp(String.raw`(\d{1,2})(?:[,.]0{1,2})?\s?%\s*(?:MwSt\.?|USt\.?|Mehrwertsteuer|Umsatzsteuer)[^\n\d-]{0,40}` + AMOUNT, 'gi');
  const taxRe2 = new RegExp(String.raw`(?:MwSt\.?|USt\.?|Mehrwertsteuer|Umsatzsteuer)\s*(\d{1,2})(?:[,.]0{1,2})?\s?%[^\n\d-]{0,40}` + AMOUNT, 'gi');
  for (const re of [taxRe, taxRe2]) {
    for (const m of text.matchAll(re)) {
      const rate = Number(m[1]);
      if (![19, 7, 0].includes(rate)) continue;
      const amount = parseAmount(m[2]);
      const hit = taxRates.find((t) => t.rate === rate);
      if (hit) hit.tax = amount;
      else taxRates.push({ rate, tax: amount, net: null });
    }
  }
  let tax = taxRates.length ? taxRates.reduce((s, t) => s + (t.tax ?? 0), 0) : amountAfter(text, String.raw`MwSt\.?|USt\.?|Mehrwertsteuer|Umsatzsteuer`);
  if (tax !== null) tax = Math.round(tax * 100) / 100;

  const vatIds = [...new Set([...text.matchAll(/\bDE\s?(\d{3})\s?(\d{3})\s?(\d{3})\b/g)].map((m) => `DE${m[1]}${m[2]}${m[3]}`))];
  const ibans = [
    ...new Set(
      [...text.matchAll(/\b([A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){3,7}(?:\s?[A-Z0-9]{1,3})?)\b/g)]
        .map((m) => m[1].replace(/\s/g, ''))
        .filter((i) => isValidIban(i)),
    ),
  ];

  return {
    number,
    issueDate,
    dueDate,
    dueDays,
    net,
    tax,
    gross,
    taxRates,
    vatIds,
    ibans,
    reverseCharge: /Steuerschuldnerschaft\s+des\s+Leistungsempf|§\s*13\s*b|reverse\s+charge/i.test(text),
    isCreditNote: /^[ \t]*(Gutschrift|Rechnungskorrektur|Stornorechnung)\b/im.test(text),
  };
}

/** Stimmen netto + Steuer = brutto? Dann sind die Summen verlässlich. */
export function totalsConsistent(e: Pick<Extracted, 'net' | 'tax' | 'gross'>) {
  return e.net !== null && e.tax !== null && e.gross !== null && Math.abs(e.net + e.tax - e.gross) <= 0.02;
}
