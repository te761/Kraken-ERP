import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import path from 'node:path';
import { Pool } from 'pg';
import { config } from '../config';
import * as schema from './schema';

/**
 * Zeitzone jeder Datenbank-Sitzung. Trigger und Abfragen nutzen current_date/now()::date (Rechnungsdatum beim Buchen,
 * Fälligkeiten, Nummernkreis je Jahr); die Anwendung rechnet überall mit dem Berliner Kalendertag. Ohne diese
 * Einstellung gilt die Zeitzone des Servers – bei einer Datenbank ohne TZ (CI, externer Server) UTC, und zwischen
 * Mitternacht und 1 bzw. 2 Uhr bekäme eine Rechnung das Datum von gestern.
 */
export const DB_SESSION_OPTIONS = '-c TimeZone=Europe/Berlin';

export const pool = new Pool({ connectionString: config.databaseUrl, max: 10, options: DB_SESSION_OPTIONS });

export const db = drizzle(pool, { schema });

export type Db = NodePgDatabase<typeof schema>;
/** Transaktion oder Datenbank – beides kann Abfragen ausführen. */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0] | Db;

export async function runMigrations() {
  // dist/db/client.js → apps/api/drizzle
  await migrate(db, { migrationsFolder: path.join(__dirname, '..', '..', 'drizzle') });
}
