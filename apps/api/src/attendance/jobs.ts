/**
 * Regelmäßige Aufgaben (alle 15 Minuten, nur eine API-Instanz zugleich über eine Advisory-Sperre):
 *  - offene Anwesenheiten nach der eingestellten Zeit beenden („Abmelden vergessen“, markiert zur Prüfung)
 *  - Arbeitstage ohne Anwesenheit in der Tagesübersicht anlegen („keine Anwesenheit“, Urlaub/Krankheit angerechnet),
 *    für alle Tage seit dem letzten erfolgreichen Lauf (höchstens 31 zurück)
 *  - einmal am Tag: Resturlaub aller Mitarbeiter neu (Jahreswechsel, Verfall des Übertrags am Stichtag), Serviceverträge
 *  - Erinnerungen der Module
 *
 * Jeder Schritt läuft in einer eigenen Transaktion: ein Fehler in einem Schritt hält die anderen nicht auf.
 * Stand und letzter Fehler je Schritt stehen in `job_runs` (im selben Festschreiben wie die Arbeit) und
 * erscheinen unter Einstellungen › System.
 */
import { isModuleOn } from '../core/modules';
import { runContractJobs } from '../contracts/contracts';
import { syncAllDirectories } from '../auth/sso';
import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { db, pool, type Tx } from '../db/client';
import { errText } from '../core/logsafe';
import { missingDays } from './jobdays';
import { privacyRemind } from '../privacy/privacy';
import { cleanRequestResults } from '../core/requestOnce';

const log = new Logger('Zeiterfassung');
const LOCK = 7_310_001;

const localDay = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
// nicht „de-DE“ mit hour allein: das ergibt „17 Uhr“, also keine Zahl
const localHour = () => Number(new Date().toLocaleTimeString('sv-SE', { timeZone: 'Europe/Berlin' }).slice(0, 2));

type Daily = 'daily' | 'always';

/** Ein Schritt in eigener Transaktion; „daily“ nur einmal je Kalendertag (Merker in der Datenbank, mit der Arbeit festgeschrieben). */
export async function runJob(job: string, kind: Daily, work: (tx: Tx, lastDay: string | null) => Promise<unknown>): Promise<{ ran: boolean; ok: boolean; result?: unknown }> {
  const day = localDay();
  try {
    return await db.transaction(async (tx) => {
      const [row] = (await tx.execute(sql`SELECT last_day::text AS last FROM job_runs WHERE job = ${job}`)).rows as { last: string | null }[];
      const lastDay = row?.last ?? null;
      if (kind === 'daily' && lastDay === day) return { ran: false, ok: true };
      const result = await work(tx, lastDay);
      await tx.execute(sql`
        INSERT INTO job_runs (job, last_day, ok_at, error) VALUES (${job}, ${day}::date, now(), NULL)
        ON CONFLICT (job) DO UPDATE SET last_day = EXCLUDED.last_day, ok_at = now(), error = NULL`);
      return { ran: true, ok: true, result };
    });
  } catch (e) {
    const msg = errText(e);
    log.error(`${job}: ${msg}`);
    await db
      .execute(sql`
        INSERT INTO job_runs (job, failed_at, error) VALUES (${job}, now(), ${msg.slice(0, 2000)})
        ON CONFLICT (job) DO UPDATE SET failed_at = now(), error = EXCLUDED.error`)
      .catch(() => undefined);
    return { ran: true, ok: false };
  }
}

async function runAll() {
  const timeOn = isModuleOn('attendance');
  const res: Record<string, unknown> = {};
  if (timeOn) {
    res.closed = (await runJob('attendance_auto_close', 'always', async (tx) => ((await tx.execute(sql`SELECT attendance_auto_close() AS n`)).rows[0] as { n: number }).n)).result;
    res.checked = (
      await runJob('attendance_mark_missing', 'always', async (tx, lastDay) => {
        let n = 0;
        for (const d of missingDays(lastDay, localDay())) n += ((await tx.execute(sql`SELECT attendance_mark_missing(${d}::date) AS n`)).rows[0] as { n: number }).n;
        return n;
      })
    ).result;
  }
  if (isModuleOn('leave')) await runJob('leave_refresh_all', 'daily', (tx) => tx.execute(sql`SELECT leave_refresh_all()`));
  // Antworten auf wiederholte Anfragen nur so lange behalten, wie ein Handy sie noch schicken könnte
  await runJob('request_results_clean', 'daily', cleanRequestResults);
  // Kundendienst: überschrittene Reaktions-/Lösungsfristen rund um die Uhr melden (je Frist einmal)
  if (isModuleOn('helpdesk')) await runJob('ticket_sla_reminders', 'always', (tx) => tx.execute(sql`SELECT ticket_sla_reminders()`));
  // Erinnerungen ab 6 Uhr (die Funktionen melden jede Stufe nur einmal)
  if (localHour() >= 6) {
    await runJob('task_deadline_reminders', 'always', (tx) => tx.execute(sql`SELECT task_deadline_reminders()`));
    await runJob('backup_remind', 'always', (tx) => tx.execute(sql`SELECT backup_remind()`));
    if (isModuleOn('sales')) await runJob('lead_followup_reminders', 'always', (tx) => tx.execute(sql`SELECT lead_followup_reminders()`));
    // kurz vor Monatsende: ungeprüfte Tage, die der Lohnexport zurückhält
    if (timeOn && isModuleOn('payroll')) await runJob('attendance_review_remind', 'daily', (tx) => tx.execute(sql`SELECT attendance_review_remind(${localDay()}::date)`));
    if (isModuleOn('qm')) await runJob('qm_reminders', 'always', (tx) => tx.execute(sql`SELECT qm_reminders(), qm_risk_reminders()`));
    if (isModuleOn('lms')) await runJob('lms_reminders', 'always', (tx) => tx.execute(sql`SELECT lms_reminders()`));
    if (isModuleOn('expenses')) await runJob('expense_remind', 'always', (tx) => tx.execute(sql`SELECT expense_remind()`));
    if (isModuleOn('fleet')) await runJob('fleet_remind', 'always', (tx) => tx.execute(sql`SELECT fleet_remind()`));
    // Führerscheinkontrolle: Stand nach Datum, Erinnerungen an Fahrer und Fuhrparkverantwortliche
    if (isModuleOn('fleet')) await runJob('driver_license_remind', 'daily', (tx) => tx.execute(sql`SELECT driver_license_remind()`));
    // Abnahme und Mängel: überfällige Mängel, abgelaufene Abnahmefristen, Gewährleistung endet mit offenen Mängeln
    if (isModuleOn('acceptance')) await runJob('defect_remind', 'daily', (tx) => tx.execute(sql`SELECT defect_remind()`));
    // Nachträge: Antwortfrist des Kunden verstrichen, zusätzliche Leistung bzw. Behinderung nicht rechtzeitig angekündigt
    if (isModuleOn('change_orders')) await runJob('change_order_remind', 'daily', (tx) => tx.execute(sql`SELECT change_order_remind()`));
    // Genehmigungen: erteilt → abgelaufen, Erinnerung vor Ablauf und bei geplanten Einsätzen ohne gültige Genehmigung
    if (isModuleOn('permits')) await runJob('permit_remind', 'daily', (tx) => tx.execute(sql`SELECT permit_remind()`));
    // Arbeitsmittel: Zustand nach Datum, Fehlerquote, Erinnerungen (Defektmeldungen gehen sofort raus)
    if (isModuleOn('safety')) await runJob('equipment_remind', 'daily', (tx) => tx.execute(sql`SELECT equipment_remind()`));
    // fällige Sicherheitseinbehalte, Bürgschaften, Anmeldungen der Bauabzugsteuer, auslaufende Freistellungen
    await runJob('retention_remind', 'always', (tx) => tx.execute(sql`SELECT retention_remind()`));
    // Meldebestände: einmal am Tag alles nachrechnen (Sicherheitsnetz), neu erreichte melden
    if (isModuleOn('purchase')) {
      await runJob('reorder_refresh', 'daily', (tx) => tx.execute(sql`SELECT reorder_refresh_all()`));
      await runJob('reorder_notify', 'always', (tx) => tx.execute(sql`SELECT reorder_notify()`));
    }
    // Serviceverträge einmal am Tag: Laufzeiten, fällige Rechnungen (Entwürfe), Termine als Aufgaben
    if (isModuleOn('contracts')) await runJob('contracts', 'daily', (tx) => runContractJobs(tx));
    // Datenschutz: einmal im Monat abgelaufene Aufbewahrungsfristen melden (Löschvorschläge)
    await runJob('privacy_remind', 'daily', (tx, lastDay) => privacyRemind(tx, lastDay));
    // Verzeichnis-Abgleich (Entra ID) einmal am Tag – Graph kann dauern, daher nur der Merker in der Transaktion
    const sync = await runJob('directory_sync', 'daily', async () => true);
    if (sync.ran && sync.ok) setTimeout(() => void syncAllDirectories().catch((e) => log.error(errText(e))), 0);
  }
  return res as { closed?: number; checked?: number };
}

export async function runAttendanceJobs() {
  // Sitzungssperre auf einer eigenen Verbindung: hält über alle Einzeltransaktionen
  const client = await pool.connect();
  try {
    const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK]);
    if (!rows[0].ok) return null;
    try {
      return await runAll();
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [LOCK]);
    }
  } finally {
    client.release();
  }
}

export function startAttendanceJobs() {
  const run = () =>
    runAttendanceJobs()
      .then((r) => r?.closed && log.log(`${r.closed} offene Anwesenheit(en) automatisch beendet`))
      .catch((e) => log.error(errText(e)));
  setTimeout(run, 10_000).unref();
  setInterval(run, 15 * 60_000).unref();
}
