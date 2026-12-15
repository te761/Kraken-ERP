/**
 * Mail-Ausgang für Benachrichtigungen und Belege (nodemailer, MIT-0).
 * Belege (Rechnungen, Mahnungen) stehen mit Anhängen in `mail_outbox`; gleiche Wiederholung, nach dem letzten Versuch
 * bekommt die Person, die gesendet hat, eine Benachrichtigung.
 * Offene E-Mails stehen in `notifications` (email_state = pending) – die Datenbank weckt uns per pg_notify('kraken_mail'),
 * dazu jede Minute ein Durchlauf. Fehlgeschlagenes wird mit wachsendem Abstand wiederholt (1, 5, 15, 60, 240 Minuten),
 * danach „failed“; die Benachrichtigung bleibt dann in der App ungelesen stehen.
 *
 * Einstellungen (.env): MAIL_SMTP_HOST, MAIL_SMTP_PORT (587), MAIL_SMTP_SECURE (1 = TLS ab Verbindungsbeginn, Port 465),
 * MAIL_SMTP_USER, MAIL_SMTP_PASSWORD, MAIL_FROM („Kraken <kraken@firma.de>“), APP_URL (für Links in der E-Mail).
 */
import { Logger } from '@nestjs/common';
import nodemailer, { Transporter } from 'nodemailer';
import type { PoolClient } from 'pg';
import { pool } from '../db/client';
import { errText } from '../core/logsafe';

const log = new Logger('Mail');
const BACKOFF_MIN = [1, 5, 15, 60, 240];

export const mailSettings = () => ({
  host: process.env.MAIL_SMTP_HOST || '',
  port: Number(process.env.MAIL_SMTP_PORT || 587),
  secure: process.env.MAIL_SMTP_SECURE === '1',
  user: process.env.MAIL_SMTP_USER || '',
  password: process.env.MAIL_SMTP_PASSWORD || '',
  from: process.env.MAIL_FROM || 'Kraken <kraken@localhost>',
  appUrl: (process.env.APP_URL || '').replace(/\/$/, ''),
});

export const mailConfigured = () => !!mailSettings().host;

let transport: Transporter | null = null;
function transporter() {
  if (transport) return transport;
  const s = mailSettings();
  transport = nodemailer.createTransport({
    host: s.host,
    port: s.port,
    secure: s.secure,
    auth: s.user ? { user: s.user, pass: s.password } : undefined,
    // ohne Benutzer (z. B. Relay im Firmennetz) kein Zwang zu TLS; mit Benutzer nur verschlüsselt anmelden
    requireTLS: !!s.user && !s.secure,
    connectionTimeout: 20_000,
  });
  return transport;
}

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * Fürs Protokoll nur die Art des Fehlers (Issue #12): SMTP-Antworten nennen meist die Adresse („550 <name@firma.de>: …“),
 * und Adressen gehören nicht ins Protokoll. Der volle Text steht an der Benachrichtigung bzw. im Postausgang („Letzter Fehler“).
 */
export function mailErrorKind(err: unknown): string {
  const e = (err ?? {}) as { code?: unknown; responseCode?: unknown; command?: unknown };
  const parts = [
    typeof e.code === 'string' && /^[A-Z][A-Z0-9_]{1,30}$/.test(e.code) ? e.code : null,
    typeof e.responseCode === 'number' ? `SMTP ${e.responseCode}` : null,
    typeof e.command === 'string' && /^[A-Z][A-Z ]{1,20}$/.test(e.command) ? e.command : null,
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : 'Fehler';
}

interface Pending {
  id: number;
  title: string;
  body: string | null;
  url: string | null;
  attempts: number;
  channel: string;
  address: string | null;
  name: string;
}

/** Wie viele Tage alte, nie versuchte E-Mails nach dem Einrichten des Mailservers noch nachgeschickt werden */
export function backlogDays(env: NodeJS.ProcessEnv = process.env) {
  const n = Number(env.MAIL_BACKLOG_DAYS);
  return Number.isInteger(n) && n >= 0 && n <= 365 ? n : 7;
}

/** Ein Durchlauf: bis zu 20 offene E-Mails holen (für 10 Minuten reserviert), senden, Ergebnis eintragen. */
export async function processMailQueue(): Promise<{ sent: number; failed: number; skipped: number }> {
  const res = { sent: 0, failed: 0, skipped: 0 };
  // Ohne Mailserver bleiben die E-Mails offen: wird er später eingerichtet, gehen sie noch hinaus (in der App stehen sie ohnehin).
  // Was dann älter als MAIL_BACKLOG_DAYS ist (Standard 7), wird nicht mehr nachgeschickt – das wäre nur noch Rauschen.
  if (!mailConfigured()) return res;
  const old = await pool.query(
    `UPDATE notifications SET email_state = 'skipped', email_error = 'Zu alt – der Mailserver war beim Entstehen nicht eingerichtet'
     WHERE email_state = 'pending' AND email_attempts = 0 AND created_at < now() - make_interval(days => $1)`,
    [backlogDays()],
  );
  res.skipped += old.rowCount ?? 0;
  const { rows } = await pool.query<Pending>(`
    WITH c AS (
      SELECT id FROM notifications
      WHERE email_state = 'pending' AND (email_next_at IS NULL OR email_next_at <= now())
      ORDER BY id LIMIT 20 FOR UPDATE SKIP LOCKED)
    UPDATE notifications n SET email_next_at = now() + interval '10 minutes'
    FROM c, users u
    WHERE n.id = c.id AND u.id = n.user_id
    RETURNING n.id, n.title, n.body, n.url, n.email_attempts AS attempts, u.notify_channel AS channel,
              coalesce(u.notify_email, CASE WHEN u.login ~ '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$' THEN u.login END) AS address, u.name`);
  const s = mailSettings();
  for (const n of rows) {
    if (!n.address || /@system\.local$/i.test(n.address)) {
      await pool.query(`UPDATE notifications SET email_state = 'skipped', email_error = 'Keine E-Mail-Adresse' WHERE id = $1`, [n.id]);
      res.skipped++;
      continue;
    }
    const link = n.url && s.appUrl ? `${s.appUrl}${n.url}` : null;
    const settings = s.appUrl ? `${s.appUrl}/benachrichtigungen` : null;
    const text = [
      n.body ?? '',
      link ? `\nIn Kraken öffnen: ${link}` : '',
      `\n-- \nDiese Nachricht kommt von Kraken.${settings ? ` Wie Sie benachrichtigt werden, stellen Sie hier ein: ${settings}` : ''}`,
    ].join('\n');
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1b2a2c">
<p style="font-size:17px;font-weight:bold;margin:0 0 12px">${esc(n.title)}</p>
<p style="margin:0 0 16px">${esc(n.body ?? '').replace(/\n/g, '<br>')}</p>
${link ? `<p style="margin:0 0 24px"><a href="${esc(link)}" style="background:#1f7a7a;color:#fff;padding:9px 16px;border-radius:6px;text-decoration:none">In Kraken öffnen</a></p>` : ''}
<p style="font-size:12px;color:#7a8c8f;margin:0">Diese Nachricht kommt von Kraken.${settings ? ` <a href="${esc(settings)}" style="color:#7a8c8f">Benachrichtigungen einstellen</a>` : ''}</p></div>`;
    try {
      await transporter().sendMail({ from: s.from, to: { name: n.name, address: n.address }, subject: n.title, text, html });
      // nur E-Mail gewünscht → in der App als gelesen ablegen (bleibt im Verlauf)
      await pool.query(
        `UPDATE notifications SET email_state = 'sent', emailed_at = now(), email_error = NULL, email_attempts = email_attempts + 1,
           read_at = CASE WHEN $2 = 'email' THEN coalesce(read_at, now()) ELSE read_at END WHERE id = $1`,
        [n.id, n.channel],
      );
      res.sent++;
    } catch (err) {
      const attempts = n.attempts + 1;
      const final = attempts >= BACKOFF_MIN.length;
      await pool.query(
        `UPDATE notifications SET email_attempts = $2, email_error = left($3, 500), email_state = $4::text,
           email_next_at = CASE WHEN $4::text = 'pending' THEN now() + make_interval(mins => $5) ELSE NULL END WHERE id = $1`,
        [n.id, attempts, String((err as Error).message ?? err), final ? 'failed' : 'pending', BACKOFF_MIN[Math.min(attempts, BACKOFF_MIN.length - 1)]],
      );
      res.failed++;
      if (final) log.warn(`E-Mail #${n.id} endgültig fehlgeschlagen (${mailErrorKind(err)}) – Fehlertext an der Benachrichtigung`);
    }
  }
  return res;
}

interface Outgoing {
  id: number;
  recipients: string;
  reply_to: string | null;
  subject: string;
  body: string;
  attachment_ids: number[];
  model: string | null;
  record_id: number | null;
  purpose: string | null;
  attempts: number;
  created_by: number | null;
  company_name: string | null;
}

/** Belege aus dem Postausgang senden (bis zu 10 je Durchlauf). */
export async function processOutbox(): Promise<{ sent: number; failed: number }> {
  const res = { sent: 0, failed: 0 };
  if (!mailConfigured()) return res;
  const { rows } = await pool.query<Outgoing>(`
    WITH c AS (
      SELECT id FROM mail_outbox WHERE state = 'pending' AND next_attempt_at <= now() ORDER BY id LIMIT 10 FOR UPDATE SKIP LOCKED)
    UPDATE mail_outbox m SET next_attempt_at = now() + interval '10 minutes'
    FROM c WHERE m.id = c.id
    RETURNING m.id, m.recipients, m.reply_to, m.subject, m.body, m.attachment_ids, m.model, m.record_id, m.purpose, m.attempts, m.created_by,
      (SELECT name FROM companies WHERE id = m.company_id) AS company_name`);
  const s = mailSettings();
  const fromAddress = /<([^>]+)>/.exec(s.from)?.[1] ?? s.from;
  for (const m of rows) {
    try {
      const files = m.attachment_ids.length
        ? (await pool.query<{ name: string; mime_type: string; data: Buffer }>(
            'SELECT name, mime_type, data FROM attachments WHERE id = ANY($1::int[]) ORDER BY array_position($1::int[], id)',
            [m.attachment_ids],
          )).rows
        : [];
      const info = await transporter().sendMail({
        // Absender: Name des Unternehmens, Adresse des Mailservers (SPF/DKIM); Antworten gehen an das Unternehmen
        from: m.company_name ? { name: m.company_name, address: fromAddress } : s.from,
        to: m.recipients,
        replyTo: m.reply_to ?? undefined,
        subject: m.subject,
        text: m.body,
        html: `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1b2a2c">${esc(m.body).replace(/\n/g, '<br>')}</div>`,
        attachments: files.map((f) => ({ filename: f.name, content: f.data, contentType: f.mime_type })),
      });
      await pool.query(`UPDATE mail_outbox SET state = 'sent', sent_at = now(), attempts = attempts + 1, last_error = NULL, message_id = left($2, 300) WHERE id = $1`, [
        m.id,
        info.messageId ?? null,
      ]);
      if (m.model && m.record_id) {
        if (m.model === 'invoice' && m.purpose === 'invoice') {
          await pool.query('UPDATE invoices SET sent_at = now(), sent_to = left($2, 300) WHERE id = $1', [m.record_id, m.recipients]);
        }
        await pool.query('INSERT INTO messages (model, record_id, body, created_by) VALUES ($1, $2, $3, $4)', [
          m.model,
          m.record_id,
          `Per E-Mail gesendet an ${m.recipients}: „${m.subject}“${files.length ? ` mit ${files.map((f) => f.name).join(', ')}` : ''}.`,
          m.created_by,
        ]);
      }
      res.sent++;
    } catch (err) {
      const attempts = m.attempts + 1;
      const final = attempts >= BACKOFF_MIN.length;
      const msg = String((err as Error).message ?? err);
      await pool.query(
        `UPDATE mail_outbox SET attempts = $2, last_error = left($3, 500), state = $4::text,
           next_attempt_at = CASE WHEN $4::text = 'pending' THEN now() + make_interval(mins => $5) ELSE next_attempt_at END WHERE id = $1`,
        [m.id, attempts, msg, final ? 'failed' : 'pending', BACKOFF_MIN[Math.min(attempts, BACKOFF_MIN.length - 1)]],
      );
      res.failed++;
      if (final) {
        log.warn(`Beleg-E-Mail #${m.id} endgültig fehlgeschlagen (${mailErrorKind(err)}) – Fehlertext im Postausgang`);
        if (m.model && m.record_id) {
          await pool.query('INSERT INTO messages (model, record_id, body, created_by) VALUES ($1, $2, $3, $4)', [
            m.model,
            m.record_id,
            `E-Mail an ${m.recipients} konnte nicht zugestellt werden: ${msg.slice(0, 200)}`,
            m.created_by,
          ]);
        }
        if (m.created_by) {
          await pool.query(`SELECT kraken_notify(ARRAY[$1::int], $2, $3, $4, 'mail_failed', $5, $6)`, [
            m.created_by,
            `E-Mail nicht zugestellt: ${m.subject}`.slice(0, 200),
            `An ${m.recipients}: ${msg.slice(0, 300)}`,
            m.model && m.record_id ? `/m/${m.model}/${m.record_id}` : null,
            m.model,
            m.record_id,
          ]);
        }
      }
    }
  }
  return res;
}

/** Läuft, solange die API läuft: wartet auf pg_notify und schaut jede Minute nach. */
export function startMailer() {
  let running = false;
  let again = false;
  const run = async () => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        const r = await processMailQueue();
        const o = await processOutbox();
        const sent = r.sent + o.sent;
        const failed = r.failed + o.failed;
        if (sent || failed) log.log(`${sent} E-Mail(s) gesendet${failed ? `, ${failed} fehlgeschlagen (wird wiederholt)` : ''}`);
        // volle Stapel: gleich weitermachen statt bis zur nächsten Minute zu warten (sonst nur 10 Belege je Minute)
        if (r.sent + r.failed + r.skipped >= 20 || o.sent + o.failed >= 10) again = true;
      } while (again);
    } catch (e) {
      log.error(errText(e));
    } finally {
      running = false;
    }
  };
  let listener: PoolClient | null = null;
  const listen = async () => {
    try {
      listener = await pool.connect();
      listener.on('notification', () => void run());
      listener.on('error', () => {
        listener?.release(true);
        listener = null;
        setTimeout(listen, 5_000).unref();
      });
      await listener.query('LISTEN kraken_mail');
    } catch {
      setTimeout(listen, 5_000).unref();
    }
  };
  void listen();
  setTimeout(run, 3_000).unref();
  setInterval(run, 60_000).unref();
  if (!mailConfigured()) log.log('Kein Mailserver eingerichtet (MAIL_SMTP_HOST) – Benachrichtigungen nur in der App');
}
