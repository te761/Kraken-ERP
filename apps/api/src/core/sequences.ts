import { eq, sql } from 'drizzle-orm';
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
