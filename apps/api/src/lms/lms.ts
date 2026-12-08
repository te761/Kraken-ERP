/**
 * Schulungen: Durchgang durch Online-Kurse (Lektionen, Test mit Auswertung), Präsenz-Termine abschließen,
 * Teilnahmebescheinigung (PDF), Qualifikationsmatrix. Fälligkeiten, Gültigkeit und Erinnerungen rechnet die
 * Datenbank (Migration 0083).
 */
import { randomInt } from 'node:crypto';
import { and, asc, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import type { Content } from 'pdfmake/interfaces';
import type { Tx } from '../db/client';
import {
  attachments,
  companies,
  departments,
  employees,
  lmsAssignments,
  lmsAttempts,
  lmsCompletions,
  lmsCourses,
  lmsLessons,
  lmsQuestions,
  lmsRequirements,
  lmsScormPackages,
  lmsSessionParticipants,
  lmsSessions,
  qmDocuments,
} from '../db/schema';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { htmlToText } from '../core/html';
import { mm, renderPdfDoc } from '../core/pdf';
import { completionHold } from './scorm';

export const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
export const de = (d: string | null | undefined) => (d ? new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString('de-DE', { timeZone: 'UTC' }) : '');

/** Mitarbeiter zum Benutzer (Schulungen hängen an Mitarbeitenden) */
export async function employeeOf(tx: Tx, user: UserContext) {
  const [e] = await tx.select().from(employees).where(and(eq(employees.userId, user.id), eq(employees.active, true))).limit(1);
  if (!e) throw new UserError('Ihr Benutzer ist mit keinem Mitarbeiter verknüpft – bitte an die Personalabteilung wenden', 400);
  return e;
}

/** Mindestdauer eines Durchgangs: eingetragen, sonst die Hälfte der Kursdauer, ohne Dauer keine */
export const minMinutesOf = (c: { minMinutes: number | null; durationMinutes: number | null }) =>
  c.minMinutes ?? (c.durationMinutes ? Math.ceil(c.durationMinutes / 2) : null);

/** Fisher-Yates mit kryptographischem Zufall */
function shuffled<T>(xs: T[]): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Antworten aus „eine je Zeile, richtige mit *“ */
export function parseAnswers(text: string) {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => ({ text: l.replace(/^\*\s*/, ''), correct: l.startsWith('*') }));
}

async function courseContent(tx: Tx, courseId: number) {
  const lessons = await tx.select().from(lmsLessons).where(eq(lmsLessons.courseId, courseId)).orderBy(asc(lmsLessons.sequence), asc(lmsLessons.id));
  const ids = lessons.map((l) => l.id);
  const questions = ids.length ? await tx.select().from(lmsQuestions).where(inArray(lmsQuestions.lessonId, ids)).orderBy(asc(lmsQuestions.sequence), asc(lmsQuestions.id)) : [];
  const files = ids.length
    ? await tx
        .select({ id: attachments.id, recordId: attachments.recordId, name: attachments.name, mimeType: attachments.mimeType, size: attachments.size })
        .from(attachments)
        .where(and(eq(attachments.model, 'lms_lesson'), inArray(attachments.recordId, ids)))
    : [];
  const docIds = lessons.map((l) => l.documentId).filter((x): x is number => !!x);
  const docs = docIds.length
    ? await tx.select({ id: qmDocuments.id, number: qmDocuments.number, title: qmDocuments.title }).from(qmDocuments).where(inArray(qmDocuments.id, docIds))
    : [];
  return { lessons, questions, files, docs };
}

/** Kurs für die Teilnahme – ohne richtige Antworten */
export async function startAttempt(tx: Tx, user: UserContext, courseId: number) {
  const emp = await employeeOf(tx, user);
  const [course] = await tx.select().from(lmsCourses).where(and(eq(lmsCourses.id, courseId), eq(lmsCourses.active, true)));
  if (!course) throw new UserError('Kurs nicht gefunden', 404);
  if (!['online', 'scorm'].includes(course.kind)) throw new UserError('Dieser Kurs findet als Präsenz-Termin oder extern statt', 400);
  const { lessons, questions, files, docs } = await courseContent(tx, courseId);
  if (course.kind === 'online' && !lessons.length) throw new UserError('Dieser Kurs hat noch keine Lektionen', 400);
  // gleichzeitige Starts (zwei Tabs, Neuladen) ergeben denselben Durchgang
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('lms_attempt'), ${emp.id})`);
  let [attempt] = await tx
    .select()
    .from(lmsAttempts)
    .where(and(eq(lmsAttempts.employeeId, emp.id), eq(lmsAttempts.courseId, courseId), eq(lmsAttempts.state, 'running')))
    .orderBy(desc(lmsAttempts.id))
    .limit(1);
  // SCORM: Durchgang hängt am gültigen Paket
  let scormPackageId: number | null = null;
  if (course.kind === 'scorm') {
    const [pkg] = await tx
      .select({ id: lmsScormPackages.id })
      .from(lmsScormPackages)
      .where(and(eq(lmsScormPackages.courseId, courseId), eq(lmsScormPackages.active, true)))
      .orderBy(desc(lmsScormPackages.id))
      .limit(1);
    if (!pkg) throw new UserError('Für diesen Kurs ist noch kein SCORM-Paket hochgeladen', 400);
    scormPackageId = pkg.id;
  }
  if (!attempt && course.kind === 'online' && course.maxAttemptsPerDay) {
    // durchgefallen: nicht beliebig oft am selben Tag – sonst wird der Test zum Raten
    const [{ n }] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(lmsAttempts)
      .where(
        and(
          eq(lmsAttempts.employeeId, emp.id),
          eq(lmsAttempts.courseId, courseId),
          eq(lmsAttempts.state, 'failed'),
          sql`kraken_local_day(${lmsAttempts.finishedAt}) = kraken_local_day(now())`,
        ),
      );
    if (n >= course.maxAttemptsPerDay)
      throw new UserError(`Heute ${n} Versuche nicht bestanden – ein neuer Versuch ist morgen möglich. Bitte die Lektionen in Ruhe noch einmal durcharbeiten.`, 409);
  }
  if (!attempt) {
    // Reihenfolge von Fragen und Antworten je Durchgang neu mischen
    const layout = {
      order: lessons.flatMap((l) => shuffled(questions.filter((q) => q.lessonId === l.id).map((q) => q.id))),
      answers: Object.fromEntries(questions.map((q) => [String(q.id), shuffled(parseAnswers(q.answersText).map((_, i) => i))])),
    };
    const [a] = await tx
      .select({ id: lmsAssignments.id })
      .from(lmsAssignments)
      .where(and(eq(lmsAssignments.employeeId, emp.id), eq(lmsAssignments.courseId, courseId), eq(lmsAssignments.state, 'open')));
    [attempt] = await tx.insert(lmsAttempts).values({ employeeId: emp.id, courseId, assignmentId: a?.id ?? null, scormPackageId, layout }).returning();
  }
  const pos = (qid: number) => {
    const i = attempt.layout?.order.indexOf(qid) ?? -1;
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
  };
  return {
    attemptId: attempt.id,
    course: { id: course.id, title: course.title, description: course.description, kind: course.kind, passPercent: course.passPercent, durationMinutes: course.durationMinutes },
    lessonsDone: attempt.lessonsDone,
    lessons: lessons.map((l) => ({
      id: l.id,
      title: l.title,
      kind: l.kind,
      content: l.content,
      document: docs.find((d) => d.id === l.documentId) ?? null,
      files: files.filter((f) => f.recordId === l.id).map(({ recordId: _r, ...f }) => f),
      questions: questions
        .filter((q) => q.lessonId === l.id)
        .sort((x, y) => pos(x.id) - pos(y.id))
        .map((q) => {
          const ans = parseAnswers(q.answersText);
          const order = displayOrder(attempt.layout, q.id, ans.length);
          return { id: q.id, question: q.question, multiple: ans.filter((a) => a.correct).length > 1, answers: order.map((i) => ans[i].text) };
        }),
    })),
  };
}

/** angezeigte Reihenfolge → ursprüngliche Antwortnummern (ältere Durchgänge und geänderte Fragen: ungemischt) */
function displayOrder(layout: { answers: Record<string, number[]> } | null, qid: number, n: number) {
  const o = layout?.answers[String(qid)];
  return o && o.length === n ? o : Array.from({ length: n }, (_, i) => i);
}

async function ownAttempt(tx: Tx, user: UserContext, attemptId: number) {
  const emp = await employeeOf(tx, user);
  const [a] = await tx.select().from(lmsAttempts).where(eq(lmsAttempts.id, attemptId)).for('update');
  if (!a || a.employeeId !== emp.id) throw new UserError('Durchgang nicht gefunden', 404);
  if (a.state !== 'running') throw new UserError('Dieser Durchgang ist abgeschlossen – bitte neu starten', 409);
  return { a, emp };
}

export async function lessonDone(tx: Tx, user: UserContext, attemptId: number, lessonId: number) {
  const { a } = await ownAttempt(tx, user, attemptId);
  const [l] = await tx.select({ id: lmsLessons.id }).from(lmsLessons).where(and(eq(lmsLessons.id, lessonId), eq(lmsLessons.courseId, a.courseId)));
  if (!l) throw new UserError('Lektion gehört nicht zu diesem Kurs', 400);
  const done = [...new Set([...a.lessonsDone, lessonId])];
  await tx.update(lmsAttempts).set({ lessonsDone: done }).where(eq(lmsAttempts.id, a.id));
  return { lessonsDone: done };
}

/**
 * Abschließen: alle Lektionen gelesen; Test (falls vorhanden) auswerten. Bestanden → Nachweis.
 * Eine Frage zählt nur, wenn genau die richtigen Antworten gewählt sind.
 */
export async function finishAttempt(tx: Tx, user: UserContext, attemptId: number, answers: Record<string, number[]> = {}) {
  const { a, emp } = await ownAttempt(tx, user, attemptId);
  const [course] = await tx.select().from(lmsCourses).where(eq(lmsCourses.id, a.courseId));
  if (course.kind === 'scorm') throw new UserError('SCORM-Kurse schließen im Kurs selbst ab', 400);
  const { lessons, questions } = await courseContent(tx, a.courseId);
  if (!lessons.length) throw new UserError('Dieser Kurs hat noch keine Lektionen', 400);
  const missing = lessons.filter((l) => l.kind !== 'quiz' && !a.lessonsDone.includes(l.id));
  if (missing.length) throw new UserError(`Bitte zuerst alle Lektionen durcharbeiten (offen: ${missing.map((l) => l.title).join(', ')})`, 400);
  // Mindestdauer (Serveruhr): ein Klick je Lektion ist keine Schulung
  const hold = completionHold({ contentServedAt: a.startedAt, startedAt: a.startedAt }, minMinutesOf(course));
  if (hold) throw new UserError(hold, 400);
  let score: number | null = null;
  let right = 0;
  // angezeigte Antwortnummern (gemischt); in die Auswertung gehen die ursprünglichen
  const details: { questionId: number; correct: boolean; correctAnswers: number[]; explanation: string | null }[] = [];
  if (questions.length) {
    for (const q of questions) {
      const ans = parseAnswers(q.answersText);
      const order = displayOrder(a.layout, q.id, ans.length);
      const want = order.flatMap((orig, shown) => (ans[orig].correct ? [shown] : [])).sort((x, y) => x - y);
      const got = [...new Set(answers[String(q.id)] ?? [])].sort((x, y) => x - y);
      const ok = want.length === got.length && want.every((v, i) => v === got[i]);
      if (ok) right++;
      details.push({ questionId: q.id, correct: ok, correctAnswers: want, explanation: q.explanation });
    }
    score = Math.round((right / questions.length) * 100);
  }
  const passed = score === null || score >= course.passPercent;
  await tx.update(lmsAttempts).set({ state: passed ? 'passed' : 'failed', answers, score, finishedAt: new Date() }).where(eq(lmsAttempts.id, a.id));
  let completionId: number | null = null;
  if (passed) {
    const [c] = await tx
      .insert(lmsCompletions)
      .values({ employeeId: emp.id, courseId: a.courseId, completedOn: today(), method: 'online', score, attemptId: a.id, createdBy: user.id, updatedBy: user.id })
      .returning({ id: lmsCompletions.id });
    completionId = c.id;
  }
  // nicht bestanden: nur wie viele richtig waren – Lösungen erst nach dem Bestehen (sonst kennt man sie beim nächsten Versuch)
  return { passed, score, passPercent: course.passPercent, right, total: questions.length, details: passed ? details : [], completionId };
}

/** Präsenz-Termin abschließen: Nachweis für alle, die teilgenommen (unterschrieben) haben */
export async function closeSession(tx: Tx, user: UserContext, sessionId: number, requireSignature: boolean) {
  const [s] = await tx.select().from(lmsSessions).where(eq(lmsSessions.id, sessionId));
  if (!s) throw new UserError('Termin nicht gefunden', 404);
  if (s.state !== 'planned') throw new UserError('Der Termin ist schon abgeschlossen oder abgesagt', 409);
  const parts = await tx.select().from(lmsSessionParticipants).where(eq(lmsSessionParticipants.sessionId, sessionId));
  const present = parts.filter((p) => p.attended && (!requireSignature || p.signedAt));
  if (!present.length) throw new UserError('Niemand als anwesend markiert bzw. unterschrieben', 400);
  const day = new Date(s.startsAt).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  for (const p of present)
    await tx.insert(lmsCompletions).values({ employeeId: p.employeeId, courseId: s.courseId, completedOn: day, method: 'presence', sessionId: s.id, createdBy: user.id, updatedBy: user.id });
  await tx.update(lmsSessions).set({ state: 'done', updatedAt: new Date(), updatedBy: user.id }).where(eq(lmsSessions.id, sessionId));
  return { count: present.length, absent: parts.length - present.length };
}

/** Teilnehmer: alle, bei denen dieser Kurs offen fällig ist */
export async function addDueParticipants(tx: Tx, user: UserContext, sessionId: number) {
  const [s] = await tx.select().from(lmsSessions).where(eq(lmsSessions.id, sessionId));
  const due = await tx
    .select({ employeeId: lmsAssignments.employeeId })
    .from(lmsAssignments)
    .where(and(eq(lmsAssignments.courseId, s.courseId), eq(lmsAssignments.state, 'open')));
  let n = 0;
  for (const d of due) {
    const r = await tx
      .insert(lmsSessionParticipants)
      .values({ sessionId, employeeId: d.employeeId, createdBy: user.id, updatedBy: user.id })
      .onConflictDoNothing()
      .returning({ id: lmsSessionParticipants.id });
    n += r.length;
  }
  return n;
}

/** Teilnahmebescheinigung */
export async function certificatePdf(tx: Tx, completionId: number) {
  const [c] = await tx
    .select({
      completedOn: lmsCompletions.completedOn,
      validUntil: lmsCompletions.validUntil,
      method: lmsCompletions.method,
      score: lmsCompletions.score,
      sessionId: lmsCompletions.sessionId,
      employee: employees.fullName,
      companyId: employees.companyId,
      course: lmsCourses.title,
      description: lmsCourses.description,
      duration: lmsCourses.durationMinutes,
    })
    .from(lmsCompletions)
    .innerJoin(employees, eq(employees.id, lmsCompletions.employeeId))
    .innerJoin(lmsCourses, eq(lmsCourses.id, lmsCompletions.courseId))
    .where(eq(lmsCompletions.id, completionId));
  if (!c) throw new UserError('Nachweis nicht gefunden', 404);
  const [co] = await tx.select({ name: companies.name, city: companies.city }).from(companies).where(eq(companies.id, c.companyId ?? 1));
  const [s] = c.sessionId ? await tx.select({ location: lmsSessions.location, trainer: lmsSessions.trainer }).from(lmsSessions).where(eq(lmsSessions.id, c.sessionId)) : [];
  const how = { online: 'Online-Kurs in Kraken', scorm: 'Online-Kurs (SCORM)', presence: 'Präsenzschulung', external: 'Externe Schulung' }[c.method] ?? c.method;
  const rows: [string, string][] = [
    ['Teilgenommen am', de(c.completedOn)],
    ['Form', how],
    ...(c.duration ? [['Dauer', c.duration < 90 ? `${c.duration} Minuten` : `${(Math.round(c.duration / 6) / 10).toLocaleString('de-DE')} Stunden`] as [string, string]] : []),
    ...(c.score != null ? [['Ergebnis', `${c.score} % – bestanden`] as [string, string]] : []),
    ...(s?.trainer ? [['Durchgeführt von', s.trainer] as [string, string]] : []),
    ...(s?.location ? [['Ort', s.location] as [string, string]] : []),
    ['Gültig bis', c.validUntil ? de(c.validUntil) : 'unbefristet'],
  ];
  const content: Content[] = [
    { text: co?.name ?? '', color: '#5c6b6e', margin: [0, 0, 0, mm(30)] },
    { text: 'Teilnahmebescheinigung', fontSize: 26, bold: true, margin: [0, 0, 0, mm(8)] },
    { text: c.employee ?? '', fontSize: 18, margin: [0, 0, 0, 4] },
    { text: 'hat erfolgreich teilgenommen an', color: '#5c6b6e', margin: [0, 0, 0, mm(6)] },
    { text: c.course, fontSize: 16, bold: true, margin: [0, 0, 0, 6] },
    ...(c.description ? [{ text: htmlToText(c.description), color: '#444444', margin: [0, 0, 0, mm(10)] } as Content] : []),
    { table: { widths: [mm(45), '*'], body: rows.map(([k, v]) => [{ text: k, color: '#5c6b6e' }, { text: v }]) }, layout: 'noBorders', margin: [0, 0, 0, mm(25)] },
    { text: `${co?.city ? `${co.city}, ` : ''}${de(c.completedOn)}`, margin: [0, 0, 0, mm(15)] },
    { canvas: [{ type: 'line', x1: 0, y1: 0, x2: mm(70), y2: 0, lineWidth: 0.5 }] },
    { text: 'Unterschrift', fontSize: 8, color: '#5c6b6e' },
  ];
  return renderPdfDoc({ pageSize: 'A4', pageMargins: [mm(25), mm(25), mm(25), mm(20)], info: { title: `Teilnahmebescheinigung ${c.course}`, creator: 'Kraken' }, content });
}

export type CellState = 'valid' | 'expiring' | 'due' | 'overdue' | 'expired' | 'pending';

/** Qualifikationsmatrix: Mitarbeitende × Kurse mit Pflicht oder Nachweis */
export async function matrix(tx: Tx, user: UserContext, departmentId?: number) {
  const now = today();
  const soon = new Date(Date.now() + 30 * 86_400_000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  const emps = await tx
    .select({ id: employees.id, name: employees.fullName, department: departments.name })
    .from(employees)
    .leftJoin(departments, eq(departments.id, employees.departmentId))
    .where(
      and(
        eq(employees.active, true),
        // ohne Unternehmen gilt ein Mitarbeiter als Unternehmen 1 (wie überall sonst)
        user.companyIds.includes(1) ? or(inArray(employees.companyId, user.companyIds), isNull(employees.companyId)) : inArray(employees.companyId, user.companyIds),
        departmentId ? eq(employees.departmentId, departmentId) : undefined,
      ),
    )
    .orderBy(asc(departments.name), asc(employees.lastName));
  const ids = emps.map((e) => e.id);
  if (!ids.length) return { courses: [], rows: [] };
  const done = await tx
    .select({ employeeId: lmsCompletions.employeeId, courseId: lmsCompletions.courseId, completedOn: lmsCompletions.completedOn, validUntil: lmsCompletions.validUntil, verified: lmsCompletions.verified })
    .from(lmsCompletions)
    .where(inArray(lmsCompletions.employeeId, ids))
    .orderBy(asc(lmsCompletions.completedOn), asc(lmsCompletions.id));
  const open = await tx
    .select({ employeeId: lmsAssignments.employeeId, courseId: lmsAssignments.courseId, dueOn: lmsAssignments.dueOn })
    .from(lmsAssignments)
    .where(and(inArray(lmsAssignments.employeeId, ids), eq(lmsAssignments.state, 'open')));
  const reqCourses = await tx.selectDistinct({ id: lmsRequirements.courseId }).from(lmsRequirements).where(eq(lmsRequirements.active, true));
  const courseIds = [...new Set([...reqCourses.map((c) => c.id), ...done.map((d) => d.courseId), ...open.map((o) => o.courseId)])];
  const courses = courseIds.length
    ? await tx.select({ id: lmsCourses.id, title: lmsCourses.title, topic: lmsCourses.topic }).from(lmsCourses).where(inArray(lmsCourses.id, courseIds)).orderBy(asc(lmsCourses.topic), asc(lmsCourses.title))
    : [];
  const rows = emps.map((e) => {
    const cells: Record<number, { state: CellState; until?: string | null; due?: string; done?: string }> = {};
    for (const c of courses) {
      const last = done.filter((d) => d.employeeId === e.id && d.courseId === c.id && d.verified).at(-1);
      const pending = done.some((d) => d.employeeId === e.id && d.courseId === c.id && !d.verified);
      const o = open.find((x) => x.employeeId === e.id && x.courseId === c.id);
      if (last && (!last.validUntil || last.validUntil >= now))
        cells[c.id] = { state: last.validUntil && last.validUntil <= soon ? 'expiring' : 'valid', until: last.validUntil, done: last.completedOn, due: o?.dueOn };
      else if (pending) cells[c.id] = { state: 'pending' };
      else if (o) cells[c.id] = { state: o.dueOn < now ? (last ? 'expired' : 'overdue') : 'due', due: o.dueOn, until: last?.validUntil ?? null };
      else if (last) cells[c.id] = { state: 'expired', until: last.validUntil };
    }
    return { ...e, cells };
  });
  return { courses, rows };
}

