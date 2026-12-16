/**
 * Leistungsverzeichnis eines Angebots/Auftrags als gegliederte Liste:
 *  - GET /api/sale-orders/:id/lv   Titel, Positionen und Hinweise mit Ordnungszahl, Zwischensummen und Zusammenstellung
 * Für die Seite „Leistungsverzeichnis“, auf der die Einheitspreise eines eingelesenen LV eingetragen werden. Geschrieben wird
 * über die normalen Auftragspositionen (PATCH /api/models/sale_order_line/:id) – mit Rechten, Sperren und Verlauf.
 */
import { Controller, ForbiddenException, Get, Param, ParseIntPipe } from '@nestjs/common';
import { and, asc, eq } from 'drizzle-orm';
import { CurrentUser } from '../auth/auth';
import type { UserContext } from '../core/model';
import { getModel, hasPermission } from '../core/registry';
import { RecordsService } from '../core/records.service';
import { db } from '../db/client';
import { saleOrderLines, saleOrders, uoms, type GaebLineInfo } from '../db/schema';
import { lvStructure } from './structure';

@Controller('sale-orders')
export class LvController {
  constructor(private readonly records: RecordsService) {}

  @Get(':id/lv')
  async lv(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    if (!hasPermission(user.permissions, 'sale_order', 'read') || !hasPermission(user.permissions, 'sale_order_line', 'read')) {
      throw new ForbiddenException('Keine Berechtigung für Aufträge');
    }
    const o = await this.records.read(getModel('sale_order')!, user, id); // prüft Unternehmen und Existenz
    const lines = await db
      .select({ l: saleOrderLines, uom: uoms.symbol })
      .from(saleOrderLines)
      .leftJoin(uoms, eq(uoms.id, saleOrderLines.uomId))
      .where(and(eq(saleOrderLines.orderId, id), eq(saleOrderLines.active, true)))
      .orderBy(asc(saleOrderLines.sequence), asc(saleOrderLines.id));
    const lv = lvStructure(lines.map(({ l, uom }) => ({ ...l, uom: uom ?? (l.gaeb as GaebLineInfo | null)?.qu ?? null })));
    // GAEB-Kopf ist kein Formularfeld – direkt lesen (Zugriff ist oben geprüft)
    const [{ gaeb }] = await db.select({ gaeb: saleOrders.gaeb }).from(saleOrders).where(eq(saleOrders.id, id));
    const items = lines.filter(({ l }) => l.displayType === 'item');
    return {
      order: {
        id,
        number: o.number as string | null,
        name: o.name as string | null,
        state: o.state as string,
        partner: ((o._display as Record<string, string> | undefined)?.partnerId ?? null) as string | null,
        amountUntaxed: o.amountUntaxed as string,
        gaeb: gaeb ? { phase: gaeb.phase, version: gaeb.version, file: gaeb.file ?? null, project: gaeb.projectName ?? gaeb.label ?? null } : null,
      },
      canEdit: ['draft', 'sent'].includes(o.state as string) && hasPermission(user.permissions, 'sale_order_line', 'write'),
      stats: {
        items: items.length,
        unpriced: items.filter(({ l }) => Number(l.unitPrice) === 0).length,
      },
      rows: lv.rows.map((r) => ({
        kind: r.kind,
        oz: r.oz,
        depth: r.depth,
        sum: r.sum ?? null,
        id: r.line.id,
        description: r.line.description,
        longText: r.line.longText,
        quantity: r.line.quantity,
        uom: r.line.uom,
        unitPrice: r.line.unitPrice,
        discount: r.line.discount,
        subtotal: r.line.subtotal,
        optional: r.line.optional,
        provis: (r.line.gaeb as GaebLineInfo | null)?.provis ?? null,
      })),
      top: lv.top.map((t) => ({ oz: t.oz, description: t.line.description, sum: t.sum })),
    };
  }
}
