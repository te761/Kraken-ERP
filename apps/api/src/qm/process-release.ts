/**
 * Prüfung und Freigabe der QM-Prozesse.
 *
 * Kein eigener Ablauf: Jeder Prozess hat ein QM-Dokument der Art „Prozessbeschreibung“ (PB-001 …). Beim Einreichen wird der
 * Stand des Prozesses (Texte + BPMN-Diagramm) als PDF an eine neue Fassung des Dokuments gehängt und der Stand als Schnappschuss
 * gespeichert. Danach gilt die Dokumentenlenkung: Prüfen, Freigeben (Vier-Augen-Prinzip), Stempel mit Gültig-ab und Prüfsumme,
 * unveränderliche Fassungen, Lesebestätigungen, Wiedervorlage. Wer nichts ändern darf, sieht die freigegebene Fassung.
 */
import { createHash } from 'node:crypto';
import { and, asc, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Content } from 'pdfmake/interfaces';
import type { Tx } from '../db/client';
import { db } from '../db/client';
import {
  attachments,
  companies,
  departments,
  lmsCourses,
  qmDocTypes,
  qmDocuments,
  qmDocVersions,
  qmProcessCourses,
  qmProcessDocuments,
  qmProcesses,
  qmProcessSnapshots,
  users,
} from '../db/schema';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { htmlToText } from '../core/html';
import { mm, renderPdfDoc } from '../core/pdf';
import { bpmnToSvg } from './bpmn';
import { newVersion, stamp, submitVersion } from './qm';

type Q = Pick<typeof db, 'select'>;
const KIND_DE: Record<string, string> = { management: 'Führungsprozess', core: 'Kernprozess', support: 'Unterstützungsprozess' };
const de = (d: string | Date | null | undefined) =>
  d ? new Date(typeof d === 'string' && d.length === 10 ? `${d}T12:00:00Z` : d).toLocaleDateString('de-DE', { timeZone: 'Europe/Berlin' }) : '';
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });

export interface ProcessData {
  name: string;
  kind: string;
  parent: string | null;
  owner: string | null;
  department: string | null;
  purpose: string | null;
  inputs: string | null;
  outputs: string | null;
  kpis: string | null;
  description: string | null;
  documents: string[];
  courses: string[];
}
export interface Captured {
  id: number;
  data: ProcessData;
  bpmn: string | null;
  bpmnUpdatedAt: Date | null;
  documentId: number | null;
  companyId: number | null;
  ownerId: number | null;
  departmentId: number | null;
  company: string;
}

export const fingerprint = (data: ProcessData, bpmn: string | null) => {
  const keys = Object.keys(data).sort() as (keyof ProcessData)[];
  return createHash('sha256').update(JSON.stringify(keys.map((k) => [k, data[k] ?? null]))).update('\0').update(bpmn ?? '').digest('hex');
};

/** Prozess im sichtbaren Unternehmen samt allem, was ins PDF kommt */
export async function capture(q: Q, user: UserContext, id: number): Promise<Captured> {
  const [r] = await q
    .select({ p: qmProcesses, owner: users.name, department: departments.name })
    .from(qmProcesses)
    .leftJoin(users, eq(users.id, qmProcesses.ownerId))
    .leftJoin(departments, eq(departments.id, qmProcesses.departmentId))
    .where(and(eq(qmProcesses.id, id), eq(qmProcesses.active, true), or(isNull(qmProcesses.companyId), inArray(qmProcesses.companyId, user.companyIds))));
  if (!r) throw new UserError('Prozess nicht gefunden', 404);
  const { p } = r;
  const [co] = await q.select({ name: companies.name }).from(companies).where(eq(companies.id, p.companyId ?? user.companyId ?? 1));
  const [parent] = p.parentId ? await q.select({ name: qmProcesses.name }).from(qmProcesses).where(eq(qmProcesses.id, p.parentId)) : [];
  const docs = await q
    .select({ number: qmDocuments.number, title: qmDocuments.title })
    .from(qmProcessDocuments)
    .innerJoin(qmDocuments, eq(qmDocuments.id, qmProcessDocuments.documentId))
    .where(and(eq(qmProcessDocuments.processId, id), eq(qmDocuments.state, 'valid')))
    .orderBy(asc(qmDocuments.number));
  const courses = await q
    .select({ title: lmsCourses.title })
    .from(qmProcessCourses)
    .innerJoin(lmsCourses, eq(lmsCourses.id, qmProcessCourses.courseId))
    .where(and(eq(qmProcessCourses.processId, id), eq(lmsCourses.active, true)))
    .orderBy(asc(lmsCourses.title));
  return {
    id,
    data: {
      name: p.name,
      kind: p.kind,
      parent: parent?.name ?? null,
      owner: r.owner ?? null,
      department: r.department ?? null,
      purpose: p.purpose,
      inputs: p.inputs,
      outputs: p.outputs,
      kpis: p.kpis,
      description: p.description,
      documents: docs.map((d) => `${d.number ?? ''} ${d.title}`.trim()),
      courses: courses.map((c) => c.title),
    },
    bpmn: p.bpmn,
    bpmnUpdatedAt: p.bpmnUpdatedAt,
    documentId: p.documentId,
    companyId: p.companyId,
    ownerId: p.ownerId,
    departmentId: p.departmentId,
    company: co?.name ?? '',
  };
}

/** PDF: Seite 1 Beschreibung hochkant, Seite 2 das Diagramm quer (A3, wenn A4 zu klein) */
export async function processPdf(c: { data: ProcessData; bpmn: string | null; company: string; bpmnUpdatedAt?: Date | null }): Promise<Buffer> {
  const { data: d } = c;
  const grey = '#5c6b6e';
  const head: [string, string][] = [
    ['Art', KIND_DE[d.kind] ?? d.kind],
    ['Teil von', d.parent ?? ''],
    ['Prozessverantwortlich', d.owner ?? ''],
    ['Abteilung', d.department ?? ''],
    ['Diagramm zuletzt geändert', c.bpmn && c.bpmnUpdatedAt ? de(c.bpmnUpdatedAt) : ''],
  ];
  const section = (title: string, text: string | null | undefined): Content[] =>
    text?.trim() ? [{ text: title, bold: true, margin: [0, mm(4), 0, 2], headlineLevel: 1 } as Content, { text: text.trim() }] : [];
  const content: Content[] = [
    { text: c.company, color: grey, fontSize: 9 },
    { text: 'Prozessbeschreibung', fontSize: 11, color: grey, margin: [0, mm(2), 0, 0] },
    { text: d.name, fontSize: 20, bold: true, margin: [0, 0, 0, mm(4)] },
    { table: { widths: [mm(48), '*'], body: head.filter(([, v]) => v).map(([k, v]) => [{ text: k, color: grey }, { text: v }]) }, layout: 'noBorders', margin: [0, 0, 0, mm(2)] },
    ...section('Zweck', d.purpose),
    ...section('Eingaben', d.inputs),
    ...section('Ergebnisse', d.outputs),
    ...section('Kennzahlen', d.kpis),
    ...section('Ablauf (Beschreibung)', htmlToText(d.description)),
  ];
  if (d.documents.length) content.push({ text: 'Mitgeltende Dokumente', bold: true, margin: [0, mm(4), 0, 2], headlineLevel: 1 } as Content, { ul: d.documents });
  if (d.courses.length) content.push({ text: 'Schulungen', bold: true, margin: [0, mm(4), 0, 2], headlineLevel: 1 } as Content, { ul: d.courses });
  if (!c.bpmn) content.push({ text: 'Für diesen Prozess ist noch kein Ablaufdiagramm hinterlegt.', color: grey, margin: [0, mm(6), 0, 0] });
  else {
    const g = bpmnToSvg(c.bpmn);
    const fitA4 = Math.min((mm(297) - mm(30)) / g.width, (mm(210) - mm(52)) / g.height);
    const big = fitA4 < 0.55;
    const pageW = big ? mm(420) : mm(297);
    const pageH = big ? mm(297) : mm(210);
    const scale = Math.min((pageW - mm(30)) / g.width, (pageH - mm(52)) / g.height, 1.4);
    content.push(
      { text: '', pageBreak: 'before', pageOrientation: 'landscape', ...(big ? { pageSize: 'A3' } : {}) } as Content,
      { text: d.name, bold: true, fontSize: 13 },
      { text: 'Ablaufdiagramm (BPMN 2.0)', color: grey, fontSize: 9, margin: [0, 0, 0, mm(3)] },
      { svg: g.svg, width: g.width * scale, height: g.height * scale, font: 'Barlow' } as unknown as Content,
    );
  }
  return renderPdfDoc({
    pageSize: 'A4',
    pageMargins: [mm(15), mm(15), mm(15), mm(18)],
    info: { title: `Prozess ${d.name}`, creator: 'Kraken' },
    footer: (page, pages) => ({ text: `${d.name} · Stand ${de(today())} · Seite ${page} von ${pages}`, fontSize: 8, color: grey, margin: [mm(15), 0, 0, 0] }),
    content,
  });
}

/** Arbeitsstand-PDF mit Hinweis „nicht freigegeben“ */
export async function draftPdf(c: Captured): Promise<Buffer> {
  return stamp(await processPdf(c), `${c.company}  |  Prozess ${c.data.name}`, 'Arbeitsstand - nicht freigegeben', true);
}

export type ReleaseState = 'never' | 'draft' | 'review' | 'approval' | 'rejected' | 'released' | 'changed' | 'withdrawn';
export interface ReleaseStatus {
  state: ReleaseState;
  documentId: number | null;
  documentNumber: string | null;
  released: { versionId: number; revision: number; validFrom: string | null; approvedBy: string | null; approvedAt: Date | null; pdfId: number | null; name: string | null } | null;
  open: { versionId: number; revision: number; state: string; reviewer: string | null; approver: string | null; comment: string | null; submittedAt: Date | null } | null;
  nextReview: string | null;
}

/** Stand der Freigabe: gültige Fassung, laufende Fassung, „seit Freigabe geändert“ */
export async function releaseStatus(q: Q, c: Captured): Promise<ReleaseStatus> {
  const none: ReleaseStatus = { state: 'never', documentId: null, documentNumber: null, released: null, open: null, nextReview: null };
  if (!c.documentId) return none;
  const [doc] = await q.select().from(qmDocuments).where(eq(qmDocuments.id, c.documentId));
  if (!doc) return none;
  const rev = alias(users, 'rev');
  const apr = alias(users, 'apr');
  const rows = await q
    .select({ v: qmDocVersions, reviewer: rev.name, approver: apr.name })
    .from(qmDocVersions)
    .leftJoin(rev, eq(rev.id, qmDocVersions.reviewerId))
    .leftJoin(apr, eq(apr.id, qmDocVersions.approverId))
    .where(eq(qmDocVersions.documentId, c.documentId))
    .orderBy(desc(qmDocVersions.revision));
  const rel = rows.find((r) => r.v.state === 'released');
  const open = rows.find((r) => ['draft', 'review', 'approval'].includes(r.v.state));
  let approvedByName: string | null = null;
  if (rel?.v.approvedBy) [{ name: approvedByName }] = await q.select({ name: users.name }).from(users).where(eq(users.id, rel.v.approvedBy));
  const out: ReleaseStatus = {
    state: 'never',
    documentId: doc.id,
    documentNumber: doc.number,
    released: rel
      ? { versionId: rel.v.id, revision: rel.v.revision, validFrom: rel.v.validFrom, approvedBy: approvedByName, approvedAt: rel.v.approvedAt, pdfId: rel.v.pdfId, name: rel.v.name }
      : null,
    open: open
      ? { versionId: open.v.id, revision: open.v.revision, state: open.v.state, reviewer: open.reviewer, approver: open.approver, comment: open.v.lastComment, submittedAt: open.v.submittedAt }
      : null,
    nextReview: doc.nextReview,
  };
  if (open?.v.state === 'review') out.state = 'review';
  else if (open?.v.state === 'approval') out.state = 'approval';
  else if (open && open.v.state === 'draft' && open.v.lastComment) out.state = 'rejected';
  else if (rel) {
    const [snap] = await q.select({ fp: qmProcessSnapshots.fingerprint }).from(qmProcessSnapshots).where(eq(qmProcessSnapshots.versionId, rel.v.id));
    out.state = snap && snap.fp === fingerprint(c.data, c.bpmn) ? 'released' : 'changed';
  } else if (open) out.state = 'draft';
  else if (doc.state === 'withdrawn') out.state = 'withdrawn';
  return out;
}

/** Gültiger (freigegebener) Stand als Schnappschuss; null, wenn es keinen gibt */
export async function releasedSnapshot(q: Q, st: ReleaseStatus) {
  if (!st.released) return null;
  const [s] = await q.select().from(qmProcessSnapshots).where(eq(qmProcessSnapshots.versionId, st.released.versionId));
  return s ? { data: s.data as ProcessData, bpmn: s.bpmn, versionId: s.versionId } : null;
}

export interface ReleaseInput {
  reviewerId?: number | null;
  approverId: number;
  changeReason?: string | null;
  validFrom?: string | null;
}

/** Zur Prüfung/Freigabe einreichen: QM-Dokument und Fassung anlegen, Stand als PDF und Schnappschuss ablegen, einreichen */
export async function requestRelease(tx: Tx, user: UserContext, id: number, input: ReleaseInput) {
  const c = await capture(tx, user, id);
  if (!input.approverId) throw new UserError('Bitte angeben, wer freigibt', 400, { approverId: 'Pflicht' });
  const [type] = await tx.select({ id: qmDocTypes.id }).from(qmDocTypes).where(eq(qmDocTypes.prefix, 'PB'));
  if (!type) throw new UserError('Die Dokumentart „Prozessbeschreibung“ (PB) fehlt', 409);
  let docId = c.documentId;
  if (!docId) {
    const [d] = await tx
      .insert(qmDocuments)
      .values({
        title: `Prozess: ${c.data.name}`,
        typeId: type.id,
        ownerId: c.ownerId ?? user.id,
        departmentId: c.departmentId,
        purpose: c.data.purpose,
        // Prozess für alle Unternehmen → Dokument für alle Unternehmen (Issue #22)
        companyId: c.companyId ?? null,
        createdBy: user.id,
        updatedBy: user.id,
      })
      .returning({ id: qmDocuments.id });
    docId = d.id;
    await tx.update(qmProcesses).set({ documentId: docId }).where(eq(qmProcesses.id, id));
  } else {
    await tx.update(qmDocuments).set({ title: `Prozess: ${c.data.name}`, purpose: c.data.purpose }).where(eq(qmDocuments.id, docId));
  }
  const nv = await newVersion(tx, user, docId);
  const [v] = await tx.select().from(qmDocVersions).where(eq(qmDocVersions.id, nv.id));
  if (v.state !== 'draft') throw new UserError(`Es läuft schon eine ${v.state === 'review' ? 'Prüfung' : 'Freigabe'} – erst abschließen oder zurückweisen lassen`, 409);
  // alten Stand dieser (zurückgewiesenen) Fassung ersetzen
  await tx.delete(qmProcessSnapshots).where(eq(qmProcessSnapshots.versionId, v.id));
  await tx.delete(attachments).where(and(eq(attachments.model, 'qm_doc_version'), eq(attachments.recordId, v.id)));
  const pdf = await processPdf(c);
  await tx.insert(attachments).values({
    model: 'qm_doc_version',
    recordId: v.id,
    name: `Prozess ${c.data.name}.pdf`,
    mimeType: 'application/pdf',
    size: pdf.length,
    data: pdf,
    createdBy: user.id,
  });
  await tx.insert(qmProcessSnapshots).values({ versionId: v.id, processId: id, data: c.data, bpmn: c.bpmn, fingerprint: fingerprint(c.data, c.bpmn) });
  await tx
    .update(qmDocVersions)
    .set({
      contentKind: 'file',
      content: null,
      reviewerId: input.reviewerId ?? null,
      approverId: input.approverId,
      changeReason: input.changeReason?.trim() || null,
      validFrom: input.validFrom || null,
      updatedBy: user.id,
    })
    .where(eq(qmDocVersions.id, v.id));
  const message = await submitVersion(tx, user, v.id);
  return { message, versionId: v.id, documentId: docId };
}

/** Wer als Prüfer/Freigeber in Frage kommt: aktive Personen mit QM-Rechten */
export async function candidates(q: Q, companyId: number) {
  const r = await db.execute(sql`
    SELECT DISTINCT u.id, u.name FROM users u
    JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id AND r.active
    WHERE u.active AND ('*' = ANY (r.permissions) OR 'qm.read' = ANY (r.permissions))
      AND (u.company_id = ${companyId} OR EXISTS (SELECT 1 FROM user_companies uc WHERE uc.user_id = u.id AND uc.company_id = ${companyId}))
    ORDER BY u.name`);
  void q;
  return r.rows as { id: number; name: string }[];
}
