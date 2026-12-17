/**
 * Kalender-Abos (ICS):
 *  - GET    /api/calendar/feed/:token(.ics)   öffentlich (die Adresse ist der Schlüssel) – ICS für Outlook, Google, Apple …
 *  - GET    /api/calendar/feeds               eigene Abos, Quellen für „Mein Kalender“, ob Abos erlaubt sind
 *  - POST   /api/calendar/feeds               { kind: 'personal', sources, details?, name? } | { kind: 'view', model, filters, details?, name? }
 *  - PATCH  /api/calendar/feeds/:id           { name?, sources?, details? }
 *  - POST   /api/calendar/feeds/:id/renew     neue Adresse (die alte gilt sofort nicht mehr)
 *  - DELETE /api/calendar/feeds/:id           Abo löschen
 *  - GET    /api/calendar/feeds/:id/preview   die nächsten Termine (zum Prüfen vor dem Einbinden)
 */
import { Body, Controller, Delete, Get, HttpCode, Param, ParseIntPipe, Patch, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { CurrentUser, Public } from '../auth/auth';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { RecordsService } from '../core/records.service';
import { db } from '../db/client';
import { calendarFeeds } from '../db/schema';
import {
  assertAllowed,
  cleanFilters,
  countFeeds,
  eventsOf,
  MAX_FEEDS,
  myFeeds,
  newToken,
  ownFeed,
  present,
  presetSources,
  renderFeed,
  sourceList,
  suggestName,
  validSources,
  viewModel,
} from './feeds';

const name = z.string().trim().min(1, 'Bitte einen Namen angeben').max(100);
const createSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('personal'), name: name.optional(), sources: z.array(z.string()).max(20).optional(), details: z.boolean().optional() }),
  z.object({
    kind: z.literal('view'),
    model: z.string().max(50),
    filters: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
    name: name.optional(),
    details: z.boolean().optional(),
  }),
]);
const updateSchema = z.object({ name: name.optional(), sources: z.array(z.string()).max(20).optional(), details: z.boolean().optional() });

@Controller('calendar')
export class CalendarController {
  constructor(private readonly records: RecordsService) {}

  @Public()
  @Get('feed/:token')
  async feed(@Param('token') raw: string, @Req() req: Request, @Res() res: Response) {
    const token = raw.replace(/\.ics$/i, '');
    const ics = await renderFeed(this.records, token, req.headers['user-agent'] ?? null);
    res
      .status(200)
      .set({
        'content-type': 'text/calendar; charset=utf-8',
        'content-disposition': 'inline; filename="kraken.ics"',
        'cache-control': 'private, max-age=300',
        'x-robots-tag': 'noindex, nofollow',
      })
      .send(ics);
  }

  @Get('feeds')
  async list(@CurrentUser() user: UserContext) {
    const allowed = await assertAllowed(user).then(
      () => true,
      () => false,
    );
    return { allowed, max: MAX_FEEDS, sources: await sourceList(user), feeds: await myFeeds(this.records, user) };
  }

  @Post('feeds')
  async create(@CurrentUser() user: UserContext, @Body() body: unknown) {
    await assertAllowed(user);
    const p = createSchema.parse(body);
    if ((await countFeeds(user.id)) >= MAX_FEEDS) throw new UserError(`Höchstens ${MAX_FEEDS} Kalender-Abos je Benutzer – bitte ein altes löschen`, 409);
    const t = newToken();
    let values: typeof calendarFeeds.$inferInsert;
    if (p.kind === 'personal') {
      const sources = p.sources ? validSources(p.sources) : await presetSources(user);
      if (!sources.length) throw new UserError('Bitte mindestens eine Quelle wählen', 400, { sources: 'Leer' });
      values = { userId: user.id, kind: 'personal', name: p.name ?? 'Mein Kalender', sources, details: p.details ?? true, ...t };
    } else {
      const def = viewModel(p.model, user);
      const filters = cleanFilters(def, p.filters ?? {});
      // Filter prüfen wie in der Liste (unbekannte Werte, Feldrechte)
      const { q, ...rest } = filters;
      await this.records.list(def, user, { q, filters: rest, active: 'true', limit: 1, offset: 0 });
      values = {
        userId: user.id,
        kind: 'view',
        model: def.name,
        filters,
        name: p.name ?? (await suggestName(this.records, def, user, filters)),
        details: p.details ?? true,
        ...t,
      };
    }
    const [row] = await db
      .insert(calendarFeeds)
      .values({ ...values, createdBy: user.id, updatedBy: user.id })
      .returning();
    return present(this.records, row, user);
  }

  @Patch('feeds/:id')
  async update(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    const f = await ownFeed(user, id);
    const p = updateSchema.parse(body);
    const set: Partial<typeof calendarFeeds.$inferInsert> = { updatedAt: new Date(), updatedBy: user.id };
    if (p.name !== undefined) set.name = p.name;
    if (p.details !== undefined) set.details = p.details;
    if (p.sources !== undefined) {
      if (f.kind !== 'personal') throw new UserError('Quellen gibt es nur bei „Mein Kalender“', 400);
      set.sources = validSources(p.sources);
      if (!set.sources.length) throw new UserError('Bitte mindestens eine Quelle wählen', 400, { sources: 'Leer' });
    }
    const [row] = await db.update(calendarFeeds).set(set).where(eq(calendarFeeds.id, f.id)).returning();
    return present(this.records, row, user);
  }

  @Post('feeds/:id/renew')
  @HttpCode(200)
  async renew(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    const f = await ownFeed(user, id);
    const [row] = await db
      .update(calendarFeeds)
      .set({ ...newToken(), lastUsedAt: null, lastClient: null, updatedAt: new Date(), updatedBy: user.id })
      .where(eq(calendarFeeds.id, f.id))
      .returning();
    return present(this.records, row, user);
  }

  @Delete('feeds/:id')
  async remove(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    const f = await ownFeed(user, id);
    await db.delete(calendarFeeds).where(eq(calendarFeeds.id, f.id));
    return { message: `Kalender-Abo „${f.name}“ gelöscht – die Adresse liefert nichts mehr` };
  }

  @Get('feeds/:id/preview')
  async preview(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    const f = await ownFeed(user, id);
    // mit allen freigeschalteten Unternehmen – so wie das Abo abgerufen wird
    const owner: UserContext = { ...user, companyIds: user.allCompanyIds ?? user.companyIds };
    const now = new Date();
    const today = now.toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
    const all = await eventsOf(this.records, f, owner, now);
    const upcoming = all.filter((e) => {
      const end = e.end ?? e.start;
      return typeof end === 'string' && end.length === 10 ? end >= today : new Date(end) >= now;
    });
    return {
      total: all.length,
      upcoming: upcoming.length,
      events: upcoming.slice(0, 15).map((e) => ({ summary: e.summary, start: e.start, end: e.end ?? null, allDay: e.allDay, location: e.location ?? null, status: e.status ?? null })),
    };
  }
}
