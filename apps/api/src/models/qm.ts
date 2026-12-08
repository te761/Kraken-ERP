/**
 * QM › Dokumente (Dokumentenlenkung): Dokumente mit Nummer je Art, Fassungen mit Prüfung und
 * Freigabe, Normkapitel, Verteiler für Lesebestätigungen, Wiedervorlage. Lesen für alle unter „QM-Handbuch“ (/qm).
 */
import { eq, sql } from 'drizzle-orm';
import {
  qmChapters,
  qmDocTypes,
  qmDocumentChapters,
  qmDocumentDepartments,
  qmDocumentRoles,
  qmDocuments,
  qmDocVersions,
  qmReadReceipts,
} from '../db/schema';
import { defineModel, Options } from '../core/model';
import { newVersion, reviewVersion, submitVersion, withdrawDocument } from '../qm/qm';

const APP = 'Qualität';

export const DOC_STATES: Options = [
  ['draft', 'In Erstellung'],
  ['valid', 'Gültig'],
  ['withdrawn', 'Außer Kraft'],
];
export const VERSION_STATES: Options = [
  ['draft', 'Entwurf'],
  ['review', 'In Prüfung'],
  ['approval', 'Zur Freigabe'],
  ['released', 'Gültig'],
  ['superseded', 'Ersetzt'],
  ['withdrawn', 'Außer Kraft'],
];

export const qmDocTypeModel = defineModel({
  name: 'qm_doc_type',
  label: 'Dokumentart',
  labelPlural: 'Dokumentarten',
  app: APP,
  icon: 'tag',
  table: qmDocTypes,
  displayField: 'name',
  order: 'sequence',
  fields: {
    name: { label: 'Name', type: 'char', required: true, maxLength: 100, list: true, search: true },
    prefix: { label: 'Kürzel für die Nummer', type: 'char', required: true, maxLength: 10, list: true, help: 'z. B. VA → VA-001' },
    reviewMonths: { label: 'Prüfen alle … Monate', type: 'int', list: true, help: 'Wiedervorlage nach der Freigabe' },
    fourEyes: { label: 'Vier-Augen-Prinzip', type: 'bool', list: true, help: 'Wer eine Fassung erstellt, darf sie nicht selbst freigeben' },
    readConfirm: { label: 'Lesebestätigung', type: 'bool', list: true, help: 'Vorgabe für neue Dokumente' },
    sequence: { label: 'Reihenfolge', type: 'int' },
  },
  hooks: {
    beforeCreate(data) {
      if (typeof data.prefix === 'string') data.prefix = data.prefix.trim().toUpperCase();
    },
    beforeWrite(data) {
      if (typeof data.prefix === 'string') data.prefix = data.prefix.trim().toUpperCase();
    },
  },
});

export const qmChapterModel = defineModel({
  name: 'qm_chapter',
  label: 'Normkapitel',
  labelPlural: 'Normkapitel',
  app: APP,
  icon: 'list',
  table: qmChapters,
  displayField: 'title',
  order: 'id',
  fields: {
    standard: { label: 'Norm', type: 'char', required: true, maxLength: 30, list: true, search: true, help: 'z. B. ISO 9001:2015' },
    code: { label: 'Kapitel', type: 'char', required: true, maxLength: 20, list: true, search: true },
    title: { label: 'Titel', type: 'char', required: true, maxLength: 200, list: true, search: true },
    sequence: { label: 'Reihenfolge', type: 'int' },
  },
});

export const qmDocumentModel = defineModel({
  name: 'qm_document',
  label: 'QM-Dokument',
  labelPlural: 'QM-Dokumente',
  app: APP,
  icon: 'file-text',
  table: qmDocuments,
  displayField: 'title',
  order: 'number',
  companyField: 'companyId',
  groups: [
    { key: 'main', label: 'Dokument' },
    { key: 'read', label: 'Verteiler und Lesebestätigung' },
    { key: 'review', label: 'Gültigkeit und Wiedervorlage' },
  ],
  fields: {
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    title: { label: 'Titel', type: 'char', required: true, maxLength: 300, list: true, search: true, group: 'main' },
    typeId: { label: 'Dokumentart', type: 'many2one', relation: 'qm_doc_type', required: true, list: true, group: 'main' },
    state: { label: 'Status', type: 'selection', options: DOC_STATES, readonly: true, list: true, group: 'main' },
    ownerId: { label: 'Verantwortlich', type: 'many2one', relation: 'user', list: true, group: 'main', help: 'Leer = wer es anlegt; bekommt die Wiedervorlage' },
    departmentId: { label: 'Zuständige Abteilung', type: 'many2one', relation: 'department', group: 'main' },
    purpose: { label: 'Zweck und Geltungsbereich', type: 'text', search: true, group: 'main' },
    chapterIds: {
      label: 'Normkapitel',
      type: 'many2many',
      relation: 'qm_chapter',
      through: { table: qmDocumentChapters, from: 'documentId', to: 'chapterId' },
      group: 'main',
    },
    readConfirm: { label: 'Lesebestätigung verlangen', type: 'bool', group: 'read', help: 'Bei jeder neuen Fassung müssen die Personen im Verteiler bestätigen, dass sie sie gelesen haben' },
    readAll: { label: 'Alle Mitarbeitenden', type: 'bool', group: 'read' },
    departmentIds: {
      label: 'Abteilungen',
      type: 'many2many',
      relation: 'department',
      through: { table: qmDocumentDepartments, from: 'documentId', to: 'departmentId' },
      group: 'read',
    },
    roleIds: { label: 'Rollen', type: 'many2many', relation: 'role', through: { table: qmDocumentRoles, from: 'documentId', to: 'roleId' }, group: 'read' },
    currentVersionId: { label: 'Gültige Fassung', type: 'many2one', relation: 'qm_doc_version', readonly: true, group: 'review' },
    validSince: { label: 'Gültig seit', type: 'date', readonly: true, list: true, group: 'review' },
    reviewMonths: { label: 'Prüfen alle … Monate', type: 'int', group: 'review', help: 'Leer = aus der Dokumentart' },
    nextReview: { label: 'Nächste Prüfung', type: 'date', readonly: true, list: true, group: 'review' },
    versionIds: { label: 'Fassungen', type: 'one2many', relation: 'qm_doc_version', inverse: 'documentId', group: 'review' },
    receiptIds: { label: 'Lesebestätigungen', type: 'one2many', relation: 'qm_read_receipt', inverse: 'documentId', group: 'read' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
  },
  hooks: {
    async afterCreate(record, ctx) {
      // erste Fassung gleich mit anlegen
      await newVersion(ctx.tx, ctx.user, record.id as number);
    },
  },
  actions: [
    {
      key: 'new_version',
      label: 'Neue Fassung bearbeiten',
      primary: true,
      visibleIf: { state: ['draft', 'valid'] },
      async run(record, _input, ctx) {
        const r = await newVersion(ctx.tx, ctx.user, record.id as number);
        return { message: r.created ? 'Neue Fassung angelegt' : 'Es gibt schon eine offene Fassung', open: { model: 'qm_doc_version', id: r.id } };
      },
    },
    {
      key: 'review_done',
      label: 'Geprüft, bleibt gültig',
      visibleIf: { state: 'valid' },
      input: { note: { label: 'Ergebnis der Prüfung', type: 'text', required: true } },
      async run(record, input, ctx) {
        const months = Number(record.reviewMonths ?? 24);
        const next = new Date();
        next.setMonth(next.getMonth() + months);
        const day = next.toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
        await ctx.tx.update(qmDocuments).set({ nextReview: day, reviewReminded: false }).where(eq(qmDocuments.id, record.id as number));
        await ctx.note(`Wiedervorlage erledigt: ${String(input.note)}`);
        return `Nächste Prüfung ${new Date(`${day}T12:00:00Z`).toLocaleDateString('de-DE')}`;
      },
    },
    {
      key: 'withdraw',
      label: 'Außer Kraft setzen',
      visibleIf: { state: 'valid' },
      input: { reason: { label: 'Grund', type: 'text', required: true } },
      async run(record, input, ctx) {
        await withdrawDocument(ctx.tx, ctx.user, record.id as number);
        await ctx.note(`Außer Kraft gesetzt: ${String(input.reason)}`);
        return 'Dokument außer Kraft gesetzt';
      },
    },
  ],
});

export const qmDocVersionModel = defineModel({
  name: 'qm_doc_version',
  label: 'Fassung',
  labelPlural: 'Fassungen',
  app: APP,
  icon: 'file-signature',
  table: qmDocVersions,
  companyVia: 'documentId',
  displayField: 'name',
  order: '-id',
  hideInMenu: true,
  // alle dürfen Fassungen lesen – sehen aber nur die, die sie prüfen oder freigeben sollen (QM-Rolle: alle)
  rowAccess: (user) =>
    user.permissions.has('*') || user.permissions.has('qm_doc_version.write')
      ? undefined
      : sql`(${qmDocVersions.reviewerId} = ${user.id} OR ${qmDocVersions.approverId} = ${user.id})`,
  readonlyIf: { state: ['review', 'approval', 'released', 'superseded', 'withdrawn'] },
  groups: [
    { key: 'main', label: 'Fassung' },
    { key: 'content', label: 'Inhalt' },
    { key: 'flow', label: 'Prüfung und Freigabe' },
  ],
  fields: {
    name: { label: 'Fassung', type: 'char', readonly: true, hidden: true, search: true },
    documentId: { label: 'Dokument', type: 'many2one', relation: 'qm_document', required: true, readonly: true, list: true, group: 'main' },
    revision: { label: 'Fassung', type: 'int', readonly: true, list: true, group: 'main' },
    state: { label: 'Status', type: 'selection', options: VERSION_STATES, readonly: true, list: true, group: 'main' },
    changeReason: { label: 'Änderungsgrund', type: 'text', list: true, group: 'main', help: 'Was hat sich gegenüber der letzten Fassung geändert und warum? (ab Fassung 2 Pflicht)' },
    validFrom: { label: 'Gültig ab', type: 'date', list: true, group: 'main', help: 'Leer = ab Freigabe' },
    contentKind: {
      label: 'Inhalt als',
      type: 'selection',
      required: true,
      options: [
        ['text', 'Text in Kraken'],
        ['file', 'Datei (Word, Excel, PDF) – unten anhängen'],
      ],
      group: 'content',
    },
    content: { label: 'Text', type: 'html', group: 'content', showIf: { contentKind: 'text' } },
    reviewerId: { label: 'Prüft', type: 'many2one', relation: 'user', group: 'flow', help: 'Leer = keine Prüfung, gleich zur Freigabe' },
    approverId: { label: 'Gibt frei', type: 'many2one', relation: 'user', list: true, group: 'flow' },
    lastComment: { label: 'Letzte Rückmeldung', type: 'text', readonly: true, group: 'flow' },
    submittedAt: { label: 'Eingereicht', type: 'datetime', readonly: true, group: 'flow' },
    reviewedBy: { label: 'Geprüft von', type: 'many2one', relation: 'user', readonly: true, group: 'flow' },
    reviewedAt: { label: 'Geprüft am', type: 'datetime', readonly: true, group: 'flow' },
    approvedBy: { label: 'Freigegeben von', type: 'many2one', relation: 'user', readonly: true, list: true, group: 'flow' },
    approvedAt: { label: 'Freigegeben am', type: 'datetime', readonly: true, list: true, group: 'flow' },
    contentHash: { label: 'Prüfsumme (SHA-256)', type: 'char', readonly: true, group: 'flow', help: 'Fingerabdruck des freigegebenen Inhalts' },
    pdfId: { label: 'PDF', type: 'int', readonly: true, hidden: true },
  },
  actions: [
    {
      key: 'submit',
      label: 'Einreichen',
      primary: true,
      visibleIf: { state: 'draft' },
      async run(record, _input, ctx) {
        return submitVersion(ctx.tx, ctx.user, record.id as number);
      },
    },
    {
      key: 'approve',
      label: 'Prüfen / Freigeben',
      primary: true,
      permission: 'read',
      visibleIf: { state: ['review', 'approval'] },
      input: { comment: { label: 'Anmerkung (optional)', type: 'text' } },
      async run(record, input, ctx) {
        return reviewVersion(ctx.tx, ctx.user, record.id as number, true, input.comment as string | null);
      },
    },
    {
      key: 'reject',
      label: 'Zurückweisen',
      permission: 'read',
      visibleIf: { state: ['review', 'approval'] },
      input: { comment: { label: 'Was muss geändert werden?', type: 'text', required: true } },
      async run(record, input, ctx) {
        return reviewVersion(ctx.tx, ctx.user, record.id as number, false, input.comment as string);
      },
    },
  ],
});

export const qmReadReceiptModel = defineModel({
  name: 'qm_read_receipt',
  label: 'Lesebestätigung',
  labelPlural: 'Lesebestätigungen',
  app: APP,
  icon: 'check',
  table: qmReadReceipts,
  companyVia: 'documentId',
  displayField: 'id',
  order: '-id',
  hideInMenu: true,
  fields: {
    documentId: { label: 'Dokument', type: 'many2one', relation: 'qm_document', readonly: true, list: true },
    versionId: { label: 'Fassung', type: 'many2one', relation: 'qm_doc_version', readonly: true, list: true },
    userId: { label: 'Person', type: 'many2one', relation: 'user', readonly: true, list: true },
    dueOn: { label: 'Bis', type: 'date', readonly: true, list: true },
    confirmedAt: { label: 'Gelesen am', type: 'datetime', readonly: true, list: true },
  },
});
