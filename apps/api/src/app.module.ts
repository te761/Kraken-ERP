import { MailerShutdown } from './notify/mailer';
import { Controller, Get, Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { sql } from 'drizzle-orm';
import { AuthController, AuthGuard, Public } from './auth/auth';
import { ErrorFilter } from './core/errors';
import { RecordsController } from './core/records.controller';
import { ViewsController } from './core/views.controller';
import { ApprovalsController } from './core/approvals.controller';
import { PrintLayoutController } from './core/printLayout.controller';
import { PrintDocumentController } from './core/printDocument.controller';
import { RecordsService } from './core/records.service';
import { RequestOnceInterceptor, RequestsController } from './core/requestOnce';
import { db } from './db/client';
import { FormsController } from './forms/forms.controller';
import { EventsController, EventsService } from './events/events';
import { ScanController } from './stock/scan';
import { InboxController } from './inbox/inbox.controller';
import { AttendanceController } from './attendance/attendance.controller';
import { LeaveController } from './attendance/leave.controller';
import { ExpenseController } from './expenses/expense.controller';
import { FleetController } from './fleet/fleet.controller';
import { SystemController } from './system/system.controller';
import { MapController } from './map/map.controller';
import { PerformanceController } from './performance/performance.controller';
import { PayrollController } from './attendance/payroll.controller';
import { MyTicketsController } from './helpdesk/mine';
import { QmController } from './qm/qm.controller';
import { LmsController } from './lms/lms.controller';
import { ScormController } from './lms/scorm.controller';
import { QmRiskController } from './qm/risk.controller';
import { NotificationsController } from './notify/notifications.controller';
import { MailController } from './notify/mail.controller';
import { SearchController, SearchService } from './search/search';
import { DashboardsController, DashboardsService } from './dashboards/dashboards';
import { ReaderService } from './dashboards/reader';
import { BankController } from './billing/bank.controller';
import { SheetsController } from './billing/sheets.controller';
import { AreasController } from './billing/areas.controller';
import { LeadsController } from './sales/leads.controller';
import { CalculationController } from './sales/calculation.controller';
import { PackagesController } from './packages/packages.controller';
import { ModulesController } from './core/modules.controller';
import { ProjectCostingController } from './projects/costing.controller';
import { ReplenishController } from './stock/replenish.controller';
import { PrivacyController } from './privacy/privacy.controller';
import { CalendarController } from './calendar/calendar.controller';
import { EquipmentController } from './equipment/equipment.controller';
import { LvController } from './billing/lv.controller';
import { AutomationController } from './automation/automation.controller';
import { AutomationService } from './automation/engine';

@Controller('health')
class HealthController {
  @Public()
  @Get()
  async health() {
    await db.execute(sql`select 1`);
    return { status: 'ok' };
  }
}

@Module({
  controllers: [HealthController, RequestsController, PrintLayoutController, PrintDocumentController, AuthController, RecordsController, FormsController, EventsController, ScanController, InboxController, AttendanceController, LeaveController, ExpenseController, FleetController, PerformanceController, MapController, SystemController, PayrollController, MyTicketsController, QmController, QmRiskController, LmsController, ScormController, NotificationsController, MailController, SearchController, DashboardsController, BankController, SheetsController, AreasController, LeadsController, CalculationController, PackagesController, ModulesController, ProjectCostingController, LvController, ReplenishController, PrivacyController, CalendarController, EquipmentController, AutomationController, ViewsController, ApprovalsController],
  providers: [
    RecordsService,
    EventsService,
    AutomationService,
    SearchService,
    ReaderService,
    DashboardsService,
    MailerShutdown,
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_INTERCEPTOR, useClass: RequestOnceInterceptor },
    { provide: APP_FILTER, useClass: ErrorFilter },
  ],
})
export class AppModule {}
