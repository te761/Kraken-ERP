import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FormEvent, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, download } from '../api';
import { PageHead } from '../components/PageHead';
import { formatDate, formatDateTime } from '../format';

/**
 * Datenschutz (Recht „privacy.manage“): Person suchen → Auskunft herunterladen (ZIP) oder anonymisieren;
 * Löschvorschläge nach Ablauf der Aufbewahrungsfristen; Protokoll. Logik: apps/api/src/privacy, Migration 0168.
 */
type Model = 'partner' | 'employee' | 'lead' | 'ticket';
interface Hit {
  model: Model;
  id: number;
  label: string;
  modelLabel: string;
  info: string;
  anonymizedAt: string | null;
}
interface Subject extends Hit {
  ref: string;
  retention: { until: string; reason: string; running: boolean } | null;
  open: string | null;
  counts: { title: string; count: number }[];
  files: number;
  archive: number;
  userId: number | null;
}
interface Due {
  model: Model;
  id: number;
  label: string;
  modelLabel: string;
  until: string | null;
  reason: string | null;
}
interface LogEntry {
  id: number;
  action: 'export' | 'anonymize';
  model: string | null;
  recordId: number | null;
  label: string;
  reason: string | null;
  details: string | null;
  at: string;
  userName: string | null;
}
interface Result {
  model: Model;
  id: number;
  ok: boolean;
  message: string;
}

type Tab = 'person' | 'due' | 'log';

export function Privacy() {
  const [params, setParams] = useSearchParams();
  const model = params.get('model') as Model | null;
  const id = Number(params.get('id')) || null;
  const [tab, setTab] = useState<Tab>(params.get('tab') === 'due' ? 'due' : params.get('tab') === 'log' ? 'log' : 'person');
  const due = useQuery({ queryKey: ['privacy', 'due'], queryFn: () => api<{ items: Due[] }>('/privacy/due') });
  const dueN = due.data?.items.length ?? 0;

  const show = (t: Tab) => {
    setTab(t);
    const next = new URLSearchParams(params);
    if (t === 'person') next.delete('tab');
    else next.set('tab', t);
    setParams(next, { replace: true });
  };
  const select = (h: { model: Model; id: number }) => {
    setTab('person');
    setParams({ model: h.model, id: String(h.id) });
  };

  return (
    <div className="page privacy">
      <PageHead icon="shield" app="Einstellungen" crumbs={[{ label: 'Einstellungen' }, { label: 'Datenschutz' }]} title="Datenschutz" sub="Auskunft, Anonymisieren und Löschfristen (DSGVO)" />
      <div className="bank-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'person'} className={tab === 'person' ? 'on' : ''} onClick={() => show('person')}>
          Person
        </button>
        <button type="button" role="tab" aria-selected={tab === 'due'} className={tab === 'due' ? 'on' : ''} onClick={() => show('due')}>
          Löschvorschläge{dueN ? <span className="tab-count">{dueN}</span> : null}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'log'} className={tab === 'log' ? 'on' : ''} onClick={() => show('log')}>
          Protokoll
        </button>
      </div>
      {tab === 'person' && (
        <div className="privacy-person">
          <SearchCard onSelect={select} selected={model && id ? `${model}:${id}` : null} />
          {model && id ? <SubjectCard key={`${model}:${id}`} model={model} id={id} /> : <Hint />}
        </div>
      )}
      {tab === 'due' && <DueList items={due.data?.items} error={due.error as Error | null} onSelect={select} />}
      {tab === 'log' && <Log />}
    </div>
  );
}

function Hint() {
  return (
    <section className="security-card privacy-hint">
      <h2>So geht es</h2>
      <ol className="privacy-steps">
        <li>
          Person suchen – nach Name, Nummer oder E-Mail-Adresse. Gefunden werden Kontakte, Mitarbeiter sowie Leads und Tickets ohne Kontakt.
        </li>
        <li>
          <strong>Auskunft</strong> (Art. 15 DSGVO): eine ZIP-Datei mit allen gespeicherten Daten zum Lesen (HTML), maschinenlesbar (JSON) und den Dateien.
          Innerhalb eines Monats beantworten.
        </li>
        <li>
          <strong>Anonymisieren</strong> (Art. 17 DSGVO): Name, Anschrift, Kontaktdaten, Bankverbindungen, Notizen und Dateien der Person werden gelöscht.
          Rechnungen, Buchungen und Belege bleiben, solange die Aufbewahrungsfrist läuft – Aufträge und Bestellungen werden vorher als PDF archiviert.
        </li>
      </ol>
      <p className="muted">
        Fristen und Hinweise für die Auskunft stehen am Unternehmen unter „Datenschutz“. Jeder Vorgang steht im Protokoll – ohne Namen.
      </p>
    </section>
  );
}

function SearchCard({ onSelect, selected }: { onSelect: (h: Hit) => void; selected: string | null }) {
  const [q, setQ] = useState('');
  const [term, setTerm] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setTerm(q.trim()), 300);
    return () => clearTimeout(t);
  }, [q]);
  const hits = useQuery({
    queryKey: ['privacy', 'search', term],
    queryFn: () => api<{ items: Hit[] }>(`/privacy/search?q=${encodeURIComponent(term)}`),
    enabled: term.length >= 2,
  });
  return (
    <section className="security-card privacy-search">
      <h2>Person suchen</h2>
      <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Name, Nummer oder E-Mail-Adresse" aria-label="Person suchen" autoFocus />
      {hits.error && <p className="form-error">{(hits.error as Error).message}</p>}
      {term.length >= 2 && hits.data && !hits.data.items.length && <p className="muted">Niemand gefunden.</p>}
      {!!hits.data?.items.length && term.length >= 2 && (
        <ul className="privacy-hits">
          {hits.data.items.map((h) => (
            <li key={`${h.model}:${h.id}`}>
              <button type="button" className={selected === `${h.model}:${h.id}` ? 'on' : ''} onClick={() => onSelect(h)}>
                <span className="privacy-hit-name">
                  {h.label}
                  {h.anonymizedAt && <span className="badge">anonymisiert</span>}
                </span>
                <span className="muted">
                  {h.modelLabel}
                  {h.info ? ` · ${h.info}` : ''}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function SubjectCard({ model, id }: { model: Model; id: number }) {
  const qc = useQueryClient();
  const s = useQuery({ queryKey: ['privacy', 'subject', model, id], queryFn: () => api<Subject>(`/privacy/subject/${model}/${id}`) });
  const [exportReason, setExportReason] = useState('');
  const [reason, setReason] = useState('');
  const [despite, setDespite] = useState(false);
  const [busy, setBusy] = useState<'export' | 'anonymize' | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  if (s.error) return <p className="banner error">{(s.error as Error).message}</p>;
  if (!s.data) return <section className="security-card">Lädt …</section>;
  const d = s.data;
  const needsDespite = !!d.retention?.running;

  const doExport = async () => {
    setBusy('export');
    setMsg(null);
    try {
      await download('/privacy/export', { model, id, reason: exportReason.trim() || undefined });
      setMsg({ ok: true, text: 'Auskunft heruntergeladen – bitte sicher übermitteln (z. B. verschlüsselt oder per Post auf Datenträger).' });
      qc.invalidateQueries({ queryKey: ['privacy', 'log'] });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  };
  const doAnonymize = async (e: FormEvent) => {
    e.preventDefault();
    if (!window.confirm(`${d.label} jetzt anonymisieren? Das lässt sich nicht rückgängig machen.`)) return;
    setBusy('anonymize');
    setMsg(null);
    try {
      const r = await api<{ results: Result[] }>('/privacy/anonymize', { method: 'POST', body: { items: [{ model, id }], reason: reason.trim(), despiteRetention: despite } });
      setMsg({ ok: true, text: r.results[0].message });
      setReason('');
      qc.invalidateQueries({ queryKey: ['privacy'] });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="security-card privacy-subject">
      <header className="privacy-subject-head">
        <div>
          <h2>{d.label}</h2>
          <p className="muted">
            {d.modelLabel}
            {d.info ? ` · ${d.info}` : ''}
          </p>
        </div>
        <Link className="btn small" to={`/m/${model}/${id}`}>
          {d.modelLabel} öffnen
        </Link>
      </header>
      {msg && (
        <p className={`banner${msg.ok ? ' ok' : ' error'}`} role={msg.ok ? 'status' : 'alert'}>
          {msg.text}
        </p>
      )}
      <dl className="privacy-facts">
        <dt>Aufbewahrung</dt>
        <dd>
          {d.retention ? (
            <>
              {d.retention.running ? 'bis ' : 'abgelaufen am '}
              <strong>{formatDate(d.retention.until)}</strong> <span className="muted">({d.retention.reason})</span>
            </>
          ) : (
            <span className="muted">keine Belege mit Aufbewahrungspflicht</span>
          )}
        </dd>
        <dt>Offene Vorgänge</dt>
        <dd>{d.anonymizedAt ? '—' : d.open ? <span className="privacy-open">{d.open}</span> : <span className="muted">keine</span>}</dd>
        {d.anonymizedAt && (
          <>
            <dt>Anonymisiert</dt>
            <dd>{formatDateTime(d.anonymizedAt)}</dd>
          </>
        )}
        <dt>Daten zur Person</dt>
        <dd>
          {d.counts.length || d.files ? (
            <ul className="privacy-counts">
              {d.counts.map((c) => (
                <li key={c.title}>
                  {c.title} <span className="muted">{c.count}</span>
                </li>
              ))}
              {d.files > 0 && (
                <li>
                  Dateien an der Person <span className="muted">{d.files}</span>
                </li>
              )}
            </ul>
          ) : (
            <span className="muted">nur die Stammdaten</span>
          )}
        </dd>
      </dl>

      <div className="privacy-block">
        <h3>Auskunft (Art. 15 DSGVO)</h3>
        <div className="privacy-row">
          <input value={exportReason} onChange={(e) => setExportReason(e.target.value)} placeholder="Anlass, z. B. Anfrage per E-Mail vom 02.12. (für das Protokoll)" maxLength={500} aria-label="Anlass der Auskunft" />
          <button type="button" className="btn primary" onClick={doExport} disabled={busy !== null}>
            {busy === 'export' ? 'Wird erstellt …' : 'Auskunft herunterladen'}
          </button>
        </div>
      </div>

      {!d.anonymizedAt && (
        <form className="privacy-block" onSubmit={doAnonymize}>
          <h3>Anonymisieren (Art. 17 DSGVO)</h3>
          <p className="muted">
            {model === 'partner' && 'Name, Anschrift, Kontaktdaten, Bankverbindungen, Notizen und Dateien des Kontakts sowie Leads und Tickets mit derselben E-Mail-Adresse. '}
            {model === 'employee' && 'Name, Kontakt- und Privatdaten, Notizen, Dateien und die Vorsorgekartei. '}
            {model === 'employee' && d.userId && 'Das Benutzerkonto wird gesperrt und anonymisiert. '}
            {(model === 'lead' || model === 'ticket') && 'Kontaktdaten, Beschreibung, Notizen und Dateien. '}
            Rechnungen, Buchungen und Belege bleiben unverändert.
            {d.archive > 0 && ` ${d.archive} ${d.archive === 1 ? 'Beleg wird' : 'Belege werden'} vorher mit Anschrift als PDF archiviert.`}
          </p>
          {d.open ? (
            <p className="banner warn">Erst möglich, wenn nichts mehr offen ist: {d.open}</p>
          ) : (
            <>
              <label className="stack">
                <span>Grund (steht im Protokoll)</span>
                <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="z. B. Löschantrag vom 01.12., Frist abgelaufen" required minLength={3} maxLength={500} />
              </label>
              {needsDespite && (
                <label className="privacy-despite">
                  <input type="checkbox" checked={despite} onChange={(e) => setDespite(e.target.checked)} />
                  <span>
                    Trotz Aufbewahrungsfrist bis {formatDate(d.retention!.until)} anonymisieren – die Belege selbst bleiben bis dahin unverändert (Art. 17 Abs. 3 lit. b DSGVO)
                  </span>
                </label>
              )}
              <div>
                <button type="submit" className="btn danger" disabled={busy !== null || reason.trim().length < 3 || (needsDespite && !despite)}>
                  {busy === 'anonymize' ? 'Wird anonymisiert …' : 'Anonymisieren'}
                </button>
              </div>
            </>
          )}
        </form>
      )}
    </section>
  );
}

function DueList({ items, error, onSelect }: { items?: Due[]; error: Error | null; onSelect: (d: Due) => void }) {
  const qc = useQueryClient();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [reason, setReason] = useState('Aufbewahrungsfrist abgelaufen');
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Result[] | null>(null);
  const [err, setErr] = useState('');
  if (error) return <p className="banner error">{error.message}</p>;
  if (!items) return <p className="muted">Lädt …</p>;
  const key = (d: { model: string; id: number }) => `${d.model}:${d.id}`;
  const all = items.length > 0 && items.every((d) => picked.has(key(d)));
  const toggle = (k: string) => {
    const next = new Set(picked);
    if (next.has(k)) next.delete(k);
    else next.add(k);
    setPicked(next);
  };
  const run = async () => {
    const chosen = items.filter((d) => picked.has(key(d))).map((d) => ({ model: d.model, id: d.id }));
    if (!window.confirm(`${chosen.length} ${chosen.length === 1 ? 'Person' : 'Personen'} anonymisieren? Das lässt sich nicht rückgängig machen.`)) return;
    setBusy(true);
    setErr('');
    try {
      const all: Result[] = [];
      for (let i = 0; i < chosen.length; i += 200) {
        const r = await api<{ results: Result[] }>('/privacy/anonymize', { method: 'POST', body: { items: chosen.slice(i, i + 200), reason: reason.trim() } });
        all.push(...r.results);
      }
      setResults(all);
      setPicked(new Set());
      qc.invalidateQueries({ queryKey: ['privacy'] });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const failed = results?.filter((r) => !r.ok) ?? [];

  return (
    <div className="privacy-due">
      <p className="muted">
        Ehemalige Mitarbeiter, Personen ohne Geschäft und Anfragen, deren Aufbewahrungsfristen abgelaufen sind und bei denen nichts mehr offen ist. Kraken meldet
        sie einmal im Monat.
      </p>
      {results && (
        <p className={`banner${failed.length ? ' warn' : ' ok'}`} role="status">
          {results.length - failed.length} anonymisiert
          {failed.length > 0 && ` – ${failed.length} nicht: ${failed.map((f) => f.message).join('; ')}`}
        </p>
      )}
      {err && <p className="banner error">{err}</p>}
      {!items.length ? (
        <div className="empty">Nichts fällig.</div>
      ) : (
        <>
          <div className="cost-table-wrap">
            <table className="grid cost-table privacy-table">
              <thead>
                <tr>
                  <th className="plain">
                    <input type="checkbox" checked={all} onChange={() => setPicked(all ? new Set() : new Set(items.map(key)))} aria-label="Alle auswählen" />
                  </th>
                  <th className="plain">Art</th>
                  <th className="plain">Bezeichnung</th>
                  <th className="plain">Frist abgelaufen</th>
                  <th className="plain">Grund</th>
                </tr>
              </thead>
              <tbody>
                {items.map((d) => (
                  <tr key={key(d)}>
                    <td>
                      <input type="checkbox" checked={picked.has(key(d))} onChange={() => toggle(key(d))} aria-label={`${d.label} auswählen`} />
                    </td>
                    <td>{d.modelLabel}</td>
                    <td>
                      <button type="button" className="link-btn" onClick={() => onSelect(d)}>
                        {d.label || `#${d.id}`}
                      </button>
                    </td>
                    <td>{d.until ? formatDate(d.until) : '—'}</td>
                    <td className="muted">{d.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="privacy-row privacy-bulk">
            <input value={reason} onChange={(e) => setReason(e.target.value)} aria-label="Grund" maxLength={500} />
            <button type="button" className="btn danger" disabled={busy || !picked.size || reason.trim().length < 3} onClick={run}>
              {busy ? 'Wird anonymisiert …' : `Ausgewählte anonymisieren (${picked.size})`}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function Log() {
  const log = useQuery({ queryKey: ['privacy', 'log'], queryFn: () => api<{ items: LogEntry[] }>('/privacy/log') });
  if (log.error) return <p className="banner error">{(log.error as Error).message}</p>;
  if (!log.data) return <p className="muted">Lädt …</p>;
  if (!log.data.items.length) return <div className="empty">Noch keine Auskunft und nichts anonymisiert.</div>;
  return (
    <div className="cost-table-wrap">
      <table className="grid cost-table privacy-table">
        <thead>
          <tr>
            <th className="plain">Zeit</th>
            <th className="plain">Vorgang</th>
            <th className="plain">Person</th>
            <th className="plain">Anlass</th>
            <th className="plain">Umfang</th>
            <th className="plain">Benutzer</th>
          </tr>
        </thead>
        <tbody>
          {log.data.items.map((l) => (
            <tr key={l.id}>
              <td>{formatDateTime(l.at)}</td>
              <td>
                <span className={`pill ${l.action === 'anonymize' ? 'tone-danger' : 'tone-info'}`}>{l.action === 'anonymize' ? 'Anonymisiert' : 'Auskunft'}</span>
              </td>
              <td>{l.model && l.recordId ? <Link to={`/einstellungen/datenschutz?model=${l.model}&id=${l.recordId}`}>{l.label}</Link> : l.label}</td>
              <td>{l.reason}</td>
              <td className="muted">{l.details}</td>
              <td>{l.userName}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
