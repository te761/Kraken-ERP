/**
 * Nachkalkulation (Berechnung in costing.ts):
 *  - GET /api/projects/costing?f.state=active&f.businessAreaId=…&q=…   Übersicht: Erlöse, Kosten, Ergebnis je Projekt
 *  - GET /api/projects/:id/costing                                     ein Projekt mit Lohn je Mitarbeiter, Material, Belegen
 * Braucht Leserecht an Projekten und das Recht „project.costing“. Welche Projekte erscheinen, entscheiden dieselben
 * Regeln wie in der Projektliste (Unternehmen, Filter, Suche).
 */
import { Controller, ForbiddenException, Get, Param, ParseIntPipe, Query } from '@nestjs/common';
import { CurrentUser } from '../auth/auth';
import type { UserContext } from '../core/model';
import { getModel, hasPermission } from '../core/registry';
import { RecordsService } from '../core/records.service';
import { db } from '../db/client';
import { costingDetail, costingSummaries } from './costing';

/** so viele Projekte rechnet die Übersicht auf einmal (sonst Filter enger stellen) */
export const COSTING_LIST_MAX = 500;

type Row = Record<string, unknown>;

function mayCost(user: UserContext) {
  if (!hasPermission(user.permissions, 'project', 'read') || !hasPermission(user.permissions, 'project', 'costing')) {
    throw new ForbiddenException('Keine Berechtigung für die Nachkalkulation (Recht „project.costing“)');
  }
}

/** Belege aller freigeschalteten Unternehmen zählen, auch wenn die Oberfläche gerade nur eines anzeigt */
const docCompanies = (user: UserContext) => user.allCompanyIds ?? user.companyIds;

function head(p: Row) {
  const d = (p._display ?? {}) as Record<string, string | undefined>;
  return {
    id: p.id as number,
    name: p.name as string,
    code: (p.code as string | null) ?? null,
    state: p.state as string,
    partner: d.partnerId ?? null,
    partnerId: (p.partnerId as number | null) ?? null,
    businessArea: d.businessAreaId ?? null,
    manager: d.managerId ?? null,
    startDate: (p.startDate as string | null) ?? null,
    endDate: (p.endDate as string | null) ?? null,
  };
}

@Controller('projects')
export class ProjectCostingController {
  constructor(private readonly records: RecordsService) {}

  @Get('costing')
  async list(@CurrentUser() user: UserContext, @Query() query: Record<string, unknown>) {
    mayCost(user);
    const filters: Record<string, string> = {};
    for (const [k, v] of Object.entries(query)) if (k.startsWith('f.') && typeof v === 'string' && v !== '') filters[k.slice(2)] = v;
    const res = await this.records.list(getModel('project')!, user, {
      q: typeof query.q === 'string' ? query.q : undefined,
      filters,
      active: 'true',
      sort: 'name',
      limit: COSTING_LIST_MAX,
      offset: 0,
    });
    const items = res.items as Row[];
    const sums = await costingSummaries(db, items.map((p) => p.id as number), docCompanies(user));
    return {
      items: items.map((p) => ({ ...head(p), ...sums.get(p.id as number)! })),
      total: res.total,
      truncated: res.total > items.length,
    };
  }

  @Get(':id/costing')
  async detail(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    mayCost(user);
    const p = await this.records.read(getModel('project')!, user, id); // prüft Unternehmen und Existenz
    return { project: head(p), ...(await costingDetail(db, id, docCompanies(user))) };
  }
}
