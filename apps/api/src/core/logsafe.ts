/**
 * Fehler fürs Protokoll ohne Datenwerte (Issue #12). drizzle hängt an „Failed query: …“ die Parameter an
 * („params: <Schlüssel-Hash>,true“) – das können Passwort- und Schlüssel-Hashes, Namen, IBANs oder E-Mail-Adressen sein.
 * Ins Protokoll kommen: Art des Fehlers, SQL-Anweisung ohne Parameter, SQLSTATE, Name der Bedingung und die Meldung der
 * Datenbank mit geschwärzten Werten in Anführungszeichen bzw. Klammern; dazu der Aufrufstapel.
 */
const MAX_SQL = 500;

/** Werte in Meldungen der Datenbank schwärzen: "abc" / 'abc' / (…)=(…) */
export function redact(text: string): string {
  return text
    .replace(/\)=\([^)]*\)/g, ')=(…)')
    // Namen nach „relation/column/constraint …“ bleiben lesbar, alles andere in Anführungszeichen ist ein Wert
    .replace(/(\b(?:relation|column|constraint|table|index|function|type|schema|trigger|sequence|operator|database|role)\s+)?"([^"]*)"/gi, (m, kw: string | undefined) => (kw ? m : '"…"'))
    .replace(/'[^']*'/g, "'…'")
    .replace(/(params|parameters|password|passwort|token|secret|key|hash|iban)\s*[:=]\s*\S.*$/gim, '$1: …');
}

export function errText(err: unknown): string {
  if (!(err instanceof Error)) return redact(String(err));
  const cause = (err as { cause?: { code?: string; constraint?: string; message?: string } }).cause;
  const frames = (err.stack ?? '').split('\n').filter((l) => /^\s+at /.test(l)).slice(0, 8).join('\n');
  const failed = /^Failed query: ([\s\S]*?)(?:\nparams:[\s\S]*)?$/.exec(err.message);
  if (failed) {
    const stmt = failed[1].replace(/\s+/g, ' ').trim().slice(0, MAX_SQL);
    const db = cause ? ` – Datenbank${cause.code ? ` ${cause.code}` : ''}${cause.constraint ? ` (${cause.constraint})` : ''}: ${redact(cause.message ?? '')}` : '';
    return `${err.name}: ${stmt}${db}${frames ? `\n${frames}` : ''}`;
  }
  const code = (err as { code?: string }).code;
  return `${err.name}${code ? ` ${code}` : ''}: ${redact(err.message)}${frames ? `\n${frames}` : ''}`;
}

/**
 * eine Zeile für Befehle auf der Kommandozeile (Import, Vorlagenpakete): eigene Meldungen unverändert, damit sie
 * verständlich bleiben; Datenbankfehler wie in errText ohne Parameter und mit geschwärzten Werten.
 */
export function errLine(err: unknown): string {
  const fromDb = err instanceof Error && (err.message.startsWith('Failed query: ') || err.name === 'DatabaseError' || 'cause' in err);
  if (err instanceof Error && !fromDb) return err.message;
  return errText(err).split('\n')[0];
}
