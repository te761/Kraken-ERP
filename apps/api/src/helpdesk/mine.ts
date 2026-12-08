/**
 * Meine Tickets: Mitarbeitende melden Anliegen an interne Teams (z. B. IT) und sehen den Verlauf ihrer Tickets –
 * ohne Leserecht auf alle Tickets (Recht ticket.self).
 *  - GET  /api/my-tickets                 interne Teams mit Kategorien, eigene Tickets
 *  - POST /api/my-tickets                 Anliegen melden (mit Fotos/Dateien)
 *  - GET  /api/my-tickets/:id             Ticket mit Antworten
 *  - POST /api/my-tickets/:id/messages    nachfragen / antworten (holt es zurück in Bearbeitung)
 *  - GET  /api/my-tickets/:id/files/:fid  eigene Anhänge
 */
import { Body, Controller, ForbiddenException, Get, NotFoundException, Param, ParseIntPipe, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { and, asc, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { isModuleOn } from '../core/modules';
import { nextSequence } from '../core/sequences';
import { db } from '../db/client';
import { attachments, messages, ticketCategories, tickets, ticketStages, ticketTeams, users } from '../db/schema';
import { stageOf } from './helpdesk';

const MAX_FILE = 10 * 1024 * 1024;
const fileSchema = z.object({ name: z.string().min(1).max(200), mimeType: z.string().max(100), data: z.string() });
const createSchema = z.object({
  teamId: z.number().int(),
  categoryId: z.number().int().nullable().optional(),
  name: z.string().trim().min(3, 'Bitte kurz beschreiben, worum es geht').max(300),
  description: z.string().trim().max(20_000).optional(),
  priority: z.enum(['0', '1', '2', '3']).default('1'),
  files: z.array(fileSchema).max(5).default([]),
});

function need(user: UserContext) {
  if (!isModuleOn('helpdesk')) throw new NotFoundException({ message: 'Tickets sind ausgeschaltet' });
  if (!user.permissions.has('*') && !user.permissions.has('ticket.self')) throw new ForbiddenException('Keine Berechtigung für „Meine Tickets“');
}

const decode = (files: z.infer<typeof fileSchema>[]) =>
  files.map((f) => {
    const data = Buffer.from(f.data, 'base64');
    if (data.length > MAX_FILE) throw new UserError(`${f.name} ist größer als 10 MB`, 400);
    return { ...f, data };
  });

/** Antwort aus dem Ticket („Antwort an …:\n\nText“) → nur der Text; eigene Nachrichten unverändert */
function visible(body: string, own: boolean) {
  if (own) return body;
  const m = /^Antwort an [^\n]*:\n\n([\s\S]*)$/.exec(body);
  return m ? m[1] : null;
}

@Controller('my-tickets')
export class MyTicketsController {
  @Get()
  async list(@CurrentUser() user: UserContext) {
    need(user);
    const teams = await db
      .select({ id: ticketTeams.id, name: ticketTeams.name, description: ticketTeams.description, urgent: ticketTeams.requesterUrgent })
      .from(ticketTeams)
      .where(and(eq(ticketTeams.active, true), eq(ticketTeams.internal, true), or(isNull(ticketTeams.companyId), inArray(ticketTeams.companyId, user.companyIds))))
      .orderBy(asc(ticketTeams.sequence), asc(ticketTeams.name));
    const cats = teams.length
      ? await db
          .select({ id: ticketCategories.id, name: ticketCategories.name, teamId: ticketCategories.teamId })
          .from(ticketCategories)
          .where(and(eq(ticketCategories.active, true), or(isNull(ticketCategories.teamId), inArray(ticketCategories.teamId, teams.map((t) => t.id)))))
          .orderBy(asc(ticketCategories.sequence), asc(ticketCategories.name))
      : [];
    const items = await db
      .select({
        id: tickets.id,
        number: tickets.number,
        name: tickets.name,
        state: tickets.state,
        stage: ticketStages.name,
        team: ticketTeams.name,
        createdAt: tickets.createdAt,
        updatedAt: tickets.updatedAt,
        solvedAt: tickets.solvedAt,
      })
      .from(tickets)
      .leftJoin(ticketStages, eq(ticketStages.id, tickets.stageId))
      .leftJoin(ticketTeams, eq(ticketTeams.id, tickets.teamId))
      .where(eq(tickets.requesterId, user.id))
      .orderBy(sql`${tickets.state} IN ('solved', 'cancelled')`, desc(tickets.id))
      .limit(200);
    return { teams: teams.map((t) => ({ ...t, categories: cats.filter((c) => c.teamId === t.id || c.teamId === null).map(({ id, name }) => ({ id, name })) })), items };
  }

  @Post()
  async create(@CurrentUser() user: UserContext, @Body() body: unknown) {
    need(user);
    const p = createSchema.safeParse(body);
    if (!p.success) {
      const i = p.error.issues[0];
      throw new UserError(i?.message ?? 'Angaben unvollständig', 400, i ? { [String(i.path[0])]: i.message } : undefined);
    }
    const files = decode(p.data.files);
    return db.transaction(async (tx) => {
      const [team] = await tx.select().from(ticketTeams).where(and(eq(ticketTeams.id, p.data.teamId), eq(ticketTeams.active, true), eq(ticketTeams.internal, true)));
      if (!team || (team.companyId && !user.companyIds.includes(team.companyId))) throw new UserError('Bitte ein Team wählen', 400, { teamId: 'Unbekanntes Team' });
      if (p.data.priority === '3' && !team.requesterUrgent) {
        throw new UserError(`„Ich kann nicht arbeiten“ ist bei ${team.name} nicht vorgesehen – bitte „Behindert meine Arbeit“ wählen oder anrufen`, 400, { priority: 'Nicht erlaubt' });
      }
      const [t] = await tx
        .insert(tickets)
        .values({
          number: await nextSequence(tx, 'ticket'),
          name: p.data.name,
          description: p.data.description || null,
          teamId: team.id,
          categoryId: p.data.categoryId ?? null,
          priority: p.data.priority,
          requesterId: user.id,
          channel: 'portal',
          companyId: team.companyId ?? user.companyId,
          createdBy: user.id,
          updatedBy: user.id,
        })
        .returning({ id: tickets.id, number: tickets.number });
      for (const f of files) await tx.insert(attachments).values({ model: 'ticket', recordId: t.id, name: f.name, mimeType: f.mimeType, size: f.data.length, data: f.data, createdBy: user.id });
      return { ...t, message: `Ticket ${t.number} an ${team.name} gemeldet` };
    });
  }

  @Get(':id')
  async one(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    need(user);
    const [t] = await db
      .select({
        id: tickets.id,
        number: tickets.number,
        name: tickets.name,
        description: tickets.description,
        state: tickets.state,
        stage: ticketStages.name,
        team: ticketTeams.name,
        category: ticketCategories.name,
        priority: tickets.priority,
        agent: users.name,
        createdAt: tickets.createdAt,
        solvedAt: tickets.solvedAt,
        requesterId: tickets.requesterId,
      })
      .from(tickets)
      .leftJoin(ticketStages, eq(ticketStages.id, tickets.stageId))
      .leftJoin(ticketTeams, eq(ticketTeams.id, tickets.teamId))
      .leftJoin(ticketCategories, eq(ticketCategories.id, tickets.categoryId))
      .leftJoin(users, eq(users.id, tickets.userId))
      .where(eq(tickets.id, id));
    if (!t || t.requesterId !== user.id) throw new NotFoundException({ message: 'Ticket nicht gefunden' });
    const rows = await db
      .select({ id: messages.id, body: messages.body, createdAt: messages.createdAt, createdBy: messages.createdBy, author: users.name })
      .from(messages)
      .leftJoin(users, eq(users.id, messages.createdBy))
      .where(and(eq(messages.model, 'ticket'), eq(messages.recordId, id)))
      .orderBy(asc(messages.id));
    const thread = rows
      .map((m) => ({ id: m.id, at: m.createdAt, author: m.author, mine: m.createdBy === user.id, text: visible(m.body, m.createdBy === user.id) }))
      .filter((m) => m.text !== null);
    const files = await db
      .select({ id: attachments.id, name: attachments.name, size: attachments.size })
      .from(attachments)
      .where(and(eq(attachments.model, 'ticket'), eq(attachments.recordId, id), eq(attachments.createdBy, user.id)));
    const { requesterId: _r, ...rest } = t;
    return { ...rest, thread, files };
  }

  @Post(':id/messages')
  async message(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    need(user);
    const p = z.object({ text: z.string().trim().min(1, 'Bitte eine Nachricht schreiben').max(20_000), files: z.array(fileSchema).max(5).default([]) }).safeParse(body);
    if (!p.success) throw new UserError(p.error.issues[0]?.message ?? 'Nachricht fehlt', 400, { text: 'Pflicht' });
    const files = decode(p.data.files);
    return db.transaction(async (tx) => {
      const [t] = await tx.select().from(tickets).where(eq(tickets.id, id)).for('update');
      if (!t || t.requesterId !== user.id) throw new NotFoundException({ message: 'Ticket nicht gefunden' });
      if (t.state === 'cancelled') throw new UserError('Das Ticket ist storniert – bitte ein neues melden', 409);
      await tx.insert(messages).values({ model: 'ticket', recordId: id, body: p.data.text, createdBy: user.id });
      for (const f of files) await tx.insert(attachments).values({ model: 'ticket', recordId: id, name: f.name, mimeType: f.mimeType, size: f.data.length, data: f.data, createdBy: user.id });
      // Rückmeldung oder erneutes Problem: zurück in Bearbeitung
      const stage = ['waiting', 'solved'].includes(t.state) ? await stageOf(tx, 'progress') : null;
      await tx
        .update(tickets)
        .set({ ...(stage ? { stageId: stage } : {}), updatedAt: new Date(), updatedBy: user.id })
        .where(eq(tickets.id, id));
      await tx.execute(sql`SELECT kraken_notify(array_remove(ticket_audience(${t.userId}::int, ${t.teamId}::int, ${t.companyId}::int), ${user.id}::int),
        ${`Rückmeldung zu ${t.number}: ${t.name}`.slice(0, 200)}, ${p.data.text.slice(0, 200)}, ${`/m/ticket/${id}`}, 'ticket_reply', 'ticket', ${id})`);
      return { message: stage ? 'Gesendet – das Ticket ist wieder in Bearbeitung' : 'Gesendet' };
    });
  }

  @Get(':id/files/:fid')
  async file(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Param('fid', ParseIntPipe) fid: number, @Res() res: Response) {
    need(user);
    const [f] = await db
      .select({ name: attachments.name, data: attachments.data })
      .from(attachments)
      .innerJoin(tickets, eq(tickets.id, attachments.recordId))
      // wie in der Liste: nur eigene Anhänge – Dateien der Bearbeitenden (intern) bleiben verborgen
      .where(and(eq(attachments.id, fid), eq(attachments.model, 'ticket'), eq(attachments.recordId, id), eq(tickets.requesterId, user.id), eq(attachments.createdBy, user.id)));
    if (!f) throw new NotFoundException({ message: 'Datei nicht gefunden' });
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`);
    res.send(f.data);
  }
}
