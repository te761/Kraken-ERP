/**
 * Leistungsvorgaben in der App („Meine Leistung“) und Übersicht für die Disposition:
 *  - GET  /api/performance/self       meine Vorgaben von heute, Tagesleistungen der letzten 14 Tage, Abwesenheiten, Bonus im Monat
 *  - POST /api/performance/self       Tagesleistung eintragen oder ändern { projectId, unitTypeId, day, quantity, note }
 *  - GET  /api/performance/overview   Kontingente mit Stand, Bedarf je Tag und Prognose; Mitarbeiter im Monat (Recht performance.approve)
 */
import { Body, Controller, ForbiddenException, Get, HttpCode, Param, ParseIntPipe, Post, Query } from '@nestjs/common';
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


const PASTE = z.object({ projectId: z.number().int(), unitTypeId: z.number().int(), text: z.string().max(400_000) });
const ASSIGN = z.object({ ids: z.array(z.number().int()).min(1).max(2000), employeeId: z.number().int().nullable(), day: z.iso.date().nullish() });
const REPORT = z.object({ done: z.boolean(), reason: z.string().trim().max(300).nullish(), day: z.iso.date().nullish() });
const HEADER: [RegExp, string][] = [
  [/^(kennung|auftrag|auftragsnr|auftragsnummer|nummer|nr|objekt|objektnummer)\.?$/, 'reference'],
  [/^(stra(ß|ss)e|stra(ß|ss)e und nr|adresse)\.?$/, 'street'],
  [/^(plz|postleitzahl)$/, 'zip'],
  [/^(ort|stadt)$/, 'city'],
  [/^(hinweis|bemerkung|info|notiz)$/, 'info'],
  [/^(einheiten|menge|anzahl)$/, 'units'],
];
const DEFAULT_COLS = ['reference', 'street', 'zip', 'city', 'info', 'units'];

/** Eingefügter Text aus Excel: Tabulator-, Semikolon- oder Komma-getrennt; erste Zeile darf Spaltenüberschriften haben */
export function parseOrderText(text: string) {
  const lines = text.replace(/\r/g, '').split('\n').filter((l) => l.trim());
  if (!lines.length) return { rows: [] as { line: number; data: Record<string, string> }[], error: 'Es wurde nichts eingefügt' };
  const sep = lines.some((l) => l.includes('\t')) ? '\t' : lines.some((l) => l.includes(';')) ? ';' : ',';
  const cells = (l: string) => l.split(sep).map((c) => c.trim().replace(/^"(.*)"$/, '$1'));
  const first = cells(lines[0]).map((c) => c.toLowerCase());
  const mapped = first.map((c) => HEADER.find(([re]) => re.test(c))?.[1] ?? null);
  const hasHeader = mapped.filter(Boolean).length >= 2;
  const cols = hasHeader ? mapped : DEFAULT_COLS;
  const rows = (hasHeader ? lines.slice(1) : lines).map((l, i) => {
    const data: Record<string, string> = {};
    cells(l).forEach((v, k) => {
      const key = cols[k];
      if (key && v) data[key] = v;
    });
    return { line: i + 1 + (hasHeader ? 1 : 0), data };
  });
  return { rows, error: rows.length > 2000 ? 'Mehr als 2000 Zeilen auf einmal – bitte aufteilen' : null };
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
    const [hasOrders] = (await db.execute(sql`SELECT 1 FROM work_orders WHERE project_id = ${v.projectId} AND unit_type_id = ${v.unitTypeId} AND active LIMIT 1`)).rows;
    if (hasOrders) throw new UserError('In diesem Projekt zählen die erledigten Aufträge – die Tagesleistung kommt von dort', 409);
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

  @Get('orders')
  async orders(@CurrentUser() user: UserContext, @Query() qs: Record<string, string | undefined>) {
    this.requireOrders(user, 'read');
    const companies = sql.raw(`ARRAY[${user.companyIds.map(Number).join(',')}]::int[]`);
    const project = Number(qs.projectId) || null;
    const emp = Number(qs.employeeId) || null;
    const state = ['open', 'assigned', 'done'].includes(qs.state ?? '') ? qs.state! : null;
    const search = (qs.q ?? '').trim().slice(0, 80);
    const like = `%${search.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    const where = sql`o.active AND coalesce(o.company_id, ${user.companyId}) = ANY (${companies})
      AND (${project}::int IS NULL OR o.project_id = ${project}) AND (${emp}::int IS NULL OR o.employee_id = ${emp})
      AND (${state}::text IS NULL OR o.state = ${state})
      AND (${search} = '' OR o.name ILIKE ${like} OR o.reference ILIKE ${like} OR o.city ILIKE ${like} OR o.street ILIKE ${like})`;
    const items = (await db.execute(sql`
      SELECT o.id, o.name, o.reference, o.street, o.zip, o.city, o.info, o.units, o.state, o.project_id AS "projectId", p.name AS project,
             o.unit_type_id AS "unitTypeId", u.name AS "unitType", o.employee_id AS "employeeId", e.full_name AS employee,
             o.planned_day::text AS "plannedDay", o.done_day::text AS "doneDay", o.not_done_reason AS "notDoneReason", o.attempts
      FROM work_orders o JOIN projects p ON p.id = o.project_id JOIN work_unit_types u ON u.id = o.unit_type_id LEFT JOIN employees e ON e.id = o.employee_id
      WHERE ${where} ORDER BY (o.state = 'done'), o.attempts DESC, p.name, o.planned_day NULLS LAST, o.reference, o.id LIMIT 500`)).rows as Row[];
    const [counts] = (await db.execute(sql`
      SELECT count(*) FILTER (WHERE o.state = 'open')::int AS open, count(*) FILTER (WHERE o.state = 'assigned')::int AS assigned,
             count(*) FILTER (WHERE o.state = 'done')::int AS done, count(*)::int AS total
      FROM work_orders o WHERE ${where}`)).rows as Row[];
    const lists = {
      projects: (await db.execute(sql`SELECT id, name FROM projects WHERE active AND coalesce(company_id, ${user.companyId}) = ANY (${companies}) ORDER BY name`)).rows,
      unitTypes: (await db.execute(sql`SELECT id, name, unit_label AS "unitLabel" FROM work_unit_types WHERE active AND coalesce(company_id, ${user.companyId}) = ANY (${companies}) ORDER BY name`)).rows,
      employees: (await db.execute(sql`SELECT id, full_name AS name FROM employees WHERE active AND coalesce(company_id, ${user.companyId}) = ANY (${companies}) ORDER BY full_name`)).rows,
    };
    return { items, counts, ...lists, limited: Number(counts.total) > items.length };
  }

  @Post('orders/paste')
  @HttpCode(200)
  async paste(@CurrentUser() user: UserContext, @Body() body: unknown) {
    this.requireOrders(user, 'create');
    const r = PASTE.safeParse(body);
    if (!r.success) throw new UserError('Bitte Projekt, Leistungsart und die eingefügten Zeilen angeben', 400);
    const [proj] = (await db.execute(sql`SELECT company_id FROM projects WHERE id = ${r.data.projectId}`)).rows as Row[];
    if (!proj || (proj.company_id != null && !user.companyIds.includes(Number(proj.company_id)))) throw new UserError('Projekt nicht gefunden', 400, { projectId: 'Unbekanntes Projekt' });
    const parsed = parseOrderText(r.data.text);
    if (parsed.error) throw new UserError(parsed.error, 400);
    const def = getModel('work_order')!;
    const have = new Set(((await db.execute(sql`SELECT reference FROM work_orders WHERE project_id = ${r.data.projectId} AND reference IS NOT NULL AND active`)).rows as Row[]).map((x) => String(x.reference)));
    let created = 0;
    const skipped: { line: number; reason: string }[] = [];
    for (const { line, data } of parsed.rows) {
      if (!data.reference && !data.street && !data.city) {
        skipped.push({ line, reason: 'Keine Kennung und keine Adresse' });
        continue;
      }
      if (data.reference && have.has(data.reference)) {
        skipped.push({ line, reason: `Kennung ${data.reference} gibt es im Projekt schon` });
        continue;
      }
      const units = data.units ? Number(data.units.replace(',', '.')) : 1;
      if (!Number.isInteger(units) || units < 1) {
        skipped.push({ line, reason: 'Einheiten müssen eine ganze Zahl ab 1 sein' });
        continue;
      }
      try {
        await this.records.create(def, user, { projectId: r.data.projectId, unitTypeId: r.data.unitTypeId, reference: data.reference ?? null, street: data.street ?? null, zip: data.zip ?? null, city: data.city ?? null, info: data.info ?? null, units });
        if (data.reference) have.add(data.reference);
        created++;
      } catch (e) {
        skipped.push({ line, reason: e instanceof UserError ? e.message : 'Konnte nicht angelegt werden' });
      }
    }
    return { created, skipped, message: `${created} Aufträge angelegt${skipped.length ? `, ${skipped.length} übersprungen` : ''}` };
  }

  @Post('orders/assign')
  @HttpCode(200)
  async assign(@CurrentUser() user: UserContext, @Body() body: unknown) {
    this.requireOrders(user, 'write');
    const r = ASSIGN.safeParse(body);
    if (!r.success) throw new UserError('Bitte Aufträge auswählen', 400);
    const { ids, employeeId, day } = r.data;
    const companies = sql.raw(`ARRAY[${user.companyIds.map(Number).join(',')}]::int[]`);
    const allowed = (await db.execute(sql`SELECT id FROM work_orders WHERE id = ANY (${sql.raw(`ARRAY[${ids.join(',')}]::int[]`)}) AND coalesce(company_id, ${user.companyId}) = ANY (${companies})`)).rows.map((x) => Number((x as Row).id));
    const [res] = (await db.execute(sql`SELECT work_order_assign(${sql.raw(`ARRAY[${allowed.join(',') || '0'}]::int[]`)}, ${employeeId}, ${day ?? null}::date) AS n`)).rows as Row[];
    const n = Number(res.n);
    const skipped = ids.length - n;
    const base = employeeId ? `${n} Aufträge zugeteilt` : `${n} Aufträge zurück in den Pool`;
    return { assigned: n, skipped, message: skipped ? `${base} – ${skipped} nicht möglich (erledigt oder nicht gefunden)` : base };
  }

  @Get('self/orders')
  async myOrders(@CurrentUser() user: UserContext) {
    this.requireSelf(user);
    const emp = await this.employeeOf(user);
    if (!emp) return { employee: null, day: today(), todo: [], done: [] };
    const day = today();
    const cols = sql`o.id, o.name, o.reference, o.street, o.zip, o.city, o.info, o.units, o.project_id AS "projectId", p.name AS project, u.name AS "unitType", u.unit_label AS "unitLabel",
      o.planned_day::text AS "plannedDay", o.done_day::text AS "doneDay", o.attempts, o.not_done_reason AS "notDoneReason"`;
    const todo = (await db.execute(sql`
      SELECT ${cols} FROM work_orders o JOIN projects p ON p.id = o.project_id JOIN work_unit_types u ON u.id = o.unit_type_id
      WHERE o.employee_id = ${emp.id} AND o.state = 'assigned' AND o.active ORDER BY o.planned_day NULLS LAST, o.city, o.street, o.id`)).rows;
    const done = (await db.execute(sql`
      SELECT ${cols} FROM work_orders o JOIN projects p ON p.id = o.project_id JOIN work_unit_types u ON u.id = o.unit_type_id
      WHERE o.employee_id = ${emp.id} AND o.state = 'done' AND o.active AND o.done_day >= ${addDays(day, -EDIT_DAYS)}::date ORDER BY o.done_day DESC, o.done_at DESC LIMIT 100`)).rows;
    return { employee: emp.id, day, todo, done };
  }

  @Post('self/orders/:id/report')
  @HttpCode(200)
  async report(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    this.requireSelf(user);
    const emp = await this.employeeOf(user);
    if (!emp) throw new UserError('Für dein Benutzerkonto ist kein Mitarbeiter hinterlegt', 409);
    const r = REPORT.safeParse(body);
    if (!r.success) throw new UserError('Bitte erledigt oder nicht erledigt angeben', 400);
    if (r.data.day && (r.data.day > today() || r.data.day < addDays(today(), -EDIT_DAYS))) throw new UserError('Der Tag liegt außerhalb der letzten 7 Tage', 400);
    await db.execute(sql`SELECT work_order_report(${id}, ${emp.id}, ${r.data.done}, ${r.data.reason ?? null}, ${r.data.day ?? null}::date)`);
    return { message: r.data.done ? 'Als erledigt gemeldet' : 'Gemeldet – der Auftrag geht zurück an die Disposition' };
  }

  @Post('self/orders/:id/reopen')
  @HttpCode(200)
  async reopen(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    this.requireSelf(user);
    const emp = await this.employeeOf(user);
    if (!emp) throw new UserError('Für dein Benutzerkonto ist kein Mitarbeiter hinterlegt', 409);
    await db.execute(sql`SELECT work_order_reopen(${id}, ${emp.id})`);
    return { message: 'Wieder offen' };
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
               AND t.valid_from <= greatest(${day}::date, q.date_from) AND (t.valid_to IS NULL OR t.valid_to >= greatest(${day}::date, q.date_from))), 0)::int AS "plannedPerDay",
             -- Restliche Arbeitstage (Mo–Fr ohne Feiertage des Bundeslands) und die Summe der an jedem dieser Tage gültigen
             -- Tagesvorgaben (nur an Arbeitstagen des jeweiligen Mitarbeiters) – Issue #18
             (SELECT count(*) FROM generate_series(greatest(${day}::date, q.date_from), q.date_to, interval '1 day') g
               WHERE extract(isodow FROM g) < 6 AND kraken_holiday(g::date, c.holiday_state) IS NULL)::int AS "workdaysLeft",
             coalesce((SELECT sum(t.per_day) FROM generate_series(greatest(${day}::date, q.date_from), q.date_to, interval '1 day') g
               JOIN work_targets t ON t.project_id = q.project_id AND t.unit_type_id = q.unit_type_id AND t.active
                 AND t.valid_from <= g::date AND (t.valid_to IS NULL OR t.valid_to >= g::date)
               JOIN employees e ON e.id = t.employee_id AND position(extract(isodow FROM g)::text IN e.work_days) > 0
               WHERE kraken_holiday(g::date, c.holiday_state) IS NULL), 0)::int AS "plannedRest"
      FROM work_quotas q JOIN projects p ON p.id = q.project_id JOIN work_unit_types u ON u.id = q.unit_type_id
        JOIN companies c ON c.id = coalesce(q.company_id, ${user.companyId})
      WHERE q.active AND coalesce(q.company_id, ${user.companyId}) = ANY (${companies}) AND q.date_to >= (${day}::date - 30)
      ORDER BY q.date_to, p.name`)).rows as Row[];
    const orderRows = (await db.execute(sql`
      SELECT project_id AS "projectId", unit_type_id AS "unitTypeId", count(*) FILTER (WHERE state = 'open')::int AS open,
             count(*) FILTER (WHERE state = 'assigned')::int AS assigned, count(*) FILTER (WHERE state = 'done')::int AS done
      FROM work_orders WHERE active AND coalesce(company_id, ${user.companyId}) = ANY (${companies}) GROUP BY 1, 2`)).rows as Row[];
    const orderCounts = new Map(orderRows.map((r) => [`${r.projectId}-${r.unitTypeId}`, { open: Number(r.open), assigned: Number(r.assigned), done: Number(r.done) }]));
    const out = quotas.map((q) => {
      const remaining = Math.max(0, Number(q.quantity) - Number(q.done));
      const left = Number(q.workdaysLeft);
      const needed = left > 0 ? Math.ceil(remaining / left) : remaining;
      const forecast = Number(q.done) + Number(q.plannedRest);
      const status = remaining === 0 ? 'done' : left === 0 ? 'late' : forecast >= Number(q.quantity) ? 'ok' : 'behind';
      const { plannedRest: _rest, ...rest } = q;
      return { ...rest, remaining, workdaysLeft: left, neededPerDay: needed, forecast, status, orders: orderCounts.get(`${q.projectId}-${q.unitTypeId}`) ?? null };
    });
    const people = (await db.execute(sql`
      SELECT e.id, e.full_name AS name, sum(o.quantity)::int AS quantity, sum(o.bonus_amount)::float AS bonus,
             coalesce(sum(o.bonus_amount) FILTER (WHERE o.state = 'approved'), 0)::float AS approved,
             count(*) FILTER (WHERE o.state = 'entered')::int AS open,
             (SELECT count(*) FROM work_orders w WHERE w.employee_id = e.id AND w.state = 'assigned' AND w.active)::int AS "ordersAssigned"
      FROM work_outputs o JOIN employees e ON e.id = o.employee_id
      WHERE o.active AND o.day >= ${monthStart}::date AND o.day < (${monthStart}::date + interval '1 month') AND coalesce(o.company_id, ${user.companyId}) = ANY (${companies})
      GROUP BY e.id, e.full_name ORDER BY e.full_name`)).rows as Row[];
    return { day, quotas: out, people };
  }

  private requireOrders(user: UserContext, what: 'read' | 'create' | 'write') {
    if (!user.permissions.has('*') && !user.permissions.has(`work_order.${what}`)) throw new ForbiddenException('Keine Berechtigung');
  }

  private requireSelf(user: UserContext) {
    if (!user.permissions.has('*') && !user.permissions.has('performance.self')) throw new ForbiddenException('Keine Berechtigung');
  }

  private async employeeOf(user: UserContext) {
    const [emp] = await db.select({ id: employees.id }).from(employees).where(eq(employees.userId, user.id)).limit(1);
    return emp ?? null;
  }
}
