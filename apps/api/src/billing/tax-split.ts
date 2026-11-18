/**
 * Steuer je Steuersatz auf die Buchungszeilen verteilen (DATEV-Export der Eingangsrechnungen).
 *
 * Die Datenbank rechnet die Steuer einer Rechnung je Steuersatz: `round(Summe Netto × Satz / 100, 2)` (kaufmännisch,
 * von Null weg). Teilt eine Rechnung einen Steuersatz auf mehrere Konten, würde die Steuer je Konto gerundet die
 * Rechnungssumme um einen Cent verfehlen. Hier wird die Steuer je Satz einmal gerechnet und anteilig auf die Konten
 * verteilt; das letzte Konto bekommt den Rest, die Summe stimmt damit immer mit der Rechnung überein.
 * Rechnet in Cent (ganze Zahlen), damit keine Gleitkomma-Abweichung entsteht.
 */

export interface TaxGroup {
  rate: string;
  account: string | null;
  /** Netto in Euro */
  net: number;
}

export interface GrossLine extends TaxGroup {
  /** Brutto in Euro (bei Reverse-Charge = Netto) */
  gross: number;
}

const cents = (euro: number) => Math.round(euro * 100);
/** n / 100 auf ganze Zahl, Hälften von Null weg (wie `round` in PostgreSQL für numeric) */
const divRound = (n: number, d: number) => Math.sign(n) * Math.floor((Math.abs(n) * 2 + d) / (d * 2));

export function splitTax(groups: TaxGroup[], reverseCharge: boolean): GrossLine[] {
  const out: GrossLine[] = [];
  for (const rate of [...new Set(groups.map((g) => g.rate))]) {
    const same = groups.filter((g) => g.rate === rate);
    const netC = same.map((g) => cents(g.net));
    const total = netC.reduce((a, b) => a + b, 0);
    const taxTotal = reverseCharge ? 0 : divRound(total * Number(rate), 100);
    let left = taxTotal;
    same.forEach((g, i) => {
      const last = i === same.length - 1;
      const share = last ? left : total === 0 ? 0 : divRound(taxTotal * netC[i], total);
      left -= share;
      out.push({ ...g, gross: (netC[i] + share) / 100 });
    });
  }
  return out;
}
