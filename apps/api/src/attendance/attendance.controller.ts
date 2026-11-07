/**
 * Stempeln:
 *  - Kiosk/Terminal: POST /api/attendance/badge { badge, at?, device? } – Recht „attendance.kiosk“ (API-Schlüssel des Geräts).
 *    Jeder RFID-Leser, der die Ausweisnummer wie eine Tastatur eintippt, funktioniert mit der Kiosk-Seite /kiosk.
 *    Terminals mit eigenem Speicher schicken die Uhrzeit mit („at“, höchstens 7 Tage zurück, in zeitlicher Reihenfolge).
 *  - App: GET/POST /api/attendance/self – Recht „attendance.self“, bucht für den eigenen Mitarbeiter.
 * Die Regeln (Kommen/Gehen, doppelt gehalten, Reihenfolge) stecken in der Datenbankfunktion attendance_toggle().
 */
import { Body, Controller, ForbiddenException, Get, HttpCode, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { buildTimesheetPdf, employeesWithTime } from './timesheet';
import { eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { hasPermission } from '../core/registry';
import { db } from '../db/client';
import { companies, employees } from '../db/schema';
import { ModuleOn } from '../core/modules';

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
  @ModuleOn('attendance')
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
  @ModuleOn('attendance')
  @Get('kiosk')
  async kiosk(@CurrentUser() user: UserContext) {
    need(user, 'attendance.kiosk');
    const [c] = await db.select({ name: companies.name }).from(companies).where(eq(companies.id, user.companyId));
    return { company: c?.name ?? '', now: new Date().toISOString() };
  }

  @ModuleOn('attendance')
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

  @ModuleOn('attendance')
  @Post('self')
  @HttpCode(200)
  async toggle(@CurrentUser() user: UserContext) {
    need(user, 'attendance.self');
    const emp = await this.employeeOf(user);
    const res = await db.execute(sql`SELECT attendance_toggle(${emp.id}, now(), 'app', 'App', ${user.id}) AS r`);
    return (res.rows[0] as { r: unknown }).r;
  }

  /**
   * Arbeitszeitnachweis (Monatsliste) als PDF.
   * GET /api/attendance/self/timesheet?month=JJJJ-MM – eigener (Recht attendance.self oder leave.self)
   * GET /api/attendance/timesheet?month=JJJJ-MM&employees=1,2 – andere (Recht attendance_day.read); ohne employees: alle mit Zeiten
   */
  @ModuleOn('attendance')
  @Get('self/timesheet')
  async ownTimesheet(@CurrentUser() user: UserContext, @Query('month') month: string, @Res() res: Response) {
    if (!['*', 'attendance.self', 'leave.self', 'attendance_day.read'].some((p) => user.permissions.has(p))) throw new ForbiddenException('Keine Berechtigung');
    const emp = await this.employeeOf(user);
    await this.sendTimesheet(res, [emp.id], monthOf(month), emp.fullName ?? undefined);
  }

  @ModuleOn('attendance')
  @Get('timesheet')
  async timesheet(@CurrentUser() user: UserContext, @Query('month') month: string, @Query('employees') employeesQ: string | undefined, @Res() res: Response) {
    if (!hasPermission(user.permissions, 'attendance_day', 'read')) throw new ForbiddenException('Keine Berechtigung');
    const m = monthOf(month);
    let ids = String(employeesQ ?? '')
      .split(',')
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0);
    if (ids.length) {
      // nur Mitarbeiter der eigenen Unternehmen
      const ok = await db.select({ id: employees.id, company: employees.companyId }).from(employees).where(inArray(employees.id, ids));
      ids = ok.filter((e) => e.company === null || user.companyIds.includes(e.company)).map((e) => e.id);
    } else {
      ids = await employeesWithTime(db, user.companyIds, m);
    }
    await this.sendTimesheet(res, ids, m, ids.length === 1 ? undefined : 'alle');
  }

  private async sendTimesheet(res: Response, ids: number[], month: string, who?: string) {
    if (!ids.length) throw new UserError('Für diesen Monat gibt es keine Zeiten', 404);
    let name = who;
    if (!name) {
      const [e] = await db.select({ n: employees.fullName }).from(employees).where(eq(employees.id, ids[0]));
      name = e?.n ?? 'Mitarbeiter';
    }
    const { data } = await buildTimesheetPdf(db, ids, month);
    const file = `Arbeitszeitnachweis_${month.slice(0, 7)}_${String(name).replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '')}.pdf`;
    res
      .status(200)
      .set({
        'content-type': 'application/pdf',
        'content-disposition': `inline; filename="${file.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(file)}`,
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
      })
      .send(data);
  }

  private async employeeOf(user: UserContext) {
    const [emp] = await db.select({ id: employees.id, fullName: employees.fullName }).from(employees).where(eq(employees.userId, user.id)).limit(1);
    if (!emp) throw new UserError('Ihr Benutzer ist keinem Mitarbeiter zugeordnet (Mitarbeiter › Benutzer)', 400);
    return emp;
  }
}

/** JJJJ-MM (oder ein Datum) → erster Tag des Monats; ohne Angabe der laufende Monat */
function monthOf(v: string | undefined) {
  const m = /^(\d{4})-(\d{2})/.exec(String(v ?? ''));
  if (m && Number(m[2]) >= 1 && Number(m[2]) <= 12) return `${m[1]}-${m[2]}-01`;
  if (v) throw new UserError('Monat als JJJJ-MM angeben', 400);
  return `${new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' }).slice(0, 7)}-01`;
}
