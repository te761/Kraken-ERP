/**
 * Benachrichtigungen des angemeldeten Benutzers (Glocke) und seine Einstellung, wie er benachrichtigt wird.
 *  - GET  /api/notifications?limit=          eigene, neueste zuerst, mit Anzahl ungelesen
 *  - GET  /api/notifications/count           { unread } – für die Glocke
 *  - POST /api/notifications/:id/read        als gelesen markieren
 *  - POST /api/notifications/read-all
 *  - GET  /api/notifications/settings        { channel, email, login, mailConfigured }
 *  - PUT  /api/notifications/settings        { channel: app | email | both, email?: abweichende Adresse }
 *  - POST /api/notifications                 senden (Recht notification.send, z. B. Node-RED):
 *        { title, body?, url?, users?: [id], logins?: [login], roles?: [Rollenname], topic? }
 */
import { Body, Controller, ForbiddenException, Get, HttpCode, Param, ParseIntPipe, Post, Put, Query } from '@nestjs/common';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { db } from '../db/client';
import { employees, notifications, roles, userRoles, users } from '../db/schema';
import { mailConfigured } from './mailer';

const SETTINGS = z.object({
  channel: z.enum(['app', 'email', 'both']),
  email: z
    .string()
    .trim()
    .max(200)
    .regex(/^[^@\s]+@[^@\s]+\.[^@\s]+$/, 'Keine gültige E-Mail-Adresse')
    .or(z.literal(''))
    .optional(),
});

const SEND = z
  .object({
    title: z.string().trim().min(1).max(200),
    body: z.string().max(5000).optional(),
    url: z
      .string()
      .max(300)
      .regex(/^\/[^/]/, 'Nur Wege innerhalb von Kraken, z. B. /m/invoice/12')
      .optional(),
    users: z.array(z.number().int()).max(500).optional(),
    /** Mitarbeiter (Personalnummer-Datensatz) – benachrichtigt wird ihr Benutzerkonto */
    employees: z.array(z.number().int()).max(500).optional(),
    logins: z.array(z.string().max(200)).max(500).optional(),
    roles: z.array(z.string().max(100)).max(50).optional(),
    topic: z.string().max(60).optional(),
    model: z.string().max(60).optional(),
    recordId: z.number().int().optional(),
  })
  .refine((v) => v.users?.length || v.employees?.length || v.logins?.length || v.roles?.length, 'Empfänger fehlen (users, employees, logins oder roles)');

/** Zahlenliste als Postgres-Array-Literal (drizzle würde ein JS-Array in einzelne Parameter auflösen) */
const intArray = (ids: number[]) => `{${ids.filter((n) => Number.isInteger(n)).join(',')}}`;

@Controller('notifications')
export class NotificationsController {
  @Get()
  async list(@CurrentUser() user: UserContext, @Query('limit') limitQ?: string) {
    const limit = Math.min(Math.max(Number(limitQ) || 50, 1), 200);
    const items = await db
      .select({
        id: notifications.id,
        title: notifications.title,
        body: notifications.body,
        url: notifications.url,
        topic: notifications.topic,
        readAt: notifications.readAt,
        emailState: notifications.emailState,
        createdAt: notifications.createdAt,
      })
      .from(notifications)
      .where(eq(notifications.userId, user.id))
      .orderBy(desc(notifications.id))
      .limit(limit);
    return { items, unread: await this.unread(user.id) };
  }

  @Get('count')
  async count(@CurrentUser() user: UserContext) {
    return { unread: await this.unread(user.id) };
  }

  @Post('read-all')
  @HttpCode(200)
  async readAll(@CurrentUser() user: UserContext) {
    await db.update(notifications).set({ readAt: new Date() }).where(and(eq(notifications.userId, user.id), isNull(notifications.readAt)));
    return { unread: 0 };
  }

  @Post(':id/read')
  @HttpCode(200)
  async read(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    await db
      .update(notifications)
      .set({ readAt: new Date() })
      .where(and(eq(notifications.id, id), eq(notifications.userId, user.id), isNull(notifications.readAt)));
    return { unread: await this.unread(user.id) };
  }

  @Get('settings')
  async settings(@CurrentUser() user: UserContext) {
    const [u] = await db.select({ channel: users.notifyChannel, email: users.notifyEmail, login: users.login }).from(users).where(eq(users.id, user.id));
    return { channel: u.channel, email: u.email ?? '', login: u.login, mailConfigured: mailConfigured() };
  }

  @Put('settings')
  async saveSettings(@CurrentUser() user: UserContext, @Body() body: unknown) {
    const r = SETTINGS.safeParse(body);
    if (!r.success) throw new UserError('Bitte die Angaben prüfen', 400, { email: 'Keine gültige E-Mail-Adresse' });
    await db
      .update(users)
      .set({ notifyChannel: r.data.channel, notifyEmail: r.data.email || null, updatedAt: new Date(), updatedBy: user.id })
      .where(eq(users.id, user.id));
    return this.settings(user);
  }

  @Post()
  async send(@CurrentUser() user: UserContext, @Body() body: unknown) {
    if (!user.permissions.has('*') && !user.permissions.has('notification.send')) throw new ForbiddenException('Keine Berechtigung');
    const r = SEND.safeParse(body);
    if (!r.success) throw new UserError(r.error.issues[0]?.message ?? 'Angaben unvollständig', 400);
    const ids = new Set<number>(r.data.users ?? []);
    if (r.data.logins?.length) {
      for (const u of await db.select({ id: users.id }).from(users).where(inArray(sql`lower(${users.login})`, r.data.logins.map((l) => l.toLowerCase())))) ids.add(u.id);
    }
    if (r.data.employees?.length) {
      for (const e of await db.select({ id: employees.userId }).from(employees).where(inArray(employees.id, r.data.employees))) if (e.id) ids.add(e.id);
    }
    if (r.data.roles?.length) {
      const rows = await db
        .select({ id: userRoles.userId })
        .from(userRoles)
        .innerJoin(roles, eq(roles.id, userRoles.roleId))
        .where(inArray(roles.name, r.data.roles));
      for (const u of rows) ids.add(u.id);
    }
    // nur Benutzer, die eines der Unternehmen des Absenders sehen dürfen
    const allowed = ids.size
      ? (
          await db.execute(sql`
            SELECT u.id FROM users u WHERE u.id = ANY(${intArray([...ids])}::int[]) AND u.active
              AND (u.company_id = ANY(${intArray(user.companyIds)}::int[])
                   OR EXISTS (SELECT 1 FROM user_companies uc WHERE uc.user_id = u.id AND uc.company_id = ANY(${intArray(user.companyIds)}::int[])))`)
        ).rows.map((x) => (x as { id: number }).id)
      : [];
    const res = await db.execute(sql`
      SELECT kraken_notify(${intArray(allowed)}::int[], ${r.data.title}, ${r.data.body ?? null}, ${r.data.url ?? null},
                           ${r.data.topic ?? 'custom'}, ${r.data.model ?? null}, ${r.data.recordId ?? null}) AS n`);
    return { recipients: (res.rows[0] as { n: number }).n };
  }

  private async unread(userId: number) {
    return db.$count(notifications, and(eq(notifications.userId, userId), isNull(notifications.readAt)));
  }
}
