/**
 * Anhänge abrufen: zuerst nur die Angaben (wem die Datei gehört, Name, Typ) lesen und die Berechtigung prüfen, den Inhalt
 * (bis 15 MB, in der Datenbank) erst danach. Vorher lud jeder abgelehnte Abruf die ganze Datei – wer angemeldet ist, konnte
 * so mit fremden Nummern beliebig große Lesevorgänge auslösen.
 */
import { and, eq } from 'drizzle-orm';
import { db } from '../db/client';
import { attachments } from '../db/schema';

/** Angaben eines Anhangs ohne Inhalt; mit model nur Anhänge dieses Modells */
export async function attachmentInfo(id: number, model?: string) {
  const [a] = await db
    .select({ id: attachments.id, model: attachments.model, recordId: attachments.recordId, name: attachments.name, mimeType: attachments.mimeType })
    .from(attachments)
    .where(model ? and(eq(attachments.id, id), eq(attachments.model, model)) : eq(attachments.id, id));
  return a ?? null;
}

/** Inhalt eines Anhangs (null, wenn er inzwischen gelöscht wurde) */
export async function attachmentData(id: number): Promise<Buffer | null> {
  const [a] = await db.select({ data: attachments.data }).from(attachments).where(eq(attachments.id, id));
  return a?.data ?? null;
}
