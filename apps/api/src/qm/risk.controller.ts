/**
 * Prozesslandkarte für alle (qm.read) und Übersicht der Gefährdungen/Risiken (qm_assessment.read).
 *  - GET /api/qm/processes                 Landkarte: Führung, Kern, Unterstützung mit Teilprozessen
 *  - GET /api/qm/processes/:id             Prozess mit gültigen Dokumenten, Schulungen, Beurteilungen
 *  - GET/PUT/DELETE /api/qm/processes/:id/bpmn   Ablaufdiagramm (BPMN 2.0) lesen / speichern (qm_process.write) / entfernen
 *  - GET /api/qm/processes/:id/pdf         Prozessbeschreibung mit Ablaufdiagramm als PDF
 *  - GET /api/qm/risks?kind=hazard|risk    Risikomatrix (vorher/nachher), höchste Risiken, offene Maßnahmen
 *  - GET /api/qm/assessments/:id/pdf       Dokumentation der Gefährdungsbeurteilung (§ 6 ArbSchG)
 */
import { Body, Controller, Delete, ForbiddenException, Get, NotFoundException, Param, ParseIntPipe, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import type { Content, TableCell } from 'pdfmake/interfaces';
import { CurrentUser } from '../auth/auth';
import type { UserContext } from '../core/model';
import { isModuleOn } from '../core/modules';
import { mm, renderPdfDoc } from '../core/pdf';
import { UserError } from '../core/errors';
import { MAX_BPMN_BYTES, parseBpmn } from './bpmn';
import { candidates, capture, draftPdf, releaseStatus, releasedSnapshot, requestRelease } from './process-release';
import { db } from '../db/client';
import {
  companies,
  departments,
  lmsCourses,
  qmAssessments,
  qmDocuments,
  qmHazards,
  qmMeasures,
  qmProcessAutomations,
  qmProcessCourses,
  qmProcessDocuments,
  qmProcesses,
  attachments,
  automations,
  users,
} from '../db/schema';
import { FACTORS, MEASURE_STATES, STOP } from '../models/qm-risk';

const may = (user: UserContext, perm: string) => user.permissions.has('*') || user.permissions.has(perm);
function need(user: UserContext, perm: string) {
  if (!isModuleOn('qm')) throw new NotFoundException({ message: 'Qualitätsmanagement ist ausgeschaltet' });
  if (!may(user, perm)) throw new ForbiddenException('Keine Berechtigung');
}
const label = (opts: [string, string][], k: string | null) => opts.find(([v]) => v === k)?.[1] ?? k ?? '';
const de = (d: string | null | undefined) => (d ? new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString('de-DE', { timeZone: 'UTC' }) : '');
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });

/** Risikostufe aus Wahrscheinlichkeit × Schwere */
export const level = (r: number | null) => (r == null ? null : r <= 4 ? 'low' : r <= 9 ? 'medium' : r <= 15 ? 'high' : 'critical');
const LEVEL_DE = { low: 'gering', medium: 'mittel', high: 'hoch', critical: 'sehr hoch' } as const;

@Controller('qm')
export class QmRiskController {
  @Get('processes')
  async processes(@CurrentUser() user: UserContext) {
    need(user, 'qm.read');
    const rows = await db
      .select({ id: qmProcesses.id, name: qmProcesses.name, kind: qmProcesses.kind, parentId: qmProcesses.parentId, sequence: qmProcesses.sequence, purpose: qmProcesses.purpose, owner: users.name, released: sql<boolean>`exists (select 1 from qm_doc_versions v where v.document_id = ${qmProcesses.documentId} and v.state = 'released')` })
      .from(qmProcesses)
      .leftJoin(users, eq(users.id, qmProcesses.ownerId))
      .where(and(eq(qmProcesses.active, true), or(isNull(qmProcesses.companyId), inArray(qmProcesses.companyId, user.companyIds))))
      .orderBy(asc(qmProcesses.sequence), asc(qmProcesses.name));
    const docs = await db
      .select({ processId: qmProcessDocuments.processId, n: sql<number>`count(*)::int` })
      .from(qmProcessDocuments)
      .innerJoin(qmDocuments, eq(qmDocuments.id, qmProcessDocuments.documentId))
      .where(eq(qmDocuments.state, 'valid'))
      .groupBy(qmProcessDocuments.processId);
    const count = Object.fromEntries(docs.map((d) => [d.processId, d.n]));
    const top = rows.filter((r) => !r.parentId);
    return {
      canEdit: may(user, 'qm_process.write'),
      processes: top.map((p) => ({ ...p, documents: count[p.id] ?? 0, children: rows.filter((c) => c.parentId === p.id).map((c) => ({ id: c.id, name: c.name })) })),
    };
  }

  @Get('processes/:id')
  async process(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Query('stand') stand?: string) {
    need(user, 'qm.read');
    const [p] = await db
      .select({
        id: qmProcesses.id,
        name: qmProcesses.name,
        kind: qmProcesses.kind,
        parentId: qmProcesses.parentId,
        purpose: qmProcesses.purpose,
        description: qmProcesses.description,
        inputs: qmProcesses.inputs,
        outputs: qmProcesses.outputs,
        kpis: qmProcesses.kpis,
        hasDiagram: sql<boolean>`${qmProcesses.bpmn} is not null`,
        owner: users.name,
        department: departments.name,
      })
      .from(qmProcesses)
      .leftJoin(users, eq(users.id, qmProcesses.ownerId))
      .leftJoin(departments, eq(departments.id, qmProcesses.departmentId))
      .where(and(eq(qmProcesses.id, id), eq(qmProcesses.active, true), or(isNull(qmProcesses.companyId), inArray(qmProcesses.companyId, user.companyIds))));
    if (!p) throw new NotFoundException({ message: 'Prozess nicht gefunden' });
    const [parent] = p.parentId ? await db.select({ id: qmProcesses.id, name: qmProcesses.name }).from(qmProcesses).where(eq(qmProcesses.id, p.parentId)) : [];
    const children = await db
      .select({ id: qmProcesses.id, name: qmProcesses.name, purpose: qmProcesses.purpose })
      .from(qmProcesses)
      .where(and(eq(qmProcesses.parentId, id), eq(qmProcesses.active, true)))
      .orderBy(asc(qmProcesses.sequence));
    // nur gültige Dokumente – Entwürfe gehören nicht in die Landkarte
    const documents = await db
      .select({ id: qmDocuments.id, number: qmDocuments.number, title: qmDocuments.title })
      .from(qmProcessDocuments)
      .innerJoin(qmDocuments, eq(qmDocuments.id, qmProcessDocuments.documentId))
      .where(and(eq(qmProcessDocuments.processId, id), eq(qmDocuments.state, 'valid')))
      .orderBy(asc(qmDocuments.number));
    const courses = await db
      .select({ id: lmsCourses.id, title: lmsCourses.title, kind: lmsCourses.kind })
      .from(qmProcessCourses)
      .innerJoin(lmsCourses, eq(lmsCourses.id, qmProcessCourses.courseId))
      .where(and(eq(qmProcessCourses.processId, id), eq(lmsCourses.active, true)))
      .orderBy(asc(lmsCourses.title));
    // Automatisierungen des Prozesses: Name und ob sie laufen (Details nur mit Leserecht an den Regeln)
    const automated = await db
      .select({ id: automations.id, name: automations.name, enabled: automations.enabled })
      .from(qmProcessAutomations)
      .innerJoin(automations, eq(automations.id, qmProcessAutomations.automationId))
      .where(and(eq(qmProcessAutomations.processId, id), eq(automations.active, true)))
      .orderBy(asc(automations.name));
    const assessments = may(user, 'qm_assessment.read')
      ? await db
          .select({ id: qmAssessments.id, number: qmAssessments.number, title: qmAssessments.title, kind: qmAssessments.kind, maxRisk: sql<number | null>`(SELECT max(coalesce(h.residual_risk, h.risk)) FROM qm_hazards h WHERE h.assessment_id = qm_assessments.id)` })
          .from(qmAssessments)
          .where(and(eq(qmAssessments.processId, id), ne(qmAssessments.state, 'archived')))
          .orderBy(asc(qmAssessments.number))
      : [];
    const view = await this.standOf(user, id, stand);
    const snap = view.snap?.data;
    return {
      ...p,
      ...(view.effective === 'freigegeben' && snap
        ? { name: snap.name, purpose: snap.purpose, description: snap.description, inputs: snap.inputs, outputs: snap.outputs, kpis: snap.kpis, hasDiagram: !!view.snap?.bpmn }
        : {}),
      // noch nie freigegeben: Lesende sehen keinen Arbeitsstand (nur Titel und Kurzbeschreibung)
      ...(view.effective === 'nicht_freigegeben' ? { description: null, inputs: null, outputs: null, kpis: null, hasDiagram: false } : {}),
      parent: parent ?? null,
      children,
      documents,
      courses,
      automations: automated,
      canSeeAutomations: may(user, 'automation.read'),
      assessments,
      canEdit: may(user, 'qm_process.write'),
      stand: view.effective,
      release: view.status,
    };
  }

  /** Prozess im sichtbaren Unternehmen suchen */
  private async visibleProcess(user: UserContext, id: number) {
    const [p] = await db
      .select({ p: qmProcesses, owner: users.name, department: departments.name })
      .from(qmProcesses)
      .leftJoin(users, eq(users.id, qmProcesses.ownerId))
      .leftJoin(departments, eq(departments.id, qmProcesses.departmentId))
      .where(and(eq(qmProcesses.id, id), eq(qmProcesses.active, true), or(isNull(qmProcesses.companyId), inArray(qmProcesses.companyId, user.companyIds))));
    if (!p) throw new NotFoundException({ message: 'Prozess nicht gefunden' });
    return p;
  }

  /**
   * Welcher Stand wird gezeigt: Wer nichts ändern darf, sieht die freigegebene Fassung – gibt es keine, nur Titel und
   * Kurzbeschreibung („nicht freigegeben“, Issue #22). Bearbeitende sehen den Arbeitsstand.
   */
  private async standOf(user: UserContext, id: number, want?: string) {
    const cap = await capture(db, user, id);
    const status = await releaseStatus(db, cap);
    const snap = await releasedSnapshot(db, status);
    const editor = may(user, 'qm_process.write');
    const effective: 'freigegeben' | 'arbeitsstand' | 'nicht_freigegeben' =
      snap && (!editor || want === 'freigegeben') ? 'freigegeben' : editor ? 'arbeitsstand' : 'nicht_freigegeben';
    return { cap, status, snap, effective };
  }

  @Get('processes/:id/bpmn')
  async bpmn(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Query('stand') stand?: string) {
    need(user, 'qm.read');
    const { p } = await this.visibleProcess(user, id);
    const view = await this.standOf(user, id, stand);
    if (view.effective === 'freigegeben') return { xml: view.snap!.bpmn, updatedAt: view.status.released?.approvedAt ?? null, updatedBy: view.status.released?.approvedBy ?? null, canEdit: may(user, 'qm_process.write'), stand: view.effective };
    if (view.effective === 'nicht_freigegeben') return { xml: null, updatedAt: null, updatedBy: null, canEdit: false, stand: view.effective };
    const [by] = p.bpmnUpdatedBy ? await db.select({ name: users.name }).from(users).where(eq(users.id, p.bpmnUpdatedBy)) : [];
    return { xml: p.bpmn, updatedAt: p.bpmnUpdatedAt, updatedBy: by?.name ?? null, canEdit: may(user, 'qm_process.write'), stand: view.effective };
  }

  @Put('processes/:id/bpmn')
  async saveBpmn(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Body() body: { xml?: unknown }) {
    need(user, 'qm_process.write');
    await this.visibleProcess(user, id);
    if (typeof body?.xml !== 'string' || !body.xml.trim()) throw new UserError('BPMN-Datei fehlt', 400);
    if (body.xml.length > MAX_BPMN_BYTES) throw new UserError('Die BPMN-Datei ist zu groß (höchstens 2 MB)', 400);
    parseBpmn(body.xml); // wirft verständliche Fehler bei ungültigen oder gefährlichen Dateien
    await db
      .update(qmProcesses)
      .set({ bpmn: body.xml, bpmnUpdatedAt: new Date(), bpmnUpdatedBy: user.id, updatedAt: new Date(), updatedBy: user.id })
      .where(eq(qmProcesses.id, id));
    return { ok: true };
  }

  @Delete('processes/:id/bpmn')
  async deleteBpmn(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    need(user, 'qm_process.write');
    await this.visibleProcess(user, id);
    await db.update(qmProcesses).set({ bpmn: null, bpmnUpdatedAt: new Date(), bpmnUpdatedBy: user.id, updatedAt: new Date(), updatedBy: user.id }).where(eq(qmProcesses.id, id));
    return { ok: true };
  }

  /**
   * Prozessbeschreibung als PDF. `stand=freigegeben`: das gestempelte PDF der gültigen QM-Fassung (so wurde es freigegeben);
   * `stand=arbeitsstand`: aktueller Stand mit Hinweis „nicht freigegeben“. Ohne Angabe: freigegeben, wenn es das gibt und man nichts ändern darf.
   */
  @Get('processes/:id/pdf')
  async processPdf(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Res() res: Response, @Query('stand') stand?: string) {
    need(user, 'qm.read');
    const view = await this.standOf(user, id, stand);
    if (view.effective === 'nicht_freigegeben') throw new NotFoundException({ message: 'Der Prozess ist noch nicht freigegeben' });
    const wantDraft = stand === 'arbeitsstand' && may(user, 'qm_process.write');
    let buf: Buffer;
    let name = view.cap.data.name;
    if (!wantDraft && view.effective === 'freigegeben' && view.status.released?.pdfId) {
      const [a] = await db.select({ data: attachments.data }).from(attachments).where(eq(attachments.id, view.status.released.pdfId));
      if (!a) throw new NotFoundException({ message: 'PDF der freigegebenen Fassung fehlt' });
      buf = a.data;
      name = view.snap?.data.name ?? name;
    } else {
      buf = await draftPdf(view.cap);
      name = `${name} (Arbeitsstand)`;
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(`Prozess ${name}.pdf`)}`);
    res.send(buf);
  }

  /** Stand der Prüfung/Freigabe; für Bearbeitende dazu, wer prüfen und freigeben könnte */
  @Get('processes/:id/release')
  async release(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    need(user, 'qm.read');
    const cap = await capture(db, user, id);
    const status = await releaseStatus(db, cap);
    const canEdit = may(user, 'qm_process.write');
    return {
      ...status,
      canEdit,
      candidates: canEdit ? (await candidates(db, cap.companyId ?? user.companyId ?? 1)).filter((c) => c.id !== user.id) : [],
    };
  }

  @Post('processes/:id/release')
  async requestRelease(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Body() body: { reviewerId?: unknown; approverId?: unknown; changeReason?: unknown; validFrom?: unknown }) {
    need(user, 'qm_process.write');
    const toId = (v: unknown) => (v == null || v === '' ? null : Number(v));
    const approverId = toId(body?.approverId);
    const reviewerId = toId(body?.reviewerId);
    if (!approverId || !Number.isInteger(approverId)) throw new UserError('Bitte angeben, wer freigibt', 400, { approverId: 'Pflicht' });
    if (reviewerId != null && !Number.isInteger(reviewerId)) throw new UserError('Prüfer ungültig', 400, { reviewerId: 'ungültig' });
    const validFrom = typeof body?.validFrom === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.validFrom) ? body.validFrom : null;
    return db.transaction((tx) =>
      requestRelease(tx, user, id, { approverId, reviewerId, validFrom, changeReason: typeof body?.changeReason === 'string' ? body.changeReason : null }),
    );
  }

  @Get('risks')
  async risks(@CurrentUser() user: UserContext, @Query('kind') kind = 'hazard') {
    need(user, 'qm_assessment.read');
    const k = kind === 'risk' ? 'risk' : 'hazard';
    const scope = and(eq(qmAssessments.kind, k), ne(qmAssessments.state, 'archived'), or(isNull(qmAssessments.companyId), inArray(qmAssessments.companyId, user.companyIds)));
    const hazards = await db
      .select({
        id: qmHazards.id,
        assessmentId: qmAssessments.id,
        number: qmAssessments.number,
        assessment: qmAssessments.title,
        factor: qmHazards.factor,
        description: qmHazards.description,
        opportunity: qmHazards.opportunity,
        p: qmHazards.probability,
        s: qmHazards.severity,
        risk: qmHazards.risk,
        rp: qmHazards.residualProbability,
        rs: qmHazards.residualSeverity,
        residual: qmHazards.residualRisk,
        open: sql<number>`(SELECT count(*)::int FROM qm_measures m WHERE m.hazard_id = ${qmHazards.id} AND m.state IN ('open', 'done'))`,
      })
      .from(qmHazards)
      .innerJoin(qmAssessments, eq(qmAssessments.id, qmHazards.assessmentId))
      .where(scope)
      .orderBy(desc(sql`coalesce(${qmHazards.residualRisk}, ${qmHazards.risk})`), desc(qmHazards.risk));
    const cells = (pick: (h: (typeof hazards)[number]) => [string | null, string | null]) => {
      const m: Record<string, number> = {};
      for (const h of hazards) {
        if (h.opportunity) continue;
        const [p, s] = pick(h);
        if (p && s) m[`${p}${s}`] = (m[`${p}${s}`] ?? 0) + 1;
      }
      return m;
    };
    const measures = await db
      .select({
        id: qmMeasures.id,
        description: qmMeasures.description,
        stop: qmMeasures.stop,
        state: qmMeasures.state,
        dueOn: qmMeasures.dueOn,
        checkOn: qmMeasures.checkOn,
        responsible: users.name,
        number: qmAssessments.number,
        assessmentId: qmAssessments.id,
      })
      .from(qmMeasures)
      .innerJoin(qmHazards, eq(qmHazards.id, qmMeasures.hazardId))
      .innerJoin(qmAssessments, eq(qmAssessments.id, qmHazards.assessmentId))
      .leftJoin(users, eq(users.id, qmMeasures.responsibleId))
      .where(and(scope, inArray(qmMeasures.state, ['open', 'done'])))
      .orderBy(asc(sql`CASE ${qmMeasures.state} WHEN 'open' THEN ${qmMeasures.dueOn} ELSE ${qmMeasures.checkOn} END`));
    const reviews = await db
      .select({ id: qmAssessments.id, number: qmAssessments.number, title: qmAssessments.title, state: qmAssessments.state, nextReview: qmAssessments.nextReview })
      .from(qmAssessments)
      .where(scope)
      .orderBy(asc(qmAssessments.nextReview));
    return {
      kind: k,
      before: cells((h) => [h.p, h.s]),
      after: cells((h) => [h.rp ?? h.p, h.rs ?? h.s]),
      hazards: hazards.map((h) => ({ ...h, level: level(h.residual ?? h.risk) })),
      measures,
      assessments: reviews,
      today: today(),
    };
  }

  @Get('assessments/:id/pdf')
  async pdf(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Res() res: Response) {
    need(user, 'qm_assessment.read');
    const [a] = await db
      .select({ a: qmAssessments, department: departments.name, responsible: users.name, process: qmProcesses.name })
      .from(qmAssessments)
      .leftJoin(departments, eq(departments.id, qmAssessments.departmentId))
      .leftJoin(users, eq(users.id, qmAssessments.responsibleId))
      .leftJoin(qmProcesses, eq(qmProcesses.id, qmAssessments.processId))
      .where(and(eq(qmAssessments.id, id), or(isNull(qmAssessments.companyId), inArray(qmAssessments.companyId, user.companyIds))));
    if (!a) throw new NotFoundException({ message: 'Beurteilung nicht gefunden' });
    const [co] = a.a.companyId ? await db.select({ name: companies.name }).from(companies).where(eq(companies.id, a.a.companyId)) : [];
    const hz = await db.select().from(qmHazards).where(eq(qmHazards.assessmentId, id)).orderBy(asc(qmHazards.sequence), asc(qmHazards.id));
    const ms = hz.length
      ? await db
          .select({ m: qmMeasures, responsible: users.name, doc: qmDocuments.number, course: lmsCourses.title })
          .from(qmMeasures)
          .leftJoin(users, eq(users.id, qmMeasures.responsibleId))
          .leftJoin(qmDocuments, eq(qmDocuments.id, qmMeasures.documentId))
          .leftJoin(lmsCourses, eq(lmsCourses.id, qmMeasures.courseId))
          .where(inArray(qmMeasures.hazardId, hz.map((h) => h.id)))
          .orderBy(sql`position(${qmMeasures.stop} in 'STOP')`, asc(qmMeasures.id))
      : [];
    const isHazard = a.a.kind === 'hazard';
    const grey = '#5c6b6e';
    const rating = (r: number | null, p: string | null, s: string | null) => (r == null ? '–' : `${p} × ${s} = ${r} (${LEVEL_DE[level(r)!]})`);
    const head: [string, string][] = [
      [isHazard ? 'Arbeitsplatz / Tätigkeit' : 'Bereich', a.a.scope ?? ''],
      ['Abteilung', a.department ?? ''],
      ['Prozess', a.process ?? ''],
      ['Verantwortlich', a.responsible ?? ''],
      ['Beteiligt', a.a.participants ?? ''],
      ['Beurteilt am', de(a.a.assessedOn)],
      ['Nächste Überprüfung', de(a.a.nextReview)],
      ['Status', { draft: 'In Arbeit', active: 'In Kraft', archived: 'Beendet' }[a.a.state] ?? a.a.state],
    ];
    const content: Content[] = [
      { text: co?.name ?? '', color: grey, fontSize: 9 },
      { text: `${isHazard ? 'Gefährdungsbeurteilung' : 'Risiken und Chancen'} ${a.a.number ?? ''}`, fontSize: 18, bold: true, margin: [0, mm(2), 0, 2] },
      { text: a.a.title, fontSize: 13, margin: [0, 0, 0, mm(5)] },
      { table: { widths: [mm(42), '*'], body: head.filter(([, v]) => v).map(([k, v]) => [{ text: k, color: grey }, { text: v }]) }, layout: 'noBorders', margin: [0, 0, 0, mm(6)] },
    ];
    hz.forEach((h, i) => {
      content.push({
        text: `${i + 1}. ${label(FACTORS, h.factor)}${h.opportunity ? ' (Chance)' : ''}`,
        bold: true,
        margin: [0, mm(4), 0, 2],
        headlineLevel: 1,
      } as Content);
      content.push({ text: h.description, margin: [0, 0, 0, 2] });
      const facts: [string, string][] = [
        ['Betroffen', h.affected ?? ''],
        ['Risiko vorher', rating(h.risk, h.probability, h.severity)],
        ['Restrisiko', rating(h.residualRisk, h.residualProbability, h.residualSeverity)],
        ['Hinweis', h.note ?? ''],
      ];
      content.push({ table: { widths: [mm(30), '*'], body: facts.filter(([, v]) => v).map(([k, v]) => [{ text: k, color: grey, fontSize: 9 }, { text: v, fontSize: 9 }]) }, layout: 'noBorders' });
      const mine = ms.filter((m) => m.m.hazardId === h.id);
      if (mine.length) {
        const body: TableCell[][] = [
          ['STOP', 'Maßnahme', 'Zuständig', 'Bis', 'Stand'].map((t) => ({ text: t, bold: true, fontSize: 8, color: grey })),
          ...mine.map((m) => [
            { text: m.m.stop, fontSize: 9 },
            { text: [m.m.description, m.doc ? ` (${m.doc})` : '', m.course ? ` – Unterweisung: ${m.course}` : ''].join(''), fontSize: 9 },
            { text: m.responsible ?? '', fontSize: 9 },
            { text: de(m.m.dueOn), fontSize: 9 },
            { text: `${label(MEASURE_STATES, m.m.state)}${m.m.checkedOn ? ` (${de(m.m.checkedOn)})` : m.m.doneOn ? ` (${de(m.m.doneOn)})` : ''}`, fontSize: 9 },
          ]),
        ];
        content.push({ table: { headerRows: 1, widths: [mm(10), '*', mm(32), mm(18), mm(38)], body }, layout: 'lightHorizontalLines', margin: [0, mm(2), 0, 0] });
      }
    });
    if (!hz.length) content.push({ text: 'Noch keine Gefährdungen erfasst.', color: grey });
    content.push({ text: `STOP: ${STOP.map(([, l]) => l).join(' · ')}. Risiko = Wahrscheinlichkeit × Schwere (je 1–5): bis 4 gering, bis 9 mittel, bis 15 hoch, darüber sehr hoch.`, fontSize: 8, color: grey, margin: [0, mm(8), 0, mm(14)] });
    content.push({
      columns: [
        { stack: [{ canvas: [{ type: 'line', x1: 0, y1: 0, x2: mm(70), y2: 0, lineWidth: 0.5 }] }, { text: 'Datum, Unterschrift Verantwortliche/r', fontSize: 8, color: grey }] },
        { stack: [{ canvas: [{ type: 'line', x1: 0, y1: 0, x2: mm(70), y2: 0, lineWidth: 0.5 }] }, { text: 'Datum, Unterschrift Fachkraft für Arbeitssicherheit', fontSize: 8, color: grey }] },
      ],
    });
    const buf = await renderPdfDoc({
      pageSize: 'A4',
      pageMargins: [mm(20), mm(18), mm(20), mm(18)],
      info: { title: `${a.a.number} ${a.a.title}`, creator: 'Kraken' },
      footer: (page, pages) => ({ text: `${a.a.number} · Stand ${de(today())} · Seite ${page} von ${pages}`, fontSize: 8, color: grey, margin: [mm(20), 0, 0, 0] }),
      content,
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(`${a.a.number ?? 'GB'} ${a.a.title}.pdf`)}`);
    res.send(buf);
  }
}
