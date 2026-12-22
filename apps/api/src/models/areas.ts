/**
 * Geschäftsbereiche (Sparten, frei anlegbar oder aus Vorlagenpaketen),
 * Projektvorlagen mit Schritten und Fristen sowie Geräte mit Seriennummer beim Kunden.
 * Fristen, Fortschritt, Erinnerungen, Garantie und installierte Leistung rechnet die Datenbank (drizzle/0040_business_areas_logic.sql).
 */
import { and, asc, eq, isNotNull, sql } from 'drizzle-orm';
import type { Tx } from '../db/client';
import { businessAreas, devices, partners, projects, projectTemplates, projectTemplateSteps, tasks, taskStages } from '../db/schema';
import { UserError } from '../core/errors';
import { defineModel, Options, UserContext } from '../core/model';
import { nextSequence } from '../core/sequences';

export const STEP_KINDS: Options = [
  ['office', 'Büro'],
  ['field', 'Außendienst'],
  ['milestone', 'Meilenstein'],
];

export const DUE_FROM: Options = [
  ['none', 'keine Frist'],
  ['start', 'Tage ab Projektbeginn'],
  ['step', 'Tage nach Erledigung eines Schritts'],
];

export const businessAreaModel = defineModel({
  name: 'business_area',
  label: 'Geschäftsbereich',
  labelPlural: 'Geschäftsbereiche',
  app: 'Einstellungen',
  icon: 'sitemap',
  table: businessAreas,
  displayField: 'name',
  order: 'sequence',
  fields: {
    name: { label: 'Name', type: 'char', required: true, maxLength: 100, list: true, search: true },
    code: { label: 'Kürzel', type: 'char', maxLength: 20, list: true, search: true },
    costCenter: { label: 'Kostenstelle (DATEV KOST1)', type: 'char', maxLength: 36, list: true, help: 'Für Rechnungen, deren Projekt keine eigene Kostenstelle hat' },
    sequence: { label: 'Reihenfolge', type: 'int' },
    description: { label: 'Beschreibung', type: 'text' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', help: 'Leer = in allen Unternehmen' },
  },
});

export const projectTemplateModel = defineModel({
  name: 'project_template',
  label: 'Projektvorlage',
  labelPlural: 'Projektvorlagen',
  app: 'Einstellungen',
  icon: 'clipboard',
  table: projectTemplates,
  displayField: 'name',
  order: 'sequence',
  fields: {
    name: { label: 'Name', type: 'char', required: true, maxLength: 150, list: true, search: true },
    businessAreaId: { label: 'Geschäftsbereich', type: 'many2one', relation: 'business_area', list: true },
    sequence: { label: 'Reihenfolge', type: 'int' },
    description: { label: 'Beschreibung', type: 'text' },
    stepIds: { label: 'Schritte', type: 'one2many', relation: 'project_template_step', inverse: 'templateId' },
  },
});

export const projectTemplateStepModel = defineModel({
  name: 'project_template_step',
  label: 'Schritt',
  labelPlural: 'Schritte',
  app: 'Einstellungen',
  icon: 'check',
  table: projectTemplateSteps,
  displayField: 'name',
  order: 'sequence',
  hideInMenu: true,
  fields: {
    templateId: { label: 'Vorlage', type: 'many2one', relation: 'project_template', required: true },
    sequence: { label: 'Reihenfolge', type: 'int', list: true },
    name: { label: 'Schritt', type: 'char', required: true, maxLength: 250, list: true, search: true },
    kind: { label: 'Art', type: 'selection', required: true, options: STEP_KINDS, list: true },
    dueFrom: { label: 'Frist', type: 'selection', required: true, options: DUE_FROM, list: true },
    afterStepId: {
      label: 'nach Schritt',
      type: 'many2one',
      relation: 'project_template_step',
      list: true,
      showIf: { dueFrom: 'step' },
      domain: { templateId: 'templateId' },
    },
    dueDays: { label: 'Tage', type: 'int', list: true, showIf: { dueFrom: ['start', 'step'] } },
    formTemplateId: { label: 'Formular', type: 'many2one', relation: 'form_template', help: 'z. B. Inbetriebnahmeprotokoll – wird am Schritt vorgeschlagen' },
    description: { label: 'Hinweis', type: 'text' },
  },
  hooks: {
    beforeCreate(data) {
      data.kind ??= 'office';
      data.dueFrom ??= data.afterStepId ? 'step' : 'none';
    },
  },
});

const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** Schritte einer Vorlage als Aufgaben im Projekt anlegen (jeder Schritt nur einmal). */
export async function applyTemplate(tx: Tx, user: UserContext, projectId: number, templateId: number) {
  const [p] = await tx.select().from(projects).where(eq(projects.id, projectId));
  if (!p) throw new UserError('Projekt nicht gefunden', 404);
  const steps = await tx
    .select()
    .from(projectTemplateSteps)
    .where(eq(projectTemplateSteps.templateId, templateId))
    .orderBy(asc(projectTemplateSteps.sequence), asc(projectTemplateSteps.id));
  if (!steps.length) throw new UserError('Die Vorlage hat noch keine Schritte', 400);
  const existing = await tx
    .select({ stepId: tasks.templateStepId })
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), isNotNull(tasks.templateStepId)));
  const have = new Set(existing.map((e) => e.stepId));
  const [first] = await tx.select({ id: taskStages.id }).from(taskStages).where(eq(taskStages.active, true)).orderBy(asc(taskStages.sequence), asc(taskStages.id)).limit(1);
  const [partner] = p.partnerId ? await tx.select().from(partners).where(eq(partners.id, p.partnerId)) : [];
  let added = 0;
  for (const s of steps) {
    if (have.has(s.id)) continue;
    await tx.insert(tasks).values({
      number: await nextSequence(tx, 'task'),
      name: s.name,
      projectId,
      partnerId: p.partnerId,
      siteStreet: partner?.street ?? null,
      siteZip: partner?.zip ?? null,
      siteCity: partner?.city ?? null,
      stageId: first?.id ?? null,
      sequence: s.sequence,
      deadline: s.dueFrom === 'start' && p.startDate && s.dueDays != null ? addDays(p.startDate, s.dueDays) : null,
      description: s.description,
      templateStepId: s.id,
      formTemplateId: s.formTemplateId ?? null,
      companyId: p.companyId,
      createdBy: user.id,
      updatedBy: user.id,
    });
    added++;
  }
  return added;
}

export const deviceModel = defineModel({
  name: 'device',
  label: 'Gerät',
  labelPlural: 'Geräte beim Kunden',
  app: 'Projekte',
  icon: 'tag',
  table: devices,
  displayField: 'serialNumber',
  order: '-id',
  companyField: 'companyId',
  groups: [
    { key: 'main', label: 'Gerät' },
    { key: 'site', label: 'Standort' },
    { key: 'life', label: 'Einbau und Garantie' },
  ],
  fields: {
    productId: { label: 'Produkt', type: 'many2one', relation: 'product', required: true, list: true, search: true, group: 'main' },
    serialNumber: { label: 'Seriennummer', type: 'char', required: true, maxLength: 100, list: true, search: true, group: 'main', widget: 'scan', help: 'Eintippen, Handscanner oder Kamera' },
    kindId: { label: 'Art', type: 'many2one', relation: 'device_kind', list: true, group: 'main', help: 'Leer = aus dem Produkt' },
    powerKw: { label: 'Leistung (kW)', type: 'decimal', digits: 3, list: true, group: 'main', help: 'Leer = aus dem Produkt' },
    partnerId: { label: 'Kunde', type: 'many2one', relation: 'partner', list: true, search: true, group: 'site', help: 'Leer = aus Aufgabe/Projekt' },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', list: true, group: 'site' },
    taskId: { label: 'Aufgabe', type: 'many2one', relation: 'task', group: 'site', domain: { projectId: 'projectId' } },
    siteStreet: { label: 'Straße', type: 'char', search: true, group: 'site', help: 'Leer = Einsatzort der Aufgabe' },
    siteZip: { label: 'PLZ', type: 'char', maxLength: 20, group: 'site' },
    siteCity: { label: 'Ort', type: 'char', search: true, group: 'site' },
    installedOn: { label: 'Eingebaut am', type: 'date', list: true, group: 'life' },
    warrantyUntil: { label: 'Garantie bis', type: 'date', list: true, group: 'life', help: 'Leer = Einbau + Garantie des Produkts' },
    state: {
      label: 'Status',
      type: 'selection',
      options: [
        ['installed', 'Eingebaut'],
        ['removed', 'Ausgebaut'],
      ],
      readonly: true,
      list: true,
      group: 'life',
    },
    removedOn: { label: 'Ausgebaut am', type: 'date', readonly: true, group: 'life' },
    replacedById: { label: 'Ersetzt durch', type: 'many2one', relation: 'device', readonly: true, group: 'life' },
    note: { label: 'Bemerkung', type: 'text', group: 'life' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  hooks: {
    beforeCreate(data) {
      data.installedOn ??= new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
    },
  },
  actions: [
    {
      key: 'replace',
      label: 'Tauschen',
      visibleIf: { state: 'installed' },
      input: {
        serialNumber: { label: 'Seriennummer des neuen Geräts', type: 'char', required: true, maxLength: 100 },
        productId: { label: 'Produkt', type: 'many2one', relation: 'product', help: 'Leer = dasselbe Produkt' },
        date: { label: 'Getauscht am', type: 'date', required: true },
        reason: { label: 'Grund', type: 'char', maxLength: 200, help: 'z. B. Garantiefall, defekt' },
      },
      defaults: () => ({ date: new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' }) }),
      async run(record, input, ctx) {
        const [n] = await ctx.tx
          .insert(devices)
          .values({
            productId: (input.productId as number) || (record.productId as number),
            serialNumber: input.serialNumber as string,
            partnerId: record.partnerId as number | null,
            projectId: record.projectId as number | null,
            taskId: record.taskId as number | null,
            siteStreet: record.siteStreet as string | null,
            siteZip: record.siteZip as string | null,
            siteCity: record.siteCity as string | null,
            installedOn: input.date as string,
            companyId: record.companyId as number | null,
            note: input.reason ? `Ersatz für ${record.serialNumber}: ${input.reason}` : `Ersatz für ${record.serialNumber}`,
            createdBy: ctx.user.id,
            updatedBy: ctx.user.id,
          })
          .returning({ id: devices.id });
        await ctx.set({ state: 'removed', removedOn: input.date, replacedById: n.id });
        await ctx.note(`Getauscht gegen ${input.serialNumber}${input.reason ? ` (${input.reason})` : ''}.`);
        return { message: 'Getauscht', open: { model: 'device', id: n.id } };
      },
    },
  ],
});

/** Geschäftsbereich einer Rechnung: eigener, sonst der des Auftrags bzw. Projekts (gebuchte Rechnungen bleiben unverändert) */
export const AREA_OF = sql.raw(
  `coalesce(i.business_area_id, (SELECT business_area_id FROM sale_orders WHERE id = i.order_id), (SELECT business_area_id FROM projects WHERE id = i.project_id))`,
);

/** Auswertung je Geschäftsbereich: Angebote, Aufträge, Umsatz im Jahr (je Monat), offene Posten, aktive Projekte */
export async function areaReport(tx: Tx, companyIds: number[], year: number) {
  const ids = `{${companyIds.join(',')}}`;
  const res = await tx.execute(sql`
    WITH areas AS (
      SELECT id, name, code, sequence FROM business_areas WHERE active
      UNION ALL SELECT NULL, 'ohne Geschäftsbereich', NULL, 9999
    ),
    -- Bereich je Rechnung, Auftrag und Projekt genau einmal bestimmen und gruppieren (nicht je Bereich alle Belege durchsuchen)
    inv AS MATERIALIZED (
      SELECT ${AREA_OF} AS area, extract(month FROM i.invoice_date)::int AS m,
             sum(CASE WHEN i.kind = 'credit_note' THEN -i.amount_untaxed ELSE i.amount_untaxed END) AS net
      FROM invoices i
      WHERE i.state IN ('posted', 'paid', 'cancelled') AND i.invoice_date >= make_date(${year}::int, 1, 1) AND i.invoice_date < make_date(${year}::int + 1, 1, 1)
        AND i.company_id = ANY(${ids}::int[])
      GROUP BY 1, 2
    ),
    months AS MATERIALIZED (SELECT area, json_agg(json_build_array(m, net) ORDER BY m) AS months FROM inv GROUP BY 1),
    receivables AS MATERIALIZED (
      SELECT ${AREA_OF} AS area, sum(i.amount_residual) AS amount
      FROM invoices i
      WHERE i.kind = 'invoice' AND i.amount_total > 0 AND i.state = 'posted' AND i.company_id = ANY(${ids}::int[])
      GROUP BY 1
    ),
    orders AS MATERIALIZED (
      SELECT o.business_area_id AS area, sum(o.amount_untaxed) FILTER (WHERE o.state IN ('draft', 'sent')) AS quotes,
             sum(o.amount_untaxed - o.amount_invoiced) FILTER (WHERE o.state = 'confirmed') AS backlog
      FROM sale_orders o WHERE o.state IN ('draft', 'sent', 'confirmed') AND o.company_id = ANY(${ids}::int[])
      GROUP BY 1
    ),
    active_projects AS MATERIALIZED (
      SELECT p.business_area_id AS area, count(*)::int AS n, (count(*) FILTER (WHERE p.next_deadline < current_date))::int AS overdue
      FROM projects p WHERE p.active AND p.state = 'active' AND p.company_id = ANY(${ids}::int[])
      GROUP BY 1
    )
    SELECT a.id, a.name, a.code,
           (SELECT coalesce(sum(quotes), 0) FROM orders x WHERE x.area IS NOT DISTINCT FROM a.id) AS quotes,
           (SELECT coalesce(sum(backlog), 0) FROM orders x WHERE x.area IS NOT DISTINCT FROM a.id) AS backlog,
           (SELECT coalesce(sum(amount), 0) FROM receivables x WHERE x.area IS NOT DISTINCT FROM a.id) AS receivables,
           coalesce((SELECT n FROM active_projects x WHERE x.area IS NOT DISTINCT FROM a.id), 0) AS projects,
           coalesce((SELECT overdue FROM active_projects x WHERE x.area IS NOT DISTINCT FROM a.id), 0) AS overdue,
           coalesce((SELECT months FROM months x WHERE x.area IS NOT DISTINCT FROM a.id), '[]') AS months
    FROM areas a
    ORDER BY a.sequence, a.name`);
  return (res.rows as Record<string, unknown>[])
    .map((r) => {
      const months = Array(12).fill(0) as number[];
      for (const [m, net] of r.months as [number, string][]) months[m - 1] = Number(net);
      return {
        id: r.id as number | null,
        name: r.name as string,
        code: r.code as string | null,
        quotes: Number(r.quotes),
        backlog: Number(r.backlog),
        receivables: Number(r.receivables),
        projects: r.projects as number,
        overdue: r.overdue as number,
        months,
        revenue: months.reduce((a, b) => a + b, 0),
      };
    })
    .filter((r) => r.id !== null || r.revenue || r.quotes || r.backlog || r.receivables || r.projects);
}
