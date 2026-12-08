import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { apiDirect } from '../api';
import { dropFailed, flushQueue, QueuedChange, queueList } from '../offline';

/** Hinweis oben: ohne Netz / Änderungen warten auf Übertragung / vom Server abgelehnt */
export function OfflineBar() {
  const qc = useQueryClient();
  const [online, setOnline] = useState(navigator.onLine);
  const [queue, setQueue] = useState<QueuedChange[]>([]);

  useEffect(() => {
    const refresh = () => queueList().then(setQueue);
    const flush = () =>
      flushQueue((method, path, body, headers) => apiDirect(path, { method, body, headers })).then((sent) => {
        // nur neu laden, wenn wirklich etwas übertragen wurde (sonst liefe alle 30 s alles neu)
        if (sent) void qc.invalidateQueries();
      });
    const up = () => {
      setOnline(true);
      void flush();
    };
    const down = () => setOnline(false);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    window.addEventListener('kraken:queue', refresh);
    void refresh().then(() => flush());
    const timer = window.setInterval(() => navigator.onLine && void flush(), 30_000);
    return () => {
      window.removeEventListener('online', up);
      window.removeEventListener('offline', down);
      window.removeEventListener('kraken:queue', refresh);
      window.clearInterval(timer);
    };
  }, [qc]);

  const waiting = queue.filter((c) => !c.error);
  const failed = queue.filter((c) => c.error);
  if (online && !queue.length) return null;
  return (
    <div className={`offline-bar${failed.length ? ' failed' : ''}`} role="status">
      {!online && <strong>Ohne Netz.</strong>}{' '}
      {!online && !waiting.length && 'Zuletzt geladene Daten bleiben lesbar; Formulare und Berichte lassen sich weiter ausfüllen.'}
      {waiting.length > 0 && `${waiting.length} ${waiting.length === 1 ? 'Änderung wartet' : 'Änderungen warten'} auf Übertragung${online ? ' …' : ' – sie wird automatisch gesendet, sobald wieder Netz da ist.'}`}
      {failed.map((c) => (
        <span key={c.id} className="offline-failed">
          Nicht übernommen ({c.path.replace('/models/', '').replace('/', ' #')}): {c.error}{' '}
          <button type="button" className="link-btn" onClick={() => dropFailed(c.id!)}>
            Verwerfen
          </button>
        </span>
      ))}
    </div>
  );
}
