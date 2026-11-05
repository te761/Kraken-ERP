/**
 * Mail-Ausgang für Benachrichtigungen (nodemailer, MIT-0).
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

/** Ein Durchlauf: bis zu 20 offene E-Mails holen (für 10 Minuten reserviert), senden, Ergebnis eintragen. */
export async function processMailQueue(): Promise<{ sent: number; failed: number; skipped: number }> {
  const res = { sent: 0, failed: 0, skipped: 0 };
  if (!mailConfigured()) {
    const r = await pool.query(
      `UPDATE notifications SET email_state = 'skipped', email_error = 'Kein Mailserver eingerichtet (MAIL_SMTP_HOST)' WHERE email_state = 'pending'`,
    );
    res.skipped = r.rowCount ?? 0;
    return res;
  }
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
        `UPDATE notifications SET email_attempts = $2, email_error = left($3, 500), email_state = $4,
           email_next_at = CASE WHEN $4 = 'pending' THEN now() + make_interval(mins => $5) ELSE NULL END WHERE id = $1`,
        [n.id, attempts, String((err as Error).message ?? err), final ? 'failed' : 'pending', BACKOFF_MIN[Math.min(attempts, BACKOFF_MIN.length - 1)]],
      );
      res.failed++;
      if (final) log.warn(`E-Mail #${n.id} an ${n.address} endgültig fehlgeschlagen: ${(err as Error).message}`);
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
        if (r.sent || r.failed) log.log(`${r.sent} E-Mail(s) gesendet${r.failed ? `, ${r.failed} fehlgeschlagen (wird wiederholt)` : ''}`);
      } while (again);
    } catch (e) {
      log.error(String(e));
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
