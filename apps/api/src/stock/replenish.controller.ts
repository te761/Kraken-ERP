/**
 * Nachbestellen (Seite Lager › Nachbestellen):
 *  - GET  /api/stock/replenish   erreichte Meldebestände, gruppiert nach Lieferant bzw. Quelllager, mit Preis und Menge
 *  - POST /api/stock/replenish   { lines: [{ ruleId, qty }] } → Bestellentwürfe bzw. Materialanforderungen (Entwurf)
 * Braucht Leserecht an Meldebeständen; zum Anlegen das Recht auf Bestellungen bzw. Materialanforderungen.
 */
import { Body, Controller, ForbiddenException, Get, HttpCode, NotFoundException, Post } from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth';
import type { UserContext } from '../core/model';
import { isModelOn } from '../core/modules';
import { hasPermission } from '../core/registry';
import { db } from '../db/client';
import { replenish, suggestions } from './replenish';

function mayRead(user: UserContext) {
  if (!isModelOn('stock_reorder_rule')) throw new NotFoundException('Meldebestände: Modul ist ausgeschaltet');
  if (!hasPermission(user.permissions, 'stock_reorder_rule', 'read')) throw new ForbiddenException('Keine Berechtigung für Meldebestände');
}

const createSchema = z.object({
  lines: z
    .array(z.object({ ruleId: z.number().int().positive(), qty: z.union([z.number(), z.string().max(20)]).nullable().optional() }))
    .min(1)
    .max(500),
});

@Controller('stock')
export class ReplenishController {
  @Get('replenish')
  async list(@CurrentUser() user: UserContext) {
    mayRead(user);
    const groups = await db.transaction((tx) => suggestions(tx, user));
    return {
      groups,
      can: {
        buy: hasPermission(user.permissions, 'purchase_order', 'create'),
        refill: hasPermission(user.permissions, 'material_request', 'create'),
      },
    };
  }

  @Post('replenish')
  @HttpCode(200)
  async create(@CurrentUser() user: UserContext, @Body() body: unknown) {
    mayRead(user);
    const { lines } = createSchema.parse(body);
    return db.transaction((tx) => replenish(tx, user, lines));
  }
}
