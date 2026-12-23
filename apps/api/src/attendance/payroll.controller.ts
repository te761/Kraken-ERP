/**
 * Lohnvorschau: zeigt vor dem Export, was in die LODAS-Datei geht (Stunden, Zuschläge, Auszahlungen, Kostenstellen, Spesen) und welche
 * Hinweise es gibt. Es wird nichts gespeichert und nichts als übergeben markiert.
 *  GET /api/payroll/preview?month=JJJJ-MM  (Recht payroll_export.create)
 */
import { BadRequestException, Controller, ForbiddenException, Get, Query } from '@nestjs/common';
import { CurrentUser } from '../auth/auth';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { ModuleOn } from '../core/modules';
import { db } from '../db/client';
import { buildLodasExport } from './lodas';
import { reviewHint } from './review';

@ModuleOn('payroll')
@Controller('payroll')
export class PayrollController {
  @Get('preview')
  async preview(@CurrentUser() user: UserContext, @Query('month') monthParam?: string) {
    if (!user.permissions.has('*') && !user.permissions.has('payroll_export.create')) throw new ForbiddenException('Keine Berechtigung');
    if (monthParam && !/^\d{4}-\d{2}$/.test(monthParam)) throw new BadRequestException('Monat im Format JJJJ-MM angeben');
    const n = new Date();
    const month = /^\d{4}-\d{2}$/.test(monthParam ?? '') ? `${monthParam}-01` : new Date(n.getFullYear(), n.getMonth() - 1, 1).toLocaleDateString('sv-SE');
    const review = await reviewHint(db, user, month);
    try {
      const r = await db.transaction((tx) => buildLodasExport(tx, user.companyId, month));
      return {
        month,
        review,
        mode: r.mode,
        employees: r.employees,
        lines: r.lines,
        hours: r.hours,
        surchargeHours: r.surchargeHours,
        payoutHours: r.payoutHours,
        bonusAmount: r.bonusAmount,
        absenceDays: r.absenceDays,
        expenseAmount: r.expenseAmount,
        summary: r.summary,
        warnings: r.warnings,
      };
    } catch (e) {
      if (e instanceof UserError) return { month, review, error: e.message };
      throw e;
    }
  }
}
