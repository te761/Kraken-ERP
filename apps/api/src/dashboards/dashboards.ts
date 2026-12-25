/**
 * Dashboards wie in Grafana, eingebaut in Kraken:
 * - je App eine Übersicht (Standard aus defaults.ts, änderbar mit dashboard.manage)
 * - eigene Dashboards (dashboard.create), privat oder geteilt mit Rollen oder allen; Kopieren geht immer
 * - Panels ohne Code (Rechte wie in Listen) oder mit SQL (dashboard.sql, Nur-Lese-Anmeldung, reader.ts)
 * - Datenmodell für Entwickler: Tabellen, Spalten, Verweise mit den Beschriftungen aus Kraken
 */
import { Body, Controller, Delete, ForbiddenException, Get, HttpCode, Injectable, Logger, NotFoundException, OnModuleInit, Param, ParseIntPipe, Post, Put } from '@nestjs/common';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { getTableColumns } from 'drizzle-orm';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth';
import { UserError } from '../core/errors';
import { resolveOptions, type UserContext } from '../core/model';
import { isModelOn } from '../core/modules';
import { RecordsService } from '../core/records.service';
import { allModels, getModel, hasPermission, tableOf } from '../core/registry';
import { db } from '../db/client';
import { dashboards, roles, userRoles, users } from '../db/schema';
import { DEFAULT_DASHBOARDS } from './defaults';
import { areaPathOf, panelSchema, RANGES, canSeePanel, runModelQuery, runSql, type Panel, type QueryResult, type Range } from './query';
import { HIDDEN_COLUMNS, HIDDEN_TABLES, isReadableTable } from './access';
import { ReaderService } from './reader';
import { multiCompany, unscopedTables } from './company-scope';
import { errText } from '../core/logsafe';

type Dashboard = typeof dashboards.$inferSelect;

const has = (u: UserContext, p: string) => u.permissions.has('*') || u.permissions.has(p);
const manager = (u: UserContext) => has(u, 'dashboard.manage');

const dashboardInput = z.object({
  name: z.string().trim().min(1, 'Name fehlt').max(120),
  description: z.string().max(500).nullish(),
  visibility: z.enum(['private', 'roles', 'all']).default('private'),
  roleIds: z.array(z.number().int()).max(50).default([]),
  timeRange: z.enum(RANGES).default('30d'),
  panels: z.array(panelSchema).max(40).default([]),
});

@Injectable()
export class DashboardsService implements OnModuleInit {
  private readonly log = new Logger('Dashboards');

  async onModuleInit() {
    await this.seed().catch((e) => this.log.warn(`Standard-Dashboards: ${errText(e)}`));
  }

  /** Standard-Übersichten anlegen, die es noch nie gab (gelöschte bleiben weg) */
  async seed() {
    let n = 0;
    for (const [i, d] of DEFAULT_DASHBOARDS.entries()) {
      const key = d.app ? `app:${d.app}` : `example:${d.name}`;
      const r = await db
        .insert(dashboards)
        .values({
          name: d.name,
          description: d.description,
          app: d.app,
          appDefault: !!d.app,
          visibility: d.visibility ?? 'all',
          timeRange: d.timeRange,
          panels: d.panels,
          sequence: i,
          seedKey: key,
        })
        .onConflictDoNothing({ target: dashboards.seedKey })
        .returning({ id: dashboards.id });
      n += r.length;
    }
    if (n) this.log.log(`${n} Standard-Dashboard(s) angelegt`);
  }

  async roleIdsOf(user: UserContext) {
    return (await db.select({ id: userRoles.roleId }).from(userRoles).where(eq(userRoles.userId, user.id))).map((r) => r.id);
  }

  async visible(user: UserContext, d: Dashboard, myRoles?: number[]) {
    if (!d.active) return false;
    if (d.companyId != null && !user.companyIds.includes(d.companyId)) return false;
    if (manager(user) || d.ownerId === user.id || d.visibility === 'all') return true;
    if (d.visibility === 'roles') return d.roleIds.some((r) => (myRoles ?? []).includes(r));
    return false;
  }

  canEdit(user: UserContext, d: Dashboard) {
    if (manager(user)) return true;
    return !d.appDefault && d.ownerId === user.id && has(user, 'dashboard.create');
  }

  /** Panels, die die Person lesen darf; wer das Dashboard ändern darf, bekommt alle (sonst gingen sie beim Speichern verloren) */
  panelsFor(user: UserContext, d: Dashboard): Panel[] {
    const all = d.panels as Panel[];
    return this.canEdit(user, d) ? all : all.filter((p) => canSeePanel(user, p));
  }

  async load(user: UserContext, id: number) {
    const [d] = await db.select().from(dashboards).where(eq(dashboards.id, id));
    if (!d || !(await this.visible(user, d, await this.roleIdsOf(user)))) throw new NotFoundException({ message: 'Dashboard nicht gefunden' });
    return d;
  }
}

@Controller('dashboards')
export class DashboardsController {
  constructor(
    private readonly records: RecordsService,
    private readonly reader: ReaderService,
    private readonly service: DashboardsService,
  ) {}

  /** alle sichtbaren: eigene, geteilte, App-Übersichten (nur für Apps, die man sieht) */
  @Get()
  async list(@CurrentUser() user: UserContext) {
    const myRoles = await this.service.roleIdsOf(user);
    const apps = new Set(allModels().filter((m) => hasPermission(user.permissions, m.name, 'read') && isModelOn(m.name)).map((m) => m.app));
    const rows = await db
      .select({ d: dashboards, owner: users.name })
      .from(dashboards)
      .leftJoin(users, eq(users.id, dashboards.ownerId))
      .where(eq(dashboards.active, true))
      .orderBy(asc(dashboards.sequence), asc(dashboards.name));
    const out = [];
    for (const { d, owner } of rows) {
      if (!(await this.service.visible(user, d, myRoles))) continue;
      if (d.app && !apps.has(d.app)) continue;
      const canEdit = this.service.canEdit(user, d);
      const panels = this.service.panelsFor(user, d);
      // eine Übersicht, in der die Person nichts lesen darf, gehört nicht ins Menü
      if (!canEdit && !panels.length && (d.panels as Panel[]).length) continue;
      out.push({
        id: d.id,
        name: d.name,
        description: d.description,
        app: d.app,
        appDefault: d.appDefault,
        visibility: d.visibility,
        owner: owner ?? null,
        mine: d.ownerId === user.id,
        canEdit,
        panels: panels.length,
      });
    }
    return {
      items: out,
      can: { create: has(user, 'dashboard.create'), sql: has(user, 'dashboard.sql'), manage: manager(user) },
      roles: has(user, 'dashboard.create') ? await db.select({ id: roles.id, name: roles.name }).from(roles).orderBy(asc(roles.name)) : [],
    };
  }

  /** Datenmodell für SQL-Abfragen: was liegt wo, mit Beschriftungen aus Kraken */
  @Get('schema')
  async schema(@CurrentUser() user: UserContext) {
    if (!has(user, 'dashboard.sql')) throw new ForbiddenException('Keine Berechtigung (dashboard.sql)');
    const byTable = new Map(allModels().map((m) => [tableOf(m), m]));
    const cols = (await db.execute(sql`
      SELECT c.table_name AS t, c.column_name AS c, c.data_type AS type, c.is_nullable = 'YES' AS nullable,
             col_description(format('public.%I', c.table_name)::regclass, c.ordinal_position) AS comment
      FROM information_schema.columns c JOIN pg_tables p ON p.tablename = c.table_name AND p.schemaname = 'public'
      WHERE c.table_schema = 'public' ORDER BY c.table_name, c.ordinal_position`)).rows as { t: string; c: string; type: string; nullable: boolean; comment: string | null }[];
    // direkt aus dem Katalog: dieselbe Auskunft über information_schema brauchte bei 550 Verweisen über 5 Sekunden
    const fks = (await db.execute(sql`
      SELECT t.relname::text AS t, a.attname::text AS c, rt.relname::text AS rt, ra.attname::text AS rc
      FROM pg_constraint k
      JOIN pg_class t ON t.oid = k.conrelid
      JOIN pg_class rt ON rt.oid = k.confrelid
      CROSS JOIN LATERAL unnest(k.conkey, k.confkey) AS u(col, ref)
      JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.col
      JOIN pg_attribute ra ON ra.attrelid = k.confrelid AND ra.attnum = u.ref
      WHERE k.contype = 'f' AND k.connamespace = 'public'::regnamespace`)).rows as { t: string; c: string; rt: string; rc: string }[];
    const fk = new Map(fks.map((f) => [`${f.t}.${f.c}`, `${f.rt}.${f.rc}`]));
    const tables = new Map<string, { name: string; model: string | null; label: string | null; app: string | null; columns: unknown[] }>();
    for (const c of cols) {
      if (!isReadableTable(c.t) || HIDDEN_COLUMNS[c.t]?.includes(c.c)) continue;
      if (!tables.has(c.t)) {
        const m = byTable.get(c.t);
        tables.set(c.t, { name: c.t, model: m?.name ?? null, label: m?.labelPlural ?? null, app: m?.app ?? null, columns: [] });
      }
      const m = byTable.get(c.t);
      const field = m ? Object.entries(m.fields).find(([k, f]) => !f.custom && (getTableColumns(m.table) as Record<string, PgColumn>)[k]?.name === c.c) : undefined;
      const f = field?.[1];
      tables.get(c.t)!.columns.push({
        name: c.c,
        type: c.type,
        nullable: c.nullable,
        label: f?.label ?? null,
        field: field?.[0] ?? null,
        references: fk.get(`${c.t}.${c.c}`) ?? null,
        values: f?.type === 'selection' ? resolveOptions(f) : undefined,
      });
    }
    return {
      available: !this.reader.unavailable,
      reason: this.reader.unavailable,
      macros: [
        ['$__timeFilter(spalte)', 'Spalte liegt im gewählten Zeitraum'],
        ['$__from / $__to', 'Beginn / Ende des Zeitraums (timestamptz)'],
        ['$__interval', "'day', 'week' oder 'month' passend zum Zeitraum – für date_trunc($__interval, spalte)"],
        ['$__companies', 'Unternehmen der ansehenden Person (int[]) – company_id = ANY($__companies)'],
        ['$__user', 'Benutzer-Nummer der ansehenden Person'],
        ['$__areaFilter(spalte)', 'Spalte = oben gewählter Geschäftsbereich (bei „Alle Geschäftsbereiche“ immer wahr) – z. B. $__areaFilter(business_area_id)'],
        ['$__businessArea', 'gewählter Geschäftsbereich (int, NULL = alle)'],
      ],
      hidden: HIDDEN_TABLES.filter((t) => !t.startsWith('__')),
      tables: [...tables.values()],
    };
  }

  /** Übersicht einer App (für den Menüpunkt „Übersicht“) */
  @Get('app/:app')
  async forApp(@CurrentUser() user: UserContext, @Param('app') app: string) {
    const [d] = await db.select().from(dashboards).where(and(eq(dashboards.app, app), eq(dashboards.appDefault, true), eq(dashboards.active, true))).limit(1);
    if (!d || !(await this.service.visible(user, d, await this.service.roleIdsOf(user)))) throw new NotFoundException({ message: 'Keine Übersicht für diese App' });
    return this.read(user, d.id);
  }

  @Get(':id')
  async read(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    const d = await this.service.load(user, id);
    const panels = this.service.panelsFor(user, d);
    return { ...d, panels, hiddenPanels: (d.panels as Panel[]).length - panels.length, canEdit: this.service.canEdit(user, d), mine: d.ownerId === user.id };
  }

  @Post()
  async create(@CurrentUser() user: UserContext, @Body() body: unknown) {
    if (!has(user, 'dashboard.create')) throw new ForbiddenException('Keine Berechtigung (dashboard.create)');
    const p = this.parse(body);
    this.checkSql(user, p.panels, []);
    await this.checkCompanyScope(p.panels);
    const [d] = await db
      .insert(dashboards)
      .values({ ...p, description: p.description ?? null, ownerId: user.id, sequence: 500, createdBy: user.id, updatedBy: user.id })
      .returning();
    return d;
  }

  @Put(':id')
  async update(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    const d = await this.service.load(user, id);
    if (!this.service.canEdit(user, d)) throw new ForbiddenException('Dieses Dashboard ändert jemand anderes – kopieren und anpassen');
    const p = this.parse(body);
    this.checkSql(user, p.panels, d.panels as Panel[]);
    await this.checkCompanyScope(p.panels);
    const [r] = await db
      .update(dashboards)
      .set({ ...p, description: p.description ?? null, updatedAt: new Date(), updatedBy: user.id })
      .where(eq(dashboards.id, id))
      .returning();
    return r;
  }

  @Delete(':id')
  @HttpCode(200)
  async remove(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    const d = await this.service.load(user, id);
    if (!this.service.canEdit(user, d) || d.appDefault) throw new ForbiddenException('Übersichten der Apps lassen sich ändern, aber nicht löschen');
    if (d.seedKey) await db.update(dashboards).set({ active: false, updatedAt: new Date(), updatedBy: user.id }).where(eq(dashboards.id, id));
    else await db.delete(dashboards).where(eq(dashboards.id, id));
    return { message: 'Gelöscht' };
  }

  /** Kopie als eigenes, privates Dashboard */
  @Post(':id/copy')
  async copy(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    if (!has(user, 'dashboard.create')) throw new ForbiddenException('Keine Berechtigung (dashboard.create)');
    const d = await this.service.load(user, id);
    const [r] = await db
      .insert(dashboards)
      .values({
        name: `${d.name} (Kopie)`.slice(0, 120),
        description: d.description,
        visibility: 'private',
        timeRange: d.timeRange,
        panels: this.service.panelsFor(user, d),
        ownerId: user.id,
        sequence: 500,
        createdBy: user.id,
        updatedBy: user.id,
      })
      .returning();
    return r;
  }

  /**
   * Daten eines Panels. Gespeicherte Panels über dashboardId + panelId (SQL darf dann jede/r ansehen, die/der das
   * Dashboard sieht – geschrieben hat es jemand mit dashboard.sql); im Editor ein Panel direkt (SQL nur mit dashboard.sql).
   */
  @Post('query')
  @HttpCode(200)
  async query(@CurrentUser() user: UserContext, @Body() body: unknown) {
    const p = z
      .object({
        dashboardId: z.number().int().optional(),
        panelId: z.string().optional(),
        panel: panelSchema.optional(),
        range: z.enum(RANGES).default('30d'),
        businessAreaId: z.number().int().positive().nullable().optional(),
      })
      .safeParse(body);
    if (!p.success) throw new UserError(p.error.issues[0]?.message ?? 'Angaben unvollständig', 400);
    let panel: Panel | undefined;
    if (p.data.dashboardId && p.data.panelId) {
      const d = await this.service.load(user, p.data.dashboardId);
      panel = (d.panels as Panel[]).find((x) => x.id === p.data.panelId);
      if (!panel) throw new NotFoundException({ message: 'Panel nicht gefunden' });
    } else if (p.data.panel) {
      panel = p.data.panel;
      if (panel.source === 'sql' && !has(user, 'dashboard.sql')) throw new ForbiddenException('SQL-Abfragen nur mit dem Recht dashboard.sql');
    } else throw new UserError('Panel fehlt', 400);
    return this.run(user, panel, p.data.range as Range, p.data.businessAreaId ?? null);
  }

  private async run(user: UserContext, panel: Panel, range: Range, area: number | null) {
    if (panel.source === 'sql') {
      if (!panel.sql?.trim()) throw new UserError('SQL fehlt', 400, { sql: 'Pflicht' });
      const r: QueryResult = await runSql(this.reader, user, panel.sql, range, area);
      if ((await unscopedTables(panel.sql)).length && (await multiCompany())) r.allCompanies = true;
      // eine Abfrage ohne Platzhalter für den Geschäftsbereich zeigt weiter alles
      return area && !/\$__(areaFilter|businessArea)/.test(panel.sql) ? { ...r, areaIgnored: true } : r;
    }
    if (!panel.model) throw new UserError('Bereich fehlt', 400, { model: 'Pflicht' });
    const r = await runModelQuery(this.records, user, panel.model, panel.type, range, !!panel.options?.compare, area);
    const def = getModel(panel.model.model);
    return area && def && !areaPathOf(def) ? { ...r, areaIgnored: true } : r;
  }

  private parse(body: unknown) {
    const p = dashboardInput.safeParse(body);
    if (!p.success) {
      const issue = p.error.issues[0];
      throw new UserError(issue ? `${issue.path.join('.')}: ${issue.message}` : 'Angaben unvollständig', 400);
    }
    const ids = new Set<string>();
    for (const x of p.data.panels) {
      if (ids.has(x.id)) throw new UserError(`Panel-Kennung doppelt: ${x.id}`, 400);
      ids.add(x.id);
    }
    return p.data;
  }

  /**
   * SQL-Panels ohne $__companies, die Tabellen mit company_id lesen, zeigen allen Ansehenden die Daten aller Unternehmen.
   * Speichern nur mit ausdrücklicher Bestätigung (Option allCompanies), sonst Fehler mit den betroffenen Tabellen.
   */
  private async checkCompanyScope(panels: Panel[]) {
    for (const p of panels) {
      if (p.source !== 'sql' || !p.sql?.trim() || p.options?.allCompanies) continue;
      const t = await unscopedTables(p.sql);
      if (!t.length) continue;
      throw new UserError(
        `Panel „${p.title || p.id}“: Die Abfrage liest ${t.slice(0, 5).join(', ')}${t.length > 5 ? ' …' : ''} ohne Einschränkung auf die Unternehmen ` +
          'der ansehenden Person und zeigt damit allen, die das Dashboard sehen, die Daten aller Unternehmen. ' +
          'Bitte „company_id = ANY($__companies)“ ergänzen oder im Panel „zeigt alle Unternehmen“ bestätigen.',
        400,
        { sql: 'ohne $__companies' },
      );
    }
  }

  /** neue oder geänderte SQL-Abfragen nur mit dashboard.sql */
  private checkSql(user: UserContext, panels: Panel[], before: Panel[]) {
    if (has(user, 'dashboard.sql')) return;
    const known = new Set(before.filter((p) => p.source === 'sql').map((p) => p.sql));
    if (panels.some((p) => p.source === 'sql' && !known.has(p.sql))) throw new ForbiddenException('SQL-Abfragen schreiben nur Personen mit dem Recht dashboard.sql');
  }
}


