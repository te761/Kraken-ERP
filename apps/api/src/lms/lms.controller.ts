/**
 * Schulungen für alle (Recht lms.self) und Werkzeuge der Schulungsverwaltung.
 *  - GET  /api/lms/my                         fällige Schulungen, Nachweise, kommende Termine
 *  - POST /api/lms/attempts                   Kurs starten (online) → Lektionen und Fragen ohne Lösungen
 *  - POST /api/lms/attempts/:id/lessons/:lid  Lektion erledigt
 *  - POST /api/lms/attempts/:id/finish        abschließen, Test auswerten → Nachweis
 *  - GET  /api/lms/lessons/:lid/files/:fid    Video/PDF einer Lektion
 *  - POST /api/lms/my/external                externe Bescheinigung hochladen (prüft die Verwaltung)
 *  - GET  /api/lms/completions/:id/certificate Teilnahmebescheinigung (eigene oder mit Leserecht)
 *  - GET  /api/lms/matrix                     Qualifikationsmatrix (lms_completion.read)
 *  - GET  /api/lms/sessions/:id, POST …/sign  Unterschriftenliste eines Präsenz-Termins (lms_session.write)
 */
import { Body, Controller, ForbiddenException, Get, NotFoundException, Param, ParseIntPipe, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { and, asc, eq, gte, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { isModuleOn } from '../core/modules';
import { db } from '../db/client';
import { attachments, employees, lmsAssignments, lmsCompletions, lmsCourses, lmsLessons, lmsSessionParticipants, lmsSessions } from '../db/schema';
import { certificatePdf, employeeOf, finishAttempt, lessonDone, matrix, startAttempt } from './lms';

const may = (user: UserContext, perm: string) => user.permissions.has('*') || user.permissions.has(perm);
function need(user: UserContext, perm = 'lms.self') {
  if (!isModuleOn('lms')) throw new NotFoundException({ message: 'Schulungen sind ausgeschaltet' });
  if (!may(user, perm)) throw new ForbiddenException('Keine Berechtigung');
}

@Controller('lms')
export class LmsController {
  @Get('my')
  async my(@CurrentUser() user: UserContext) {
    need(user);
    const emp = await employeeOf(db, user);
    const open = await db
      .select({ id: lmsAssignments.id, dueOn: lmsAssignments.dueOn, courseId: lmsCourses.id, title: lmsCourses.title, kind: lmsCourses.kind, topic: lmsCourses.topic, durationMinutes: lmsCourses.durationMinutes })
      .from(lmsAssignments)
      .innerJoin(lmsCourses, eq(lmsCourses.id, lmsAssignments.courseId))
      .where(and(eq(lmsAssignments.employeeId, emp.id), eq(lmsAssignments.state, 'open')))
      .orderBy(asc(lmsAssignments.dueOn));
    const done = await db
      .select({ id: lmsCompletions.id, courseId: lmsCourses.id, title: lmsCourses.title, completedOn: lmsCompletions.completedOn, validUntil: lmsCompletions.validUntil, method: lmsCompletions.method, score: lmsCompletions.score, verified: lmsCompletions.verified })
      .from(lmsCompletions)
      .innerJoin(lmsCourses, eq(lmsCourses.id, lmsCompletions.courseId))
      .where(eq(lmsCompletions.employeeId, emp.id))
      .orderBy(sql`${lmsCompletions.completedOn} DESC`);
    const sessions = await db
      .select({ id: lmsSessions.id, courseId: lmsSessions.courseId, title: lmsCourses.title, startsAt: lmsSessions.startsAt, location: lmsSessions.location })
      .from(lmsSessionParticipants)
      .innerJoin(lmsSessions, eq(lmsSessions.id, lmsSessionParticipants.sessionId))
      .innerJoin(lmsCourses, eq(lmsCourses.id, lmsSessions.courseId))
      .where(and(eq(lmsSessionParticipants.employeeId, emp.id), eq(lmsSessions.state, 'planned'), gte(lmsSessions.startsAt, sql`now() - interval '1 day'`)))
      .orderBy(asc(lmsSessions.startsAt));
    // freiwillige Online-Kurse
    const catalog = await db
      .select({ id: lmsCourses.id, title: lmsCourses.title, topic: lmsCourses.topic, kind: lmsCourses.kind, durationMinutes: lmsCourses.durationMinutes })
      .from(lmsCourses)
      .where(and(eq(lmsCourses.active, true), inArray(lmsCourses.kind, ['online', 'scorm'])))
      .orderBy(asc(lmsCourses.topic), asc(lmsCourses.title));
    const external = await db
      .select({ id: lmsCourses.id, title: lmsCourses.title })
      .from(lmsCourses)
      .where(and(eq(lmsCourses.active, true), eq(lmsCourses.kind, 'external')))
      .orderBy(asc(lmsCourses.title));
    return { employee: { id: emp.id, name: emp.fullName }, open, done, sessions, catalog, external };
  }

  @Post('attempts')
  async start(@CurrentUser() user: UserContext, @Body() body: { courseId?: number }) {
    need(user);
    if (!body?.courseId) throw new UserError('Kurs fehlt', 400);
    return db.transaction((tx) => startAttempt(tx, user, Number(body.courseId)));
  }

  @Post('attempts/:id/lessons/:lid')
  async lesson(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Param('lid', ParseIntPipe) lid: number) {
    need(user);
    return db.transaction((tx) => lessonDone(tx, user, id, lid));
  }

  @Post('attempts/:id/finish')
  async finish(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Body() body: { answers?: Record<string, number[]> }) {
    need(user);
    const answers = z.record(z.string(), z.array(z.number().int().min(0).max(50)).max(50)).optional().parse(body?.answers) ?? {};
    return db.transaction((tx) => finishAttempt(tx, user, id, answers));
  }

  @Get('lessons/:lid/files/:fid')
  async lessonFile(@CurrentUser() user: UserContext, @Param('lid', ParseIntPipe) lid: number, @Param('fid', ParseIntPipe) fid: number, @Res() res: Response) {
    need(user);
    const [f] = await db
      .select({ name: attachments.name, mimeType: attachments.mimeType, data: attachments.data })
      .from(attachments)
      .innerJoin(lmsLessons, eq(lmsLessons.id, attachments.recordId))
      .innerJoin(lmsCourses, eq(lmsCourses.id, lmsLessons.courseId))
      .where(and(eq(attachments.id, fid), eq(attachments.model, 'lms_lesson'), eq(attachments.recordId, lid), eq(lmsCourses.active, true)));
    if (!f) throw new NotFoundException({ message: 'Datei nicht gefunden' });
    // Videos und PDFs im Browser zeigen, alles andere herunterladen
    const inline = /^(video\/|audio\/|image\/(png|jpeg|webp)|application\/pdf)/.test(f.mimeType);
    res.setHeader('Content-Type', inline ? f.mimeType : 'application/octet-stream');
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(f.data);
  }

  @Post('my/external')
  async external(@CurrentUser() user: UserContext, @Body() body: unknown) {
    need(user);
    const p = z
      .object({
        courseId: z.number().int(),
        completedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        validUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        file: z.object({ name: z.string().min(1).max(200), mimeType: z.string().max(100), data: z.string().min(1) }),
      })
      .safeParse(body);
    if (!p.success) throw new UserError('Bitte Kurs, Datum und Bescheinigung angeben', 400);
    const data = Buffer.from(p.data.file.data, 'base64');
    if (data.length > 15 * 1024 * 1024) throw new UserError('Datei größer als 15 MB', 413);
    return db.transaction(async (tx) => {
      const emp = await employeeOf(tx, user);
      const [c] = await tx.select({ id: lmsCourses.id }).from(lmsCourses).where(and(eq(lmsCourses.id, p.data.courseId), eq(lmsCourses.kind, 'external')));
      if (!c) throw new UserError('Für diesen Kurs lässt sich kein externer Nachweis hochladen', 400);
      const [row] = await tx
        .insert(lmsCompletions)
        .values({ employeeId: emp.id, courseId: c.id, completedOn: p.data.completedOn, validUntil: p.data.validUntil ?? null, method: 'external', verified: false, createdBy: user.id, updatedBy: user.id })
        .returning({ id: lmsCompletions.id });
      await tx.insert(attachments).values({ model: 'lms_completion', recordId: row.id, name: p.data.file.name, mimeType: p.data.file.mimeType, size: data.length, data, createdBy: user.id });
      await tx.execute(sql`SELECT kraken_notify(kraken_users_with('lms_completion.write', ${emp.companyId}), ${`Nachweis prüfen: ${emp.fullName}`},
        'Externe Bescheinigung hochgeladen', ${`/m/lms_completion/${row.id}`}, 'lms_verify', 'lms_completion', ${row.id})`);
      return { id: row.id, message: 'Hochgeladen – die Schulungsverwaltung prüft den Nachweis' };
    });
  }

  @Get('completions/:id/certificate')
  async certificate(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Res() res: Response) {
    if (!isModuleOn('lms')) throw new NotFoundException({ message: 'Schulungen sind ausgeschaltet' });
    const [c] = await db
      .select({ verified: lmsCompletions.verified, userId: employees.userId, companyId: lmsCompletions.companyId })
      .from(lmsCompletions)
      .innerJoin(employees, eq(employees.id, lmsCompletions.employeeId))
      .where(eq(lmsCompletions.id, id));
    if (!c || !c.verified) throw new NotFoundException({ message: 'Nachweis nicht gefunden' });
    const own = c.userId === user.id && may(user, 'lms.self');
    if (!own && !(may(user, 'lms_completion.read') && (!c.companyId || user.companyIds.includes(c.companyId)))) throw new ForbiddenException('Keine Berechtigung');
    const pdf = await certificatePdf(db, id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="Teilnahmebescheinigung-${id}.pdf"`);
    res.send(pdf);
  }

  @Get('matrix')
  async matrix(@CurrentUser() user: UserContext, @Query('department') department?: string) {
    need(user, 'lms_completion.read');
    return matrix(db, user, department ? Number(department) : undefined);
  }

  @Get('sessions/:id')
  async session(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    need(user, 'lms_session.write');
    const [s] = await db
      .select({ id: lmsSessions.id, name: lmsSessions.name, state: lmsSessions.state, startsAt: lmsSessions.startsAt, location: lmsSessions.location, trainer: lmsSessions.trainer, content: lmsSessions.content, course: lmsCourses.title })
      .from(lmsSessions)
      .innerJoin(lmsCourses, eq(lmsCourses.id, lmsSessions.courseId))
      .where(eq(lmsSessions.id, id));
    if (!s) throw new NotFoundException({ message: 'Termin nicht gefunden' });
    const people = await db
      .select({ id: lmsSessionParticipants.id, employeeId: employees.id, name: employees.fullName, attended: lmsSessionParticipants.attended, signedAt: lmsSessionParticipants.signedAt })
      .from(lmsSessionParticipants)
      .innerJoin(employees, eq(employees.id, lmsSessionParticipants.employeeId))
      .where(eq(lmsSessionParticipants.sessionId, id))
      .orderBy(asc(employees.lastName));
    return { ...s, participants: people };
  }

  @Post('sessions/:id/sign')
  async sign(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Body() body: { participantId?: number; signature?: string }) {
    need(user, 'lms_session.write');
    const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(body?.signature ?? '');
    if (!m || !body.participantId) throw new UserError('Unterschrift fehlt', 400, { signature: 'Pflicht' });
    const png = Buffer.from(m[1], 'base64');
    if (png.length > 500_000) throw new UserError('Unterschrift zu groß', 413);
    return db.transaction(async (tx) => {
      const [s] = await tx.select({ state: lmsSessions.state }).from(lmsSessions).where(eq(lmsSessions.id, id));
      if (s?.state !== 'planned') throw new UserError('Der Termin ist abgeschlossen', 409);
      const [p] = await tx.select().from(lmsSessionParticipants).where(and(eq(lmsSessionParticipants.id, Number(body.participantId)), eq(lmsSessionParticipants.sessionId, id)));
      if (!p) throw new NotFoundException({ message: 'Nicht auf der Teilnehmerliste' });
      const [a] = await tx
        .insert(attachments)
        .values({ model: 'lms_session_participant', recordId: p.id, name: `Unterschrift ${p.id}.png`, mimeType: 'image/png', size: png.length, data: png, purpose: 'signature', createdBy: user.id })
        .returning({ id: attachments.id });
      await tx.update(lmsSessionParticipants).set({ attended: true, signedAt: new Date(), signatureId: a.id, updatedAt: new Date(), updatedBy: user.id }).where(eq(lmsSessionParticipants.id, p.id));
      return { message: 'Unterschrieben' };
    });
  }
}
