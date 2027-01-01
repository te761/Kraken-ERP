/**
 * Urlaub und Abwesenheiten in der App („Mein Urlaub“):
 *  - GET  /api/leave/self                 eigenes Urlaubskonto, eigene Abwesenheiten, wählbare Arten
 *  - POST /api/leave/self                 beantragen bzw. krank melden (nur Arten mit „selbst eintragen“)
 *  - POST /api/leave/self/:id/cancel      eigenen Antrag zurückziehen (genehmigte nur, solange sie in der Zukunft liegen)
 *  - GET  /api/leave/approvals            Anträge, über die ich entscheide (als Genehmiger/in oder mit Recht leave.approve)
 *  - POST /api/leave/approvals/:id        { decision: 'approve' | 'reject', reason? }
 * Vorgesetzte brauchen dafür kein Leserecht auf alle Abwesenheiten – sie sehen nur, was ihnen zugeordnet ist.
 */
import { Body, Controller, ForbiddenException, Get, HttpCode, Param, ParseIntPipe, Post, Query } from '@nestjs/common';
import { and, asc, desc, eq, gte, inArray, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { RecordsService } from '../core/records.service';
import { getModel } from '../core/registry';
import { db } from '../db/client';
import { employees, leaves, leaveTypes } from '../db/schema';
import { mayDecide, vacationBalance } from '../models/leave';
import { ModuleOn } from '../core/modules';

const REQUEST = z.object({
  typeId: z.number().int(),
  dateFrom: z.iso.date(),
  dateTo: z.iso.date(),
  dayPart: z.enum(['full', 'am', 'pm']).default('full'),
  note: z.string().trim().max(500).optional(),
});
const DECISION = z.object({ decision: z.enum(['approve', 'reject']), reason: z.string().trim().max(500).optional() });

const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });

@ModuleOn('leave')
@Controller('leave')
export class LeaveController {
  constructor(private readonly records: RecordsService) {}

  @Get('self')
  async self(@CurrentUser() user: UserContext, @Query('year') yearQ?: string) {
    const emp = await this.employeeOf(user);
    const year = Number(yearQ) || new Date().getFullYear();
    const [balance, types, mine, pending] = await Promise.all([
      vacationBalance(db, emp.id, year),
      db
        .select({ id: leaveTypes.id, name: leaveTypes.name, kind: leaveTypes.kind, needsApproval: leaveTypes.needsApproval })
        .from(leaveTypes)
        .where(and(eq(leaveTypes.active, true), eq(leaveTypes.selfService, true)))
        .orderBy(asc(leaveTypes.sequence)),
      db
        .select({
          id: leaves.id,
          name: leaves.name,
          typeId: leaves.typeId,
          typeName: leaveTypes.name,
          kind: leaveTypes.kind,
          dateFrom: leaves.dateFrom,
          dateTo: leaves.dateTo,
          dayPart: leaves.dayPart,
          days: leaves.days,
          state: leaves.state,
          rejectReason: leaves.rejectReason,
          certificateRequired: leaves.certificateRequired,
          certificateReceived: leaves.certificateReceived,
        })
        .from(leaves)
        .innerJoin(leaveTypes, eq(leaveTypes.id, leaves.typeId))
        .where(and(eq(leaves.employeeId, emp.id), eq(leaves.active, true), gte(leaves.dateTo, `${year - 1}-12-01`)))
        .orderBy(desc(leaves.dateFrom))
        .limit(60),
      this.pendingFor(user, true),
    ]);
    return {
      employee: emp,
      balance,
      types,
      leaves: mine.map((l) => ({ ...l, days: Number(l.days), cancellable: l.state === 'requested' || (l.state === 'approved' && l.dateFrom > today()) })),
      approvalsPending: pending as number,
    };
  }

  @Post('self')
  async request(@CurrentUser() user: UserContext, @Body() body: unknown) {
    const emp = await this.employeeOf(user);
    const r = REQUEST.safeParse(body);
    if (!r.success) throw new UserError('Bitte Art und Zeitraum angeben', 400);
    const [type] = await db.select().from(leaveTypes).where(eq(leaveTypes.id, r.data.typeId));
    if (!type || !type.active || !type.selfService) throw new UserError('Diese Abwesenheit trägt das Büro ein', 400, { typeId: 'Nicht selbst wählbar' });
    if (r.data.dateTo < r.data.dateFrom) throw new UserError('„Bis“ liegt vor „Von“', 400, { dateTo: 'Vor „Von“' });
    // Krankmeldungen höchstens ein paar Tage rückwirkend, Urlaub nicht rückwirkend
    const back = type.needsApproval ? 0 : 7;
    const earliest = new Date(Date.now() - back * 86_400_000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
    if (r.data.dateFrom < earliest) {
      throw new UserError(back ? 'Krankmeldungen bitte höchstens 7 Tage rückwirkend – sonst im Büro melden' : 'Anträge nur für heute oder später', 400, { dateFrom: 'Zu weit zurück' });
    }
    const rec = await this.records.create(getModel('leave')!, user, {
      employeeId: emp.id,
      typeId: type.id,
      dateFrom: r.data.dateFrom,
      dateTo: r.data.dateTo,
      dayPart: r.data.dayPart,
      note: r.data.note || undefined,
    });
    return {
      id: rec.id,
      state: rec.state,
      message: rec.state === 'approved' ? `${type.name} eingetragen` : `${type.name} beantragt – Sie bekommen Bescheid, sobald entschieden ist`,
    };
  }

  @Post('self/:id/cancel')
  @HttpCode(200)
  async cancel(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    const emp = await this.employeeOf(user);
    const [l] = await db.select().from(leaves).where(and(eq(leaves.id, id), eq(leaves.employeeId, emp.id)));
    if (!l) throw new UserError('Nicht gefunden', 404);
    if (!(l.state === 'requested' || (l.state === 'approved' && l.dateFrom > today()))) {
      throw new UserError('Laufende oder vergangene Abwesenheiten ändert das Büro', 409);
    }
    await this.records.runAction(getModel('leave')!, user, id, 'cancel', { reason: 'vom Mitarbeiter zurückgezogen' });
    return { message: 'Zurückgezogen' };
  }

  @Get('approvals')
  async approvals(@CurrentUser() user: UserContext) {
    const rows = (await this.pendingFor(user, false)) as (typeof leaves.$inferSelect & { employeeName: string; typeName: string; deductsVacation: boolean; standInFor: string | null })[];
    if (!rows.length) return [];
    // Resturlaub und gleichzeitig Abwesende für alle offenen Anträge auf einmal (vorher zwei Abfragen je Antrag, bis zu 200)
    const idList = (ids: number[]) => `{${ids.join(',')}}`;
    // alle offenen Anträge zählen als genommen, auch die des Vorjahrs (sie mindern den Übertrag)
    const deducting = rows.filter((l) => l.deductsVacation).map((l) => l.id);
    const balances = deducting.length
      ? (
          await db.execute<{ id: number; remaining: string | null }>(sql`
            SELECT r.id, b.remaining FROM leaves r
            CROSS JOIN LATERAL leave_vacation_account(r.employee_id, extract(year FROM r.date_from)::int, kraken_local_day(now()), true, NULL) b
            WHERE r.id = ANY(${idList(deducting)}::int[])`)
        ).rows
      : [];
    // gleichzeitig abwesend (genehmigt oder beantragt) – hilft bei der Entscheidung
    const overlap = await db.execute<{ forId: number; name: string; type: string; state: string }>(sql`
      SELECT r.id AS "forId", o.name, o.type, o.state FROM leaves r
      CROSS JOIN LATERAL (
        SELECT e.full_name AS name, t.name AS type, l.state, row_number() OVER (ORDER BY e.full_name) AS n FROM leaves l
        JOIN employees e ON e.id = l.employee_id JOIN leave_types t ON t.id = l.type_id
        WHERE l.active AND l.state IN ('approved', 'requested') AND l.id <> r.id AND l.company_id IS NOT DISTINCT FROM r.company_id
          AND daterange(l.date_from, l.date_to, '[]') && daterange(r.date_from, r.date_to, '[]')
        ORDER BY e.full_name LIMIT 20) o
      WHERE r.id = ANY(${idList(rows.map((l) => l.id))}::int[])
      ORDER BY r.id, o.n`);
    return rows.map((l) => {
      const balance = balances.find((b) => b.id === l.id);
      return {
        id: l.id,
        name: l.name,
        employeeName: l.employeeName,
        typeName: l.typeName,
        dateFrom: l.dateFrom,
        dateTo: l.dateTo,
        dayPart: l.dayPart,
        days: Number(l.days),
        note: l.note,
        requestedAt: l.createdAt,
        remainingAfter: balance ? Number(balance.remaining ?? 0) : null,
        alsoAbsent: overlap.rows.filter((o) => o.forId === l.id).map(({ forId: _f, ...o }) => o),
        standInFor: l.standInFor ?? null,
      };
    });
  }

  @Post('approvals/:id')
  @HttpCode(200)
  async decide(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    const r = DECISION.safeParse(body);
    if (!r.success) throw new UserError('Entscheidung fehlt', 400);
    const [l] = await db.select().from(leaves).where(eq(leaves.id, id));
    if (!l || !user.companyIds.includes(l.companyId ?? user.companyId)) throw new UserError('Nicht gefunden', 404);
    if (!(await mayDecide(db, user, l))) throw new ForbiddenException('Über diesen Antrag entscheidet jemand anderes');
    if (r.data.decision === 'reject' && !r.data.reason) throw new UserError('Bitte einen Grund angeben', 400, { reason: 'Pflicht bei Ablehnung' });
    const res = await this.records.runAction(getModel('leave')!, user, id, r.data.decision, r.data.decision === 'reject' ? { reason: r.data.reason } : {});
    return { message: res.message };
  }

  /** offene Anträge, über die diese Person entscheidet (count = nur Anzahl) */
  private async pendingFor(user: UserContext, count: boolean) {
    const all = user.permissions.has('*') || user.permissions.has('leave.approve');
    // auch Anträge, deren Genehmiger heute abwesend ist und die diese Person vertritt
    const mine = or(eq(leaves.approverId, user.id), sql`kraken_stand_in(${leaves.approverId}) = ${user.id}`, all ? isNull(leaves.approverId) : sql`false`);
    const where = and(eq(leaves.state, 'requested'), eq(leaves.active, true), inArray(leaves.companyId, user.companyIds), all ? undefined : mine);
    if (count) return db.$count(leaves, where);
    return db
      .select({
        ...leaveColumns(),
        employeeName: employees.fullName,
        typeName: leaveTypes.name,
        deductsVacation: leaveTypes.deductsVacation,
        standInFor: sql<string | null>`CASE WHEN ${leaves.approverId} IS NOT NULL AND ${leaves.approverId} <> ${user.id} AND kraken_stand_in(${leaves.approverId}) = ${user.id}
          THEN (SELECT name FROM users WHERE id = ${leaves.approverId}) END`,
      })
      .from(leaves)
      .innerJoin(employees, eq(employees.id, leaves.employeeId))
      .innerJoin(leaveTypes, eq(leaveTypes.id, leaves.typeId))
      .where(where)
      .orderBy(asc(leaves.dateFrom))
      .limit(100);
  }

  private async employeeOf(user: UserContext) {
    if (!user.permissions.has('*') && !user.permissions.has('leave.self')) throw new ForbiddenException('Keine Berechtigung');
    const [emp] = await db.select({ id: employees.id, name: employees.fullName }).from(employees).where(eq(employees.userId, user.id)).limit(1);
    if (!emp) throw new UserError('Ihr Benutzer ist keinem Mitarbeiter zugeordnet (Mitarbeiter › Benutzerkonto)', 400);
    return emp;
  }
}

function leaveColumns() {
  return {
    id: leaves.id,
    name: leaves.name,
    employeeId: leaves.employeeId,
    typeId: leaves.typeId,
    dateFrom: leaves.dateFrom,
    dateTo: leaves.dateTo,
    dayPart: leaves.dayPart,
    days: leaves.days,
    state: leaves.state,
    note: leaves.note,
    companyId: leaves.companyId,
    createdAt: leaves.createdAt,
  };
}
