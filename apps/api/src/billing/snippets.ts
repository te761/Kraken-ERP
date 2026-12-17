/**
 * Textbausteine: Standardtexte je Belegart und Platzhalter wie {kunde}. Die Platzhalter bleiben im gespeicherten Text
 * stehen und werden erst beim Drucken gefüllt – so passt z. B. {nummer} auch auf eine Rechnung, die ihre Nummer erst
 * beim Buchen bekommt. Welche Platzhalter es gibt, prüft die Datenbank beim Speichern eines Bausteins
 * (kraken_snippet_placeholders, Migration 0171).
 */
import { sql } from 'drizzle-orm';
import type { Tx } from '../db/client';

/** Platzhalter und was eingesetzt wird (für Hilfe und Oberfläche) */
export const PLACEHOLDERS: [string, string][] = [
  ['kunde', 'Name des Kunden'],
  ['projekt', 'Projekt'],
  ['bezeichnung', 'Bezeichnung des Auftrags, sonst Projekt'],
  ['nummer', 'Angebots-, Auftrags- bzw. Rechnungsnummer'],
  ['datum', 'Datum des Belegs'],
  ['gueltig_bis', 'Angebot gültig bis'],
  ['zahlungsziel', 'Zahlungsziel in Tagen'],
  ['faellig_am', 'Rechnung fällig am'],
  ['bestellnummer', 'Bestellnummer des Kunden'],
  ['leistungszeitraum', 'Leistungszeitraum der Rechnung'],
  ['firma', 'eigenes Unternehmen'],
];

export const PLACEHOLDER_HELP = `Platzhalter (werden beim Drucken gefüllt): ${PLACEHOLDERS.map(([k, l]) => `{${k}} ${l}`).join(', ')}`;

export type SnippetValues = Partial<Record<(typeof PLACEHOLDERS)[number][0], string | number | null | undefined>>;

/** {platzhalter} durch Werte ersetzen; unbekannte bleiben stehen, fehlende Werte werden leer */
export function fillPlaceholders(text: string | null | undefined, values: SnippetValues): string {
  if (!text) return '';
  const known = new Set(PLACEHOLDERS.map(([k]) => k));
  // leerer Wert: das Leerzeichen davor entfällt mit („für {bezeichnung} an“ → „für an“, nicht „für  an“)
  return text.replace(/( ?)\{([^{}\s]{1,40})\}/g, (all, space: string, key: string) => {
    if (!known.has(key)) return all;
    const v = values[key as keyof SnippetValues];
    return v === null || v === undefined || v === '' ? '' : `${space}${v}`;
  });
}

/** Belegarten eines Angebots/Auftrags bzw. einer Rechnung – genaueste zuerst */
export function snippetDocuments(doc: { model: 'sale_order'; state: string } | { model: 'invoice'; invoiceType: string }): string[] {
  if (doc.model === 'sale_order') return [['draft', 'sent'].includes(doc.state) ? 'quote' : 'confirmation', 'all'];
  if (doc.invoiceType === 'down_payment') return ['down_payment', 'invoice', 'all'];
  if (doc.invoiceType === 'final') return ['final', 'invoice', 'all'];
  return ['invoice', 'all'];
}

/** Standardtext (Einleitung oder Schlusstext) für Belegart, Unternehmen und Geschäftsbereich; null = keiner */
export async function defaultSnippet(tx: Tx, usage: 'intro' | 'footer', documents: string[], companyId: number | null, areaId: number | null) {
  const res = await tx.execute(
    sql`SELECT text_snippet_default(${usage}, ${`{${documents.join(',')}}`}::text[], ${companyId}::int, ${areaId}::int) AS body`,
  );
  return ((res.rows[0] as { body: string | null } | undefined)?.body ?? null) as string | null;
}
