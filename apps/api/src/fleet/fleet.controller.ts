/**
 * Fuhrpark in der App („Tanken und Kilometer“):
 *  - GET  /api/fleet/self                      Fahrzeuge mit Karten und Stand, meine Tankungen, fällige Wartungen
 *  - POST /api/fleet/self/fueling              Tankung eintragen (Beleg-Foto gleich mitschicken)
 *  - POST /api/fleet/self/fueling/:id          eigene, von Hand erfasste Tankung ändern (14 Tage)
 *  - DELETE /api/fleet/self/fueling/:id        eigene, von Hand erfasste Tankung löschen (14 Tage)
 *  - POST /api/fleet/self/fueling/:id/attachments  Beleg nachreichen
 *  - POST /api/fleet/self/odometer             Kilometerstand melden
 *  - GET  /api/fleet/overview                  Verbrauch, Kosten, Auffälligkeiten je Fahrzeug (Recht vehicle.write)
 *  - POST /api/fleet/import                    Kartenabrechnung (CSV) einlesen { csv, dryRun } (Recht vehicle.write)
 *  - GET  /api/fleet/files/:id                 Beleg ansehen (eigene Tankung oder Fuhrparkverwaltung)
 */
import { Body, Controller, Delete, ForbiddenException, Get, Param, ParseIntPipe, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { ModuleOn } from '../core/modules';
import { RecordsService } from '../core/records.service';
import { getModel } from '../core/registry';
import { db } from '../db/client';
import { attachments, employees, vehicleCards, vehicleFuelings, vehicles } from '../db/schema';
import { attachmentData, attachmentInfo } from '../core/files';
import { parseCardStatement } from './card-statement';

const MAX_FILE = 15 * 1024 * 1024;
const FILE = z.object({ name: z.string().trim().min(1).max(255), mimeType: z.string().max(100), data: z.string().min(1) });
const FUEL = z.enum(['diesel', 'petrol', 'electric', 'hybrid', 'lpg']);
const FUELING = z.object({
  vehicleId: z.number().int(),
  day: z.iso.date(),
  liters: z.number().positive().max(2000),
  amount: z.number().min(0).max(20000),
  km: z.number().int().min(0).max(5_000_000).nullish(),
  fullTank: z.boolean().default(true),
  fuel: FUEL.nullish(),
  cardId: z.number().int().nullish(),
  station: z.string().trim().max(120).nullish(),
  files: z.array(FILE).max(5).optional(),
});
const ODOMETER = z.object({ vehicleId: z.number().int(), day: z.iso.date(), km: z.number().int().min(0).max(5_000_000) });
const IMPORT = z.object({ csv: z.string().min(1).max(5_000_000), dryRun: z.boolean().default(false) });

const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
const EDIT_DAYS = 14;

@ModuleOn('fleet')
@Controller('fleet')
export class FleetController {
  constructor(private readonly records: RecordsService) {}

  @Get('self')
  async self(@CurrentUser() user: UserContext) {
    this.requireSelf(user);
    const emp = await this.employeeOf(user);
    const from = new Date(Date.now() - 120 * 86_400_000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
    const veh = await db
      .select({ id: vehicles.id, name: vehicles.name, licensePlate: vehicles.licensePlate, type: vehicles.type, fuelType: vehicles.fuelType, odometer: vehicles.odometer, odometerDay: vehicles.odometerDay, driverId: vehicles.driverId })
      .from(vehicles)
      .where(and(eq(vehicles.active, true), inArray(sql`coalesce(${vehicles.companyId}, ${user.companyId})`, user.companyIds)))
      .orderBy(vehicles.name);
    const ids = veh.map((v) => v.id);
    const cards = ids.length
      ? await db
          .select({ id: vehicleCards.id, vehicleId: vehicleCards.vehicleId, kind: vehicleCards.kind, provider: vehicleCards.provider, number: vehicleCards.number, validUntil: vehicleCards.validUntil })
          .from(vehicleCards)
          .where(and(eq(vehicleCards.active, true), inArray(vehicleCards.vehicleId, ids)))
      : [];
    const mine = emp
      ? await db
          .select({
            id: vehicleFuelings.id, vehicleId: vehicleFuelings.vehicleId, vehicleName: vehicles.name, day: vehicleFuelings.day, liters: vehicleFuelings.liters, amount: vehicleFuelings.amount,
            km: vehicleFuelings.km, fullTank: vehicleFuelings.fullTank, fuel: vehicleFuelings.fuel, cardId: vehicleFuelings.cardId, station: vehicleFuelings.station, consumption: vehicleFuelings.consumption,
            costPerKm: vehicleFuelings.costPerKm, warning: vehicleFuelings.warning, source: vehicleFuelings.source, createdAt: vehicleFuelings.createdAt,
            fileIds: sql<number[]>`ARRAY(SELECT a.id FROM attachments a WHERE a.model = 'vehicle_fueling' AND a.record_id = ${vehicleFuelings.id} ORDER BY a.id)`,
          })
          .from(vehicleFuelings)
          .innerJoin(vehicles, eq(vehicles.id, vehicleFuelings.vehicleId))
          .where(and(eq(vehicleFuelings.employeeId, emp.id), eq(vehicleFuelings.active, true), gte(vehicleFuelings.day, from)))
          .orderBy(desc(vehicleFuelings.day), desc(vehicleFuelings.id))
      : [];
    const myVehicle = veh.find((v) => emp && v.driverId === emp.id)?.id ?? mine[0]?.vehicleId ?? null;
    const manager = this.isManager(user);
    const due = ids.length
      ? await db.execute(sql`
          SELECT p.id, p.name, p.state, p.next_km AS "nextKm", p.next_day AS "nextDay", p.vehicle_id AS "vehicleId", v.name AS "vehicleName", v.odometer
          FROM vehicle_service_plans p JOIN vehicles v ON v.id = p.vehicle_id
          WHERE p.active AND p.state IN ('due', 'overdue') AND p.vehicle_id IN (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})
            AND (${manager} OR v.id = ${myVehicle ?? 0})
          ORDER BY p.state DESC, p.next_day NULLS LAST`)
      : { rows: [] };
    const editable = Date.now() - EDIT_DAYS * 86_400_000;
    return {
      employeeId: emp?.id ?? null,
      today: today(),
      myVehicle,
      manager,
      vehicles: veh.map((v) => ({ ...v, cards: cards.filter((c) => c.vehicleId === v.id) })),
      fuelings: mine.map(({ createdAt, ...f }) => ({ ...f, editable: f.source === 'manual' && createdAt.getTime() > editable })),
      due: due.rows,
    };
  }

  @Post('self/fueling')
  async createFueling(@CurrentUser() user: UserContext, @Body() body: unknown) {
    this.requireSelf(user);
    const emp = await this.employeeOf(user);
    const r = FUELING.safeParse(body);
    if (!r.success) throw new UserError('Bitte Fahrzeug, Datum, Menge und Betrag angeben', 400);
    const { files, ...values } = r.data;
    await this.vehicleOf(user, values.vehicleId);
    const data = this.decodeFiles(files);
    const def = getModel('vehicle_fueling')!;
    const rec = await this.records.create(def, user, { ...values, employeeId: emp?.id ?? null });
    const id = rec.id as number;
    try {
      for (const f of data) await this.records.addAttachment(def, user, id, f);
    } catch (err) {
      await db.delete(vehicleFuelings).where(eq(vehicleFuelings.id, id));
      throw err;
    }
    const [row] = await db.select({ consumption: vehicleFuelings.consumption, costPerKm: vehicleFuelings.costPerKm, warning: vehicleFuelings.warning }).from(vehicleFuelings).where(eq(vehicleFuelings.id, id));
    return { id, ...row, message: row.warning ? `Gespeichert – aber auffällig: ${row.warning}` : row.consumption ? `Gespeichert – Verbrauch ${Number(row.consumption).toLocaleString('de-DE')} je 100 km` : 'Gespeichert' };
  }

  @Post('self/fueling/:id')
  async updateFueling(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    this.requireSelf(user);
    await this.ownFueling(user, id);
    const r = FUELING.omit({ files: true }).partial().safeParse(body);
    if (!r.success) throw new UserError('Bitte die Angaben prüfen', 400);
    const { vehicleId, ...rest } = r.data;
    if (vehicleId !== undefined) await this.vehicleOf(user, vehicleId);
    await this.records.update(getModel('vehicle_fueling')!, user, id, { ...rest, ...(vehicleId !== undefined ? { vehicleId } : {}) });
    return { message: 'Gespeichert' };
  }

  @Delete('self/fueling/:id')
  async deleteFueling(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    this.requireSelf(user);
    await this.ownFueling(user, id);
    await db.delete(attachments).where(and(eq(attachments.model, 'vehicle_fueling'), eq(attachments.recordId, id)));
    await db.delete(vehicleFuelings).where(eq(vehicleFuelings.id, id));
    return { message: 'Gelöscht' };
  }

  @Post('self/fueling/:id/attachments')
  async attach(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    this.requireSelf(user);
    await this.ownFueling(user, id);
    const r = FILE.safeParse(body);
    if (!r.success) throw new UserError('Datei fehlt', 400);
    const [f] = this.decodeFiles([r.data]);
    return { id: await this.records.addAttachment(getModel('vehicle_fueling')!, user, id, f) };
  }

  @Post('self/odometer')
  async odometer(@CurrentUser() user: UserContext, @Body() body: unknown) {
    this.requireSelf(user);
    const emp = await this.employeeOf(user);
    const r = ODOMETER.safeParse(body);
    if (!r.success) throw new UserError('Bitte Fahrzeug, Datum und Kilometerstand angeben', 400);
    await this.vehicleOf(user, r.data.vehicleId);
    const rec = await this.records.create(getModel('vehicle_odometer')!, user, { ...r.data, employeeId: emp?.id ?? null });
    const warning = (rec.warning as string | null) ?? null;
    return { id: rec.id, warning, message: warning ? `Gespeichert – aber auffällig: ${warning}` : 'Kilometerstand gespeichert' };
  }

  @Get('overview')
  async overview(@CurrentUser() user: UserContext) {
    if (!this.isManager(user)) throw new ForbiddenException('Keine Berechtigung');
    const rows = await db.execute(sql`
      SELECT v.id, v.name, v.license_plate AS "licensePlate", v.type, v.fuel_type AS "fuelType", v.odometer, v.odometer_day AS "odometerDay",
        (SELECT count(*)::int FROM vehicle_fuelings f WHERE f.vehicle_id = v.id AND f.active AND f.day >= current_date - 365) AS "fuelings",
        (SELECT round(sum(f.liters), 1) FROM vehicle_fuelings f WHERE f.vehicle_id = v.id AND f.active AND f.day >= current_date - 365) AS "liters",
        (SELECT round(sum(f.amount), 2) FROM vehicle_fuelings f WHERE f.vehicle_id = v.id AND f.active AND f.day >= current_date - 365) AS "fuelCost",
        (SELECT round(avg(f.consumption), 1) FROM vehicle_fuelings f WHERE f.vehicle_id = v.id AND f.active AND f.consumption IS NOT NULL AND f.day >= current_date - 365) AS "consumption",
        (SELECT round(avg(f.cost_per_km), 3) FROM vehicle_fuelings f WHERE f.vehicle_id = v.id AND f.active AND f.cost_per_km IS NOT NULL AND f.day >= current_date - 365) AS "costPerKm",
        (SELECT count(*)::int FROM vehicle_fuelings f WHERE f.vehicle_id = v.id AND f.active AND f.warning IS NOT NULL AND f.day >= current_date - 90) AS "warnings",
        (SELECT coalesce(sum(c.yearly_cost), 0) FROM vehicle_contracts c WHERE c.vehicle_id = v.id AND c.active AND (c.end_date IS NULL OR c.end_date >= current_date)) AS "contractCost",
        (SELECT count(*)::int FROM vehicle_service_plans p WHERE p.vehicle_id = v.id AND p.active AND p.state = 'overdue') AS "overdue",
        (SELECT count(*)::int FROM vehicle_service_plans p WHERE p.vehicle_id = v.id AND p.active AND p.state = 'due') AS "due"
      FROM vehicles v WHERE v.active AND coalesce(v.company_id, ${user.companyId}) IN (${sql.join(user.companyIds.map((i) => sql`${i}`), sql`, `)})
      ORDER BY v.name`);
    const warnings = await db.execute(sql`
      SELECT f.id, f.day, f.liters, f.amount, f.km, f.warning, v.name AS "vehicleName", e.full_name AS "employeeName"
      FROM vehicle_fuelings f JOIN vehicles v ON v.id = f.vehicle_id LEFT JOIN employees e ON e.id = f.employee_id
      WHERE f.active AND f.warning IS NOT NULL AND f.day >= current_date - 90
        AND coalesce(v.company_id, ${user.companyId}) IN (${sql.join(user.companyIds.map((i) => sql`${i}`), sql`, `)})
      ORDER BY f.day DESC, f.id DESC LIMIT 50`);
    return { vehicles: rows.rows, warnings: warnings.rows, canImport: user.permissions.has('*') || user.permissions.has('vehicle.write') };
  }

  @Post('import')
  async importStatement(@CurrentUser() user: UserContext, @Body() body: unknown) {
    if (!user.permissions.has('*') && !user.permissions.has('vehicle.write')) throw new ForbiddenException('Keine Berechtigung');
    const r = IMPORT.safeParse(body);
    if (!r.success) throw new UserError('Bitte eine CSV-Datei der Kartenabrechnung angeben', 400);
    const parsed = parseCardStatement(r.data.csv);
    if (!parsed.rows.length) throw new UserError(parsed.problem ?? (parsed.nonFuel.count ? 'In der Datei stehen keine Tankungen, nur andere Posten (z. B. Maut, AdBlue)' : 'In der Datei wurden keine Tankungen gefunden'), 400);
    // nur Fahrzeuge der eigenen Unternehmen (Issue #18)
    const companies = sql.raw(`ARRAY[${user.companyIds.map(Number).join(',')}]::int[]`);
    const res = await db.execute(sql`SELECT vehicle_fuel_import(${JSON.stringify(parsed.rows)}::jsonb, ${user.id}, ${r.data.dryRun}, ${companies}) AS result`);
    const result = (res.rows[0] as { result: Record<string, unknown> }).result;
    return { ...result, columns: parsed.columns, dryRun: r.data.dryRun, unreadable: parsed.skipped, nonFuel: parsed.nonFuel };
  }

  @Get('files/:id')
  async file(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Res() res: Response) {
    const a = await attachmentInfo(id, 'vehicle_fueling');
    if (!a) throw new UserError('Datei nicht gefunden', 404);
    const [f] = await db.select().from(vehicleFuelings).where(eq(vehicleFuelings.id, a.recordId));
    if (!f) throw new UserError('Datei nicht gefunden', 404);
    const [mine] = f.employeeId ? await db.select({ id: employees.id }).from(employees).where(and(eq(employees.userId, user.id), eq(employees.id, f.employeeId))) : [];
    if (!mine && !this.isManager(user)) throw new ForbiddenException('Keine Berechtigung');
    if (!user.companyIds.includes(f.companyId ?? user.companyId)) throw new ForbiddenException('Keine Berechtigung');
    const data = await attachmentData(id);
    if (!data) throw new UserError('Datei nicht gefunden', 404);
    const inline = /^image\/(png|jpeg|gif|webp)$|^application\/pdf$/.test(a.mimeType);
    const ascii = a.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    res
      .status(200)
      .set({
        'content-type': inline ? a.mimeType : 'application/octet-stream',
        'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(a.name)}`,
        'x-content-type-options': 'nosniff',
      })
      .send(data);
  }

  private isManager(user: UserContext) {
    return user.permissions.has('*') || user.permissions.has('vehicle.write');
  }

  private requireSelf(user: UserContext) {
    if (!user.permissions.has('*') && !user.permissions.has('fleet.self')) throw new ForbiddenException('Keine Berechtigung');
  }

  private decodeFiles(files: z.infer<typeof FILE>[] | undefined) {
    const data = (files ?? []).map((f) => ({ name: f.name, mimeType: f.mimeType || 'application/octet-stream', data: Buffer.from(f.data, 'base64') }));
    if (data.some((f) => f.data.length > MAX_FILE)) throw new UserError(`Datei zu groß (höchstens ${MAX_FILE / 1024 / 1024} MB)`, 413);
    return data;
  }

  private async employeeOf(user: UserContext) {
    const [emp] = await db.select({ id: employees.id }).from(employees).where(eq(employees.userId, user.id)).limit(1);
    return emp ?? null;
  }

  private async vehicleOf(user: UserContext, id: number) {
    const [v] = await db.select({ id: vehicles.id, companyId: vehicles.companyId }).from(vehicles).where(and(eq(vehicles.id, id), eq(vehicles.active, true)));
    if (!v || !user.companyIds.includes(v.companyId ?? user.companyId)) throw new UserError('Fahrzeug nicht gefunden', 404);
    return v;
  }

  private async ownFueling(user: UserContext, id: number) {
    const emp = await this.employeeOf(user);
    const [f] = await db.select().from(vehicleFuelings).where(and(eq(vehicleFuelings.id, id), eq(vehicleFuelings.active, true)));
    if (!f || !emp || f.employeeId !== emp.id) throw new UserError('Nicht gefunden', 404);
    if (f.source !== 'manual') throw new UserError('Diese Tankung stammt aus der Kartenabrechnung und lässt sich nicht ändern', 409);
    if (Date.now() - f.createdAt.getTime() > EDIT_DAYS * 86_400_000) throw new UserError(`Nach ${EDIT_DAYS} Tagen lässt sich die Tankung nicht mehr ändern – bitte die Fuhrparkverwaltung fragen`, 409);
    return f;
  }
}
