import { asc, eq, sql } from 'drizzle-orm';
import { partners, projects, taskAssignees, tasks, taskStages } from '../db/schema';
import { UserError } from '../core/errors';
import { defineModel, HookContext } from '../core/model';
import { applyTemplate } from './areas';

export const projectModel = defineModel({
  name: 'project',
  label: 'Projekt',
  labelPlural: 'Projekte',
  app: 'Projekte',
  icon: 'folder',
  table: projects,
  displayField: 'name',
  calendar: { start: 'startDate', end: 'endDate', title: ['name'], color: 'id', filter: 'managerId', holidays: true },
  order: 'name',
  companyField: 'companyId',
  groups: [
    { key: 'main', label: 'Allgemein' },
    { key: 'org', label: 'Organisation' },
    { key: 'tasks', label: 'Schritte und Aufgaben' },
    { key: 'devices', label: 'Geräte beim Kunden' },
    { key: 'acceptance', label: 'Abnahme, Mängel und Nachträge' },
    { key: 'permits', label: 'Genehmigungen und Auskünfte' },
    { key: 'notes', label: 'Beschreibung' },
  ],
  fields: {
    name: { label: 'Name', type: 'char', required: true, list: true, search: true, group: 'main' },
    code: {
      label: 'Kurzbezeichnung',
      type: 'char',
      maxLength: 30,
      list: true,
      search: true,
      group: 'main',
      help: 'Erscheint auf der Plantafel, z. B. „RRN Los 3“. Leer = Projektname.',
    },
    partnerId: { label: 'Auftraggeber', type: 'many2one', relation: 'partner', list: true, group: 'main' },
    businessAreaId: { label: 'Geschäftsbereich', type: 'many2one', relation: 'business_area', list: true, group: 'main', help: 'Leer = aus der Vorlage' },
    templateId: {
      label: 'Vorlage',
      type: 'many2one',
      relation: 'project_template',
      group: 'main',
      help: 'Legt beim Speichern die Schritte mit Fristen als Aufgaben an',
    },
    state: {
      label: 'Status',
      type: 'selection',
      required: true,
      list: true,
      group: 'main',
      options: [
        ['offer', 'Angebot'],
        ['active', 'In Ausführung'],
        ['paused', 'Pausiert'],
        ['done', 'Abgeschlossen'],
        ['cancelled', 'Storniert'],
      ],
    },
    street: { label: 'Straße und Nr.', type: 'char', maxLength: 200, group: 'main', help: 'Standort des Projekts für die Karte; leer = Adresse des Auftraggebers' },
    zip: { label: 'PLZ', type: 'char', maxLength: 20, group: 'main' },
    city: { label: 'Ort', type: 'char', maxLength: 100, group: 'main', list: false },
    lat: { label: 'Breitengrad', type: 'decimal', digits: 6, group: 'main', help: 'Wird aus der Adresse berechnet (Karte → Adressen abgleichen) oder von Hand eingetragen' },
    lng: { label: 'Längengrad', type: 'decimal', digits: 6, group: 'main' },
    startDate: { label: 'Beginn', type: 'date', group: 'main' },
    endDate: { label: 'Ende', type: 'date', list: true, group: 'main' },
    managerId: { label: 'Projektleitung', type: 'many2one', relation: 'employee', list: true, group: 'org' },
    departmentId: { label: 'Abteilung', type: 'many2one', relation: 'department', group: 'org' },
    costCenter: { label: 'Kostenstelle', type: 'char', maxLength: 30, search: true, group: 'org' },
    digitalMeasurements: { label: 'Digitale Aufmaße', type: 'bool', group: 'org' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'org' },
    stepsDone: { label: 'Schritte erledigt', type: 'int', readonly: true, list: true, group: 'tasks' },
    stepsTotal: { label: 'Schritte gesamt', type: 'int', readonly: true, group: 'tasks' },
    nextDeadline: { label: 'Nächste Frist', type: 'date', readonly: true, list: true, group: 'tasks' },
    taskIds: { label: 'Aufgaben', type: 'one2many', relation: 'task', inverse: 'projectId', group: 'tasks' },
    installedPower: { label: 'Installierte Leistung (kW)', type: 'decimal', digits: 3, readonly: true, group: 'devices', help: 'Summe der eingebauten Geräte, deren Art „Leistung zusammenzählen“ hat' },
    deviceIds: { label: 'Geräte', type: 'one2many', relation: 'device', inverse: 'projectId', group: 'devices' },
    acceptanceIds: { label: 'Abnahmen', type: 'one2many', relation: 'acceptance', inverse: 'projectId', group: 'acceptance' },
    defectIds: { label: 'Mängel', type: 'one2many', relation: 'defect', inverse: 'projectId', group: 'acceptance' },
    changeOrderIds: { label: 'Nachträge', type: 'one2many', relation: 'change_order', inverse: 'projectId', group: 'acceptance' },
    permitIds: { label: 'Genehmigungen', type: 'one2many', relation: 'permit', inverse: 'projectId', group: 'permits' },
    description: { label: 'Beschreibung', type: 'text', group: 'notes' },
  },
  hooks: {
    beforeCreate(data) {
      checkDates(data, {});
    },
    beforeWrite(data, old) {
      checkDates(data, old);
    },
    async afterCreate(record, ctx) {
      if (record.templateId) await applyTemplate(ctx.tx, ctx.user, record.id as number, record.templateId as number);
    },
  },
  actions: [
    {
      key: 'costing',
      label: 'Nachkalkulation',
      permission: 'read',
      requires: 'project.costing',
      async run(record) {
        return { message: 'Nachkalkulation öffnen', url: `/projekte/nachkalkulation/${record.id}` };
      },
    },
    {
      key: 'apply_template',
      label: 'Schritte aus Vorlage anlegen',
      input: { templateId: { label: 'Vorlage', type: 'many2one', relation: 'project_template', required: true } },
      defaults: (record) => ({ templateId: record.templateId ?? null }),
      async run(record, input, ctx) {
        const added = await applyTemplate(ctx.tx, ctx.user, record.id as number, input.templateId as number);
        if (!record.templateId) await ctx.set({ templateId: input.templateId });
        await ctx.note(`${added} Schritte aus der Vorlage angelegt.`);
        return added ? `${added} Schritte angelegt` : 'Alle Schritte der Vorlage sind schon da';
      },
    },
  ],
});

function checkDates(data: Record<string, unknown>, old: Record<string, unknown>) {
  const start = (data.startDate !== undefined ? data.startDate : old.startDate) as string | null;
  const end = (data.endDate !== undefined ? data.endDate : old.endDate) as string | null;
  if (start && end && end < start) throw new UserError('Ende liegt vor dem Beginn', 400, { endDate: 'Vor Beginn' });
}

export const taskStageModel = defineModel({
  name: 'task_stage',
  label: 'Aufgabenphase',
  labelPlural: 'Aufgabenphasen',
  app: 'Projekte',
  icon: 'columns',
  table: taskStages,
  displayField: 'name',
  order: 'sequence',
  fields: {
    name: { label: 'Name', type: 'char', required: true, list: true, search: true },
    sequence: { label: 'Reihenfolge', type: 'int', list: true, help: 'Kleinere Zahl = weiter links im Board' },
    folded: { label: 'Im Board eingeklappt', type: 'bool', list: true },
    closed: { label: 'Gilt als erledigt', type: 'bool', list: true },
  },
});

/** Baustellenadresse vom Kunden übernehmen, Kunde vom Projekt, Startphase setzen. */
async function taskDefaults(data: Record<string, unknown>, ctx: HookContext) {
  if (!data.partnerId && data.projectId) {
    const [p] = await ctx.tx.select({ partnerId: projects.partnerId }).from(projects).where(eq(projects.id, data.projectId as number));
    if (p?.partnerId) data.partnerId = p.partnerId;
  }
  if (data.partnerId && !data.siteStreet && !data.siteCity) {
    const [p] = await ctx.tx
      .select({ street: partners.street, zip: partners.zip, city: partners.city })
      .from(partners)
      .where(eq(partners.id, data.partnerId as number));
    if (p) {
      data.siteStreet ??= p.street;
      data.siteZip ??= p.zip;
      data.siteCity ??= p.city;
    }
  }
  if (!data.stageId) {
    const [first] = await ctx.tx
      .select({ id: taskStages.id })
      .from(taskStages)
      .where(eq(taskStages.active, true))
      .orderBy(asc(taskStages.sequence), asc(taskStages.id))
      .limit(1);
    if (first) data.stageId = first.id;
  }
}

export const taskModel = defineModel({
  name: 'task',
  label: 'Aufgabe',
  labelPlural: 'Aufgaben',
  app: 'Projekte',
  icon: 'check',
  table: tasks,
  displayField: 'name',
  calendar: { start: 'deadline', title: ['number', 'name'], color: 'projectId', filter: 'projectId', warn: { field: 'priority', values: ['1'], label: 'dringend' }, holidays: true },
  order: 'sequence',
  companyField: 'companyId',
  defaultView: 'kanban',
  kanban: { groupBy: 'stageId', fields: ['number', 'projectId', 'siteCity', 'deadline', 'assigneeIds', 'priority'] },
  pdfAddress: (r) => [
    (r._display as Record<string, string> | undefined)?.partnerId,
    r.siteStreet as string,
    [r.siteZip, r.siteCity].filter(Boolean).join(' '),
  ],
  groups: [
    { key: 'main', label: 'Allgemein' },
    { key: 'plan', label: 'Planung' },
    { key: 'site', label: 'Einsatzort' },
    { key: 'sub', label: 'Unteraufgaben' },
    { key: 'forms', label: 'Formulare' },
    { key: 'notes', label: 'Beschreibung' },
  ],
  fields: {
    name: { label: 'Titel', type: 'char', required: true, maxLength: 250, list: true, search: true, group: 'main' },
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', list: true, group: 'main' },
    voucherNumber: {
      label: 'Kundenreferenz',
      type: 'char',
      maxLength: 50,
      search: true,
      group: 'main',
      help: 'Nummer des Kunden für diesen Auftrag (z. B. Beleg- oder Bestellnummer) – steht auf Aufmaß und Rechnung und ordnet hochgeladene Belege zu',
    },
    stageId: { label: 'Phase', type: 'many2one', relation: 'task_stage', list: true, group: 'main' },
    priority: { label: 'Priorität', type: 'selection', required: true, options: [['0', 'Normal'], ['1', 'Dringend']], group: 'main' },
    partnerId: { label: 'Kunde', type: 'many2one', relation: 'partner', list: true, group: 'main', help: 'Leer = Auftraggeber des Projekts' },
    parentId: { label: 'Übergeordnete Aufgabe', type: 'many2one', relation: 'task', group: 'main' },
    assigneeIds: {
      label: 'Ausführende',
      type: 'many2many',
      relation: 'employee',
      through: { table: taskAssignees, from: 'taskId', to: 'employeeId' },
      group: 'plan',
    },
    departmentId: { label: 'Zuständige Abteilung', type: 'many2one', relation: 'department', group: 'plan' },
    deadline: { label: 'Frist', type: 'date', list: true, group: 'plan' },
    plannedStart: { label: 'Geplant von', type: 'datetime', group: 'plan' },
    plannedEnd: { label: 'Geplant bis', type: 'datetime', group: 'plan' },
    allocatedHours: { label: 'Geplante Stunden', type: 'decimal', group: 'plan' },
    visitMinutes: { label: 'Besuchsdauer (Minuten)', type: 'int', group: 'plan' },
    arrivalWindowHours: { label: 'Ankunftsfenster (Stunden)', type: 'int', group: 'plan' },
    siteStreet: { label: 'Straße', type: 'char', search: true, group: 'site', help: 'Leer = Adresse des Kunden' },
    siteZip: { label: 'PLZ', type: 'char', maxLength: 20, search: true, group: 'site' },
    siteCity: { label: 'Ort', type: 'char', list: true, search: true, group: 'site' },
    region: { label: 'Region', type: 'char', search: true, group: 'site' },
    coordinates: { label: 'Koordinaten', type: 'char', maxLength: 60, group: 'site', help: 'Breite, Länge – z. B. 51.4556, 7.0116' },
    childIds: { label: 'Unteraufgaben', type: 'one2many', relation: 'task', inverse: 'parentId', group: 'sub' },
    formIds: { label: 'Formulare', type: 'one2many', relation: 'form_entry', inverse: 'taskId', group: 'forms' },
    deviceIds: { label: 'Verbaute Geräte', type: 'one2many', relation: 'device', inverse: 'taskId', group: 'forms' },
    formTemplateId: { label: 'Vorgesehenes Formular', type: 'many2one', relation: 'form_template', group: 'plan', help: '„Mein Tag“ bietet es zuerst an' },
    serviceContractId: { label: 'Aus Vertrag', type: 'many2one', relation: 'service_contract', readonly: true, group: 'plan' },
    templateStepId: { label: 'Schritt aus Vorlage', type: 'many2one', relation: 'project_template_step', readonly: true, group: 'plan' },
    doneAt: { label: 'Erledigt am', type: 'datetime', readonly: true, group: 'plan' },
    description: { label: 'Beschreibung', type: 'text', group: 'notes' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
  },
  actions: [
    {
      key: 'done',
      label: 'Erledigt',
      visibleIf: { doneAt: [null] },
      async run(_record, _input, ctx) {
        // abschließende Phase: „Abgeschlossen“/„Erledigt“, sonst die erste abschließende außer „Storniert“
        const res = await ctx.tx.execute(sql`
          SELECT id FROM task_stages WHERE closed AND NOT cancelled AND active ORDER BY sequence, id LIMIT 1`);
        const stage = (res.rows[0] as { id: number } | undefined)?.id;
        if (!stage) throw new UserError('Es gibt keine abschließende Aufgabenphase', 409);
        await ctx.set({ stageId: stage });
        return 'Erledigt';
      },
    },
  ],
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('task');
      await taskDefaults(data, ctx);
      checkPlanned(data, {});
    },
    async beforeWrite(data, old, ctx) {
      if (data.parentId != null && data.parentId === old.id) {
        throw new UserError('Eine Aufgabe kann nicht sich selbst untergeordnet sein', 400, { parentId: 'Ungültig' });
      }
      if (data.projectId !== undefined || data.partnerId !== undefined) {
        const merged = { ...old, ...data };
        const before = { ...merged };
        await taskDefaults(merged, ctx);
        for (const k of ['partnerId', 'siteStreet', 'siteZip', 'siteCity'] as const) {
          if (merged[k] !== before[k] && data[k] === undefined) data[k] = merged[k];
        }
      }
      checkPlanned(data, old);
    },
  },
});

function checkPlanned(data: Record<string, unknown>, old: Record<string, unknown>) {
  const start = data.plannedStart !== undefined ? data.plannedStart : old.plannedStart;
  const end = data.plannedEnd !== undefined ? data.plannedEnd : old.plannedEnd;
  if (start && end && new Date(end as string) <= new Date(start as string)) {
    throw new UserError('„Geplant bis“ muss nach „Geplant von“ liegen', 400, { plannedEnd: 'Vor Beginn' });
  }
}
