import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import path from 'node:path';
import { Pool } from 'pg';
import { config } from '../config';
import { errLine } from '../core/logsafe';
import * as schema from './schema';

/**
 * Zeitzone jeder Datenbank-Sitzung. Trigger und Abfragen nutzen current_date/now()::date (Rechnungsdatum beim Buchen,
 * Fälligkeiten, Nummernkreis je Jahr); die Anwendung rechnet überall mit dem Berliner Kalendertag. Ohne diese
 * Einstellung gilt die Zeitzone des Servers – bei einer Datenbank ohne TZ (CI, externer Server) UTC, und zwischen
 * Mitternacht und 1 bzw. 2 Uhr bekäme eine Rechnung das Datum von gestern.
 *
 * JIT aus: PostgreSQL übersetzt Abfragen sonst ab einer geschätzten Größe vor dem Ausführen in Maschinencode. Bei den Abfragen
 * hier dauert das Übersetzen (bis zu 2 s) länger als die Abfrage selbst, z. B. bei Nachkalkulation und Auswertungen.
 */
export const DB_SESSION_OPTIONS = '-c TimeZone=Europe/Berlin -c jit=off';

export const pool = new Pool({ connectionString: config.databaseUrl, max: 10, options: DB_SESSION_OPTIONS });

// Bricht die Datenbank eine ruhende Verbindung ab (Neustart, Wartung, Netz), meldet der Pool das als Ereignis. Ohne diesen
// Empfänger beendet Node den ganzen Server; so ersetzt der Pool die Verbindung bei der nächsten Anfrage.
pool.on('error', (e) => console.error(`Datenbank-Verbindung unterbrochen: ${errLine(e)}`));
// Gerade benutzte Verbindungen überwacht der Pool nicht: Fiele eine mitten in einer Transaktion zwischen zwei Abfragen weg, beendete
// das ebenfalls den Server. Den Fehler bekommt die Transaktion mit ihrer nächsten Abfrage, der Pool ersetzt die Verbindung danach.
pool.on('connect', (client) => void client.on('error', () => undefined));

export const db = drizzle(pool, { schema });

export type Db = NodePgDatabase<typeof schema>;
/** Transaktion oder Datenbank – beides kann Abfragen ausführen. */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0] | Db;

export async function runMigrations() {
  // dist/db/client.js → apps/api/drizzle
  await migrate(db, { migrationsFolder: path.join(__dirname, '..', '..', 'drizzle') });
}
