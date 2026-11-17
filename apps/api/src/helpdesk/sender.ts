/**
 * Gehört der Absender einer E-Mail zu einem Ticket? Eine Antwort mit der Ticketnummer im Betreff wird nur dann an dieses Ticket
 * gehängt (und öffnet es wieder), wenn die Absenderadresse eine der Adressen des Tickets ist – die Nummer allein genügt nicht
 * (Ticketnummern zählen hoch und sind leicht zu erraten). Ohne Prüfung des Absenders durch den Mailserver (SPF/DKIM) bleibt
 * die Absenderadresse fälschbar: wer Nummer UND eine Adresse des Tickets kennt, kommt weiterhin durch – aber nicht mehr jeder.
 */

/** „Anna Meier <Anna@Firma.de>“ oder „anna@firma.de“ → „anna@firma.de“ (klein, ohne Name und Leerzeichen); leer, wenn keine Adresse erkennbar */
export function normalizeEmail(v: string | null | undefined): string {
  const s = String(v ?? '').trim();
  const angle = /<([^<>\s]+@[^<>\s]+)>/.exec(s)?.[1];
  const plain = angle ?? (/^[^\s@<>,;]+@[^\s@<>,;]+$/.test(s) ? s : '');
  return plain.toLowerCase();
}

/** Felder mit mehreren Adressen (z. B. „rechnung@a.de, buchhaltung@a.de“) */
export function splitAddresses(v: string | null | undefined): string[] {
  return String(v ?? '')
    .split(/[,;\s]+/)
    .map((x) => normalizeEmail(x))
    .filter(Boolean);
}

/** Die Adressen des Tickets (Kontakt, Anfragende, Kunde und dessen Ansprechpartner, Zuständige, Team) gegen den Absender halten */
export function senderBelongs(ticketAddresses: Iterable<string>, sender: string | null | undefined): boolean {
  const s = normalizeEmail(sender);
  if (!s) return false;
  for (const a of ticketAddresses) if (normalizeEmail(a) === s) return true;
  return false;
}

/** Ticketnummer aus dem Betreff nehmen, damit ein nicht zugeordnetes Ticket nicht wie eine Antwort auf das fremde aussieht */
export function stripTicketRef(subject: string, ref: RegExp): string {
  return subject.replace(ref, '').replace(/\s{2,}/g, ' ').replace(/^\s*(AW|RE|WG|FW|Fwd):\s*$/i, '').trim();
}
