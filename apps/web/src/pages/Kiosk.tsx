import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { formatMinutes } from '../format';

/**
 * Stempel-Kiosk (Tablet oder Bildschirm am Eingang) für RFID-Ausweise.
 * Jeder Leser, der die Ausweisnummer wie eine Tastatur eintippt und mit Enter abschließt, funktioniert ohne Treiber.
 * Angemeldet wird das Gerät einmal mit dem API-Schlüssel eines Benutzers mit der Rolle „Zeiterfassung (Terminal)“.
 * Ohne Netz werden Buchungen mit Uhrzeit im Gerät gemerkt und später in der richtigen Reihenfolge übertragen.
 */
const KEY = 'erp.kiosk.key';
const DEVICE = 'erp.kiosk.device';
const QUEUE = 'erp.kiosk.queue';
const REJECTED = 'erp.kiosk.rejected';

type Result =
  | { status: 'in' | 'out' | 'ignored'; name: string; firstName?: string; at: string; todayMinutes?: number; todayNetMinutes?: number; balanceMinutes?: number; autoClosedAt?: string }
  | { status: 'unknown'; badge: string }
  | { status: 'queued' }
  | { status: 'error'; message: string };
type Queued = { badge: string; at: string };
type Rejected = Queued & { error: string };

const store = {
  get: (k: string) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string | null) => {
    try {
      if (v === null) localStorage.removeItem(k);
      else localStorage.setItem(k, v);
    } catch {
      /* Speicher gesperrt – gilt dann nur bis zum Neuladen */
    }
  },
};
const readQueue = (): Queued[] => {
  try {
    return JSON.parse(store.get(QUEUE) ?? '[]');
  } catch {
    return [];
  }
};

const readRejected = (): Rejected[] => {
  try {
    return JSON.parse(store.get(REJECTED) ?? '[]');
  } catch {
    return [];
  }
};

class HttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function call<T>(key: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new HttpError(data.message ?? `Fehler ${res.status}`, res.status);
  return data as T;
}

const clockFmt = new Intl.DateTimeFormat('de-DE', { hour: '2-digit', minute: '2-digit' });
const dateFmt = new Intl.DateTimeFormat('de-DE', { weekday: 'long', day: 'numeric', month: 'long' });

export function Kiosk() {
  const [key, setKey] = useState(() => store.get(KEY));
  const [company, setCompany] = useState('');
  const [setupError, setSetupError] = useState('');
  const [now, setNow] = useState(() => new Date());
  const [result, setResult] = useState<Result | null>(null);
  const [pending, setPending] = useState(() => readQueue().length);
  const [rejected, setRejected] = useState<Rejected[]>(readRejected);
  const [settings, setSettings] = useState(false);
  const buffer = useRef('');
  const lastKey = useRef(0);
  const hideTimer = useRef<number>(undefined);
  const busy = useRef(false);
  const device = store.get(DEVICE) || 'Kiosk';

  useEffect(() => {
    const t = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(t);
  }, []);

  useEffect(() => {
    if (!key) return;
    call<{ company: string }>(key, 'GET', '/attendance/kiosk')
      .then((r) => setCompany(r.company))
      .catch((e) => {
        if (e instanceof HttpError && (e.status === 401 || e.status === 403)) {
          store.set(KEY, null);
          setKey(null);
          setSetupError('Der Schlüssel gilt nicht (mehr) oder hat nicht die Rolle „Zeiterfassung (Terminal)“.');
        }
      });
  }, [key]);

  const show = useCallback((r: Result) => {
    setResult(r);
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => setResult(null), r.status === 'unknown' || r.status === 'error' ? 6000 : 'autoClosedAt' in r && r.autoClosedAt ? 10000 : 4000);
  }, []);

  /** gemerkte Buchungen der Reihe nach übertragen; bei Netzfehler aufhören, bei abgelehnten weitermachen */
  const flush = useCallback(async () => {
    if (!key) return;
    let q = readQueue();
    while (q.length) {
      try {
        await call(key, 'POST', '/attendance/badge', { badge: q[0].badge, at: q[0].at, device });
      } catch (e) {
        if (!(e instanceof HttpError)) break;
        // Kiosk vorübergehend gebremst bzw. gesperrt (429): Buchung behalten und später erneut senden
        if (e.status === 429) break;
        // abgelehnt (z. B. Reihenfolge, falsche Uhr) – nicht ewig wiederholen, aber nicht verschweigen:
        // die Buchung bleibt mit Grund auf dem Gerät stehen, das Personal trägt sie von Hand nach
        const list = [...readRejected(), { ...q[0], error: e.message }];
        store.set(REJECTED, JSON.stringify(list));
        setRejected(list);
      }
      q = q.slice(1);
      store.set(QUEUE, JSON.stringify(q));
      setPending(q.length);
    }
  }, [key, device]);

  useEffect(() => {
    flush();
    const t = window.setInterval(flush, 60_000);
    window.addEventListener('online', flush);
    return () => {
      window.clearInterval(t);
      window.removeEventListener('online', flush);
    };
  }, [flush]);

  const book = useCallback(
    async (badge: string) => {
      if (!key || busy.current) return;
      busy.current = true;
      const at = new Date().toISOString();
      try {
        if (readQueue().length) await flush();
        if (readQueue().length) throw new TypeError('offline');
        show(await call<Result>(key, 'POST', '/attendance/badge', { badge, device }));
      } catch (e) {
        if (e instanceof HttpError && e.status === 429) {
          // gebremst/gesperrt: die Stempelung geht nicht verloren, sie wird gemerkt und später mit ihrer Uhrzeit gesendet
          const q = [...readQueue(), { badge, at }];
          store.set(QUEUE, JSON.stringify(q));
          setPending(q.length);
          show({ status: 'error', message: `${e.message}. Ihre Stempelung ist gemerkt und wird nachgesendet.` });
        } else if (e instanceof HttpError) show({ status: 'error', message: e.message });
        else {
          const q = [...readQueue(), { badge, at }];
          store.set(QUEUE, JSON.stringify(q));
          setPending(q.length);
          show({ status: 'queued' });
        }
      } finally {
        busy.current = false;
      }
    },
    [key, device, flush, show],
  );

  // Der Leser „tippt“: Zeichen sammeln, Enter bucht. Lange Pausen beginnen eine neue Nummer.
  useEffect(() => {
    if (!key || settings) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const t = Date.now();
      if (t - lastKey.current > 1500) buffer.current = '';
      lastKey.current = t;
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const badge = buffer.current.trim();
        buffer.current = '';
        if (badge.length >= 3) book(badge);
      } else if (e.key.length === 1) {
        e.preventDefault();
        buffer.current += e.key;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [key, settings, book]);

  if (!key) return <KioskSetup error={setupError} onDone={(k) => (setSetupError(''), setKey(k))} />;

  const tone = result ? (result.status === 'in' ? 'in' : result.status === 'out' ? 'out' : result.status === 'ignored' || result.status === 'queued' ? 'neutral' : 'bad') : 'idle';
  return (
    <main className={`kiosk kiosk-${tone}`} aria-live="polite">
      <header className="kiosk-top">
        <span>{company}</span>
        <span>{dateFmt.format(now)}</span>
      </header>

      <div className="kiosk-center">
        {!result && (
          <>
            <time className="kiosk-clock num" dateTime={now.toISOString()}>
              {clockFmt.format(now)}
            </time>
            <p className="kiosk-hint">Ausweis an den Leser halten</p>
          </>
        )}
        {result && <KioskResult r={result} />}
      </div>

      <footer className="kiosk-foot">
        <span>
          {pending > 0 ? `${pending} Buchung${pending === 1 ? '' : 'en'} ohne Netz gemerkt – wird übertragen` : device}
          {rejected.length > 0 && (
            <strong className="kiosk-warn" role="alert">
              {' '}
              · {rejected.length} Buchung{rejected.length === 1 ? '' : 'en'} abgelehnt – bitte dem Personal melden (Einrichtung)
            </strong>
          )}
        </span>
        {settings ? (
          <span className="kiosk-settings">
            {rejected.length > 0 && (
              <ul className="kiosk-rejected">
                {rejected.map((r, i) => (
                  <li key={i}>
                    Ausweis …{r.badge.slice(-3)}, {new Date(r.at).toLocaleString('de-DE')}: {r.error}
                  </li>
                ))}
                <li>
                  <button
                    type="button"
                    onClick={() => {
                      store.set(REJECTED, null);
                      setRejected([]);
                    }}
                  >
                    Liste geprüft – leeren
                  </button>
                </li>
              </ul>
            )}
            <button type="button" onClick={() => setSettings(false)}>
              Abbrechen
            </button>
            <button
              type="button"
              className="danger"
              onClick={() => {
                store.set(KEY, null);
                setKey(null);
                setSettings(false);
              }}
            >
              Gerät abmelden
            </button>
          </span>
        ) : (
          <button type="button" onClick={() => setSettings(true)}>
            Einrichtung
          </button>
        )}
      </footer>
    </main>
  );
}

function KioskResult({ r }: { r: Result }) {
  if (r.status === 'unknown')
    return (
      <div className="kiosk-msg">
        <h1>Ausweis unbekannt</h1>
        <p>Nummer {r.badge} ist keinem Mitarbeiter zugeordnet. Bitte im Büro melden.</p>
      </div>
    );
  if (r.status === 'error')
    return (
      <div className="kiosk-msg">
        <h1>Nicht gebucht</h1>
        <p>{r.message}</p>
      </div>
    );
  if (r.status === 'queued')
    return (
      <div className="kiosk-msg">
        <h1>Gemerkt</h1>
        <p>Kein Netz – die Buchung wird mit der richtigen Uhrzeit übertragen.</p>
      </div>
    );
  const first = r.firstName || r.name.split(' ')[0];
  const time = clockFmt.format(new Date(r.at));
  if (r.status === 'ignored')
    return (
      <div className="kiosk-msg">
        <h1>Schon gebucht</h1>
        <p>{r.name} – gerade eben um {time}.</p>
      </div>
    );
  const h = new Date(r.at).getHours();
  return (
    <div className="kiosk-msg">
      <p className="kiosk-kind">{r.status === 'in' ? 'Kommen' : 'Gehen'} {time}</p>
      <h1>{r.status === 'in' ? `${h < 11 ? 'Guten Morgen' : 'Hallo'}, ${first}` : `Schönen Feierabend, ${first}`}</h1>
      {r.status === 'in' && r.autoClosedAt && (
        <p className="kiosk-autoclosed" role="alert">
          Sie wurden heute um {clockFmt.format(new Date(r.autoClosedAt))} automatisch abgemeldet – diese Buchung ist deshalb ein neues <b>Kommen</b>. Wollten Sie gehen? Bitte gleich noch einmal stempeln und der Personalabteilung Bescheid geben.
        </p>
      )}
      {r.status === 'out' && (
        <dl className="kiosk-facts">
          <div>
            <dt>Heute</dt>
            <dd className="num">{formatMinutes(r.todayNetMinutes ?? r.todayMinutes ?? 0)} h</dd>
          </div>
        </dl>
      )}
    </div>
  );
}

function KioskSetup({ error, onDone }: { error: string; onDone: (key: string) => void }) {
  const [key, setKey] = useState('');
  const [device, setDevice] = useState(() => store.get(DEVICE) ?? '');
  const [msg, setMsg] = useState(error);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg('');
    try {
      await call(key.trim(), 'GET', '/attendance/kiosk');
      store.set(KEY, key.trim());
      store.set(DEVICE, device.trim() || null);
      onDone(key.trim());
    } catch (err) {
      setMsg(err instanceof HttpError ? 'Der Schlüssel wurde nicht angenommen. Er braucht die Rolle „Zeiterfassung (Terminal)“.' : 'Server nicht erreichbar.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="kiosk kiosk-idle">
      <form className="kiosk-setup" onSubmit={submit}>
        <h1>Stempel-Kiosk einrichten</h1>
        <p>
          Legen Sie einen Benutzer mit der Rolle „Zeiterfassung (Terminal)“ an und erzeugen Sie dort einen API-Schlüssel. Danach reicht ein RFID-Leser, der wie eine Tastatur
          tippt.
        </p>
        <label>
          API-Schlüssel
          <input value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" spellCheck={false} required autoFocus />
        </label>
        <label>
          Name des Geräts
          <input value={device} onChange={(e) => setDevice(e.target.value)} placeholder="z. B. Eingang Halle" maxLength={100} />
        </label>
        {msg && (
          <p className="kiosk-error" role="alert">
            {msg}
          </p>
        )}
        <button type="submit" className="btn primary" disabled={busy || !key.trim()}>
          {busy ? 'Prüft …' : 'Kiosk starten'}
        </button>
      </form>
    </main>
  );
}
