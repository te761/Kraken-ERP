import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { Eye, FileArchive, Upload } from 'lucide-react';
import { api, authHeaders } from '../api';
import { PageHead } from '../components/PageHead';
import { ScormFrame, type ScormSco } from '../lms/ScormPlayer';

/** SCORM-Paket eines Kurses: hochladen (auch ersetzen), Lerneinheiten ansehen, Vorschau ohne Speichern */
interface Pkg {
  id: number;
  version: '1.2' | '2004';
  title: string;
  fileName: string;
  fileCount: number;
  size: number;
  createdAt: string;
  scos: (ScormSco & { href: string; masteryScore: number | null })[];
}

const mb = (n: number) => (n < 1024 ** 2 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 ** 2).toLocaleString('de-DE', { maximumFractionDigits: 1 })} MB`);

export function ScormPackage() {
  const { id } = useParams();
  const qc = useQueryClient();
  const course = useQuery({ queryKey: ['lms-course', id], queryFn: () => api<{ title: string; kind: string; passPercent: number }>(`/models/lms_course/${id}`) });
  const pkg = useQuery({ queryKey: ['lms-scorm-pkg', id], queryFn: () => api<{ package: Pkg | null }>(`/lms/courses/${id}/scorm`) });
  const [progress, setProgress] = useState<number | null>(null);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [preview, setPreview] = useState<number | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const p = pkg.data?.package;

  const upload = (file: File) => {
    setMsg(null);
    setPreview(null);
    setProgress(0);
    // XMLHttpRequest statt fetch: Fortschritt beim Hochladen großer Pakete
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/lms/courses/${id}/scorm`);
    for (const [k, v] of Object.entries(authHeaders())) xhr.setRequestHeader(k, v);
    xhr.setRequestHeader('Content-Type', 'application/zip');
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
    xhr.upload.onprogress = (e) => e.lengthComputable && setProgress(Math.round((e.loaded / e.total) * 100));
    xhr.onload = () => {
      setProgress(null);
      let data: { message?: string; title?: string; version?: string; scos?: unknown[] } = {};
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        /* keine JSON-Antwort */
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        setMsg({ kind: 'ok', text: `„${data.title}“ (SCORM ${data.version}, ${data.scos?.length ?? 1} Lerneinheit${data.scos?.length === 1 ? '' : 'en'}) ist jetzt gültig.` });
        void qc.invalidateQueries({ queryKey: ['lms-scorm-pkg', id] });
      } else {
        setMsg({ kind: 'error', text: data.message ?? (xhr.status === 413 ? 'Das Paket ist zu groß (höchstens 1 GB)' : `Fehler ${xhr.status}`) });
      }
    };
    xhr.onerror = () => {
      setProgress(null);
      setMsg({ kind: 'error', text: 'Hochladen abgebrochen – bitte Verbindung prüfen' });
    };
    xhr.send(file);
  };

  return (
    <div className="page lms-pkg">
      <PageHead
        app="Schulungen"
        icon="graduation"
        title="SCORM-Paket"
        sub={course.data?.title}
        crumbs={[{ label: 'Kurse', to: '/m/lms_course' }, { label: course.data?.title ?? '…', to: `/m/lms_course/${id}` }, { label: 'SCORM-Paket' }]}
      />
      {course.data && course.data.kind !== 'scorm' && <p className="banner">Die Art dieses Kurses ist nicht „SCORM-Paket“ – bitte zuerst im Kurs umstellen.</p>}
      {msg && (
        <p className={`banner ${msg.kind}`} role="status">
          {msg.text}
        </p>
      )}
      {course.error && <p className="banner error">{(course.error as Error).message}</p>}
      {!course.error && (
        <section className="lms-pkg-card">
          {p ? (
            <>
              <div className="lms-pkg-head">
                <FileArchive size={22} aria-hidden />
                <div>
                  <strong>{p.title}</strong>
                  <small className="muted">
                    SCORM {p.version} · {p.fileName} · {p.fileCount} Dateien · {mb(p.size)} · hochgeladen {new Date(p.createdAt).toLocaleDateString('de-DE')}
                  </small>
                </div>
              </div>
              <table className="lms-table">
                <thead>
                  <tr>
                    <th>Lerneinheit</th>
                    <th>Startdatei</th>
                    <th className="right">Bestehensgrenze</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {p.scos.map((s, i) => (
                    <tr key={s.id}>
                      <td>{s.title}</td>
                      <td className="muted">{s.href}</td>
                      <td className="right">{s.masteryScore != null ? `${s.masteryScore} % (Paket)` : `${course.data?.passPercent ?? 80} % (Kurs)`}</td>
                      <td className="right">
                        <button type="button" className="btn small" onClick={() => setPreview(preview === i ? null : i)}>
                          <Eye size={14} aria-hidden /> {preview === i ? 'Vorschau schließen' : 'Vorschau'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="muted lms-hint">
                Bestanden ist eine Lerneinheit, wenn der Kurs „bestanden“ meldet – oder „abgeschlossen“ und die Punktzahl die Grenze erreicht. Ein neues Paket gilt sofort; laufende Durchgänge mit dem alten Paket enden, vorhandene Nachweise bleiben.
              </p>
            </>
          ) : (
            <p className="muted">Noch kein Paket. Laden Sie die ZIP-Datei hoch, die Ihr Autorenwerkzeug (z. B. Articulate, iSpring, Captivate, Lectora) als SCORM 1.2 oder SCORM 2004 exportiert.</p>
          )}
          <input
            ref={input}
            type="file"
            accept=".zip,application/zip"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) upload(f);
            }}
          />
          <div className="lms-pkg-actions">
            <button type="button" className="btn primary" disabled={progress !== null || course.data?.kind !== 'scorm'} onClick={() => input.current?.click()}>
              <Upload size={16} aria-hidden /> {p ? 'Neues Paket hochladen' : 'Paket hochladen'}
            </button>
            {progress !== null && (
              <span className="lms-progress" role="status">
                <progress max={100} value={progress} /> {progress < 100 ? `${progress} %` : 'wird geprüft und entpackt …'}
              </span>
            )}
          </div>
        </section>
      )}
      {p && preview !== null && p.scos[preview] && (
        <section aria-label="Vorschau">
          <h2 className="mt-h">Vorschau: {p.scos[preview].title}</h2>
          <p className="muted lms-hint">Läuft wie für Mitarbeitende, speichert aber nichts.</p>
          <ScormFrame version={p.version} sco={p.scos[preview]} />
        </section>
      )}
    </div>
  );
}
