import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Award, CheckCircle2, Circle, Maximize2 } from 'lucide-react';
import { api, authHeaders, openPdf } from '../api';

/**
 * SCORM-Kurs abspielen. Der Kurs läuft in einem abgeschotteten Rahmen (sandbox ohne allow-same-origin,
 * die API setzt zusätzlich CSP sandbox) und erreicht Kraken nur über postMessage. Die eigentliche
 * SCORM-Schnittstelle (scorm-again, MIT) läuft hier im Kraken-Fenster und speichert mit der Anmeldung.
 */
export interface ScormSco {
  id: string;
  title: string;
  url: string;
  cmi: Record<string, string>;
  done?: boolean;
  score?: number | null;
}

type ScormApi = {
  loadFromFlattenedJSON(json: Record<string, string>): void;
  on(event: string, cb: (...args: unknown[]) => void): void;
  isInitialized(): boolean;
  isTerminated(): boolean;
};

const FRAME_SANDBOX = 'allow-scripts allow-forms allow-popups allow-modals allow-pointer-lock allow-downloads';

/** Rahmen mit SCORM-Schnittstelle für eine Lerneinheit; ohne commitUrl wird nichts gespeichert (Vorschau) */
export function ScormFrame(props: { version: '1.2' | '2004'; sco: ScormSco; commitUrl?: string; onFinish?: () => void; onCommit?: () => void }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { version, sco, commitUrl } = props;
  const cb = useRef(props);
  cb.current = props;

  useEffect(() => {
    let cancelled = false;
    let cleanup = () => {};
    setReady(false);
    (async () => {
      try {
        const [{ default: CrossFrameLMS }, ApiClass] = await Promise.all([
          import('scorm-again/cross-frame-lms'),
          version === '1.2' ? import('scorm-again/scorm12').then((m) => m.default) : import('scorm-again/scorm2004').then((m) => m.default),
        ]);
        if (cancelled) return;
        const settings: Record<string, unknown> = { autocommit: !!commitUrl, autocommitSeconds: 15, logLevel: 4, dataCommitFormat: 'flattened' };
        // Speichern per fetch mit Anmeldung – auch beim Beenden (sendBeacon könnte keine Anmeldung mitschicken)
        if (commitUrl)
          Object.assign(settings, { lmsCommitUrl: commitUrl, terminateCommitParam: 'final', xhrHeaders: authHeaders(), useAsynchronousCommits: true, asyncModeBeaconBehavior: 'never' });
        // scorm-again warnt bei asynchronem Speichern; Fehler meldet Kraken selbst (Stand wird beim nächsten Speichern nachgeholt)
        const warn0 = console.warn;
        console.warn = () => {};
        let scorm: ScormApi;
        try {
          scorm = new ApiClass(settings) as unknown as ScormApi;
        } finally {
          console.warn = warn0;
        }
        scorm.loadFromFlattenedJSON(sco.cmi);
        // nur Nachrichten aus dem eigenen Kurs-Rahmen (auch aus seinen Unterrahmen) an die Schnittstelle lassen
        const fromFrame = (src: MessageEventSource | null) => {
          let w = src as Window | null;
          for (let i = 0; w && i < 10; i++) {
            if (w === frame.current?.contentWindow) return true;
            if (w === w.parent) break;
            w = w.parent;
          }
          return false;
        };
        const guard = (ev: MessageEvent) => {
          const d = ev.data as { messageId?: unknown } | null;
          if (d && typeof d === 'object' && typeof d.messageId === 'string' && !fromFrame(ev.source)) ev.stopImmediatePropagation();
        };
        window.addEventListener('message', guard);
        // Herkunft '*' ist hier richtig: der Kurs hat absichtlich keine (sandbox); geprüft wird oben über den Rahmen
        const warn = console.warn;
        console.warn = () => {};
        let lms: InstanceType<typeof CrossFrameLMS>;
        try {
          lms = new CrossFrameLMS(scorm as never, '*', { rateLimit: 2000 });
        } finally {
          console.warn = warn;
        }
        const finished = version === '1.2' ? 'LMSFinish' : 'Terminate';
        const committed = version === '1.2' ? 'LMSCommit' : 'Commit';
        scorm.on(finished, () => setTimeout(() => cb.current.onFinish?.(), 300));
        scorm.on(committed, () => setTimeout(() => cb.current.onCommit?.(), 300));
        cleanup = () => {
          // Kurs nicht ordentlich beendet (Seite gewechselt): Stand sichern
          try {
            if (commitUrl && scorm.isInitialized() && !scorm.isTerminated()) {
              const s = scorm as unknown as Record<string, (arg: string) => string>;
              s[committed]('');
            }
          } catch {
            /* nichts zu sichern */
          }
          lms.destroy();
          window.removeEventListener('message', guard);
        };
        setReady(true);
      } catch (err) {
        setError((err as Error).message);
      }
    })();
    return () => {
      cancelled = true;
      cleanup();
    };
  }, [version, sco.id, sco.url, commitUrl]); // eslint-disable-line react-hooks/exhaustive-deps

  if (error) return <p className="banner error">Der Kurs lässt sich nicht starten: {error}</p>;
  if (!ready) return <p className="muted">Kurs wird geladen …</p>;
  return (
    <div className="lms-scorm">
      <iframe
        ref={frame}
        key={sco.url}
        className="lms-scorm-frame"
        src={sco.url}
        title={sco.title}
        sandbox={FRAME_SANDBOX}
        allow="fullscreen; autoplay"
        referrerPolicy="no-referrer"
      />
      <button type="button" className="btn small lms-scorm-full" onClick={() => void frame.current?.requestFullscreen?.()}>
        <Maximize2 size={14} aria-hidden /> Vollbild
      </button>
    </div>
  );
}

interface Session {
  attemptId: number;
  state: string;
  score: number | null;
  completionId: number | null;
  /** alles erledigt, aber der Abschluss zählt noch nicht (Mindestdauer, Inhalt nicht geöffnet) */
  hold?: string | null;
  version: '1.2' | '2004';
  title: string;
  scos: ScormSco[];
}

/** Durchgang eines SCORM-Kurses (Meine Schulungen) */
export function ScormPlayer({ attemptId, onDone }: { attemptId: number; courseId: number; onDone: () => void }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['lms-scorm', attemptId], queryFn: () => api<Session>(`/lms/attempts/${attemptId}/scorm`), staleTime: Infinity });
  const status = useQuery({
    queryKey: ['lms-scorm-state', attemptId],
    queryFn: () => api<Session>(`/lms/attempts/${attemptId}/scorm`),
    enabled: false,
  });
  const [idx, setIdx] = useState<number | null>(null);
  // Adressen der Lerneinheiten vom ersten Laden behalten – sonst lädt der Kurs-Rahmen bei jeder Aktualisierung neu
  const [boot, setBoot] = useState<Session | null>(null);
  useEffect(() => {
    if (q.data && !boot) setBoot(q.data);
  }, [q.data, boot]);
  const s = boot;
  const live = status.data ?? q.data ?? s;
  useEffect(() => {
    if (s && idx === null) setIdx(Math.max(0, s.scos.findIndex((x) => !x.done)));
  }, [s, idx]);
  const refresh = async () => {
    const r = await status.refetch();
    if (r.data?.state === 'passed') {
      onDone();
      void qc.invalidateQueries({ queryKey: ['lms-my'] });
    }
  };
  if (q.isError) return <p className="banner error">{(q.error as Error).message}</p>;
  if (!s || idx === null) return <p className="muted">Lädt …</p>;
  const passed = live?.state === 'passed';
  const sco = s.scos[idx];
  return (
    <div className="lms-scorm-player">
      {s.scos.length > 1 && (
        <nav className="lms-scorm-scos" aria-label="Lerneinheiten">
          {s.scos.map((x, i) => {
            const done = live?.scos[i]?.done;
            return (
              <button key={x.id} type="button" className={i === idx ? 'on' : ''} onClick={() => setIdx(i)}>
                {done ? <CheckCircle2 size={16} aria-hidden /> : <Circle size={16} aria-hidden />} {x.title}
              </button>
            );
          })}
        </nav>
      )}
      {passed ? (
        <PassedBanner score={live?.score ?? null} completionId={live?.completionId ?? null} />
      ) : s.state !== 'running' ? (
        <p className="banner">Dieser Durchgang ist beendet. Öffnen Sie den Kurs neu aus „Meine Schulungen“, um es noch einmal zu versuchen.</p>
      ) : (
        <>
          {live?.hold ? <p className="banner">{live.hold}</p> : <p className="muted lms-hint">Ihr Fortschritt wird automatisch gespeichert. Sie können jederzeit unterbrechen und später weitermachen.</p>}
          <ScormFrame version={s.version} sco={sco} commitUrl={`/api/lms/attempts/${attemptId}/scorm/${encodeURIComponent(sco.id)}/commit`} onFinish={() => void refresh()} onCommit={() => void refresh()} />
        </>
      )}
    </div>
  );
}

function PassedBanner({ score, completionId }: { score: number | null; completionId: number | null }) {
  return (
    <div className="lms-result ok" role="status">
      <strong>Bestanden{score != null ? ` – ${score} %` : ''}.</strong> Der Nachweis ist gespeichert.
      {completionId && (
        <button type="button" className="btn" onClick={() => void openPdf(`/lms/completions/${completionId}/certificate`)}>
          <Award size={16} aria-hidden /> Bescheinigung
        </button>
      )}
    </div>
  );
}
