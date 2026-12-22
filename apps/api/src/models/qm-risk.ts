/**
 * QM › Prozesslandkarte (Führungs-, Kern-, Unterstützungsprozesse mit Dokumenten, Kursen, Automatisierungen)
 * und Gefährdungsbeurteilungen / Risiken (Bewertung Wahrscheinlichkeit × Schwere, Maßnahmen nach STOP mit
 * Wirksamkeitskontrolle). Regeln, Nummern, Fristen und Erinnerungen in der Datenbank (Migration 0087).
 */
import { sql } from 'drizzle-orm';
import { qmAssessments, qmHazards, qmMeasures, qmProcessAutomations, qmProcessCourses, qmProcessDocuments, qmProcesses } from '../db/schema';
import { defineModel, Options } from '../core/model';

const APP = 'Qualität';

export const PROCESS_KINDS: Options = [
  ['management', 'Führungsprozess'],
  ['core', 'Kernprozess'],
  ['support', 'Unterstützungsprozess'],
];

/** Gefährdungsfaktoren nach der Leitlinie der Gemeinsamen Deutschen Arbeitsschutzstrategie (GDA), dazu Risikoarten für ISO 9001 6.1 */
export const FACTORS: Options = [
  ['mechanical', 'Mechanische Gefährdung'],
  ['electrical', 'Elektrische Gefährdung'],
  ['substances', 'Gefahrstoffe'],
  ['biological', 'Biologische Arbeitsstoffe'],
  ['fire', 'Brand- und Explosionsgefährdung'],
  ['thermal', 'Thermische Gefährdung'],
  ['physical', 'Physikalische Einwirkungen (Lärm, Vibration, Strahlung)'],
  ['environment', 'Arbeitsumgebung (Klima, Beleuchtung, Verkehrswege)'],
  ['strain', 'Physische Belastung'],
  ['psychological', 'Psychische Belastung'],
  ['other_hazard', 'Sonstige Gefährdung'],
  ['risk_customer', 'Risiko: Kunden und Markt'],
  ['risk_supplier', 'Risiko: Lieferanten und Material'],
  ['risk_people', 'Risiko: Personal und Wissen'],
  ['risk_process', 'Risiko: Prozesse und Qualität'],
  ['risk_legal', 'Risiko: Recht und Vorschriften'],
  ['risk_it', 'Risiko: IT und Daten'],
  ['risk_finance', 'Risiko: Finanzen'],
  ['risk_environment', 'Risiko: Umwelt'],
];

const SCALE_P: Options = [
  ['1', '1 – sehr selten'],
  ['2', '2 – selten'],
  ['3', '3 – gelegentlich'],
  ['4', '4 – häufig'],
  ['5', '5 – sehr häufig'],
];
const SCALE_S: Options = [
  ['1', '1 – geringfügig'],
  ['2', '2 – leicht (Erste Hilfe)'],
  ['3', '3 – mittel (Ausfall von Tagen)'],
  ['4', '4 – schwer (bleibende Schäden)'],
  ['5', '5 – tödlich / existenzbedrohend'],
];

export const STOP: Options = [
  ['S', 'S – Substitution (Gefahr beseitigen)'],
  ['T', 'T – Technisch'],
  ['O', 'O – Organisatorisch'],
  ['P', 'P – Persönlich (PSA, Unterweisung)'],
];
export const MEASURE_STATES: Options = [
  ['open', 'Offen'],
  ['done', 'Umgesetzt – Wirksamkeit prüfen'],
  ['effective', 'Wirksam'],
  ['ineffective', 'Nicht wirksam'],
];

export const qmProcessModel = defineModel({
  name: 'qm_process',
  label: 'Prozess',
  labelPlural: 'Prozesse',
  app: APP,
  icon: 'flow',
  table: qmProcesses,
  displayField: 'name',
  order: 'sequence',
  companyField: 'companyId',
  groups: [
    { key: 'main', label: 'Prozess' },
    { key: 'detail', label: 'Beschreibung' },
    { key: 'links', label: 'Dokumente, Schulungen, Ablauf' },
  ],
  fields: {
    name: { label: 'Name', type: 'char', required: true, maxLength: 200, list: true, search: true, group: 'main' },
    kind: { label: 'Art', type: 'selection', required: true, options: PROCESS_KINDS, list: true, group: 'main' },
    sequence: { label: 'Reihenfolge', type: 'int', list: true, group: 'main', help: 'Von links nach rechts in der Landkarte' },
    parentId: { label: 'Teil von', type: 'many2one', relation: 'qm_process', list: true, group: 'main', help: 'Teilprozess eines anderen Prozesses (übernimmt dessen Art)' },
    ownerId: { label: 'Prozessverantwortlich', type: 'many2one', relation: 'user', list: true, group: 'main' },
    departmentId: { label: 'Abteilung', type: 'many2one', relation: 'department', group: 'main' },
    purpose: { label: 'Zweck', type: 'text', search: true, group: 'main' },
    inputs: { label: 'Eingaben', type: 'text', group: 'detail', help: 'Was der Prozess braucht, z. B. Kundenanfrage, Auftrag' },
    outputs: { label: 'Ergebnisse', type: 'text', group: 'detail', help: 'Was herauskommt, z. B. Angebot, Abnahmeprotokoll' },
    kpis: { label: 'Kennzahlen', type: 'text', group: 'detail', help: 'Woran man sieht, ob der Prozess gut läuft' },
    description: { label: 'Ablauf', type: 'html', group: 'detail' },
    documentIds: {
      label: 'QM-Dokumente',
      type: 'many2many',
      relation: 'qm_document',
      through: { table: qmProcessDocuments, from: 'processId', to: 'documentId' },
      group: 'links',
    },
    courseIds: { label: 'Schulungen', type: 'many2many', relation: 'lms_course', through: { table: qmProcessCourses, from: 'processId', to: 'courseId' }, group: 'links' },
    automationIds: {
      label: 'Automatisierungen',
      type: 'many2many',
      relation: 'automation',
      through: { table: qmProcessAutomations, from: 'processId', to: 'automationId' },
      group: 'links',
      help: 'Regeln, die Schritte dieses Prozesses erledigen (Einstellungen › Automatisierungen)',
    },
    childIds: { label: 'Teilprozesse', type: 'one2many', relation: 'qm_process', inverse: 'parentId', group: 'links' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
  },
  actions: [
    {
      key: 'map',
      label: 'In der Landkarte',
      permission: 'read',
      async run(record) {
        return { message: 'Prozesslandkarte öffnen', url: `/qm/prozesse/${record.id}` };
      },
    },
  ],
});

export const qmAssessmentModel = defineModel({
  name: 'qm_assessment',
  label: 'Gefährdungsbeurteilung / Risiko',
  labelPlural: 'Gefährdungsbeurteilungen und Risiken',
  app: APP,
  icon: 'hardhat',
  table: qmAssessments,
  displayField: 'title',
  order: 'number',
  companyField: 'companyId',
  readonlyIf: { state: 'archived' },
  groups: [
    { key: 'main', label: 'Beurteilung' },
    { key: 'hazards', label: 'Gefährdungen bzw. Risiken' },
    { key: 'review', label: 'Wirksamkeit und Überprüfung' },
  ],
  fields: {
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    kind: {
      label: 'Art',
      type: 'selection',
      required: true,
      list: true,
      group: 'main',
      options: [
        ['hazard', 'Gefährdungsbeurteilung (ArbSchG)'],
        ['risk', 'Risiken und Chancen (ISO 9001)'],
      ],
    },
    title: { label: 'Titel', type: 'char', required: true, maxLength: 300, list: true, search: true, group: 'main', help: 'z. B. Tätigkeit „Arbeiten im Leitungsgraben“ oder Arbeitsplatz „Lager“' },
    scope: { label: 'Arbeitsplatz / Tätigkeit / Bereich', type: 'text', search: true, group: 'main' },
    departmentId: { label: 'Abteilung', type: 'many2one', relation: 'department', list: true, group: 'main' },
    processId: { label: 'Prozess', type: 'many2one', relation: 'qm_process', group: 'main' },
    responsibleId: { label: 'Verantwortlich', type: 'many2one', relation: 'user', list: true, group: 'main', help: 'Bekommt Wiedervorlage und Meldungen zu unwirksamen Maßnahmen' },
    participants: { label: 'Beteiligt', type: 'text', group: 'main', help: 'z. B. Fachkraft für Arbeitssicherheit, Betriebsarzt, Beschäftigte' },
    state: {
      label: 'Status',
      type: 'selection',
      readonly: true,
      list: true,
      group: 'main',
      options: [
        ['draft', 'In Arbeit'],
        ['active', 'In Kraft'],
        ['archived', 'Beendet'],
      ],
    },
    hazardIds: { label: 'Gefährdungen', type: 'one2many', relation: 'qm_hazard', inverse: 'assessmentId', group: 'hazards' },
    assessedOn: { label: 'Beurteilt am', type: 'date', list: true, group: 'review' },
    reviewMonths: { label: 'Überprüfen alle … Monate', type: 'int', group: 'review' },
    nextReview: { label: 'Nächste Überprüfung', type: 'date', readonly: true, list: true, group: 'review' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
  },
  actions: [
    {
      key: 'activate',
      label: 'In Kraft setzen',
      primary: true,
      visibleIf: { state: 'draft' },
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'active' });
        return 'Beurteilung in Kraft – die Wiedervorlage ist geplant';
      },
    },
    {
      key: 'reviewed',
      label: 'Überprüft',
      visibleIf: { state: 'active' },
      input: { note: { label: 'Ergebnis der Überprüfung', type: 'text', required: true } },
      async run(_record, input, ctx) {
        await ctx.set({ assessedOn: new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' }) });
        await ctx.note(`Überprüft: ${String(input.note)}`);
        return 'Überprüfung festgehalten, nächste Frist gesetzt';
      },
    },
    {
      key: 'pdf',
      label: 'PDF',
      permission: 'read',
      async run(record) {
        return { message: 'PDF öffnen', url: `/api/qm/assessments/${record.id}/pdf` };
      },
    },
    {
      key: 'close',
      label: 'Beurteilung beenden',
      visibleIf: { state: ['draft', 'active'] },
      confirm: 'Die Beurteilung gilt nicht mehr (z. B. Tätigkeit entfällt) und wird nicht mehr erinnert. Weiter?',
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'archived' });
        return 'Beurteilung beendet';
      },
    },
  ],
});

export const qmHazardModel = defineModel({
  name: 'qm_hazard',
  label: 'Gefährdung / Risiko',
  labelPlural: 'Gefährdungen und Risiken',
  app: APP,
  icon: 'alert',
  table: qmHazards,
  companyVia: 'assessmentId',
  displayField: 'description',
  order: 'sequence',
  hideInMenu: true,
  groups: [
    { key: 'main', label: 'Gefährdung' },
    { key: 'rating', label: 'Bewertung' },
    { key: 'measures', label: 'Maßnahmen' },
  ],
  fields: {
    assessmentId: { label: 'Beurteilung', type: 'many2one', relation: 'qm_assessment', required: true, group: 'main' },
    sequence: { label: 'Reihenfolge', type: 'int', group: 'main' },
    factor: { label: 'Gefährdungsfaktor / Risikoart', type: 'selection', required: true, options: FACTORS, list: true, group: 'main' },
    description: { label: 'Beschreibung', type: 'text', required: true, list: true, search: true, group: 'main', help: 'Was kann passieren? z. B. Verschüttung beim Arbeiten im ungesicherten Graben' },
    affected: { label: 'Betroffen', type: 'char', maxLength: 200, group: 'main' },
    opportunity: { label: 'Chance statt Risiko', type: 'bool', group: 'main' },
    probability: { label: 'Wahrscheinlichkeit', type: 'selection', options: SCALE_P, required: true, group: 'rating' },
    severity: { label: 'Schwere', type: 'selection', options: SCALE_S, required: true, group: 'rating' },
    risk: { label: 'Risiko', type: 'int', readonly: true, list: true, group: 'rating', help: 'Wahrscheinlichkeit × Schwere: bis 4 gering, bis 9 mittel, bis 15 hoch, darüber sehr hoch' },
    residualProbability: { label: 'Wahrscheinlichkeit nach Maßnahmen', type: 'selection', options: SCALE_P, group: 'rating' },
    residualSeverity: { label: 'Schwere nach Maßnahmen', type: 'selection', options: SCALE_S, group: 'rating' },
    residualRisk: { label: 'Restrisiko', type: 'int', readonly: true, list: true, group: 'rating' },
    note: { label: 'Hinweis', type: 'text', group: 'rating' },
    measureIds: { label: 'Maßnahmen', type: 'one2many', relation: 'qm_measure', inverse: 'hazardId', group: 'measures' },
  },
});

export const qmMeasureModel = defineModel({
  name: 'qm_measure',
  label: 'Maßnahme',
  labelPlural: 'Maßnahmen',
  app: APP,
  icon: 'check',
  table: qmMeasures,
  companyVia: 'hazardId',
  displayField: 'description',
  order: 'dueOn',
  // wer keine Beurteilungen sieht, sieht nur die eigenen Maßnahmen
  rowAccess: (user) => (user.permissions.has('*') || user.permissions.has('qm_assessment.read') ? undefined : sql`${qmMeasures.responsibleId} = ${user.id}`),
  kanban: { groupBy: 'state', fields: ['description', 'stop', 'dueOn'], date: 'dueOn', people: 'responsibleId', doneIf: { state: ['effective'] } },
  groups: [
    { key: 'main', label: 'Maßnahme' },
    { key: 'check', label: 'Umsetzung und Wirksamkeit' },
  ],
  fields: {
    hazardId: { label: 'Gefährdung', type: 'many2one', relation: 'qm_hazard', required: true, list: true, group: 'main' },
    stop: { label: 'Art (STOP)', type: 'selection', options: STOP, required: true, list: true, group: 'main' },
    description: { label: 'Maßnahme', type: 'text', required: true, list: true, search: true, group: 'main' },
    responsibleId: { label: 'Zuständig', type: 'many2one', relation: 'user', list: true, group: 'main' },
    dueOn: { label: 'Bis', type: 'date', list: true, group: 'main' },
    documentId: { label: 'Betriebsanweisung / Dokument', type: 'many2one', relation: 'qm_document', group: 'main' },
    courseId: { label: 'Unterweisung / Kurs', type: 'many2one', relation: 'lms_course', group: 'main' },
    state: { label: 'Stand', type: 'selection', options: MEASURE_STATES, readonly: true, list: true, group: 'check' },
    doneOn: { label: 'Umgesetzt am', type: 'date', group: 'check' },
    checkOn: { label: 'Wirksamkeit prüfen am', type: 'date', list: true, group: 'check', help: 'Vorschlag: 30 Tage nach Umsetzung' },
    checkedOn: { label: 'Geprüft am', type: 'date', readonly: true, group: 'check' },
    checkNote: { label: 'Ergebnis der Prüfung', type: 'text', group: 'check' },
  },
  actions: [
    {
      key: 'done',
      label: 'Umgesetzt',
      primary: true,
      visibleIf: { state: 'open' },
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'done' });
        return 'Umgesetzt – die Wirksamkeitskontrolle ist vorgemerkt';
      },
    },
    {
      key: 'effective',
      label: 'Wirksam',
      primary: true,
      visibleIf: { state: 'done' },
      input: { checkNote: { label: 'Wie geprüft?', type: 'text' } },
      async run(_record, input, ctx) {
        await ctx.set({ state: 'effective', checkNote: input.checkNote ?? null });
        return 'Als wirksam festgehalten';
      },
    },
    {
      key: 'ineffective',
      label: 'Nicht wirksam',
      visibleIf: { state: 'done' },
      input: { checkNote: { label: 'Warum nicht?', type: 'text', required: true } },
      async run(_record, input, ctx) {
        await ctx.set({ state: 'ineffective', checkNote: input.checkNote });
        return 'Festgehalten – die verantwortliche Person der Beurteilung wird benachrichtigt';
      },
    },
    {
      key: 'reopen',
      label: 'Wieder öffnen',
      visibleIf: { state: ['done', 'ineffective'] },
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'open' });
        return 'Wieder offen';
      },
    },
  ],
});
