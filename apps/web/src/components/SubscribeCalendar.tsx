import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';

/** Kalender-Abo, wie es die API liefert (GET/POST /calendar/feeds) */
export interface Feed {
  id: number;
  name: string;
  kind: 'personal' | 'view';
  model: string | null;
  modelLabel: string | null;
  filters: string;
  sources: string[];
  details: boolean;
  path: string | null;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  lastClient: string | null;
}

/** vollständige Adresse (https://…) und die Variante zum Öffnen in der Kalender-App (webcal://…) */
export function feedUrls(path: string) {
  const url = `${window.location.origin}${path}`;
  return { url, webcal: url.replace(/^https?:/, 'webcal:') };
}

/**
 * „Abonnieren“ in einer Kalender-Ansicht: legt ein Abo mit den Filtern der Ansicht an (Suche, Auswahl wie Mitarbeiter,
 * weitere f.-Filter) und zeigt die Adresse. Den Zeitraum bestimmt das Abo selbst (60 Tage zurück, gut ein Jahr voraus).
 */
export function SubscribeCalendar(props: { model: string; label: string; params: URLSearchParams; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [details, setDetails] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [feed, setFeed] = useState<Feed | null>(null);

  useEffect(() => {
    ref.current?.showModal();
  }, []);

  const filters: Record<string, string> = {};
  for (const [k, v] of props.params) {
    if (k === 'q' && v) filters.q = v;
    else if (k.startsWith('f.') && v && !/__(gte|lt|lte|gt)$/.test(k)) filters[k.slice(2)] = v;
  }

  async function create() {
    setBusy(true);
    setError('');
    try {
      setFeed(await api<Feed>('/calendar/feeds', { method: 'POST', body: { kind: 'view', model: props.model, filters, details } }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const urls = feed?.path ? feedUrls(feed.path) : null;
  return (
    <dialog ref={ref} className="dlg cal-subscribe" onClose={props.onClose} aria-labelledby="cal-subscribe-title">
      <h2 id="cal-subscribe-title" className="dlg-title">
        {props.label} abonnieren
      </h2>
      {!feed ? (
        <>
          <p>
            Dieser Kalender erscheint als Abo in Outlook, Google oder auf dem Handy und bleibt dort aktuell – mit den Filtern dieser Ansicht und Ihren Rechten in
            Kraken.
          </p>
          <label className="feeds-check">
            <input type="checkbox" checked={details} onChange={(e) => setDetails(e.target.checked)} />
            <span>
              Mit Einzelheiten
              <small className="muted">Ohne: nur „{props.label}“ als Titel, ohne Ort und Beschreibung</small>
            </span>
          </label>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <div className="dlg-actions">
            <button type="button" className="btn" onClick={() => ref.current?.close()}>
              Abbrechen
            </button>
            <button type="button" className="btn primary" disabled={busy} onClick={() => void create()}>
              {busy ? 'Bitte warten …' : 'Abo anlegen'}
            </button>
          </div>
        </>
      ) : (
        <>
          <p>
            <strong>{feed.name}</strong> – diese Adresse im Kalender als Abonnement eintragen. Sie ist wie ein Passwort: nicht weitergeben.
          </p>
          {urls && (
            <div className="feed-link">
              <input readOnly value={urls.url} aria-label="Adresse des Abos" onFocus={(e) => e.target.select()} autoFocus />
              <button
                type="button"
                className="btn"
                onClick={() =>
                  void navigator.clipboard
                    ?.writeText(urls.url)
                    .then(() => setCopied(true))
                    .catch(() => setError('Kopieren ging nicht – Adresse markieren und mit Strg+C kopieren'))
                }
              >
                {copied ? 'Kopiert' : 'Kopieren'}
              </button>
              <a className="btn" href={urls.webcal}>
                In Kalender-App öffnen
              </a>
            </div>
          )}
          {error && <p className="form-error">{error}</p>}
          <p className="muted">
            Alle Abos, Vorschau und Anleitung für Outlook, Google und iPhone: <Link to="/kalender-abos">Kalender-Abos</Link>.
          </p>
          <div className="dlg-actions">
            <button type="button" className="btn primary" onClick={() => ref.current?.close()}>
              Fertig
            </button>
          </div>
        </>
      )}
    </dialog>
  );
}
