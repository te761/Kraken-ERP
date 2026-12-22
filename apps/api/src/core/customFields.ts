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
import { applyTerms, readTerms } from './terms';
import { applyViews, readViews } from './views';
import { applyAreas, readAreas } from './areas';
import { applyApprovals, readApprovals } from './approvals';
import { applyDocuments, readDocuments } from './documentCache';
import { errText } from './logsafe';

const readCustomFields = async (tx: Tx = db) => (await tx.select().from(customFields).orderBy(asc(customFields.sequence), asc(customFields.id))) as CustomFieldRow[];

export async function loadCustomFields(tx: Tx = db) {
  applyCustomFields(await readCustomFields(tx));
}

/** Zähler der Ladevorgänge: ein älterer, der später fertig wird, überschreibt keinen neueren Stand */
let started = 0;
let applied = 0;

/**
 * Alles, was Administratoren ohne Programmierung einrichten, neu laden – in dieser Reihenfolge: eigene Bereiche (neue
 * Modellobjekte), eigene Felder daran, eigene Bezeichnungen, angepasste Formulare und Listen, Freigaberegeln, Dokumentvorlagen.
 */
export async function loadCustomizing(tx: Tx = db) {
  const mine = ++started;
  // erst alles lesen, dann in einem Schritt (ohne await dazwischen) anwenden – sonst sähe eine Anfrage in der Lücke z. B.
  // einen eigenen Bereich ohne seine Felder, und gleichzeitige Ladevorgänge (mehrere Meldungen nach einem Commit) mischten sich
  const areas = await readAreas(tx);
  const fields = await readCustomFields(tx);
  const termRows = await readTerms(tx);
  const views = await readViews(tx);
  const approvals = await readApprovals(tx);
  const documents = await readDocuments(tx);
  if (mine < applied) return;
  applied = mine;
  applyAreas(areas);
  applyCustomFields(fields);
  applyTerms(termRows);
  applyViews(views);
  applyApprovals(approvals);
  applyDocuments(documents);
}

let listener: PoolClient | null = null;

export function listenCustomFields() {
  const log = new Logger('EigeneFelder');
  // eigene Bereiche, eigene Felder, eigene Bezeichnungen und angepasste Formulare/Listen melden sich über denselben Kanal
  const reload = () => void loadCustomizing().catch((e) => log.error(errText(e)));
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
