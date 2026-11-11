/**
 * QM-Handbuch für alle (Recht qm.read): gültige Dokumente suchen und lesen, PDF/Datei laden, Kenntnisnahme bestätigen.
 *  - GET  /api/qm/library            gültige Dokumente (Suche, Art, Normkapitel) mit eigenem Lesestatus
 *  - GET  /api/qm/my-reads           offene Lesebestätigungen
 *  - GET  /api/qm/documents/:id      gültige Fassung (Text oder Datei), Änderungshistorie
 *  - GET  /api/qm/documents/:id/file pdf (gestempelt) oder Original der gültigen Fassung
 *  - POST /api/qm/documents/:id/confirm  „Gelesen und verstanden“
 */
import { Controller, ForbiddenException, Get, NotFoundException, Param, ParseIntPipe, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { CurrentUser } from '../auth/auth';
import type { UserContext } from '../core/model';
import { isModuleOn } from '../core/modules';
import { db } from '../db/client';
import { attachments, qmChapters, qmDocTypes, qmDocumentChapters, qmDocuments, qmDocVersions, qmReadReceipts, users } from '../db/schema';
import { history } from './qm';

function need(user: UserContext) {
  if (!isModuleOn('qm')) throw new NotFoundException({ message: 'Qualitätsmanagement ist ausgeschaltet' });
  if (!user.permissions.has('*') && !user.permissions.has('qm.read')) throw new ForbiddenException('Keine Berechtigung für das QM-Handbuch');
}
const visible = (user: UserContext) => or(isNull(qmDocuments.companyId), inArray(qmDocuments.companyId, user.companyIds));

@Controller('qm')
export class QmController {
  @Get('library')
  async library(@CurrentUser() user: UserContext, @Query() q: Record<string, string>) {
    need(user);
    const term = (q.q ?? '').trim();
    const rows = await db
      .select({
        id: qmDocuments.id,
        number: qmDocuments.number,
        title: qmDocuments.title,
        type: qmDocTypes.name,
        typeId: qmDocuments.typeId,
        revision: qmDocVersions.revision,
        validSince: qmDocuments.validSince,
        kind: qmDocVersions.contentKind,
        open: sql<boolean>`EXISTS (SELECT 1 FROM ${qmReadReceipts} r WHERE r.version_id = ${qmDocuments.currentVersionId} AND r.user_id = ${user.id} AND r.confirmed_at IS NULL)`,
        chapters: sql<string[]>`coalesce((SELECT array_agg(c.standard || ' ' || c.code ORDER BY c.standard, c.sequence) FROM ${qmDocumentChapters} x JOIN ${qmChapters} c ON c.id = x.chapter_id WHERE x.document_id = ${qmDocuments.id}), '{}')`,
      })
      .from(qmDocuments)
      .innerJoin(qmDocTypes, eq(qmDocTypes.id, qmDocuments.typeId))
      .innerJoin(qmDocVersions, eq(qmDocVersions.id, qmDocuments.currentVersionId))
      .where(
        and(
          eq(qmDocuments.state, 'valid'),
          eq(qmDocuments.active, true),
          visible(user),
          q.type ? eq(qmDocuments.typeId, Number(q.type)) : undefined,
          q.chapter ? sql`EXISTS (SELECT 1 FROM ${qmDocumentChapters} x WHERE x.document_id = ${qmDocuments.id} AND x.chapter_id = ${Number(q.chapter)})` : undefined,
          term
            ? sql`(${qmDocuments.number} ILIKE ${`%${term}%`} OR ${qmDocuments.title} ILIKE ${`%${term}%`} OR ${qmDocuments.purpose} ILIKE ${`%${term}%`}
                 OR (${qmDocVersions.contentKind} = 'text' AND ${qmDocVersions.content} ILIKE ${`%${term}%`}))`
            : undefined,
        ),
      )
      .orderBy(asc(qmDocTypes.sequence), asc(qmDocuments.number));
    const types = await db.select({ id: qmDocTypes.id, name: qmDocTypes.name }).from(qmDocTypes).where(eq(qmDocTypes.active, true)).orderBy(asc(qmDocTypes.sequence));
    return { items: rows, types };
  }

  @Get('my-reads')
  async myReads(@CurrentUser() user: UserContext) {
    need(user);
    return db
      .select({ documentId: qmDocuments.id, number: qmDocuments.number, title: qmDocuments.title, revision: qmDocVersions.revision, dueOn: qmReadReceipts.dueOn })
      .from(qmReadReceipts)
      .innerJoin(qmDocuments, eq(qmDocuments.id, qmReadReceipts.documentId))
      .innerJoin(qmDocVersions, eq(qmDocVersions.id, qmReadReceipts.versionId))
      .where(and(eq(qmReadReceipts.userId, user.id), isNull(qmReadReceipts.confirmedAt), eq(qmDocVersions.state, 'released')))
      .orderBy(asc(qmReadReceipts.dueOn));
  }

  @Get('documents/:id')
  async one(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    need(user);
    const [d] = await db
      .select({
        id: qmDocuments.id,
        number: qmDocuments.number,
        title: qmDocuments.title,
        purpose: qmDocuments.purpose,
        type: qmDocTypes.name,
        validSince: qmDocuments.validSince,
        nextReview: qmDocuments.nextReview,
        owner: users.name,
        versionId: qmDocVersions.id,
        revision: qmDocVersions.revision,
        kind: qmDocVersions.contentKind,
        content: qmDocVersions.content,
        changeReason: qmDocVersions.changeReason,
        pdfId: qmDocVersions.pdfId,
        fileId: qmDocVersions.fileId,
      })
      .from(qmDocuments)
      .innerJoin(qmDocTypes, eq(qmDocTypes.id, qmDocuments.typeId))
      .innerJoin(qmDocVersions, eq(qmDocVersions.id, qmDocuments.currentVersionId))
      .leftJoin(users, eq(users.id, qmDocuments.ownerId))
      .where(and(eq(qmDocuments.id, id), eq(qmDocuments.state, 'valid'), visible(user)));
    if (!d) throw new NotFoundException({ message: 'Kein gültiges Dokument' });
    const [receipt] = await db
      .select({ dueOn: qmReadReceipts.dueOn, confirmedAt: qmReadReceipts.confirmedAt })
      .from(qmReadReceipts)
      .where(and(eq(qmReadReceipts.versionId, d.versionId), eq(qmReadReceipts.userId, user.id)));
    const files = await db
      .select({ id: attachments.id, name: attachments.name })
      .from(attachments)
      .where(and(eq(attachments.model, 'qm_doc_version'), inArray(attachments.id, [d.pdfId ?? -1, d.fileId ?? -1])));
    const chapters = await db
      .select({ standard: qmChapters.standard, code: qmChapters.code, title: qmChapters.title })
      .from(qmDocumentChapters)
      .innerJoin(qmChapters, eq(qmChapters.id, qmDocumentChapters.chapterId))
      .where(eq(qmDocumentChapters.documentId, id))
      .orderBy(asc(qmChapters.standard), asc(qmChapters.sequence));
    return {
      ...d,
      pdf: files.find((f) => f.id === d.pdfId) ?? null,
      original: d.kind === 'file' ? (files.find((f) => f.id === d.fileId) ?? null) : null,
      receipt: receipt ?? null,
      chapters,
      history: await history(db, id),
    };
  }

  @Get('documents/:id/file')
  async file(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Query('kind') kind: string, @Res() res: Response) {
    need(user);
    const [d] = await db
      .select({ pdfId: qmDocVersions.pdfId, fileId: qmDocVersions.fileId })
      .from(qmDocuments)
      .innerJoin(qmDocVersions, eq(qmDocVersions.id, qmDocuments.currentVersionId))
      .where(and(eq(qmDocuments.id, id), eq(qmDocuments.state, 'valid'), visible(user)));
    const fid = kind === 'original' ? d?.fileId : (d?.pdfId ?? d?.fileId);
    if (!fid) throw new NotFoundException({ message: 'Datei nicht gefunden' });
    const [f] = await db.select({ name: attachments.name, mimeType: attachments.mimeType, data: attachments.data }).from(attachments).where(eq(attachments.id, fid));
    if (!f) throw new NotFoundException({ message: 'Datei nicht gefunden' });
    res.setHeader('Content-Type', f.mimeType);
    res.setHeader('Content-Disposition', `${f.mimeType === 'application/pdf' ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(f.data);
  }

  @Post('documents/:id/confirm')
  async confirm(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    need(user);
    const r = await db
      .update(qmReadReceipts)
      .set({ confirmedAt: new Date() })
      .where(
        and(
          eq(qmReadReceipts.userId, user.id),
          isNull(qmReadReceipts.confirmedAt),
          eq(qmReadReceipts.versionId, sql`(SELECT current_version_id FROM qm_documents WHERE id = ${id})`),
        ),
      )
      .returning({ id: qmReadReceipts.id });
    return { confirmed: r.length > 0, message: r.length ? 'Kenntnisnahme bestätigt' : 'Für diese Fassung ist keine Bestätigung offen' };
  }
}
