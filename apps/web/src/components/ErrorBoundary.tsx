import { Component, ReactNode } from 'react';

/** Nachgeladene Seite nicht gefunden: nach einem Update liegen die alten Dateien nicht mehr auf dem Server (Meldungen je Browser) */
const isStaleChunk = (e: unknown) => e instanceof Error && /dynamically imported module|importing a module script failed|module script|preload CSS/i.test(e.message);

/**
 * Fängt Programmfehler beim Anzeigen einer Seite ab. Ohne sie bleibt der ganze Bildschirm weiß – z. B. wenn die App offen
 * war, während der Server aktualisiert wurde, und die nächste Seite nachgeladen werden soll.
 */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: unknown }> {
  state: { error: unknown } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  render() {
    if (this.state.error === null) return this.props.children;
    const offline = !navigator.onLine;
    const stale = isStaleChunk(this.state.error);
    return (
      <div className="page">
        <div className="crash" role="alert">
          <h1>{stale ? (offline ? 'Diese Seite ist ohne Netz nicht verfügbar' : 'Kraken wurde aktualisiert') : 'Diese Seite lässt sich gerade nicht anzeigen'}</h1>
          <p className="muted">
            {stale
              ? offline
                ? 'Sie wurde auf diesem Gerät noch nie geöffnet. Mit Netz bitte neu laden.'
                : 'Bitte einmal neu laden, damit die neue Fassung geöffnet wird.'
              : 'Bitte neu laden. Tritt der Fehler wieder auf, hilft der Verwaltung diese Meldung: '}
            {!stale && <code>{String((this.state.error as Error)?.message ?? this.state.error)}</code>}
          </p>
          <div className="crash-actions">
            <button type="button" className="btn primary" onClick={() => window.location.reload()}>
              Neu laden
            </button>
            <a className="btn" href="/">
              Zum Hauptmenü
            </a>
          </div>
        </div>
      </div>
    );
  }
}
