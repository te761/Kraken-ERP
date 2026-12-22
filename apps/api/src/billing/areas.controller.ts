/**
 * Auswertung je Geschäftsbereich:
 *  - GET /api/business-areas/report?year=JJJJ   Angebote, Auftragsbestand, Umsatz je Monat, offene Posten, aktive Projekte
 * Braucht Leserecht an Rechnungen oder Aufträgen; gezählt wird in den gewählten Unternehmen.
 */
import { Controller, ForbiddenException, Get, Query } from '@nestjs/common';
import { CurrentUser } from '../auth/auth';
import type { UserContext } from '../core/model';
import { hasPermission } from '../core/registry';
import { db } from '../db/client';
import { areaReport } from '../models/areas';
import { ModuleOn } from '../core/modules';

@ModuleOn('areas')
@Controller('business-areas')
export class AreasController {
  @Get('report')
  async report(@CurrentUser() user: UserContext, @Query('year') yearQ?: string) {
    if (!hasPermission(user.permissions, 'invoice', 'read') && !hasPermission(user.permissions, 'sale_order', 'read')) {
      throw new ForbiddenException('Keine Berechtigung für die Auswertung');
    }
    const asked = Number(yearQ);
    const year = Number.isInteger(asked) && asked >= 1900 && asked <= 9999 ? asked : new Date().getFullYear();
    return { year, areas: await areaReport(db, user.companyIds, year) };
  }
}
