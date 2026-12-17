/**
 * Tickets: Teams je Abteilung – extern für Kunden (Kundendienst), intern für Mitarbeitende (z. B. IT, Hausverwaltung).
 * Phasen (Board), Kategorien je Team mit Reaktions- und Lösungszeit, Antwort per E-Mail bzw. an die anfragende Person,
 * Einsatz vor Ort. Eingehende Mails an die Adresse eines Teams werden Tickets (src/inbox/intake.ts);
 * Mitarbeitende melden Anliegen unter „Meine Tickets“ (src/helpdesk/mine.ts).
 * Sichtbar sind Tickets der eigenen Teams, ohne Team, selbst bearbeitete, angelegte oder angefragte.
 */
import { sql } from 'drizzle-orm';
import { ticketCategories, tickets, ticketStages, ticketTeamMembers, ticketTeams } from '../db/schema';
import { defineModel, Options, UserContext } from '../core/model';
import { anonymizedAtField, privacyAction } from './privacy';
import { replyTicket, stageOf, ticketTask } from '../helpdesk/helpdesk';
import { UserError } from '../core/errors';

export const TICKET_STAGE_KINDS: Options = [
  ['new', 'Neu'],
  ['progress', 'In Bearbeitung'],
  ['waiting', 'Wartet auf Rückmeldung'],
  ['solved', 'Gelöst'],
  ['cancelled', 'Storniert'],
];
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Geschäftszeiten: beide oder keine, HH:MM, Ende nach Beginn; Arbeitstage als Ziffern „12345“ */
function teamHours(data: Record<string, unknown>, old: Record<string, unknown>) {
  for (const k of ['hoursFrom', 'hoursTo']) if (typeof data[k] === 'string') data[k] = (data[k] as string).trim() || null;
  if (typeof data.workDays === 'string') {
    const d = [...new Set(data.workDays.replace(/\s/g, ''))].sort().join('');
    if (!/^[1-7]{1,7}$/.test(d)) throw new UserError('Arbeitstage als Ziffern 1 = Montag … 7 = Sonntag, z. B. 12345', 400, { workDays: 'z. B. 12345' });
    data.workDays = d;
  }
  const from = (data.hoursFrom !== undefined ? data.hoursFrom : old.hoursFrom) as string | null;
  const to = (data.hoursTo !== undefined ? data.hoursTo : old.hoursTo) as string | null;
  if (from && !HHMM.test(from)) throw new UserError('Uhrzeit im Format HH:MM', 400, { hoursFrom: 'z. B. 08:00' });
  if (to && !HHMM.test(to) && to !== '24:00') throw new UserError('Uhrzeit im Format HH:MM', 400, { hoursTo: 'z. B. 17:00' });
  if (!!from !== !!to) throw new UserError('Bitte Beginn und Ende der Geschäftszeit eintragen – oder beide leer lassen', 400, { [from ? 'hoursTo' : 'hoursFrom']: 'Fehlt' });
  if (from && to && to <= from) throw new UserError('Das Ende der Geschäftszeit liegt vor dem Beginn', 400, { hoursTo: 'Vor Beginn' });
}

const PRIORITY: Options = [
  ['0', 'Niedrig'],
  ['1', 'Normal'],
  ['2', 'Hoch'],
  ['3', 'Dringend'],
];
const CHANNEL: Options = [
  ['email', 'E-Mail'],
  ['web', 'Webformular'],
  ['phone', 'Telefon'],
  ['manual', 'Erfasst'],
  ['portal', 'Meine Tickets'],
];

/** Zeilenrecht: eigene Teams (auch über die Abteilung), ohne Team, selbst bearbeitet/angelegt/angefragt */
export function ticketAccess(user: UserContext) {
  if (user.permissions.has('*') || user.permissions.has('ticket.manage')) return undefined;
  return sql`(${tickets.teamId} IS NULL OR ${tickets.teamId} = ANY (SELECT t.id FROM ticket_teams t WHERE ${user.id} = ANY (ticket_team_users(t.id)))
    OR ${tickets.userId} = ${user.id} OR ${tickets.requesterId} = ${user.id} OR ${tickets.createdBy} = ${user.id})`;
}

export const ticketTeamModel = defineModel({
  name: 'ticket_team',
  label: 'Ticket-Team',
  labelPlural: 'Ticket-Teams',
  app: 'Tickets',
  icon: 'users',
  table: ticketTeams,
  displayField: 'name',
  order: 'sequence',
  companyField: 'companyId',
  groups: [
    { key: 'main', label: 'Team' },
    { key: 'members', label: 'Wer bearbeitet die Tickets' },
    { key: 'hours', label: 'Geschäftszeiten und Dringlichkeit' },
  ],
  fields: {
    name: { label: 'Name', type: 'char', required: true, maxLength: 100, list: true, search: true, group: 'main', help: 'z. B. IT, Kundendienst, Hausverwaltung, Personal' },
    internal: { label: 'Intern (Anliegen von Mitarbeitenden)', type: 'bool', list: true, group: 'main', help: 'Erscheint unter „Meine Tickets“ zur Auswahl; sonst ein Team für Kunden' },
    email: { label: 'E-Mail-Adresse', type: 'email', maxLength: 200, list: true, group: 'main', help: 'z. B. it@firma.de – der Mailserver leitet sie per SMTP an Kraken weiter; jede Mail wird ein Ticket dieses Teams' },
    description: { label: 'Wofür ist das Team da?', type: 'text', group: 'main', help: 'Steht unter „Meine Tickets“ bei der Auswahl' },
    sequence: { label: 'Reihenfolge', type: 'int', group: 'main' },
    departmentId: { label: 'Abteilung', type: 'many2one', relation: 'department', list: true, group: 'members', help: 'Alle Mitarbeitenden dieser Abteilung (mit Benutzerkonto) gehören automatisch zum Team' },
    leaderId: { label: 'Leitung', type: 'many2one', relation: 'user', group: 'members' },
    memberIds: {
      label: 'Weitere Mitglieder',
      type: 'many2many',
      relation: 'user',
      through: { table: ticketTeamMembers, from: 'teamId', to: 'userId' },
      group: 'members',
    },
    categoryIds: { label: 'Kategorien', type: 'one2many', relation: 'ticket_category', inverse: 'teamId', group: 'main' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
    hoursFrom: { label: 'Geschäftszeit von', type: 'char', maxLength: 5, group: 'hours', help: 'HH:MM, z. B. 08:00 – Fristen zählen nur in der Geschäftszeit. Leer = rund um die Uhr' },
    hoursTo: { label: 'bis', type: 'char', maxLength: 5, group: 'hours', help: 'HH:MM, z. B. 17:00' },
    workDays: { label: 'Arbeitstage', type: 'char', maxLength: 7, group: 'hours', help: 'Ziffern 1 = Montag … 7 = Sonntag, z. B. 12345 für Montag bis Freitag' },
    skipHolidays: { label: 'Feiertage zählen nicht', type: 'bool', group: 'hours', help: 'Feiertage des Bundeslands des Unternehmens' },
    requesterUrgent: {
      label: '„Dringend“ unter „Meine Tickets“ erlaubt',
      type: 'bool',
      group: 'hours',
      help: 'Dringend halbiert die Fristen und alarmiert das ganze Team. Sonst wählen Mitarbeitende höchstens „Behindert meine Arbeit“; das Team kann die Priorität jederzeit ändern.',
    },
  },
  hooks: {
    beforeCreate(data) {
      if (typeof data.email === 'string') data.email = data.email.trim().toLowerCase() || null;
      teamHours(data, {});
    },
    beforeWrite(data, old) {
      if (typeof data.email === 'string') data.email = data.email.trim().toLowerCase() || null;
      teamHours(data, old);
    },
  },
});

export const ticketStageModel = defineModel({
  name: 'ticket_stage',
  label: 'Ticketphase',
  labelPlural: 'Ticketphasen',
  app: 'Tickets',
  icon: 'columns',
  table: ticketStages,
  displayField: 'name',
  order: 'sequence',
  fields: {
    name: { label: 'Name', type: 'char', required: true, maxLength: 100, list: true, search: true },
    sequence: { label: 'Reihenfolge', type: 'int', list: true },
    kind: { label: 'Art', type: 'selection', required: true, list: true, options: TICKET_STAGE_KINDS, help: 'Bestimmt den Status: Wartet auf Rückmeldung hält die Frist nicht an, Gelöst/Storniert schließen das Ticket' },
    folded: { label: 'Im Board eingeklappt', type: 'bool' },
  },
});

export const ticketCategoryModel = defineModel({
  name: 'ticket_category',
  label: 'Ticketkategorie',
  labelPlural: 'Ticketkategorien',
  app: 'Tickets',
  icon: 'tag',
  table: ticketCategories,
  displayField: 'name',
  order: 'sequence',
  fields: {
    name: { label: 'Name', type: 'char', required: true, maxLength: 100, list: true, search: true },
    teamId: { label: 'Team', type: 'many2one', relation: 'ticket_team', list: true, help: 'Leer = für alle Teams' },
    responseHours: { label: 'Reaktion in Stunden', type: 'int', list: true, help: 'Bis zur ersten Antwort; dringend = halbe Zeit, niedrig = doppelte. Leer = keine Frist' },
    resolveHours: { label: 'Lösung in Stunden', type: 'int', list: true, help: 'Bis das Ticket gelöst ist' },
    userId: { label: 'Zuständig', type: 'many2one', relation: 'user', list: true, help: 'Bekommt neue Tickets dieser Kategorie' },
    sequence: { label: 'Reihenfolge', type: 'int' },
  },
});

export const ticketModel = defineModel({
  name: 'ticket',
  label: 'Ticket',
  labelPlural: 'Tickets',
  app: 'Tickets',
  icon: 'lifebuoy',
  table: tickets,
  displayField: 'name',
  order: '-id',
  companyField: 'companyId',
  rowAccess: ticketAccess,
  defaultView: 'kanban',
  kanban: {
    groupBy: 'stageId',
    fields: ['number', 'teamId', 'partnerId', 'requesterId', 'categoryId', 'priority', 'resolveDue', 'userId'],
    date: 'resolveDue',
    people: 'userId',
    doneIf: { state: ['solved', 'cancelled'] },
  },
  groups: [
    { key: 'main', label: 'Anliegen' },
    { key: 'contact', label: 'Kunde und Kontakt' },
    { key: 'link', label: 'Bezug' },
    { key: 'sla', label: 'Fristen' },
  ],
  fields: {
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    name: { label: 'Betreff', type: 'char', required: true, maxLength: 300, list: true, search: true, group: 'main' },
    teamId: { label: 'Team', type: 'many2one', relation: 'ticket_team', list: true, group: 'main', help: 'Leer = aus der Kategorie' },
    stageId: { label: 'Phase', type: 'many2one', relation: 'ticket_stage', list: true, group: 'main' },
    state: { label: 'Status', type: 'selection', options: TICKET_STAGE_KINDS, readonly: true, hidden: true, group: 'main' },
    priority: { label: 'Priorität', type: 'selection', options: PRIORITY, required: true, list: true, group: 'main' },
    categoryId: { label: 'Kategorie', type: 'many2one', relation: 'ticket_category', domain: { teamId: 'teamId' }, list: true, group: 'main' },
    userId: { label: 'Bearbeitet von', type: 'many2one', relation: 'user', list: true, group: 'main', help: 'Leer = aus der Kategorie' },
    channel: { label: 'Eingang über', type: 'selection', options: CHANNEL, required: true, group: 'main' },
    description: { label: 'Beschreibung', type: 'text', search: true, group: 'main' },
    requesterId: { label: 'Angefragt von (Mitarbeitende/r)', type: 'many2one', relation: 'user', list: true, group: 'contact', help: 'Bei internen Anliegen: bekommt Antworten und „gelöst“ als Benachrichtigung' },
    partnerId: { label: 'Kunde', type: 'many2one', relation: 'partner', list: true, group: 'contact', help: 'Bei E-Mails automatisch, wenn die Absenderadresse eindeutig einem Kunden gehört' },
    contactName: { label: 'Ansprechpartner', type: 'char', maxLength: 200, search: true, group: 'contact' },
    contactEmail: { label: 'E-Mail', type: 'email', maxLength: 320, search: true, group: 'contact' },
    contactPhone: { label: 'Telefon', type: 'phone', maxLength: 50, search: true, group: 'contact' },
    deviceId: { label: 'Gerät', type: 'many2one', relation: 'device', domain: { partnerId: 'partnerId' }, group: 'link' },
    serviceContractId: { label: 'Servicevertrag', type: 'many2one', relation: 'service_contract', domain: { partnerId: 'partnerId' }, group: 'link' },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', group: 'link' },
    taskId: { label: 'Einsatz vor Ort', type: 'many2one', relation: 'task', readonly: true, group: 'link' },
    businessAreaId: { label: 'Geschäftsbereich', type: 'many2one', relation: 'business_area', group: 'link' },
    responseDue: { label: 'Reaktion bis', type: 'datetime', readonly: true, group: 'sla' },
    firstResponseAt: { label: 'Erste Antwort', type: 'datetime', readonly: true, group: 'sla' },
    resolveDue: { label: 'Lösung bis', type: 'datetime', readonly: true, list: true, group: 'sla' },
    solvedAt: { label: 'Gelöst am', type: 'datetime', readonly: true, group: 'sla' },
    createdAt: { label: 'Eingegangen', type: 'datetime', readonly: true, group: 'sla' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
    anonymizedAt: anonymizedAtField('main'),
  },
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('ticket');
      if (!data.partnerId && !data.requesterId && !data.contactEmail && !data.contactPhone && !data.contactName)
        throw new UserError('Bitte Kunde, anfragende Person oder Kontakt angeben – sonst kann niemand antworten', 400, { partnerId: 'Kunde oder Kontakt' });
    },
  },
  actions: [
    {
      key: 'reply',
      label: 'Antworten',
      primary: true,
      visibleIf: { state: ['new', 'progress', 'waiting', 'solved'] },
      input: {
        to: { label: 'An (E-Mail)', type: 'char', maxLength: 500, help: 'Bei Anliegen von Mitarbeitenden leer lassen – sie bekommen die Antwort in Kraken (und je nach Einstellung per E-Mail)' },
        message: { label: 'Nachricht', type: 'text', required: true },
        wait: { label: 'Danach auf Antwort des Kunden warten', type: 'bool' },
        solve: { label: 'Ticket damit lösen', type: 'bool' },
      },
      defaults: (record) => ({
        to: record.requesterId ? '' : (record.contactEmail ?? ''),
        message: `Guten Tag${record.contactName ? ` ${String(record.contactName)}` : ''},\n\n\n\nMit freundlichen Grüßen`,
        wait: true,
      }),
      async run(record, input, ctx) {
        const m = await replyTicket(ctx.tx, ctx.user, record.id as number, input as never);
        return m.to.length ? `Antwort wird an ${m.to.join(', ')} gesendet` : `Antwort an ${m.requester} gegeben`;
      },
    },
    {
      key: 'on_site',
      label: 'Einsatz vor Ort',
      visibleIf: { state: ['new', 'progress', 'waiting'], taskId: false },
      requires: 'task.create',
      input: {
        deadline: { label: 'Erledigen bis', type: 'date' },
        hours: { label: 'Geplante Stunden', type: 'decimal' },
        formTemplateId: { label: 'Formular', type: 'many2one', relation: 'form_template', help: 'Protokoll, das „Mein Tag“ vor Ort anbietet' },
        note: { label: 'Hinweis für den Einsatz', type: 'text' },
      },
      async run(record, input, ctx) {
        const t = await ticketTask(ctx.tx, ctx.user, record.id as number, input as never);
        return { message: `Einsatz ${t.number} angelegt – die Disposition plant ihn ein`, open: { model: 'task', id: t.id } };
      },
    },
    {
      key: 'solve',
      label: 'Gelöst',
      visibleIf: { state: ['new', 'progress', 'waiting'] },
      async run(_record, _input, ctx) {
        const stage = await stageOf(ctx.tx, 'solved');
        if (!stage) throw new UserError('Es gibt keine aktive Phase „Gelöst“', 400);
        await ctx.set({ stageId: stage });
        return 'Ticket gelöst';
      },
    },
    {
      key: 'reopen',
      label: 'Wieder öffnen',
      visibleIf: { state: ['solved', 'cancelled'] },
      async run(_record, _input, ctx) {
        const stage = await stageOf(ctx.tx, 'progress');
        if (!stage) throw new UserError('Es gibt keine aktive Phase „In Bearbeitung“', 400);
        await ctx.set({ stageId: stage });
        await ctx.note('Wieder geöffnet.');
        return 'Ticket wieder in Bearbeitung';
      },
    },
    privacyAction('ticket'),
  ],
});
