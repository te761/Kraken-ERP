/**
 * Transaktion im Namen eines Benutzers. Läuft sie für eine Automatisierung (user.automation), steht deren Nummer und die
 * Tiefe der Kette im Sitzungswert kraken.automation – der Ereignis-Trigger übernimmt beides in die Ereignisse
 * (Migration 0177). So löst sich eine Regel nicht mit ihren eigenen Änderungen wieder aus.
 */
import { sql } from 'drizzle-orm';
import { db, Tx } from '../db/client';
import type { UserContext } from './model';

export function userTransaction<T>(user: UserContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await markAutomation(tx, user);
    return fn(tx);
  });
}

/** Sitzungswert für die laufende Transaktion setzen (nur bei Automatisierungen) */
export async function markAutomation(tx: Tx, user: UserContext) {
  if (user.automation) await tx.execute(sql`select set_config('kraken.automation', ${`${user.automation.id}:${user.automation.depth}`}, true)`);
}
