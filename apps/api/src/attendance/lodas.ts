/**
 * Monatsexport für DATEV LODAS (ASCII-Import „Bewegungsdaten“, Schnittstellenhandbuch LODAS, Fach 1–4).
 *
 * Aufbau der Datei:
 *   [Allgemein]        Ziel=LODAS, Berater-/Mandantennummer, Datumsformat TT.MM.JJJJ, Trennzeichen ; Zahlenkomma ,
 *   [Satzbeschreibung] 20 = u_lod_bwd_buchung_kalendarium (je Tag), 21 = u_lod_bwd_buchung_standard (Monatssumme)
 *   [Bewegungsdaten]   je Mitarbeiter (Personalnummer = pnr):
 *     - Stundenlöhner: Arbeitsstunden (Nettoarbeitszeit nach ArbZG-Pause) auf die Lohnart „Arbeitsstunden“ des Unternehmens,
 *       als Monatssumme (Bearbeitungsschlüssel 01 = Stunden) oder je Tag im Kalendarium
 *     - alle: genehmigte, noch nicht übergebene Spesen (Verpflegung, Auslöse, Fahrten, Auslagen) als Beträge je Lohnart,
 *       steuerfreier Teil und steuerpflichtiger Rest getrennt (Satzart 21, Bearbeitungsschlüssel 02 = Betrag)
 *     - alle (außer „Erhält Zuschläge“ abgewählt): Zuschlagsstunden je Zuschlagsart (Nacht, Sonntag, Feiertag … aus den Stempelzeiten,
 *       um die Pause gekürzt) auf die Lohnart der Zuschlagsart (Satzart 21, Bearbeitungsschlüssel 01 = Stunden)
 *     - alle: genehmigte, noch nicht übergebene Überstundenauszahlungen als Stunden auf die Lohnart „ausgezahlte Überstunden“
 *     - mit „Stunden und Spesen je Kostenstelle“: Stunden der Stundenlöhner nach den Einsätzen der Einsatzplanung und Spesen nach
 *       dem Projekt auf die Kostenstellen der Projekte verteilt (Satzart 22 mit Feld kostenstelle)
 *     - alle: genehmigte Abwesenheiten je Arbeitstag im Kalendarium mit dem Ausfallschlüssel der Abwesenheitsart und den
 *       ausgefallenen Sollstunden; bei Stundenlöhnern zusätzlich die Lohnart der Abwesenheitsart (bezahlte Ausfallzeit)
 * Eine Datei = ein Mandant, ein Abrechnungsmonat. Zeichensatz Windows-1252, Zeilenende CR LF. Hinweise stehen als
 * Kommentarzeilen (*) am Ende – LODAS überliest sie.
 */
import { sql } from 'drizzle-orm';
import { cp1252 } from '../billing/invoicing';
import { UserError } from '../core/errors';
import type { Tx } from '../db/client';

const WEEKDAY = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];

const pad = (n: number, l = 2) => String(n).padStart(l, '0');
const hoursDe = (minutes: number) => (Math.round(minutes / 0.6) / 100).toFixed(2).replace('.', ',');
const eurDe = (n: number) => (Math.round(n * 100) / 100).toFixed(2).replace('.', ',');
const de = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;

/** ISO-Kalenderwoche */
function isoWeek(iso: string) {
  const d = new Date(`${iso}T12:00:00Z`);
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
  return Math.ceil(((t.getTime() - Date.UTC(t.getUTCFullYear(), 0, 1)) / 86_400_000 + 1) / 7);
}

export interface LodasResult {
  fileName: string;
  data: Buffer;
  text: string;
  mode: 'sum' | 'daily';
  employees: number;
  lines: number;
  hours: number;
  absenceDays: number;
  /** übergebene Spesen: Zeilen, Summe, Einträge (werden nach dem Speichern als übergeben markiert) */
  expenseLines: number;
  expenseAmount: number;
  expenseIds: number[];
  /** Reisekostenvorschüsse: ausgezahlt / mit der Reiseabrechnung verrechnet in diesem Export */
  advancePaidIds: number[];
  advanceSettledIds: number[];
  advanceAmount: number;
  /** Zuschlagsstunden (alle Arten) und ausgezahlte Überstunden; Auszahlungen werden nach dem Speichern als übergeben markiert */
  surchargeHours: number;
  payoutHours: number;
  payoutIds: number[];
  /** Leistungsbonus: Summe in EUR und freigegebene Tagesleistungen (werden nach dem Speichern als übergeben markiert) */
  bonusAmount: number;
  bonusIds: number[];
  /** je Mitarbeiter, was in die Datei geht (für die Vorschau) */
  summary: {
    employee: string;
    pnr: string;
    hours: number;
    surcharges: { name: string; hours: number }[];
    payoutHours: number;
    bonus: number;
    centers: { center: string; hours: number }[];
    expenses: number;
  }[];
  warnings: string[];
}

type Row = Record<string, unknown>;

/** @param month erster Tag des Abrechnungsmonats (JJJJ-MM-01) */
export async function buildLodasExport(tx: Tx, companyId: number, month: string): Promise<LodasResult> {
  if (!/^\d{4}-\d{2}-01$/.test(month)) throw new UserError('Abrechnungsmonat fehlt', 400, { month: 'Monat wählen' });
  const q = async (s: ReturnType<typeof sql>) => (await tx.execute(s)).rows as Row[];
  const [company] = await q(sql`
    SELECT name, datev_consultant_number AS berater, datev_client_number AS mandant, lodas_hours_wage_type AS la_hours,
           lodas_hours_mode AS mode, lodas_overtime_wage_type AS la_overtime, lodas_bonus_wage_type AS la_bonus, lodas_cost_centers AS cost_centers,
           lodas_default_cost_center AS default_center, (${month}::date + interval '1 month' - interval '1 day')::date::text AS last
    FROM companies WHERE id = ${companyId}`);
  if (!company) throw new UserError('Unternehmen nicht gefunden', 404);
  const berater = String(company.berater ?? '').trim();
  const mandant = String(company.mandant ?? '').trim();
  if (!/^\d{4,7}$/.test(berater) || !/^\d{1,5}$/.test(mandant)) {
    throw new UserError('Für LODAS bitte unter Einstellungen › Unternehmen die DATEV-Beraternummer (4–7 Ziffern) und Mandantennummer (1–5 Ziffern) eintragen', 400);
  }
  const last = String(company.last);
  const mode = company.mode === 'daily' ? 'daily' : 'sum';
  const laHours = company.la_hours ? String(company.la_hours) : null;
  const laOvertime = company.la_overtime ? String(company.la_overtime) : null;
  const laBonus = company.la_bonus ? String(company.la_bonus) : null;
  const defaultCenter = company.default_center ? String(company.default_center) : null;
  // Kostenstellen gehen nur mit Monatssumme (im Kalendarium gibt es kein Kostenstellenfeld)
  const centers = Boolean(company.cost_centers) && mode === 'sum';
  const warnings: string[] = [];
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  if (company.cost_centers && mode === 'daily') warnings.push('Kostenstellen werden nur bei „Stunden als Monatssumme“ übergeben – bei „Je Tag“ bleiben sie weg.');
  if (last >= today) warnings.push(`Der Monat ist noch nicht abgeschlossen (bis ${de(last)}) – Zeiten und Abwesenheiten können sich noch ändern.`);

  // beschäftigt im Monat
  const emps = await q(sql`
    SELECT id, full_name AS name, personnel_number AS pnr, wage_type, weekly_hours::float AS weekly, work_days, surcharge_eligible
    FROM employees
    WHERE company_id = ${companyId} AND (entry_date IS NULL OR entry_date <= ${last}::date) AND (exit_date IS NULL OR exit_date >= ${month}::date)
      AND (active OR exit_date >= ${month}::date)
    ORDER BY personnel_number NULLS LAST, full_name`);

  const days = await q(sql`
    SELECT employee_id, day::text AS day, net_minutes, flags, reviewed
    FROM attendance_days WHERE company_id = ${companyId} AND day BETWEEN ${month}::date AND ${last}::date ORDER BY day`);

  const absences = await q(sql`
    SELECT l.employee_id, d.day::text AS day, d.fraction::float AS fraction, t.name AS type, t.lodas_absence_key AS as_kal,
           t.lodas_wage_type AS la, l.certificate_required AND NOT l.certificate_received AS cert_missing, l.name AS leave
    FROM leaves l
    JOIN leave_types t ON t.id = l.type_id
    CROSS JOIN LATERAL leave_days_of(l.employee_id, greatest(l.date_from, ${month}::date), least(l.date_to, ${last}::date), l.day_part) d
    WHERE l.company_id = ${companyId} AND l.active AND l.state = 'approved' AND l.date_from <= ${last}::date AND l.date_to >= ${month}::date
    ORDER BY d.day`);

  const open = await q(sql`
    SELECT e.full_name AS name, l.name AS leave FROM leaves l JOIN employees e ON e.id = l.employee_id
    WHERE l.company_id = ${companyId} AND l.active AND l.state = 'requested' AND l.date_from <= ${last}::date AND l.date_to >= ${month}::date`);
  for (const o of open) warnings.push(`Noch nicht entschieden: ${o.leave} (${o.name}) – nicht übergeben.`);

  // Spesen: genehmigt und noch nicht übergeben (auch Nachzügler aus früheren Monaten)
  const expenseRows = await q(sql`
    SELECT x.id, x.employee_id, x.name, x.day::text AS day, x.amount::float AS amount, x.taxfree_amount::float AS taxfree,
           r.name AS rate, r.wage_type, r.wage_type_taxable, pr.cost_center AS center
    FROM expenses x LEFT JOIN expense_rates r ON r.id = x.rate_id LEFT JOIN projects pr ON pr.id = x.project_id
    WHERE x.company_id = ${companyId} AND x.active AND x.state = 'approved' AND x.exported_in IS NULL AND x.day <= ${last}::date
    ORDER BY x.day, x.id`);
  const openExpenses = await q(sql`
    SELECT e.full_name AS name, x.name AS expense FROM expenses x JOIN employees e ON e.id = x.employee_id
    WHERE x.company_id = ${companyId} AND x.active AND x.state = 'submitted' AND x.day <= ${last}::date`);
  for (const o of openExpenses) warnings.push(`Noch nicht geprüft: ${o.expense} (${o.name}) – nicht übergeben.`);

  // Zuschlagsarten und Überstundenauszahlungen
  const rules = await q(sql`
    SELECT id, name, wage_type FROM payroll_surcharges WHERE active AND (company_id IS NULL OR company_id = ${companyId}) ORDER BY sequence, id`);
  const payouts = await q(sql`
    SELECT p.id, p.employee_id, p.hours::float AS hours FROM overtime_payouts p
    WHERE p.company_id = ${companyId} AND p.active AND p.state = 'approved' AND p.exported_in IS NULL AND p.month <= ${month}::date ORDER BY p.id`);
  const openPayouts = await q(sql`
    SELECT name FROM overtime_payouts WHERE company_id = ${companyId} AND active AND state = 'requested' AND month <= ${month}::date`);
  for (const o of openPayouts) warnings.push(`Noch nicht entschieden: ${o.name} – nicht übergeben.`);

  // Leistungsbonus: freigegebene Tagesleistungen bis Monatsende, noch nicht übergeben
  const bonuses = await q(sql`
    SELECT o.id, o.employee_id, o.bonus_amount::float AS amount FROM work_outputs o
    WHERE o.company_id = ${companyId} AND o.active AND o.state = 'approved' AND o.exported_in IS NULL AND o.day <= ${last}::date ORDER BY o.id`);
  const openBonus = await q(sql`
    SELECT count(*)::int AS n, coalesce(sum(bonus_amount), 0)::float AS amount FROM work_outputs
    WHERE company_id = ${companyId} AND active AND state = 'entered' AND bonus_amount > 0 AND day <= ${last}::date`);
  if (Number(openBonus[0]?.n)) warnings.push(`Noch nicht freigegeben: ${openBonus[0].n} Tagesleistungen mit Bonus (zusammen ${eurDe(Number(openBonus[0].amount))} EUR) – nicht übergeben.`);

  // Reisekostenvorschüsse: genehmigt und noch nicht ausgezahlt; ausgezahlte noch nicht verrechnete samt Stand der Reise
  const advRates = await q(sql`
    SELECT DISTINCT ON (code) code, wage_type FROM expense_rates
    WHERE code IN ('advance', 'advance_offset') AND active AND valid_from <= current_date AND (company_id IS NULL OR company_id = ${companyId})
    ORDER BY code, (company_id IS NULL), valid_from DESC`);
  const advWage = (code: string) => (advRates.find((r) => r.code === code)?.wage_type as string | null) ?? null;
  const advances = await q(sql`
    SELECT a.id, a.employee_id, a.amount::float AS amount, a.name, a.exported_in IS NOT NULL AS paid, t.planned,
           coalesce((SELECT jsonb_agg(jsonb_build_object('id', x.id, 'state', x.state, 'exported', x.exported_in IS NOT NULL)) FROM expenses x
                     WHERE x.trip_id = a.trip_id AND x.active AND x.state <> 'cancelled'), '[]'::jsonb) AS entries
    FROM expense_advances a JOIN expense_trips t ON t.id = a.trip_id
    WHERE a.company_id = ${companyId} AND a.active AND a.state = 'approved' AND a.settled_in IS NULL`);

  const previous = await q(sql`
    SELECT to_char(created_at AT TIME ZONE 'Europe/Berlin', 'DD.MM.YYYY HH24:MI') AS at FROM payroll_exports
    WHERE company_id = ${companyId} AND month = ${month}::date ORDER BY id DESC LIMIT 1`);
  if (previous.length) warnings.push(`Für diesen Monat gab es schon einen Export (${previous[0].at}). In LODAS nur einmal einlesen bzw. den alten Import vorher entfernen.`);

  const SATZ_KAL = '20';
  const SATZ_STD = '21';
  const SATZ_KST = '22';
  const period = de(month);
  const body: string[] = [];
  const missingKey = new Map<string, number>();
  let exported = 0;
  let totalMinutes = 0;
  let absenceDays = 0;
  let expenseLines = 0;
  let expenseAmount = 0;
  const expenseIds: number[] = [];
  const advancePaidIds: number[] = [];
  const advanceSettledIds: number[] = [];
  let advanceAmount = 0;
  const noWage = new Map<string, number>();
  let surchargeMinutes = 0;
  let payoutHours = 0;
  const payoutIds: number[] = [];
  const bonusIds: number[] = [];
  let bonusAmount = 0;
  let noBonusWage = 0;
  const noSurchargeWage = new Map<string, number>();
  const summary: LodasResult['summary'] = [];
  let noCenter = 0;
  let noPayoutWage = 0;

  for (const e of emps) {
    const id = Number(e.id);
    const myDays = days.filter((d) => Number(d.employee_id) === id);
    const myAbs = absences.filter((a) => Number(a.employee_id) === id);
    const hourly = e.wage_type === 'hourly';
    // Automatisch beendete, nicht abgemeldete (Zeit nur angenommen) und ohne Netz gestempelte Tage (Zeit von der Uhr des Handys)
    // gehen erst nach der Prüfung in die Stunden
    const held = (d: Row) => !d.reviewed && (d.flags as string[]).some((f) => ['open', 'auto', 'offline'].includes(f));
    const worked = myDays.filter((d) => Number(d.net_minutes) > 0 && !(hourly && held(d)));
    const heldDays = hourly ? myDays.filter((d) => Number(d.net_minutes) > 0 && held(d)).length : 0;
    if (heldDays) warnings.push(`${e.name}: ${heldDays} ${heldDays === 1 ? 'Tag' : 'Tage'} automatisch beendet, nicht abgemeldet oder ohne Netz gestempelt – Stunden nicht übergeben, bis der Tag geprüft ist.`);
    const myExp = expenseRows.filter((x) => Number(x.employee_id) === id);
    const myAdv = advances.filter((a) => Number(a.employee_id) === id);
    const myPay = payouts.filter((p) => Number(p.employee_id) === id);
    const myBonus = bonuses.filter((b) => Number(b.employee_id) === id);
    let mySur: { id: number; minutes: number }[] = [];
    if (rules.length && e.surcharge_eligible !== false) {
      mySur = (await q(sql`SELECT surcharge_id AS id, sum(minutes)::int AS minutes FROM payroll_surcharge_minutes(${id}, ${month}::date, ${last}::date) GROUP BY 1`)).map((r) => ({ id: Number(r.id), minutes: Number(r.minutes) }));
      // hält die Datenbankfunktion zurück, auch bei Gehalt
      const n = myDays.filter((d) => !d.reviewed && (d.flags as string[]).includes('offline')).length;
      if (n) warnings.push(`${e.name}: ${n} ${n === 1 ? 'Tag' : 'Tage'} ohne Netz gestempelt – etwaige Zuschläge nicht übergeben, bis der Tag geprüft ist.`);
    }
    if (!(hourly && worked.length) && !myAbs.length && !myExp.length && !myAdv.length && !mySur.length && !myPay.length && !myBonus.length) continue;

    const pnr = String(e.pnr ?? '').trim();
    if (!/^\d{1,5}$/.test(pnr)) {
      warnings.push(`${e.name}: Personalnummer „${pnr || '–'}“ passt nicht zu LODAS (1–5 Ziffern) – nicht übergeben.`);
      continue;
    }
    const lines: string[] = [];
    const centerSummary: { center: string; hours: number }[] = [];
    const surSummary: { name: string; hours: number }[] = [];
    let payoutSummary = 0;
    let bonusSummary = 0;
    let expenseSummary = 0;

    // Arbeitsstunden (nur Stundenlöhner)
    if (hourly && worked.length) {
      if (!laHours) throw new UserError('Für LODAS fehlt die Lohnart für Arbeitsstunden (Einstellungen › Unternehmen › „LODAS: Lohnart Arbeitsstunden“)', 400);
      const sum = worked.reduce((n, d) => n + Number(d.net_minutes), 0);
      totalMinutes += sum;
      if (centers) {
        // zurückgehaltene Tage auch hier weglassen, sonst landen die übrigen Stunden auf den falschen Kostenstellen
        const split = (
          await q(
            heldDays
              ? sql`SELECT x.cost_center, sum(x.minutes)::float AS minutes FROM unnest(${`{${worked.map((d) => d.day).join(',')}}`}::date[]) t(day)
                    CROSS JOIN LATERAL payroll_cost_center_minutes(${id}, t.day, t.day) x GROUP BY 1 ORDER BY 1 NULLS LAST`
              : sql`SELECT cost_center, minutes::float AS minutes FROM payroll_cost_center_minutes(${id}, ${month}::date, ${last}::date)`,
          )
        ).map((r) => ({
          center: (r.cost_center as string | null) ?? defaultCenter,
          minutes: Number(r.minutes),
        }));
        // je Kostenstelle auf ganze Minuten runden; die Rundungsdifferenz bekommt die größte
        const byCenter = new Map<string | null, number>();
        for (const x of split) byCenter.set(x.center, (byCenter.get(x.center) ?? 0) + x.minutes);
        const rounded = [...byCenter].map(([center, m]) => ({ center, m: Math.round(m) }));
        const diff = sum - rounded.reduce((n, x) => n + x.m, 0);
        if (rounded.length && diff) rounded.sort((a, b) => b.m - a.m)[0].m += diff;
        for (const x of rounded) {
          if (x.m <= 0) continue;
          if (x.center) lines.push([SATZ_KST, period, pnr, hoursDe(x.m), '01', laHours, x.center].join(';') + ';');
          else {
            noCenter++;
            lines.push([SATZ_STD, period, pnr, hoursDe(x.m), '01', laHours].join(';') + ';');
          }
          centerSummary.push({ center: x.center ?? 'ohne', hours: Math.round(x.m / 0.6) / 100 });
        }
      } else if (mode === 'sum') {
        lines.push([SATZ_STD, period, pnr, hoursDe(sum), '01', laHours].join(';') + ';');
      } else {
        for (const d of worked) {
          const day = String(d.day);
          lines.push([SATZ_KAL, period, pnr, day.slice(8, 10), pad(isoWeek(day)), WEEKDAY[new Date(`${day}T12:00:00Z`).getUTCDay()], hoursDe(Number(d.net_minutes)), laHours, ''].join(';') + ';');
        }
      }
    }

    // Abwesenheiten je Arbeitstag im Kalendarium
    const target = e.weekly && String(e.work_days ?? '').length ? (Number(e.weekly) * 60) / String(e.work_days).length : 0;
    if (myAbs.length && !target) warnings.push(`${e.name}: keine Wochenarbeitszeit – Abwesenheiten ohne Stunden übergeben.`);
    for (const a of myAbs) {
      if (!a.as_kal) {
        missingKey.set(String(a.type), (missingKey.get(String(a.type)) ?? 0) + Number(a.fraction));
        continue;
      }
      const day = String(a.day);
      const minutes = Math.round(target * Number(a.fraction));
      absenceDays += Number(a.fraction);
      lines.push(
        [SATZ_KAL, period, pnr, day.slice(8, 10), pad(isoWeek(day)), WEEKDAY[new Date(`${day}T12:00:00Z`).getUTCDay()], minutes ? hoursDe(minutes) : '', hourly && a.la ? String(a.la) : '', String(a.as_kal)].join(
          ';',
        ) + ';',
      );
    }
    // Spesen: Beträge je Lohnart; ein Eintrag geht nur ganz oder gar nicht (sonst ginge ein Teil verloren)
    const sums = new Map<string, number>();
    for (const x of myExp) {
      const rest = Math.round((Number(x.amount) - Number(x.taxfree)) * 100) / 100;
      const free = Number(x.taxfree);
      if ((free > 0 && !x.wage_type) || (rest > 0 && !x.wage_type_taxable)) {
        const key = String(x.rate ?? 'ohne Satz') + (free > 0 && !x.wage_type ? ' (steuerfrei)' : ' (steuerpflichtiger Rest)');
        noWage.set(key, (noWage.get(key) ?? 0) + 1);
        continue;
      }
      const center = centers ? ((x.center as string | null) || defaultCenter) : null;
      const key = (la: string) => `${la}|${center ?? ''}`;
      if (free > 0) sums.set(key(String(x.wage_type)), (sums.get(key(String(x.wage_type))) ?? 0) + free);
      if (rest > 0) sums.set(key(String(x.wage_type_taxable)), (sums.get(key(String(x.wage_type_taxable))) ?? 0) + rest);
      expenseIds.push(Number(x.id));
      expenseAmount += Number(x.amount);
      expenseSummary += Number(x.amount);
    }
    for (const [k, sum] of sums) {
      const [la, center] = k.split('|');
      lines.push((center ? [SATZ_KST, period, pnr, eurDe(sum), '02', la, center] : [SATZ_STD, period, pnr, eurDe(sum), '02', la]).join(';') + ';');
      expenseLines++;
    }
    // Zuschläge (Stunden je Zuschlagsart, Monatssumme)
    const surByWage = new Map<string, number>();
    for (const sx of mySur) {
      const rule = rules.find((r) => Number(r.id) === sx.id);
      if (!rule) continue;
      surSummary.push({ name: String(rule.name), hours: Math.round(sx.minutes / 0.6) / 100 });
      if (!rule.wage_type) {
        noSurchargeWage.set(String(rule.name), (noSurchargeWage.get(String(rule.name)) ?? 0) + sx.minutes);
        continue;
      }
      surByWage.set(String(rule.wage_type), (surByWage.get(String(rule.wage_type)) ?? 0) + sx.minutes);
      surchargeMinutes += sx.minutes;
    }
    for (const [la, m] of surByWage) lines.push([SATZ_STD, period, pnr, hoursDe(m), '01', la].join(';') + ';');
    // Überstundenauszahlung
    for (const pay of myPay) {
      if (!laOvertime) {
        noPayoutWage++;
        continue;
      }
      lines.push([SATZ_STD, period, pnr, Number(pay.hours).toFixed(2).replace('.', ','), '01', laOvertime].join(';') + ';');
      payoutIds.push(Number(pay.id));
      payoutHours += Number(pay.hours);
      payoutSummary += Number(pay.hours);
    }
    // Leistungsbonus (Betrag, Monatssumme)
    if (myBonus.length) {
      const sumBonus = Math.round(myBonus.reduce((n, b) => n + Number(b.amount), 0) * 100) / 100;
      if (!laBonus) noBonusWage++;
      else {
        if (sumBonus > 0) lines.push([SATZ_STD, period, pnr, eurDe(sumBonus), '02', laBonus].join(';') + ';');
        for (const b of myBonus) bonusIds.push(Number(b.id));
        bonusAmount += sumBonus;
        bonusSummary += sumBonus;
      }
    }
    // Vorschüsse: Auszahlung (einmal) und – wenn die Reise vollständig genehmigt und übergeben ist – Verrechnung
    for (const a of myAdv) {
      const pay = advWage('advance');
      const off = advWage('advance_offset');
      let paid = Boolean(a.paid);
      if (!paid) {
        if (!pay) {
          warnings.push(`${e.name}: ${a.name} nicht übergeben – für den Satz „Reisekostenvorschuss: Auszahlung“ fehlt die LODAS-Lohnart (Spesen › Sätze).`);
          continue;
        }
        lines.push([SATZ_STD, period, pnr, eurDe(Number(a.amount)), '02', pay].join(';') + ';');
        advancePaidIds.push(Number(a.id));
        advanceAmount += Number(a.amount);
        paid = true;
      }
      const entries = a.entries as { id: number; state: string; exported: boolean }[];
      const settled = !a.planned && entries.length > 0 && entries.every((x) => x.state === 'approved' && (x.exported || expenseIds.includes(Number(x.id))));
      if (paid && settled) {
        if (!off) {
          warnings.push(`${e.name}: ${a.name} nicht verrechnet – für den Satz „Reisekostenvorschuss: Verrechnung“ fehlt die LODAS-Lohnart (Spesen › Sätze).`);
          continue;
        }
        lines.push([SATZ_STD, period, pnr, eurDe(Number(a.amount)), '02', off].join(';') + ';');
        advanceSettledIds.push(Number(a.id));
      }
    }

    const cert = [...new Set(myAbs.filter((a) => a.cert_missing).map((a) => String(a.leave)))];
    for (const c of cert) warnings.push(`${e.name}: ${c} – AU noch nicht eingegangen.`);

    const unchecked = myDays.filter((d) => !d.reviewed && (d.flags as string[]).some((f) => ['open', 'auto', 'offline', 'missing'].includes(f))).length;
    if (unchecked) warnings.push(`${e.name}: ${unchecked} ${unchecked === 1 ? 'Tag' : 'Tage'} mit offenen Hinweisen (nicht abgemeldet, automatisch beendet, ohne Netz gestempelt oder keine Anwesenheit) – bitte in der Tagesübersicht prüfen.`);

    if (lines.length) {
      body.push(...lines);
      exported++;
    }
    summary.push({
      employee: String(e.name),
      pnr,
      hours: hourly ? Math.round(worked.reduce((n, d) => n + Number(d.net_minutes), 0) / 0.6) / 100 : 0,
      surcharges: surSummary,
      payoutHours: payoutSummary,
      bonus: Math.round(bonusSummary * 100) / 100,
      centers: centerSummary,
      expenses: Math.round(expenseSummary * 100) / 100,
    });
  }
  if (noBonusWage) warnings.push(`Für den Leistungsbonus fehlt die LODAS-Lohnart (Einstellungen › Unternehmen) – bei ${noBonusWage} ${noBonusWage === 1 ? 'Mitarbeiter' : 'Mitarbeitern'} nicht übergeben, der Bonus bleibt offen.`);
  for (const [rate, n] of noWage) {
    warnings.push(`Spesensatz „${rate}“ hat keine LODAS-Lohnart – ${n} ${n === 1 ? 'Eintrag' : 'Einträge'} nicht übergeben (Spesen › Sätze); sie bleiben für den nächsten Export offen.`);
  }
  for (const [name, m] of noSurchargeWage) {
    warnings.push(`Zuschlagsart „${name}“ hat keine LODAS-Lohnart – ${hoursDe(m).replace(',00', '')} Std. nicht übergeben (Zeiterfassung › Zuschläge).`);
  }
  if (noPayoutWage) warnings.push(`Für ausgezahlte Überstunden fehlt die LODAS-Lohnart (Einstellungen › Unternehmen) – ${noPayoutWage} ${noPayoutWage === 1 ? 'Auszahlung' : 'Auszahlungen'} nicht übergeben, sie bleiben offen.`);
  if (noCenter) warnings.push(`${noCenter} ${noCenter === 1 ? 'Stundenbuchung' : 'Stundenbuchungen'} ohne Kostenstelle (kein Einsatz auf einem Projekt mit Kostenstelle, keine Standard-Kostenstelle) – ohne Kostenstelle übergeben.`);
  for (const [type, n] of missingKey) {
    warnings.push(`Abwesenheitsart „${type}“ hat keinen LODAS-Ausfallschlüssel – ${String(n).replace('.', ',')} Tage nicht übergeben (Zeiterfassung › Abwesenheitsarten).`);
  }

  const text =
    [
      '[Allgemein]',
      'Ziel=LODAS',
      'Version_SST=1.0',
      `BeraterNr=${berater}`,
      `MandantenNr=${mandant}`,
      'Datumsformat=TT.MM.JJJJ',
      'Feldtrennzeichen=;',
      'Zahlenkomma=,',
      'Stringbegrenzer="',
      '',
      '[Satzbeschreibung]',
      `${SATZ_KAL};u_lod_bwd_buchung_kalendarium;abrechnung_zeitraum#bwd;pnr#bwd;kalendertag#bwd;kalenderwoche#bwd;wochentag#kal;stunden_pro_tag#bwd;la_eigene#bwd;as_kal#bwd;`,
      `${SATZ_STD};u_lod_bwd_buchung_standard;abrechnung_zeitraum#bwd;pnr#bwd;bs_wert_butab#bwd;bs_nr#bwd;la_eigene#bwd;`,
      ...(centers ? [`${SATZ_KST};u_lod_bwd_buchung_standard;abrechnung_zeitraum#bwd;pnr#bwd;bs_wert_butab#bwd;bs_nr#bwd;la_eigene#bwd;kostenstelle#bwd;`] : []),
      '',
      '[Bewegungsdaten]',
      ...body,
      '',
      `* Kraken – ${String(company.name)} – Abrechnungsmonat ${month.slice(5, 7)}/${month.slice(0, 4)}`,
      `* ${exported} Mitarbeiter, Spesen ${eurDe(expenseAmount)} EUR (${expenseIds.length} ${expenseIds.length === 1 ? 'Eintrag' : 'Einträge'})${advancePaidIds.length || advanceSettledIds.length ? `, Vorschüsse: ${advancePaidIds.length} ausgezahlt (${eurDe(advanceAmount)} EUR), ${advanceSettledIds.length} verrechnet` : ''}, Arbeitsstunden ${hoursDe(totalMinutes)} (${mode === 'sum' ? 'Monatssumme' : 'je Tag'}), Zuschlagsstunden ${hoursDe(surchargeMinutes)}, ausgezahlte Überstunden ${payoutHours.toFixed(2).replace('.', ',')}${bonusIds.length ? `, Leistungsbonus ${eurDe(bonusAmount)} EUR` : ''}, Abwesenheitstage ${String(absenceDays).replace('.', ',')}`,
      ...warnings.map((w) => `* Hinweis: ${w}`),
    ].join('\r\n') + '\r\n';

  return {
    fileName: `LODAS_${berater}_${mandant}_${month.slice(0, 7)}.txt`,
    data: cp1252(text),
    text,
    mode,
    employees: exported,
    lines: body.length,
    hours: Math.round(totalMinutes / 0.6) / 100,
    absenceDays,
    expenseLines,
    expenseAmount: Math.round(expenseAmount * 100) / 100,
    expenseIds,
    advancePaidIds,
    advanceSettledIds,
    advanceAmount: Math.round(advanceAmount * 100) / 100,
    surchargeHours: Math.round(surchargeMinutes / 0.6) / 100,
    payoutHours: Math.round(payoutHours * 100) / 100,
    payoutIds,
    bonusAmount: Math.round(bonusAmount * 100) / 100,
    bonusIds,
    summary,
    warnings,
  };
}
