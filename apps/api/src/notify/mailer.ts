/**
 * Mail-Ausgang für Benachrichtigungen und Belege (nodemailer, MIT-0).
 * Belege (Rechnungen, Mahnungen) stehen mit Anhängen in `mail_outbox`; gleiche Wiederholung, nach dem letzten Versuch
 * bekommt die Person, die gesendet hat, eine Benachrichtigung.
 * Offene E-Mails stehen in `notifications` (email_state = pending) – die Datenbank weckt uns per pg_notify('kraken_mail'),
 * dazu jede Minute ein Durchlauf. Lehnt der Server eine E-Mail vorläufig ab, folgen Versuche über gut einen Tag, dann „failed“
 * (bei einer endgültigen Absage sofort); die Benachrichtigung bleibt dann in der App ungelesen stehen. Ist der Mailserver selbst
 * nicht nutzbar, warten alle E-Mails bis zu fünf Tage auf ihn; nach einer Stunde erfahren es die Administratoren.
 *
 * Einstellungen (.env): MAIL_SMTP_HOST, MAIL_SMTP_PORT (587), MAIL_SMTP_SECURE (1 = TLS ab Verbindungsbeginn, Port 465),
 * MAIL_SMTP_USER, MAIL_SMTP_PASSWORD, MAIL_FROM („Kraken <kraken@firma.de>“), APP_URL (für Links in der E-Mail).
 */
import { type BeforeApplicationShutdown, Injectable, Logger } from '@nestjs/common';
import nodemailer, { Transporter } from 'nodemailer';
import type { PoolClient } from 'pg';
import { pool } from '../db/client';
import { errText } from '../core/logsafe';

const log = new Logger('Mail');
/** Abstand nach dem n-ten Fehlversuch einer E-Mail; zusammen gut ein Tag (manche Mailserver haben eine Tagesgrenze) */
const BACKOFF_MIN = [0, 5, 15, 60, 240, 480, 720];
/** Mailserver nicht nutzbar: so oft nachsehen, und so lange wartet eine E-Mail höchstens */
const DOWN_MIN = 5;
const GIVE_UP_DAYS = 5;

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
  at: string;
  old: boolean;
}

/** Wie viele Tage alte, nie versuchte E-Mails nach dem Einrichten des Mailservers noch nachgeschickt werden */
export function backlogDays(env: NodeJS.ProcessEnv = process.env) {
  const n = Number(env.MAIL_BACKLOG_DAYS);
  return Number.isInteger(n) && n >= 0 && n <= 365 ? n : 7;
}

/* ───────────── Fehler einordnen ───────────── */

type SmtpError = { code?: string; responseCode?: number; command?: string; message?: string };
const errorText = (err: unknown) => String((err as Error)?.message ?? err);

/**
 * Liegt es am Mailserver (nicht erreichbar, Anmeldung oder Absender abgelehnt)? Dann ist keine E-Mail schuld: Alle warten, bis er
 * wieder da ist, und kein Versuch zählt. Bricht nur die Verbindung ab, entscheidet eine Probe – sonst hielte eine einzelne E-Mail,
 * an der der Server scheitert, alle anderen auf und käme immer wieder an.
 */
async function serverProblem(err: unknown): Promise<boolean> {
  const e = (err ?? {}) as SmtpError;
  if (e.code === 'EAUTH' || e.responseCode === 421) return true;
  // Absender abgelehnt betrifft jede E-Mail; „zu groß“ (552) nur diese eine
  if (e.command === 'MAIL FROM') return e.responseCode !== 552;
  if (e.code === 'EENVELOPE' || e.code === 'EMESSAGE') return false;
  return transporter().verify().then(
    () => false,
    () => true,
  );
}
/** endgültige Absage des Servers (5xx, z. B. Adresse unbekannt): noch einmal versuchen ändert nichts */
const permanent = (err: unknown) => {
  const c = (err as SmtpError)?.responseCode ?? 0;
  return err instanceof NotSendable || (c >= 500 && c < 600);
};
class NotSendable extends Error {}

/** Störung festhalten; nach einer Stunde den Administratoren melden, höchstens einmal am Tag */
async function serverDown(err: unknown) {
  await pool.query(`UPDATE mail_server SET down_since = coalesce(down_since, now()), last_error = left($1, 500)`, [errorText(err)]);
  const { rowCount } = await pool.query(
    `UPDATE mail_server SET notified_at = now() WHERE down_since < now() - interval '1 hour' AND (notified_at IS NULL OR notified_at < greatest(down_since, now() - interval '1 day'))`,
  );
  log.warn(`Mailserver nicht nutzbar (${mailErrorKind(err)}) – E-Mails warten`);
  if (!rowCount) return;
  await pool.query(
    `SELECT kraken_notify(kraken_users_with('*', NULL), 'E-Mails werden nicht verschickt: Mailserver nicht nutzbar',
       'Rechnungen, Mahnungen und Benachrichtigungen warten und gehen hinaus, sobald der Mailserver wieder geht (längstens ${GIVE_UP_DAYS} Tage). Einzelheiten unter Einstellungen › System.',
       '/einstellungen/system', 'system.mail', NULL, NULL)`,
  );
}
const serverUp = () => pool.query('UPDATE mail_server SET down_since = NULL, last_error = NULL, notified_at = NULL WHERE down_since IS NOT NULL');

/** Ergebnis eines Versands eintragen: Die E-Mail ist schon draußen – eine kurze Störung der Datenbank darf sie nicht noch einmal auslösen. */
async function record(sqlText: string, values: unknown[]) {
  for (let i = 0; ; i++) {
    try {
      return await pool.query(sqlText, values);
    } catch (e) {
      if (i >= 5) throw e;
      await new Promise((r) => setTimeout(r, 500 * 2 ** i));
    }
  }
}

/** Absenderadresse ohne Namen */
const fromAddress = () => /<([^>]+)>/.exec(mailSettings().from)?.[1] ?? mailSettings().from;
/**
 * Feste Kennung je E-Mail: Wird sie nach einem Absturz mitten im Senden wiederholt, erkennen viele Postfächer sie als dieselbe.
 * Mit Zeitpunkt, weil Nummern nach einer Wiederherstellung neu vergeben werden.
 */
const messageId = (kind: string, id: number, at: string) => `<kraken-${kind}${id}-${at}@${fromAddress().split('@')[1] || 'localhost'}>`;

/** beim Beenden: laufende E-Mail fertig senden, keine neue anfangen */
let stopping = false;

/**
 * Ein Durchlauf: bis zu 20 offene E-Mails, eine nach der anderen (jede für 15 Minuten reserviert, damit eine zweite API-Instanz
 * sie nicht auch sendet), Ergebnis eintragen.
 */
export async function processMailQueue(): Promise<{ sent: number; failed: number; skipped: number }> {
  const res = { sent: 0, failed: 0, skipped: 0 };
  // Ohne Mailserver bleiben die E-Mails offen: wird er später eingerichtet, gehen sie noch hinaus (in der App stehen sie ohnehin).
  // Was dann älter als MAIL_BACKLOG_DAYS ist (Standard 7), wird nicht mehr nachgeschickt – das wäre nur noch Rauschen.
  if (!mailConfigured()) return res;
  const old = await pool.query(
    `UPDATE notifications SET email_state = 'skipped', email_error = 'Zu alt – der Mailserver war beim Entstehen nicht eingerichtet'
     WHERE email_state = 'pending' AND email_attempts = 0 AND email_error IS NULL AND created_at < now() - make_interval(days => $1)`,
    [backlogDays()],
  );
  res.skipped += old.rowCount ?? 0;
  const s = mailSettings();
  for (let i = 0; i < 20 && !stopping; i++) {
    const { rows } = await pool.query<Pending>(`
      WITH c AS (
        SELECT id FROM notifications
        WHERE email_state = 'pending' AND (email_next_at IS NULL OR email_next_at <= now())
        ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
      UPDATE notifications n SET email_next_at = now() + interval '15 minutes'
      FROM c, users u
      WHERE n.id = c.id AND u.id = n.user_id
      RETURNING n.id, n.title, n.body, n.url, n.email_attempts AS attempts, u.notify_channel AS channel,
                coalesce(u.notify_email, CASE WHEN u.login ~ '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$' THEN u.login END) AS address, u.name,
                extract(epoch FROM n.created_at)::bigint AS at, n.created_at < now() - interval '${GIVE_UP_DAYS} days' AS old`);
    const n = rows[0];
    if (!n) break;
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
      await transporter().sendMail({ from: s.from, to: { name: n.name, address: n.address }, subject: n.title, text, html, messageId: messageId('n', n.id, n.at) });
    } catch (err) {
      res.failed++;
      const down = await serverProblem(err);
      if (down) await serverDown(err);
      const attempts = n.attempts + (down ? 0 : 1);
      const final = down ? n.old : permanent(err) || attempts >= BACKOFF_MIN.length;
      await record(
        `UPDATE notifications SET email_attempts = $2, email_error = left($3, 500), email_state = $4::text,
           email_next_at = CASE WHEN $4::text = 'pending' THEN now() + make_interval(mins => $5) ELSE NULL END WHERE id = $1`,
        [n.id, attempts, errorText(err), final ? 'failed' : 'pending', down ? DOWN_MIN : BACKOFF_MIN[attempts] ?? 0],
      );
      if (final) log.warn(`E-Mail #${n.id} endgültig fehlgeschlagen (${mailErrorKind(err)}) – Fehlertext an der Benachrichtigung`);
      if (down) break;
      continue;
    }
    // nur E-Mail gewünscht → in der App als gelesen ablegen (bleibt im Verlauf)
    await record(
      `UPDATE notifications SET email_state = 'sent', emailed_at = now(), email_error = NULL, email_attempts = email_attempts + 1,
         read_at = CASE WHEN $2 = 'email' THEN coalesce(read_at, now()) ELSE read_at END WHERE id = $1`,
      [n.id, n.channel],
    );
    await serverUp();
    res.sent++;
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
  at: string;
  old: boolean;
}

/** Nicht (oder nicht an alle) zugestellt: am Datensatz vermerken und melden – wer gesendet hat, bei Dienstzugängen und Ausgeschiedenen die Administratoren */
async function reportUndelivered(m: Outgoing, to: string, msg: string) {
  if (m.model && m.record_id) {
    await pool.query('INSERT INTO messages (model, record_id, body, created_by) VALUES ($1, $2, $3, $4)', [m.model, m.record_id, `E-Mail an ${to} konnte nicht zugestellt werden: ${msg.slice(0, 200)}`, m.created_by]);
  }
  await pool.query(
    `SELECT kraken_notify(
       CASE WHEN EXISTS (SELECT 1 FROM users u WHERE u.id = $1 AND u.active AND NOT EXISTS (SELECT 1 FROM api_keys k WHERE k.user_id = u.id))
            THEN ARRAY[$1::int] ELSE kraken_users_with('*', NULL) END, $2, $3, $4, 'mail_failed', $5, $6)`,
    [m.created_by, `E-Mail nicht zugestellt: ${m.subject}`.slice(0, 200), `An ${to}: ${msg.slice(0, 300)}`, m.model && m.record_id ? `/m/${m.model}/${m.record_id}` : null, m.model, m.record_id],
  );
}
/** Nacharbeiten nach einem eingetragenen Ergebnis: Scheitern sie, bleibt das Ergebnis trotzdem stehen */
const aside = (id: number, work: Promise<unknown>) => work.catch((e) => log.error(`Beleg-E-Mail #${id}: Vermerk nicht geschrieben: ${errText(e)}`));

/** Belege aus dem Postausgang senden (bis zu 10 je Durchlauf, eine nach der anderen). */
export async function processOutbox(): Promise<{ sent: number; failed: number }> {
  const res = { sent: 0, failed: 0 };
  if (!mailConfigured()) return res;
  const s = mailSettings();
  for (let i = 0; i < 10 && !stopping; i++) {
    const { rows } = await pool.query<Outgoing>(`
      WITH c AS (
        SELECT id FROM mail_outbox WHERE state = 'pending' AND next_attempt_at <= now() ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
      UPDATE mail_outbox m SET next_attempt_at = now() + interval '15 minutes'
      FROM c WHERE m.id = c.id
      RETURNING m.id, m.recipients, m.reply_to, m.subject, m.body, m.attachment_ids, m.model, m.record_id, m.purpose, m.attempts, m.created_by,
        (SELECT name FROM companies WHERE id = m.company_id) AS company_name,
        extract(epoch FROM m.created_at)::bigint AS at, m.created_at < now() - interval '${GIVE_UP_DAYS} days' AS old`);
    const m = rows[0];
    if (!m) break;
    const files = m.attachment_ids.length
      ? (await pool.query<{ name: string; mime_type: string; data: Buffer }>(
          'SELECT name, mime_type, data FROM attachments WHERE id = ANY($1::int[]) ORDER BY array_position($1::int[], id)',
          [m.attachment_ids],
        )).rows
      : [];
    let rejected: (SmtpError & { recipient?: string })[] = [];
    let sentId: string | null = null;
    try {
      if (files.length < m.attachment_ids.length) throw new NotSendable('Ein Anhang ist nicht mehr vorhanden – nichts gesendet');
      const info = await transporter().sendMail({
        // Absender: Name des Unternehmens, Adresse des Mailservers (SPF/DKIM); Antworten gehen an das Unternehmen
        from: m.company_name ? { name: m.company_name, address: fromAddress() } : s.from,
        to: m.recipients,
        replyTo: m.reply_to ?? undefined,
        subject: m.subject,
        text: m.body,
        html: `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1b2a2c">${esc(m.body).replace(/\n/g, '<br>')}</div>`,
        attachments: files.map((f) => ({ filename: f.name, content: f.data, contentType: f.mime_type })),
        messageId: messageId('o', m.id, m.at),
      });
      sentId = info.messageId ?? null;
      rejected = (info as { rejectedErrors?: SmtpError[] }).rejectedErrors ?? [];
    } catch (err) {
      res.failed++;
      const down = !(err instanceof NotSendable) && (await serverProblem(err));
      if (down) await serverDown(err);
      const attempts = m.attempts + (down ? 0 : 1);
      const final = down ? m.old : permanent(err) || attempts >= BACKOFF_MIN.length;
      const msg = errorText(err);
      await record(
        `UPDATE mail_outbox SET attempts = $2, last_error = left($3, 500), state = $4::text,
           next_attempt_at = CASE WHEN $4::text = 'pending' THEN now() + make_interval(mins => $5) ELSE next_attempt_at END WHERE id = $1`,
        [m.id, attempts, msg, final ? 'failed' : 'pending', down ? DOWN_MIN : BACKOFF_MIN[attempts] ?? 0],
      );
      if (final) {
        log.warn(`Beleg-E-Mail #${m.id} endgültig fehlgeschlagen (${mailErrorKind(err)}) – Fehlertext im Postausgang`);
        await aside(m.id, reportUndelivered(m, m.recipients, msg));
      }
      if (down) break;
      continue;
    }

    // Angenommen, aber nicht für alle Empfänger: Der Rest steht mit Grund an der E-Mail
    const missed = rejected.map((r) => r.recipient).filter((r): r is string => !!r);
    const why = missed.length ? `Nicht zugestellt an ${missed.join(', ')}: ${errorText(rejected[0])}` : null;
    await record(`UPDATE mail_outbox SET state = 'sent', sent_at = now(), attempts = attempts + 1, last_error = left($3, 500), message_id = left($2, 300) WHERE id = $1`, [m.id, sentId, why]);
    await serverUp();
    res.sent++;
    if (why) await aside(m.id, reportUndelivered(m, missed.join(', '), errorText(rejected[0])));
    if (m.model && m.record_id) {
      const to = m.recipients.split(', ').filter((r) => !missed.includes(r)).join(', ');
      if (m.model === 'invoice' && m.purpose === 'invoice') {
        await aside(m.id, pool.query('UPDATE invoices SET sent_at = now(), sent_to = left($2, 300) WHERE id = $1', [m.record_id, to]));
      }
      await aside(
        m.id,
        pool.query('INSERT INTO messages (model, record_id, body, created_by) VALUES ($1, $2, $3, $4)', [
          m.model,
          m.record_id,
          `Per E-Mail gesendet an ${to}: „${m.subject}“${files.length ? ` mit ${files.map((f) => f.name).join(', ')}` : ''}.`,
          m.created_by,
        ]),
      );
    }
  }
  return res;
}

/** Beim Beenden (Update, Neustart): keine neue E-Mail anfangen, die laufende zu Ende bringen – sonst ginge sie später noch einmal hinaus */
let current: Promise<unknown> = Promise.resolve();
@Injectable()
export class MailerShutdown implements BeforeApplicationShutdown {
  async beforeApplicationShutdown() {
    stopping = true;
    await Promise.race([current, new Promise((r) => setTimeout(r, 25_000))]);
  }
}

/** Läuft, solange die API läuft: wartet auf pg_notify und schaut jede Minute nach. */
export function startMailer() {
  let running = false;
  let again = false;
  const run = async () => {
    if (stopping) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    let done = () => {};
    current = new Promise<void>((r) => (done = r));
    try {
      do {
        again = false;
        // Belege zuerst, und eine Störung bei den Benachrichtigungen hält sie nicht auf
        const o = await processOutbox();
        const r = await processMailQueue();
        const sent = r.sent + o.sent;
        const failed = r.failed + o.failed;
        if (sent || failed) log.log(`${sent} E-Mail(s) gesendet${failed ? `, ${failed} fehlgeschlagen (wird wiederholt)` : ''}`);
        // volle Stapel: gleich weitermachen statt bis zur nächsten Minute zu warten (sonst nur 10 Belege je Minute)
        if (r.sent + r.failed + r.skipped >= 20 || o.sent + o.failed >= 10) again = true;
      } while (again && !stopping);
    } catch (e) {
      log.error(errText(e));
    } finally {
      running = false;
      done();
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
