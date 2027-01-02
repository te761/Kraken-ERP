/**
 * Nachkalkulation je Projekt: Erlöse gegen Kosten, damit Projektleitung und Geschäftsführung sehen, was ein Projekt
 * tatsächlich einbringt. Alles wird aus vorhandenen Belegen gelesen – nichts wird gespeichert.
 *
 * Erlöse   gebuchte Ausgangsrechnungen netto, je Position dem Projekt zugeordnet (Auftrag der Position, sonst Aufgabe,
 *          sonst verrechneter Abschlag, sonst Projekt der Rechnung) – Sammelrechnungen verteilen sich so richtig.
 *          Gutschriften (auch Storno) abgezogen; stornierte Rechnungen zählen mit, ihre Storno-Gutschrift hebt sie auf.
 * Lohn     Stunden × Kostensatz (am Mitarbeiter, sonst Vorgabe des Unternehmens). Stunden je Mitarbeiter und Tag wie beim
 *          Lohnexport je Kostenstelle (SQL attendance_project_minutes): gestempelte Arbeitszeit (Tagesübersicht) zählt beim
 *          Projekt, auf das sie in der App gebucht ist; ohne Projekt gestempelte Zeit verteilt sich auf die Einsätze des
 *          Tages nach deren Dauer. Ohne Stempelung zählt die geplante Zeit des Einsatzes, an Abwesenheitstagen nichts,
 *          Zukunft nichts. Tage ohne Einsatz und ohne gebuchte Zeit, aber mit Bautagesbericht (Kolonne): Arbeitszeit des
 *          Berichts. Dazu freigegebene Leistungsboni (Leistungsvorgaben).
 * Material Lagerbewegungen mit Projekt zum Einsatzort oder Ausschuss (zurück ins Lager: abgezogen), bewertet mit dem
 *          Einkaufspreis des Produkts.
 * Fremd-   freigegebene und bezahlte Eingangsrechnungen, Positionen mit Projekt (sonst Projekt der Eingangsrechnung).
 * leistung Ware, die über das Lager kam (Wareneingang mit Lagerbewegung), zählt erst beim Ausgeben als Material.
 * Spesen   genehmigte Spesen mit Projekt (Erstattungsbetrag).
 * Obligo   bestellt, noch nicht als Kosten erfasst: freigegebene/bestellte/gelieferte Bestellungen – Lagerware bis zum
 *          Wareneingang, alles andere bis zur Eingangsrechnung. Nur zur Information, nicht in den Kosten.
 *
 * Belege zählen nur in den Unternehmen der ansehenden Person (wie in den Listen: ohne Unternehmen = für alle).
 */
import { sql, type SQL } from 'drizzle-orm';
import type { Tx } from '../db/client';

type Row = Record<string, unknown>;
const num = (v: unknown) => Number(v ?? 0) || 0;
const r2 = (n: number) => Math.round(n * 100) / 100;
const ints = (ids: number[]) => `{${ids.filter((n) => Number.isInteger(n)).join(',')}}`;

/** Beleg im Unternehmen der ansehenden Person (oder ohne Unternehmen) */
const inCompanies = (alias: string, companies: string) => sql`(${sql.raw(alias)}.company_id IS NULL OR ${sql.raw(alias)}.company_id = ANY(${companies}::int[]))`;

async function rows(tx: Tx, q: SQL): Promise<Row[]> {
  return (await tx.execute(q)).rows as Row[];
}

/* ───────────── Erlöse ───────────── */

async function revenueRows(tx: Tx, p: string, c: string) {
  return rows(
    tx,
    sql`
    WITH cand AS (
      SELECT l.id FROM invoices i JOIN invoice_lines l ON l.invoice_id = i.id WHERE i.project_id = ANY(${p}::int[])
      UNION SELECT l.id FROM sale_orders so JOIN sale_order_lines sol ON sol.order_id = so.id JOIN invoice_lines l ON l.order_line_id = sol.id
            WHERE so.project_id = ANY(${p}::int[])
      UNION SELECT l.id FROM tasks t JOIN invoice_lines l ON l.task_id = t.id WHERE t.project_id = ANY(${p}::int[])
    ), lines AS (
      SELECT coalesce(so.project_id, t.project_id, dp.project_id, i.project_id) AS project_id, i.id AS invoice_id,
             CASE WHEN i.kind = 'credit_note' THEN -l.subtotal ELSE l.subtotal END AS amount
      FROM cand
      JOIN invoice_lines l ON l.id = cand.id
      JOIN invoices i ON i.id = l.invoice_id
      LEFT JOIN sale_order_lines sol ON sol.id = l.order_line_id
      LEFT JOIN sale_orders so ON so.id = sol.order_id
      LEFT JOIN tasks t ON t.id = l.task_id
      LEFT JOIN invoices dp ON dp.id = l.deducts_invoice_id
      WHERE l.active AND i.active AND i.state IN ('posted', 'paid', 'cancelled') AND ${inCompanies('i', c)}
    )
    SELECT x.project_id, x.invoice_id, i.display_name AS name, i.invoice_date::text AS date, i.kind, i.invoice_type AS type, i.state,
           sum(x.amount) AS amount
    FROM lines x JOIN invoices i ON i.id = x.invoice_id
    WHERE x.project_id = ANY(${p}::int[])
    GROUP BY 1, 2, 3, 4, 5, 6, 7
    ORDER BY 4, 2`,
  );
}

async function orderRows(tx: Tx, p: string, c: string) {
  return rows(
    tx,
    sql`
    SELECT o.project_id, o.id, o.number, o.name, o.state, o.amount_untaxed AS amount, o.amount_invoiced AS invoiced
    FROM sale_orders o
    WHERE o.project_id = ANY(${p}::int[]) AND o.active AND o.state IN ('confirmed', 'done') AND ${inCompanies('o', c)}
    ORDER BY o.date, o.id`,
  );
}

async function measurementRows(tx: Tx, p: string, c: string) {
  return rows(
    tx,
    sql`
    SELECT m.project_id, sum(m.amount_untaxed) AS amount, count(*)::int AS n
    FROM measurements m
    WHERE m.project_id = ANY(${p}::int[]) AND m.active AND m.state = 'approved' AND ${inCompanies('m', c)}
    GROUP BY 1`,
  );
}

/* ───────────── Lohn ───────────── */

/** Einsätze je Projekt, Mitarbeiter und Tag – gemeinsam für die Summen und die Liste der Tage ohne Stempelung */
const plannedDays = (p: string, c: string) => sql`
    pa AS (
      SELECT a.employee_id, a.start AT TIME ZONE 'Europe/Berlin' AS s, a."end" AT TIME ZONE 'Europe/Berlin' AS e
      FROM assignments a
      WHERE a.project_id = ANY(${p}::int[]) AND a.active AND a."end" > a.start AND ${inCompanies('a', c)}
    ), pd AS (
      -- Mitarbeiter-Tage mit einem Einsatz auf einem der Projekte
      SELECT DISTINCT pa.employee_id, d::date AS day
      FROM pa CROSS JOIN LATERAL generate_series(pa.s::date::timestamp, (pa.e - interval '1 microsecond')::date::timestamp, interval '1 day') d
    ), w AS (
      -- Einsätze auf den Projekten je Tag, Sekunden innerhalb des Tages (über die Tage aufgefächert statt jeder Tag gegen
      -- jeden Einsatz des Mitarbeiters – sonst wächst der Aufwand mit dem Quadrat der Einsätze)
      SELECT x.employee_id, x.project_id, x.id, g.day,
             greatest(x.s, g.day::timestamp) AS s, least(x.e, g.day::timestamp + interval '1 day') AS e,
             extract(epoch FROM least(x.e, g.day::timestamp + interval '1 day') - greatest(x.s, g.day::timestamp)) AS secs
      FROM (
        SELECT a.id, a.employee_id, a.project_id, a.start AT TIME ZONE 'Europe/Berlin' AS s, a."end" AT TIME ZONE 'Europe/Berlin' AS e
        FROM assignments a WHERE a.project_id = ANY(${p}::int[]) AND a.active AND a."end" > a.start
      ) x
      CROSS JOIN LATERAL (SELECT x.s::date + n AS day FROM generate_series(0, (x.e - interval '1 microsecond')::date - x.s::date) n) g
    ), planned AS (
      SELECT w.project_id, w.employee_id, w.day, sum(w.secs) / 60.0 AS minutes, min(w.id) AS assignment_id, min(w.s) AS s, max(w.e) AS e
      FROM w JOIN pd ON pd.employee_id = w.employee_id AND pd.day = w.day
      GROUP BY 1, 2, 3
    ), planned_days AS (
      -- geplant (alle Einsätze) und, für vergangene Tage ohne Stempelung und ohne Abwesenheit, die geplante Zeit als Ersatz
      SELECT pl.*,
             CASE WHEN pl.day >= current_date OR ad.net_minutes > 0 OR coalesce(ad.leave_minutes, 0) > 0 THEN 0
                  ELSE pl.minutes END AS unclocked
      FROM planned pl
      LEFT JOIN attendance_days ad ON ad.employee_id = pl.employee_id AND ad.day = pl.day
    )`;

async function labourRows(tx: Tx, p: string, c: string) {
  return rows(
    tx,
    sql`
    WITH ${plannedDays(p, c)}, bk AS (
      -- Mitarbeiter-Tage mit Stempelzeit, die auf eines der Projekte gebucht ist
      SELECT DISTINCT t.employee_id, kraken_local_day(t.check_in) AS day
      FROM attendances t WHERE t.project_id = ANY(${p}::int[]) AND t.active AND ${inCompanies('t', c)}
    ), rng AS (
      SELECT employee_id, min(day) AS d0, max(day) AS d1 FROM (SELECT * FROM pd UNION SELECT * FROM bk) x GROUP BY 1
    ), clk AS (
      -- gestempelte Arbeitszeit je Projekt: dieselbe Regel wie der Lohnexport je Kostenstelle (Migration 0161)
      SELECT x.project_id, r.employee_id, sum(x.minutes) AS minutes, coalesce(sum(x.minutes) FILTER (WHERE x.booked), 0) AS booked
      FROM rng r CROSS JOIN LATERAL attendance_project_minutes(r.employee_id, r.d0, r.d1) x
      WHERE x.project_id = ANY(${p}::int[])
      GROUP BY 1, 2
    ), by_day AS (
      SELECT project_id, employee_id, minutes AS planned, 0::numeric AS clocked, 0::numeric AS booked, unclocked, 0::numeric AS reported
      FROM planned_days
      UNION ALL
      SELECT clk.project_id, clk.employee_id, 0, clk.minutes, clk.booked, 0, 0 FROM clk
      UNION ALL
      -- Bautagesberichte an Tagen ohne Einsatz und ohne auf ein Projekt gebuchte Zeit: Arbeitszeit des Berichts je Mitglied
      SELECT wr.project_id, c.employee_id, 0, 0, 0, 0,
             greatest(0, extract(epoch FROM wr.work_end::time - wr.work_start::time) / 60
                         + CASE WHEN wr.work_end::time <= wr.work_start::time THEN 1440 ELSE 0 END - coalesce(wr.break_minutes, 0))
      FROM work_reports wr JOIN work_report_crew c ON c.report_id = wr.id
      WHERE wr.project_id = ANY(${p}::int[]) AND wr.active AND wr.date < current_date AND ${inCompanies('wr', c)}
        AND wr.work_start ~ '^([01]?[0-9]|2[0-3]):[0-5][0-9]$' AND wr.work_end ~ '^(([01]?[0-9]|2[0-3]):[0-5][0-9]|24:00)$'
        AND NOT EXISTS (
          SELECT 1 FROM assignments a WHERE a.employee_id = c.employee_id AND a.active
             AND a.start < (wr.date + 1)::timestamp AT TIME ZONE 'Europe/Berlin' AND a."end" > wr.date::timestamp AT TIME ZONE 'Europe/Berlin')
        AND NOT EXISTS (
          SELECT 1 FROM attendances t WHERE t.employee_id = c.employee_id AND t.active AND t.project_id IS NOT NULL
             AND t.check_in >= wr.date::timestamp AT TIME ZONE 'Europe/Berlin' AND t.check_in < (wr.date + 1)::timestamp AT TIME ZONE 'Europe/Berlin')
    ), sums AS (
      SELECT project_id, employee_id, sum(planned) AS planned, sum(clocked) AS clocked, sum(booked) AS booked,
             sum(unclocked) AS unclocked, sum(reported) AS reported
      FROM by_day GROUP BY 1, 2
    )
    SELECT s.project_id, s.employee_id, e.full_name AS name, s.planned, s.clocked, s.booked, s.unclocked, s.reported,
           coalesce(e.hourly_cost, ec.default_hourly_cost, pc.default_hourly_cost, c0.default_hourly_cost) AS rate,
           (e.hourly_cost IS NOT NULL) AS own_rate
    FROM sums s
    JOIN employees e ON e.id = s.employee_id
    JOIN projects pr ON pr.id = s.project_id
    LEFT JOIN companies ec ON ec.id = e.company_id
    LEFT JOIN companies pc ON pc.id = pr.company_id
    LEFT JOIN LATERAL (SELECT default_hourly_cost FROM companies ORDER BY id LIMIT 1) c0 ON true
    ORDER BY e.full_name`,
  );
}

/** Vergangene Tage, für die mangels Stempelung und Abwesenheit die geplante Zeit zählt – zum Prüfen, neueste zuerst */
async function unclockedRows(tx: Tx, p: string, c: string) {
  return rows(
    tx,
    sql`
    WITH ${plannedDays(p, c)}
    SELECT d.project_id, d.employee_id, e.full_name AS name, d.day::text AS day, d.unclocked, d.assignment_id,
           to_char(d.s AT TIME ZONE 'Europe/Berlin' AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS start,
           to_char(d.e AT TIME ZONE 'Europe/Berlin' AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "end",
           -- angefangen, aber ohne anrechenbare Zeit (z. B. Gehen vergessen)
           (SELECT min(t.id) FROM attendances t WHERE t.employee_id = d.employee_id AND t.active AND kraken_local_day(t.check_in) = d.day) AS attendance_id,
           kraken_holiday(d.day, coalesce(e.holiday_state, co.holiday_state)) AS holiday
    FROM planned_days d JOIN employees e ON e.id = d.employee_id
    LEFT JOIN companies co ON co.id = coalesce(e.company_id, (SELECT min(id) FROM companies))
    WHERE d.unclocked > 0
    ORDER BY d.day DESC, e.full_name`,
  );
}

async function bonusRows(tx: Tx, p: string, c: string) {
  return rows(
    tx,
    sql`
    SELECT o.project_id, sum(o.bonus_amount) AS amount
    FROM work_outputs o
    WHERE o.project_id = ANY(${p}::int[]) AND o.active AND o.state = 'approved' AND o.bonus_amount <> 0 AND ${inCompanies('o', c)}
    GROUP BY 1`,
  );
}

/* ───────────── Material, Fremdleistungen, Spesen, Obligo ───────────── */

async function materialRows(tx: Tx, p: string, c: string) {
  return rows(
    tx,
    sql`
    SELECT m.project_id, m.product_id, pr.name, u.symbol AS uom, pr.cost_price AS price,
           sum(m.quantity * d.dir) AS qty, sum(m.quantity * d.dir * coalesce(pr.cost_price, 0)) AS amount
    FROM stock_moves m
    JOIN stock_locations fl ON fl.id = m.from_location_id
    JOIN stock_locations tl ON tl.id = m.to_location_id
    JOIN products pr ON pr.id = m.product_id
    LEFT JOIN uoms u ON u.id = pr.uom_id
    CROSS JOIN LATERAL (
      SELECT CASE WHEN tl.kind IN ('site', 'scrap') AND fl.kind NOT IN ('site', 'scrap') THEN 1
                  WHEN fl.kind IN ('site', 'scrap') AND tl.kind NOT IN ('site', 'scrap') THEN -1
                  ELSE 0 END AS dir
    ) d
    WHERE m.project_id = ANY(${p}::int[]) AND m.state = 'done' AND d.dir <> 0 AND ${inCompanies('m', c)}
    GROUP BY 1, 2, 3, 4, 5
    HAVING sum(m.quantity * d.dir) <> 0
    ORDER BY 7 DESC`,
  );
}

async function vendorRows(tx: Tx, p: string, c: string) {
  return rows(
    tx,
    sql`
    WITH l AS (
      SELECT l.project_id, l.bill_id, l.subtotal, l.purchase_line_id, l.description FROM vendor_bill_lines l
      WHERE l.project_id = ANY(${p}::int[]) AND l.active
      UNION ALL
      SELECT b.project_id, l.bill_id, l.subtotal, l.purchase_line_id, l.description FROM vendor_bills b JOIN vendor_bill_lines l ON l.bill_id = b.id
      WHERE b.project_id = ANY(${p}::int[]) AND l.project_id IS NULL AND l.active
    )
    SELECT l.project_id, b.id AS bill_id, b.number, b.vendor_ref, b.invoice_date::text AS date, pa.name AS partner,
           sum(l.subtotal) AS amount, count(*)::int AS lines, min(l.description) AS description
    FROM l
    JOIN vendor_bills b ON b.id = l.bill_id
    LEFT JOIN partners pa ON pa.id = b.partner_id
    WHERE b.active AND b.state IN ('approved', 'paid') AND ${inCompanies('b', c)}
      -- Lagerware (Wareneingang hat Lagerbewegungen): zählt als Material, sobald sie ausgegeben wird
      AND NOT EXISTS (SELECT 1 FROM stock_moves sm WHERE sm.purchase_line_id = l.purchase_line_id AND sm.state = 'done')
    GROUP BY 1, 2, 3, 4, 5, 6
    ORDER BY b.invoice_date, b.id`,
  );
}

async function expenseRows(tx: Tx, p: string, c: string) {
  return rows(
    tx,
    sql`
    SELECT x.project_id, x.kind, count(*)::int AS n, sum(x.amount) AS amount
    FROM expenses x
    WHERE x.project_id = ANY(${p}::int[]) AND x.active AND x.state = 'approved' AND ${inCompanies('x', c)}
    GROUP BY 1, 2
    ORDER BY 4 DESC`,
  );
}

async function commitmentRows(tx: Tx, p: string, c: string) {
  return rows(
    tx,
    sql`
    WITH l AS (
      SELECT l.* FROM purchase_order_lines l WHERE l.project_id = ANY(${p}::int[]) AND l.active
      UNION ALL
      SELECT l.* FROM purchase_orders o JOIN purchase_order_lines l ON l.order_id = o.id
      WHERE o.project_id = ANY(${p}::int[]) AND l.project_id IS NULL AND l.active
    )
    SELECT coalesce(l.project_id, o.project_id) AS project_id, o.id AS order_id, o.number, o.state, pa.name AS partner,
           sum(round(CASE WHEN pr.type = 'storable' THEN greatest(l.quantity - l.qty_received, 0)
                          ELSE greatest(l.quantity - l.qty_billed, 0) END * l.unit_price, 2)) AS amount
    FROM l
    JOIN purchase_orders o ON o.id = l.order_id
    LEFT JOIN products pr ON pr.id = l.product_id
    LEFT JOIN partners pa ON pa.id = o.partner_id
    WHERE o.active AND o.state IN ('approved', 'sent', 'received') AND ${inCompanies('o', c)}
    GROUP BY 1, 2, 3, 4, 5
    HAVING sum(round(CASE WHEN pr.type = 'storable' THEN greatest(l.quantity - l.qty_received, 0)
                          ELSE greatest(l.quantity - l.qty_billed, 0) END * l.unit_price, 2)) > 0
    ORDER BY o.id`,
  );
}

/* ───────────── Zusammenführen ───────────── */

export interface CostingSummary {
  /** beauftragt (Aufträge beauftragt oder abgeschlossen, netto) */
  orderValue: number;
  /** beauftragt, noch nicht berechnet */
  unbilled: number;
  /** davon freigegebene Aufmaße, noch nicht abgerechnet */
  approvedMeasurements: number;
  revenue: number;
  labour: number;
  bonus: number;
  material: number;
  vendor: number;
  expenses: number;
  costs: number;
  result: number;
  /** Ergebnis in % der Erlöse; null ohne Erlöse */
  margin: number | null;
  hours: number;
  /** davon ohne Stempelung: geplante Zeit vergangener Einsätze */
  unclockedHours: number;
  plannedHours: number;
  /** bestellt, noch nicht als Kosten erfasst (nicht in den Kosten) */
  commitments: number;
}

export interface LabourLine {
  employeeId: number;
  name: string;
  hours: number;
  clockedHours: number;
  /** davon in der App auf das Projekt gebucht (der Rest nach Einsatzplan verteilt) */
  bookedHours: number;
  unclockedHours: number;
  reportHours: number;
  plannedHours: number;
  rate: number | null;
  ownRate: boolean;
  cost: number;
}

/** Tag, an dem die geplante Zeit eines Einsatzes zählt, weil niemand gestempelt hat */
export interface UnclockedDay {
  employeeId: number;
  name: string;
  day: string;
  start: string;
  end: string;
  hours: number;
  cost: number;
  assignmentId: number;
  attendanceId: number | null;
  /** Name des Feiertags */
  holiday: string | null;
}

export interface CostingDetail {
  summary: CostingSummary;
  labour: LabourLine[];
  unclocked: UnclockedDay[];
  material: { productId: number; name: string; uom: string | null; qty: number; price: number | null; amount: number }[];
  vendor: { billId: number; number: string | null; vendorRef: string | null; date: string | null; partner: string | null; description: string; lines: number; amount: number }[];
  expenses: { kind: string; count: number; amount: number }[];
  invoices: { id: number; name: string; date: string | null; kind: string; type: string; state: string; amount: number }[];
  orders: { id: number; number: string | null; name: string | null; state: string; amount: number; invoiced: number }[];
  commitments: { orderId: number; number: string | null; state: string; partner: string | null; amount: number }[];
  warnings: string[];
}

const empty = (): CostingSummary => ({
  orderValue: 0, unbilled: 0, approvedMeasurements: 0, revenue: 0, labour: 0, bonus: 0, material: 0, vendor: 0, expenses: 0,
  costs: 0, result: 0, margin: null, hours: 0, unclockedHours: 0, plannedHours: 0, commitments: 0,
});

function labourLine(r: Row): LabourLine {
  const minutes = num(r.clocked) + num(r.unclocked) + num(r.reported);
  const rate = r.rate == null ? null : num(r.rate);
  return {
    employeeId: num(r.employee_id),
    name: String(r.name ?? ''),
    hours: r2(minutes / 60),
    clockedHours: r2(num(r.clocked) / 60),
    bookedHours: r2(num(r.booked) / 60),
    unclockedHours: r2(num(r.unclocked) / 60),
    reportHours: r2(num(r.reported) / 60),
    plannedHours: r2(num(r.planned) / 60),
    rate,
    ownRate: r.own_rate === true,
    cost: r2((minutes / 60) * (rate ?? 0)),
  };
}

async function load(tx: Tx, projectIds: number[], companyIds: number[]) {
  const p = ints(projectIds);
  const c = ints(companyIds);
  const [revenue, orders, measurements, labour, bonus, material, vendor, expenses, commitments] = await Promise.all([
    revenueRows(tx, p, c),
    orderRows(tx, p, c),
    measurementRows(tx, p, c),
    labourRows(tx, p, c),
    bonusRows(tx, p, c),
    materialRows(tx, p, c),
    vendorRows(tx, p, c),
    expenseRows(tx, p, c),
    commitmentRows(tx, p, c),
  ]);
  return { revenue, orders, measurements, labour, bonus, material, vendor, expenses, commitments };
}

function summarize(data: Awaited<ReturnType<typeof load>>, projectIds: number[]) {
  const out = new Map<number, CostingSummary>(projectIds.map((id) => [id, empty()]));
  const at = (r: Row) => out.get(num(r.project_id));
  for (const r of data.revenue) at(r) && (at(r)!.revenue += num(r.amount));
  for (const r of data.orders) {
    const s = at(r);
    if (!s) continue;
    s.orderValue += num(r.amount);
    if (r.state === 'confirmed') s.unbilled += Math.max(0, num(r.amount) - num(r.invoiced));
  }
  for (const r of data.measurements) at(r) && (at(r)!.approvedMeasurements += num(r.amount));
  for (const r of data.labour) {
    const s = at(r);
    if (!s) continue;
    const l = labourLine(r);
    s.labour += l.cost;
    s.hours += l.hours;
    s.unclockedHours += l.unclockedHours;
    s.plannedHours += l.plannedHours;
  }
  for (const r of data.bonus) at(r) && (at(r)!.bonus += num(r.amount));
  for (const r of data.material) at(r) && (at(r)!.material += num(r.amount));
  for (const r of data.vendor) at(r) && (at(r)!.vendor += num(r.amount));
  for (const r of data.expenses) at(r) && (at(r)!.expenses += num(r.amount));
  for (const r of data.commitments) at(r) && (at(r)!.commitments += num(r.amount));
  for (const s of out.values()) {
    for (const k of ['orderValue', 'unbilled', 'approvedMeasurements', 'revenue', 'labour', 'bonus', 'material', 'vendor', 'expenses', 'hours', 'unclockedHours', 'plannedHours', 'commitments'] as const) s[k] = r2(s[k]);
    s.costs = r2(s.labour + s.bonus + s.material + s.vendor + s.expenses);
    s.result = r2(s.revenue - s.costs);
    s.margin = s.revenue > 0 ? Math.round((s.result / s.revenue) * 1000) / 10 : null;
  }
  return out;
}

/** Kennzahlen mehrerer Projekte (Übersicht) */
export async function costingSummaries(tx: Tx, projectIds: number[], companyIds: number[]): Promise<Map<number, CostingSummary>> {
  if (!projectIds.length) return new Map();
  return summarize(await load(tx, projectIds, companyIds), projectIds);
}

/** Nachkalkulation eines Projekts mit Einzelheiten */
export async function costingDetail(tx: Tx, projectId: number, companyIds: number[]): Promise<CostingDetail> {
  const data = await load(tx, [projectId], companyIds);
  const summary = summarize(data, [projectId]).get(projectId)!;
  const labour = data.labour.map(labourLine);
  const warnings: string[] = [];
  const noRate = labour.filter((l) => l.rate == null && l.hours > 0);
  if (noRate.length) {
    warnings.push(
      `Ohne Kostensatz (${noRate.map((l) => l.name).join(', ')}): ${r2(noRate.reduce((s, l) => s + l.hours, 0)).toLocaleString('de-DE')} Stunden zählen ohne Kosten – ` +
        'Kostensatz am Mitarbeiter oder als Vorgabe am Unternehmen eintragen.',
    );
  }
  const unclocked = summary.unclockedHours;
  if (unclocked > 0) warnings.push(`${unclocked.toLocaleString('de-DE')} Stunden ohne Stempelung – dafür zählt die geplante Zeit der Einsätze. Die Tage stehen unten zum Prüfen.`);
  const rate = new Map(labour.map((l) => [l.employeeId, l.rate]));
  const days = unclocked > 0 ? await unclockedRows(tx, ints([projectId]), ints(companyIds)) : [];
  const noPrice = data.material.filter((m) => m.price == null || num(m.price) === 0);
  if (noPrice.length) warnings.push(`${noPrice.length} Produkt(e) ohne Einkaufspreis – das Material zählt ohne Kosten: ${noPrice.slice(0, 5).map((m) => m.name).join(', ')}${noPrice.length > 5 ? ' …' : ''}`);
  return {
    summary,
    labour,
    unclocked: days.map((r) => ({
      employeeId: num(r.employee_id),
      name: String(r.name ?? ''),
      day: String(r.day),
      start: String(r.start),
      end: String(r.end),
      hours: r2(num(r.unclocked) / 60),
      cost: r2((num(r.unclocked) / 60) * (rate.get(num(r.employee_id)) ?? 0)),
      assignmentId: num(r.assignment_id),
      attendanceId: r.attendance_id == null ? null : num(r.attendance_id),
      holiday: (r.holiday as string | null) ?? null,
    })),
    material: data.material.map((r) => ({
      productId: num(r.product_id),
      name: String(r.name ?? ''),
      uom: (r.uom as string | null) ?? null,
      qty: num(r.qty),
      price: r.price == null ? null : num(r.price),
      amount: r2(num(r.amount)),
    })),
    vendor: data.vendor.map((r) => ({
      billId: num(r.bill_id),
      number: (r.number as string | null) ?? null,
      vendorRef: (r.vendor_ref as string | null) ?? null,
      date: (r.date as string | null) ?? null,
      partner: (r.partner as string | null) ?? null,
      description: String(r.description ?? ''),
      lines: num(r.lines),
      amount: r2(num(r.amount)),
    })),
    expenses: data.expenses.map((r) => ({ kind: String(r.kind), count: num(r.n), amount: r2(num(r.amount)) })),
    invoices: data.revenue.map((r) => ({
      id: num(r.invoice_id),
      name: String(r.name ?? ''),
      date: (r.date as string | null) ?? null,
      kind: String(r.kind),
      type: String(r.type),
      state: String(r.state),
      amount: r2(num(r.amount)),
    })),
    orders: data.orders.map((r) => ({
      id: num(r.id),
      number: (r.number as string | null) ?? null,
      name: (r.name as string | null) ?? null,
      state: String(r.state),
      amount: r2(num(r.amount)),
      invoiced: r2(num(r.invoiced)),
    })),
    commitments: data.commitments.map((r) => ({
      orderId: num(r.order_id),
      number: (r.number as string | null) ?? null,
      state: String(r.state),
      partner: (r.partner as string | null) ?? null,
      amount: r2(num(r.amount)),
    })),
    warnings,
  };
}
