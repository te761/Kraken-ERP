import { eq, sql } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import type { Tx } from '../db/client';
import { sequences } from '../db/schema';
import { UserError } from './errors';

/**
 * Nächste Nummer eines Nummernkreises – atomar über UPDATE … RETURNING,
 * damit parallele Buchungen nie dieselbe Nummer bekommen.
 */
export async function nextSequence(tx: Tx, code: string): Promise<string> {
  const [row] = await tx
    .update(sequences)
    .set({ nextNumber: sql`${sequences.nextNumber} + ${sequences.step}`, updatedAt: new Date() })
    .where(eq(sequences.code, code))
    .returning({
      number: sql<number>`${sequences.nextNumber} - ${sequences.step}`,
      prefix: sequences.prefix,
      padding: sequences.padding,
      active: sequences.active,
    });
  if (!row || !row.active) throw new UserError(`Nummernkreis "${code}" fehlt oder ist archiviert`);
  return row.prefix + String(row.number).padStart(row.padding, '0');
}

/**
 * Wie nextSequence, überspringt aber von Hand vergebene Nummern. Ohne das käme jede Neuanlage auf dieselbe belegte Nummer:
 * „bereits vergeben“ macht die ganze Transaktion rückgängig, auch das Weiterzählen.
 */
export async function nextFreeNumber(tx: Tx, code: string, column: PgColumn): Promise<string> {
  for (;;) {
    const number = await nextSequence(tx, code);
    const value = column.dataType === 'number' ? Number(number) : number;
    const [taken] = await tx.select({ one: sql`1` }).from(column.table).where(eq(column, value)).limit(1);
    if (!taken) return number;
  }
}
