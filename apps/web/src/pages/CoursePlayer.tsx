import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Award, CheckCircle2, ChevronLeft, ChevronRight, Circle, XCircle } from 'lucide-react';
import { api, fileUrl, openPdf } from '../api';
import { PageHead } from '../components/PageHead';
import { RichView } from '../components/RichView';
import { ScormPlayer } from '../lms/ScormPlayer';

/**
 * Kurs durcharbeiten: Lektionen der Reihe nach (Text, QM-Dokument, Video/PDF), am Ende der Test.
 * Fortschritt speichert der Server; nach dem Test zeigt die Seite, was richtig war, mit Erklärung.
 */
interface Lesson {
  id: number;
  title: string;
  kind: 'text' | 'document' | 'file' | 'quiz';
  content: string | null;
  document: { id: number; number: string; title: string } | null;
  files: { id: number; name: string; mimeType: string }[];
  questions: { id: number; question: string; multiple: boolean; answers: string[] }[];
}
interface Start {
  attemptId: number;
  course: { id: number; title: string; description: string | null; kind: string; passPercent: number; durationMinutes: number | null };
  lessonsDone: number[];
  lessons: Lesson[];
  scorm?: { launch: string; scos: { id: string; title: string }[] } | null;
}
interface Result {
  passed: boolean;
  score: number | null;
  passPercent: number;
  /** richtig beantwortete Fragen von allen */
  right: number;
  total: number;
  /** Lösungen und Erklärungen – nur nach dem Bestehen */
  details: { questionId: number; correct: boolean; correctAnswers: number[]; explanation: string | null }[];
  completionId: number | null;
}

function Media({ lessonId, file }: { lessonId: number; file: { id: number; name: string; mimeType: string } }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let url: string | null = null;
    void fileUrl(`/lms/lessons/${lessonId}/files/${file.id}`).then((u) => {
      url = u;
      setSrc(u);
    });
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [lessonId, file.id]);
  if (!src) return <p className="muted">Lädt {file.name} …</p>;
  if (file.mimeType.startsWith('video/')) return <video className="lms-media" src={src} controls preload="metadata" />;
  if (file.mimeType.startsWith('image/')) return <img className="lms-media" src={src} alt={file.name} />;
  if (file.mimeType === 'application/pdf') return <iframe className="lms-pdf" src={src} title={file.name} />;
  return (
    <a className="btn" href={src} download={file.name}>
      {file.name} herunterladen
    </a>
  );
}

/** Gültige Fassung des QM-Dokuments direkt in der Lektion (Text oder PDF) */
function QmDoc({ doc }: { doc: { id: number; number: string; title: string } }) {
  const q = useQuery({ queryKey: ['qm-doc', doc.id], queryFn: () => api<{ kind: 'text' | 'file'; content: string | null; revision: number; pdf: { id: number } | null }>(`/qm/documents/${doc.id}`) });
  const [pdf, setPdf] = useState<string | null>(null);
  const wantPdf = q.data && (q.data.kind === 'file' || !q.data.content);
  useEffect(() => {
    if (!wantPdf) return;
    let url: string | null = null;
    void fileUrl(`/qm/documents/${doc.id}/file`).then((u) => {
      url = u;
      setPdf(u);
    });
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [wantPdf, doc.id]);
  return (
    <div className="lms-doc">
      <p className="muted">
        {doc.number} {doc.title}
        {q.data ? `, Revision ${q.data.revision}` : ''} ·{' '}
        <Link to={`/qm/${doc.id}`} target="_blank">
          im QM-Handbuch öffnen
        </Link>
      </p>
      {q.data && !wantPdf && <RichView html={q.data.content ?? ''} />}
      {wantPdf && (pdf ? <iframe className="lms-pdf" src={pdf} title={doc.title} /> : <p className="muted">Lädt …</p>)}
    </div>
  );
}

export function CoursePlayer() {
  const { id } = useParams();
  const qc = useQueryClient();
  // Start einmal je Kursaufruf (POST) – bewusst keine Abfrage, die beim Aktualisieren von Listen erneut liefe
  const [start, setStart] = useState<{ data?: Start; error?: Error }>({});
  useEffect(() => {
    let off = false;
    setStart({});
    api<Start>('/lms/attempts', { method: 'POST', body: { courseId: Number(id) } }).then(
      (data) => !off && setStart({ data }),
      (error: Error) => !off && setStart({ error }),
    );
    return () => {
      off = true;
    };
  }, [id]);
  const [step, setStep] = useState(0);
  const [done, setDone] = useState<number[]>([]);
  const [answers, setAnswers] = useState<Record<string, number[]>>({});
  const [result, setResult] = useState<Result | null>(null);
  useEffect(() => {
    if (start.data) setDone(start.data.lessonsDone);
  }, [start.data]);
  const s = start.data;
  const lessons = s?.lessons ?? [];
  const lesson = lessons[step];
  const mark = useMutation({
    mutationFn: (lid: number) => api<{ lessonsDone: number[] }>(`/lms/attempts/${s!.attemptId}/lessons/${lid}`, { method: 'POST' }),
    onSuccess: (r) => setDone(r.lessonsDone),
  });
  const finish = useMutation({
    mutationFn: () => api<Result>(`/lms/attempts/${s!.attemptId}/finish`, { method: 'POST', body: { answers } }),
    onSuccess: (r) => {
      setResult(r);
      void qc.invalidateQueries({ queryKey: ['lms-my'] });
    },
  });
  const next = async () => {
    if (lesson && lesson.kind !== 'quiz' && !done.includes(lesson.id)) await mark.mutateAsync(lesson.id);
    setStep((x) => Math.min(x + 1, lessons.length - 1));
    window.scrollTo({ top: 0 });
  };
  const toggle = (q: Lesson['questions'][number], i: number) =>
    setAnswers((a) => {
      const cur = a[q.id] ?? [];
      return { ...a, [q.id]: q.multiple ? (cur.includes(i) ? cur.filter((x) => x !== i) : [...cur, i]) : [i] };
    });
  const allRead = lessons.filter((l) => l.kind !== 'quiz').every((l) => done.includes(l.id));
  const quiz = lessons.find((l) => l.kind === 'quiz');
  const detail = (qid: number) => result?.details.find((d) => d.questionId === qid);

  return (
    <div className={`page lms-player${s?.course.kind === 'scorm' ? ' wide' : ''}`}>
      <PageHead app="Schulungen" icon="graduation" title={s?.course.title ?? 'Kurs'} sub={s?.course.durationMinutes ? `ca. ${s.course.durationMinutes} Minuten` : undefined} crumbs={[{ label: 'Meine Schulungen', to: '/schulungen' }, { label: s?.course.title ?? '…' }]} />
      {start.error && <p className="banner error">{start.error.message}</p>}
      {s?.course.kind === 'scorm' && <ScormPlayer attemptId={s.attemptId} courseId={s.course.id} onDone={() => void qc.invalidateQueries({ queryKey: ['lms-my'] })} />}
      {s && s.course.kind === 'online' && (
        <div className="lms-grid">
          <nav className="lms-steps" aria-label="Lektionen">
            <ol>
              {lessons.map((l, i) => (
                <li key={l.id}>
                  <button type="button" className={i === step ? 'on' : ''} onClick={() => setStep(i)} disabled={l.kind === 'quiz' && !allRead}>
                    {done.includes(l.id) || (l.kind === 'quiz' && result?.passed) ? <CheckCircle2 size={16} aria-hidden /> : <Circle size={16} aria-hidden />}
                    {l.title}
                  </button>
                </li>
              ))}
            </ol>
          </nav>
          <article className="card lms-lesson">
            {step === 0 && s.course.description && <RichView html={s.course.description} />}
            {lesson && (
              <>
                <h2>{lesson.title}</h2>
                {lesson.content && <RichView html={lesson.content} />}
                {lesson.kind === 'document' && lesson.document && (
                  <QmDoc doc={lesson.document} />
                )}
                {lesson.files.map((f) => (
                  <Media key={f.id} lessonId={lesson.id} file={f} />
                ))}
                {lesson.kind === 'quiz' && (
                  <div className="lms-quiz">
                    {lesson.questions.map((q, n) => {
                      const dt = detail(q.id);
                      return (
                        <fieldset key={q.id} className={dt ? (dt.correct ? 'right' : 'wrong') : ''} disabled={!!result}>
                          <legend>
                            {n + 1}. {q.question}
                            {q.multiple && <small className="muted"> (mehrere richtig)</small>}
                          </legend>
                          {q.answers.map((a, i) => (
                            <label key={i} className={dt && dt.correctAnswers.includes(i) ? 'is-correct' : ''}>
                              <input type={q.multiple ? 'checkbox' : 'radio'} name={`q${q.id}`} checked={(answers[q.id] ?? []).includes(i)} onChange={() => toggle(q, i)} />
                              {a}
                            </label>
                          ))}
                          {dt && (
                            <p className="lms-expl">
                              {dt.correct ? <CheckCircle2 size={16} aria-hidden /> : <XCircle size={16} aria-hidden />} {dt.correct ? 'Richtig.' : 'Nicht ganz.'} {dt.explanation}
                            </p>
                          )}
                        </fieldset>
                      );
                    })}
                  </div>
                )}
              </>
            )}
            {result && (
              <div className={`lms-result ${result.passed ? 'ok' : 'bad'}`} role="status">
                {result.passed ? (
                  <>
                    <strong>Bestanden{result.score != null ? ` – ${result.score} %` : ''}.</strong> Der Nachweis ist gespeichert.
                    {result.completionId && (
                      <button type="button" className="btn" onClick={() => void openPdf(`/lms/completions/${result.completionId}/certificate`)}>
                        <Award size={16} aria-hidden /> Bescheinigung
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    <strong>
                      {result.right} von {result.total} Fragen richtig ({result.score} %) – nötig sind {result.passPercent} %.
                    </strong>{' '}
                    Welche Antworten falsch waren, zeigt Kraken erst nach dem Bestehen. Arbeiten Sie die Lektionen noch einmal durch – beim nächsten Versuch
                    sind Fragen und Antworten neu gemischt.
                    <button type="button" className="btn" onClick={() => window.location.reload()}>
                      Noch einmal
                    </button>
                  </>
                )}
              </div>
            )}
            <div className="lms-nav">
              <button type="button" className="btn" disabled={step === 0} onClick={() => setStep(step - 1)}>
                <ChevronLeft size={16} aria-hidden /> Zurück
              </button>
              {lesson?.kind !== 'quiz' && step < lessons.length - 1 && (
                <button type="button" className="btn primary" onClick={() => void next()} disabled={mark.isPending}>
                  Weiter <ChevronRight size={16} aria-hidden />
                </button>
              )}
              {!result && (lesson?.kind === 'quiz' || (!quiz && step === lessons.length - 1)) && (
                <button
                  type="button"
                  className="btn primary"
                  disabled={finish.isPending || !allRead && !(lesson && lesson.kind !== 'quiz')}
                  onClick={async () => {
                    if (lesson && lesson.kind !== 'quiz' && !done.includes(lesson.id)) await mark.mutateAsync(lesson.id);
                    finish.mutate();
                  }}
                >
                  {quiz ? 'Test abgeben' : 'Kurs abschließen'}
                </button>
              )}
            </div>
            {finish.isError && <p className="banner error">{(finish.error as Error).message}</p>}
          </article>
        </div>
      )}
    </div>
  );
}
