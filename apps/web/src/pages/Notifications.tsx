import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FormEvent, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, ApiError } from '../api';
import { PageHead } from '../components/PageHead';

/** Benachrichtigungen des Benutzers und wie er sie bekommen möchte (App, E-Mail oder beides). */
interface Item {
  id: number;
  title: string;
  body: string | null;
  url: string | null;
  readAt: string | null;
  emailState: 'none' | 'pending' | 'sent' | 'failed' | 'skipped';
  createdAt: string;
}
interface Settings {
  channel: 'app' | 'email' | 'both';
  email: string;
  login: string;
  mailConfigured: boolean;
}

const CHANNELS: { value: Settings['channel']; label: string; hint: string }[] = [
  { value: 'app', label: 'In der App', hint: 'Glocke mit Zähler, keine E-Mails' },
  { value: 'email', label: 'Per E-Mail', hint: 'In der App nur als Verlauf, ohne Zähler' },
  { value: 'both', label: 'In der App und per E-Mail', hint: 'Für alles, was man nicht verpassen darf' },
];

const when = new Intl.DateTimeFormat('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

export function Notifications() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const list = useQuery({ queryKey: ['notifications', 'list'], queryFn: () => api<{ items: Item[]; unread: number }>('/notifications?limit=100') });
  const settings = useQuery({ queryKey: ['notifications', 'settings'], queryFn: () => api<Settings>('/notifications/settings') });
  const [form, setForm] = useState<{ channel: Settings['channel']; email: string } | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    if (settings.data && !form) setForm({ channel: settings.data.channel, email: settings.data.email });
  }, [settings.data, form]);
  const refresh = () => qc.invalidateQueries({ queryKey: ['notifications'] });

  const save = useMutation({
    mutationFn: (f: NonNullable<typeof form>) => api<Settings>('/notifications/settings', { method: 'PUT', body: f }),
    onSuccess: (s) => {
      qc.setQueryData(['notifications', 'settings'], s);
      setMsg({ ok: true, text: 'Gespeichert' });
    },
    onError: (e) => setMsg({ ok: false, text: (e as ApiError).fields?.email ?? (e as Error).message }),
  });
  const readAll = useMutation({ mutationFn: () => api('/notifications/read-all', { method: 'POST', body: {} }), onSuccess: refresh });

  async function open(n: Item) {
    if (!n.readAt) {
      await api(`/notifications/${n.id}/read`, { method: 'POST', body: {} }).catch(() => undefined);
      refresh();
    }
    if (n.url) navigate(n.url);
  }

  const dirty = form && settings.data && (form.channel !== settings.data.channel || form.email !== settings.data.email);
  const wantsMail = form && form.channel !== 'app';

  return (
    <div className="page notices">
      <PageHead icon="bell" app="Kraken" title="Benachrichtigungen" sub={list.data?.unread ? `${list.data.unread} ungelesen` : 'Alles gelesen'}>
        {(list.data?.unread ?? 0) > 0 && (
          <button type="button" className="btn" onClick={() => readAll.mutate()} disabled={readAll.isPending}>
            Alle als gelesen markieren
          </button>
        )}
      </PageHead>

      {form && settings.data && (
        <form
          className="notice-settings"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            setMsg(null);
            save.mutate(form);
          }}
        >
          <fieldset>
            <legend>Wie möchten Sie benachrichtigt werden?</legend>
            <div className="channel-options">
              {CHANNELS.map((c) => (
                <label key={c.value} className={`channel${form.channel === c.value ? ' is-on' : ''}`}>
                  <input type="radio" name="channel" value={c.value} checked={form.channel === c.value} onChange={() => setForm({ ...form, channel: c.value })} />
                  <span>
                    <strong>{c.label}</strong>
                    <small>{c.hint}</small>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          {wantsMail && (
            <label className="notice-email">
              <span>
                E-Mail-Adresse <span className="muted">(leer = {settings.data.login})</span>
              </span>
              <input type="email" value={form.email} maxLength={200} placeholder={settings.data.login} onChange={(e) => setForm({ ...form, email: e.target.value })} />
            </label>
          )}
          {wantsMail && !settings.data.mailConfigured && (
            <p className="banner">Der E-Mail-Versand ist noch nicht eingerichtet. Bis dahin erscheinen alle Benachrichtigungen hier in der App.</p>
          )}
          <div className="notice-save">
            <button type="submit" className="btn primary" disabled={!dirty || save.isPending}>
              Speichern
            </button>
            {msg && (
              <span className={msg.ok ? 'ok-text' : 'error-text'} role={msg.ok ? 'status' : 'alert'}>
                {msg.text}
              </span>
            )}
          </div>
        </form>
      )}

      {list.data && !list.data.items.length && <p className="empty">Noch keine Benachrichtigungen. Hier erscheinen z. B. Urlaubsanträge und Entscheidungen.</p>}
      <ul className="notice-list">
        {list.data?.items.map((n) => (
          <li key={n.id}>
            <button type="button" className={`notice${n.readAt ? '' : ' is-unread'}`} onClick={() => open(n)}>
              <span className="notice-head">
                <strong>{n.title}</strong>
                <time dateTime={n.createdAt}>{when.format(new Date(n.createdAt))}</time>
              </span>
              {n.body && <span className="notice-body">{n.body}</span>}
              {n.emailState === 'sent' && <small className="muted">per E-Mail gesendet</small>}
              {n.emailState === 'failed' && <small className="error-text">E-Mail konnte nicht zugestellt werden</small>}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
