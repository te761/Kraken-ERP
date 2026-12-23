/**
 * Arbeitszeitnachweis (Monatsliste) je Mitarbeiter als PDF: jeder Kalendertag mit Kommen/Gehen, Pause, Arbeitszeit,
 * Abwesenheit/Feiertag, Soll, Differenz und Hinweisen; darunter Summen, Zeitkonto, Urlaub/Krankheit und Unterschriftsfelder.
 * Mehrere Mitarbeiter = eine Datei, je Mitarbeiter eine neue Seite. Alle Werte kommen aus der Datenbank (Tagesübersicht).
 */
import type { Content, TableCell, TDocumentDefinitions } from 'pdfmake/interfaces';
import pdfmake = require('pdfmake');
import { sql } from 'drizzle-orm';
import { BRAND, GREY, mm } from '../core/pdf';
import type { Tx } from '../db/client';

const MONTHS = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
const WEEKDAY = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];
const FLAG_SHORT: Record<string, string> = {
  early: 'vor Arbeitsbeginn',
  open: 'nicht abgemeldet',
  auto: 'automatisch beendet',
  offline: 'ohne Netz gestempelt',
  over10h: 'über 10 Std.',
  rest: 'Ruhezeit < 11 Std.',
  sunday_holiday: 'So./Feiertag',
  missing: 'fehlt',
  leave_work: 'gearbeitet trotz Abwesenheit',
};

/** Minuten als 8:05, mit Vorzeichen für Differenzen */
function hm(m: number | null | undefined, signed = false) {
  if (m === null || m === undefined) return '';
  const neg = m < 0;
  const a = Math.abs(Math.round(m));
  const t = `${Math.floor(a / 60)}:${String(a % 60).padStart(2, '0')}`;
  return neg ? `−${t}` : signed && a > 0 ? `+${t}` : t;
}
const num = (x: number) => x.toLocaleString('de-DE', { maximumFractionDigits: 1 });

type Row = Record<string, unknown>;

interface Sheet {
  employee: Row;
  company: Row;
  days: Row[];
  totals: { target: number; net: number; credit: number; balance: number; account: number; vacation: number; sick: number; open: number };
  vacationLeft: number | null;
  year: number;
}

async function loadSheet(tx: Tx, employeeId: number, month: string): Promise<Sheet | null> {
  const q = async (s: ReturnType<typeof sql>) => (await tx.execute(s)).rows as Row[];
  const [emp] = await q(sql`
    SELECT e.id, e.full_name AS name, e.personnel_number AS pnr, e.weekly_hours::float AS weekly, e.work_days, e.job_title,
           d.name AS department, e.company_id, e.wage_type, e.holiday_state
    FROM employees e LEFT JOIN departments d ON d.id = e.department_id WHERE e.id = ${employeeId}`);
  if (!emp) return null;
  const [company] = await q(sql`SELECT name, street, zip, city, holiday_state FROM companies WHERE id = coalesce(${emp.company_id}::int, (SELECT min(id) FROM companies))`);
  const days = await q(sql`
    SELECT g::date::text AS day, extract(isodow FROM g)::int AS dow,
           ad.worked_minutes, ad.break_minutes, ad.deducted_minutes, ad.net_minutes, ad.target_minutes, ad.balance_minutes,
           ad.leave_minutes, ad.flags, ad.reviewed,
           coalesce(ad.holiday, kraken_holiday(g::date, ${emp.holiday_state ?? company.holiday_state})) AS holiday,
           coalesce(ad.leave_name, (
             SELECT t.name || CASE l.day_part WHEN 'am' THEN ' (vorm.)' WHEN 'pm' THEN ' (nachm.)' ELSE '' END
             FROM leaves l JOIN leave_types t ON t.id = l.type_id
             WHERE l.employee_id = ${employeeId} AND l.active AND l.state = 'approved' AND g::date BETWEEN l.date_from AND l.date_to
               AND kraken_is_workday(${employeeId}, g::date) LIMIT 1)) AS leave,
           (SELECT string_agg(to_char(a.check_in AT TIME ZONE 'Europe/Berlin', 'HH24:MI') || '–' ||
                              coalesce(to_char(a.check_out AT TIME ZONE 'Europe/Berlin', 'HH24:MI'), '…'), ', ' ORDER BY a.check_in)
              FROM attendances a WHERE a.employee_id = ${employeeId} AND a.active AND kraken_local_day(a.check_in) = g::date) AS stamps
    FROM generate_series(${month}::date, (${month}::date + interval '1 month' - interval '1 day'), interval '1 day') g
    LEFT JOIN attendance_days ad ON ad.employee_id = ${employeeId} AND ad.day = g::date
    ORDER BY g`);
  const year = Number(month.slice(0, 4));
  const [acc] = await q(sql`
    SELECT attendance_account(${employeeId}, least((${month}::date + interval '1 month')::date, kraken_local_day(now()))) AS account`);
  const [abs] = await q(sql`
    SELECT coalesce(sum(d.fraction) FILTER (WHERE t.deducts_vacation), 0)::float AS vacation,
           coalesce(sum(d.fraction) FILTER (WHERE t.kind IN ('sick', 'child_sick')), 0)::float AS sick
    FROM leaves l JOIN leave_types t ON t.id = l.type_id
    CROSS JOIN LATERAL leave_days_of(l.employee_id, greatest(l.date_from, ${month}::date),
                                     least(l.date_to, (${month}::date + interval '1 month' - interval '1 day')::date), l.day_part) d
    WHERE l.employee_id = ${employeeId} AND l.active AND l.state = 'approved'
      AND l.date_from <= (${month}::date + interval '1 month' - interval '1 day')::date AND l.date_to >= ${month}::date`);
  const [bal] = await q(sql`SELECT remaining::float AS remaining FROM leave_vacation_balance(${employeeId}::int, ${year}::int)`);
  const n = (k: string) => days.reduce((s, d) => s + Number(d[k] ?? 0), 0);
  return {
    employee: emp,
    company,
    days,
    year,
    vacationLeft: bal ? Number(bal.remaining) : null,
    totals: {
      target: n('target_minutes'),
      net: n('net_minutes'),
      credit: n('leave_minutes'),
      balance: n('balance_minutes'),
      account: Number(acc?.account ?? 0),
      vacation: Number(abs?.vacation ?? 0),
      sick: Number(abs?.sick ?? 0),
      open: days.filter((d) => !d.reviewed && ((d.flags as string[] | null) ?? []).some((f) => ['open', 'auto', 'offline', 'missing'].includes(f))).length,
    },
  };
}

function sheetContent(s: Sheet, month: string, first: boolean): Content[] {
  const m = Number(month.slice(5, 7));
  const e = s.employee;
  const head = (t: string, align: 'left' | 'right' = 'left'): TableCell => ({ text: t, bold: true, color: '#ffffff', fillColor: BRAND, alignment: align, fontSize: 7.5 });
  const body: TableCell[][] = [
    [head('Tag'), head('Kommen – Gehen'), head('Pause', 'right'), head('Arbeitszeit', 'right'), head('Abwesenheit / Feiertag'), head('Angerechnet', 'right'), head('Soll', 'right'), head('Differenz', 'right'), head('Hinweise')],
  ];
  for (const d of s.days) {
    const day = String(d.day);
    const off = Number(d.dow) >= 6 || !!d.holiday;
    const fill = off ? '#eef2f2' : undefined;
    const flags = ((d.flags as string[] | null) ?? []).filter((f) => FLAG_SHORT[f]).map((f) => FLAG_SHORT[f]);
    const pause = Number(d.break_minutes ?? 0) + Number(d.deducted_minutes ?? 0);
    const cell = (text: string, align: 'left' | 'right' = 'left', extra: Partial<TableCell & object> = {}): TableCell => ({ text, alignment: align, fillColor: fill, ...extra }) as TableCell;
    const bal = d.balance_minutes === null || d.balance_minutes === undefined ? null : Number(d.balance_minutes);
    body.push([
      cell(`${WEEKDAY[new Date(`${day}T12:00:00Z`).getUTCDay()]} ${day.slice(8, 10)}.${day.slice(5, 7)}.`),
      cell(String(d.stamps ?? '')),
      cell(pause ? hm(pause) : '', 'right'),
      cell(Number(d.net_minutes ?? 0) ? hm(Number(d.net_minutes)) : '', 'right', { bold: true }),
      cell([d.leave, d.holiday].filter(Boolean).join(' · ')),
      cell(Number(d.leave_minutes ?? 0) ? hm(Number(d.leave_minutes)) : '', 'right'),
      cell(Number(d.target_minutes ?? 0) ? hm(Number(d.target_minutes)) : '', 'right'),
      cell(bal ? hm(bal, true) : '', 'right', bal && bal < 0 ? { color: '#b42318' } : {}),
      cell(flags.join(', '), 'left', { color: GREY }),
    ]);
  }
  const t = s.totals;
  body.push([
    { text: 'Summe', bold: true, colSpan: 3 },
    {},
    {},
    { text: hm(t.net), bold: true, alignment: 'right' },
    { text: '' },
    { text: t.credit ? hm(t.credit) : '', alignment: 'right', bold: true },
    { text: hm(t.target), alignment: 'right', bold: true },
    { text: hm(t.balance, true), alignment: 'right', bold: true },
    { text: '' },
  ]);

  const facts: [string, string][] = [
    ['Arbeitszeit (netto, nach Pausen)', `${hm(t.net)} Std.`],
    ['Abwesenheit angerechnet', `${hm(t.credit)} Std.`],
    ['Soll', `${hm(t.target)} Std.`],
    ['Differenz im Monat', `${hm(t.balance, true)} Std.`],
    ['Zeitkonto am Monatsende', `${hm(t.account, true)} Std.`],
    ['Urlaub im Monat', `${num(t.vacation)} ${t.vacation === 1 ? 'Tag' : 'Tage'}`],
    ['Krankheit im Monat', `${num(t.sick)} ${t.sick === 1 ? 'Tag' : 'Tage'}`],
    ...(s.vacationLeft !== null ? ([[`Resturlaub ${s.year} (Stand heute)`, `${num(s.vacationLeft)} Tage`]] as [string, string][]) : []),
  ];

  return [
    {
      ...(first ? {} : { pageBreak: 'before' as const }),
      columns: [
        { stack: [{ text: String(s.company.name ?? ''), bold: true, fontSize: 9 }, { text: [s.company.street, [s.company.zip, s.company.city].filter(Boolean).join(' ')].filter(Boolean).join(' · '), color: GREY, fontSize: 7.5 }] },
        { text: `${MONTHS[m - 1]} ${month.slice(0, 4)}`, alignment: 'right', fontSize: 9, color: GREY },
      ],
    },
    { text: 'Arbeitszeitnachweis', fontSize: 16, bold: true, color: BRAND, margin: [0, mm(3), 0, mm(1)] },
    {
      stack: [
        { text: [{ text: String(e.name), bold: true }, e.job_title ? `  ·  ${e.job_title}` : '', e.department ? `  ·  ${e.department}` : ''], fontSize: 10 },
        {
          text: [`Personalnr. ${e.pnr ?? '–'}`, `Wochenarbeitszeit ${e.weekly ? `${String(e.weekly).replace('.', ',')} Std.` : '–'}`, `Arbeitstage ${dayNames(String(e.work_days ?? ''))}`].join('   ·   '),
          fontSize: 8,
          color: GREY,
          margin: [0, 1, 0, 0],
        },
      ],
      margin: [0, 0, 0, mm(3)],
    },
    {
      table: { headerRows: 1, widths: [34, '*', 30, 42, 92, 44, 30, 40, 70], body },
      layout: {
        hLineWidth: (i: number, node: { table: { body: unknown[] } }) => (i === 0 || i === 1 || i === node.table.body.length - 1 || i === node.table.body.length ? 0.8 : 0.3),
        vLineWidth: () => 0,
        hLineColor: (i: number) => (i <= 1 ? BRAND : '#c9d3d4'),
        paddingTop: () => 1.6,
        paddingBottom: () => 1.6,
        paddingLeft: () => 3,
        paddingRight: () => 3,
      },
      fontSize: 7.5,
    },
    {
      columns: [
        {
          width: '*',
          table: { widths: ['auto', 'auto'], body: facts.map(([a, b]) => [{ text: a, color: GREY }, { text: b, bold: true, alignment: 'right' }]) },
          layout: 'noBorders',
          fontSize: 8,
        },
        {
          width: 230,
          stack: [
            ...(t.open ? [{ text: `${t.open} ${t.open === 1 ? 'Tag hat' : 'Tage haben'} offene Hinweise (fehlt, nicht abgemeldet, automatisch beendet) – vor dem Unterschreiben klären.`, color: '#b42318', fontSize: 7.5, margin: [0, 0, 0, mm(3)] as [number, number, number, number] }] : []),
            { text: 'Die Zeiten sind vollständig und richtig.', fontSize: 8, margin: [0, 0, 0, mm(10)] },
            {
              columns: [
                { stack: [{ canvas: [{ type: 'line', x1: 0, y1: 0, x2: 105, y2: 0, lineWidth: 0.5 }] }, { text: 'Datum, Mitarbeiter/in', fontSize: 7, color: GREY }] },
                { stack: [{ canvas: [{ type: 'line', x1: 0, y1: 0, x2: 105, y2: 0, lineWidth: 0.5 }] }, { text: 'Datum, Arbeitgeber', fontSize: 7, color: GREY }] },
              ],
              columnGap: 12,
            },
          ],
        },
      ],
      margin: [0, mm(4), 0, 0],
      columnGap: 16,
    },
  ];
}

function dayNames(workDays: string) {
  const n = ['', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];
  return [...workDays].map((c) => n[Number(c)]).filter(Boolean).join(', ') || '–';
}

/** @param month erster Tag des Monats (JJJJ-MM-01) */
export async function buildTimesheetPdf(tx: Tx, employeeIds: number[], month: string): Promise<{ data: Buffer; count: number }> {
  const sheets: Sheet[] = [];
  for (const id of employeeIds) {
    const s = await loadSheet(tx, id, month);
    if (s) sheets.push(s);
  }
  const content: Content[] = sheets.length ? sheets.flatMap((s, i) => sheetContent(s, month, i === 0)) : [{ text: 'Keine Mitarbeiter mit Zeiten in diesem Monat.' }];
  const created = new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Berlin' }).format(new Date());
  const doc: TDocumentDefinitions = {
    pageSize: 'A4',
    pageMargins: [mm(14), mm(12), mm(12), mm(14)],
    defaultStyle: { font: 'Barlow', fontSize: 8, lineHeight: 1.1 },
    info: { title: `Arbeitszeitnachweis ${month.slice(0, 7)}`, creator: 'Kraken ERP' },
    footer: (page: number, pages: number) => ({
      columns: [
        { text: `Erstellt ${created} mit Kraken · Pausen nach ArbZG § 4 (gestempelt oder abgezogen)`, fontSize: 6.5, color: GREY },
        { text: `Seite ${page} von ${pages}`, alignment: 'right', fontSize: 6.5, color: GREY },
      ],
      margin: [mm(14), mm(5), mm(12), 0],
    }),
    content,
  };
  return { data: await pdfmake.createPdf(doc).getBuffer(), count: sheets.length };
}

/** Mitarbeiter mit Zeiten oder Abwesenheiten im Monat (für „alle“) */
export async function employeesWithTime(tx: Tx, companyIds: number[], month: string): Promise<number[]> {
  const ids = `{${companyIds.filter(Number.isInteger).join(',')}}`;
  const rows = (
    await tx.execute(sql`
      SELECT e.id FROM employees e
      WHERE coalesce(e.company_id, (SELECT min(id) FROM companies)) = ANY(${ids}::int[]) AND (
        EXISTS (SELECT 1 FROM attendance_days d WHERE d.employee_id = e.id AND d.day BETWEEN ${month}::date AND (${month}::date + interval '1 month' - interval '1 day'))
        OR EXISTS (SELECT 1 FROM leaves l WHERE l.employee_id = e.id AND l.active AND l.state = 'approved'
                   AND l.date_from <= (${month}::date + interval '1 month' - interval '1 day')::date AND l.date_to >= ${month}::date))
      ORDER BY e.last_name, e.first_name`)
  ).rows as { id: number }[];
  return rows.map((r) => r.id);
}
