/**
 * Dokumentvorlagen im Speicher: welche Dokumente ein Bereich hat (Auswahl am Knopf „Drucken“, Prüfung der Automatisierungen).
 * Geladen mit den eigenen Feldern (customFields.ts). Gedruckt wird immer mit dem Stand aus der Datenbank (printDocument.ts).
 */
import { asc, eq } from 'drizzle-orm';
import { db, type Tx } from '../db/client';
import { printDocuments } from '../db/schema';

export interface DocumentRef {
  id: number;
  name: string;
  model: string;
}

let documents: DocumentRef[] = [];

export const readDocuments = (tx: Tx = db): Promise<DocumentRef[]> =>
  tx
    .select({ id: printDocuments.id, name: printDocuments.name, model: printDocuments.model })
    .from(printDocuments)
    .where(eq(printDocuments.active, true))
    .orderBy(asc(printDocuments.sequence), asc(printDocuments.name));

export function applyDocuments(rows: DocumentRef[]) {
  documents = rows;
}

export async function loadDocuments(tx: Tx = db) {
  applyDocuments(await readDocuments(tx));
}

export const documentsFor = (model: string) => documents.filter((d) => d.model === model).map(({ id, name }) => ({ id, name }));
