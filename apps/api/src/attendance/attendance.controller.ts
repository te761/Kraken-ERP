/**
 * Stempeln:
 *  - Kiosk/Terminal: POST /api/attendance/badge { badge, at?, device? } – Recht „attendance.kiosk“ (API-Schlüssel des Geräts).
 *    Jeder RFID-Leser, der die Ausweisnummer wie eine Tastatur eintippt, funktioniert mit der Kiosk-Seite /kiosk.
 *    Terminals mit eigenem Speicher schicken die Uhrzeit mit („at“, höchstens 7 Tage zurück, in zeitlicher Reihenfolge).
 *  - App: GET/POST /api/attendance/self – Recht „attendance.self“, bucht für den eigenen Mitarbeiter.
 * Die Regeln (Kommen/Gehen, doppelt gehalten, Reihenfolge) stecken in der Datenbankfunktion attendance_toggle().
 */
import { Body, Controller, ForbiddenException, Get, HttpCode, Post, Query } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { hasPermission } from '../core/registry';
import { db } from '../db/client';
import { companies, employees } from '../db/schema';

const BADGE = z.object({
  badge: z.string().trim().min(1).max(100),
  at: z.iso.datetime({ offset: true }).optional(),
  device: z.string().trim().max(100).optional(),
});

function need(user: UserContext, perm: string) {
  if (!user.permissions.has('*') && !user.permissions.has(perm)) throw new ForbiddenException('Keine Berechtigung');
}

@Controller('attendance')
export class AttendanceController {
  @Post('badge')
  @HttpCode(200)
  async badge(@CurrentUser() user: UserContext, @Body() body: unknown) {
    need(user, 'attendance.kiosk');
    const r = BADGE.safeParse(body);
    if (!r.success) throw new UserError('Ausweisnummer fehlt', 400);
    let at = new Date();
    if (r.data.at) {
      at = new Date(r.data.at);
      if (at.getTime() > Date.now() + 5 * 60_000) throw new UserError('Die Uhrzeit liegt in der Zukunft – Uhr des Terminals prüfen', 400);
      if (at.getTime() < Date.now() - 7 * 86_400_000) throw new UserError('Buchungen älter als 7 Tage bitte von Hand nachtragen', 400);
    }
    const source = r.data.at ? 'terminal' : 'kiosk';
    const res = await db.execute(sql`SELECT attendance_badge(${r.data.badge}, ${at.toISOString()}::timestamptz, ${source}, ${r.data.device ?? null}, ${user.id}) AS r`);
    return (res.rows[0] as { r: unknown }).r;
  }

  /** Gesetzliche Feiertage im Zeitraum (Bundesland des aktiven Unternehmens) – für Kalender und Plantafel */
  @Get('holidays')
  async holidays(@CurrentUser() user: UserContext, @Query('from') from?: string, @Query('to') to?: string) {
    const ok = (d?: string) => !!d && /^\d{4}-\d{2}-\d{2}$/.test(d);
    if (!ok(from) || !ok(to) || to! < from! || Number(to!.slice(0, 4)) - Number(from!.slice(0, 4)) > 2) throw new UserError('Zeitraum von/bis (JJJJ-MM-TT) fehlt', 400);
    const res = await db.execute(sql`
      SELECT h.day::text AS day, h.name FROM companies c,
        generate_series(${Number(from!.slice(0, 4))}::int, ${Number(to!.slice(0, 4))}::int) y, kraken_holidays(y, c.holiday_state) h
      WHERE c.id = ${user.companyId} AND h.day BETWEEN ${from}::date AND ${to}::date ORDER BY h.day`);
    return { items: res.rows };
  }

  /** Name des Unternehmens für den Kiosk-Bildschirm */
  @Get('kiosk')
  async kiosk(@CurrentUser() user: UserContext) {
    need(user, 'attendance.kiosk');
    const [c] = await db.select({ name: companies.name }).from(companies).where(eq(companies.id, user.companyId));
    return { company: c?.name ?? '', now: new Date().toISOString() };
  }

  @Get('self')
  async status(@CurrentUser() user: UserContext) {
    need(user, 'attendance.self');
    const emp = await this.employeeOf(user);
    // todayMinutes = anwesend (inkl. laufender Zeit), todayNetMinutes = abzüglich der gesetzlichen Pause, soweit nicht gestempelt
    const res = await db.execute(sql`
      WITH t AS (
        SELECT coalesce(sum(CASE WHEN check_out IS NULL THEN round(extract(epoch FROM now() - check_in) / 60) ELSE minutes END), 0)::int AS m
          FROM attendances WHERE employee_id = ${emp.id} AND active AND kraken_local_day(check_in) = kraken_local_day(now())
      )
      SELECT
        (SELECT check_in FROM attendances WHERE employee_id = ${emp.id} AND active AND check_out IS NULL) AS "openSince",
        t.m AS "todayMinutes",
        (t.m - greatest(0, kraken_required_break(t.m) - coalesce((SELECT break_minutes FROM attendance_days
           WHERE employee_id = ${emp.id} AND day = kraken_local_day(now())), 0)))::int AS "todayNetMinutes",
        (SELECT overtime_minutes FROM employees WHERE id = ${emp.id}) AS "balanceMinutes",
        (SELECT coalesce(json_agg(json_build_object('day', day, 'netMinutes', net_minutes, 'targetMinutes', target_minutes, 'balanceMinutes', balance_minutes,
                  'firstIn', first_in, 'lastOut', last_out, 'flags', flags) ORDER BY day DESC), '[]')
           FROM (SELECT * FROM attendance_days WHERE employee_id = ${emp.id} ORDER BY day DESC LIMIT 14) x) AS days
      FROM t`);
    return { employeeId: emp.id, name: emp.fullName, ...(res.rows[0] as object) };
  }

  @Post('self')
  @HttpCode(200)
  async toggle(@CurrentUser() user: UserContext) {
    need(user, 'attendance.self');
    const emp = await this.employeeOf(user);
    const res = await db.execute(sql`SELECT attendance_toggle(${emp.id}, now(), 'app', 'App', ${user.id}) AS r`);
    return (res.rows[0] as { r: unknown }).r;
  }

  private async employeeOf(user: UserContext) {
    const [emp] = await db.select({ id: employees.id, fullName: employees.fullName }).from(employees).where(eq(employees.userId, user.id)).limit(1);
    if (!emp) throw new UserError('Ihr Benutzer ist keinem Mitarbeiter zugeordnet (Mitarbeiter › Benutzer)', 400);
    return emp;
  }
}
