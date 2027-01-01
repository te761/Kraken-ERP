import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import { PageHead } from '../components/PageHead';

/** Systemstatus für Administratoren: Version, Datenbank, Sicherungen, Hinweise zur Einrichtung. */
interface Status {
  version: string;
  node: string;
  uptimeSeconds: number;
  migrations: number;
  database: { size: number; version: string; tables: { name: string; size: number; rows: number }[] };
  backups: { id: number; at: string; kind: 'backup' | 'restore'; ok: boolean; sizeBytes: number | null; location: string | null; note: string | null }[];
  lastBackupAt: string | null;
  mail: {
    configured: boolean;
    pending: number;
    failed: number;
    outbox: { pending: number; failed: number };
    limits: { hour: number; day: number };
    recipients: { mode: 'any' | 'known'; domains: string[] };
    senders: { userId: number | null; name: string; login: string | null; recipientsHour: number; recipientsDay: number; pending: number; sent: number; failed: number }[];
  };
  jobs: { job: string; label: string; state: 'ok' | 'waiting' | 'late' | 'failed'; okAt: string | null }[];
  warnings: string[];
}
const JOB_STATE = { ok: 'ok', waiting: 'noch kein Lauf', late: 'bleibt aus', failed: 'fehlgeschlagen' };
const mb = (n: number) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toLocaleString('de-DE', { maximumFractionDigits: 1 })} GB` : `${(n / 1024 ** 2).toLocaleString('de-DE', { maximumFractionDigits: 1 })} MB`);
const when = (iso: string) => new Date(iso).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' });
const up = (s: number) => (s >= 86400 ? `${Math.floor(s / 86400)} Tage` : s >= 3600 ? `${Math.floor(s / 3600)} Std.` : `${Math.max(1, Math.floor(s / 60))} Min.`);

export function SystemStatus() {
  const q = useQuery({ queryKey: ['system-status'], queryFn: () => api<Status>('/system/status'), refetchInterval: 60_000 });
  const d = q.data;
  return (
    <div className="page sysstat">
      <PageHead icon="settings" app="Einstellungen" title="System" />
      {q.isError && <p className="banner error">{(q.error as Error).message}</p>}
      {d && (
        <>
          {d.warnings.length > 0 ? (
            <section className="card payprev-warn" aria-label="Hinweise">
              <h2>Hinweise ({d.warnings.length})</h2>
              <ul>{d.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
            </section>
          ) : (
            <p className="banner ok">Alles in Ordnung: aktuelle Sicherung vorhanden, Aufgaben laufen, Einrichtung vollständig.</p>
          )}
          <dl className="payprev-totals">
            <div><dt>Version</dt><dd>{d.version}</dd></div>
            <div><dt>Datenbank-Migrationen</dt><dd>{d.migrations}</dd></div>
            <div><dt>Datenbankgröße</dt><dd>{mb(d.database.size)}</dd></div>
            <div><dt>Läuft seit</dt><dd>{up(d.uptimeSeconds)}</dd></div>
            <div><dt>Letzte Sicherung</dt><dd>{d.lastBackupAt ? when(d.lastBackupAt) : 'noch keine'}</dd></div>
            <div><dt>Benachrichtigungen wartend / fehlgeschlagen</dt><dd>{d.mail.pending} / {d.mail.failed}</dd></div>
            <div><dt>Belegmails wartend / fehlgeschlagen</dt><dd>{d.mail.outbox.pending} / {d.mail.outbox.failed}</dd></div>
          </dl>
          <h2 className="perf-h">E-Mail-Versand je Absender (24 Stunden)</h2>
          <p className="muted">
            Grenze: {d.mail.limits.hour || 'keine'} Empfänger je Stunde, {d.mail.limits.day || 'keine'} je 24 Stunden (MAIL_LIMIT_HOUR / MAIL_LIMIT_DAY). Freie Empfänger:{' '}
            {d.mail.recipients.mode === 'known'
              ? `nur bekannte Kontakte, Mitarbeitende und Benutzer${d.mail.recipients.domains.length ? ` sowie ${d.mail.recipients.domains.join(', ')}` : ''}`
              : 'alle (MAIL_RECIPIENTS=known schränkt ein)'}
            .
          </p>
          <div className="fleet-table-wrap" tabIndex={0} role="region" aria-label="Tabelle E-Mail-Versand je Absender (24 Stunden), seitlich verschiebbar">
            <table className="fleet-table">
              <thead>
                <tr><th>Absender</th><th className="num">Empfänger 1 Std.</th><th className="num">Empfänger 24 Std.</th><th className="num">wartend</th><th className="num">gesendet</th><th className="num">fehlgeschlagen</th></tr>
              </thead>
              <tbody>
                {d.mail.senders.map((x) => (
                  <tr key={String(x.userId)}>
                    <td>{x.name}{x.login ? <span className="muted"> · {x.login}</span> : null}</td>
                    <td className="num">{x.recipientsHour}</td>
                    <td className="num">{x.recipientsDay}</td>
                    <td className="num">{x.pending}</td>
                    <td className="num">{x.sent}</td>
                    <td className="num">{x.failed}</td>
                  </tr>
                ))}
                {d.mail.senders.length === 0 && <tr><td colSpan={6} className="muted">In den letzten 24 Stunden keine Belegmails.</td></tr>}
              </tbody>
            </table>
          </div>
          <h2 className="perf-h">Regelmäßige Aufgaben</h2>
          <p className="muted">Laufen alle 15 Minuten oder einmal am Tag, Erinnerungen ab 6 Uhr. Bleibt eine länger als einen Tag aus oder schlägt fehl, bekommen die Administratoren eine Nachricht.</p>
          <div className="fleet-table-wrap" tabIndex={0} role="region" aria-label="Tabelle Regelmäßige Aufgaben, seitlich verschiebbar">
            <table className="fleet-table" aria-label="Regelmäßige Aufgaben">
              <thead>
                <tr><th>Aufgabe</th><th>Zuletzt gelaufen</th><th>Stand</th></tr>
              </thead>
              <tbody>
                {d.jobs.map((j) => (
                  <tr key={j.job}>
                    <td>{j.label}</td>
                    <td>{j.okAt ? when(j.okAt) : '–'}</td>
                    <td>{j.state === 'late' || j.state === 'failed' ? <span className="fleet-badge overdue">{JOB_STATE[j.state]}</span> : JOB_STATE[j.state]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <h2 className="perf-h">Sicherungen und Wiederherstellungen</h2>
          <div className="fleet-table-wrap" tabIndex={0} role="region" aria-label="Tabelle Sicherungen und Wiederherstellungen, seitlich verschiebbar">
            <table className="fleet-table">
              <thead>
                <tr><th>Zeitpunkt</th><th>Art</th><th>Ergebnis</th><th className="num">Größe</th><th>Ablage und Hinweis</th></tr>
              </thead>
              <tbody>
                {d.backups.map((b) => (
                  <tr key={b.id}>
                    <td>{when(b.at)}</td>
                    <td>{b.kind === 'backup' ? 'Sicherung' : 'Wiederherstellung'}</td>
                    <td>{b.ok ? 'ok' : 'fehlgeschlagen'}</td>
                    <td className="num">{b.sizeBytes ? mb(b.sizeBytes) : '–'}</td>
                    <td>{[b.location, b.note].filter(Boolean).join(' · ')}</td>
                  </tr>
                ))}
                {d.backups.length === 0 && <tr><td colSpan={5} className="muted">Noch keine Sicherung gemeldet. <code>scripts/backup.sh</code> täglich einplanen (siehe README, Betrieb).</td></tr>}
              </tbody>
            </table>
          </div>
          <h2 className="perf-h">Größte Tabellen</h2>
          <div className="fleet-table-wrap" tabIndex={0} role="region" aria-label="Tabelle Größte Tabellen, seitlich verschiebbar">
            <table className="fleet-table">
              <thead><tr><th>Tabelle</th><th className="num">Größe</th><th className="num">Zeilen (geschätzt)</th></tr></thead>
              <tbody>
                {d.database.tables.map((t) => (
                  <tr key={t.name}><td>{t.name}</td><td className="num">{mb(t.size)}</td><td className="num">{Math.max(0, t.rows).toLocaleString('de-DE')}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted">{d.database.version} · Node {d.node}</p>
        </>
      )}
    </div>
  );
}
