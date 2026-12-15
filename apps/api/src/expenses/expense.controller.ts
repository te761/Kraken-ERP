/**
 * Spesen in der App („Meine Spesen“, „Spesen prüfen“):
 *  - GET  /api/expenses/self                 eigene Einträge, Sätze, Summe des Monats
 *  - POST /api/expenses/self                 eintragen und einreichen (Beleg-Fotos gleich mitschicken)
 *  - POST /api/expenses/self/:id             Entwurf ändern (dann wieder einreichen)
 *  - POST /api/expenses/self/:id/attachments Beleg zu einem eigenen Entwurf nachreichen
 *  - POST /api/expenses/self/:id/submit      einreichen
 *  - POST /api/expenses/self/:id/withdraw    zurückziehen (zur Prüfung oder abgelehnt)
 *  - DELETE /api/expenses/self/:id           Entwurf löschen
 *  - POST /api/expenses/trips                Dienstreise anlegen: Verpflegung je Tag, Übernachtung (Beleg, Pauschale, von der Firma gebucht) als Entwürfe
 *  - POST /api/expenses/trips/:id/submit     alle Entwürfe der Reise einreichen (Belege müssen dabei sein)
 *  - POST /api/expenses/trips/:id/withdraw   alle eingereichten/abgelehnten Einträge der Reise zurückziehen
 *  - DELETE /api/expenses/trips/:id          Reise mit lauter Entwürfen löschen
 *  - POST /api/expenses/approvals/trip/:id   { decision, reason? } – alle zu prüfenden Einträge der Reise auf einmal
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
import { attachments, employees, expenseAdvances, expenseCountries, expenseRates, expenseTrips, expenses, projects } from '../db/schema';
import { attachmentData, attachmentInfo } from '../core/files';
import { mayDecideExpense } from '../models/expense';
import { buildExpenseStatement } from './statement';

const MAX_FILE = 15 * 1024 * 1024;
const FILE = z.object({ name: z.string().trim().min(1).max(255), mimeType: z.string().max(100), data: z.string().min(1) });
const ENTRY = z.object({
  kind: z.enum(['meal', 'tariff', 'mileage', 'receipt', 'lodging', 'lodging_flat']),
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
  category: z.enum(['fuel', 'parking', 'material', 'purchase', 'train', 'flight', 'taxi', 'rental', 'other']).nullish(),
  paidBy: z.enum(['employee', 'company']).optional(),
  tripId: z.number().int().nullish(),
  countryId: z.number().int().nullish(),
  merchant: z.string().trim().max(100).nullish(),
  receiptAmount: z.number().positive().nullish(),
  files: z.array(FILE).max(5).optional(),
  submit: z.boolean().default(true),
});
const TRIP = z.object({
  name: z.string().trim().min(1).max(160),
  destination: z.string().trim().max(100).nullish(),
  startDay: z.iso.date(),
  endDay: z.iso.date(),
  projectId: z.number().int().nullish(),
  /** Reiseziel im Ausland (Satz aus den Auslandssätzen); leer = Inland */
  countryId: z.number().int().nullish(),
  /** geplante Reise (Vorschuss beantragt) jetzt abrechnen */
  tripId: z.number().int().optional(),
  /** eintägig: Abfahrt und Rückkehr (mehr als 8 Stunden) */
  timeFrom: z.string().max(5).nullish(),
  timeTo: z.string().max(5).nullish(),
  /** Übernachtung: keine / Hotelrechnung (Betrag für alle Nächte) / Pauschale / von der Firma gebucht */
  lodging: z
    .object({
      mode: z.enum(['none', 'receipt', 'flat', 'company']),
      amount: z.number().positive().max(50000).nullish(),
      hotel: z.string().trim().max(100).nullish(),
      breakfastIncluded: z.boolean().optional(),
    })
    .default({ mode: 'none' }),
  /** gestellte Mahlzeiten je Tag (kürzen die Verpflegungspauschale) */
  provided: z.array(z.object({ day: z.iso.date(), breakfast: z.boolean().optional(), lunch: z.boolean().optional(), dinner: z.boolean().optional() })).max(62).default([]),
  files: z.array(FILE).max(5).optional(),
});
const ADVANCE = z.object({
  name: z.string().trim().min(1).max(160),
  destination: z.string().trim().max(100).nullish(),
  startDay: z.iso.date(),
  endDay: z.iso.date(),
  projectId: z.number().int().nullish(),
  countryId: z.number().int().nullish(),
  amount: z.number().min(1).max(10000),
  reason: z.string().trim().max(300).nullish(),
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
    const [mine, rates, pending, trips, countries] = await Promise.all([
      db
        .select({
          id: expenses.id, name: expenses.name, kind: expenses.kind, day: expenses.day, state: expenses.state, amount: expenses.amount,
          projectName: projects.name, rejectReason: expenses.rejectReason, trip: expenses.trip, category: expenses.category,
          projectId: expenses.projectId, tripId: expenses.tripId, countryId: expenses.countryId, countryName: sql<string | null>`(SELECT name FROM expense_countries WHERE id = ${expenses.countryId})`, paidBy: expenses.paidBy, timeFrom: expenses.timeFrom, timeTo: expenses.timeTo, breakfast: expenses.breakfast, lunch: expenses.lunch,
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
      db
        .select({ id: expenseTrips.id, name: expenseTrips.name, destination: expenseTrips.destination, startDay: expenseTrips.startDay, endDay: expenseTrips.endDay, projectName: projects.name, countryName: sql<string | null>`(SELECT name FROM expense_countries WHERE id = ${expenseTrips.countryId})`,
          planned: expenseTrips.planned, countryId: expenseTrips.countryId, projectId: expenseTrips.projectId,
          advanceId: sql<number | null>`(SELECT a.id FROM expense_advances a WHERE a.trip_id = ${expenseTrips.id} AND a.active AND a.state IN ('requested', 'approved') LIMIT 1)`,
          advanceAmount: sql<string | null>`(SELECT a.amount FROM expense_advances a WHERE a.trip_id = ${expenseTrips.id} AND a.active AND a.state IN ('requested', 'approved') LIMIT 1)`,
          advanceState: sql<string | null>`(SELECT a.state FROM expense_advances a WHERE a.trip_id = ${expenseTrips.id} AND a.active AND a.state IN ('requested', 'approved') LIMIT 1)`,
          advancePaid: sql<boolean | null>`(SELECT a.exported_in IS NOT NULL FROM expense_advances a WHERE a.trip_id = ${expenseTrips.id} AND a.active AND a.state IN ('requested', 'approved') LIMIT 1)`,
          advanceSettled: sql<boolean | null>`(SELECT a.settled_in IS NOT NULL FROM expense_advances a WHERE a.trip_id = ${expenseTrips.id} AND a.active AND a.state IN ('requested', 'approved') LIMIT 1)`,
        })
        .from(expenseTrips)
        .leftJoin(projects, eq(projects.id, expenseTrips.projectId))
        .where(and(eq(expenseTrips.employeeId, emp.id), eq(expenseTrips.active, true), gte(expenseTrips.endDay, from)))
        .orderBy(desc(expenseTrips.startDay), desc(expenseTrips.id))
        .limit(50),
      db
        .select({ id: expenseCountries.id, name: expenseCountries.name, meal24h: expenseCountries.meal24h, meal8h: expenseCountries.meal8h, lodging: expenseCountries.lodging })
        .from(expenseCountries)
        .where(and(eq(expenseCountries.active, true), sql`${expenseCountries.validFrom} = (SELECT max(valid_from) FROM expense_countries x WHERE x.name = ${expenseCountries.name} AND x.active AND x.valid_from <= current_date)`))
        .orderBy(asc(expenseCountries.name)),
    ]);
    const now = today();
    const current = (code: string) => rates.find((r) => r.code === code && r.validFrom <= now && (r.companyId === null || r.companyId === user.companyId));
    const month = now.slice(0, 7);
    const sumOf = (states: string[]) => mine.filter((e) => String(e.day).slice(0, 7) === month && states.includes(e.state)).reduce((n, e) => n + Number(e.amount), 0);
    return {
      employee: emp,
      trips: trips.map((t) => ({ ...t, advanceAmount: t.advanceAmount === null ? null : Number(t.advanceAmount) })),
      countries: countries.map((c) => ({ id: c.id, name: c.name, meal24h: Number(c.meal24h), meal8h: Number(c.meal8h), lodging: Number(c.lodging) })),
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
      approvalsPending: (pending as number) + ((await this.pendingAdvances(user, true)) as number),
    };
  }

  @Post('self')
  async create(@CurrentUser() user: UserContext, @Body() body: unknown) {
    const emp = await this.employeeOf(user);
    const r = ENTRY.safeParse(body);
    if (!r.success) throw new UserError('Bitte die Angaben vervollständigen', 400);
    const { files, submit, ...values } = r.data;
    if (values.tripId) await this.ownTrip(user, values.tripId);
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

  /** Dienstreise: Verpflegung je Tag (An-/Abreise 14 €, ganze Tage 28 €), Übernachtung – alles als Entwurf, damit Belege ergänzt werden können */
  @Post('trips')
  async createTrip(@CurrentUser() user: UserContext, @Body() body: unknown) {
    const emp = await this.employeeOf(user);
    const r = TRIP.safeParse(body);
    if (!r.success) throw new UserError('Bitte die Angaben vervollständigen', 400);
    const t = r.data;
    const days = Math.round((Date.parse(t.endDay) - Date.parse(t.startDay)) / 86_400_000) + 1;
    if (days < 1) throw new UserError('Das Ende liegt vor dem Beginn', 400, { endDay: 'Vor dem Beginn' });
    if (days > 60) throw new UserError('Eine Reise darf höchstens 60 Tage dauern', 400, { endDay: 'Zu lang' });
    if (t.endDay > today()) throw new UserError('Die Reise ist noch nicht zu Ende – bitte nach der Rückkehr erfassen', 400, { endDay: 'In der Zukunft' });
    // zwei Kalendertage ohne Übernachtung (Rückkehr nach Mitternacht): eine Pauschale, Zeiten zählen zusammen (EStG § 9 Abs. 4a S. 3 Nr. 3)
    const overnight = days === 2 && t.lodging.mode === 'none';
    if (overnight && (!t.timeFrom || !t.timeTo)) {
      throw new UserError('Ohne Übernachtung bitte Abfahrt und Rückkehr angeben (Rückkehr am Folgetag)', 400, { timeTo: 'Uhrzeit fehlt' });
    }
    const nights = overnight ? 0 : days - 1;
    if (t.lodging.mode !== 'none' && nights === 0) throw new UserError('Bei einer eintägigen Reise gibt es keine Übernachtung', 400, { lodging: 'Keine Nacht' });
    if (t.lodging.mode === 'receipt' && !t.lodging.amount) throw new UserError('Bitte den Betrag der Hotelrechnung angeben', 400, { lodging: 'Betrag fehlt' });
    const files = (t.files ?? []).map((f) => ({ name: f.name, mimeType: f.mimeType || 'application/octet-stream', data: Buffer.from(f.data, 'base64') }));
    if (files.some((f) => f.data.length > MAX_FILE)) throw new UserError(`Datei zu groß (höchstens ${MAX_FILE / 1024 / 1024} MB)`, 413);
    const def = getModel('expense')!;
    let trip: { id: number };
    if (t.tripId) {
      const planned = await this.ownTrip(user, t.tripId);
      if (!planned.planned) throw new UserError('Diese Reise ist schon abgerechnet', 409);
      const [adv] = await db.select().from(expenseAdvances).where(and(eq(expenseAdvances.tripId, planned.id), eq(expenseAdvances.active, true), inArray(expenseAdvances.state, ['requested'])));
      if (adv) throw new UserError('Der Vorschuss ist noch nicht entschieden – bitte warten oder ihn zurückziehen', 409);
      await db
        .update(expenseTrips)
        .set({ name: t.name, destination: t.destination ?? null, startDay: t.startDay, endDay: t.endDay, projectId: t.projectId ?? null, countryId: t.countryId ?? null, planned: false, updatedBy: user.id, updatedAt: new Date() })
        .where(eq(expenseTrips.id, planned.id));
      trip = { id: planned.id };
    } else {
      [trip] = await db
        .insert(expenseTrips)
        .values({ employeeId: emp.id, name: t.name, destination: t.destination ?? null, startDay: t.startDay, endDay: t.endDay, projectId: t.projectId ?? null, countryId: t.countryId ?? null, companyId: user.companyId, createdBy: user.id, updatedBy: user.id })
        .returning({ id: expenseTrips.id });
    }
    const made: number[] = [];
    const add = async (values: Record<string, unknown> & { kind: string }) => {
      const rec = await this.records.create(def, user, { ...values, employeeId: emp.id, tripId: trip.id, projectId: t.projectId ?? null, ...(values.kind === 'meal' || values.kind === 'lodging_flat' ? { countryId: t.countryId ?? null } : {}) });
      made.push(rec.id as number);
      return rec.id as number;
    };
    try {
      const addDays = (d: string, n: number) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);
      for (let i = 0; i < (overnight ? 1 : days); i++) {
        const day = addDays(t.startDay, i);
        const given = t.provided.find((p) => p.day === day);
        // Frühstück im Hotelpreis: ab dem zweiten Tag gestellt
        const breakfast = !!given?.breakfast || (i > 0 && t.lodging.mode !== 'none' && !!t.lodging.breakfastIncluded);
        const base = { kind: 'meal', day, breakfast, lunch: !!given?.lunch, dinner: !!given?.dinner };
        if (days === 1 || overnight) await add({ ...base, trip: 'day', timeFrom: t.timeFrom, timeTo: t.timeTo });
        else await add({ ...base, trip: i === 0 ? 'arrival' : i === days - 1 ? 'departure' : 'full' });
      }
      if (t.lodging.mode === 'receipt') {
        const id = await add({ kind: 'lodging', day: t.startDay, quantity: nights, paidBy: 'employee', receiptAmount: t.lodging.amount, merchant: t.lodging.hotel ?? null });
        for (const f of files) await this.records.addAttachment(def, user, id, f);
      } else if (t.lodging.mode === 'flat') await add({ kind: 'lodging_flat', day: t.startDay, quantity: nights });
      else if (t.lodging.mode === 'company') {
        const id = await add({ kind: 'lodging', day: t.startDay, quantity: nights, paidBy: 'company', receiptAmount: t.lodging.amount ?? null, merchant: t.lodging.hotel ?? null });
        for (const f of files) await this.records.addAttachment(def, user, id, f);
      }
    } catch (err) {
      if (t.tripId) {
        // geplante Reise bleibt geplant, die angelegten Entwürfe verschwinden wieder
        await this.dropDrafts(trip.id);
        await db.update(expenseTrips).set({ planned: true }).where(eq(expenseTrips.id, trip.id));
      } else await this.dropTrip(trip.id);
      throw err;
    }
    const total = (await db.select({ n: sql<string>`coalesce(sum(amount), 0)` }).from(expenses).where(eq(expenses.tripId, trip.id)))[0].n;
    return { id: trip.id, entries: made.length, amount: Number(total), message: `Dienstreise „${t.name}“ angelegt – ${made.length} ${made.length === 1 ? 'Eintrag' : 'Einträge'}, ${euro(Number(total))}. Bitte Belege ergänzen und einreichen.` };
  }

  @Post('trips/:id/submit')
  @HttpCode(200)
  async submitTrip(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    await this.ownTrip(user, id);
    const drafts = await db.select().from(expenses).where(and(eq(expenses.tripId, id), eq(expenses.state, 'draft'), eq(expenses.active, true)));
    if (!drafts.length) throw new UserError('Es gibt nichts einzureichen', 409);
    // erst prüfen, damit nicht die Hälfte eingereicht ist
    for (const e of drafts) {
      if (e.kind !== 'receipt' && !(e.kind === 'lodging' && e.paidBy === 'employee')) continue;
      const n = await db.$count(attachments, and(eq(attachments.model, 'expense'), eq(attachments.recordId, e.id)));
      if (!n) throw new UserError(`Es fehlt noch der Beleg: ${e.name}`, 400);
    }
    const def = getModel('expense')!;
    for (const e of drafts) await this.records.runAction(def, user, e.id, 'submit', {});
    return { message: `${drafts.length} ${drafts.length === 1 ? 'Eintrag' : 'Einträge'} der Dienstreise eingereicht` };
  }

  @Post('trips/:id/withdraw')
  @HttpCode(200)
  async withdrawTrip(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    await this.ownTrip(user, id);
    const rows = await db.select().from(expenses).where(and(eq(expenses.tripId, id), inArray(expenses.state, ['submitted', 'rejected']), eq(expenses.active, true)));
    if (rows.some((e) => e.exportedIn)) throw new UserError('Teile der Reise sind schon an die Lohnabrechnung übergeben – bitte im Büro melden', 409);
    if (!rows.length) throw new UserError('Es gibt nichts zurückzuziehen', 409);
    const def = getModel('expense')!;
    for (const e of rows) await this.records.runAction(def, user, e.id, 'withdraw', {});
    return { message: 'Zurückgezogen – Sie können die Einträge ändern und neu einreichen' };
  }

  @Delete('trips/:id')
  @HttpCode(200)
  async deleteTrip(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    await this.ownTrip(user, id);
    const other = await db.$count(expenses, and(eq(expenses.tripId, id), eq(expenses.active, true), sql`${expenses.state} <> 'draft'`));
    if (other) throw new UserError('Nur Reisen mit lauter Entwürfen lassen sich löschen – eingereichte bitte erst zurückziehen', 409);
    const adv = await db.$count(expenseAdvances, and(eq(expenseAdvances.tripId, id), eq(expenseAdvances.active, true), inArray(expenseAdvances.state, ['requested', 'approved'])));
    if (adv) throw new UserError('Zu dieser Reise gibt es einen Vorschuss – bitte erst den Vorschuss zurückziehen', 409);
    await this.dropTrip(id);
    return { message: 'Dienstreise gelöscht' };
  }

  @Post('approvals/trip/:id')
  @HttpCode(200)
  async decideTrip(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    const r = DECISION.safeParse(body);
    if (!r.success) throw new UserError('Entscheidung fehlt', 400);
    if (r.data.decision === 'reject' && !r.data.reason) throw new UserError('Bitte einen Grund angeben', 400, { reason: 'Pflicht bei Ablehnung' });
    const rows = await db.select().from(expenses).where(and(eq(expenses.tripId, id), eq(expenses.state, 'submitted'), eq(expenses.active, true), inArray(expenses.companyId, user.companyIds)));
    if (!rows.length) throw new UserError('Nichts zu prüfen', 404);
    for (const e of rows) if (!(await mayDecideExpense(db, user, e))) throw new ForbiddenException('Diese Dienstreise prüft jemand anderes');
    const def = getModel('expense')!;
    for (const e of rows) await this.records.runAction(def, user, e.id, r.data.decision, r.data.decision === 'reject' ? { reason: r.data.reason } : {});
    return { message: `${rows.length} ${rows.length === 1 ? 'Eintrag' : 'Einträge'} ${r.data.decision === 'approve' ? 'genehmigt' : 'abgelehnt'}` };
  }

  private async ownTrip(user: UserContext, id: number) {
    const emp = await this.employeeOf(user);
    const [t] = await db.select().from(expenseTrips).where(and(eq(expenseTrips.id, id), eq(expenseTrips.employeeId, emp.id), eq(expenseTrips.active, true)));
    if (!t) throw new UserError('Nicht gefunden', 404);
    return t;
  }

  private async dropDrafts(id: number) {
    const ids = (await db.select({ id: expenses.id }).from(expenses).where(and(eq(expenses.tripId, id), eq(expenses.state, 'draft')))).map((x) => x.id);
    if (ids.length) {
      await db.delete(attachments).where(and(eq(attachments.model, 'expense'), inArray(attachments.recordId, ids)));
      await db.delete(expenses).where(inArray(expenses.id, ids));
    }
  }

  private async dropTrip(id: number) {
    const ids = (await db.select({ id: expenses.id }).from(expenses).where(and(eq(expenses.tripId, id), eq(expenses.state, 'draft')))).map((x) => x.id);
    if (ids.length) {
      await db.delete(attachments).where(and(eq(attachments.model, 'expense'), inArray(attachments.recordId, ids)));
      await db.delete(expenses).where(inArray(expenses.id, ids));
    }
    // Reisen mit (abgelehntem oder zurückgezogenem) Vorschuss bleiben als Beleg erhalten und werden nur ausgeblendet
    const kept = await db.$count(expenseAdvances, eq(expenseAdvances.tripId, id));
    if (kept) await db.update(expenseTrips).set({ active: false }).where(eq(expenseTrips.id, id));
    else await db.delete(expenseTrips).where(and(eq(expenseTrips.id, id), sql`NOT EXISTS (SELECT 1 FROM expenses WHERE trip_id = ${id})`));
  }

  /** Reisekostenvorschuss beantragen: legt die geplante Reise und den Vorschuss an */
  @Post('advances')
  async requestAdvance(@CurrentUser() user: UserContext, @Body() body: unknown) {
    const emp = await this.employeeOf(user);
    const r = ADVANCE.safeParse(body);
    if (!r.success) throw new UserError('Bitte die Angaben vervollständigen', 400);
    const a = r.data;
    const days = Math.round((Date.parse(a.endDay) - Date.parse(a.startDay)) / 86_400_000) + 1;
    if (days < 1) throw new UserError('Das Ende liegt vor dem Beginn', 400, { endDay: 'Vor dem Beginn' });
    if (days > 60) throw new UserError('Eine Reise darf höchstens 60 Tage dauern', 400, { endDay: 'Zu lang' });
    if (a.endDay < today()) throw new UserError('Ein Vorschuss ist nur vor oder während der Reise sinnvoll – bitte die Reise direkt abrechnen', 400, { endDay: 'In der Vergangenheit' });
    const [trip] = await db
      .insert(expenseTrips)
      .values({ employeeId: emp.id, name: a.name, destination: a.destination ?? null, startDay: a.startDay, endDay: a.endDay, projectId: a.projectId ?? null, countryId: a.countryId ?? null, planned: true, companyId: user.companyId, createdBy: user.id, updatedBy: user.id })
      .returning({ id: expenseTrips.id });
    try {
      const rec = await this.records.create(getModel('expense_advance')!, user, { employeeId: emp.id, tripId: trip.id, amount: a.amount, reason: a.reason ?? null });
      return { id: rec.id, message: `Vorschuss von ${euro(a.amount)} beantragt – nach der Genehmigung wird er mit der Lohnabrechnung ausgezahlt` };
    } catch (err) {
      await db.delete(expenseTrips).where(eq(expenseTrips.id, trip.id));
      throw err;
    }
  }

  @Post('advances/:id/cancel')
  @HttpCode(200)
  async cancelAdvance(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    const emp = await this.employeeOf(user);
    const [adv] = await db.select().from(expenseAdvances).where(and(eq(expenseAdvances.id, id), eq(expenseAdvances.employeeId, emp.id)));
    if (!adv) throw new UserError('Nicht gefunden', 404);
    if (adv.exportedIn) throw new UserError('Der Vorschuss ist schon ausgezahlt – bitte im Büro melden', 409);
    return { message: (await this.records.runAction(getModel('expense_advance')!, user, id, 'cancel', {})).message };
  }

  @Get('advance-approvals')
  async advanceApprovals(@CurrentUser() user: UserContext) {
    return this.pendingAdvances(user, false);
  }

  @Post('advance-approvals/:id')
  @HttpCode(200)
  async decideAdvance(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    const r = DECISION.safeParse(body);
    if (!r.success) throw new UserError('Entscheidung fehlt', 400);
    const [a] = await db.select().from(expenseAdvances).where(eq(expenseAdvances.id, id));
    if (!a || !user.companyIds.includes(a.companyId ?? user.companyId)) throw new UserError('Nicht gefunden', 404);
    if (!(await mayDecideExpense(db, user, a))) throw new ForbiddenException('Diesen Vorschuss prüft jemand anderes');
    if (r.data.decision === 'reject' && !r.data.reason) throw new UserError('Bitte einen Grund angeben', 400, { reason: 'Pflicht bei Ablehnung' });
    const res = await this.records.runAction(getModel('expense_advance')!, user, id, r.data.decision, r.data.decision === 'reject' ? { reason: r.data.reason } : {});
    return { message: res.message };
  }

  @Get('approvals')
  async approvals(@CurrentUser() user: UserContext) {
    const rows = (await this.pendingFor(user, false)) as {
      id: number; name: string; employeeId: number; employeeName: string; projectName: string | null; kind: string; day: string; amount: string;
      description: string | null; trip: string | null; hours: string | null; category: string | null; merchant: string | null; quantity: string | null;
      fromPlace: string | null; toPlace: string | null; timeFrom: string | null; timeTo: string | null; breakfast: boolean; lunch: boolean; dinner: boolean;
      receiptAmount: string | null; createdAt: Date; standInFor: string | null; tripId: number | null; tripName: string | null; paidBy: string; countryName: string | null;
    }[];
    if (!rows.length) return [];
    // Belege und Spesen am selben Tag für alle offenen auf einmal holen (vorher zwei Abfragen je Eintrag, bis zu 400)
    const ids = rows.map((e) => e.id);
    const files = await db
      .select({ id: attachments.id, recordId: attachments.recordId, name: attachments.name, mimeType: attachments.mimeType })
      .from(attachments)
      .where(and(eq(attachments.model, 'expense'), inArray(attachments.recordId, ids)))
      .orderBy(asc(attachments.id));
    // am selben Tag weitere Spesen derselben Person (Hilfe bei der Entscheidung)
    const same = await db.execute<{ forId: number; name: string; state: string; amount: number }>(sql`
      SELECT p.id AS "forId", x.name, x.state, x.amount::float AS amount
        FROM expenses p JOIN expenses x ON x.employee_id = p.employee_id AND x.day = p.day AND x.id <> p.id
       WHERE p.id = ANY(${`{${ids.join(',')}}`}::int[]) AND x.active AND x.state IN ('submitted', 'approved')
       ORDER BY x.id`);
    return rows.map((e) => ({
      ...e,
      amount: Number(e.amount),
      hours: e.hours ? Number(e.hours) : null,
      quantity: e.quantity ? Number(e.quantity) : null,
      files: files.filter((f) => f.recordId === e.id).map(({ recordId: _r, ...f }) => f),
      sameDay: same.rows.filter((s) => s.forId === e.id).map(({ forId: _f, ...s }) => s),
    }));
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
    const a = await attachmentInfo(id, 'expense');
    if (!a) throw new UserError('Datei nicht gefunden', 404);
    const [e] = await db.select().from(expenses).where(eq(expenses.id, a.recordId));
    if (!e) throw new UserError('Datei nicht gefunden', 404);
    const [mine] = await db.select({ id: employees.id }).from(employees).where(and(eq(employees.userId, user.id), eq(employees.id, e.employeeId)));
    const allowed = mine || user.permissions.has('*') || user.permissions.has('expense.read') || (await mayDecideExpense(db, user, e));
    if (!allowed || !user.companyIds.includes(e.companyId ?? user.companyId)) throw new ForbiddenException('Keine Berechtigung');
    const data = await attachmentData(id);
    if (!data) throw new UserError('Datei nicht gefunden', 404);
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
      .send(data);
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
        receiptAmount: expenses.receiptAmount, createdAt: expenses.createdAt, tripId: expenses.tripId, paidBy: expenses.paidBy,
        countryName: sql<string | null>`(SELECT name FROM expense_countries WHERE id = ${expenses.countryId})`,
        tripName: sql<string | null>`(SELECT name FROM expense_trips WHERE id = ${expenses.tripId})`,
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

  /** zu prüfende Vorschüsse dieser Person (count = nur Anzahl) */
  private async pendingAdvances(user: UserContext, count: boolean) {
    const all = user.permissions.has('*') || user.permissions.has('expense.approve');
    const mine = or(eq(expenseAdvances.approverId, user.id), sql`kraken_stand_in(${expenseAdvances.approverId}) = ${user.id}`, all ? isNull(expenseAdvances.approverId) : sql`false`);
    const where = and(eq(expenseAdvances.state, 'requested'), eq(expenseAdvances.active, true), inArray(expenseAdvances.companyId, user.companyIds), all ? undefined : mine);
    if (count) return db.$count(expenseAdvances, where);
    const rows = await db
      .select({
        id: expenseAdvances.id, name: expenseAdvances.name, amount: expenseAdvances.amount, reason: expenseAdvances.reason, employeeName: employees.fullName,
        tripName: expenseTrips.name, destination: expenseTrips.destination, startDay: expenseTrips.startDay, endDay: expenseTrips.endDay, projectName: projects.name,
        countryName: sql<string | null>`(SELECT name FROM expense_countries WHERE id = ${expenseTrips.countryId})`,
        standInFor: sql<string | null>`CASE WHEN ${expenseAdvances.approverId} IS NOT NULL AND ${expenseAdvances.approverId} <> ${user.id} AND kraken_stand_in(${expenseAdvances.approverId}) = ${user.id}
          THEN (SELECT name FROM users WHERE id = ${expenseAdvances.approverId}) END`,
      })
      .from(expenseAdvances)
      .innerJoin(employees, eq(employees.id, expenseAdvances.employeeId))
      .innerJoin(expenseTrips, eq(expenseTrips.id, expenseAdvances.tripId))
      .leftJoin(projects, eq(projects.id, expenseTrips.projectId))
      .where(where)
      .orderBy(asc(expenseAdvances.id))
      .limit(100);
    return rows.map((r) => ({ ...r, amount: Number(r.amount) }));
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
