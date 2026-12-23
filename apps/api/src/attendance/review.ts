/**
 * Tage prüfen: alle Arbeitstage eines Monats mit Hinweisen, die noch niemand bestätigt hat – mit Stempeln und Begründungen.
 *  GET /api/attendance/review?month=JJJJ-MM  (Recht attendance_day.write)
 * Bestätigt und korrigiert wird über die normalen Datensätze (attendance_day.reviewed, attendance mit Begründung).
 */
import { sql } from 'drizzle-orm';
import type { UserContext } from '../core/model';
import { hasPermission } from '../core/registry';
import type { Tx } from '../db/client';

/** Hinweise, bei denen der Lohnexport auf die Prüfung wartet (Zeit nur angenommen oder von der Uhr des Handys); auch in payroll_surcharge_minutes und attendance_review_remind */
export const HOLD_FLAGS = ['open', 'auto', 'offline'];
/** Hinweise, die jemand ansehen sollte (die Pause nach ArbZG ist nur zur Information) */
export const REVIEW_FLAGS = ['early', 'open', 'auto', 'offline', 'over10h', 'rest', 'sunday_holiday', 'missing', 'leave_work'];

export const holdsPayroll = (d: { flags?: unknown; reviewed?: unknown }) => !d.reviewed && (d.flags as string[]).some((f) => HOLD_FLAGS.includes(f));

type Row = Record<string, unknown>;
const list = (xs: string[]) => `{${xs.join(',')}}`;
const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

/** month = erster Tag des Monats. Der laufende Tag fehlt: er ist noch nicht fertig. */
export async function daysToReview(tx: Pick<Tx, 'execute'>, companyIds: number[], month: string) {
  const days = (
    await tx.execute(sql`
      SELECT d.id, d.day::text AS day, d.employee_id, e.full_name AS name, d.flags, d.net_minutes, d.target_minutes, d.holiday, d.leave_name, d.updated_at
      FROM attendance_days d JOIN employees e ON e.id = d.employee_id
      WHERE NOT d.reviewed AND d.flags && ${list(REVIEW_FLAGS)}::text[] AND d.company_id = ANY (${list(companyIds.map(String))}::int[])
        AND d.day >= ${month}::date AND d.day < ${month}::date + interval '1 month' AND d.day < kraken_local_day(now())
      ORDER BY (d.flags && ${list(HOLD_FLAGS)}::text[]) DESC, d.day, e.full_name`)
  ).rows as Row[];
  if (!days.length) return [];
  const stamps = (
    await tx.execute(sql`
      SELECT a.id, d.id AS day_id, a.check_in, a.check_out, a.source, a.check_out_source, a.auto_closed, a.note, a.updated_at, p.name AS project
      FROM attendance_days d
      JOIN attendances a ON a.employee_id = d.employee_id AND a.active AND kraken_local_day(a.check_in) = d.day
      LEFT JOIN projects p ON p.id = a.project_id
      WHERE d.id = ANY (${list(days.map((d) => String(d.id)))}::int[])
      ORDER BY a.check_in`)
  ).rows as Row[];
  return days.map((d) => ({
    id: d.id,
    day: d.day,
    employeeId: d.employee_id,
    name: d.name,
    flags: d.flags,
    holdsPayroll: holdsPayroll(d),
    netMinutes: d.net_minutes,
    targetMinutes: d.target_minutes,
    holiday: d.holiday,
    leaveName: d.leave_name,
    updatedAt: iso(d.updated_at),
    stamps: stamps
      .filter((s) => s.day_id === d.id)
      .map((s) => ({ id: s.id, checkIn: iso(s.check_in), checkOut: iso(s.check_out), source: s.source, checkOutSource: s.check_out_source, autoClosed: s.auto_closed, note: s.note, project: s.project, updatedAt: iso(s.updated_at) })),
  }));
}

/** Hinweis vor dem Lohnexport: ungeprüfte Tage des Monats, deren Zeiten nicht mitgehen; null = nichts offen */
export async function reviewHint(tx: Pick<Tx, 'execute'>, user: UserContext, month: string) {
  const { n } = (
    await tx.execute(sql`
      SELECT count(*)::int AS n FROM attendance_days
      WHERE company_id = ${user.companyId} AND NOT reviewed AND flags && ${list(HOLD_FLAGS)}::text[]
        AND day >= ${month}::date AND day < ${month}::date + interval '1 month' AND day < kraken_local_day(now())`)
  ).rows[0] as { n: number };
  if (!n) return null;
  return {
    text: `${n === 1 ? 'Ein Tag ist' : `${n} Tage sind`} noch nicht geprüft (automatisch beendet, nicht abgemeldet oder ohne Netz gestempelt). Betroffene Stunden und Zuschläge gehen nicht mit in den Export.`,
    link: hasPermission(user.permissions, 'attendance_day', 'write') ? { to: `/zeiten/pruefen?monat=${month.slice(0, 7)}`, label: 'Tage prüfen' } : undefined,
  };
}
