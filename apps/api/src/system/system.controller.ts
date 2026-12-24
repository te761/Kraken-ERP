/**
 * Systemstatus für Administratoren (Einstellungen › System): Version, Migrationsstand, Datenbankgröße, letzte Sicherungen,
 * Hinweise zur Einrichtung. Nur mit Vollzugriff (*). Der einfache Health-Endpunkt für Docker bleibt /api/health.
 *  GET /api/system/status
 */
import { Controller, ForbiddenException, Get } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { CurrentUser } from '../auth/auth';
import type { UserContext } from '../core/model';
import { JOBS } from '../attendance/jobs';
import { jobProblem, jobStates, watchAlive } from '../attendance/jobwatch';
import { db } from '../db/client';
import { mailLimits, recipientPolicy } from '../billing/mailing';

type Row = Record<string, string | number | boolean | null>;

const version = (() => {
  try {
    return String((JSON.parse(readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')) as { version: string }).version);
  } catch {
    return 'unbekannt';
  }
})();

@Controller('system')
export class SystemController {
  @Get('status')
  async status(@CurrentUser() user: UserContext) {
    if (!user.permissions.has('*')) throw new ForbiddenException('Nur für Administratoren');
    const [mig] = (await db.execute(sql`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`)).rows as Row[];
    const [dbInfo] = (await db.execute(sql`SELECT pg_database_size(current_database())::bigint AS size, version() AS version, now() AS now`)).rows as Row[];
    const tables = (await db.execute(sql`
      SELECT relname AS name, pg_total_relation_size(c.oid)::bigint AS size, c.reltuples::bigint AS rows
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY 2 DESC LIMIT 8`)).rows as Row[];
    const backups = (await db.execute(sql`SELECT id, at, kind, ok, size_bytes AS "sizeBytes", location, note FROM backup_log WHERE kind IN ('backup', 'restore') ORDER BY at DESC LIMIT 10`)).rows as Row[];
    const [last] = (await db.execute(sql`SELECT max(at) AS at FROM backup_log WHERE kind = 'backup' AND ok`)).rows as Row[];
    const [mail] = (await db.execute(sql`
      SELECT count(*) FILTER (WHERE email_state = 'pending')::int AS pending, count(*) FILTER (WHERE email_state = 'failed' AND created_at > now() - interval '7 days')::int AS failed
      FROM notifications`)).rows as Row[];
    // Postausgang je Absender (letzte 24 Stunden) gegen die Versandgrenze – fällt ein Schlüssel oder Ablauf durch Massenversand auf?
    const limits = mailLimits();
    const senders = (await db.execute(sql`
      SELECT o.created_by AS "userId", coalesce(u.name, 'System') AS name, u.login,
             coalesce(sum(cardinality(string_to_array(o.recipients, ', '))) FILTER (WHERE o.created_at > now() - interval '1 hour'), 0)::int AS "recipientsHour",
             coalesce(sum(cardinality(string_to_array(o.recipients, ', '))), 0)::int AS "recipientsDay",
             count(*) FILTER (WHERE o.state = 'pending')::int AS pending,
             count(*) FILTER (WHERE o.state = 'sent')::int AS sent,
             count(*) FILTER (WHERE o.state = 'failed')::int AS failed
      FROM mail_outbox o LEFT JOIN users u ON u.id = o.created_by
      WHERE o.created_at > now() - interval '1 day'
      GROUP BY o.created_by, u.name, u.login ORDER BY "recipientsDay" DESC LIMIT 20`)).rows as Row[];
    const [outbox] = (await db.execute(sql`
      SELECT count(*) FILTER (WHERE state = 'pending')::int AS pending, count(*) FILTER (WHERE state = 'failed' AND created_at > now() - interval '7 days')::int AS failed
      FROM mail_outbox`)).rows as Row[];
    // Regelmäßige Aufgaben: was läuft, was ausbleibt, was fehlschlägt
    const jobs = await jobStates(db, JOBS);
    const alive = await watchAlive(db);
    const lastAge = last?.at ? Date.now() - new Date(String(last.at)).getTime() : null;
    const warnings: string[] = [];
    if (lastAge === null) warnings.push('Es wurde noch keine Datensicherung gemeldet. scripts/backup.sh täglich einplanen (siehe README, Betrieb).');
    else if (lastAge > 48 * 3_600_000) warnings.push('Die letzte erfolgreiche Datensicherung ist älter als 48 Stunden.');
    // kurz nach dem Start hat sich der Wächter noch nicht gemeldet
    if (!alive && process.uptime() > 300) warnings.push('Die regelmäßigen Aufgaben laufen nicht (Erinnerungen, Serviceverträge, automatisches Abmelden …). Ist DISABLE_JOBS gesetzt? Sonst den API-Server neu starten und das Protokoll ansehen.');
    for (const j of jobs) {
      if (j.state === 'late' || j.state === 'failed') warnings.push(`Regelmäßige Aufgabe gestört – ${jobProblem(j)}${j.state === 'failed' ? `: ${String(j.error).slice(0, 200)}` : ''}`);
    }
    if (!process.env.SECRET_KEY) warnings.push('SECRET_KEY ist nicht gesetzt: gespeicherte Zugangsdaten (z. B. LDAP) hängen dann am JWT_SECRET, der auch die Anmeldungen schützt. SECRET_KEY in .env setzen (openssl rand -base64 36) und sichern – beim nächsten Start werden die Zugangsdaten umgeschlüsselt.');
    if (!process.env.APP_URL) warnings.push('APP_URL ist nicht gesetzt: Links in E-Mails zeigen ins Leere.');
    if (!process.env.MAIL_SMTP_HOST) warnings.push('Kein Mailserver eingerichtet (MAIL_SMTP_HOST): Benachrichtigungen erscheinen nur in der App.');
    const [down] = (await db.execute(sql`SELECT down_since AS since, last_error AS error FROM mail_server WHERE down_since < now() - interval '10 minutes'`)).rows as Row[];
    if (down) {
      const since = new Date(String(down.since)).toLocaleString('de-DE', { timeZone: 'Europe/Berlin', dateStyle: 'short', timeStyle: 'short' });
      warnings.push(`Der Mailserver ist seit ${since} nicht nutzbar, ${Number(outbox.pending) + Number(mail.pending)} E-Mails warten: ${String(down.error).slice(0, 200)}`);
    }
    const [inbox] = (await db.execute(sql`
      SELECT count(*) FILTER (WHERE state = 'new' AND received_at < now() - interval '1 hour')::int AS waiting,
             count(*) FILTER (WHERE state = 'error' AND received_at > now() - interval '7 days')::int AS failed FROM inbox_messages`)).rows as Row[];
    if (Number(inbox.waiting) > 0) warnings.push(`${inbox.waiting} eingegangene E-Mails (Rechnungen, Tickets) warten seit über einer Stunde auf die Verarbeitung.`);
    if (Number(inbox.failed) > 0) warnings.push(`${inbox.failed} eingegangene E-Mails der letzten 7 Tage konnten nicht verarbeitet werden (Rechnungseingang, Status „Fehler“).`);
    if (Number(mail.failed) > 0) warnings.push(`${mail.failed} E-Mail-Benachrichtigungen der letzten 7 Tage konnten nicht gesendet werden.`);
    if (Number(mail.pending) > 50) warnings.push(`${mail.pending} E-Mail-Benachrichtigungen warten auf den Versand.`);
    if (Number(outbox.failed) > 0) warnings.push(`${outbox.failed} Belegmails der letzten 7 Tage (Rechnungen, Mahnungen …) konnten nicht gesendet werden.`);
    for (const x of senders) {
      const near = (used: number, limit: number) => limit > 0 && used >= limit * 0.8;
      if (near(Number(x.recipientsHour), limits.hour) || near(Number(x.recipientsDay), limits.day)) {
        warnings.push(`${x.name} hat die Versandgrenze fast oder ganz erreicht (${x.recipientsHour}/${limits.hour || '∞'} Empfänger je Stunde, ${x.recipientsDay}/${limits.day || '∞'} je 24 Stunden).`);
      }
    }
    return {
      version,
      node: process.version,
      uptimeSeconds: Math.round(process.uptime()),
      migrations: Number(mig.n),
      database: { size: Number(dbInfo.size), version: String(dbInfo.version).split(' ').slice(0, 2).join(' '), tables },
      backups,
      lastBackupAt: last?.at ?? null,
      mail: {
        configured: !!process.env.MAIL_SMTP_HOST,
        pending: mail.pending,
        failed: mail.failed,
        outbox: { pending: outbox.pending, failed: outbox.failed },
        limits,
        recipients: recipientPolicy(),
        senders,
      },
      jobs,
      warnings,
    };
  }
}
