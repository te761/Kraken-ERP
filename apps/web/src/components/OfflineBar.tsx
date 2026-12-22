import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { transferNow } from '../api';
import { dropFailed, QueuedChange, queueList, retryFailed } from '../offline';

const clockFmt = new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const what = (c: QueuedChange) => {
  if (c.path !== '/attendance/self') return name(c);
  const { action, at } = c.body as { action: string; at: string };
  return `${action === 'in' ? 'Kommen' : 'Gehen'} ${clockFmt.format(new Date(at))}`;
};
const name = (c: QueuedChange) =>
  c.method === 'POST' ? `Datei „${(c.body as { name?: string }).name ?? ''}“` : c.path.replace('/models/', '').replace('/', ' #');

/** Hinweis oben: ohne Netz / Änderungen warten auf Übertragung / vom Server abgelehnt */
export function OfflineBar() {
  const qc = useQueryClient();
  const [online, setOnline] = useState(navigator.onLine);
  const [slow, setSlow] = useState(false);
  const [queue, setQueue] = useState<QueuedChange[]>([]);

  useEffect(() => {
    const refresh = () => queueList().then(setQueue);
    const flush = () =>
      transferNow().then((sent) => {
        // nur neu laden, wenn wirklich etwas übertragen wurde (sonst liefe alle 30 s alles neu)
        if (sent) void qc.invalidateQueries();
      });
    const up = () => {
      setOnline(true);
      void flush();
    };
    const down = () => setOnline(false);
    const onSlow = (e: Event) => setSlow((e as CustomEvent<boolean>).detail);
    window.addEventListener('kraken:slow', onSlow);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    window.addEventListener('kraken:queue', refresh);
    void refresh().then(() => flush());
    const timer = window.setInterval(() => navigator.onLine && void flush(), 30_000);
    return () => {
      window.removeEventListener('kraken:slow', onSlow);
      window.removeEventListener('online', up);
      window.removeEventListener('offline', down);
      window.removeEventListener('kraken:queue', refresh);
      window.clearInterval(timer);
    };
  }, [qc]);

  const waiting = queue.filter((c) => !c.error);
  const failed = queue.filter((c) => c.error);
  if (online && !slow && !queue.length) return null;
  return (
    <div className={`offline-bar${failed.length ? ' failed' : ''}`} role="status">
      {!online && <strong>Ohne Netz.</strong>}{' '}
      {online && slow && 'Schlechte Verbindung – Sie sehen die zuletzt geladenen Daten. '}
      {!online && !waiting.length && 'Zuletzt geladene Daten bleiben lesbar; Formulare und Berichte lassen sich weiter ausfüllen.'}
      {waiting.length > 0 && `${waiting.length} ${waiting.length === 1 ? 'Änderung wartet' : 'Änderungen warten'} auf Übertragung${online ? ' …' : ' – sie wird automatisch gesendet, sobald wieder Netz da ist.'}`}
      {failed.map((c) => (
        <span key={c.id} className="offline-failed">
          Nicht übernommen ({what(c)}): {c.error}{' '}
          {c.method === 'POST' && (
            <>
              <button type="button" className="link-btn" onClick={() => void retryFailed(c.id!).then(transferNow)}>
                Noch einmal versuchen
              </button>{' '}
            </>
          )}
          <button type="button" className="link-btn" onClick={() => dropFailed(c.id!)}>
            Verwerfen
          </button>
        </span>
      ))}
    </div>
  );
}
