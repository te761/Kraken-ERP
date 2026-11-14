/**
 * Leistungsvorgaben in der App („Meine Leistung“) und Übersicht für die Disposition:
 *  - GET  /api/performance/self       meine Vorgaben von heute, Tagesleistungen der letzten 14 Tage, Abwesenheiten, Bonus im Monat
 *  - POST /api/performance/self       Tagesleistung eintragen oder ändern { projectId, unitTypeId, day, quantity, note }
 *  - GET  /api/performance/overview   Kontingente mit Stand, Bedarf je Tag und Prognose; Mitarbeiter im Monat (Recht performance.approve)
 */
import { Body, Controller, ForbiddenException, Get, HttpCode, Post } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { ModuleOn } from '../core/modules';
import { RecordsService } from '../core/records.service';
import { getModel } from '../core/registry';
import { db } from '../db/client';
import { employees } from '../db/schema';

const ENTRY = z.object({
  projectId: z.number().int(),
  unitTypeId: z.number().int(),
  day: z.iso.date(),
  quantity: z.number().int().min(0).max(100000),
  note: z.string().trim().max(300).nullish(),
});
const EDIT_DAYS = 7;
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
type Row = Record<string, string | number | boolean | null>;

/** Mo–Fr zwischen zwei Tagen, beide eingeschlossen */
function weekdays(from: string, to: string) {
  let n = 0;
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const wd = new Date(`${d}T12:00:00Z`).getUTCDay();
    if (wd !== 0 && wd !== 6) n++;
  }
  return n;
}

@ModuleOn('performance')
@Controller('performance')
export class PerformanceController {
  constructor(private readonly records: RecordsService) {}

  @Get('self')
  async self(@CurrentUser() user: UserContext) {
    this.requireSelf(user);
    const emp = await this.employeeOf(user);
    if (!emp) return { employee: null, day: today(), targets: [], outputs: [], month: { quantity: 0, bonus: 0, approved: 0 } };
    const day = today();
    const monthStart = `${day.slice(0, 7)}-01`;
    const from = addDays(day, -14);
    const targets = (await db.execute(sql`
      SELECT t.id, t.project_id AS "projectId", p.name AS project, t.unit_type_id AS "unitTypeId", u.name AS "unitType", u.unit_label AS "unitLabel",
             t.per_day AS "perDay", coalesce(t.bonus_rate, u.bonus_rate)::float AS "bonusRate", t.valid_from::text AS "validFrom", t.valid_to::text AS "validTo"
      FROM work_targets t JOIN projects p ON p.id = t.project_id JOIN work_unit_types u ON u.id = t.unit_type_id
      WHERE t.employee_id = ${emp.id} AND t.active AND t.valid_from <= ${day}::date AND (t.valid_to IS NULL OR t.valid_to >= ${day}::date)
      ORDER BY p.name, u.name`)).rows as Row[];
    const outputs = (await db.execute(sql`
      SELECT o.id, o.day::text AS day, o.project_id AS "projectId", p.name AS project, o.unit_type_id AS "unitTypeId", u.name AS "unitType", u.unit_label AS "unitLabel",
             o.quantity, o.target, o.bonus_amount::float AS bonus, o.state, o.note, o.exported_in IS NOT NULL AS exported
      FROM work_outputs o JOIN projects p ON p.id = o.project_id JOIN work_unit_types u ON u.id = o.unit_type_id
      WHERE o.employee_id = ${emp.id} AND o.active AND o.day >= ${from}::date ORDER BY o.day DESC, p.name, u.name`)).rows as Row[];
    const [month] = (await db.execute(sql`
      SELECT coalesce(sum(quantity), 0)::int AS quantity, coalesce(sum(bonus_amount), 0)::float AS bonus,
             coalesce(sum(bonus_amount) FILTER (WHERE state = 'approved'), 0)::float AS approved
      FROM work_outputs WHERE employee_id = ${emp.id} AND active AND day >= ${monthStart}::date AND day < (${monthStart}::date + interval '1 month')`)).rows as Row[];
    // Abwesenheiten der letzten Tage: ganzer Tag = keine Vorgabe, halber Tag = halbe Vorgabe
    const absences = (await db.execute(sql`
      SELECT d::date::text AS day, CASE WHEN sum(CASE WHEN l.day_part = 'full' THEN 1.0 ELSE 0.5 END) >= 1 THEN 'full' ELSE 'half' END AS part, min(t.name) AS type
      FROM generate_series(${addDays(day, -EDIT_DAYS)}::date, ${day}::date, interval '1 day') d
      JOIN leaves l ON l.employee_id = ${emp.id} AND l.active AND l.state = 'approved' AND d::date BETWEEN l.date_from AND l.date_to
      JOIN leave_types t ON t.id = l.type_id
      GROUP BY d ORDER BY d`)).rows as Row[];
    return { employee: emp.id, day, editDays: EDIT_DAYS, targets, outputs, absences, month };
  }

  @Post('self')
  @HttpCode(200)
  async enter(@CurrentUser() user: UserContext, @Body() body: unknown) {
    this.requireSelf(user);
    const emp = await this.employeeOf(user);
    if (!emp) throw new UserError('Für dein Benutzerkonto ist kein Mitarbeiter hinterlegt', 409);
    const r = ENTRY.safeParse(body);
    if (!r.success) throw new UserError('Bitte Projekt, Leistungsart, Tag und Menge angeben', 400);
    const v = r.data;
    const now = today();
    if (v.day > now) throw new UserError('Das Datum liegt in der Zukunft', 400);
    if (v.day < addDays(now, -EDIT_DAYS)) throw new UserError(`Eintragen geht nur für die letzten ${EDIT_DAYS} Tage – bitte die Disposition fragen`, 409);
    const [t] = (await db.execute(sql`
      SELECT id FROM work_targets WHERE employee_id = ${emp.id} AND project_id = ${v.projectId} AND unit_type_id = ${v.unitTypeId} AND active
        AND valid_from <= ${v.day}::date AND (valid_to IS NULL OR valid_to >= ${v.day}::date) LIMIT 1`)).rows;
    if (!t) throw new UserError('Für diesen Tag gibt es keine Vorgabe für dich in diesem Projekt', 409);
    const [away] = (await db.execute(sql`
      SELECT t.name FROM leaves l JOIN leave_types t ON t.id = l.type_id
      WHERE l.employee_id = ${emp.id} AND l.active AND l.state = 'approved' AND l.day_part = 'full' AND ${v.day}::date BETWEEN l.date_from AND l.date_to LIMIT 1`)).rows as Row[];
    if (away) throw new UserError(`An diesem Tag bist du abwesend (${away.name}) – es gibt keine Vorgabe`, 409);
    const def = getModel('work_output')!;
    const [old] = (await db.execute(sql`
      SELECT id, state FROM work_outputs WHERE employee_id = ${emp.id} AND project_id = ${v.projectId} AND unit_type_id = ${v.unitTypeId} AND day = ${v.day}::date AND active`)).rows as Row[];
    let id: number;
    if (old) {
      if (old.state === 'approved') throw new UserError('Dieser Tag ist schon freigegeben und lässt sich nicht mehr ändern', 409);
      id = Number(old.id);
      await this.records.update(def, user, id, { quantity: v.quantity, ...(v.note !== undefined ? { note: v.note } : {}) });
    } else {
      const rec = await this.records.create(def, user, { employeeId: emp.id, projectId: v.projectId, unitTypeId: v.unitTypeId, day: v.day, quantity: v.quantity, note: v.note ?? null });
      id = rec.id as number;
    }
    const [row] = (await db.execute(sql`SELECT quantity, target, bonus_amount::float AS bonus FROM work_outputs WHERE id = ${id}`)).rows as Row[];
    const over = Number(row.quantity) - Number(row.target ?? 0);
    return {
      id,
      ...row,
      message: Number(row.bonus) > 0 ? `Gespeichert – ${over} über der Vorgabe, Bonus ${Number(row.bonus).toLocaleString('de-DE', { style: 'currency', currency: 'EUR' })}` : over >= 0 ? 'Gespeichert – Vorgabe erreicht' : `Gespeichert – noch ${-over} bis zur Vorgabe`,
    };
  }

  @Get('overview')
  async overview(@CurrentUser() user: UserContext) {
    if (!user.permissions.has('*') && !user.permissions.has('performance.approve')) throw new ForbiddenException('Keine Berechtigung');
    const day = today();
    const monthStart = `${day.slice(0, 7)}-01`;
    const companies = sql.raw(`ARRAY[${user.companyIds.map(Number).join(',')}]::int[]`);
    const quotas = (await db.execute(sql`
      SELECT q.id, q.project_id AS "projectId", p.name AS project, q.unit_type_id AS "unitTypeId", u.name AS "unitType", u.unit_label AS "unitLabel",
             q.quantity, q.done, q.date_from::text AS "dateFrom", q.date_to::text AS "dateTo",
             coalesce((SELECT sum(t.per_day) FROM work_targets t WHERE t.project_id = q.project_id AND t.unit_type_id = q.unit_type_id AND t.active
               AND t.valid_from <= greatest(${day}::date, q.date_from) AND (t.valid_to IS NULL OR t.valid_to >= greatest(${day}::date, q.date_from))), 0)::int AS "plannedPerDay"
      FROM work_quotas q JOIN projects p ON p.id = q.project_id JOIN work_unit_types u ON u.id = q.unit_type_id
      WHERE q.active AND coalesce(q.company_id, ${user.companyId}) = ANY (${companies}) AND q.date_to >= (${day}::date - 30)
      ORDER BY q.date_to, p.name`)).rows as Row[];
    const out = quotas.map((q) => {
      const remaining = Math.max(0, Number(q.quantity) - Number(q.done));
      const start = day > String(q.dateFrom) ? day : String(q.dateFrom);
      const left = String(q.dateTo) >= start ? weekdays(start, String(q.dateTo)) : 0;
      const needed = left > 0 ? Math.ceil(remaining / left) : remaining;
      const forecast = Number(q.done) + Number(q.plannedPerDay) * left;
      const status = remaining === 0 ? 'done' : left === 0 ? 'late' : forecast >= Number(q.quantity) ? 'ok' : 'behind';
      return { ...q, remaining, workdaysLeft: left, neededPerDay: needed, forecast, status };
    });
    const people = (await db.execute(sql`
      SELECT e.id, e.full_name AS name, sum(o.quantity)::int AS quantity, sum(o.bonus_amount)::float AS bonus,
             coalesce(sum(o.bonus_amount) FILTER (WHERE o.state = 'approved'), 0)::float AS approved,
             count(*) FILTER (WHERE o.state = 'entered')::int AS open
      FROM work_outputs o JOIN employees e ON e.id = o.employee_id
      WHERE o.active AND o.day >= ${monthStart}::date AND o.day < (${monthStart}::date + interval '1 month') AND coalesce(o.company_id, ${user.companyId}) = ANY (${companies})
      GROUP BY e.id, e.full_name ORDER BY e.full_name`)).rows as Row[];
    return { day, quotas: out, people };
  }

  private requireSelf(user: UserContext) {
    if (!user.permissions.has('*') && !user.permissions.has('performance.self')) throw new ForbiddenException('Keine Berechtigung');
  }

  private async employeeOf(user: UserContext) {
    const [emp] = await db.select({ id: employees.id }).from(employees).where(eq(employees.userId, user.id)).limit(1);
    return emp ?? null;
  }
}
