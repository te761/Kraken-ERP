/**
 * Genehmigungen und Auskünfte (App Projekte): was vor Arbeitsbeginn auf der Baustelle vorliegen muss – Leitungsauskunft
 * (Bestandspläne der Leitungsträger), verkehrsrechtliche Anordnung, Aufbruch- bzw. Sondernutzungserlaubnis,
 * Baugenehmigung, wasserrechtliche Erlaubnis, Kampfmittelfreigabe … – je Projekt, optional je Aufgabe (Abschnitt).
 *  - Stand: zu beantragen → beantragt → erteilt (mit Gültigkeit und Auflagen) oder abgelehnt; erteilt wird nach dem
 *    Ende der Gültigkeit von selbst „abgelaufen“, verlängert wieder „erteilt“; „erledigt“, wenn sie nicht mehr gebraucht wird
 *  - Einsätze auf dem Projekt bekommen einen Hinweis, solange eine vor Arbeitsbeginn nötige Genehmigung fehlt, abgelehnt
 *    ist oder die Einsatztage nicht abdeckt (Plantafel und Kalender der Einsatzplanung zeigen ihn)
 * Regeln, Hinweise an den Einsätzen und die täglichen Erinnerungen (läuft ab, Einsätze ohne gültige Genehmigung) stehen
 * in der Datenbank (Migration 0176).
 */
import { permits } from '../db/schema';
import { defineModel, Options } from '../core/model';
import { formatDate } from '../core/pdf';

const APP = 'Projekte';

export const PERMIT_KINDS: Options = [
  ['utility_info', 'Leitungsauskunft (Bestandspläne der Leitungsträger)'],
  ['traffic', 'Verkehrsrechtliche Anordnung (Absperrung, Beschilderung)'],
  ['road_use', 'Aufbruch- / Sondernutzungserlaubnis (öffentliche Fläche)'],
  ['building', 'Baugenehmigung / Bauanzeige'],
  ['water', 'Wasserrechtliche Erlaubnis (Wasserhaltung, Einleitung)'],
  ['ordnance', 'Kampfmittelfreigabe'],
  ['nature', 'Natur- und Baumschutz'],
  ['noise', 'Ausnahme Lärmschutz / Arbeitszeit'],
  ['other', 'Sonstige Genehmigung'],
];

export const PERMIT_STATES: Options = [
  ['draft', 'Zu beantragen'],
  ['requested', 'Beantragt'],
  ['granted', 'Erteilt'],
  ['rejected', 'Abgelehnt'],
  ['expired', 'Abgelaufen'],
  ['closed', 'Erledigt'],
];

const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const until = (v: unknown) => (v ? ` bis ${formatDate(v as string)}` : ' ohne Enddatum');

export const permitModel = defineModel({
  name: 'permit',
  label: 'Genehmigung',
  labelPlural: 'Genehmigungen',
  app: APP,
  icon: 'shield',
  table: permits,
  displayField: 'number',
  order: 'validUntil',
  companyField: 'companyId',
  readonlyIf: { state: 'closed' },
  calendar: {
    start: 'validUntil',
    title: ['number', 'name'],
    color: 'projectId',
    filter: 'projectId',
    warn: { field: 'state', values: ['expired'], label: 'abgelaufen' },
    muted: { field: 'state', values: ['closed', 'rejected'] },
    holidays: true,
  },
  groups: [
    { key: 'main', label: 'Genehmigung' },
    { key: 'authority', label: 'Behörde und Antrag' },
    { key: 'validity', label: 'Gültigkeit und Auflagen' },
    { key: 'notes', label: 'Notizen' },
  ],
  fields: {
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    name: {
      label: 'Gegenstand',
      type: 'char',
      maxLength: 200,
      required: true,
      list: true,
      search: true,
      group: 'main',
      help: 'z. B. „Halbseitige Sperrung Hauptstraße“ oder „Leitungsauskunft Gas/Wasser“',
    },
    kind: { label: 'Art', type: 'selection', options: PERMIT_KINDS, required: true, list: true, group: 'main' },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', required: true, list: true, group: 'main' },
    taskId: {
      label: 'Aufgabe / Abschnitt',
      type: 'many2one',
      relation: 'task',
      group: 'main',
      domain: { projectId: 'projectId' },
      help: 'leer = gilt für das ganze Projekt; sonst betrifft sie nur Einsätze zu dieser Aufgabe',
    },
    state: { label: 'Stand', type: 'selection', options: PERMIT_STATES, readonly: true, list: true, group: 'main' },
    required: {
      label: 'Vor Arbeitsbeginn nötig',
      type: 'bool',
      group: 'main',
      help: 'Einsätze auf dem Projekt bekommen einen Hinweis, solange sie fehlt oder die Einsatztage nicht abdeckt',
    },
    location: { label: 'Ort / Bereich', type: 'char', maxLength: 200, search: true, group: 'main', help: 'z. B. Straße, Hausnummern, Flurstück' },
    responsibleUserId: {
      label: 'Verantwortlich',
      type: 'many2one',
      relation: 'user',
      list: true,
      group: 'main',
      help: 'leer = Projektleitung; bekommt die Erinnerungen',
    },
    authorityId: {
      label: 'Behörde / Stelle',
      type: 'many2one',
      relation: 'partner',
      group: 'authority',
      help: 'z. B. Straßenverkehrsbehörde, Tiefbauamt, Leitungsträger – als Kontakt angelegt',
    },
    authorityRef: { label: 'Aktenzeichen', type: 'char', maxLength: 100, search: true, list: true, group: 'authority' },
    requestedOn: { label: 'Beantragt am', type: 'date', group: 'authority' },
    fee: { label: 'Gebühr', type: 'money', group: 'authority' },
    rejectionReason: { label: 'Grund der Ablehnung', type: 'text', readonly: true, group: 'authority', showIf: { rejectionReason: { not: null } } },
    issuedOn: { label: 'Erteilt am', type: 'date', group: 'validity', showIf: { issuedOn: { not: null } } },
    validFrom: { label: 'Gültig ab', type: 'date', list: true, group: 'validity' },
    validUntil: { label: 'Gültig bis', type: 'date', list: true, group: 'validity', help: 'leer = unbefristet' },
    remindDays: {
      label: 'Erinnern (Tage vorher)',
      type: 'int',
      group: 'validity',
      help: 'So viele Tage vor dem Ende der Gültigkeit kommt die Erinnerung, um rechtzeitig zu verlängern',
    },
    conditions: {
      label: 'Auflagen',
      type: 'text',
      group: 'validity',
      help: 'z. B. Arbeitszeiten, Verkehrszeichenplan, Handschachtung im Leitungsbereich – das Schreiben selbst unter „Dateien“',
    },
    notes: { label: 'Interne Notizen', type: 'text', group: 'notes' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, group: 'main', help: 'vom Projekt' },
  },
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('permit');
      if (!data.kind) data.kind = 'other';
    },
  },
  actions: [
    {
      key: 'request',
      label: 'Beantragt',
      primary: true,
      visibleIf: { state: ['draft', 'rejected'] },
      input: {
        requestedOn: { label: 'Beantragt am', type: 'date', required: true },
        authorityRef: { label: 'Aktenzeichen', type: 'char', help: 'falls schon bekannt' },
      },
      defaults: (record) => ({ requestedOn: today(), authorityRef: record.authorityRef }),
      async run(record, input, ctx) {
        const again = record.state === 'rejected';
        await ctx.set({ state: 'requested', requestedOn: input.requestedOn, authorityRef: text(input.authorityRef), rejectionReason: null });
        await ctx.note(`${again ? 'Erneut beantragt' : 'Beantragt'} am ${formatDate(input.requestedOn)}.`);
        return `${again ? 'Erneut beantragt' : 'Beantragt'} am ${formatDate(input.requestedOn)}`;
      },
    },
    {
      key: 'grant',
      label: 'Erteilt',
      primary: true,
      visibleIf: { state: ['draft', 'requested'] },
      input: {
        issuedOn: { label: 'Erteilt am', type: 'date', required: true },
        validFrom: { label: 'Gültig ab', type: 'date' },
        validUntil: { label: 'Gültig bis', type: 'date', help: 'leer = unbefristet' },
        authorityRef: { label: 'Aktenzeichen', type: 'char' },
        conditions: { label: 'Auflagen', type: 'text' },
      },
      defaults: (record) => ({
        issuedOn: today(),
        validFrom: record.validFrom,
        validUntil: record.validUntil,
        authorityRef: record.authorityRef,
        conditions: record.conditions,
      }),
      async run(_record, input, ctx) {
        await ctx.set({
          state: 'granted',
          issuedOn: input.issuedOn,
          validFrom: input.validFrom || null,
          validUntil: input.validUntil || null,
          authorityRef: text(input.authorityRef),
          conditions: text(input.conditions),
        });
        const from = input.validFrom ? ` ab ${formatDate(input.validFrom as string)}` : '';
        await ctx.note(`Erteilt am ${formatDate(input.issuedOn)}, gültig${from}${until(input.validUntil)}.`);
        return `Erteilt, gültig${from}${until(input.validUntil)}. Den Bescheid unter „Dateien“ ablegen`;
      },
    },
    {
      key: 'reject',
      label: 'Abgelehnt',
      visibleIf: { state: 'requested' },
      input: { rejectionReason: { label: 'Grund der Ablehnung', type: 'text', required: true } },
      async run(_record, input, ctx) {
        await ctx.set({ state: 'rejected', rejectionReason: text(input.rejectionReason) });
        await ctx.note(`Abgelehnt: ${text(input.rejectionReason)}`);
        return 'Als abgelehnt eingetragen – geänderten Antrag stellen: „Beantragt“';
      },
    },
    {
      key: 'extend',
      label: 'Verlängert',
      visibleIf: { state: ['granted', 'expired'] },
      input: {
        validUntil: { label: 'Gültig bis', type: 'date', required: true },
        conditions: { label: 'Auflagen', type: 'text' },
      },
      defaults: (record) => ({ validUntil: record.validUntil, conditions: record.conditions }),
      async run(record, input, ctx) {
        await ctx.set({ state: 'granted', validUntil: input.validUntil, conditions: text(input.conditions) });
        await ctx.note(`Verlängert bis ${formatDate(input.validUntil)} (bisher${until(record.validUntil)}).`);
        return `Verlängert bis ${formatDate(input.validUntil)}`;
      },
    },
    {
      key: 'close',
      label: 'Erledigt',
      visibleIf: { state: ['draft', 'requested', 'granted', 'expired', 'rejected'] },
      confirm: 'Wird die Genehmigung nicht mehr gebraucht? Einsätze bekommen dann keinen Hinweis mehr dazu.',
      async run(_record, _input, ctx) {
        await ctx.set({ state: 'closed' });
        await ctx.note('Erledigt – wird nicht mehr gebraucht.');
        return 'Erledigt';
      },
    },
    {
      key: 'reopen',
      label: 'Wieder öffnen',
      visibleIf: { state: 'closed' },
      async run(record, _input, ctx) {
        const state = record.issuedOn ? 'granted' : record.rejectionReason ? 'rejected' : record.requestedOn ? 'requested' : 'draft';
        await ctx.set({ state });
        await ctx.note('Wieder geöffnet.');
        return 'Wieder geöffnet';
      },
    },
  ],
});
