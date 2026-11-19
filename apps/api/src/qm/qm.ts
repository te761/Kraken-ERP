/**
 * QM-Dokumentenlenkung: PDF der Fassung erzeugen (in Kraken geschrieben → pdfmake; Word/Excel → Gotenberg, MIT,
 * optionaler Docker-Dienst; PDF bleibt PDF), Kopf/Fuß stempeln (pdf-lib, MIT), Schritte Prüfen/Freigeben.
 * Ablauf und Regeln (Vier-Augen, unveränderliche Freigaben, Lesebestätigungen) stehen in der Datenbank (Migration 0077).
 */
import { createHash } from 'node:crypto';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { PDFDocument, rgb, StandardFonts, degrees } from 'pdf-lib';
import type { Content } from 'pdfmake/interfaces';
import type { Tx } from '../db/client';
import { attachments, companies, qmDocTypes, qmDocuments, qmDocVersions, users } from '../db/schema';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { htmlToPdf } from '../core/html';
import { mm, renderPdfDoc } from '../core/pdf';

const OFFICE = /\.(docx?|xlsx?|pptx?|odt|ods|odp|rtf)$/i;
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
const de = (d: string | Date | null | undefined) => (d ? new Date(typeof d === 'string' && d.length === 10 ? `${d}T12:00:00Z` : d).toLocaleDateString('de-DE', { timeZone: 'Europe/Berlin' }) : '');

type Version = typeof qmDocVersions.$inferSelect;
type Doc = typeof qmDocuments.$inferSelect;

async function load(tx: Tx, versionId: number) {
  const [v] = await tx.select().from(qmDocVersions).where(eq(qmDocVersions.id, versionId));
  if (!v) throw new UserError('Fassung nicht gefunden', 404);
  const [d] = await tx.select().from(qmDocuments).where(eq(qmDocuments.id, v.documentId));
  const [t] = await tx.select().from(qmDocTypes).where(eq(qmDocTypes.id, d.typeId));
  return { v, d, t };
}

/** Quelldatei der Fassung: zuletzt angehängte Datei (nicht das erzeugte PDF) */
export async function sourceFile(tx: Tx, versionId: number) {
  const [f] = await tx
    .select()
    .from(attachments)
    .where(and(eq(attachments.model, 'qm_doc_version'), eq(attachments.recordId, versionId), sql`coalesce(${attachments.purpose}, '') <> 'qm_pdf'`))
    .orderBy(desc(attachments.id))
    .limit(1);
  return f ?? null;
}

/** Word/Excel/PowerPoint → PDF über Gotenberg (LibreOffice). Ohne GOTENBERG_URL: null */
export async function officeToPdf(name: string, data: Buffer): Promise<Buffer | null> {
  const base = process.env.GOTENBERG_URL?.replace(/\/$/, '');
  if (!base) return null;
  const form = new FormData();
  form.append('files', new Blob([new Uint8Array(data)]), name);
  const r = await fetch(`${base}/forms/libreoffice/convert`, { method: 'POST', body: form, signal: AbortSignal.timeout(120_000) });
  if (!r.ok) throw new UserError(`PDF-Umwandlung fehlgeschlagen (${r.status}): ${(await r.text()).slice(0, 200)}`, 502);
  return Buffer.from(await r.arrayBuffer());
}

/** Text-Dokument als PDF mit Dokumentkopf */
async function textPdf(d: Doc, v: Version, typeName: string, company: string) {
  const head: Content = {
    table: {
      widths: ['*', 'auto'],
      body: [
        [
          { stack: [{ text: company, fontSize: 8, color: '#5c6b6e' }, { text: d.title, fontSize: 14, bold: true }, { text: typeName, fontSize: 8.5, color: '#5c6b6e' }] },
          { stack: [{ text: d.number ?? '', bold: true, alignment: 'right' }, { text: `Fassung ${v.revision}`, fontSize: 8.5, alignment: 'right' }] },
        ],
      ],
    },
    layout: 'noBorders',
    margin: [0, 0, 0, 10],
  };
  const purpose: Content[] = d.purpose ? [{ text: d.purpose, italics: true, color: '#444444', margin: [0, 0, 0, 8] }] : [];
  return renderPdfDoc({
    pageSize: 'A4',
    pageMargins: [mm(22), mm(20), mm(18), mm(22)],
    info: { title: `${d.number} ${d.title}`, creator: 'Kraken' },
    content: [head, ...purpose, ...htmlToPdf(v.content)],
  });
}

/** Kopf und Fuß auf jede Seite: Nummer/Fassung, gültig ab / Freigabe – oder „ENTWURF“ quer über die Seite */
export async function stamp(pdf: Buffer, top: string, bottom: string, draft: boolean) {
  const doc = await PDFDocument.load(pdf, { ignoreEncryption: true });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  // Helvetica kennt nur WinAnsi – Zeichen außerhalb ersetzen
  const safe = (s: string) => s.replace(/[–—]/g, '-').replace(/[„“”]/g, '"').replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');
  const pages = doc.getPages();
  pages.forEach((p, i) => {
    const { width, height } = p.getSize();
    p.drawText(safe(top), { x: 28, y: height - 14, size: 7, font, color: rgb(0.35, 0.4, 0.42) });
    p.drawText(safe(`${bottom}   Seite ${i + 1} von ${pages.length}`), { x: 28, y: 10, size: 7, font, color: rgb(0.35, 0.4, 0.42) });
    if (draft)
      p.drawText('ENTWURF - NICHT FREIGEGEBEN', { x: width * 0.13, y: height * 0.32, size: 42, font: bold, color: rgb(0.85, 0.2, 0.2), opacity: 0.18, rotate: degrees(45) });
  });
  doc.setProducer('Kraken');
  return Buffer.from(await doc.save());
}

/** PDF der Fassung erzeugen und als Anhang (purpose qm_pdf) ablegen; vorheriges ersetzen. Gibt Anhang-ID oder null. */
async function buildPdf(tx: Tx, versionId: number, release: { by: string; on: string } | null): Promise<{ pdfId: number | null; hash: string }> {
  const { v, d, t } = await load(tx, versionId);
  // Dokument für alle Unternehmen (ohne Unternehmen): Kopf ohne Firmennamen (Issue #22)
  const [c] = d.companyId ? await tx.select({ name: companies.name }).from(companies).where(eq(companies.id, d.companyId)) : [];
  let base: Buffer | null = null;
  const hash = createHash('sha256');
  if (v.contentKind === 'text') {
    base = await textPdf(d, v, t.name, c?.name ?? '');
    hash.update(v.content ?? '');
  } else {
    const src = await sourceFile(tx, v.id);
    if (!src) throw new UserError('Bitte zuerst die Datei an diese Version hängen', 400, { fileId: 'Pflicht' });
    hash.update(src.data);
    if (src.mimeType === 'application/pdf' || /\.pdf$/i.test(src.name)) base = src.data;
    else if (OFFICE.test(src.name)) base = await officeToPdf(src.name, src.data);
    if (v.fileId !== src.id) await tx.update(qmDocVersions).set({ fileId: src.id }).where(eq(qmDocVersions.id, v.id));
  }
  await tx.delete(attachments).where(and(eq(attachments.model, 'qm_doc_version'), eq(attachments.recordId, v.id), eq(attachments.purpose, 'qm_pdf')));
  // Ohne gestempeltes PDF ginge bei Word/Excel die bearbeitbare Originaldatei als „gültige Fassung“ hinaus (Issue #22)
  if (!base && release) {
    throw new UserError(
      'Die Datei lässt sich nicht in ein gestempeltes PDF umwandeln (PDF-Dienst GOTENBERG_URL nicht eingerichtet oder Dateiart nicht unterstützt) – bitte als PDF hochladen oder den PDF-Dienst einrichten',
      409,
    );
  }
  if (!base) return { pdfId: null, hash: hash.digest('hex') };
  const top = `${c?.name ? `${c.name}  |  ` : ''}${d.number}  ${d.title}  |  Fassung ${v.revision}`;
  const bottom = release
    ? `Gültig ab ${de(release.on)} - freigegeben von ${release.by} - Ausdruck unterliegt nicht dem Änderungsdienst`
    : 'Entwurf - nicht gültig';
  const out = await stamp(base, top, bottom, !release);
  const [a] = await tx
    .insert(attachments)
    .values({ model: 'qm_doc_version', recordId: v.id, name: `${d.number}_F${v.revision}${release ? '' : '_Entwurf'}.pdf`, mimeType: 'application/pdf', size: out.length, data: out, purpose: 'qm_pdf' })
    .returning({ id: attachments.id });
  return { pdfId: a.id, hash: hash.digest('hex') };
}

/** Datei-Version: Quelldatei merken (für die Prüfung „Datei fehlt“ der Datenbank) */
async function noteSource(tx: Tx, v: Version) {
  if (v.contentKind !== 'file') return;
  const src = await sourceFile(tx, v.id);
  await tx.update(qmDocVersions).set({ fileId: src?.id ?? null }).where(eq(qmDocVersions.id, v.id));
}

export async function submitVersion(tx: Tx, user: UserContext, versionId: number) {
  const { v } = await load(tx, versionId);
  if (v.state !== 'draft') throw new UserError('Nur Entwürfe lassen sich einreichen', 409);
  await noteSource(tx, v);
  const next = v.reviewerId ? 'review' : 'approval';
  await tx.update(qmDocVersions).set({ state: next, lastComment: null, updatedAt: new Date(), updatedBy: user.id }).where(eq(qmDocVersions.id, v.id));
  // Vorschau mit „ENTWURF“ für Prüfung und Freigabe
  const { pdfId } = await buildPdf(tx, v.id, null);
  await tx.update(qmDocVersions).set({ pdfId }).where(eq(qmDocVersions.id, v.id));
  return next === 'review' ? 'Zur Prüfung geschickt' : 'Zur Freigabe geschickt';
}

export async function reviewVersion(tx: Tx, user: UserContext, versionId: number, ok: boolean, comment?: string | null) {
  const { v } = await load(tx, versionId);
  const role = v.state === 'review' ? v.reviewerId : v.state === 'approval' ? v.approverId : null;
  if (!role) throw new UserError('Diese Fassung wartet nicht auf Prüfung oder Freigabe', 409);
  if (role !== user.id) throw new UserError('Das darf nur die eingetragene Person', 403);
  if (!ok) {
    if (!comment?.trim()) throw new UserError('Bitte begründen, was geändert werden soll', 400, { comment: 'Pflicht' });
    await tx.update(qmDocVersions).set({ state: 'draft', lastComment: comment.trim(), updatedAt: new Date(), updatedBy: user.id }).where(eq(qmDocVersions.id, v.id));
    return 'Zurückgewiesen – die Fassung ist wieder Entwurf';
  }
  if (v.state === 'review') {
    await tx
      .update(qmDocVersions)
      .set({ state: 'approval', reviewedBy: user.id, lastComment: comment?.trim() || null, updatedAt: new Date(), updatedBy: user.id })
      .where(eq(qmDocVersions.id, v.id));
    return 'Geprüft – jetzt zur Freigabe';
  }
  // Freigabe: endgültiges PDF mit Stempel, Prüfsumme, gültig ab
  const [me] = await tx.select({ name: users.name }).from(users).where(eq(users.id, user.id));
  const on = v.validFrom ?? today();
  const { pdfId, hash } = await buildPdf(tx, v.id, { by: me?.name ?? `#${user.id}`, on: `${on}` });
  await tx
    .update(qmDocVersions)
    .set({ state: 'released', approvedBy: user.id, pdfId, contentHash: hash, validFrom: on, lastComment: comment?.trim() || null, updatedAt: new Date(), updatedBy: user.id })
    .where(eq(qmDocVersions.id, v.id));
  return `Freigegeben – gültig ab ${de(on)}`;
}

/** neue Fassung: Inhalt, Prüfer/Freigeber und (bei Dateien) die Quelldatei der letzten Fassung übernehmen */
export async function newVersion(tx: Tx, user: UserContext, documentId: number) {
  const [open] = await tx
    .select({ id: qmDocVersions.id })
    .from(qmDocVersions)
    .where(and(eq(qmDocVersions.documentId, documentId), inArray(qmDocVersions.state, ['draft', 'review', 'approval'])));
  if (open) return { id: open.id, created: false };
  const [last] = await tx.select().from(qmDocVersions).where(eq(qmDocVersions.documentId, documentId)).orderBy(desc(qmDocVersions.revision)).limit(1);
  const [v] = await tx
    .insert(qmDocVersions)
    .values({
      documentId,
      revision: 0,
      contentKind: last?.contentKind ?? 'text',
      content: last?.content ?? null,
      reviewerId: last?.reviewerId ?? null,
      approverId: last?.approverId ?? null,
      createdBy: user.id,
      updatedBy: user.id,
    })
    .returning();
  if (last?.contentKind === 'file') {
    const src = await sourceFile(tx, last.id);
    if (src)
      await tx.insert(attachments).values({ model: 'qm_doc_version', recordId: v.id, name: src.name, mimeType: src.mimeType, size: src.size, data: src.data, createdBy: user.id });
  }
  return { id: v.id, created: true };
}

export async function withdrawDocument(tx: Tx, user: UserContext, documentId: number) {
  const [cur] = await tx.select().from(qmDocVersions).where(and(eq(qmDocVersions.documentId, documentId), eq(qmDocVersions.state, 'released')));
  if (!cur) throw new UserError('Es gibt keine gültige Fassung', 409);
  await tx.update(qmDocVersions).set({ state: 'withdrawn', updatedAt: new Date(), updatedBy: user.id }).where(eq(qmDocVersions.id, cur.id));
}

/** Freigegebene Fassungen eines Dokuments (für die Leseansicht) */
export async function history(tx: Tx, documentId: number) {
  return tx
    .select({
      id: qmDocVersions.id,
      revision: qmDocVersions.revision,
      state: qmDocVersions.state,
      validFrom: qmDocVersions.validFrom,
      changeReason: qmDocVersions.changeReason,
      approvedBy: users.name,
    })
    .from(qmDocVersions)
    .leftJoin(users, eq(users.id, qmDocVersions.approvedBy))
    .where(and(eq(qmDocVersions.documentId, documentId), inArray(qmDocVersions.state, ['released', 'superseded', 'withdrawn'])))
    .orderBy(desc(qmDocVersions.revision));
}

