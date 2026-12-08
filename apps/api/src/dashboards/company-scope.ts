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

/** Kommentare entfernen, damit `-- $__companies` nicht als Einschränkung zählt */
export function stripSqlComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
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
