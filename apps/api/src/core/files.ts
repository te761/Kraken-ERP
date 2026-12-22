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

const MAX_PIXELS = 4000 * 4000;

/** Bildgröße aus dem Kopf der Datei – ein winziges Bild mit riesigen Maßen würde beim Drucken den Speicher füllen */
export function tooManyPixels(buf: Buffer, png: boolean) {
  if (png) return buf.readUInt32BE(16) * buf.readUInt32BE(20) > MAX_PIXELS;
  for (let i = 2; i + 9 < buf.length && buf[i] === 0xff; i += 2 + buf.readUInt16BE(i + 2)) {
    if (buf[i + 1] >= 0xc0 && buf[i + 1] <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(buf[i + 1])) return buf.readUInt16BE(i + 5) * buf.readUInt16BE(i + 7) > MAX_PIXELS;
  }
  return true;
}
