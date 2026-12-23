/**
 * Stempeln:
 *  - Kiosk/Terminal: POST /api/attendance/badge { badge, at?, device? } – Recht „attendance.kiosk“ (API-Schlüssel des Geräts).
 *    Mit Grenzen gegen Durchprobieren und Massenbuchen (kioskLimit.ts); `at` höchstens ATTENDANCE_BACKDATE_HOURS zurück.
 *    Jeder RFID-Leser, der die Ausweisnummer wie eine Tastatur eintippt, funktioniert mit der Kiosk-Seite /kiosk.
 *    Terminals mit eigenem Speicher schicken die Uhrzeit mit („at“, höchstens 7 Tage zurück, in zeitlicher Reihenfolge).
 *  - App: GET/POST /api/attendance/self – Recht „attendance.self“, bucht für den eigenen Mitarbeiter.
 *    Projektzeit: POST /self { projectId } beim Kommen, POST /self/project { projectId } wechselt während der Arbeit,
 *    Ohne Netz gestempelt (nur wenn am Unternehmen eingeschaltet): POST /self { action, at } mit der Uhrzeit des Handys, dazu dessen Uhr
 *    beim Senden (x-kraken-sent-at) – geht sie falsch, wird die Zeit um die Abweichung berichtigt. Der Tag steht danach zur Prüfung.
 *    GET /self/projects?q= sucht laufende Projekte. Ohne Projekt verteilt sich die Zeit nach dem Einsatzplan.
 * Die Regeln (Kommen/Gehen, doppelt gehalten, Reihenfolge) stecken in der Datenbankfunktion attendance_toggle().
 */
import { Body, Controller, ForbiddenException, Get, HttpCode, Logger, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { backdateHours, KioskLimiter, LOCK_MS } from './kioskLimit';
import { daysToReview } from './review';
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

/** Projekt beim Kommen oder Wechseln; null = ohne Projekt (nach Einsatzplan) */
const PROJECT = z.object({ projectId: z.number().int().positive().nullable().optional() });

/** ohne Netz gestempelt: Zeitpunkt nach der Uhr des Handys und was gemeint war */
const OFFLINE = z.object({ at: z.iso.datetime({ offset: true }), action: z.enum(['in', 'out']) });
/** bis hierhin gilt die Uhr des Handys als richtig */
const CLOCK_TOLERANCE_MS = 60_000;

const kiosk = new KioskLimiter();
const kioskLog = new Logger('Kiosk');

function need(user: UserContext, perm: string) {
  if (!user.permissions.has('*') && !user.permissions.has(perm)) throw new ForbiddenException('Keine Berechtigung');
}

type Toggled = { status?: string; employeeId?: number; at?: string; autoClosedAt?: string; projectId?: number | null };

/** Projekt aus der Anfrage – nur eines aus den eigenen Unternehmen (archiviert/storniert prüft die Datenbank) */
async function projectOf(user: UserContext, body: unknown) {
  const r = PROJECT.safeParse(body ?? {});
  if (!r.success) throw new UserError('Ungültiges Projekt', 400, { projectId: 'Ungültig' });
  const id = r.data.projectId ?? null;
  if (id === null) return null;
  const companies = user.allCompanyIds ?? user.companyIds;
  const ok = await db.execute(sql`SELECT 1 FROM projects WHERE id = ${id} AND (company_id IS NULL OR company_id = ANY(${`{${companies.join(',')}}`}::int[]))`);
  if (!ok.rows.length) throw new UserError('Projekt nicht gefunden', 400, { projectId: 'Nicht gefunden' });
  return id;
}

/** LIKE-Muster aus einer Eingabe (Platzhalter wörtlich) */
const like = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * Stempeln ist ein Umschalter: Wurde die letzte Anwesenheit heute automatisch beendet, wird aus dem gemeinten „Gehen“
 * ein neues „Kommen“. Die Antwort nennt dann die Zeit der automatischen Abmeldung, Kiosk und App zeigen sie deutlich an.
 */
async function withAutoClosed(out: Toggled): Promise<Toggled> {
  if (out?.status !== 'in' || !out.employeeId) return out;
  const [row] = (
    await db.execute(sql`
      SELECT check_out AS at FROM attendances
      WHERE employee_id = ${out.employeeId} AND active AND auto_closed AND check_out_source = 'auto'
        AND kraken_local_day(check_in) = kraken_local_day(${out.at ?? new Date().toISOString()}::timestamptz)
        AND check_out > ${out.at ?? new Date().toISOString()}::timestamptz - interval '12 hours'
      ORDER BY check_out DESC LIMIT 1`)
  ).rows as { at: Date | string }[];
  return row ? { ...out, autoClosedAt: new Date(row.at).toISOString() } : out;
}

@Controller('attendance')
export class AttendanceController {
  @ModuleOn('attendance')
  @Post('badge')
  @HttpCode(200)
  async badge(@CurrentUser() user: UserContext, @Body() body: unknown, @Req() req: Request) {
    need(user, 'attendance.kiosk');
    // Grenzen je Kiosk-Schlüssel (Benutzer) und je Adresse: kein Durchprobieren von Ausweisnummern, kein Massenbuchen
    const keys = [`u:${user.id}`, `ip:${req.ip ?? 'unbekannt'}`];
    const blocked = kiosk.check(keys);
    if (blocked) {
      throw new UserError(
        blocked.reason === 'locked'
          ? `Zu viele unbekannte Ausweise – dieser Kiosk ist bis ${new Date(blocked.until!).toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' })} Uhr gesperrt`
          : 'Zu viele Buchungen in kurzer Zeit – bitte gleich noch einmal versuchen',
        429,
      );
    }
    const r = BADGE.safeParse(body);
    if (!r.success) throw new UserError('Ausweisnummer fehlt', 400);
    let at = new Date();
    if (r.data.at) {
      at = new Date(r.data.at);
      const hours = backdateHours();
      if (Number.isNaN(at.getTime())) throw new UserError('Ungültige Uhrzeit', 400);
      if (at.getTime() > Date.now() + 5 * 60_000) throw new UserError('Die Uhrzeit liegt in der Zukunft – Uhr des Terminals prüfen', 400);
      if (at.getTime() < Date.now() - hours * 3_600_000) {
        throw new UserError(`Buchungen älter als ${hours} Stunden bitte von Hand nachtragen (ATTENDANCE_BACKDATE_HOURS)`, 400);
      }
    }
    const source = r.data.at ? 'terminal' : 'kiosk';
    const res = await db.execute(sql`SELECT attendance_badge(${r.data.badge}, ${at.toISOString()}::timestamptz, ${source}, ${r.data.device ?? null}, ${user.id}) AS r`);
    const out = await withAutoClosed((res.rows[0] as { r: Toggled }).r);
    if (out?.status === 'unknown' && kiosk.unknownBadge(keys)) {
      kioskLog.warn(`Kiosk gesperrt: zu viele unbekannte Ausweise – Schlüssel von ${user.login} (Benutzer ${user.id}), Adresse ${req.ip ?? 'unbekannt'}, Gerät ${r.data.device ?? '–'}`);
      await db
        .execute(sql`SELECT kraken_notify(kraken_users_with('*', NULL), 'Stempel-Kiosk gesperrt',
          ${`Am Kiosk „${r.data.device ?? user.name}“ wurden in einer Minute viele unbekannte Ausweisnummern probiert. Er ist für ${LOCK_MS / 60_000} Minuten gesperrt. Wurde der Kiosk-Schlüssel ausgelesen? Dann am Benutzer „${user.name}“ einen neuen API-Schlüssel erzeugen und den alten sperren.`},
          ${`/m/user/${user.id}`}, 'attendance.kiosk_locked', 'user', ${user.id})`)
        .catch((e: Error) => kioskLog.error(`Hinweis an Administratoren fehlgeschlagen: ${e.message}`));
    }
    return out;
  }

  /** Gesetzliche Feiertage im Zeitraum (Bundesland des aktiven Unternehmens) – für Kalender und Plantafel */
  @Get('holidays')
  async holidays(@CurrentUser() user: UserContext, @Query('from') from?: string, @Query('to') to?: string) {
    const ok = (d: unknown): d is string => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d); // Text liefert schon der Abfrage-Parser (core/query.ts)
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
        (SELECT json_build_object('id', p.id, 'name', p.name, 'code', p.code) FROM attendances a JOIN projects p ON p.id = a.project_id
          WHERE a.employee_id = ${emp.id} AND a.active AND a.check_out IS NULL) AS "openProject",
        t.m AS "todayMinutes",
        (t.m - kraken_break_deduction(t.m, coalesce((SELECT break_minutes FROM attendance_days
           WHERE employee_id = ${emp.id} AND day = kraken_local_day(now())), 0)))::int AS "todayNetMinutes",
        (SELECT overtime_minutes FROM employees WHERE id = ${emp.id}) AS "balanceMinutes",
        (SELECT coalesce(json_agg(json_build_object('day', day, 'netMinutes', net_minutes, 'targetMinutes', target_minutes, 'balanceMinutes', balance_minutes,
                  'firstIn', first_in, 'lastOut', last_out, 'flags', flags) ORDER BY day DESC), '[]')
           FROM (SELECT * FROM attendance_days WHERE employee_id = ${emp.id} ORDER BY day DESC LIMIT 14) x) AS days
      FROM t`);
    return { employeeId: emp.id, name: emp.fullName, ...(res.rows[0] as object), offlineClock: await this.offlineAllowed(emp.id), projects: await this.suggestions(emp.id) };
  }

  /** Projekte zum Auswählen: die der heutigen Einsätze (nach Beginn), dann die zuletzt gebuchten */
  private async suggestions(employeeId: number) {
    const res = await db.execute(sql`
      WITH s AS (
        SELECT a.project_id AS id, true AS today, min(a.start) AS at FROM assignments a
        WHERE a.employee_id = ${employeeId} AND a.active AND a.project_id IS NOT NULL
          AND a.start < (kraken_local_day(now()) + 1)::timestamp AT TIME ZONE 'Europe/Berlin'
          AND a."end" > kraken_local_day(now())::timestamp AT TIME ZONE 'Europe/Berlin'
        GROUP BY 1
        UNION ALL
        SELECT t.project_id, false, max(t.check_in) FROM attendances t
        WHERE t.employee_id = ${employeeId} AND t.active AND t.project_id IS NOT NULL AND t.check_in > now() - interval '30 days'
        GROUP BY 1
      )
      SELECT p.id, p.name, p.code, bool_or(s.today) AS today
      FROM s JOIN projects p ON p.id = s.id
      WHERE p.active AND p.state <> 'cancelled'
      GROUP BY p.id, p.name, p.code
      ORDER BY bool_or(s.today) DESC, min(s.at) FILTER (WHERE s.today), max(s.at) FILTER (WHERE NOT s.today) DESC, p.name
      LIMIT 12`);
    return res.rows as { id: number; name: string; code: string | null; today: boolean }[];
  }

  /** Laufende Projekte suchen (für ein Projekt ohne Einsatz) – nur Name, Kürzel und Auftraggeber */
  @ModuleOn('attendance')
  @Get('self/projects')
  async searchProjects(@CurrentUser() user: UserContext, @Query('q') q?: string) {
    need(user, 'attendance.self');
    const term = String(q ?? '').trim().slice(0, 100);
    const companies = user.allCompanyIds ?? user.companyIds;
    const res = await db.execute(sql`
      SELECT p.id, p.name, p.code, pa.name AS partner
      FROM projects p LEFT JOIN partners pa ON pa.id = p.partner_id
      WHERE p.active AND p.state IN ('offer', 'active', 'paused')
        AND (p.company_id IS NULL OR p.company_id = ANY(${`{${companies.join(',')}}`}::int[]))
        AND (${term} = '' OR p.name ILIKE ${like(term)} OR p.code ILIKE ${like(term)} OR pa.name ILIKE ${like(term)})
      ORDER BY (p.state = 'active') DESC, p.name
      LIMIT 20`);
    return { items: res.rows };
  }

  @ModuleOn('attendance')
  @Post('self')
  @HttpCode(200)
  async toggle(@CurrentUser() user: UserContext, @Body() body: unknown, @Req() req: Request) {
    need(user, 'attendance.self');
    const emp = await this.employeeOf(user);
    if ((body as { at?: unknown } | null)?.at !== undefined) return this.offline(user, emp.id, body, req.headers['x-kraken-sent-at']);
    const project = await projectOf(user, body);
    const res = await db.execute(sql`SELECT attendance_toggle(${emp.id}, now(), 'app', 'App', ${user.id}, ${project}::int) AS r`);
    return withAutoClosed((res.rows[0] as { r: Toggled }).r);
  }

  /** Am Handy ohne Netz gestempelt und jetzt nachgesendet */
  private async offline(user: UserContext, employeeId: number, body: unknown, sentAt: unknown) {
    const r = OFFLINE.safeParse(body);
    if (!r.success) throw new UserError('Ungültige Uhrzeit', 400);
    const now = Date.now();
    const clock = (at: number) => new Date(at).toLocaleString('de-DE', { timeZone: 'Europe/Berlin', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    const missed = `${r.data.action === 'in' ? 'Kommen' : 'Gehen'} ${clock(Date.parse(r.data.at))} – bitte im Büro nachtragen lassen`;
    if (!(await this.offlineAllowed(employeeId))) throw new UserError(`Stempeln ohne Netz ist nicht eingeschaltet: ${missed}`, 400);
    const sent = typeof sentAt === 'string' ? Date.parse(sentAt) : NaN;
    const off = Number.isNaN(sent) || Math.abs(sent - now) <= CLOCK_TOLERANCE_MS ? 0 : sent - now;
    const at = Date.parse(r.data.at) - off;
    if (at > now + CLOCK_TOLERANCE_MS) throw new UserError(`Die Uhrzeit liegt in der Zukunft: ${missed}`, 400);
    const hours = backdateHours();
    if (at < now - hours * 3_600_000) throw new UserError(`Älter als ${hours} Stunden: ${missed}`, 400);
    const minutes = Math.max(1, Math.round(Math.abs(off) / 60_000));
    const note = `${r.data.action === 'in' ? 'Kommen' : 'Gehen'} ohne Netz gestempelt, gesendet ${clock(now)}${off ? ` (Uhr des Handys ging ${minutes} Min. ${off > 0 ? 'vor' : 'nach'}, berichtigt)` : ''}`;
    const project = r.data.action === 'in' ? await projectOf(user, body) : null;
    const res = await db.execute(
      sql`SELECT attendance_offline(${employeeId}, ${new Date(Math.min(at, now)).toISOString()}::timestamptz, ${r.data.action}, ${user.id}, ${project}::int, ${note}) AS r`,
    );
    return (res.rows[0] as { r: Toggled }).r;
  }

  private async offlineAllowed(employeeId: number) {
    const res = await db.execute(
      sql`SELECT c.attendance_offline AS on FROM employees e JOIN companies c ON c.id = coalesce(e.company_id, (SELECT min(id) FROM companies)) WHERE e.id = ${employeeId}`,
    );
    return !!(res.rows[0] as { on: boolean } | undefined)?.on;
  }

  /** Projekt wechseln, ohne zu gehen: der laufende Abschnitt endet jetzt, ein neuer beginnt auf dem gewählten Projekt */
  @ModuleOn('attendance')
  @Post('self/project')
  @HttpCode(200)
  async switchProject(@CurrentUser() user: UserContext, @Body() body: unknown) {
    need(user, 'attendance.self');
    const emp = await this.employeeOf(user);
    const project = await projectOf(user, body);
    const res = await db.execute(sql`SELECT attendance_switch_project(${emp.id}, now(), ${project}::int, 'app', 'App', ${user.id}) AS r`);
    return (res.rows[0] as { r: Toggled }).r;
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

  /** Tage mit Hinweisen, die noch niemand geprüft hat (review.ts) */
  @ModuleOn('attendance')
  @Get('review')
  async review(@CurrentUser() user: UserContext, @Query('month') month: string) {
    if (!hasPermission(user.permissions, 'attendance_day', 'write')) throw new ForbiddenException('Keine Berechtigung');
    const m = monthOf(month);
    return {
      month: m.slice(0, 7),
      can: { correct: hasPermission(user.permissions, 'attendance', 'write'), add: hasPermission(user.permissions, 'attendance', 'create') },
      days: await daysToReview(db, user.companyIds, m),
    };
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
