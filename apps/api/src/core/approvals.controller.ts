/**
 * Freigaben am Datensatz (Leiste im Formular): Stand je Knopf, Freigabe anfragen, freigeben, ablehnen, zurückziehen.
 * Die Regeln und Prüfungen stehen in core/approvals.ts; wer freigeben darf, prüft die Datenbank.
 */
import { Body, Controller, ForbiddenException, Get, HttpCode, Logger, NotFoundException, Param, ParseIntPipe, Post } from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth';
import { db } from '../db/client';
import { modelFor, requiresOk } from './access';
import { approvalStatus, type CreatedRequest, type Decided, type Decision, decideApproval, notifyApprovers, notifyRequester, requestApproval } from './approvals';
import { errText } from './logsafe';
import type { UserContext } from './model';
import { isModuleOn } from './modules';
import { RecordsService } from './records.service';
import { hasPermission } from './registry';
import { userTransaction } from './userTransaction';

const noteBody = z.object({ note: z.string().max(2000).default('') });
const DECISIONS: Record<string, Decision> = { approve: 'approved', reject: 'rejected', withdraw: 'withdrawn' };

@Controller('approvals')
export class ApprovalsController {
  private readonly log = new Logger('Freigaben');

  constructor(private readonly records: RecordsService) {}

  @Get('record/:model/:id')
  async status(@CurrentUser() user: UserContext, @Param('model') model: string, @Param('id', ParseIntPipe) id: number) {
    const def = modelFor(model, user, 'read');
    const row = await this.records.fetchRow(db, def, user, id);
    return { actions: await approvalStatus(db, def, user, row, this.records.approvalFilter(user)) };
  }

  @Post('record/:model/:id/:action/request')
  @HttpCode(200)
  async request(
    @CurrentUser() user: UserContext,
    @Param('model') model: string,
    @Param('id', ParseIntPipe) id: number,
    @Param('action') key: string,
    @Body() body: unknown,
  ) {
    const def = modelFor(model, user, 'read');
    const action = def.actions?.find((a) => a.key === key && (!a.module || isModuleOn(a.module)));
    if (!action) throw new NotFoundException({ message: `Aktion "${key}" gibt es nicht` });
    // anfragen darf, wer den Knopf drücken dürfte
    if (!hasPermission(user.permissions, def.name, action.permission ?? 'write') || !requiresOk(user, action.requires)) {
      throw new ForbiddenException({ message: 'Dafür fehlen Ihnen die Rechte' });
    }
    const note = noteBody.parse(body ?? {}).note.trim();
    let created: CreatedRequest[] = [];
    let name = '';
    await userTransaction(user, async (tx) => {
      const row = await this.records.fetchRow(tx, def, user, id, true);
      name = String(row[def.displayField] ?? `${def.label} #${id}`);
      created = await requestApproval(tx, def, user, row, key, note, this.records.approvalFilter(user));
    });
    await notifyApprovers(user, created, { model: def.name, id, name }, action.label, note).catch((e) => this.log.error(errText(e)));
    return { message: created.length === 1 ? 'Freigabe angefragt' : `${created.length} Freigaben angefragt` };
  }

  @Post(':id/:decision')
  @HttpCode(200)
  async decide(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Param('decision') decision: string, @Body() body: unknown) {
    const state = DECISIONS[decision];
    if (!state) throw new NotFoundException({ message: 'Unbekannte Entscheidung' });
    const note = noteBody.parse(body ?? {}).note;
    let d: Decided | undefined;
    await userTransaction(user, async (tx) => {
      d = await decideApproval(tx, user, id, state, note);
    });
    await notifyRequester(user, d!).catch((e) => this.log.error(errText(e)));
    return { message: state === 'approved' ? 'Freigegeben' : state === 'rejected' ? 'Abgelehnt' : 'Zurückgezogen' };
  }
}
