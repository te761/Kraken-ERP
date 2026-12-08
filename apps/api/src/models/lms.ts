/**
 * Schulungen (LMS): Kurse (online mit Lektionen und Test, SCORM, Präsenz, extern), Schulungspflichten mit Intervall
 * je Abteilung/Funktion/Person, fällige Schulungen, Präsenz-Termine mit Unterschrift, Nachweise.
 * „Meine Schulungen“ (/schulungen) für alle, Qualifikationsmatrix (/schulungen/matrix) für die Verwaltung.
 */
import { eq as eqId } from 'drizzle-orm';
import {
  employeeFunctionLinks,
  employeeFunctions,
  lmsAssignments,
  lmsCompletions,
  lmsCourses,
  lmsLessons,
  lmsQuestions,
  lmsRequirementDepartments,
  lmsRequirementEmployees,
  lmsRequirementFunctions,
  lmsRequirements,
  lmsSessionParticipants,
  lmsSessions,
} from '../db/schema';
import { defineModel, Options } from '../core/model';
import { addDueParticipants, closeSession } from '../lms/lms';

const APP = 'Schulungen';

export const COURSE_KINDS: Options = [
  ['online', 'Online in Kraken (Lektionen, Test)'],
  ['scorm', 'SCORM-Paket'],
  ['presence', 'Präsenz (Termin, Unterschrift)'],
  ['external', 'Extern (Nachweis hochladen)'],
];
const METHODS: Options = [
  ['online', 'Online'],
  ['scorm', 'SCORM'],
  ['presence', 'Präsenz'],
  ['external', 'Extern'],
];

export const employeeFunctionModel = defineModel({
  name: 'employee_function',
  label: 'Funktion',
  labelPlural: 'Funktionen',
  app: APP,
  icon: 'hardhat',
  table: employeeFunctions,
  displayField: 'name',
  order: 'name',
  fields: {
    name: { label: 'Name', type: 'char', required: true, maxLength: 100, list: true, search: true, help: 'z. B. Ersthelfer/in, Staplerfahrer/in' },
    description: { label: 'Beschreibung', type: 'text', list: true },
    employeeIds: {
      label: 'Mitarbeitende mit dieser Funktion',
      type: 'many2many',
      relation: 'employee',
      through: { table: employeeFunctionLinks, from: 'functionId', to: 'employeeId' },
    },
  },
});

export const lmsCourseModel = defineModel({
  name: 'lms_course',
  label: 'Kurs',
  labelPlural: 'Kurse',
  app: APP,
  icon: 'graduation',
  table: lmsCourses,
  displayField: 'title',
  order: 'title',
  companyField: 'companyId',
  groups: [
    { key: 'main', label: 'Kurs' },
    { key: 'content', label: 'Inhalt' },
  ],
  fields: {
    title: { label: 'Titel', type: 'char', required: true, maxLength: 200, list: true, search: true, group: 'main' },
    kind: { label: 'Art', type: 'selection', required: true, options: COURSE_KINDS, list: true, group: 'main' },
    topic: { label: 'Thema', type: 'char', maxLength: 60, list: true, search: true, group: 'main', help: 'z. B. Arbeitsschutz, Qualität, IT' },
    durationMinutes: { label: 'Dauer (Minuten)', type: 'int', group: 'main' },
    validityMonths: { label: 'Gültig (Monate)', type: 'int', list: true, group: 'main', help: 'Leer = unbefristet. Eine Schulungspflicht mit kürzerem Intervall geht vor' },
    passPercent: { label: 'Bestanden ab (%)', type: 'int', group: 'main', showIf: { kind: ['online', 'scorm'] } },
    minMinutes: {
      label: 'Mindestdauer (Minuten)',
      type: 'int',
      group: 'main',
      showIf: { kind: ['online', 'scorm'] },
      help: 'Der Abschluss zählt erst, wenn seit dem Start mindestens so viele Minuten vergangen sind (Serveruhr). Leer = die Hälfte der Dauer; ohne Dauer keine Mindestdauer',
    },
    maxAttemptsPerDay: {
      label: 'Versuche je Tag',
      type: 'int',
      group: 'main',
      showIf: { kind: 'online' },
      help: 'So oft darf der Test an einem Tag nicht bestanden werden; danach erst am nächsten Tag wieder. Leer = unbegrenzt',
    },
    documentId: { label: 'Zugehöriges QM-Dokument', type: 'many2one', relation: 'qm_document', group: 'main', help: 'z. B. die Betriebsanweisung' },
    ownerId: { label: 'Verantwortlich', type: 'many2one', relation: 'user', group: 'main' },
    description: { label: 'Beschreibung', type: 'html', group: 'content' },
    lessonIds: { label: 'Lektionen', type: 'one2many', relation: 'lms_lesson', inverse: 'courseId', group: 'content', showIf: { kind: 'online' } },
    requirementIds: { label: 'Schulungspflichten', type: 'one2many', relation: 'lms_requirement', inverse: 'courseId', group: 'content' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
  },
  actions: [
    {
      key: 'scorm',
      label: 'SCORM-Paket',
      primary: true,
      permission: 'read',
      visibleIf: { kind: 'scorm' },
      async run(record) {
        return { message: 'SCORM-Paket öffnen', url: `/schulungen/kurs/${record.id}/scorm` };
      },
    },
  ],
});

export const lmsLessonModel = defineModel({
  name: 'lms_lesson',
  label: 'Lektion',
  labelPlural: 'Lektionen',
  app: APP,
  icon: 'file-text',
  table: lmsLessons,
  companyVia: 'courseId',
  displayField: 'title',
  order: 'sequence',
  hideInMenu: true,
  fields: {
    courseId: { label: 'Kurs', type: 'many2one', relation: 'lms_course', required: true, list: true },
    sequence: { label: 'Reihenfolge', type: 'int', list: true },
    title: { label: 'Titel', type: 'char', required: true, maxLength: 200, list: true },
    kind: {
      label: 'Art',
      type: 'selection',
      required: true,
      list: true,
      options: [
        ['text', 'Text'],
        ['document', 'QM-Dokument lesen'],
        ['file', 'Video oder PDF (unten anhängen)'],
        ['quiz', 'Test (Fragen unten)'],
      ],
    },
    content: { label: 'Text', type: 'html', showIf: { kind: ['text', 'file', 'quiz'] } },
    documentId: { label: 'QM-Dokument', type: 'many2one', relation: 'qm_document', showIf: { kind: 'document' } },
    questionIds: { label: 'Fragen', type: 'one2many', relation: 'lms_question', inverse: 'lessonId', showIf: { kind: 'quiz' } },
  },
});

export const lmsQuestionModel = defineModel({
  name: 'lms_question',
  label: 'Frage',
  labelPlural: 'Fragen',
  app: APP,
  icon: 'list',
  table: lmsQuestions,
  companyVia: 'lessonId',
  displayField: 'question',
  order: 'sequence',
  hideInMenu: true,
  fields: {
    lessonId: { label: 'Lektion', type: 'many2one', relation: 'lms_lesson', required: true },
    sequence: { label: 'Reihenfolge', type: 'int', list: true },
    question: { label: 'Frage', type: 'text', required: true, list: true },
    answersText: {
      label: 'Antworten',
      type: 'text',
      required: true,
      list: true,
      help: 'Eine Antwort je Zeile, richtige mit * am Anfang – z. B. „* Gehörschutz tragen“. Mehrere richtige = Mehrfachauswahl',
    },
    explanation: { label: 'Erklärung nach der Antwort', type: 'text' },
  },
});

export const lmsRequirementModel = defineModel({
  name: 'lms_requirement',
  label: 'Schulungspflicht',
  labelPlural: 'Schulungspflichten',
  app: APP,
  icon: 'calendar-clock',
  table: lmsRequirements,
  displayField: 'id',
  order: 'courseId',
  companyField: 'companyId',
  fields: {
    courseId: { label: 'Kurs', type: 'many2one', relation: 'lms_course', required: true, list: true },
    appliesTo: {
      label: 'Gilt für',
      type: 'selection',
      required: true,
      list: true,
      options: [
        ['all', 'Alle Mitarbeitenden'],
        ['departments', 'Abteilungen'],
        ['functions', 'Funktionen (z. B. Ersthelfer)'],
        ['employees', 'Einzelne Mitarbeitende'],
      ],
    },
    departmentIds: {
      label: 'Abteilungen',
      type: 'many2many',
      relation: 'department',
      through: { table: lmsRequirementDepartments, from: 'requirementId', to: 'departmentId' },
      showIf: { appliesTo: 'departments' },
    },
    functionIds: {
      label: 'Funktionen',
      type: 'many2many',
      relation: 'employee_function',
      through: { table: lmsRequirementFunctions, from: 'requirementId', to: 'functionId' },
      showIf: { appliesTo: 'functions' },
    },
    employeeIds: {
      label: 'Mitarbeitende',
      type: 'many2many',
      relation: 'employee',
      through: { table: lmsRequirementEmployees, from: 'requirementId', to: 'employeeId' },
      showIf: { appliesTo: 'employees' },
    },
    intervalMonths: { label: 'Wiederholen alle … Monate', type: 'int', list: true, help: 'z. B. 12 für die jährliche Unterweisung; leer = einmalig' },
    firstDueDays: { label: 'Erstschulung innerhalb (Tage)', type: 'int', list: true, help: 'ab Eintritt bzw. ab heute für alle, die schon da sind' },
    remindDays: { label: 'Erinnern (Tage vorher)', type: 'int' },
    note: { label: 'Rechtsgrundlage / Hinweis', type: 'text', help: 'z. B. § 12 ArbSchG, DGUV Vorschrift 1 § 4' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company' },
  },
});

export const lmsAssignmentModel = defineModel({
  name: 'lms_assignment',
  label: 'Fällige Schulung',
  labelPlural: 'Fällige Schulungen',
  app: APP,
  icon: 'clock',
  table: lmsAssignments,
  displayField: 'id',
  order: 'dueOn',
  companyField: 'companyId',
  calendar: { start: 'dueOn', title: ['employeeId', 'courseId'], filter: 'employeeId', warn: { field: 'dueOn', overdue: true, label: 'überfällig' } },
  readonlyIf: { state: ['done', 'cancelled'] },
  fields: {
    employeeId: { label: 'Mitarbeiter', type: 'many2one', relation: 'employee', required: true, list: true },
    courseId: { label: 'Kurs', type: 'many2one', relation: 'lms_course', required: true, list: true },
    dueOn: { label: 'Fällig bis', type: 'date', required: true, list: true },
    state: {
      label: 'Status',
      type: 'selection',
      readonly: true,
      list: true,
      options: [
        ['open', 'Offen'],
        ['done', 'Erledigt'],
        ['cancelled', 'Entfällt'],
      ],
    },
    requirementId: { label: 'Aus Schulungspflicht', type: 'many2one', relation: 'lms_requirement', readonly: true },
    completionId: { label: 'Nachweis', type: 'many2one', relation: 'lms_completion', readonly: true },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', hidden: true },
  },
});

export const lmsSessionModel = defineModel({
  name: 'lms_session',
  label: 'Präsenz-Termin',
  labelPlural: 'Präsenz-Termine',
  app: APP,
  icon: 'calendar',
  table: lmsSessions,
  displayField: 'name',
  order: '-startsAt',
  companyField: 'companyId',
  calendar: { start: 'startsAt', end: 'endsAt', title: ['courseId', 'location'], initial: 'month' },
  readonlyIf: { state: ['done', 'cancelled'] },
  fields: {
    courseId: { label: 'Kurs', type: 'many2one', relation: 'lms_course', required: true, list: true },
    name: { label: 'Bezeichnung', type: 'char', maxLength: 200, list: true, search: true, help: 'Leer = Kurs und Datum' },
    startsAt: { label: 'Beginn', type: 'datetime', required: true, list: true },
    endsAt: { label: 'Ende', type: 'datetime' },
    location: { label: 'Ort', type: 'char', maxLength: 200, list: true },
    trainer: { label: 'Durchgeführt von', type: 'char', maxLength: 200, list: true },
    content: { label: 'Inhalte der Unterweisung', type: 'html', help: 'Steht im Nachweis – z. B. Gefährdungen, Betriebsanweisungen, Notfallmaßnahmen' },
    state: {
      label: 'Status',
      type: 'selection',
      readonly: true,
      list: true,
      options: [
        ['planned', 'Geplant'],
        ['done', 'Durchgeführt'],
        ['cancelled', 'Abgesagt'],
      ],
    },
    participantIds: { label: 'Teilnehmende', type: 'one2many', relation: 'lms_session_participant', inverse: 'sessionId' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company' },
  },
  hooks: {
    async beforeCreate(data, ctx) {
      if (!data.name && data.courseId && data.startsAt) {
        const [c] = await ctx.tx.select({ title: lmsCourses.title }).from(lmsCourses).where(eqId(lmsCourses.id, Number(data.courseId)));
        data.name = `${c?.title ?? 'Schulung'} ${new Date(String(data.startsAt)).toLocaleDateString('de-DE', { timeZone: 'Europe/Berlin' })}`;
      }
    },
  },
  actions: [
    {
      key: 'sign',
      label: 'Unterschriftenliste',
      primary: true,
      visibleIf: { state: 'planned' },
      async run(record) {
        return { message: 'Unterschriftenliste öffnen', url: `/schulungen/termin/${record.id}` };
      },
    },
    {
      key: 'add_due',
      label: 'Fällige Mitarbeitende einladen',
      visibleIf: { state: 'planned' },
      async run(record, _input, ctx) {
        const n = await addDueParticipants(ctx.tx, ctx.user, record.id as number);
        return n ? `${n} Mitarbeitende hinzugefügt` : 'Alle mit fälliger Schulung stehen schon auf der Liste';
      },
    },
    {
      key: 'close',
      label: 'Durchgeführt – Nachweise erstellen',
      visibleIf: { state: 'planned' },
      input: { requireSignature: { label: 'Nur wer unterschrieben hat', type: 'bool' } },
      defaults: () => ({ requireSignature: true }),
      async run(record, input, ctx) {
        const r = await closeSession(ctx.tx, ctx.user, record.id as number, input.requireSignature !== false);
        return `${r.count} Nachweis(e) erstellt${r.absent ? `, ${r.absent} nicht anwesend` : ''}`;
      },
    },
    {
      key: 'cancel',
      label: 'Absagen',
      visibleIf: { state: 'planned' },
      async run(_r, _i, ctx) {
        await ctx.set({ state: 'cancelled' });
        return 'Termin abgesagt';
      },
    },
  ],
});

export const lmsSessionParticipantModel = defineModel({
  name: 'lms_session_participant',
  label: 'Teilnahme',
  labelPlural: 'Teilnahmen',
  app: APP,
  icon: 'user',
  table: lmsSessionParticipants,
  companyVia: 'sessionId',
  displayField: 'id',
  order: 'id',
  hideInMenu: true,
  fields: {
    sessionId: { label: 'Termin', type: 'many2one', relation: 'lms_session', required: true },
    employeeId: { label: 'Mitarbeiter', type: 'many2one', relation: 'employee', required: true, list: true },
    attended: { label: 'Anwesend', type: 'bool', list: true },
    signedAt: { label: 'Unterschrieben am', type: 'datetime', readonly: true, list: true },
  },
});

export const lmsCompletionModel = defineModel({
  name: 'lms_completion',
  label: 'Schulungsnachweis',
  labelPlural: 'Schulungsnachweise',
  app: APP,
  icon: 'check',
  table: lmsCompletions,
  displayField: 'id',
  order: '-completedOn',
  companyField: 'companyId',
  fields: {
    employeeId: { label: 'Mitarbeiter', type: 'many2one', relation: 'employee', required: true, list: true },
    courseId: { label: 'Kurs', type: 'many2one', relation: 'lms_course', required: true, list: true },
    completedOn: { label: 'Teilgenommen am', type: 'date', required: true, list: true },
    validUntil: { label: 'Gültig bis', type: 'date', list: true, help: 'Leer = aus Schulungspflicht bzw. Kurs' },
    method: { label: 'Form', type: 'selection', required: true, options: METHODS, list: true },
    score: { label: 'Ergebnis (%)', type: 'int' },
    verified: { label: 'Geprüft', type: 'bool', list: true, help: 'Von Mitarbeitenden hochgeladene Nachweise prüft die Schulungsverwaltung' },
    sessionId: { label: 'Präsenz-Termin', type: 'many2one', relation: 'lms_session', readonly: true },
    note: { label: 'Hinweis', type: 'text' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', hidden: true },
  },
  actions: [
    {
      key: 'certificate',
      label: 'Teilnahmebescheinigung',
      permission: 'read',
      visibleIf: { verified: true },
      async run(record) {
        return { message: 'Bescheinigung', url: `/api/lms/completions/${record.id}/certificate` };
      },
    },
  ],
});

