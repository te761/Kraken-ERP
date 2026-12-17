import { eq } from 'drizzle-orm';
import { assignments, projects, tasks } from '../db/schema';
import { UserError } from '../core/errors';
import { defineModel, HookContext } from '../core/model';

/**
 * Einsatz: ein Mitarbeiter ist von–bis auf einem Projekt (optional einer Aufgabe) mit einem Fahrzeug eingeplant.
 * Entspricht einem Odoo-Studio-Modell für die Einsatzplanung inkl. der Automatisierungen
 * „Einsatzplanung Sequenz setzen“ und „Label aktualisieren bei Projektänderung“.
 */
async function fillFromProject(data: Record<string, unknown>, old: Record<string, unknown>, ctx: HookContext) {
  // Aufgabe gewählt, Projekt leer → Projekt der Aufgabe übernehmen
  if (data.taskId && data.projectId === undefined && !old.projectId) {
    const [t] = await ctx.tx.select({ projectId: tasks.projectId }).from(tasks).where(eq(tasks.id, data.taskId as number));
    if (t?.projectId) data.projectId = t.projectId;
  }
  // Label = Kurzbezeichnung des Projekts, solange niemand ein eigenes eingetragen hat
  const projectChanged = data.projectId !== undefined && data.projectId !== old.projectId;
  if (projectChanged && (data.label === undefined || data.label === null)) {
    let previousCode: string | null = null;
    if (old.projectId) {
      const [prev] = await ctx.tx.select({ code: projects.code }).from(projects).where(eq(projects.id, old.projectId as number));
      previousCode = prev?.code ?? null;
    }
    if (!old.label || old.label === previousCode) {
      const [p] = data.projectId
        ? await ctx.tx.select({ code: projects.code }).from(projects).where(eq(projects.id, data.projectId as number))
        : [];
      data.label = p?.code ?? null;
    }
  }
}

function checkTimes(data: Record<string, unknown>, old: Record<string, unknown>) {
  const start = new Date((data.start ?? old.start) as string);
  const end = new Date((data.end ?? old.end) as string);
  if (end <= start) throw new UserError('Ende muss nach dem Beginn liegen', 400, { end: 'Vor Beginn' });
  if (end.getTime() - start.getTime() > 31 * 24 * 3600 * 1000) {
    throw new UserError('Ein Einsatz darf höchstens 31 Tage dauern', 400, { end: 'Zu lang' });
  }
}

export const assignmentModel = defineModel({
  name: 'assignment',
  label: 'Einsatz',
  labelPlural: 'Einsätze',
  app: 'Einsatzplanung',
  icon: 'calendar',
  table: assignments,
  displayField: 'number',
  calendar: {
    start: 'start',
    end: 'end',
    title: ['employeeId', 'projectId'],
    color: 'projectId',
    filter: 'employeeId',
    initial: 'week',
    warn: { field: 'permitWarning', label: 'Genehmigung fehlt' },
    holidays: true,
  },
  order: '-start',
  companyField: 'companyId',
  defaultView: 'planning',
  groups: [
    { key: 'main', label: 'Einsatz' },
    { key: 'notes', label: 'Hinweise' },
  ],
  fields: {
    employeeId: { label: 'Mitarbeiter', type: 'many2one', relation: 'employee', required: true, list: true, group: 'main' },
    start: { label: 'Beginn', type: 'datetime', required: true, list: true, group: 'main' },
    end: { label: 'Ende', type: 'datetime', required: true, list: true, group: 'main' },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', list: true, group: 'main' },
    taskId: { label: 'Aufgabe', type: 'many2one', relation: 'task', list: true, group: 'main' },
    vehicleId: { label: 'Fahrzeug', type: 'many2one', relation: 'vehicle', list: true, group: 'main' },
    label: { label: 'Label', type: 'char', maxLength: 60, search: true, list: true, group: 'main', help: 'Leer = Kurzbezeichnung des Projekts' },
    number: { label: 'Nummer', type: 'char', readonly: true, search: true, group: 'main' },
    permitWarning: {
      label: 'Genehmigung fehlt',
      type: 'text',
      readonly: true,
      group: 'main',
      showIf: { permitWarning: { not: null } },
      help: 'Eine vor Arbeitsbeginn nötige Genehmigung des Projekts fehlt oder deckt die Einsatztage nicht ab (Projekt → Genehmigungen)',
    },
    note: { label: 'Beschreibung', type: 'text', search: true, group: 'notes' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
  },
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('assignment');
      await fillFromProject(data, {}, ctx);
      checkTimes(data, {});
    },
    async beforeWrite(data, old, ctx) {
      await fillFromProject(data, old, ctx);
      checkTimes(data, old);
    },
  },
});

