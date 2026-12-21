/**
 * Eigene Felder laden: beim Start, nach jeder Änderung im selben Vorgang und über LISTEN kraken_custom_fields
 * (die Datenbank meldet Änderungen erst beim Commit – so sehen alle Server-Prozesse denselben Stand).
 */
import { Logger } from '@nestjs/common';
import { asc } from 'drizzle-orm';
import type { PoolClient } from 'pg';
import { db, pool, Tx } from '../db/client';
import { customFields } from '../db/schema';
import { applyCustomFields, CustomFieldRow } from './registry';
import { loadTerms } from './terms';
import { loadViews } from './views';
import { errText } from './logsafe';

export async function loadCustomFields(tx: Tx = db) {
  const rows = await tx.select().from(customFields).orderBy(asc(customFields.sequence), asc(customFields.id));
  applyCustomFields(rows as CustomFieldRow[]);
}

let listener: PoolClient | null = null;

export function listenCustomFields() {
  const log = new Logger('EigeneFelder');
  // eigene Felder, eigene Bezeichnungen und angepasste Formulare/Listen melden sich über denselben Kanal
  const reload = () => void Promise.all([loadCustomFields(), loadTerms(), loadViews()]).catch((e) => log.error(errText(e)));
  const listen = async () => {
    try {
      listener = await pool.connect();
      listener.on('notification', reload);
      listener.on('error', () => {
        listener?.release(true);
        listener = null;
        setTimeout(listen, 5_000).unref();
      });
      await listener.query('LISTEN kraken_custom_fields');
    } catch {
      setTimeout(listen, 5_000).unref();
    }
  };
  void listen();
}
