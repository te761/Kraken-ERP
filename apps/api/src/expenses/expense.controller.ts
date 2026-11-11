/**
 * Spesen in der App („Meine Spesen“, „Spesen prüfen“):
 *  - GET  /api/expenses/self                 eigene Einträge, Sätze, Summe des Monats
 *  - POST /api/expenses/self                 eintragen und einreichen (Beleg-Fotos gleich mitschicken)
 *  - POST /api/expenses/self/:id             Entwurf ändern (dann wieder einreichen)
 *  - POST /api/expenses/self/:id/attachments Beleg zu einem eigenen Entwurf nachreichen
 *  - POST /api/expenses/self/:id/submit      einreichen
 *  - POST /api/expenses/self/:id/withdraw    zurückziehen (zur Prüfung oder abgelehnt)
 *  - DELETE /api/expenses/self/:id           Entwurf löschen
 *  - GET  /api/expenses/approvals            Spesen, die ich prüfe (als Projektleitung/Vorgesetzte oder mit Recht expense.approve)
 *  - POST /api/expenses/approvals/:id        { decision: 'approve' | 'reject', reason? }
 *  - GET  /api/expenses/statement?month=JJJJ-MM[&employeeId=]  Spesenabrechnung als PDF (eigene; fremde mit Recht expense.read)
 *  - GET  /api/expenses/files/:id            Beleg ansehen (eigene oder zu prüfende)
 * Wer prüft, braucht kein Leserecht auf alle Spesen – sie/er sieht nur, was zugeordnet ist.
 */
import { Body, Controller, Delete, ForbiddenException, Get, HttpCode, Param, ParseIntPipe, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { and, asc, desc, eq, gte, inArray, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { ModuleOn } from '../core/modules';
import { RecordsService } from '../core/records.service';
import { getModel } from '../core/registry';
import { db } from '../db/client';
import { attachments, employees, expenseRates, expenses, projects } from '../db/schema';
import { mayDecideExpense } from '../models/expense';
import { buildExpenseStatement } from './statement';

const MAX_FILE = 15 * 1024 * 1024;
const FILE = z.object({ name: z.string().trim().min(1).max(255), mimeType: z.string().max(100), data: z.string().min(1) });
const ENTRY = z.object({
  kind: z.enum(['meal', 'tariff', 'mileage', 'receipt']),
  day: z.iso.date(),
  projectId: z.number().int().nullish(),
  description: z.string().trim().max(300).nullish(),
  trip: z.enum(['day', 'arrival', 'departure', 'full']).nullish(),
  timeFrom: z.string().max(5).nullish(),
  timeTo: z.string().max(5).nullish(),
  breakfast: z.boolean().optional(),
  lunch: z.boolean().optional(),
  dinner: z.boolean().optional(),
  rateId: z.number().int().nullish(),
  quantity: z.number().positive().nullish(),
  fromPlace: z.string().trim().max(100).nullish(),
  toPlace: z.string().trim().max(100).nullish(),
  category: z.enum(['fuel', 'parking', 'material', 'purchase', 'other']).nullish(),
  merchant: z.string().trim().max(100).nullish(),
  receiptAmount: z.number().positive().nullish(),
  files: z.array(FILE).max(5).optional(),
  submit: z.boolean().default(true),
});
const DECISION = z.object({ decision: z.enum(['approve', 'reject']), reason: z.string().trim().max(500).optional() });

const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });

@ModuleOn('expenses')
@Controller('expenses')
export class ExpenseController {
  constructor(private readonly records: RecordsService) {}

  @Get('self')
  async self(@CurrentUser() user: UserContext) {
    const emp = await this.employeeOf(user);
    const from = new Date(Date.now() - 100 * 86_400_000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
    const [mine, rates, pending] = await Promise.all([
      db
        .select({
          id: expenses.id, name: expenses.name, kind: expenses.kind, day: expenses.day, state: expenses.state, amount: expenses.amount,
          projectName: projects.name, rejectReason: expenses.rejectReason, trip: expenses.trip, category: expenses.category,
          projectId: expenses.projectId, timeFrom: expenses.timeFrom, timeTo: expenses.timeTo, breakfast: expenses.breakfast, lunch: expenses.lunch,
          dinner: expenses.dinner, rateId: expenses.rateId, quantity: expenses.quantity, fromPlace: expenses.fromPlace, toPlace: expenses.toPlace,
          merchant: expenses.merchant, receiptAmount: expenses.receiptAmount, description: expenses.description, hours: expenses.hours,
          exported: sql<boolean>`${expenses.exportedIn} IS NOT NULL`,
          files: sql<number>`(SELECT count(*)::int FROM attachments a WHERE a.model = 'expense' AND a.record_id = ${expenses.id})`,
          approverName: sql<string | null>`(SELECT name FROM users WHERE id = ${expenses.approverId})`,
        })
        .from(expenses)
        .leftJoin(projects, eq(projects.id, expenses.projectId))
        .where(and(eq(expenses.employeeId, emp.id), eq(expenses.active, true), or(gte(expenses.day, from), inArray(expenses.state, ['draft', 'submitted', 'rejected']))))
        .orderBy(desc(expenses.day), desc(expenses.id))
        .limit(150),
      db.select().from(expenseRates).where(eq(expenseRates.active, true)).orderBy(asc(expenseRates.sequence), desc(expenseRates.validFrom)),
      this.pendingFor(user, true),
    ]);
    const now = today();
    const current = (code: string) => rates.find((r) => r.code === code && r.validFrom <= now && (r.companyId === null || r.companyId === user.companyId));
    const month = now.slice(0, 7);
    const sumOf = (states: string[]) => mine.filter((e) => String(e.day).slice(0, 7) === month && states.includes(e.state)).reduce((n, e) => n + Number(e.amount), 0);
    return {
      employee: emp,
      entries: mine.map((e) => ({
        ...e,
        amount: Number(e.amount),
        quantity: e.quantity === null ? null : Number(e.quantity),
        receiptAmount: e.receiptAmount === null ? null : Number(e.receiptAmount),
        hours: e.hours === null ? null : Number(e.hours),
      })),
      tariffs: rates
        .filter((r) => r.kind === 'tariff' && r.validFrom <= now && (r.companyId === null || r.companyId === user.companyId))
        .map((r) => ({ id: r.id, name: r.name, amount: Number(r.amount) })),
      rates: {
        meal8h: Number(current('meal_8h')?.amount ?? 0),
        meal24h: Number(current('meal_24h')?.amount ?? 0),
        mealTravel: Number(current('meal_travel')?.amount ?? 0),
        mileage: Number(current('mileage_car')?.amount ?? 0),
      },
      month: { approved: sumOf(['approved']), open: sumOf(['draft', 'submitted']) },
      approvalsPending: pending as number,
    };
  }

  @Post('self')
  async create(@CurrentUser() user: UserContext, @Body() body: unknown) {
    const emp = await this.employeeOf(user);
    const r = ENTRY.safeParse(body);
    if (!r.success) throw new UserError('Bitte die Angaben vervollständigen', 400);
    const { files, submit, ...values } = r.data;
    const data = (files ?? []).map((f) => ({ name: f.name, mimeType: f.mimeType || 'application/octet-stream', data: Buffer.from(f.data, 'base64') }));
    if (data.some((f) => f.data.length > MAX_FILE)) throw new UserError(`Datei zu groß (höchstens ${MAX_FILE / 1024 / 1024} MB)`, 413);
    const def = getModel('expense')!;
    const rec = await this.records.create(def, user, { ...values, employeeId: emp.id });
    const id = rec.id as number;
    try {
      for (const f of data) await this.records.addAttachment(def, user, id, f);
      if (submit) await this.records.runAction(def, user, id, 'submit', {});
    } catch (err) {
      // Entwurf nicht halbfertig liegen lassen, wenn das Einreichen scheitert (z. B. Beleg fehlt)
      await db.delete(attachments).where(and(eq(attachments.model, 'expense'), eq(attachments.recordId, id)));
      await db.delete(expenses).where(and(eq(expenses.id, id), eq(expenses.state, 'draft')));
      throw err;
    }
    const [row] = await db.select({ name: expenses.name, amount: expenses.amount, state: expenses.state }).from(expenses).where(eq(expenses.id, id));
    return {
      id,
      state: row.state,
      amount: Number(row.amount),
      message: row.state === 'submitted' ? `${row.name} eingereicht – ${euro(Number(row.amount))}` : `${row.name} als Entwurf gespeichert – ${euro(Number(row.amount))}`,
    };
  }

  @Post('self/:id')
  @HttpCode(200)
  async update(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    const e = await this.own(user, id);
    if (e.state !== 'draft') throw new UserError('Nur Entwürfe lassen sich ändern – bitte erst zurückziehen', 409);
    const r = ENTRY.omit({ files: true, submit: true }).safeParse(body);
    if (!r.success) throw new UserError('Bitte die Angaben vervollständigen', 400);
    await this.records.update(getModel('expense')!, user, id, r.data);
    return { message: 'Gespeichert' };
  }

  @Post('self/:id/attachments')
  async attach(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    const e = await this.own(user, id);
    if (e.state !== 'draft') throw new UserError('Belege lassen sich nur im Entwurf ergänzen – bitte erst zurückziehen', 409);
    const f = FILE.parse(body);
    const data = Buffer.from(f.data, 'base64');
    if (data.length > MAX_FILE) throw new UserError(`Datei zu groß (höchstens ${MAX_FILE / 1024 / 1024} MB)`, 413);
    return { id: await this.records.addAttachment(getModel('expense')!, user, id, { name: f.name, mimeType: f.mimeType || 'application/octet-stream', data }) };
  }

  @Post('self/:id/submit')
  @HttpCode(200)
  async submit(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    await this.own(user, id);
    return { message: (await this.records.runAction(getModel('expense')!, user, id, 'submit', {})).message };
  }

  @Post('self/:id/withdraw')
  @HttpCode(200)
  async withdraw(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    const e = await this.own(user, id);
    if (e.exportedIn) throw new UserError('Schon an die Lohnabrechnung übergeben – bitte im Büro melden', 409);
    return { message: (await this.records.runAction(getModel('expense')!, user, id, 'withdraw', {})).message };
  }

  @Delete('self/:id')
  @HttpCode(200)
  async remove(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    const e = await this.own(user, id);
    if (e.state !== 'draft') throw new UserError('Nur Entwürfe lassen sich löschen – eingereichte bitte zurückziehen oder im Büro stornieren', 409);
    await db.delete(attachments).where(and(eq(attachments.model, 'expense'), eq(attachments.recordId, id)));
    await db.delete(expenses).where(eq(expenses.id, id));
    return { message: 'Gelöscht' };
  }

  @Get('approvals')
  async approvals(@CurrentUser() user: UserContext) {
    const rows = (await this.pendingFor(user, false)) as {
      id: number; name: string; employeeId: number; employeeName: string; projectName: string | null; kind: string; day: string; amount: string;
      description: string | null; trip: string | null; hours: string | null; category: string | null; merchant: string | null; quantity: string | null;
      fromPlace: string | null; toPlace: string | null; timeFrom: string | null; timeTo: string | null; breakfast: boolean; lunch: boolean; dinner: boolean;
      receiptAmount: string | null; createdAt: Date; standInFor: string | null;
    }[];
    const out = [];
    for (const e of rows) {
      const files = await db
        .select({ id: attachments.id, name: attachments.name, mimeType: attachments.mimeType })
        .from(attachments)
        .where(and(eq(attachments.model, 'expense'), eq(attachments.recordId, e.id)));
      // am selben Tag weitere Spesen derselben Person (Hilfe bei der Entscheidung)
      const same = await db.execute(sql`
        SELECT name, state, amount::float AS amount FROM expenses
        WHERE employee_id = ${e.employeeId} AND day = ${e.day}::date AND id <> ${e.id} AND active AND state IN ('submitted', 'approved') ORDER BY id`);
      out.push({ ...e, amount: Number(e.amount), hours: e.hours ? Number(e.hours) : null, quantity: e.quantity ? Number(e.quantity) : null, files, sameDay: same.rows });
    }
    return out;
  }

  @Post('approvals/:id')
  @HttpCode(200)
  async decide(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    const r = DECISION.safeParse(body);
    if (!r.success) throw new UserError('Entscheidung fehlt', 400);
    const [e] = await db.select().from(expenses).where(eq(expenses.id, id));
    if (!e || !user.companyIds.includes(e.companyId ?? user.companyId)) throw new UserError('Nicht gefunden', 404);
    if (!(await mayDecideExpense(db, user, e))) throw new ForbiddenException('Diese Spesen prüft jemand anderes');
    if (r.data.decision === 'reject' && !r.data.reason) throw new UserError('Bitte einen Grund angeben', 400, { reason: 'Pflicht bei Ablehnung' });
    const res = await this.records.runAction(getModel('expense')!, user, id, r.data.decision, r.data.decision === 'reject' ? { reason: r.data.reason } : {});
    return { message: res.message };
  }

  @Get('statement')
  async statement(@CurrentUser() user: UserContext, @Query('month') monthQ: string, @Query('employeeId') employeeQ: string | undefined, @Res() res: Response) {
    if (!/^\d{4}-(0[1-9]|1[0-2])/.test(String(monthQ ?? ''))) throw new UserError('Monat fehlt (JJJJ-MM)', 400);
    const month = `${String(monthQ).slice(0, 7)}-01`;
    let employeeId: number;
    if (employeeQ) {
      employeeId = Number(employeeQ);
      const [own] = await db.select({ id: employees.id, company: employees.companyId }).from(employees).where(eq(employees.id, employeeId));
      if (!own || !(own.company === null || user.companyIds.includes(own.company))) throw new UserError('Nicht gefunden', 404);
      const mine = (await db.select({ id: employees.id }).from(employees).where(and(eq(employees.id, employeeId), eq(employees.userId, user.id)))).length > 0;
      if (!mine && !user.permissions.has('*') && !user.permissions.has('expense.read')) throw new ForbiddenException('Keine Berechtigung');
    } else employeeId = (await this.employeeOf(user)).id;
    const { data, name } = await buildExpenseStatement(db, employeeId, month);
    const file = `Spesenabrechnung_${month.slice(0, 7)}_${name.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '')}.pdf`;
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

  @Get('files/:id')
  async file(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Res() res: Response) {
    const [a] = await db.select().from(attachments).where(and(eq(attachments.id, id), eq(attachments.model, 'expense')));
    if (!a) throw new UserError('Datei nicht gefunden', 404);
    const [e] = await db.select().from(expenses).where(eq(expenses.id, a.recordId));
    if (!e) throw new UserError('Datei nicht gefunden', 404);
    const [mine] = await db.select({ id: employees.id }).from(employees).where(and(eq(employees.userId, user.id), eq(employees.id, e.employeeId)));
    const allowed = mine || user.permissions.has('*') || user.permissions.has('expense.read') || (await mayDecideExpense(db, user, e));
    if (!allowed || !user.companyIds.includes(e.companyId ?? user.companyId)) throw new ForbiddenException('Keine Berechtigung');
    const inline = /^image\/(png|jpeg|gif|webp)$|^application\/pdf$/.test(a.mimeType);
    const ascii = a.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    res
      .status(200)
      .set({
        'content-type': inline ? a.mimeType : 'application/octet-stream',
        'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(a.name)}`,
        'cache-control': 'private, max-age=3600',
        'x-content-type-options': 'nosniff',
      })
      .send(a.data);
  }

  /** zu prüfende Spesen dieser Person (count = nur Anzahl) */
  private async pendingFor(user: UserContext, count: boolean) {
    const all = user.permissions.has('*') || user.permissions.has('expense.approve');
    const mine = or(eq(expenses.approverId, user.id), sql`kraken_stand_in(${expenses.approverId}) = ${user.id}`, all ? isNull(expenses.approverId) : sql`false`);
    const where = and(eq(expenses.state, 'submitted'), eq(expenses.active, true), inArray(expenses.companyId, user.companyIds), all ? undefined : mine);
    if (count) return db.$count(expenses, where);
    return db
      .select({
        id: expenses.id, name: expenses.name, employeeId: expenses.employeeId, employeeName: employees.fullName, projectName: projects.name,
        kind: expenses.kind, day: expenses.day, amount: expenses.amount, description: expenses.description, trip: expenses.trip, hours: expenses.hours,
        category: expenses.category, merchant: expenses.merchant, quantity: expenses.quantity, fromPlace: expenses.fromPlace, toPlace: expenses.toPlace,
        timeFrom: expenses.timeFrom, timeTo: expenses.timeTo, breakfast: expenses.breakfast, lunch: expenses.lunch, dinner: expenses.dinner,
        receiptAmount: expenses.receiptAmount, createdAt: expenses.createdAt,
        standInFor: sql<string | null>`CASE WHEN ${expenses.approverId} IS NOT NULL AND ${expenses.approverId} <> ${user.id} AND kraken_stand_in(${expenses.approverId}) = ${user.id}
          THEN (SELECT name FROM users WHERE id = ${expenses.approverId}) END`,
      })
      .from(expenses)
      .innerJoin(employees, eq(employees.id, expenses.employeeId))
      .leftJoin(projects, eq(projects.id, expenses.projectId))
      .where(where)
      .orderBy(asc(expenses.day), asc(expenses.id))
      .limit(200);
  }

  private async own(user: UserContext, id: number) {
    const emp = await this.employeeOf(user);
    const [e] = await db.select().from(expenses).where(and(eq(expenses.id, id), eq(expenses.employeeId, emp.id)));
    if (!e) throw new UserError('Nicht gefunden', 404);
    return e;
  }

  private async employeeOf(user: UserContext) {
    if (!user.permissions.has('*') && !user.permissions.has('expense.self')) throw new ForbiddenException('Keine Berechtigung');
    const [emp] = await db.select({ id: employees.id, name: employees.fullName }).from(employees).where(eq(employees.userId, user.id)).limit(1);
    if (!emp) throw new UserError('Ihr Benutzer ist keinem Mitarbeiter zugeordnet (Mitarbeiter › Benutzerkonto)', 400);
    return emp;
  }
}

const euro = (n: number) => `${n.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;
