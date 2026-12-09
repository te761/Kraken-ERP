import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { CheckCircle2, PenLine } from 'lucide-react';
import { api } from '../api';
import { PageHead } from '../components/PageHead';
import { RichView } from '../components/RichView';
import { SignatureInput } from '../components/Signature';

/**
 * Unterschriftenliste eines Präsenz-Termins (Tablet): Inhalte oben, Namen antippen, unterschreiben.
 * Abschließen und Nachweise erstellen im Termin („Durchgeführt – Nachweise erstellen“).
 */
interface Session {
  id: number;
  name: string;
  course: string;
  state: string;
  startsAt: string;
  location: string | null;
  trainer: string | null;
  content: string | null;
  participants: { id: number; employeeId: number; name: string; attended: boolean; signedAt: string | null }[];
}

export function TrainingSession() {
  const { id } = useParams();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['lms-session', id], queryFn: () => api<Session>(`/lms/sessions/${id}`) });
  const [who, setWho] = useState<number | null>(null);
  const [sig, setSig] = useState<string | null>(null);
  const dlg = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (who != null && !dlg.current?.open) dlg.current?.showModal();
    if (who == null && dlg.current?.open) dlg.current.close();
  }, [who]);
  const sign = useMutation({
    mutationFn: () => api(`/lms/sessions/${id}/sign`, { method: 'POST', body: { participantId: who, signature: sig } }),
    onSuccess: () => {
      setWho(null);
      setSig(null);
      void qc.invalidateQueries({ queryKey: ['lms-session', id] });
    },
  });
  const s = q.data;
  const person = s?.participants.find((p) => p.id === who);
  const signed = s?.participants.filter((p) => p.signedAt).length ?? 0;
  return (
    <div className="page lms-sign">
      <PageHead
        app="Schulungen"
        icon="graduation"
        title={s?.course ?? 'Unterschriftenliste'}
        sub={s ? `${new Date(s.startsAt).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' })}${s.location ? ` · ${s.location}` : ''}${s.trainer ? ` · ${s.trainer}` : ''}` : undefined}
        crumbs={[{ label: 'Präsenz-Termine', to: '/m/lms_session' }, { label: s?.name ?? '…', to: s ? `/m/lms_session/${s.id}` : undefined }, { label: 'Unterschriften' }]}
      />
      {q.isError && <p className="banner error">{(q.error as Error).message}</p>}
      {s && (
        <>
          {s.content && (
            <details className="card lms-sign-content">
              <summary>Inhalte der Unterweisung</summary>
              <RichView html={s.content} />
            </details>
          )}
          <p className="muted">
            {signed} von {s.participants.length} unterschrieben. Mit der Unterschrift bestätigen die Teilnehmenden, dass sie unterwiesen wurden und die Inhalte verstanden haben.
          </p>
          {s.state !== 'planned' && <p className="banner">Der Termin ist abgeschlossen.</p>}
          <ul className="lms-people">
            {s.participants.map((p) => (
              <li key={p.id}>
                <button type="button" className={`lms-person${p.signedAt ? ' done' : ''}`} disabled={!!p.signedAt || s.state !== 'planned'} onClick={() => setWho(p.id)}>
                  {p.signedAt ? <CheckCircle2 size={20} aria-hidden /> : <PenLine size={20} aria-hidden />}
                  <span>{p.name}</span>
                  {p.signedAt && <small>{new Date(p.signedAt).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })}</small>}
                </button>
              </li>
            ))}
          </ul>
          <dialog ref={dlg} className="dlg" onClose={() => setWho(null)} aria-labelledby="sig-title">
            {person && (
              <>
                <h2 id="sig-title" className="dlg-title">
                  {person.name}
                </h2>
                <p className="muted">Ich wurde unterwiesen und habe die Inhalte verstanden.</p>
                <SignatureInput id="sig" onChange={setSig} />
                {sign.isError && <p className="banner error">{(sign.error as Error).message}</p>}
                <div className="dlg-actions">
                  <button type="button" className="btn" onClick={() => dlg.current?.close()}>
                    Abbrechen
                  </button>
                  <button type="button" className="btn primary" disabled={!sig || sign.isPending} onClick={() => sign.mutate()}>
                    Unterschreiben
                  </button>
                </div>
              </>
            )}
          </dialog>
        </>
      )}
    </div>
  );
}
