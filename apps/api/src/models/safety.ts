/**
 * Arbeitssicherheit (aus den Odoo-Studio-Objekten Begehungen, Feststellungen, Personenschäden, Arbeitssicherheit):
 *  - Begehung mit Feststellungen; Feststellungen laufen als Board durch Phasen bis zur Wirksamkeitskontrolle
 *  - Personenschaden (Arbeits-, Wege-, Beinaheunfall) mit Hinweis auf die Unfallanzeige an die Berufsgenossenschaft
 *  - Arbeitsmedizinische Vorsorge je Mitarbeiter (Pflicht-, Angebots-, Wunschvorsorge)
 * Zähler, Vorgaben und Abschlussregeln setzt die Datenbank (Trigger, Migration 0014).
 */
import { and, asc, eq } from 'drizzle-orm';
import type { Content } from 'pdfmake/interfaces';
import { bodyParts, findings, findingStages, healthChecks, injuries, injuryBodyParts, injuryStages, inspections } from '../db/schema';
import { defineModel, Options } from '../core/model';
import { formatDate, GREY, mm } from '../core/pdf';

const APP = 'Arbeitssicherheit';

export const AREAS: Options = [
  ['site', 'Einsatzort'],
  ['depot', 'Lager / Bauhof'],
  ['workshop', 'Werkstatt'],
  ['office', 'Büro'],
  ['vehicle', 'Fahrzeuge'],
  ['other', 'Sonstiges'],
];

export const RATINGS: Options = [
  ['ok', 'In Ordnung'],
  ['note', 'Hinweis'],
  ['defect', 'Mangel'],
  ['danger', 'Gefährlicher Mangel'],
];

const NEED: Options = [
  ['none', 'Kein'],
  ['later', 'Bis zur Frist'],
  ['now', 'Sofort'],
];

const stageFields = {
  name: { label: 'Name', type: 'char' as const, required: true, maxLength: 100, list: true, search: true },
  sequence: { label: 'Reihenfolge', type: 'int' as const, list: true },
  folded: { label: 'Im Board eingeklappt', type: 'bool' as const, list: true },
  closed: { label: 'Gilt als abgeschlossen', type: 'bool' as const, list: true },
};

export const findingStageModel = defineModel({
  name: 'finding_stage',
  label: 'Phase (Feststellung)',
  labelPlural: 'Phasen der Feststellungen',
  app: 'Einstellungen',
  icon: 'columns',
  table: findingStages,
  displayField: 'name',
  order: 'sequence',
  fields: stageFields,
});

export const injuryStageModel = defineModel({
  name: 'injury_stage',
  label: 'Phase (Personenschaden)',
  labelPlural: 'Phasen der Personenschäden',
  app: 'Einstellungen',
  icon: 'columns',
  table: injuryStages,
  displayField: 'name',
  order: 'sequence',
  fields: stageFields,
});

export const bodyPartModel = defineModel({
  name: 'body_part',
  label: 'Körperteil',
  labelPlural: 'Körperteile',
  app: 'Einstellungen',
  icon: 'tag',
  table: bodyParts,
  displayField: 'name',
  order: 'sequence',
  fields: {
    name: { label: 'Name', type: 'char', required: true, maxLength: 100, list: true, search: true },
    sequence: { label: 'Reihenfolge', type: 'int', list: true },
  },
});

/* ───────────── Begehung und Feststellungen ───────────── */

export const inspectionModel = defineModel({
  name: 'inspection',
  label: 'Begehung',
  labelPlural: 'Begehungen',
  app: APP,
  icon: 'clipboard',
  table: inspections,
  displayField: 'number',
  calendar: { start: 'date', title: ['name'], color: 'projectId', filter: 'projectId', holidays: true },
  order: '-date',
  companyField: 'companyId',
  groups: [
    { key: 'main', label: 'Begehung' },
    { key: 'findings', label: 'Feststellungen' },
    { key: 'notes', label: 'Teilnehmer und Notizen' },
  ],
  fields: {
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    name: { label: 'Anlass / Ort', type: 'char', required: true, maxLength: 200, list: true, search: true, group: 'main' },
    date: { label: 'Datum', type: 'date', required: true, list: true, group: 'main' },
    area: { label: 'Bereich', type: 'selection', options: AREAS, list: true, group: 'main' },
    projectId: { label: 'Projekt / Einsatzort', type: 'many2one', relation: 'project', list: true, group: 'main' },
    departmentId: { label: 'Abteilung', type: 'many2one', relation: 'department', group: 'main' },
    userId: { label: 'Verantwortlich', type: 'many2one', relation: 'user', group: 'main' },
    findingCount: { label: 'Feststellungen', type: 'int', readonly: true, list: true, group: 'main' },
    openFindings: { label: 'davon offen', type: 'int', readonly: true, list: true, group: 'main' },
    findingIds: { label: 'Feststellungen', type: 'one2many', relation: 'finding', inverse: 'inspectionId', group: 'findings' },
    participants: { label: 'Teilnehmer', type: 'text', group: 'notes' },
    notes: { label: 'Notizen', type: 'text', group: 'notes' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
  },
  /** Begehungsprotokoll: alle Feststellungen mit Bewertung, Maßnahme, Frist und Stand */
  async pdfDocument(record, { tx }) {
    const disp = (record._display ?? {}) as Record<string, string>;
    const rows = await tx
      .select({ f: findings, stage: findingStages.name })
      .from(findings)
      .leftJoin(findingStages, eq(findingStages.id, findings.stageId))
      .where(and(eq(findings.inspectionId, record.id as number), eq(findings.active, true)))
      .orderBy(asc(findings.sequence), asc(findings.id));
    const label = (opts: Options, v: unknown) => opts.find(([k]) => k === v)?.[1] ?? '';
    const body: Content[] = [];
    if (record.participants) body.push({ text: [{ text: 'Teilnehmer: ', bold: true }, String(record.participants)], margin: [0, 0, 0, mm(3)] });
    const head = ['Nr.', 'Feststellung', 'Bewertung', 'Maßnahme', 'Frist', 'Stand'].map((t) => ({ text: t, bold: true, color: GREY, fontSize: 8.5 }));
    body.push({
      table: {
        headerRows: 1,
        widths: [mm(8), '*', mm(24), '*', mm(18), mm(22)],
        body: [
          head,
          ...rows.map(({ f, stage }, i) => [
            String(i + 1),
            { stack: [{ text: f.name, bold: true }, ...(f.description ? [{ text: f.description, fontSize: 8.5 }] : [])] },
            { text: label(RATINGS, f.rating), color: f.rating === 'danger' || f.rating === 'defect' ? '#b3261e' : undefined },
            { stack: [{ text: f.implementedMeasures ? `Umgesetzt: ${f.implementedMeasures}` : (f.recommendedMeasures ?? '–'), fontSize: 9 }] },
            formatDate(f.deadline),
            f.closedAt ? `${stage ?? ''}\n${formatDate(f.closedAt)}` : (stage ?? ''),
          ]),
        ],
      },
      layout: 'lightHorizontalLines',
    });
    if (!rows.length) body.push({ text: 'Keine Feststellungen.', color: GREY, margin: [0, mm(2), 0, 0] });
    if (record.notes) body.push({ text: [{ text: 'Notizen: ', bold: true }, String(record.notes)], margin: [0, mm(4), 0, 0] });
    body.push({
      columns: [
        { stack: [{ canvas: [{ type: 'line', x1: 0, y1: 0, x2: 180, y2: 0, lineWidth: 0.6, lineColor: GREY }] }, { text: 'Datum, Unterschrift Verantwortlicher', fontSize: 8, color: GREY }] },
        { stack: [{ canvas: [{ type: 'line', x1: 0, y1: 0, x2: 180, y2: 0, lineWidth: 0.6, lineColor: GREY }] }, { text: 'Datum, Unterschrift Fachkraft für Arbeitssicherheit', fontSize: 8, color: GREY }] },
      ],
      margin: [0, mm(18), 0, 0],
    });
    const info: [string, string][] = [
      ['Nummer', String(record.number ?? '')],
      ['Datum', formatDate(record.date)],
      ...(record.area ? [['Bereich', label(AREAS, record.area)] as [string, string]] : []),
      ...(disp.projectId ? [['Projekt', disp.projectId] as [string, string]] : []),
      ['Feststellungen', `${record.findingCount ?? 0}, davon offen ${record.openFindings ?? 0}`],
    ];
    return { subject: `Begehungsprotokoll ${record.number}: ${record.name}`, recipient: [], info, body, fileName: `Begehung_${record.number}.pdf` };
  },
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('inspection');
    },
  },
});

export const findingModel = defineModel({
  name: 'finding',
  label: 'Feststellung',
  labelPlural: 'Feststellungen',
  app: APP,
  icon: 'alert',
  table: findings,
  displayField: 'name',
  calendar: { start: 'deadline', title: ['name'], color: 'inspectionId', filter: 'userId', warn: { field: 'closedAt', empty: true, overdue: true, label: 'überfällig' }, muted: { field: 'closedAt' }, holidays: true },
  order: 'sequence',
  companyField: 'companyId',
  defaultView: 'kanban',
  kanban: { groupBy: 'stageId', fields: ['inspectionId', 'rating', 'deadline', 'priority'] },
  groups: [
    { key: 'main', label: 'Feststellung' },
    { key: 'measure', label: 'Maßnahme' },
  ],
  fields: {
    name: { label: 'Kurzbeschreibung', type: 'char', required: true, maxLength: 200, list: true, search: true, group: 'main' },
    inspectionId: { label: 'Begehung', type: 'many2one', relation: 'inspection', required: true, list: true, group: 'main' },
    stageId: { label: 'Phase', type: 'many2one', relation: 'finding_stage', list: true, group: 'main' },
    rating: { label: 'Bewertung', type: 'selection', options: RATINGS, list: true, group: 'main' },
    actionNeed: { label: 'Handlungsbedarf', type: 'selection', options: NEED, group: 'main' },
    priority: { label: 'Priorität', type: 'selection', required: true, options: [['0', 'Normal'], ['1', 'Hoch']], group: 'main' },
    description: { label: 'Beschreibung', type: 'text', group: 'main' },
    recommendedMeasures: { label: 'Empfohlene Maßnahme(n)', type: 'text', group: 'measure' },
    deadline: { label: 'Maßnahmenfrist', type: 'date', list: true, group: 'measure' },
    userId: { label: 'Verantwortlich', type: 'many2one', relation: 'user', list: true, group: 'measure' },
    implementedMeasures: { label: 'Umgesetzte Maßnahme(n)', type: 'text', group: 'measure' },
    effectivenessCheckedAt: { label: 'Wirksamkeit kontrolliert am', type: 'date', group: 'measure' },
    closedAt: { label: 'Abgeschlossen am', type: 'date', readonly: true, group: 'measure' },
    sequence: { label: 'Reihenfolge', type: 'int', hidden: true },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  hooks: {
    beforeCreate(data) {
      if (data.rating === 'danger' && !data.priority) data.priority = '1';
      if (data.rating === 'danger' && !data.actionNeed) data.actionNeed = 'now';
    },
  },
});

/* ───────────── Personenschäden ───────────── */

export const INCIDENT_TYPES: Options = [
  ['work', 'Arbeitsunfall'],
  ['commute', 'Wegeunfall'],
  ['business_trip', 'Unfall auf Dienstreise'],
  ['near_miss', 'Beinaheunfall'],
  ['first_aid', 'Erste-Hilfe-Leistung (Verbandbuch)'],
];

export const injuryModel = defineModel({
  name: 'injury',
  label: 'Personenschaden',
  labelPlural: 'Personenschäden',
  app: APP,
  icon: 'firstaid',
  table: injuries,
  displayField: 'name',
  order: '-occurredAt',
  companyField: 'companyId',
  defaultView: 'kanban',
  kanban: { groupBy: 'stageId', fields: ['number', 'employeeId', 'incidentType', 'occurredAt', 'priority'] },
  groups: [
    { key: 'main', label: 'Vorfall' },
    { key: 'injury', label: 'Verletzung und Erste Hilfe' },
    { key: 'travel', label: 'Weg und Verkehr' },
    { key: 'analysis', label: 'Ursachen und Maßnahmen' },
    { key: 'bg', label: 'Meldung an die Berufsgenossenschaft' },
  ],
  fields: {
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    name: { label: 'Kurzbeschreibung', type: 'char', required: true, maxLength: 200, list: true, search: true, group: 'main' },
    incidentType: { label: 'Vorfallart', type: 'selection', required: true, options: INCIDENT_TYPES, list: true, group: 'main' },
    occurredAt: { label: 'Unfallzeitpunkt', type: 'datetime', required: true, list: true, group: 'main' },
    employeeId: { label: 'Betroffener Mitarbeiter', type: 'many2one', relation: 'employee', list: true, group: 'main' },
    departmentId: { label: 'Abteilung', type: 'many2one', relation: 'department', group: 'main' },
    projectId: { label: 'Projekt / Einsatzort', type: 'many2one', relation: 'project', group: 'main' },
    location: { label: 'Unfallort', type: 'text', group: 'main' },
    course: { label: 'Unfallhergang', type: 'text', group: 'main' },
    witnesses: { label: 'Augenzeuge(n)', type: 'char', maxLength: 300, group: 'main' },
    stageId: { label: 'Phase', type: 'many2one', relation: 'injury_stage', list: true, group: 'main' },
    priority: { label: 'Priorität', type: 'selection', required: true, options: [['0', 'Normal'], ['1', 'Hoch']], group: 'main' },
    userId: { label: 'Verantwortlich', type: 'many2one', relation: 'user', group: 'main' },
    bodyPartIds: {
      label: 'Verletzte Körperteile',
      type: 'many2many',
      relation: 'body_part',
      through: { table: injuryBodyParts, from: 'injuryId', to: 'bodyPartId' },
      group: 'injury',
    },
    injuryDescription: { label: 'Verletzungsbeschreibung', type: 'text', group: 'injury' },
    firstAid: { label: 'Erste-Hilfe-Maßnahme', type: 'text', group: 'injury' },
    firstAider: { label: 'Ersthelfer', type: 'char', maxLength: 200, group: 'injury' },
    dressingMaterial: { label: 'Verbrauchtes Verbandmaterial', type: 'text', group: 'injury' },
    ppeStatus: {
      label: 'PSA getragen',
      type: 'selection',
      group: 'injury',
      options: [
        ['complete', 'Vollständig'],
        ['partial', 'Teilweise'],
        ['none', 'Keine'],
      ],
    },
    ppeWorn: { label: 'Welche PSA wurde getragen?', type: 'text', group: 'injury', showIf: { ppeStatus: ['complete', 'partial'] } },
    firstNoticeBy: { label: 'Erste Kenntnisnahme durch', type: 'char', maxLength: 200, group: 'injury' },
    reportedOn: { label: 'Gemeldet am', type: 'date', group: 'injury' },
    trafficAccident: { label: 'Verkehrsunfall', type: 'bool', group: 'travel' },
    policeStation: { label: 'Polizeidienststelle', type: 'char', maxLength: 200, group: 'travel', showIf: { trafficAccident: true } },
    policeFileNumber: { label: 'Polizeiliches Aktenzeichen', type: 'char', maxLength: 100, group: 'travel', showIf: { trafficAccident: true } },
    transport: {
      label: 'Verkehrsmittel',
      type: 'selection',
      group: 'travel',
      showIf: { incidentType: ['commute', 'business_trip'] },
      options: [
        ['company_car', 'Firmenfahrzeug'],
        ['car', 'Privat-PKW'],
        ['public', 'Öffentliche Verkehrsmittel'],
        ['bike', 'Fahrrad'],
        ['foot', 'Zu Fuß'],
        ['other', 'Sonstiges'],
      ],
    },
    travelStart: { label: 'Startort', type: 'text', group: 'travel', showIf: { incidentType: ['commute', 'business_trip'] } },
    travelDestination: { label: 'Zielort', type: 'text', group: 'travel', showIf: { incidentType: ['commute', 'business_trip'] } },
    routeDeviation: { label: 'Abweichung vom direkten Weg', type: 'bool', group: 'travel', showIf: { incidentType: ['commute', 'business_trip'] } },
    deviationReason: { label: 'Begründung der Abweichung', type: 'text', group: 'travel', showIf: { routeDeviation: true } },
    violence: { label: 'Gewaltereignis', type: 'bool', group: 'analysis' },
    cause: { label: 'Unfallursache', type: 'char', maxLength: 300, group: 'analysis' },
    reasons: { label: 'Gründe für den Vorfall', type: 'text', group: 'analysis' },
    immediateMeasures: { label: 'Sofortmaßnahmen', type: 'char', maxLength: 500, group: 'analysis' },
    improvements: { label: 'Maßnahmen zur Verbesserung', type: 'text', group: 'analysis' },
    daysOff: { label: 'Arbeitsunfähig (Kalendertage)', type: 'int', group: 'bg', help: 'Mehr als drei Tage: Unfallanzeige an die Berufsgenossenschaft binnen drei Tagen' },
    bgReportRequired: { label: 'Unfallanzeige nötig', type: 'bool', readonly: true, list: true, group: 'bg' },
    bgReportedOn: { label: 'Unfallanzeige erstattet am', type: 'date', group: 'bg' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
  },
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('injury');
    },
  },
});

/* ───────────── Arbeitsmedizinische Vorsorge ───────────── */

export const CHECK_TYPES: Options = [
  ['driving', 'Fahr-, Steuer- und Überwachungstätigkeit (G 25)'],
  ['respiratory', 'Atemschutzgeräte (G 26)'],
  ['noise', 'Lärm (G 20)'],
  ['screen', 'Bildschirmarbeit (G 37)'],
  ['heights', 'Arbeiten mit Absturzgefahr (G 41)'],
  ['skin', 'Feuchtarbeit / Hautgefährdung (G 24)'],
  ['vibration', 'Vibrationen (G 46)'],
  ['other', 'Sonstige'],
];

export const healthCheckModel = defineModel({
  name: 'health_check',
  label: 'Vorsorge',
  labelPlural: 'Vorsorge',
  app: APP,
  icon: 'heart',
  table: healthChecks,
  displayField: 'name',
  calendar: { start: 'nextDue', title: ['employeeId', 'checkType'], color: 'checkType', filter: 'employeeId', warn: { field: 'nextDue', overdue: true, label: 'überfällig' }, holidays: true },
  order: 'nextDue',
  companyField: 'companyId',
  fields: {
    employeeId: { label: 'Mitarbeiter', type: 'many2one', relation: 'employee', required: true, list: true },
    checkType: { label: 'Vorsorgeart', type: 'selection', required: true, options: CHECK_TYPES, list: true },
    kind: {
      label: 'Vorsorge',
      type: 'selection',
      required: true,
      list: true,
      options: [
        ['mandatory', 'Pflichtvorsorge'],
        ['offer', 'Angebotsvorsorge'],
        ['request', 'Wunschvorsorge'],
      ],
    },
    name: { label: 'Bezeichnung', type: 'char', maxLength: 200, search: true, help: 'leer = Vorsorgeart' },
    offeredOn: { label: 'Angeboten am', type: 'date', showIf: { kind: ['offer', 'request'] } },
    accepted: { label: 'Angebot angenommen', type: 'bool', list: true, showIf: { kind: ['offer', 'request'] } },
    acceptedOn: { label: 'Angenommen am', type: 'date', showIf: { accepted: true } },
    doneOn: { label: 'Durchgeführt am', type: 'date', list: true },
    nextDue: { label: 'Nächste Vorsorge fällig', type: 'date', list: true },
    notes: { label: 'Notizen', type: 'text', help: 'Nur Termine und Teilnahme – Befunde gehören nicht in Kraken (ärztliche Schweigepflicht)' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, hidden: true },
  },
  hooks: {
    beforeCreate(data) {
      if (!data.name && typeof data.checkType === 'string') data.name = CHECK_TYPES.find(([k]) => k === data.checkType)?.[1].replace(/ \(G \d+\)$/, '') ?? null;
      if (data.kind === 'mandatory') data.accepted = true;
    },
    beforeWrite(data, old) {
      const kind = data.kind ?? old.kind;
      if (kind === 'mandatory' && data.kind !== undefined) data.accepted = true;
    },
  },
});
