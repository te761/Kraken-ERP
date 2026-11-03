import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import path from 'node:path';
import { Pool } from 'pg';
import { config } from '../config';
import * as schema from './schema';

export const pool = new Pool({ connectionString: config.databaseUrl, max: 10 });

export const db = drizzle(pool, { schema });

export type Db = NodePgDatabase<typeof schema>;
/** Transaktion oder Datenbank – beides kann Abfragen ausführen. */
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0] | Db;

export async function runMigrations() {
  // dist/db/client.js → apps/api/drizzle
  await migrate(db, { migrationsFolder: path.join(__dirname, '..', '..', 'drizzle') });
}
