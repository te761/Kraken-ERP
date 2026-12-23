import { useCallback, useEffect, useRef, useState } from 'react';
import { Camera, X } from 'lucide-react';
import { apiDirect, ApiError, newRequestId } from '../api';
import { draftDelete, draftGet, draftPut, isUnreachable, type FormDraft } from '../offline';

/**
 * Eigene Formulare („Mein Urlaub“, „Meine Spesen“, „Tanken und Kilometer“) bei schlechter Verbindung: Eingaben und gewählte Belege bleiben auf dem Gerät, bis
 * sie angekommen oder verworfen sind, und eine verlorene Antwort führt nicht zu einem zweiten Antrag.
 * (Formulare der Datensätze machen dasselbe in FormView – dort je Feld.)
 */

/** gewählte Datei mit eigener Anfragenummer: Beim nächsten Versuch wird sie nicht ein zweites Mal angehängt */
export interface Picked {
  id: string;
  file: File;
}

const atFmt = new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

export function useKeptForm<T extends object>(key: string) {
  const [form, setForm] = useState<T | null>(null);
  const [loaded, setLoaded] = useState(false);
  /** Zeitpunkt der wiederhergestellten Eingaben */
  const [restored, setRestored] = useState<string | null>(null);
  const attempt = useRef<FormDraft['attempt']>(undefined);
  const now = useRef<T | null>(null);
  now.current = form;
  /** wie geöffnet – ein Formular ohne eigene Eingaben wird nicht behalten */
  const opened = useRef('');

  useEffect(() => {
    let gone = false;
    void draftGet(key).then((d) => {
      if (gone) return;
      if (d && !now.current) {
        attempt.current = d.attempt;
        setRestored(d.at);
        setForm(d.draft as T);
      }
      setLoaded(true);
    });
    return () => {
      gone = true;
    };
  }, [key]);

  const keep = useCallback(
    () =>
      now.current && (attempt.current || JSON.stringify(now.current) !== opened.current)
        ? draftPut(key, { draft: now.current as Record<string, unknown>, display: {}, at: new Date().toISOString(), attempt: attempt.current })
        : Promise.resolve(false),
    [key],
  );
  useEffect(() => {
    if (!loaded) return;
    if (!form) {
      attempt.current = undefined;
      setRestored(null);
      void draftDelete(key);
      return;
    }
    const t = window.setTimeout(() => void keep(), 400);
    return () => window.clearTimeout(t);
  }, [form, loaded, key, keep]);
  // Seite verlassen, bevor die letzte Eingabe abgelegt war
  useEffect(() => () => void keep(), [keep]);

  const open = (f: T) => {
    opened.current = JSON.stringify(f);
    attempt.current = undefined;
    setRestored(null);
    setForm(f);
  };

  /**
   * Absenden; `what` = welcher Knopf. Kam auf einen früheren Versuch keine Antwort, erst fragen, ob er angekommen ist – auch nach
   * Neuladen und mit inzwischen geänderten Eingaben. run bekommt die Anfragenummer für den letzten, abschließenden Aufruf.
   */
  async function send(what: string, run: (requestId: string) => Promise<{ message: string }>): Promise<{ message: string }> {
    const content = `${what} ${JSON.stringify(now.current)}`;
    let kept = false;
    try {
      const before = attempt.current;
      if (before) {
        const r = await apiDirect<{ state: 'done' | 'running' | 'unknown'; message: string | null }>(`/requests/${before.id}`, { timeout: 25_000 });
        if (r.state === 'running') throw new ApiError('Ihr erster Versuch wird noch bearbeitet – bitte gleich noch einmal senden.', 409);
        if (r.state === 'done') {
          const text = r.message ?? 'Angekommen';
          return { message: before.body.content === content ? text : `${text} – angekommen ist Ihr erster Versuch. Was Sie danach geändert haben, ist nicht dabei: bitte unten am Eintrag prüfen.` };
        }
      }
      attempt.current = { id: before?.id ?? newRequestId(), body: { content } };
      kept = await keep();
      return await run(attempt.current.id);
    } catch (err) {
      const status = (err as ApiError).status;
      if (isUnreachable(err)) {
        kept ||= await keep();
        throw new ApiError(`Keine Verbindung.${kept ? ' Ihre Eingaben bleiben auf diesem Gerät.' : ''} Bitte noch einmal senden, sobald wieder Netz da ist – doppelt kommt dabei nichts an.`, 0);
      }
      // abgelehnt: der Server hat nichts gespeichert
      if (status >= 400 && status < 500 && !(err as ApiError).message.startsWith('Ihr erster Versuch')) attempt.current = undefined;
      throw err;
    }
  }

  /** Verwerfen: erst löschen, dann schließen – sonst wäre es nach sofortigem Neuladen wieder da */
  const discard = async () => {
    await draftDelete(key);
    setForm(null);
  };

  return { form, setForm, open, close: () => setForm(null), discard, loaded, restored: form ? restored : null, send };
}

/** Hinweis über dem Formular, dass frühere Eingaben wieder da sind */
export function RestoredNote({ at, onDiscard }: { at: string | null; onDiscard: () => void }) {
  if (!at) return null;
  return (
    <p className="banner ok" role="status">
      Nicht gesendete Eingaben vom {atFmt.format(new Date(at))} wiederhergestellt.{' '}
      <button type="button" className="link-btn" onClick={onDiscard}>
        Verwerfen
      </button>
    </p>
  );
}

/** Belege fotografieren oder auswählen – ein weiteres Foto kommt dazu, statt das erste zu ersetzen */
export function FilePick({ label, note, files, onChange }: { label: string; note?: string; files: Picked[]; onChange: (files: Picked[]) => void }) {
  return (
    <div className="file-pick">
      <label className="btn">
        <Camera size={18} aria-hidden /> {label}
        <input
          type="file"
          accept="image/*,application/pdf"
          multiple
          onChange={(e) => {
            const added = Array.from(e.target.files ?? []).map((file) => ({ id: newRequestId(), file }));
            e.target.value = '';
            if (added.length) onChange([...files, ...added]);
          }}
        />
      </label>
      {note && <span className="muted">{note}</span>}
      {files.length > 0 && (
        <ul>
          {files.map((f) => (
            <li key={f.id}>
              <span>{f.file.name}</span>
              <button type="button" className="icon-btn" aria-label={`${f.file.name} entfernen`} onClick={() => onChange(files.filter((x) => x.id !== f.id))}>
                <X size={16} aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
