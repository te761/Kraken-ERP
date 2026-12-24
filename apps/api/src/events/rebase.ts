/**
 * Nach dem Umzug auf einen anderen Datenbankserver (Sicherung eingespielt): Ereignisse sind nach der Transaktions-ID geordnet,
 * und die zählt je Server. Ein neuer Server beginnt wieder vorn – jede neue Änderung läge „vor“ dem Lesestand, Automatisierungen und
 * Anbindungen sähen ohne jede Fehlermeldung nichts mehr. Deshalb beim Start: Stehen IDs in der Datenbank, die dieser Server noch
 * gar nicht vergeben hat, rücken alle vorhandenen Ereignisse vor die erste neue Transaktion; was die Automatisierungen noch
 * nicht gelesen hatten, bleibt ungelesen.
 */
import { sql } from 'drizzle-orm';
import { db } from '../db/client';

/** IDs unterhalb von 3 vergibt PostgreSQL nie an normale Transaktionen */
const READ = '1';
const UNREAD = '2';
const NEXT = sql`pg_snapshot_xmax(pg_current_snapshot())`;

/** liefert die Zahl der umgestellten Ereignisse, null = gleicher Server, nichts zu tun */
export async function rebaseEvents(): Promise<number | null> {
  return db.transaction(async (tx) => {
    // zwei API-Instanzen: die zweite wartet und findet dann nichts mehr zu tun
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('kraken_events_rebase'))`);
    const foreign = (
      await tx.execute(sql`
        SELECT 1 WHERE (SELECT xact_id FROM events ORDER BY xact_id DESC, id DESC LIMIT 1) >= ${NEXT}
                    OR (SELECT xact_id FROM automation_cursor WHERE id = 1) >= ${NEXT}`)
    ).rows.length;
    if (!foreign) return null;
    const res = await tx.execute(sql`
      UPDATE events e SET xact_id = CASE WHEN c.id IS NULL OR (e.xact_id, e.id) <= (c.xact_id, c.event_id) THEN ${READ}::xid8 ELSE ${UNREAD}::xid8 END
      FROM (SELECT 1) one LEFT JOIN automation_cursor c ON c.id = 1`);
    await tx.execute(sql`UPDATE automation_cursor SET xact_id = ${READ}::xid8, event_id = coalesce((SELECT max(id) FROM events WHERE xact_id = ${READ}::xid8), 0) WHERE id = 1`);
    return res.rowCount ?? 0;
  });
}

/**
 * Lesestand einer Anbindung, die ihn selbst aufbewahrt: Stammt er vom früheren Server, geht es nach der Nummer des Ereignisses weiter.
 * Ein Ereignis kann dabei ein zweites Mal kommen, keins fehlt.
 */
export async function localCursor(cursor: [string, number]): Promise<[string, number]> {
  const { rows } = await db.execute(sql`SELECT ${cursor[0]}::xid8 >= ${NEXT} AS foreign`);
  return rows[0].foreign ? [READ, cursor[1]] : cursor;
}
