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
  warnings: string[];
}

type Row = Record<string, unknown>;

/** @param month erster Tag des Abrechnungsmonats (JJJJ-MM-01) */
export async function buildLodasExport(tx: Tx, companyId: number, month: string): Promise<LodasResult> {
  if (!/^\d{4}-\d{2}-01$/.test(month)) throw new UserError('Abrechnungsmonat fehlt', 400, { month: 'Monat wählen' });
  const q = async (s: ReturnType<typeof sql>) => (await tx.execute(s)).rows as Row[];
  const [company] = await q(sql`
    SELECT name, datev_consultant_number AS berater, datev_client_number AS mandant, lodas_hours_wage_type AS la_hours,
           lodas_hours_mode AS mode, (${month}::date + interval '1 month' - interval '1 day')::date::text AS last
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
  const warnings: string[] = [];
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  if (last >= today) warnings.push(`Der Monat ist noch nicht abgeschlossen (bis ${de(last)}) – Zeiten und Abwesenheiten können sich noch ändern.`);

  // beschäftigt im Monat
  const emps = await q(sql`
    SELECT id, full_name AS name, personnel_number AS pnr, wage_type, weekly_hours::float AS weekly, work_days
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
           r.name AS rate, r.wage_type, r.wage_type_taxable
    FROM expenses x LEFT JOIN expense_rates r ON r.id = x.rate_id
    WHERE x.company_id = ${companyId} AND x.active AND x.state = 'approved' AND x.exported_in IS NULL AND x.day <= ${last}::date
    ORDER BY x.day, x.id`);
  const openExpenses = await q(sql`
    SELECT e.full_name AS name, x.name AS expense FROM expenses x JOIN employees e ON e.id = x.employee_id
    WHERE x.company_id = ${companyId} AND x.active AND x.state = 'submitted' AND x.day <= ${last}::date`);
  for (const o of openExpenses) warnings.push(`Noch nicht geprüft: ${o.expense} (${o.name}) – nicht übergeben.`);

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

  for (const e of emps) {
    const id = Number(e.id);
    const myDays = days.filter((d) => Number(d.employee_id) === id);
    const myAbs = absences.filter((a) => Number(a.employee_id) === id);
    const worked = myDays.filter((d) => Number(d.net_minutes) > 0);
    const hourly = e.wage_type === 'hourly';
    const myExp = expenseRows.filter((x) => Number(x.employee_id) === id);
    const myAdv = advances.filter((a) => Number(a.employee_id) === id);
    if (!(hourly && worked.length) && !myAbs.length && !myExp.length && !myAdv.length) continue;

    const pnr = String(e.pnr ?? '').trim();
    if (!/^\d{1,5}$/.test(pnr)) {
      warnings.push(`${e.name}: Personalnummer „${pnr || '–'}“ passt nicht zu LODAS (1–5 Ziffern) – nicht übergeben.`);
      continue;
    }
    const lines: string[] = [];

    // Arbeitsstunden (nur Stundenlöhner)
    if (hourly && worked.length) {
      if (!laHours) throw new UserError('Für LODAS fehlt die Lohnart für Arbeitsstunden (Einstellungen › Unternehmen › „LODAS: Lohnart Arbeitsstunden“)', 400);
      const sum = worked.reduce((n, d) => n + Number(d.net_minutes), 0);
      totalMinutes += sum;
      if (mode === 'sum') {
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
      if (free > 0) sums.set(String(x.wage_type), (sums.get(String(x.wage_type)) ?? 0) + free);
      if (rest > 0) sums.set(String(x.wage_type_taxable), (sums.get(String(x.wage_type_taxable)) ?? 0) + rest);
      expenseIds.push(Number(x.id));
      expenseAmount += Number(x.amount);
    }
    for (const [la, sum] of sums) {
      lines.push([SATZ_STD, period, pnr, eurDe(sum), '02', la].join(';') + ';');
      expenseLines++;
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

    const unchecked = myDays.filter((d) => !d.reviewed && (d.flags as string[]).some((f) => ['open', 'auto', 'missing'].includes(f))).length;
    if (unchecked) warnings.push(`${e.name}: ${unchecked} ${unchecked === 1 ? 'Tag' : 'Tage'} mit offenen Hinweisen (nicht abgemeldet, automatisch beendet oder keine Anwesenheit) – bitte in der Tagesübersicht prüfen.`);

    if (lines.length) {
      body.push(...lines);
      exported++;
    }
  }
  for (const [rate, n] of noWage) {
    warnings.push(`Spesensatz „${rate}“ hat keine LODAS-Lohnart – ${n} ${n === 1 ? 'Eintrag' : 'Einträge'} nicht übergeben (Spesen › Sätze); sie bleiben für den nächsten Export offen.`);
  }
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
      '',
      '[Bewegungsdaten]',
      ...body,
      '',
      `* Kraken – ${String(company.name)} – Abrechnungsmonat ${month.slice(5, 7)}/${month.slice(0, 4)}`,
      `* ${exported} Mitarbeiter, Spesen ${eurDe(expenseAmount)} EUR (${expenseIds.length} ${expenseIds.length === 1 ? 'Eintrag' : 'Einträge'})${advancePaidIds.length || advanceSettledIds.length ? `, Vorschüsse: ${advancePaidIds.length} ausgezahlt (${eurDe(advanceAmount)} EUR), ${advanceSettledIds.length} verrechnet` : ''}, Arbeitsstunden ${hoursDe(totalMinutes)} (${mode === 'sum' ? 'Monatssumme' : 'je Tag'}), Abwesenheitstage ${String(absenceDays).replace('.', ',')}`,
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
    warnings,
  };
}
