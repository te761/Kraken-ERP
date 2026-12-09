/**
 * Anzeige von formatiertem Text (Feldtyp „html“) ohne Editor – eigene Datei, damit Seiten, die nur anzeigen,
 * den Editor (TipTap, groß) nicht mitladen. Der Editor steht in RichText.tsx und wird erst beim Bearbeiten geladen.
 */
import { useMemo } from 'react';
import { sanitizeHtml } from './safeHtml';

/** Anzeige (HTML kommt bereinigt vom Server) */
export function RichView({ html }: { html: string | null | undefined }) {
  // zweite Bereinigung beim Anzeigen (siehe safeHtml.ts)
  const safe = useMemo(() => (html ? sanitizeHtml(html) : ''), [html]);
  if (!html) return <span className="ro">—</span>;
  return <div className="rich-body ro-rich" dangerouslySetInnerHTML={{ __html: safe }} />;
}
