import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FormEvent, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Paperclip } from 'lucide-react';
import { api, download, fileToUpload } from '../api';
import { PageHead } from '../components/PageHead';
import { stateTone } from '../format';

/**
 * „Meine Tickets“ (mobil zuerst): Anliegen an ein internes Team melden (z. B. IT), eigene Tickets mit Antworten,
 * nachfragen. Die Teams bearbeiten die Tickets in der App „Tickets“.
 */
interface Team {
  id: number;
  name: string;
  description: string | null;
  /** „Ich kann nicht arbeiten“ (dringend) erlaubt */
  urgent: boolean;
  categories: { id: number; name: string }[];
}
interface Row {
  id: number;
  number: string;
  name: string;
  state: string;
  stage: string | null;
  team: string | null;
  createdAt: string;
  updatedAt: string;
}
interface Detail {
  id: number;
  number: string;
  name: string;
  description: string | null;
  state: string;
  stage: string | null;
  team: string | null;
  category: string | null;
  agent: string | null;
  createdAt: string;
  solvedAt: string | null;
  thread: { id: number; at: string; author: string | null; mine: boolean; text: string }[];
  files: { id: number; name: string }[];
}
type Upload = { name: string; mimeType: string; data: string };

const when = (s: string) => new Date(s).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });

function Files({ files, onChange }: { files: Upload[]; onChange: (f: Upload[]) => void }) {
  return (
    <div className="mt-files">
      <label className="btn small">
        <Paperclip size={15} aria-hidden /> Foto oder Datei anhängen
        <input
          type="file"
          multiple
          hidden
          onChange={async (e) => {
            const picked = await Promise.all([...(e.target.files ?? [])].slice(0, 5 - files.length).map(fileToUpload));
            onChange([...files, ...picked]);
            e.target.value = '';
          }}
        />
      </label>
      {files.map((f, i) => (
        <span key={i} className="mt-file">
          {f.name}
          <button type="button" className="icon-btn" aria-label={`${f.name} entfernen`} onClick={() => onChange(files.filter((_, j) => j !== i))}>
            ×
          </button>
        </span>
      ))}
    </div>
  );
}

export function MyTickets() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const q = useQuery({ queryKey: ['my-tickets'], queryFn: () => api<{ teams: Team[]; items: Row[] }>('/my-tickets') });
  const [form, setForm] = useState<{ teamId: number; categoryId: string; name: string; description: string; priority: string; files: Upload[] } | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const create = useMutation({
    mutationFn: (f: NonNullable<typeof form>) =>
      api<{ id: number; message: string }>('/my-tickets', {
        method: 'POST',
        body: { teamId: f.teamId, categoryId: f.categoryId ? Number(f.categoryId) : null, name: f.name, description: f.description, priority: f.priority, files: f.files },
      }),
    onSuccess: (r) => {
      setForm(null);
      setMessage({ kind: 'ok', text: r.message });
      void qc.invalidateQueries({ queryKey: ['my-tickets'] });
      navigate(`/tickets/${r.id}`);
    },
    onError: (e) => setMessage({ kind: 'error', text: (e as Error).message }),
  });
  const teams = q.data?.teams ?? [];
  const team = form ? teams.find((t) => t.id === form.teamId) : undefined;
  const open = (t: Team) => (setMessage(null), setForm({ teamId: t.id, categoryId: '', name: '', description: '', priority: '1', files: [] }));

  return (
    <div className="page my-tickets">
      <PageHead icon="lifebuoy" app="Tickets" title="Meine Tickets" sub="Anliegen an IT und andere Teams im Haus melden und verfolgen" crumbs={[{ label: 'Meine Tickets' }]} />
      {q.isError && <p className="banner error">{(q.error as Error).message}</p>}
      {message && <p className={`banner ${message.kind}`} role="status">{message.text}</p>}

      {!form && teams.length > 0 && (
        <section className="mt-teams" aria-label="Anliegen melden">
          <h2>Anliegen melden an …</h2>
          <ul>
            {teams.map((t) => (
              <li key={t.id}>
                <button type="button" className="mt-team" onClick={() => open(t)}>
                  <strong>{t.name}</strong>
                  {t.description && <span className="muted">{t.description}</span>}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {q.data && !teams.length && <p className="muted">Es gibt noch kein internes Team. Unter Tickets › Ticket-Teams ein Team als „intern“ markieren.</p>}

      {form && team && (
        <form
          className="leave-form card"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            create.mutate(form);
          }}
        >
          <h2>Anliegen an {team.name}</h2>
          {team.categories.length > 0 && (
            <label>
              Worum geht es?
              <select value={form.categoryId} onChange={(e) => setForm({ ...form, categoryId: e.target.value })}>
                <option value="">Bitte wählen …</option>
                {team.categories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            Kurz gesagt
            <input required minLength={3} maxLength={300} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="z. B. Drucker im Büro 2 druckt nicht" />
          </label>
          <label>
            <span>
              Beschreibung <span className="muted">(was passiert, seit wann, Fehlermeldung)</span>
            </span>
            <textarea rows={5} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
          </label>
          <label>
            Wie dringend?
            <select value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value })}>
              <option value="0">Kann warten</option>
              <option value="1">Normal</option>
              <option value="2">Behindert meine Arbeit</option>
              {team.urgent && <option value="3">Ich kann nicht arbeiten</option>}
            </select>
          </label>
          <Files files={form.files} onChange={(files) => setForm({ ...form, files })} />
          <div className="leave-form-actions">
            <button type="submit" className="btn primary" disabled={create.isPending}>
              {create.isPending ? 'Wird gesendet …' : 'Ticket senden'}
            </button>
            <button type="button" className="btn" onClick={() => setForm(null)}>
              Abbrechen
            </button>
          </div>
        </form>
      )}

      <section aria-label="Meine Tickets">
        <h2 className="mt-h">Meine Tickets</h2>
        {q.data && !q.data.items.length && <p className="muted">Noch keine Tickets.</p>}
        <ul className="mt-list">
          {q.data?.items.map((t) => (
            <li key={t.id}>
              <Link to={`/tickets/${t.id}`} className="mt-row">
                <span className="mt-row-main">
                  <small className="muted">
                    {t.number} · {t.team}
                  </small>
                  <strong>{t.name}</strong>
                </span>
                <span className={`pill tone-${stateTone(t.state)}`}>{t.stage}</span>
              </Link>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

export function MyTicket() {
  const { id } = useParams();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['my-ticket', id], queryFn: () => api<Detail>(`/my-tickets/${id}`) });
  const [text, setText] = useState('');
  const [files, setFiles] = useState<Upload[]>([]);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const send = useMutation({
    mutationFn: () => api<{ message: string }>(`/my-tickets/${id}/messages`, { method: 'POST', body: { text, files } }),
    onSuccess: (r) => {
      setText('');
      setFiles([]);
      setMessage({ kind: 'ok', text: r.message });
      void qc.invalidateQueries({ queryKey: ['my-ticket', id] });
      void qc.invalidateQueries({ queryKey: ['my-tickets'] });
    },
    onError: (e) => setMessage({ kind: 'error', text: (e as Error).message }),
  });
  const t = q.data;
  return (
    <div className="page my-tickets">
      <PageHead icon="lifebuoy" app="Tickets" title={t ? t.name : 'Ticket'} sub={t ? `${t.number} · ${t.team ?? ''}${t.category ? ` · ${t.category}` : ''}` : undefined} crumbs={[{ label: 'Meine Tickets', to: '/tickets' }, { label: t?.number ?? '…' }]} />
      {q.isError && <p className="banner error">{(q.error as Error).message}</p>}
      {message && <p className={`banner ${message.kind}`} role="status">{message.text}</p>}
      {t && (
        <>
          <p className="mt-state">
            <span className={`pill tone-${stateTone(t.state)}`}>{t.stage}</span>
            {t.agent && <span className="muted">Bearbeitet von {t.agent}</span>}
          </p>
          <ol className="mt-thread">
            <li className="mine">
              <small className="muted">Sie · {when(t.createdAt)}</small>
              <p>{t.description || t.name}</p>
              {t.files.map((f) => (
                <button key={f.id} type="button" className="btn small" onClick={() => void download(`/my-tickets/${t.id}/files/${f.id}`)}>
                  <Paperclip size={14} aria-hidden /> {f.name}
                </button>
              ))}
            </li>
            {t.thread.map((m) => (
              <li key={m.id} className={m.mine ? 'mine' : 'theirs'}>
                <small className="muted">
                  {m.mine ? 'Sie' : m.author ?? t.team} · {when(m.at)}
                </small>
                <p>{m.text}</p>
              </li>
            ))}
          </ol>
          {t.state !== 'cancelled' && (
            <form
              className="leave-form card"
              onSubmit={(e) => {
                e.preventDefault();
                send.mutate();
              }}
            >
              <label>
                {t.state === 'solved' ? 'Problem besteht weiter? Schreib, was noch nicht geht' : t.state === 'waiting' ? 'Rückmeldung an das Team' : 'Nachricht an das Team'}
                <textarea rows={3} required value={text} onChange={(e) => setText(e.target.value)} />
              </label>
              <Files files={files} onChange={setFiles} />
              <div className="leave-form-actions">
                <button type="submit" className="btn primary" disabled={send.isPending || !text.trim()}>
                  Senden
                </button>
              </div>
            </form>
          )}
        </>
      )}
    </div>
  );
}
