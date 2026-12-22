/**
 * SQL-Panels und Unternehmen: Eine Abfrage läuft mit der Nur-Lese-Anmeldung über alle Unternehmen. Auf die Unternehmen
 * der ansehenden Person schränkt sie nur ein, wenn sie `$__companies` benutzt (z. B. `company_id = ANY($__companies)`).
 * Fehlt das und liest sie eine Tabelle mit company_id, sieht im Mehrfirmenbetrieb jede Person, die das Dashboard sieht,
 * die Daten aller Unternehmen. Beim Speichern muss das deshalb bestätigt werden (Panel-Option „allCompanies“), und das
 * Panel trägt beim Ansehen den Hinweis „alle Unternehmen“.
 *
 * Die Prüfung ist eine Heuristik über den Text der Abfrage (Kommentare entfernt, Tabellennamen als ganze Wörter). Sie soll
 * ein Versehen der Autorin verhindern – wer dashboard.sql hat, kann ohnehin jede lesbare Tabelle abfragen.
 */
import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { isReadableTable } from './access';

let tables: Promise<string[]> | null = null;

/** Nach dem Anlegen oder Löschen einer Tabelle (eigene Bereiche) neu aus dem Katalog lesen */
export function forgetCompanyTables() {
  tables = null;
}

/** Lesbare Tabellen mit Spalte company_id (einmal je Prozess aus dem Datenbankkatalog) */
export function companyTables(): Promise<string[]> {
  tables ??= db
    .execute(sql`SELECT DISTINCT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'company_id'`)
    .then((r) => (r.rows as { table_name: string }[]).map((x) => x.table_name).filter(isReadableTable).sort())
    .catch((e) => {
      tables = null;
      throw e;
    });
  return tables;
}

/**
 * Kommentare entfernen, damit `-- $__companies` nicht als Einschränkung zählt. Blockkommentare werden durch ein
 * Leerzeichen ersetzt, Zeilenkommentare durch `lineComment`. Ergebnis wie die Suchmuster `/\*[\s\S]*?\*\/` und
 * `--[^\n]*` nacheinander, aber in linearer Zeit: ein offener Blockkommentar ohne Ende (z. B. viele „/*“) wird nicht
 * für jede Stelle erneut bis zum Textende abgesucht.
 */
export function stripSqlComments(text: string, lineComment = ' '): string {
  let block = '';
  let i = 0;
  for (;;) {
    const start = text.indexOf('/*', i);
    const end = start < 0 ? -1 : text.indexOf('*/', start + 2);
    if (end < 0) break; // ohne „*/“ dahinter beginnt auch später kein vollständiger Kommentar mehr
    block += text.slice(i, start) + ' ';
    i = end + 2;
  }
  block += text.slice(i);
  let out = '';
  i = 0;
  for (;;) {
    const start = block.indexOf('--', i);
    if (start < 0) break;
    const end = block.indexOf('\n', start);
    out += block.slice(i, start) + lineComment;
    i = end < 0 ? block.length : end;
  }
  return out + block.slice(i);
}

/** Tabellen mit company_id, die die Abfrage liest, ohne auf $__companies einzuschränken (leer = in Ordnung) */
export function unscopedTablesIn(text: string, withCompany: string[]): string[] {
  const code = stripSqlComments(text).toLowerCase();
  if (/\$__companies\b/.test(code)) return [];
  return withCompany.filter((t) => new RegExp(`(^|[^a-z0-9_$])"?${t}"?(?![a-z0-9_$])`).test(code));
}

export async function unscopedTables(text: string): Promise<string[]> {
  return unscopedTablesIn(text, await companyTables());
}

/** Gibt es mehr als ein Unternehmen? Nur dann ist „alle Unternehmen“ für Ansehende ein Unterschied. */
export async function multiCompany(): Promise<boolean> {
  const r = await db.execute(sql`SELECT count(*)::int AS n FROM companies`);
  return ((r.rows[0] as { n: number } | undefined)?.n ?? 0) > 1;
}
