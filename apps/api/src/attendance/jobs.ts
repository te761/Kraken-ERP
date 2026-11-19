/**
 * Regelmäßige Aufgaben der Zeiterfassung (alle 15 Minuten, nur eine API-Instanz zugleich über eine Advisory-Sperre):
 *  - offene Anwesenheiten nach der eingestellten Zeit beenden („Abmelden vergessen“, markiert zur Prüfung)
 *  - Arbeitstage ohne Anwesenheit (gestern) in der Tagesübersicht anlegen („keine Anwesenheit“, Urlaub/Krankheit angerechnet)
 *  - einmal am Tag: Resturlaub aller Mitarbeiter neu (Jahreswechsel, Verfall des Übertrags am Stichtag)
 */
import { isModuleOn } from '../core/modules';
import { runContractJobs } from '../contracts/contracts';
import { syncAllDirectories } from '../auth/sso';
import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { errText } from '../core/logsafe';

const log = new Logger('Zeiterfassung');
const LOCK = 7_310_001;
let lastLeaveRefresh = '';
let lastContractRun = '';
let lastDirectorySync = '';

export async function runAttendanceJobs() {
  return db.transaction(async (tx) => {
    const lock = await tx.execute(sql`SELECT pg_try_advisory_xact_lock(${LOCK}) AS ok`);
    if (!(lock.rows[0] as { ok: boolean }).ok) return null;
    // Zeiterfassung ausgeschaltet: keine Tage als „fehlt“ markieren
    const timeOn = isModuleOn('attendance');
    const closed = timeOn ? ((await tx.execute(sql`SELECT attendance_auto_close() AS n`)).rows[0] as { n: number }) : { n: 0 };
    const missing = timeOn ? ((await tx.execute(sql`SELECT attendance_mark_missing(kraken_local_day(now()) - 1) AS n`)).rows[0] as { n: number }) : { n: 0 };
    const day = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
    if (day !== lastLeaveRefresh && isModuleOn('leave')) {
      await tx.execute(sql`SELECT leave_refresh_all()`);
      lastLeaveRefresh = day;
    }
    // Kundendienst: überschrittene Reaktions-/Lösungsfristen rund um die Uhr melden (je Frist einmal)
    if (isModuleOn('helpdesk')) await tx.execute(sql`SELECT ticket_sla_reminders()`);
    // Fristen der Projektschritte: Erinnerung ab 6 Uhr (meldet jede Stufe nur einmal)
    if (new Date().toLocaleString('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', hour12: false }) >= '06') {
      await tx.execute(sql`SELECT task_deadline_reminders()`);
      await tx.execute(sql`SELECT backup_remind()`);
      if (isModuleOn('sales')) await tx.execute(sql`SELECT lead_followup_reminders()`);
      if (isModuleOn('qm')) await tx.execute(sql`SELECT qm_reminders(), qm_risk_reminders()`);
      if (isModuleOn('lms')) await tx.execute(sql`SELECT lms_reminders()`);
      if (isModuleOn('expenses')) await tx.execute(sql`SELECT expense_remind()`);
      if (isModuleOn('fleet')) await tx.execute(sql`SELECT fleet_remind()`);
      // Serviceverträge einmal am Tag: Laufzeiten, fällige Rechnungen (Entwürfe), Termine als Aufgaben
      if (isModuleOn('contracts') && day !== lastContractRun) {
        await runContractJobs(tx);
        lastContractRun = day;
      }
      // Verzeichnis-Abgleich (Entra ID) einmal am Tag – außerhalb der Transaktion, Graph kann dauern
      if (day !== lastDirectorySync) {
        lastDirectorySync = day;
        setTimeout(() => void syncAllDirectories().catch((e) => log.error(errText(e))), 0);
      }
    }
    return { closed: closed.n, checked: missing.n };
  });
}

export function startAttendanceJobs() {
  const run = () =>
    runAttendanceJobs()
      .then((r) => r?.closed && log.log(`${r.closed} offene Anwesenheit(en) automatisch beendet`))
      .catch((e) => log.error(errText(e)));
  setTimeout(run, 10_000).unref();
  setInterval(run, 15 * 60_000).unref();
}
