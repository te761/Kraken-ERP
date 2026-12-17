/**
 * Vertrieb: Leads (Anfragen) von Privat- und Geschäftskunden bis zum Auftrag.
 * Phasen, Status, Wahrscheinlichkeit, Vorrücken, Gewinnen beim Beauftragen und Wiedervorlagen rechnet die Datenbank
 * (Migration 0042); hier stehen Felder, Knöpfe und die Auswertung.
 */
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Tx } from '../db/client';
import { leadLostReasons, leads, leadSources, leadStages, partners, projects, projectTemplates, saleOrderLines, saleOrders } from '../db/schema';
import { UserError } from '../core/errors';
import { ActionContext, defineModel, Options } from '../core/model';
import { anonymizedAtField, privacyAction } from './privacy';
import { today } from '../billing/payments';
import { applyTemplate } from './areas';
import { expiredQuote, leadSiblings, saleOrderModel } from './billing';
import { partnerModel } from './contacts';

export const CUSTOMER_TYPES: Options = [
  ['private', 'Privatkunde'],
  ['business', 'Geschäftskunde'],
];

const STAGE_KINDS: Options = [
  ['open', 'Offen'],
  ['visit', 'Vor-Ort-Termin'],
  ['quote', 'Angebot'],
  ['won', 'Gewonnen'],
  ['lost', 'Verloren'],
];

const stageOf = async (tx: Tx, kind: string) => {
  const res = await tx.execute(sql`SELECT lead_stage_of(${kind}) AS id`);
  const id = (res.rows[0] as { id: number | null }).id;
  if (!id) throw new UserError(`Es gibt keine aktive Phase „${STAGE_KINDS.find(([k]) => k === kind)?.[1] ?? kind}“`, 400);
  return id;
};

export const leadStageModel = defineModel({
  name: 'lead_stage',
  label: 'Vertriebsphase',
  labelPlural: 'Vertriebsphasen',
  app: 'Vertrieb',
  icon: 'columns',
  table: leadStages,
  displayField: 'name',
  order: 'sequence',
  fields: {
    name: { label: 'Name', type: 'char', required: true, list: true, search: true },
    sequence: { label: 'Reihenfolge', type: 'int', list: true },
    kind: {
      label: 'Art',
      type: 'selection',
      required: true,
      list: true,
      options: STAGE_KINDS,
      help: 'Vor-Ort-Termin und Angebot: dahin rückt ein Lead von selbst vor. Gewonnen/Verloren schließen den Lead ab.',
    },
    probability: { label: 'Wahrscheinlichkeit (%)', type: 'int', list: true, help: 'Wird gesetzt, wenn ein Lead in diese Phase kommt' },
    folded: { label: 'Im Board eingeklappt', type: 'bool' },
  },
});

export const leadSourceModel = defineModel({
  name: 'lead_source',
  label: 'Quelle',
  labelPlural: 'Quellen',
  app: 'Vertrieb',
  icon: 'tag',
  table: leadSources,
  displayField: 'name',
  order: 'sequence',
  fields: {
    name: { label: 'Name', type: 'char', required: true, list: true, search: true },
    sequence: { label: 'Reihenfolge', type: 'int', list: true },
  },
});

export const leadLostReasonModel = defineModel({
  name: 'lead_lost_reason',
  label: 'Verlustgrund',
  labelPlural: 'Verlustgründe',
  app: 'Vertrieb',
  icon: 'alert',
  table: leadLostReasons,
  displayField: 'name',
  order: 'sequence',
  fields: {
    name: { label: 'Name', type: 'char', required: true, list: true, search: true },
    sequence: { label: 'Reihenfolge', type: 'int', list: true },
  },
});

/** Kontakt aus den Angaben der Anfrage anlegen (Geschäftskunde: Firma + Ansprechpartner) */
async function ensurePartner(record: Record<string, unknown>, ctx: ActionContext): Promise<number> {
  if (record.partnerId) return record.partnerId as number;
  const business = record.customerType === 'business';
  const name = (business ? record.companyName : record.contactName ?? record.companyName) as string | null;
  if (!name) throw new UserError(business ? 'Bitte zuerst die Firma angeben' : 'Bitte zuerst den Namen angeben', 400);
  const insert = async (data: Record<string, unknown>) => {
    await partnerModel.hooks!.beforeCreate!(data, ctx);
    const [p] = await ctx.tx
      .insert(partners)
      .values({ ...(data as typeof partners.$inferInsert), createdBy: ctx.user.id, updatedBy: ctx.user.id })
      .returning({ id: partners.id });
    return p.id;
  };
  const address = { street: (record.street as string) ?? null, zip: (record.zip as string) ?? null, city: (record.city as string) ?? null };
  const id = await insert({
    name,
    isCompany: business,
    isCustomer: true,
    email: (record.email as string) ?? null,
    phone: (record.phone as string) ?? null,
    ...address,
    companyId: (record.companyId as number) ?? ctx.user.companyId,
  });
  if (business && record.contactName) {
    await insert({
      name: record.contactName,
      isCompany: false,
      parentId: id,
      email: (record.email as string) ?? null,
      phone: (record.phone as string) ?? null,
      ...address,
      companyId: (record.companyId as number) ?? ctx.user.companyId,
    });
  }
  await ctx.set({ partnerId: id });
  await ctx.note(`Kontakt „${name}“ angelegt.`);
  return id;
}

export const leadModel = defineModel({
  name: 'lead',
  label: 'Lead',
  labelPlural: 'Leads',
  app: 'Vertrieb',
  icon: 'funnel',
  table: leads,
  displayField: 'name',
  order: '-id',
  companyField: 'companyId',
  defaultView: 'kanban',
  kanban: {
    groupBy: 'stageId',
    fields: ['number', 'customerType', 'businessAreaId', 'city', 'expectedRevenue', 'nextActionOn', 'userId'],
    date: 'nextActionOn',
    people: 'userId',
    doneIf: { state: ['won', 'lost'] },
  },
  calendar: { start: 'siteVisitAt', title: ['name', 'city'], color: 'userId', filter: 'userId', initial: 'week', muted: { field: 'state', values: ['won', 'lost'] }, holidays: true },
  groups: [
    { key: 'main', label: 'Anfrage' },
    { key: 'contact', label: 'Kontakt' },
    { key: 'sales', label: 'Vertrieb' },
    { key: 'quotes', label: 'Angebote' },
    { key: 'result', label: 'Ergebnis' },
    { key: 'notes', label: 'Anfrage im Wortlaut / Notizen' },
  ],
  fields: {
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    name: { label: 'Betreff', type: 'char', maxLength: 200, list: true, search: true, group: 'main', help: 'Leer = Geschäftsbereich und Name des Kunden' },
    customerType: { label: 'Kundenart', type: 'selection', required: true, list: true, options: CUSTOMER_TYPES, group: 'main', help: 'Folgt dem Kontakt, wenn einer gewählt ist' },
    businessAreaId: { label: 'Geschäftsbereich', type: 'many2one', relation: 'business_area', list: true, group: 'main' },
    sourceId: { label: 'Quelle', type: 'many2one', relation: 'lead_source', list: true, group: 'main' },
    stageId: { label: 'Phase', type: 'many2one', relation: 'lead_stage', list: true, group: 'main' },
    state: {
      label: 'Status',
      type: 'selection',
      readonly: true,
      list: true,
      group: 'main',
      options: [
        ['open', 'Offen'],
        ['won', 'Gewonnen'],
        ['lost', 'Verloren'],
      ],
    },
    userId: { label: 'Verantwortlich', type: 'many2one', relation: 'user', list: true, group: 'main', help: 'Bekommt die Wiedervorlagen; leer = alle im Vertrieb' },
    partnerId: { label: 'Kontakt', type: 'many2one', relation: 'partner', list: true, group: 'contact', help: 'Leer = wird beim ersten Angebot aus den Angaben unten angelegt' },
    companyName: { label: 'Firma', type: 'char', maxLength: 200, search: true, group: 'contact', showIf: { customerType: 'business' } },
    contactName: { label: 'Name / Ansprechpartner', type: 'char', maxLength: 200, list: true, search: true, group: 'contact' },
    email: { label: 'E-Mail', type: 'email', search: true, group: 'contact' },
    phone: { label: 'Telefon', type: 'phone', search: true, group: 'contact' },
    street: { label: 'Straße und Hausnummer', type: 'char', maxLength: 200, group: 'contact' },
    zip: { label: 'PLZ', type: 'char', maxLength: 20, group: 'contact' },
    city: { label: 'Ort', type: 'char', maxLength: 100, list: true, search: true, group: 'contact' },
    expectedRevenue: { label: 'Erwarteter Umsatz (netto)', type: 'money', list: true, group: 'sales', help: 'Schätzung; sobald es ein Angebot gibt, die Angebotssumme' },
    quotedAmount: { label: 'Angebotssumme (netto)', type: 'money', readonly: true, list: true, group: 'sales', help: 'Höchstes gültiges Angebot – Varianten werden nicht addiert' },
    probability: { label: 'Wahrscheinlichkeit (%)', type: 'int', group: 'sales', help: 'Kommt aus der Phase, kann angepasst werden' },
    expectedClose: { label: 'Abschluss erwartet', type: 'date', group: 'sales' },
    siteVisitAt: { label: 'Vor-Ort-Termin', type: 'datetime', list: true, group: 'sales' },
    nextActionOn: { label: 'Wiedervorlage am', type: 'date', list: true, group: 'sales' },
    nextAction: { label: 'Wiedervorlage: was ist zu tun', type: 'char', maxLength: 200, group: 'sales' },
    orderIds: { label: 'Angebote', type: 'one2many', relation: 'sale_order', inverse: 'leadId', group: 'quotes' },
    orderId: { label: 'Auftrag', type: 'many2one', relation: 'sale_order', readonly: true, group: 'result', showIf: { state: 'won' } },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', readonly: true, group: 'result', showIf: { state: 'won' } },
    lostReasonId: { label: 'Verlustgrund', type: 'many2one', relation: 'lead_lost_reason', list: true, group: 'result', showIf: { state: 'lost' } },
    lostNote: { label: 'Bemerkung zum Verlust', type: 'char', maxLength: 500, group: 'result', showIf: { state: 'lost' } },
    closedAt: { label: 'Abgeschlossen am', type: 'datetime', readonly: true, group: 'result', showIf: { state: ['won', 'lost'] } },
    description: { label: 'Anfrage', type: 'text', search: true, group: 'notes' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
    anonymizedAt: anonymizedAtField('main'),
  },
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('lead');
      data.userId ??= ctx.user.id;
    },
  },
  actions: [
    {
      key: 'quote',
      label: 'Angebot erstellen',
      primary: true,
      visibleIf: { state: 'open' },
      input: {
        name: { label: 'Bezeichnung', type: 'char', maxLength: 200 },
        variant: {
          label: 'Neben anderen Angeboten des Leads',
          type: 'selection',
          help: 'Ohne Angabe: Variante (wie bisher)',
          options: [
            ['variant', 'Variante – Alternative (z. B. mit und ohne Speicher): wird eine beauftragt, verfallen die anderen Varianten'],
            ['separate', 'Eigene Leistung (z. B. anderes Gewerk): bleibt offen, wenn ein anderes Angebot beauftragt wird'],
          ],
        },
        billingMethod: {
          label: 'Abrechnung',
          type: 'selection',
          required: true,
          options: [
            ['ordered', 'Nach Auftrag (Festpreis / Pauschal)'],
            ['measured', 'Nach Aufmaß (Einheitspreise)'],
          ],
        },
      },
      async defaults(record, ctx) {
        const [{ n }] = await ctx.tx
          .select({ n: sql<number>`count(*)::int` })
          .from(saleOrders)
          .where(and(eq(saleOrders.leadId, record.id as number), eq(saleOrders.active, true)));
        const base = (record.name as string) ?? '';
        return { name: n ? `${base} – Variante ${String.fromCharCode(65 + n)}` : base, billingMethod: 'ordered', variant: 'variant' };
      },
      async run(record, input, ctx) {
        const partnerId = await ensurePartner(record, ctx);
        const data: Record<string, unknown> = {
          name: (input.name as string) || record.name,
          partnerId,
          leadId: record.id,
          // Variante oder eigene Leistung: entscheidet, ob es beim Beauftragen eines anderen Angebots storniert wird (Logikprüfung 2, Punkt 11)
          leadVariant: input.variant !== 'separate',
          businessAreaId: record.businessAreaId ?? null,
          billingMethod: input.billingMethod ?? 'ordered',
          validUntil: new Date(Date.now() + 30 * 86_400_000).toLocaleDateString('sv-SE'),
          companyId: record.companyId ?? ctx.user.companyId,
        };
        await saleOrderModel.hooks!.beforeCreate!(data, ctx);
        const [o] = await ctx.tx
          .insert(saleOrders)
          .values({ ...(data as typeof saleOrders.$inferInsert), createdBy: ctx.user.id, updatedBy: ctx.user.id })
          .returning({ id: saleOrders.id, number: saleOrders.number });
        await ctx.note(`Angebot ${o.number} erstellt.`);
        return { message: `Angebot ${o.number} erstellt – jetzt Positionen erfassen (Wahlpositionen mit Haken „Wahlposition“)`, open: { model: 'sale_order', id: o.id } };
      },
    },
    {
      key: 'won',
      label: 'Auftrag erhalten',
      primary: true,
      visibleIf: { state: 'open' },
      input: {
        orderId: { label: 'Angenommenes Angebot', type: 'many2one', relation: 'sale_order', required: true, domain: { leadId: 'id' } },
        createProject: { label: 'Projekt anlegen', type: 'bool' },
        templateId: {
          label: 'Projektvorlage',
          type: 'many2one',
          relation: 'project_template',
          domain: { businessAreaId: 'businessAreaId' },
          showIf: { createProject: true },
          help: 'Legt die Schritte mit Fristen als Aufgaben an',
        },
        startDate: { label: 'Projektbeginn', type: 'date', showIf: { createProject: true } },
        managerId: { label: 'Projektleitung', type: 'many2one', relation: 'employee', showIf: { createProject: true } },
      },
      async defaults(record, ctx) {
        const quotes = await ctx.tx
          .select({ id: saleOrders.id, state: saleOrders.state })
          .from(saleOrders)
          .where(and(eq(saleOrders.leadId, record.id as number), inArray(saleOrders.state, ['draft', 'sent']), eq(saleOrders.active, true)))
          .orderBy(desc(saleOrders.id));
        const sent = quotes.filter((q) => q.state === 'sent');
        const [tpl] = record.businessAreaId
          ? await ctx.tx
              .select({ id: projectTemplates.id })
              .from(projectTemplates)
              .where(and(eq(projectTemplates.businessAreaId, record.businessAreaId as number), eq(projectTemplates.active, true)))
              .orderBy(asc(projectTemplates.sequence), asc(projectTemplates.id))
              .limit(1)
          : [];
        return {
          orderId: quotes.length === 1 ? quotes[0].id : sent.length === 1 ? sent[0].id : null,
          createProject: true,
          templateId: tpl?.id ?? null,
          startDate: today(),
        };
      },
      async run(record, input, ctx) {
        const [o] = await ctx.tx.select().from(saleOrders).where(eq(saleOrders.id, input.orderId as number));
        if (!o || o.leadId !== record.id) throw new UserError('Das Angebot gehört nicht zu diesem Lead', 400, { orderId: 'Anderes Angebot wählen' });
        if (!['draft', 'sent'].includes(o.state)) throw new UserError(`Das Angebot ${o.number} ist ${o.state === 'cancel' ? 'storniert' : 'schon beauftragt'}`, 409, { orderId: 'Anderes Angebot wählen' });
        const [line] = await ctx.tx
          .select({ id: saleOrderLines.id })
          .from(saleOrderLines)
          .where(and(eq(saleOrderLines.orderId, o.id), eq(saleOrderLines.active, true), eq(saleOrderLines.optional, false), eq(saleOrderLines.displayType, 'item')))
          .limit(1);
        if (!line) throw new UserError(`Das Angebot ${o.number} hat noch keine (festen) Positionen`, 400, { orderId: 'Positionen fehlen' });
        let projectId = o.projectId;
        let steps = 0;
        if (input.createProject && !projectId) {
          const [p] = await ctx.tx
            .insert(projects)
            .values({
              name: o.name || (record.name as string),
              partnerId: o.partnerId,
              businessAreaId: o.businessAreaId ?? (record.businessAreaId as number) ?? null,
              templateId: (input.templateId as number) ?? null,
              startDate: (input.startDate as string) ?? today(),
              managerId: (input.managerId as number) ?? null,
              state: 'active',
              companyId: o.companyId,
              createdBy: ctx.user.id,
              updatedBy: ctx.user.id,
            })
            .returning({ id: projects.id });
          projectId = p.id;
          if (input.templateId) steps = await applyTemplate(ctx.tx, ctx.user, p.id, input.templateId as number);
        }
        // Beauftragen: die Datenbank setzt den Lead auf gewonnen, storniert die anderen Varianten (eigene Leistungen bleiben offen)
        // und entfernt offene Wahlpositionen
        const others = await leadSiblings(ctx.tx, o);
        await ctx.tx.update(saleOrders).set({ state: 'confirmed', projectId, updatedBy: ctx.user.id, updatedAt: new Date() }).where(eq(saleOrders.id, o.id));
        const late = expiredQuote(o.validUntil);
        await ctx.note(`Auftrag erhalten: ${o.number}${projectId && projectId !== o.projectId ? ` – Projekt angelegt${steps ? ` mit ${steps} Schritten` : ''}` : ''}.${others ? ` ${others}.` : ''}${late ? ` ${late}.` : ''}`);
        return {
          message: `Gewonnen – ${o.number} ist beauftragt${projectId && projectId !== o.projectId ? `, Projekt${steps ? ` mit ${steps} Schritten` : ''} angelegt` : ''}${others ? `. ${others}` : ''}${late ? `. ${late}` : ''}`,
          open: projectId && projectId !== o.projectId ? { model: 'project', id: projectId } : { model: 'sale_order', id: o.id },
        };
      },
    },
    {
      key: 'visit',
      label: 'Vor-Ort-Termin',
      visibleIf: { state: 'open' },
      input: {
        siteVisitAt: { label: 'Termin', type: 'datetime', required: true },
        userId: { label: 'Wer fährt hin', type: 'many2one', relation: 'user' },
      },
      defaults: (record) => ({ siteVisitAt: record.siteVisitAt ?? null, userId: record.userId ?? null }),
      async run(_record, input, ctx) {
        await ctx.set({ siteVisitAt: input.siteVisitAt, ...(input.userId ? { userId: input.userId } : {}) });
        const at = new Date(input.siteVisitAt as string).toLocaleString('de-DE', { timeZone: 'Europe/Berlin', dateStyle: 'short', timeStyle: 'short' });
        await ctx.note(`Vor-Ort-Termin am ${at}.`);
        return `Vor-Ort-Termin am ${at} eingetragen`;
      },
    },
    {
      key: 'followup',
      label: 'Wiedervorlage',
      visibleIf: { state: 'open' },
      input: {
        nextActionOn: { label: 'Am', type: 'date', required: true },
        nextAction: { label: 'Was ist zu tun', type: 'char', maxLength: 200, help: 'z. B. „Nachfassen, ob Förderbescheid da ist“' },
      },
      defaults: (record) => ({
        nextActionOn: record.nextActionOn ?? new Date(Date.now() + 7 * 86_400_000).toLocaleDateString('sv-SE'),
        nextAction: record.nextAction ?? null,
      }),
      async run(_record, input, ctx) {
        await ctx.set({ nextActionOn: input.nextActionOn, nextAction: input.nextAction ?? null });
        return `Wiedervorlage am ${new Date(`${input.nextActionOn as string}T12:00:00`).toLocaleDateString('de-DE')}`;
      },
    },
    {
      key: 'lost',
      label: 'Verloren',
      visibleIf: { state: 'open' },
      input: {
        lostReasonId: { label: 'Grund', type: 'many2one', relation: 'lead_lost_reason', required: true },
        lostNote: { label: 'Bemerkung', type: 'char', maxLength: 500 },
      },
      async run(_record, input, ctx) {
        await ctx.set({ stageId: await stageOf(ctx.tx, 'lost'), lostReasonId: input.lostReasonId, lostNote: input.lostNote ?? null });
        return 'Als verloren abgelegt – offene Angebote wurden storniert';
      },
    },
    {
      key: 'reopen',
      label: 'Wieder öffnen',
      visibleIf: { state: 'lost' },
      async run(_record, _input, ctx) {
        await ctx.set({ stageId: await stageOf(ctx.tx, 'open') });
        return 'Lead wieder offen';
      },
    },
    privacyAction('lead'),
  ],
});

/**
 * Auswertung: Leads eines Jahres (nach Eingang) je Geschäftsbereich und je Quelle –
 * Anzahl, offen/gewonnen/verloren, Abschlussquote (gewonnen ÷ entschieden), gewonnener Auftragswert,
 * gewichtete offene Summe (Angebot oder Schätzung × Wahrscheinlichkeit), Verlustgründe.
 */
export async function leadReport(tx: Tx, companyIds: number[], year: number) {
  const ids = `{${companyIds.join(',')}}`;
  const by = async (key: 'business_area_id' | 'source_id', table: 'business_areas' | 'lead_sources', empty: string) => {
    const res = await tx.execute(sql`
      SELECT g.id, g.name,
        count(l.id)::int AS total,
        count(l.id) FILTER (WHERE l.state = 'open')::int AS open,
        count(l.id) FILTER (WHERE l.state = 'won')::int AS won,
        count(l.id) FILTER (WHERE l.state = 'lost')::int AS lost,
        count(l.id) FILTER (WHERE l.customer_type = 'private')::int AS private,
        count(l.id) FILTER (WHERE l.customer_type = 'business')::int AS business,
        coalesce(sum(o.amount_untaxed) FILTER (WHERE l.state = 'won'), 0) AS won_amount,
        coalesce(sum(round(coalesce(nullif(l.quoted_amount, 0), l.expected_revenue, 0) * l.probability / 100.0, 2)) FILTER (WHERE l.state = 'open'), 0) AS weighted,
        round(avg(EXTRACT(epoch FROM l.closed_at - l.created_at) / 86400) FILTER (WHERE l.state = 'won'))::int AS days_to_win
      FROM (SELECT id, name, sequence FROM ${sql.raw(table)} WHERE active UNION ALL SELECT NULL, ${empty}, 9999) g
      LEFT JOIN leads l ON l.${sql.raw(key)} IS NOT DISTINCT FROM g.id AND l.active
        AND extract(year FROM l.created_at AT TIME ZONE 'Europe/Berlin') = ${year} AND l.company_id = ANY(${ids}::int[])
      LEFT JOIN sale_orders o ON o.id = l.order_id
      GROUP BY g.id, g.name, g.sequence
      ORDER BY g.sequence, g.name`);
    return (res.rows as Record<string, unknown>[])
      .filter((r) => (r.id !== null || Number(r.total) > 0))
      .map((r) => {
        const won = Number(r.won);
        const lost = Number(r.lost);
        return {
          id: r.id as number | null,
          name: r.name as string,
          total: Number(r.total),
          open: Number(r.open),
          won,
          lost,
          private: Number(r.private),
          business: Number(r.business),
          winRate: won + lost ? Math.round((won / (won + lost)) * 1000) / 10 : null,
          wonAmount: Number(r.won_amount),
          weighted: Number(r.weighted),
          daysToWin: r.days_to_win === null ? null : Number(r.days_to_win),
        };
      });
  };
  const reasons = await tx.execute(sql`
    SELECT r.name, count(*)::int AS n FROM leads l JOIN lead_lost_reasons r ON r.id = l.lost_reason_id
    WHERE l.state = 'lost' AND l.active AND extract(year FROM l.created_at AT TIME ZONE 'Europe/Berlin') = ${year} AND l.company_id = ANY(${ids}::int[])
    GROUP BY r.name ORDER BY n DESC, r.name`);
  return {
    areas: await by('business_area_id', 'business_areas', 'ohne Geschäftsbereich'),
    sources: await by('source_id', 'lead_sources', 'ohne Quelle'),
    lostReasons: reasons.rows as { name: string; n: number }[],
  };
}
