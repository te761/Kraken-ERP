import { Query, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { ApiError } from '../api';

/**
 * Abfrage der offenen Seite, die an einer Störung gescheitert ist. „Nicht gefunden“ und „keine Rechte“ gehören nicht dazu (das sagt
 * die Seite selbst), ohne Netz spricht OfflineBar. meta.quiet: läuft nebenher, an der Seite fehlt nichts.
 */
const broken = (q: Query) =>
  q.isActive() && !q.meta?.quiet && q.state.status === 'error' && q.state.error instanceof ApiError && (q.state.error.status >= 500 || (q.state.error.status === 0 && navigator.onLine));

/** Hinweis oben, wenn Daten der Seite nicht geladen wurden – sonst sähe eine leere Plantafel aus wie „niemand eingeplant“ */
export function LoadErrorBar() {
  const qc = useQueryClient();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const cache = qc.getQueryCache();
    const check = () => setFailed(cache.getAll().some(broken));
    check();
    return cache.subscribe(check);
  }, [qc]);

  if (!failed) return null;
  return (
    <div className="offline-bar failed" role="alert">
      <span>
        <strong>Nicht alles wurde geladen.</strong> Was hier leer aussieht, kann trotzdem Einträge haben.
      </span>
      <button
        type="button"
        className="btn small"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          void qc.refetchQueries({ predicate: broken }).finally(() => setBusy(false));
        }}
      >
        {busy ? 'Lädt …' : 'Erneut laden'}
      </button>
    </div>
  );
}
