import { asc, eq } from 'drizzle-orm';
import { partners, projects, taskAssignees, tasks, taskStages } from '../db/schema';
import { UserError } from '../core/errors';
import { defineModel, HookContext } from '../core/model';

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
    { key: 'tasks', label: 'Aufgaben' },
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
    startDate: { label: 'Beginn', type: 'date', group: 'main' },
    endDate: { label: 'Ende', type: 'date', list: true, group: 'main' },
    managerId: { label: 'Projektleitung', type: 'many2one', relation: 'employee', list: true, group: 'org' },
    departmentId: { label: 'Abteilung', type: 'many2one', relation: 'department', group: 'org' },
    costCenter: { label: 'Kostenstelle', type: 'char', maxLength: 30, search: true, group: 'org' },
    digitalMeasurements: { label: 'Digitale Aufmaße', type: 'bool', group: 'org' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'org' },
    taskIds: { label: 'Aufgaben', type: 'one2many', relation: 'task', inverse: 'projectId', group: 'tasks' },
    description: { label: 'Beschreibung', type: 'text', group: 'notes' },
  },
  hooks: {
    beforeCreate(data) {
      checkDates(data, {});
    },
    beforeWrite(data, old) {
      checkDates(data, old);
    },
  },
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
    { key: 'site', label: 'Baustelle' },
    { key: 'ha', label: 'Hausanschluss' },
    { key: 'sub', label: 'Unteraufgaben' },
    { key: 'forms', label: 'Formulare' },
    { key: 'notes', label: 'Beschreibung' },
  ],
  fields: {
    name: { label: 'Titel', type: 'char', required: true, maxLength: 250, list: true, search: true, group: 'main' },
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', list: true, group: 'main' },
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
    gridOperator: { label: 'Netzbetreiber', type: 'char', search: true, group: 'ha' },
    voucherNumber: { label: 'Belegnummer', type: 'char', maxLength: 50, search: true, group: 'ha' },
    objectId: { label: 'EQ_NA (Objekt-ID)', type: 'char', maxLength: 50, search: true, group: 'ha' },
    connectionCommitmentUntil: { label: 'Anschlusszusage gültig bis', type: 'date', group: 'ha' },
    offerSentAt: { label: 'Angebot an AG gesendet am', type: 'date', group: 'ha' },
    offerAcceptedAt: { label: 'Angebot angenommen am', type: 'date', group: 'ha' },
    nvpStatus: {
      label: 'Netzverträglichkeitsprüfung',
      type: 'selection',
      options: [
        ['requested', 'Gestellt'],
        ['approved', 'Genehmigt'],
        ['rejected', 'Abgelehnt'],
      ],
      group: 'ha',
    },
    nvpRequestedAt: { label: 'NVP gestellt am', type: 'date', group: 'ha' },
    childIds: { label: 'Unteraufgaben', type: 'one2many', relation: 'task', inverse: 'parentId', group: 'sub' },
    formIds: { label: 'Formulare', type: 'one2many', relation: 'form_entry', inverse: 'taskId', group: 'forms' },
    description: { label: 'Beschreibung', type: 'text', group: 'notes' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
  },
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
