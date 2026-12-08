/**
 * Umwandler für Werte aus Odoo (API) und CSV-Exporten – reine Funktionen, ohne Datenbank (getestet in importer.test.mjs).
 */

/**
 * Zahl aus API (number) oder CSV (Text). Versteht Dezimalpunkt und -komma sowie Tausendertrenner, wie sie Excel mit
 * deutschem Zahlenformat schreibt: „1.234,56“ → 1234.56, „1,234.56“ → 1234.56, „1.234.567“ → 1234567.
 * Ein einzelner Punkt ohne Komma bleibt Dezimalpunkt („1.234“ → 1.234), so exportiert Odoo selbst.
 */
export function parseNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (v === null || v === undefined || v === false) return null;
  let s = String(v).trim().replace(/[\s  ']/g, '').replace(/€$|^€/, '');
  if (!s) return null;
  if (/^[-+]?\d{1,3}(\.\d{3})+,\d+$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^[-+]?\d{1,3}(,\d{3})+\.\d+$/.test(s)) s = s.replace(/,/g, '');
  else if (/^[-+]?\d{1,3}(\.\d{3}){2,}$/.test(s)) s = s.replace(/\./g, '');
  else if (/^[-+]?\d*,\d+$/.test(s)) s = s.replace(',', '.');
  else if (/^[-+]?\d{1,3}(\.\d{3})+,$/.test(s)) s = s.replace(/\./g, '').replace(',', '');
  const n = Number(s);
  return s !== '' && Number.isFinite(n) ? n : null;
}

export interface PaymentTerm {
  /** Zahlungsziel netto in Tagen (0 = sofort) */
  days: number | null;
  skontoDays: number | null;
  skontoPercent: number | null;
  /** mehrere Fristen im Namen – wie gelesen (für den Bericht) */
  note: string | null;
}

const DAYS = String.raw`(\d{1,3})\s*(?:tage?n?|days?)`;
const PCT = String.raw`(\d{1,2}(?:[.,]\d{1,2})?)\s*%`;

/**
 * Zahlungsbedingung aus dem Namen (oder der externen Kennung) lesen:
 *   „30 Tage netto“ → 30 · „Sofort zahlbar“ → 0 · „account.account_payment_term_14days“ → 14
 *   „10 Tage 2 % Skonto, 30 Tage netto“ → Ziel 30, Skonto 2 % binnen 10 Tagen
 *   „2 % Skonto innerhalb 14 Tagen, 45 Tage rein netto“ → Ziel 45, Skonto 2 % binnen 14 Tagen
 * Ziel ist die Frist mit „netto“, sonst die längste. Skonto nur, wenn Prozent und Frist zusammenstehen (1–90 Tage, unter 20 %).
 */
export function parsePaymentTerm(text: string): PaymentTerm {
  const t = text.toLowerCase().replace(/_/g, ' ');
  const all = [...t.matchAll(new RegExp(DAYS, 'g'))].map((m) => Number(m[1]));
  let skontoDays: number | null = null;
  let skontoPercent: number | null = null;
  const sk =
    new RegExp(`${DAYS}[^,;%\\d]{0,20}${PCT}`).exec(t) ??
    (() => {
      const m = new RegExp(`${PCT}[^,;%\\d]{0,40}?${DAYS}`).exec(t);
      return m ? ([m[0], m[2], m[1]] as unknown as RegExpExecArray) : null;
    })();
  if (sk) {
    const d = Number(sk[1]);
    const p = Number(String(sk[2]).replace(',', '.'));
    if (d >= 1 && d <= 90 && p > 0 && p < 20) {
      skontoDays = d;
      skontoPercent = p;
    }
  }
  const netto = new RegExp(`${DAYS}\\s*(?:rein\\s*)?(?:netto|net)\\b`).exec(t) ?? new RegExp(`(?:netto|net)\\s*(?:innerhalb|binnen|within|in)?\\s*${DAYS}`).exec(t);
  let days: number | null = null;
  if (netto) days = Number(netto[1]);
  else if (all.length) {
    // ohne „netto“: die längste Frist, die nicht die Skontofrist ist (bei nur einer Frist diese)
    const rest = all.filter((d) => d !== skontoDays);
    days = rest.length ? Math.max(...rest) : Math.max(...all);
  } else if (/sofort|immediate|ohne abzug/.test(t)) days = 0;
  else {
    const plain = /(?:^|\s)(\d{1,3})(?:\s|$)/.exec(t);
    days = plain ? Number(plain[1]) : null;
  }
  const distinct = [...new Set(all)];
  const skontoMissed = skontoDays === null && /%|skonto|\d\s*\/\s*\d/.test(t);
  const note =
    distinct.length > 1 || skontoMissed
      ? `Ziel ${days ?? '?'} Tage${skontoDays !== null ? `, Skonto ${String(skontoPercent).replace('.', ',')} % binnen ${skontoDays} Tagen` : ''}${skontoMissed ? ', Skonto nicht erkannt – bitte am Kontakt eintragen' : ''}`
      : null;
  return { days, skontoDays, skontoPercent, note };
}

export interface TaxRef {
  ref: string;
  name?: string;
}

/**
 * Steuersatz eines Produkts aus seinen Odoo-Steuern: „19% USt“, „account.1_tax_ust_19_skr03“ → '19'; steuerfrei, § 13b,
 * innergemeinschaftlich, Ausfuhr → '0'. `null`, wenn keine oder keine erkannte Steuer dabei ist.
 */
export function taxRateOf(taxes: TaxRef[]): '19' | '7' | '0' | null {
  for (const t of taxes) {
    const text = `${t.name ?? ''} ${t.ref}`.toLowerCase();
    const m = /(\d{1,2}(?:[.,]\d+)?)\s*%/.exec(t.name ?? '') ?? /_(19|7|0)(?:_|$)/.exec(t.ref);
    if (m) {
      const r = String(Number(m[1].replace(',', '.')));
      if (r === '19' || r === '7' || r === '0') return r;
    }
    if (/steuerfrei|tax[ -]?free|exempt|13\s*b|reverse|innergemeinschaftl|intra|ausfuhr|export|drittland/.test(text)) return '0';
  }
  return null;
}
