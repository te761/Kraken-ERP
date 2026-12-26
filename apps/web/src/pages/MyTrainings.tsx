import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FormEvent, useState } from 'react';
import { Link } from 'react-router-dom';
import { Award, CalendarDays, PlayCircle, Upload } from 'lucide-react';
import { api, fileToUpload, openPdf } from '../api';
import { PageHead } from '../components/PageHead';
import { formatDate } from '../format';

/** Meine Schulungen: was fällig ist (mit Starten), kommende Termine, Nachweise mit Bescheinigung, externen Nachweis hochladen */
interface My {
  employee: { id: number; name: string };
  open: { id: number; dueOn: string; courseId: number; title: string; kind: string; topic: string | null; durationMinutes: number | null }[];
  done: { id: number; courseId: number; title: string; completedOn: string; validUntil: string | null; method: string; score: number | null; verified: boolean }[];
  sessions: { id: number; courseId: number; title: string; startsAt: string; location: string | null }[];
  catalog: { id: number; title: string; topic: string | null; kind: string; durationMinutes: number | null }[];
  external: { id: number; title: string }[];
}

const today = () => new Date().toLocaleDateString('sv-SE');
const KIND: Record<string, string> = { online: 'Online', scorm: 'Online', presence: 'Präsenz-Termin', external: 'Externe Schulung' };

export function MyTrainings() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['lms-my'], queryFn: () => api<My>('/lms/my') });
  const [upload, setUpload] = useState<{ courseId: string; completedOn: string; validUntil: string; file: File | null } | null>(null);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const send = useMutation({
    mutationFn: async () => {
      const u = upload!;
      return api<{ message: string }>('/lms/my/external', {
        method: 'POST',
        body: { courseId: Number(u.courseId), completedOn: u.completedOn, validUntil: u.validUntil || null, file: await fileToUpload(u.file!) },
      });
    },
    onSuccess: (r) => {
      setUpload(null);
      setMsg({ kind: 'ok', text: r.message });
      void qc.invalidateQueries({ queryKey: ['lms-my'] });
    },
    onError: (e) => setMsg({ kind: 'error', text: (e as Error).message }),
  });
  const d = q.data;
  const now = today();
  return (
    <div className="page lms-my">
      <PageHead app="Schulungen" icon="graduation" title="Meine Schulungen" sub="Was ansteht, was erledigt ist – mit Bescheinigung" crumbs={[{ label: 'Meine Schulungen' }]} />
      {q.isError && <p className="banner error">{(q.error as Error).message}</p>}
      {msg && <p className={`banner ${msg.kind}`} role="status">{msg.text}</p>}
      {d && (
        <>
          <section aria-label="Fällig">
            <h2 className="mt-h">Fällig</h2>
            {!d.open.length && <p className="muted">Nichts fällig – alles erledigt.</p>}
            <ul className="lms-cards">
              {d.open.map((o) => (
                <li key={o.id} className={`card lms-card${o.dueOn < now ? ' late' : ''}`}>
                  <div>
                    <strong>{o.title}</strong>
                    <small className="muted">
                      {KIND[o.kind]}
                      {o.durationMinutes ? ` · ca. ${o.durationMinutes} Min.` : ''}
                    </small>
                  </div>
                  <span className={`pill tone-${o.dueOn < now ? 'bad' : 'warn'}`}>{o.dueOn < now ? 'überfällig seit' : 'bis'} {formatDate(o.dueOn)}</span>
                  {(o.kind === 'online' || o.kind === 'scorm') && (
                    <Link className="btn primary" to={`/schulungen/kurs/${o.courseId}`}>
                      <PlayCircle size={16} aria-hidden /> Starten
                    </Link>
                  )}
                  {o.kind === 'presence' && (
                    <span className="muted lms-hint">
                      {(() => {
                        const s = d.sessions.find((x) => x.courseId === o.courseId);
                        return s
                          ? `Termin: ${new Date(s.startsAt).toLocaleString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}${s.location ? `, ${s.location}` : ''}`
                          : 'Den Termin plant die Schulungsverwaltung';
                      })()}
                    </span>
                  )}
                  {o.kind === 'external' && (
                    <button type="button" className="btn" onClick={() => setUpload({ courseId: String(o.courseId), completedOn: now, validUntil: '', file: null })}>
                      <Upload size={16} aria-hidden /> Nachweis hochladen
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </section>

          {!!d.sessions.length && (
            <section aria-label="Termine">
              <h2 className="mt-h">Meine Termine</h2>
              <ul className="lms-cards">
                {d.sessions.map((s) => (
                  <li key={s.id} className="card lms-card">
                    <CalendarDays size={18} aria-hidden />
                    <div>
                      <strong>{s.title}</strong>
                      <small className="muted">
                        {new Date(s.startsAt).toLocaleString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}
                        {s.location ? ` · ${s.location}` : ''}
                      </small>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {upload && (
            <form
              className="leave-form card"
              onSubmit={(e: FormEvent) => {
                e.preventDefault();
                send.mutate();
              }}
            >
              <h2>Externen Nachweis hochladen</h2>
              <label>
                Schulung
                <select required value={upload.courseId} onChange={(e) => setUpload({ ...upload, courseId: e.target.value })}>
                  <option value="">Bitte wählen …</option>
                  {d.external.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.title}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Teilgenommen am
                <input type="date" required max={now} value={upload.completedOn} onChange={(e) => setUpload({ ...upload, completedOn: e.target.value })} />
              </label>
              <label>
                Gültig bis <span className="muted">(falls auf der Bescheinigung)</span>
                <input type="date" value={upload.validUntil} onChange={(e) => setUpload({ ...upload, validUntil: e.target.value })} />
              </label>
              <label>
                Bescheinigung (Foto oder PDF)
                <input type="file" required accept="image/*,application/pdf" onChange={(e) => setUpload({ ...upload, file: e.target.files?.[0] ?? null })} />
              </label>
              <div className="leave-form-actions">
                <button type="submit" className="btn primary" disabled={send.isPending || !upload.file}>
                  Hochladen
                </button>
                <button type="button" className="btn" onClick={() => setUpload(null)}>
                  Abbrechen
                </button>
              </div>
            </form>
          )}

          <section aria-label="Nachweise">
            <h2 className="mt-h">Meine Nachweise</h2>
            {!d.done.length && <p className="muted">Noch keine.</p>}
            {d.done.length > 0 && (
              <table className="lms-table">
                <thead>
                  <tr>
                    <th>Schulung</th>
                    <th>Am</th>
                    <th>Gültig bis</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {d.done.map((c) => (
                    <tr key={c.id}>
                      <td>
                        {c.title}
                        {c.score != null && <small className="muted"> · {c.score} %</small>}
                      </td>
                      <td>{formatDate(c.completedOn)}</td>
                      <td>{!c.verified ? <span className="pill tone-warn">wird geprüft</span> : c.validUntil ? <span className={c.validUntil < now ? 'lms-expired' : ''}>{formatDate(c.validUntil)}</span> : 'unbefristet'}</td>
                      <td className="right">
                        {c.verified && (
                          <button type="button" className="btn small" onClick={() => void openPdf(`/lms/completions/${c.id}/certificate`)}>
                            <Award size={14} aria-hidden /> Bescheinigung
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {!upload && !!d.external.length && (
              <button type="button" className="btn" onClick={() => setUpload({ courseId: '', completedOn: now, validUntil: '', file: null })}>
                <Upload size={16} aria-hidden /> Externen Nachweis hochladen
              </button>
            )}
          </section>

          {d.catalog.some((c) => !d.open.some((o) => o.courseId === c.id)) && (
            <section aria-label="Weitere Kurse">
              <h2 className="mt-h">Weitere Online-Kurse</h2>
              <ul className="lms-cards">
                {d.catalog
                  .filter((c) => !d.open.some((o) => o.courseId === c.id))
                  .map((c) => (
                    <li key={c.id} className="card lms-card">
                      <div>
                        <strong>{c.title}</strong>
                        <small className="muted">{[c.topic, c.durationMinutes ? `ca. ${c.durationMinutes} Min.` : null].filter(Boolean).join(' · ')}</small>
                      </div>
                      <Link className="btn" to={`/schulungen/kurs/${c.id}`}>
                        Ansehen
                      </Link>
                    </li>
                  ))}
              </ul>
            </section>
          )}
        </>
      )}
    </div>
  );
}
