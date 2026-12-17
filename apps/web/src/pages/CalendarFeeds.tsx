/**
 * Kalender-Abos (ICS): eigene Termine („Mein Kalender“) und abonnierte Kalender-Ansichten in Outlook, Google, Apple oder
 * Thunderbird einbinden. Adresse kopieren, in der Kalender-App öffnen (webcal://), Vorschau, neue Adresse, löschen.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { PageHead } from '../components/PageHead';
import { Feed, feedUrls } from '../components/SubscribeCalendar';

export interface FeedSource {
  key: string;
  label: string;
  preset: boolean;
  unavailable: string | null;
}

interface FeedsData {
  allowed: boolean;
  max: number;
  sources: FeedSource[];
  feeds: Feed[];
}

interface Preview {
  total: number;
  upcoming: number;
  events: { summary: string; start: string; end: string | null; allDay: boolean; location: string | null; status: string | null }[];
}

const stamp = new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const day = new Intl.DateTimeFormat('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric' });
const time = new Intl.DateTimeFormat('de-DE', { hour: '2-digit', minute: '2-digit' });

export function CalendarFeeds() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['calendar-feeds'], queryFn: () => api<FeedsData>('/calendar/feeds') });
  const [notice, setNotice] = useState('');
  const d = q.data;
  const refresh = () => qc.invalidateQueries({ queryKey: ['calendar-feeds'] });
  const personal = d?.feeds.filter((f) => f.kind === 'personal') ?? [];
  const views = d?.feeds.filter((f) => f.kind === 'view') ?? [];

  return (
    <div className="page calendar-feeds">
      <PageHead icon="calendar" app="Kraken" title="Kalender-Abos" sub="Termine in Outlook, Google oder auf dem Handy" />
      {q.error && <p className="banner error">{(q.error as Error).message}</p>}
      {notice && (
        <p className="banner ok" role="status">
          {notice}
        </p>
      )}
      {d && !d.allowed && (
        <p className="banner warn">Kalender-Abos sind in Ihrem Unternehmen ausgeschaltet – bestehende Abos liefern keine Termine. Fragen Sie die Verwaltung.</p>
      )}
      {d && (
        <div className="feeds-grid">
          <div className="stack">
            {personal.map((f) => (
              <FeedCard key={f.id} feed={f} sources={d.sources} onChange={refresh} onDeleted={setNotice} />
            ))}
            {d.allowed && (personal.length === 0 || d.feeds.length < d.max) && (
              <NewPersonal sources={d.sources} first={personal.length === 0} onCreated={refresh} />
            )}
            {views.map((f) => (
              <FeedCard key={f.id} feed={f} sources={d.sources} onChange={refresh} onDeleted={setNotice} />
            ))}
            {views.length === 0 && (
              <p className="muted">
                Weitere Kalender abonnieren, z. B. alle Einsätze eines Teams oder die Wartungstermine der Fahrzeuge: in der Kalender-Ansicht oben auf
                „Abonnieren“ klicken. Es gelten die Filter der Ansicht.
              </p>
            )}
          </div>
          <HowTo />
        </div>
      )}
    </div>
  );
}

function NewPersonal(props: { sources: FeedSource[]; first: boolean; onCreated: () => void }) {
  const [open, setOpen] = useState(props.first);
  const [picked, setPicked] = useState<Set<string>>(() => new Set(props.sources.filter((s) => s.preset && !s.unavailable).map((s) => s.key)));
  const [details, setDetails] = useState(true);
  const [name, setName] = useState('Mein Kalender');
  const create = useMutation({
    mutationFn: () => api<Feed>('/calendar/feeds', { method: 'POST', body: { kind: 'personal', name, sources: [...picked], details } }),
    onSuccess: () => {
      setOpen(false);
      props.onCreated();
    },
  });

  if (!open) {
    return (
      <div>
        <button type="button" className="btn" onClick={() => setOpen(true)}>
          Weiteres Abo „Mein Kalender“ anlegen
        </button>
      </div>
    );
  }
  return (
    <section className="security-card">
      <h2>Mein Kalender</h2>
      <p className="muted">Ihre eigenen Termine als Abo: Kraken trägt sie in Ihren Kalender ein und hält sie aktuell. Ändern lassen sie sich nur in Kraken.</p>
      <SourcePicker sources={props.sources} picked={picked} setPicked={setPicked} />
      <label className="feeds-check">
        <input type="checkbox" checked={details} onChange={(e) => setDetails(e.target.checked)} />
        <span>
          Mit Einzelheiten (Projekt, Ort, Hinweise)
          <small className="muted">Ohne: nur „Einsatz“, „Abwesend“ … – z. B. für einen privaten Kalender</small>
        </span>
      </label>
      <label className="stack">
        <span>Name im Kalender</span>
        <input value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />
      </label>
      {create.error && <p className="banner error">{(create.error as Error).message}</p>}
      <div className="feeds-actions">
        <button type="button" className="btn primary" disabled={!picked.size || !name.trim() || create.isPending} onClick={() => create.mutate()}>
          {create.isPending ? 'Bitte warten …' : 'Abo anlegen'}
        </button>
        {!props.first && (
          <button type="button" className="btn" onClick={() => setOpen(false)}>
            Abbrechen
          </button>
        )}
      </div>
    </section>
  );
}

function SourcePicker(props: { sources: FeedSource[]; picked: Set<string>; setPicked: (s: Set<string>) => void }) {
  return (
    <fieldset className="feeds-sources">
      <legend>Was soll im Kalender stehen?</legend>
      {props.sources.map((s) => (
        <label key={s.key} className={`feeds-check${s.unavailable ? ' off' : ''}`}>
          <input
            type="checkbox"
            disabled={!!s.unavailable && !props.picked.has(s.key)}
            checked={props.picked.has(s.key)}
            onChange={(e) => {
              const next = new Set(props.picked);
              if (e.target.checked) next.add(s.key);
              else next.delete(s.key);
              props.setPicked(next);
            }}
          />
          <span>
            {s.label}
            {s.unavailable && <small className="muted"> – {s.unavailable}</small>}
          </span>
        </label>
      ))}
    </fieldset>
  );
}

function FeedCard(props: { feed: Feed; sources: FeedSource[]; onChange: () => void; onDeleted: (message: string) => void }) {
  const f = props.feed;
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(() => new Set(f.sources));
  const [details, setDetails] = useState(f.details);
  const [name, setName] = useState(f.name);
  const urls = f.path ? feedUrls(f.path) : null;
  const preview = useQuery({
    queryKey: ['calendar-feed-preview', f.id, f.sources.join(','), f.details],
    queryFn: () => api<Preview>(`/calendar/feeds/${f.id}/preview`),
    enabled: showPreview,
  });

  async function run(fn: () => Promise<unknown>, done: string) {
    setError('');
    setMessage('');
    try {
      await fn();
      setMessage(done);
      props.onChange();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const sourceNames = f.sources.map((k) => props.sources.find((s) => s.key === k)?.label ?? k);

  return (
    <section className="security-card feed-card">
      <div className="feed-head">
        <h2>{f.name}</h2>
        <span className="pill tone-info">{f.kind === 'personal' ? 'Eigene Termine' : `Kalender ${f.modelLabel ?? f.model}`}</span>
        {!f.details && <span className="pill">ohne Einzelheiten</span>}
      </div>
      {f.kind === 'view' ? (
        <p className="muted">{f.filters ? `Filter: ${f.filters}` : 'Alle Einträge, die Sie sehen dürfen'}</p>
      ) : (
        !editing && <p className="muted">{sourceNames.join(' · ')}</p>
      )}

      {urls ? (
        <div className="feed-link">
          <input readOnly value={urls.url} aria-label="Adresse des Abos" onFocus={(e) => e.target.select()} />
          <button
            type="button"
            className="btn"
            onClick={() =>
              void navigator.clipboard
                ?.writeText(urls.url)
                .then(() => setMessage('Adresse kopiert – im Kalender als „Abonnement“ bzw. „Aus dem Internet“ einfügen'))
                .catch(() => setError('Kopieren ging nicht – Adresse markieren und mit Strg+C kopieren'))
            }
          >
            Kopieren
          </button>
          <a className="btn" href={urls.webcal}>
            In Kalender-App öffnen
          </a>
        </div>
      ) : (
        <p className="banner warn">Die Adresse lässt sich nicht mehr anzeigen (Schlüssel des Servers geändert) – bitte „Neue Adresse“ wählen.</p>
      )}
      <p className="muted feeds-small">
        {f.lastUsedAt ? `Zuletzt abgerufen ${stamp.format(new Date(f.lastUsedAt))}${f.lastClient ? ` von „${f.lastClient}“` : ''}` : 'Noch nie abgerufen'} · angelegt{' '}
        {stamp.format(new Date(f.createdAt))}
      </p>

      {editing && (
        <div className="stack">
          <label className="stack">
            <span>Name im Kalender</span>
            <input value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />
          </label>
          {f.kind === 'personal' && <SourcePicker sources={props.sources} picked={picked} setPicked={setPicked} />}
          <label className="feeds-check">
            <input type="checkbox" checked={details} onChange={(e) => setDetails(e.target.checked)} />
            <span>Mit Einzelheiten (Projekt, Ort, Hinweise)</span>
          </label>
          <div className="feeds-actions">
            <button
              type="button"
              className="btn primary"
              disabled={!name.trim() || (f.kind === 'personal' && !picked.size)}
              onClick={() =>
                void run(async () => {
                  await api(`/calendar/feeds/${f.id}`, { method: 'PATCH', body: { name, details, ...(f.kind === 'personal' ? { sources: [...picked] } : {}) } });
                  setEditing(false);
                }, 'Gespeichert – der Kalender übernimmt es beim nächsten Abruf')
              }
            >
              Speichern
            </button>
            <button type="button" className="btn" onClick={() => setEditing(false)}>
              Abbrechen
            </button>
          </div>
        </div>
      )}

      {message && <p className="banner ok">{message}</p>}
      {error && <p className="banner error">{error}</p>}

      <div className="feeds-actions">
        <button type="button" className="link-btn" aria-expanded={showPreview} onClick={() => setShowPreview((v) => !v)}>
          {showPreview ? 'Vorschau schließen' : 'Vorschau'}
        </button>
        {!editing && (
          <button type="button" className="link-btn" onClick={() => setEditing(true)}>
            Ändern
          </button>
        )}
        <button
          type="button"
          className="link-btn"
          title="Die bisherige Adresse gilt sofort nicht mehr – z. B. wenn sie in falsche Hände geraten ist"
          onClick={() => {
            if (!window.confirm('Neue Adresse erzeugen? Die bisherige liefert sofort keine Termine mehr – im Kalender muss die neue eingetragen werden.')) return;
            void run(() => api(`/calendar/feeds/${f.id}/renew`, { method: 'POST', body: {} }), 'Neue Adresse erzeugt – bitte im Kalender das alte Abo entfernen und das neue eintragen');
          }}
        >
          Neue Adresse
        </button>
        <button
          type="button"
          className="link-btn danger"
          onClick={() => {
            if (!window.confirm(`Abo „${f.name}“ löschen? Die Adresse liefert dann keine Termine mehr.`)) return;
            void api<{ message: string }>(`/calendar/feeds/${f.id}`, { method: 'DELETE' })
              .then((r) => {
                props.onDeleted(r.message);
                props.onChange();
              })
              .catch((e: Error) => setError(e.message));
          }}
        >
          Löschen
        </button>
      </div>

      {showPreview && (
        <div className="feed-preview">
          {preview.isLoading && <p className="muted">Lädt …</p>}
          {preview.error && <p className="banner error">{(preview.error as Error).message}</p>}
          {preview.data && (
            <>
              <p className="muted feeds-small">
                {preview.data.total} Termine im Abo (60 Tage zurück bis gut ein Jahr voraus), davon {preview.data.upcoming} ab heute
                {preview.data.upcoming > preview.data.events.length ? ` – die nächsten ${preview.data.events.length}:` : ':'}
              </p>
              {preview.data.events.length ? (
                <ul>
                  {preview.data.events.map((e, i) => (
                    <li key={i}>
                      <span className="feed-when">{when(e)}</span>
                      <span>
                        {e.summary}
                        {e.location && <small className="muted"> · {e.location}</small>}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted">Keine anstehenden Termine.</p>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}

function when(e: Preview['events'][number]) {
  if (e.allDay) {
    const from = new Date(`${e.start.slice(0, 10)}T12:00:00`);
    const to = e.end && e.end.slice(0, 10) !== e.start.slice(0, 10) ? new Date(`${e.end.slice(0, 10)}T12:00:00`) : null;
    return to ? `${day.format(from)} – ${day.format(to)}` : day.format(from);
  }
  const s = new Date(e.start);
  const en = e.end ? new Date(e.end) : null;
  const sameDay = en && s.toDateString() === en.toDateString();
  return en ? (sameDay ? `${day.format(s)}, ${time.format(s)}–${time.format(en)}` : `${day.format(s)} ${time.format(s)} – ${day.format(en)} ${time.format(en)}`) : `${day.format(s)}, ${time.format(s)}`;
}

function HowTo() {
  return (
    <section className="security-card feeds-howto">
      <h2>So binden Sie ein Abo ein</h2>
      <dl>
        <dt>Outlook (Windows, Web)</dt>
        <dd>„In Kalender-App öffnen“ oder: Kalender › Kalender hinzufügen › Aus dem Internet abonnieren › Adresse einfügen.</dd>
        <dt>Google Kalender</dt>
        <dd>
          Im Browser: Weitere Kalender (+) › Per URL › Adresse einfügen. Erscheint danach auch in der Kalender-App auf Android. Google aktualisiert nur alle paar
          Stunden.
        </dd>
        <dt>iPhone und iPad</dt>
        <dd>„In Kalender-App öffnen“ oder: Einstellungen › Kalender › Accounts › Account hinzufügen › Andere › Kalenderabo hinzufügen.</dd>
        <dt>Thunderbird</dt>
        <dd>Neuer Kalender › Im Netzwerk › Adresse einfügen.</dd>
      </dl>
      <p className="muted">
        Wer die Adresse kennt, sieht die Termine – sie ist wie ein Passwort. Nicht weitergeben; wenn sie in falsche Hände geraten ist: „Neue Adresse“. Die Termine
        liegen nach dem Abruf auch beim Anbieter des Kalenders (z. B. Microsoft oder Google).
      </p>
      <p className="muted">
        Kalender-Ansichten abonnieren: in einem Kalender (z. B. <Link to="/m/assignment?view=calendar">Einsätze</Link>) auf „Abonnieren“ klicken.
      </p>
    </section>
  );
}
