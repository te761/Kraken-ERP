/**
 * Vertriebsauswertung:
 *  - GET /api/leads/report?year=JJJJ   Leads je Geschäftsbereich und Quelle: offen, gewonnen, verloren, Abschlussquote,
 *                                     gewonnener Auftragswert, gewichtete offene Summe, Verlustgründe
 * Braucht Leserecht an Leads; gezählt wird in den gewählten Unternehmen.
 */
import { Controller, ForbiddenException, Get, Query } from '@nestjs/common';
import { CurrentUser } from '../auth/auth';
import type { UserContext } from '../core/model';
import { hasPermission } from '../core/registry';
import { db } from '../db/client';
import { leadReport } from '../models/leads';
import { ModuleOn } from '../core/modules';

@ModuleOn('sales')
@Controller('leads')
export class LeadsController {
  @Get('report')
  async report(@CurrentUser() user: UserContext, @Query('year') yearQ?: string) {
    if (!hasPermission(user.permissions, 'lead', 'read')) throw new ForbiddenException('Keine Berechtigung für die Vertriebsauswertung');
    const year = Number(yearQ) || new Date().getFullYear();
    return { year, ...(await leadReport(db, user.companyIds, year)) };
  }
}
