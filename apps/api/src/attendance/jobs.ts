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
 * erscheinen unter Einstellungen › System. Bleibt ein Schritt aus oder schlägt fehl, meldet das der Wächter (jobwatch.ts).
 */
import { isModuleOn } from '../core/modules';
import { runContractJobs } from '../contracts/contracts';
import { syncAllDirectories } from '../auth/sso';
import { Logger } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { db, pool, type Tx } from '../db/client';
import { errText } from '../core/logsafe';
import { missingDays } from './jobdays';
import { watchJobs, type WatchedJob } from './jobwatch';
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

/**
 * Alle regelmäßigen Aufgaben in der Reihenfolge, in der sie laufen. Der Lauf und der Wächter (jobwatch.ts) lesen dieselbe Liste:
 * Was hier steht, wird ausgeführt und überwacht.
 */
interface Job extends WatchedJob {
  kind: Daily;
  /** erst ab 6 Uhr (Erinnerungen; die Funktionen melden jede Stufe nur einmal) */
  from6?: boolean;
  work: (tx: Tx, lastDay: string | null) => Promise<unknown>;
  /** nach dem Festschreiben, ohne darauf zu warten */
  then?: () => Promise<unknown>;
}
const modules =
  (...codes: string[]) =>
  () =>
    codes.every(isModuleOn);
const always = () => true;
const count = async (tx: Tx, query: SQL) => ((await tx.execute(query)).rows[0] as { n: number }).n;

export const JOBS: Job[] = [
  { job: 'attendance_auto_close', label: 'Offene Anwesenheiten beenden', on: modules('attendance'), kind: 'always', work: (tx) => count(tx, sql`SELECT attendance_auto_close() AS n`) },
  {
    job: 'attendance_mark_missing',
    label: 'Tage ohne Anwesenheit anlegen',
    on: modules('attendance'),
    kind: 'always',
    async work(tx, lastDay) {
      let n = 0;
      for (const d of missingDays(lastDay, localDay())) n += await count(tx, sql`SELECT attendance_mark_missing(${d}::date) AS n`);
      return n;
    },
  },
  { job: 'leave_refresh_all', label: 'Urlaubskonten', on: modules('leave'), kind: 'daily', work: (tx) => tx.execute(sql`SELECT leave_refresh_all()`) },
  // Antworten auf wiederholte Anfragen nur so lange behalten, wie ein Handy sie noch schicken könnte
  { job: 'request_results_clean', label: 'Alte Anfragen aufräumen', on: always, kind: 'daily', work: cleanRequestResults },
  // Kundendienst: überschrittene Reaktions-/Lösungsfristen rund um die Uhr melden (je Frist einmal)
  { job: 'ticket_sla_reminders', label: 'Fristen der Tickets', on: modules('helpdesk'), kind: 'always', work: (tx) => tx.execute(sql`SELECT ticket_sla_reminders()`) },
  { job: 'task_deadline_reminders', label: 'Erinnerung: Fristen der Aufgaben', on: always, kind: 'always', from6: true, work: (tx) => tx.execute(sql`SELECT task_deadline_reminders()`) },
  { job: 'backup_remind', label: 'Erinnerung: Datensicherung', on: always, kind: 'always', from6: true, work: (tx) => tx.execute(sql`SELECT backup_remind()`) },
  { job: 'lead_followup_reminders', label: 'Erinnerung: Wiedervorlage der Leads', on: modules('sales'), kind: 'always', from6: true, work: (tx) => tx.execute(sql`SELECT lead_followup_reminders()`) },
  // kurz vor Monatsende: ungeprüfte Tage, die der Lohnexport zurückhält
  { job: 'attendance_review_remind', label: 'Erinnerung: ungeprüfte Tage', on: modules('attendance', 'payroll'), kind: 'daily', from6: true, work: (tx) => tx.execute(sql`SELECT attendance_review_remind(${localDay()}::date)`) },
  { job: 'qm_reminders', label: 'Erinnerung: Qualitätsmanagement', on: modules('qm'), kind: 'always', from6: true, work: (tx) => tx.execute(sql`SELECT qm_reminders(), qm_risk_reminders()`) },
  { job: 'lms_reminders', label: 'Erinnerung: Schulungen', on: modules('lms'), kind: 'always', from6: true, work: (tx) => tx.execute(sql`SELECT lms_reminders()`) },
  { job: 'expense_remind', label: 'Erinnerung: Spesen', on: modules('expenses'), kind: 'always', from6: true, work: (tx) => tx.execute(sql`SELECT expense_remind()`) },
  { job: 'fleet_remind', label: 'Erinnerung: Fuhrpark', on: modules('fleet'), kind: 'always', from6: true, work: (tx) => tx.execute(sql`SELECT fleet_remind()`) },
  // Führerscheinkontrolle: Stand nach Datum, Erinnerungen an Fahrer und Fuhrparkverantwortliche
  { job: 'driver_license_remind', label: 'Erinnerung: Führerscheine', on: modules('fleet'), kind: 'daily', from6: true, work: (tx) => tx.execute(sql`SELECT driver_license_remind()`) },
  // Abnahme und Mängel: überfällige Mängel, abgelaufene Abnahmefristen, Gewährleistung endet mit offenen Mängeln
  { job: 'defect_remind', label: 'Erinnerung: Abnahmen und Mängel', on: modules('acceptance'), kind: 'daily', from6: true, work: (tx) => tx.execute(sql`SELECT defect_remind()`) },
  // Nachträge: Antwortfrist des Kunden verstrichen, zusätzliche Leistung bzw. Behinderung nicht rechtzeitig angekündigt
  { job: 'change_order_remind', label: 'Erinnerung: Nachträge', on: modules('change_orders'), kind: 'daily', from6: true, work: (tx) => tx.execute(sql`SELECT change_order_remind()`) },
  // Genehmigungen: erteilt → abgelaufen, Erinnerung vor Ablauf und bei geplanten Einsätzen ohne gültige Genehmigung
  { job: 'permit_remind', label: 'Erinnerung: Genehmigungen', on: modules('permits'), kind: 'daily', from6: true, work: (tx) => tx.execute(sql`SELECT permit_remind()`) },
  // Arbeitsmittel: Zustand nach Datum, Fehlerquote, Erinnerungen (Defektmeldungen gehen sofort raus)
  { job: 'equipment_remind', label: 'Erinnerung: Arbeitsmittel', on: modules('safety'), kind: 'daily', from6: true, work: (tx) => tx.execute(sql`SELECT equipment_remind()`) },
  // fällige Sicherheitseinbehalte, Bürgschaften, Anmeldungen der Bauabzugsteuer, auslaufende Freistellungen
  { job: 'retention_remind', label: 'Erinnerung: Einbehalte und Bürgschaften', on: always, kind: 'always', from6: true, work: (tx) => tx.execute(sql`SELECT retention_remind()`) },
  // Meldebestände: einmal am Tag alles nachrechnen (Sicherheitsnetz), neu erreichte melden
  { job: 'reorder_refresh', label: 'Meldebestände nachrechnen', on: modules('purchase'), kind: 'daily', from6: true, work: (tx) => tx.execute(sql`SELECT reorder_refresh_all()`) },
  { job: 'reorder_notify', label: 'Erinnerung: Meldebestände', on: modules('purchase'), kind: 'always', from6: true, work: (tx) => tx.execute(sql`SELECT reorder_notify()`) },
  // Serviceverträge einmal am Tag: Laufzeiten, fällige Rechnungen (Entwürfe), Termine als Aufgaben
  { job: 'contracts', label: 'Serviceverträge (Laufzeiten, Rechnungen, Termine)', on: modules('contracts'), kind: 'daily', from6: true, work: (tx) => runContractJobs(tx) },
  // Datenschutz: einmal im Monat abgelaufene Aufbewahrungsfristen melden (Löschvorschläge)
  { job: 'privacy_remind', label: 'Erinnerung: Aufbewahrungsfristen', on: always, kind: 'daily', from6: true, work: privacyRemind },
  // Verzeichnis-Abgleich (Entra ID) einmal am Tag – Graph kann dauern, daher nur der Merker in der Transaktion
  { job: 'directory_sync', label: 'Verzeichnis-Abgleich', on: always, kind: 'daily', from6: true, work: async () => true, then: syncAllDirectories },
];

async function runAll() {
  const res: Record<string, unknown> = {};
  const morning = localHour() >= 6;
  for (const j of JOBS) {
    if (!j.on() || (j.from6 && !morning)) continue;
    const r = await runJob(j.job, j.kind, j.work);
    res[j.job] = r.result;
    if (j.then && r.ran && r.ok) setTimeout(() => void j.then!().catch((e) => log.error(errText(e))), 0);
  }
  return { closed: res.attendance_auto_close as number | undefined, checked: res.attendance_mark_missing as number | undefined };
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
  // eigener Takt ohne die Sperre des Laufs: meldet auch, wenn der Lauf hängt oder nie beginnt
  const watch = () => void watchJobs(JOBS).catch((e) => log.error(errText(e)));
  setTimeout(watch, 60_000).unref();
  setInterval(watch, 15 * 60_000).unref();
}
