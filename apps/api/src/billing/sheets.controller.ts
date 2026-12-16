/**
 * Aufmaßblätter:
 *  - POST /api/measurement-sheets/upload        { files: [{ name, mimeType, data (Base64) }] } – Sammelscan oder Fotos
 *  - GET  /api/measurement-sheets/summary       Anzahl je Status
 *  - GET  /api/measurement-sheets/:id/review    Blatt, Erkanntes, Positionen des Auftrags, Aufmaß-Entwürfe, weitere Blätter zum Beleg
 *  - GET  /api/measurement-sheets/:id/image     Vorschau als PNG
 *  - POST /api/measurement-sheets/takeover      { sheetIds, measurementId?, lines: [{ orderLineId, quantity, description? }] }
 *  - POST /api/measurement-sheets/:id/reread    noch einmal lesen und zuordnen
 */
import { Body, Controller, ForbiddenException, Get, HttpCode, NotFoundException, Param, ParseIntPipe, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { hasPermission } from '../core/registry';
import { db } from '../db/client';
import { attachments, measurements, measurementSheets, partners, products, saleOrderLines, saleOrders, tasks, uoms } from '../db/schema';
import { isPdf, renderPdfPages } from '../inbox/reader';
import { queueSheet, SheetRecognition, suggestQuantities, takeOver, uploadSheets } from './sheets';
import { ModuleOn } from '../core/modules';

const UPLOAD = z.object({
  files: z.array(z.object({ name: z.string().max(200), mimeType: z.string().max(100).default(''), data: z.string() })).min(1).max(50),
});
const TAKEOVER = z.object({
  sheetIds: z.array(z.number().int()).min(1).max(20),
  measurementId: z.number().int().nullable().optional(),
  lines: z
    .array(z.object({ orderLineId: z.number().int().nullable(), quantity: z.number().nonnegative().max(1_000_000), description: z.string().max(500).nullable().optional() }))
    .max(200),
});

function need(user: UserContext, action: string) {
  if (!hasPermission(user.permissions, 'measurement_sheet', action)) throw new ForbiddenException('Keine Berechtigung für Aufmaßblätter');
}

/** kleine Vorschau-Ablage, damit das Blättern nicht jedes Mal neu rendert */
const previews = new Map<number, Buffer>();

@ModuleOn('measurement')
@Controller('measurement-sheets')
export class SheetsController {
  @Post('upload')
  async upload(@CurrentUser() user: UserContext, @Body() body: unknown) {
    need(user, 'create');
    const { files } = UPLOAD.parse(body);
    const decoded = files.map((f) => ({ name: f.name, mimeType: f.mimeType, data: Buffer.from(f.data, 'base64') }));
    if (decoded.reduce((s, f) => s + f.data.length, 0) > 60_000_000) throw new UserError('Zu groß – höchstens 60 MB auf einmal', 400);
    return uploadSheets(user, decoded);
  }

  @Get('summary')
  async summary(@CurrentUser() user: UserContext) {
    need(user, 'read');
    const rows = await db
      .select({ state: measurementSheets.state, n: sql<number>`count(*)::int` })
      .from(measurementSheets)
      .where(inArray(measurementSheets.companyId, user.companyIds))
      .groupBy(measurementSheets.state);
    return Object.fromEntries(rows.map((r) => [r.state, r.n]));
  }

  @Get(':id/review')
  async review(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    need(user, 'read');
    const sheet = await this.sheet(user, id);
    const [task] = sheet.taskId ? await db.select({ id: tasks.id, name: tasks.name, street: tasks.siteStreet, city: tasks.siteCity }).from(tasks).where(eq(tasks.id, sheet.taskId)) : [];
    const [order] = sheet.orderId
      ? await db
          .select({ id: saleOrders.id, number: saleOrders.number, name: saleOrders.name, state: saleOrders.state, partnerName: partners.name })
          .from(saleOrders)
          .innerJoin(partners, eq(partners.id, saleOrders.partnerId))
          .where(eq(saleOrders.id, sheet.orderId))
      : [];
    const lines = order
      ? await db
          .select({
            id: saleOrderLines.id,
            description: saleOrderLines.description,
            code: products.defaultCode,
            uom: uoms.symbol,
            quantity: saleOrderLines.quantity,
            qtyMeasured: saleOrderLines.qtyMeasured,
            unitPrice: saleOrderLines.unitPrice,
          })
          .from(saleOrderLines)
          .leftJoin(products, eq(products.id, saleOrderLines.productId))
          .leftJoin(uoms, eq(uoms.id, saleOrderLines.uomId))
          .where(and(eq(saleOrderLines.orderId, order.id), eq(saleOrderLines.active, true), eq(saleOrderLines.displayType, 'item')))
          .orderBy(asc(saleOrderLines.sequence), asc(saleOrderLines.id))
      : [];
    const drafts = order
      ? await db
          .select({ id: measurements.id, number: measurements.number, state: measurements.state })
          .from(measurements)
          .where(and(eq(measurements.orderId, order.id), inArray(measurements.state, ['draft', 'rejected'])))
          .orderBy(desc(measurements.id))
      : [];
    // weitere Seiten zum selben Beleg (z. B. Rückseite oder Folgeblatt)
    const siblings = sheet.taskId
      ? await db
          .select({ id: measurementSheets.id, number: measurementSheets.number, state: measurementSheets.state })
          .from(measurementSheets)
          .where(and(eq(measurementSheets.taskId, sheet.taskId), ne(measurementSheets.id, id), ne(measurementSheets.state, 'done'), ne(measurementSheets.state, 'ignored')))
          .orderBy(asc(measurementSheets.id))
      : [];
    const [file] = await db
      .select({ id: attachments.id, name: attachments.name, mimeType: attachments.mimeType })
      .from(attachments)
      .where(and(eq(attachments.model, 'measurement_sheet'), eq(attachments.recordId, id), eq(attachments.purpose, 'sheet')));
    // Nachbarn in der Liste der offenen Blätter (Weiter/Zurück)
    const open = await db
      .select({ id: measurementSheets.id })
      .from(measurementSheets)
      .where(and(inArray(measurementSheets.companyId, user.companyIds), inArray(measurementSheets.state, ['new', 'assigned', 'processing'])))
      .orderBy(asc(measurementSheets.id));
    const idx = open.findIndex((o) => o.id === id);
    // von Hand zugeordnet: Mengenvorschläge jetzt aus dem gelesenen Text
    let recognized = sheet.recognized as SheetRecognition | null;
    if (order && sheet.ocrText && !recognized?.quantities?.length) {
      recognized = { labels: [], date: null, candidates: [], orders: [], ...(recognized ?? {}), quantities: await suggestQuantities(db, order.id, sheet.ocrText) };
    }
    return {
      sheet: { ...sheet, recognized, ocrText: sheet.ocrText?.slice(0, 4000) ?? null },
      file,
      task: task ?? null,
      order: order ?? null,
      lines,
      drafts,
      siblings,
      prev: idx > 0 ? open[idx - 1].id : null,
      next: idx >= 0 && idx < open.length - 1 ? open[idx + 1].id : (open.find((o) => o.id > id)?.id ?? null),
    };
  }

  @Get(':id/image')
  async image(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Res() res: Response) {
    need(user, 'read');
    await this.sheet(user, id);
    const [a] = await db
      .select({ data: attachments.data, mimeType: attachments.mimeType, name: attachments.name })
      .from(attachments)
      .where(and(eq(attachments.model, 'measurement_sheet'), eq(attachments.recordId, id), eq(attachments.purpose, 'sheet')));
    if (!a) throw new NotFoundException({ message: 'Datei nicht gefunden' });
    let png = previews.get(id);
    let type = 'image/png';
    if (!png) {
      if (isPdf({ name: a.name, mimeType: a.mimeType, data: a.data })) {
        [png] = await renderPdfPages(a.data, { dpi: 110, maxPages: 1 });
      } else {
        png = a.data;
        type = a.mimeType;
      }
      if (type === 'image/png') {
        previews.set(id, png);
        if (previews.size > 40) previews.delete(previews.keys().next().value!);
      }
    }
    res.status(200).set({ 'content-type': type, 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff' }).send(png);
  }

  @Post('takeover')
  @HttpCode(200)
  async takeover(@CurrentUser() user: UserContext, @Body() body: unknown) {
    need(user, 'write');
    if (!hasPermission(user.permissions, 'measurement_line', 'create')) throw new ForbiddenException('Keine Berechtigung für Aufmaße');
    const input = TAKEOVER.parse(body);
    return db.transaction((tx) => takeOver(tx, user, input));
  }

  @Post(':id/reread')
  @HttpCode(200)
  async reread(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    need(user, 'write');
    const s = await this.sheet(user, id);
    if (s.state === 'done') throw new UserError('Das Blatt ist schon übernommen', 409);
    await db.update(measurementSheets).set({ state: 'processing', taskId: null, orderId: null, projectId: null, partnerId: null, updatedBy: user.id, updatedAt: new Date() }).where(eq(measurementSheets.id, id));
    previews.delete(id);
    queueSheet(id);
    return { ok: true };
  }

  private async sheet(user: UserContext, id: number) {
    const [s] = await db.select().from(measurementSheets).where(eq(measurementSheets.id, id));
    if (!s || (s.companyId != null && !user.companyIds.includes(s.companyId))) throw new NotFoundException({ message: 'Aufmaßblatt nicht gefunden' });
    return s;
  }
}
