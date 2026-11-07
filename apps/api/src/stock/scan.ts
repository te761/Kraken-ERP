/**
 * Scannen: ein Code (QR auf dem Lagerplatz-Etikett, EAN am Produkt, Kabelstück- oder Belegnummer, Kennzeichen)
 * wird zum Datensatz aufgelöst. Rechte und Unternehmen gelten wie überall – was der Benutzer nicht sehen darf, wird nicht gefunden.
 */
import { Body, Controller, Get, HttpCode, Post, Query } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth';
import { UserError } from '../core/errors';
import { UserContext } from '../core/model';
import { RecordsService } from '../core/records.service';
import { getModel, hasPermission } from '../core/registry';
import { db } from '../db/client';
import { stockInventoryLines, stockMoves } from '../db/schema';
import { ModuleOn } from '../core/modules';

interface Hit {
  model: string;
  id: number;
}

/** Reihenfolge = Vorrang, falls ein Code mehrfach passt (z. B. Kürzel eines Lagers und Artikelnummer). */
const LOOKUPS: { model: string; query: (code: string, plate: string) => ReturnType<typeof sql> }[] = [
  { model: 'stock_location', query: (c) => sql`SELECT id FROM stock_locations WHERE active AND (upper(barcode) = upper(${c}) OR upper(code) = upper(${c}))` },
  { model: 'product', query: (c) => sql`SELECT id FROM products WHERE active AND (barcode = ${c} OR upper(default_code) = upper(${c}))` },
  { model: 'cable_piece', query: (c) => sql`SELECT id FROM cable_pieces WHERE upper(number) = upper(${c})` },
  { model: 'stock_inventory', query: (c) => sql`SELECT id FROM stock_inventories WHERE upper(number) = upper(${c})` },
  { model: 'material_request', query: (c) => sql`SELECT id FROM material_requests WHERE upper(number) = upper(${c})` },
  { model: 'purchase_order', query: (c) => sql`SELECT id FROM purchase_orders WHERE upper(number) = upper(${c})` },
  // Kennzeichen „MU-NB 401“, „MUNB401“ oder „mu nb-401“ – führt zum Fahrzeug-Lagerort
  { model: 'stock_location', query: (_c, p) => sql`SELECT l.id FROM stock_locations l JOIN vehicles v ON v.id = l.vehicle_id WHERE l.active AND regexp_replace(upper(v.license_plate), '[^A-Z0-9]', '', 'g') = ${p}` },
];

@ModuleOn('stock')
@Controller('scan')
export class ScanController {
  constructor(private readonly records: RecordsService) {}

  @Get()
  async scan(@CurrentUser() user: UserContext, @Query('code') raw?: string) {
    const code = (raw ?? '').trim();
    if (!code) throw new UserError('Kein Code gescannt', 400);
    const plate = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
    for (const l of LOOKUPS) {
      const def = getModel(l.model)!;
      if (!hasPermission(user.permissions, def.name, 'read')) continue;
      const res = await db.execute(l.query(code, plate));
      for (const r of res.rows as { id: number }[]) {
        const hit = await this.resolve(user, { model: l.model, id: r.id }).catch(() => null);
        if (hit) return hit;
      }
    }
    throw new UserError(`Zu „${code}“ wurde nichts gefunden`, 404);
  }

  /** Entnahme oder Umlagerung in einem Schritt buchen (Handy: Platz, Produkt, Menge, Ziel scannen) */
  @Post('move')
  async move(@CurrentUser() user: UserContext, @Body() body: unknown) {
    if (!hasPermission(user.permissions, 'stock_move', 'create')) throw new UserError('Keine Berechtigung für Lagerbewegungen', 403);
    const b = parse(MOVE, body);
    if (b.fromLocationId === b.toLocationId) throw new UserError('Von und Nach sind derselbe Platz', 400, { toLocationId: 'Anderen Platz wählen' });
    const loc = getModel('stock_location')!;
    // Zugriff (Unternehmen) auf beide Plätze und das Produkt prüfen
    await this.records.read(loc, user, b.fromLocationId);
    await this.records.read(loc, user, b.toLocationId);
    await this.records.read(getModel('product')!, user, b.productId);
    if (b.taskId) await this.records.read(getModel('task')!, user, b.taskId);
    const [m] = await db
      .insert(stockMoves)
      .values({
        reference: b.reference || 'Scan',
        productId: b.productId,
        quantity: b.quantity,
        fromLocationId: b.fromLocationId,
        toLocationId: b.toLocationId,
        taskId: b.taskId ?? null,
        projectId: b.taskId ? sql`(SELECT project_id FROM tasks WHERE id = ${b.taskId})` : null,
        state: 'done',
        createdBy: user.id,
        updatedBy: user.id,
      })
      .returning({ id: stockMoves.id });
    return { id: m.id, message: 'Gebucht' };
  }

  /** Zählung erfassen: Position der laufenden Inventur anlegen oder überschreiben */
  @Post('count')
  @HttpCode(200)
  async count(@CurrentUser() user: UserContext, @Body() body: unknown) {
    if (!hasPermission(user.permissions, 'stock_inventory_line', 'write') || !hasPermission(user.permissions, 'stock_inventory_line', 'create')) {
      throw new UserError('Keine Berechtigung zum Zählen', 403);
    }
    const b = parse(COUNT, body);
    await this.records.read(getModel('stock_inventory')!, user, b.inventoryId);
    await this.records.read(getModel('stock_location')!, user, b.locationId);
    await this.records.read(getModel('product')!, user, b.productId);
    const [l] = await db
      .insert(stockInventoryLines)
      .values({ inventoryId: b.inventoryId, locationId: b.locationId, productId: b.productId, countedQty: b.countedQty, createdBy: user.id, updatedBy: user.id })
      .onConflictDoUpdate({
        target: [stockInventoryLines.inventoryId, stockInventoryLines.locationId, stockInventoryLines.productId],
        set: { countedQty: b.countedQty, updatedBy: user.id, updatedAt: sql`now()` },
      })
      .returning();
    return l;
  }

  private async resolve(user: UserContext, h: Hit) {
    const def = getModel(h.model)!;
    const record = await this.records.read(def, user, h.id); // prüft Unternehmen
    const title = String(record[def.displayField] ?? `#${h.id}`);
    const stock = hasPermission(user.permissions, 'stock_quant', 'read') ? await this.stock(user, h, record) : [];
    return { model: h.model, id: h.id, label: def.label, title, record, stock };
  }

  /** Bestand am Platz (inkl. Unterplätzen) bzw. eines Produkts über alle Lager und Fahrzeuge */
  private async stock(user: UserContext, h: Hit, record: Record<string, unknown>) {
    const companies = sql`(q.company_id IS NULL OR q.company_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(user.companyIds)}::jsonb)::int))`;
    let where;
    if (h.model === 'stock_location') where = sql`q.location_id IN (SELECT stock_location_tree(${h.id}))`;
    else if (h.model === 'product') where = sql`q.product_id = ${h.id} AND l.kind IN ('internal', 'vehicle')`;
    else if (h.model === 'cable_piece' && record.locationId) where = sql`q.product_id = ${record.productId as number} AND q.location_id = ${record.locationId as number}`;
    else return [];
    const res = await db.execute(sql`
      SELECT q.location_id AS "locationId", l.complete_name AS location, l.barcode AS "locationCode", q.product_id AS "productId",
             p.name AS product, p.default_code AS "productCode", u.symbol AS uom, q.quantity::text AS quantity,
             (q.quantity - coalesce((SELECT sum(m.quantity) FROM stock_moves m WHERE m.product_id = q.product_id AND m.from_location_id = q.location_id AND m.state = 'draft'), 0))::text AS free
      FROM stock_quants q
      JOIN stock_locations l ON l.id = q.location_id
      JOIN products p ON p.id = q.product_id
      LEFT JOIN uoms u ON u.id = p.uom_id
      WHERE ${where} AND q.quantity <> 0 AND ${companies}
      ORDER BY l.complete_name, p.name
      LIMIT 200`);
    return res.rows;
  }
}

const qty = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim().replace(',', '.'))
  .refine((v) => /^\d+(\.\d{1,3})?$/.test(v) && Number(v) >= 0, 'Menge als Zahl, z. B. 2 oder 12,5');
const MOVE = z.object({
  productId: z.number().int().positive(),
  quantity: qty.refine((v) => Number(v) > 0, 'Größer als 0'),
  fromLocationId: z.number().int().positive(),
  toLocationId: z.number().int().positive(),
  taskId: z.number().int().positive().nullish(),
  reference: z.string().max(100).nullish(),
});
const COUNT = z.object({
  inventoryId: z.number().int().positive(),
  locationId: z.number().int().positive(),
  productId: z.number().int().positive(),
  countedQty: qty,
});

function parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body);
  if (r.success) return r.data;
  const fields: Record<string, string> = {};
  for (const i of r.error.issues) fields[String(i.path[0] ?? '_')] ??= i.message;
  throw new UserError('Bitte die Eingaben prüfen', 400, fields);
}
