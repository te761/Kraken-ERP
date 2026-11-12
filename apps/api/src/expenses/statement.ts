/**
 * Spesenabrechnung (Monatsliste) je Mitarbeiter als PDF: jeder Eintrag mit Art, Projekt, Angaben, Betrag und Status;
 * darunter Summen (genehmigt, davon steuerfrei, noch offen) und Unterschriftsfelder. Alle Werte kommen aus der Datenbank.
 */
import type { Content, TableCell, TDocumentDefinitions } from 'pdfmake/interfaces';
import pdfmake = require('pdfmake');
import { sql } from 'drizzle-orm';
import { BRAND, GREY, mm } from '../core/pdf';
import type { Tx } from '../db/client';

const MONTHS = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
const WEEKDAY = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];
const STATE: Record<string, string> = { draft: 'Entwurf', submitted: 'zur Prüfung', approved: 'genehmigt', rejected: 'abgelehnt', cancelled: 'storniert' };
const TRIP: Record<string, string> = { day: 'eintägig', arrival: 'Anreise', departure: 'Abreise', full: 'ganztägig' };
const CAT: Record<string, string> = { fuel: 'Tanken', parking: 'Parken/Maut', material: 'Material/Werkzeug', purchase: 'Einkauf für die Firma', train: 'Bahn', flight: 'Flug', taxi: 'Taxi/ÖPNV', rental: 'Mietwagen', other: 'Sonstiges' };
const KIND: Record<string, string> = { meal: 'Verpflegung', tariff: 'Auslöse', mileage: 'Fahrt', receipt: 'Beleg', lodging: 'Übernachtung', lodging_flat: 'Übernachtung' };
const eur = (n: number) => n.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
const km = (n: number) => n.toLocaleString('de-DE', { maximumFractionDigits: 1 });

type Row = Record<string, unknown>;

/** @param month erster Tag des Monats (JJJJ-MM-01) */
export async function buildExpenseStatement(tx: Tx, employeeId: number, month: string): Promise<{ data: Buffer; count: number; name: string }> {
  const q = async (s: ReturnType<typeof sql>) => (await tx.execute(s)).rows as Row[];
  const [emp] = await q(sql`SELECT e.full_name AS name, e.personnel_number AS pnr, e.company_id FROM employees e WHERE e.id = ${employeeId}`);
  if (!emp) throw new Error('Mitarbeiter nicht gefunden');
  const [company] = await q(sql`SELECT name FROM companies WHERE id = coalesce(${emp.company_id}::int, (SELECT min(id) FROM companies))`);
  const rows = await q(sql`
    SELECT x.day::text AS day, x.kind, x.state, x.name, x.trip, x.hours::float AS hours, x.time_from, x.time_to, x.breakfast, x.lunch, x.dinner,
           x.quantity::float AS quantity, x.from_place, x.to_place, x.category, x.merchant, x.description, x.amount::float AS amount,
           x.taxfree_amount::float AS taxfree, p.name AS project, u.name AS decided_by, x.exported_in, x.paid_by, tr.name AS trip_name, ec.name AS country
    FROM expenses x LEFT JOIN projects p ON p.id = x.project_id LEFT JOIN users u ON u.id = x.decided_by LEFT JOIN expense_trips tr ON tr.id = x.trip_id LEFT JOIN expense_countries ec ON ec.id = x.country_id
    WHERE x.employee_id = ${employeeId} AND x.active AND x.state <> 'cancelled' AND x.state <> 'draft'
      AND x.day >= ${month}::date AND x.day < (${month}::date + interval '1 month')
    ORDER BY x.day, x.id`);

  const head = (t: string, align: 'left' | 'right' = 'left'): TableCell => ({ text: t, bold: true, color: '#ffffff', fillColor: BRAND, alignment: align, fontSize: 8 });
  const body: TableCell[][] = [[head('Tag'), head('Art'), head('Angaben'), head('Projekt'), head('Status'), head('Betrag', 'right')]];
  let approved = 0;
  let free = 0;
  let open = 0;
  for (const r of rows) {
    const day = String(r.day);
    const meals = [r.breakfast && 'Frühstück', r.lunch && 'Mittag', r.dinner && 'Abend'].filter(Boolean).join(', ');
    const nights = `${km(Number(r.quantity))} ${Number(r.quantity) === 1 ? 'Nacht' : 'Nächte'}`;
    const info0 =
      r.kind === 'lodging'
        ? `Unterkunft${r.merchant ? `: ${r.merchant}` : ''}, ${nights}${r.paid_by === 'company' ? ' – von der Firma gebucht' : ''}`
        : r.kind === 'lodging_flat'
          ? `Pauschale, ${nights}`
          : null;
    const info1 =
      info0 ??
      (r.kind === 'meal'
        ? `${TRIP[String(r.trip)] ?? ''}${r.trip === 'day' ? ` ${r.time_from}–${r.time_to} Uhr (${Number(r.hours).toLocaleString('de-DE')} Std.)` : ''}${meals ? ` · gestellt: ${meals}` : ''}`
        : r.kind === 'mileage'
          ? `${r.from_place} – ${r.to_place}, ${km(Number(r.quantity))} km`
          : r.kind === 'receipt'
            ? `${CAT[String(r.category)] ?? ''}${r.merchant ? ` bei ${r.merchant}` : ''}${r.description ? ` – ${r.description}` : ''}`
            : `${String(r.name).replace(/ \d\d\.\d\d\.\d{4}$/, '')}, ${km(Number(r.quantity))} ${Number(r.quantity) === 1 ? 'Tag' : 'Tage'}`);
    const info = `${r.trip_name ? `Reise „${r.trip_name}“: ` : ''}${info1}${r.country ? ` · ${r.country}` : ''}`;
    const state = String(r.state);
    if (state === 'approved') {
      approved += Number(r.amount);
      free += Number(r.taxfree);
    } else if (state === 'submitted') open += Number(r.amount);
    const dim = state === 'rejected' ? { color: GREY } : {};
    body.push([
      { text: `${WEEKDAY[new Date(`${day}T12:00:00Z`).getUTCDay()]} ${day.slice(8, 10)}.${day.slice(5, 7)}.`, ...dim },
      { text: KIND[String(r.kind)], ...dim },
      { text: info, ...dim },
      { text: String(r.project ?? ''), ...dim },
      { text: STATE[state] + (state === 'approved' && r.decided_by ? ` (${r.decided_by})` : ''), ...dim },
      { text: eur(Number(r.amount)), alignment: 'right', bold: state === 'approved', ...dim },
    ]);
  }
  if (!rows.length) body.push([{ text: 'Keine Spesen in diesem Monat.', colSpan: 6, color: GREY }, {}, {}, {}, {}, {}]);

  const m = Number(month.slice(5, 7));
  const created = new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Berlin' }).format(new Date());
  const line = { canvas: [{ type: 'line', x1: 0, y1: 0, x2: 150, y2: 0, lineWidth: 0.5 }] } as Content;
  const content: Content[] = [
    { text: String(company?.name ?? ''), color: GREY, fontSize: 9 },
    { text: `Spesenabrechnung ${MONTHS[m - 1]} ${month.slice(0, 4)}`, fontSize: 16, bold: true, color: BRAND, margin: [0, 2, 0, 2] },
    { text: `${emp.name}${emp.pnr ? ` · Personalnummer ${emp.pnr}` : ''}`, fontSize: 10, margin: [0, 0, 0, mm(4)] },
    {
      table: { headerRows: 1, widths: [38, 48, '*', 80, 70, 52], body },
      layout: {
        hLineWidth: (i: number, node: { table: { body: unknown[] } }) => (i === 0 || i === 1 || i === node.table.body.length ? 0.8 : 0.3),
        vLineWidth: () => 0,
        hLineColor: (i: number) => (i <= 1 ? BRAND : '#c9d3d4'),
        paddingTop: () => 2.5,
        paddingBottom: () => 2.5,
      },
      fontSize: 8,
    },
    {
      margin: [0, mm(4), 0, 0],
      table: {
        widths: [130, 80],
        body: [
          [{ text: 'Genehmigt', bold: true }, { text: eur(approved), bold: true, alignment: 'right' }],
          [{ text: '  davon steuerfrei', color: GREY }, { text: eur(free), alignment: 'right', color: GREY }],
          [{ text: '  davon steuerpflichtig', color: GREY }, { text: eur(Math.round((approved - free) * 100) / 100), alignment: 'right', color: GREY }],
          ...(open ? [[{ text: 'Noch nicht geprüft', color: '#9a6a00' }, { text: eur(open), alignment: 'right', color: '#9a6a00' }] as TableCell[]] : []),
        ],
      },
      layout: 'noBorders',
      fontSize: 9,
    },
    { text: 'Verpflegungspauschalen nach § 9 Abs. 4a EStG, gestellte Mahlzeiten sind gekürzt. Fahrten mit dem privaten Pkw mit dem Kilometersatz, Auslagen gegen Beleg.', fontSize: 7.5, color: GREY, margin: [0, mm(4), 0, mm(14)] },
    {
      columns: [
        { stack: [line, { text: 'Datum, Mitarbeiter/in', fontSize: 7, color: GREY }] },
        { stack: [line, { text: 'Datum, Prüfung', fontSize: 7, color: GREY }] },
      ],
      columnGap: 24,
      unbreakable: true,
    },
  ];
  const doc: TDocumentDefinitions = {
    pageSize: 'A4',
    pageMargins: [mm(16), mm(14), mm(14), mm(14)],
    defaultStyle: { font: 'Barlow', fontSize: 8, lineHeight: 1.1 },
    info: { title: `Spesenabrechnung ${month.slice(0, 7)} ${emp.name}`, creator: 'Kraken ERP' },
    footer: (page: number, pages: number) => ({
      columns: [
        { text: `Erstellt ${created} mit Kraken`, fontSize: 6.5, color: GREY },
        { text: `Seite ${page} von ${pages}`, alignment: 'right', fontSize: 6.5, color: GREY },
      ],
      margin: [mm(16), mm(5), mm(14), 0],
    }),
    content,
  };
  return { data: await pdfmake.createPdf(doc).getBuffer(), count: rows.length, name: String(emp.name) };
}
