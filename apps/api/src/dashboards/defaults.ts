/**
 * Standard-Übersichten je App (ohne Code, branchenneutral). Kraken legt sie an, wenn es sie noch nicht gibt –
 * danach gehören sie dem Betrieb: mit dem Recht dashboard.manage änderbar, nichts wird überschrieben.
 * Jedes Panel zeigt nur, was die ansehende Person lesen darf; ohne Leserecht bleibt es leer mit Hinweis.
 */
import type { Panel, Range } from './query';

type P = Omit<Panel, 'id' | 'x' | 'y' | 'w' | 'h' | 'options'> & { w?: number; h?: number; options?: Panel['options'] };

const stat = (title: string, model: string, o: Partial<NonNullable<Panel['model']>> & { unit?: 'money' | 'number' | 'hours'; compare?: boolean; link?: string; lowerIsBetter?: boolean }): P => ({
  title,
  type: 'stat',
  source: 'model',
  model: { model, measure: o.measure ?? 'count', field: o.field, dateField: o.dateField, filter: o.filter, ignoreRange: o.ignoreRange },
  options: { unit: o.unit, compare: o.compare, link: o.link, lowerIsBetter: o.lowerIsBetter },
});
const chart = (type: 'line' | 'bar' | 'pie' | 'table', title: string, model: string, q: Partial<NonNullable<Panel['model']>>, options: Panel['options'] = {}, w?: number): P => ({
  title,
  type,
  source: 'model',
  model: { model, measure: q.measure ?? 'count', ...q } as NonNullable<Panel['model']>,
  options,
  w,
});
const list = (title: string, model: string, q: Partial<NonNullable<Panel['model']>>, options: Panel['options'] = {}, w?: number): P => ({
  title,
  type: 'list',
  source: 'model',
  model: { model, measure: q.measure ?? 'count', limit: 8, ...q } as NonNullable<Panel['model']>,
  options,
  w,
});

/** Panels der Reihe nach ins 12er-Raster legen: Kennzahlen 3 breit, Diagramme 6 (oder w) */
export function layout(panels: P[]): Panel[] {
  let x = 0;
  let y = 0;
  let rowH = 0;
  return panels.map((p, i) => {
    const w = p.w ?? (p.type === 'stat' ? 3 : 6);
    const h = p.h ?? (p.type === 'stat' ? 3 : 8);
    if (x + w > 12) {
      x = 0;
      y += rowH;
      rowH = 0;
    }
    const out = { ...p, id: `p${i + 1}`, x, y, w, h, options: p.options ?? {} } as Panel;
    x += w;
    rowH = Math.max(rowH, h);
    return out;
  });
}

const BOOKED = 'f.state=posted,paid&f.kind=invoice';

export interface DefaultDashboard {
  app: string | null;
  name: string;
  description: string;
  timeRange: Range;
  panels: Panel[];
  visibility?: 'all' | 'roles';
}

export const DEFAULT_DASHBOARDS: DefaultDashboard[] = [
  {
    app: 'Faktura',
    name: 'Übersicht Faktura',
    description: 'Umsatz, offene Posten und Entwürfe',
    timeRange: 'ytd',
    panels: layout([
      stat('Umsatz (netto)', 'invoice', { measure: 'sum', field: 'amountUntaxed', dateField: 'invoiceDate', filter: BOOKED, unit: 'money', compare: true, link: '/m/invoice' }),
      stat('Offene Posten', 'invoice', { measure: 'sum', field: 'amountResidual', filter: 'f.state=posted', ignoreRange: true, unit: 'money', lowerIsBetter: true, link: '/m/invoice?f.state=posted' }),
      stat('Davon überfällig', 'invoice', { measure: 'sum', field: 'amountResidual', filter: 'f.state=posted&f.dueDate__lt={{heute}}', ignoreRange: true, unit: 'money', lowerIsBetter: true }),
      stat('Rechnungsentwürfe', 'invoice', { filter: 'f.state=draft', ignoreRange: true, link: '/m/invoice?f.state=draft' }),
      chart('bar', 'Umsatz je Monat', 'invoice', { measure: 'sum', field: 'amountUntaxed', dateField: 'invoiceDate', interval: 'month', filter: BOOKED }, { unit: 'money' }, 8),
      chart('pie', 'Umsatz nach Geschäftsbereich', 'invoice', { measure: 'sum', field: 'amountUntaxed', groupBy: 'businessAreaId', dateField: 'invoiceDate', filter: BOOKED }, { unit: 'money' }, 4),
      chart('bar', 'Offene Posten nach Kunde', 'invoice', { measure: 'sum', field: 'amountResidual', groupBy: 'partnerId', filter: 'f.state=posted', ignoreRange: true, limit: 8 }, { unit: 'money' }),
      list('Zuletzt gebucht', 'invoice', { field: 'amountTotal', dateField: 'invoiceDate', filter: 'f.state=posted,paid' }, { unit: 'money' }),
    ]),
  },
  {
    app: 'Vertrieb',
    name: 'Übersicht Vertrieb',
    description: 'Offene Leads, Pipeline, Abschlüsse',
    timeRange: '12m',
    panels: layout([
      stat('Offene Leads', 'lead', { filter: 'f.state=open', ignoreRange: true, link: '/m/lead' }),
      stat('Erwarteter Umsatz offen', 'lead', { measure: 'sum', field: 'expectedRevenue', filter: 'f.state=open', ignoreRange: true, unit: 'money' }),
      stat('Gewonnen', 'lead', { dateField: 'closedAt', filter: 'f.state=won', compare: true }),
      stat('Wiedervorlagen fällig', 'lead', { filter: 'f.state=open&f.nextActionOn__lte={{heute}}', ignoreRange: true, lowerIsBetter: true, link: '/m/lead?view=list' }),
      chart('bar', 'Offene Leads nach Phase', 'lead', { groupBy: 'stageId', filter: 'f.state=open', ignoreRange: true }),
      chart('pie', 'Erwarteter Umsatz nach Geschäftsbereich', 'lead', { measure: 'sum', field: 'expectedRevenue', groupBy: 'businessAreaId', filter: 'f.state=open', ignoreRange: true }, { unit: 'money' }),
      chart('line', 'Gewonnen und verloren je Monat', 'lead', { dateField: 'closedAt', interval: 'month', groupBy: 'state', filter: 'f.state=won,lost' }),
      chart('pie', 'Leads nach Quelle', 'lead', { groupBy: 'sourceId', ignoreRange: true }),
    ]),
  },
  {
    app: 'Verträge',
    name: 'Übersicht Verträge',
    description: 'Laufende Verträge, Umsatz im Jahr, Termine',
    timeRange: '12m',
    panels: layout([
      stat('Laufende Verträge', 'service_contract', { filter: 'f.state=active,notice', ignoreRange: true, link: '/m/service_contract' }),
      stat('Vertragsumsatz im Jahr', 'service_contract', { measure: 'sum', field: 'amountPerYear', filter: 'f.state=active,notice', ignoreRange: true, unit: 'money' }),
      stat('Gekündigt', 'service_contract', { filter: 'f.state=notice', ignoreRange: true, lowerIsBetter: true }),
      stat('Termine in 30 Tagen', 'service_contract', { filter: 'f.state=active,notice&f.nextServiceOn__lte={{heute+30}}', ignoreRange: true }),
      chart('pie', 'Vertragsumsatz nach Geschäftsbereich', 'service_contract', { measure: 'sum', field: 'amountPerYear', groupBy: 'businessAreaId', filter: 'f.state=active,notice', ignoreRange: true }, { unit: 'money' }),
      list('Nächste Termine', 'service_contract', { dateField: 'nextServiceOn', filter: 'f.state=active,notice&f.nextServiceOn__gte={{heute}}', sort: 'asc', ignoreRange: true }),
    ]),
  },
  {
    app: 'Tickets',
    name: 'Übersicht Tickets',
    description: 'Offene Tickets je Team, Fristen, Eingang und Lösungen',
    timeRange: '30d',
    panels: layout([
      stat('Offene Tickets', 'ticket', { filter: 'f.state=new,progress,waiting', ignoreRange: true, link: '/m/ticket' }),
      stat('Lösungsfrist überschritten', 'ticket', { filter: 'f.state=new,progress,waiting&f.resolveDue__lt={{jetzt}}', ignoreRange: true, lowerIsBetter: true, link: '/m/ticket' }),
      stat('Neu eingegangen', 'ticket', { dateField: 'createdAt', compare: true }),
      stat('Gelöst', 'ticket', { dateField: 'solvedAt', filter: 'f.state=solved', compare: true }),
      chart('bar', 'Offene Tickets nach Team', 'ticket', { groupBy: 'teamId', filter: 'f.state=new,progress,waiting', ignoreRange: true }),
      chart('bar', 'Offene Tickets nach Kategorie', 'ticket', { groupBy: 'categoryId', filter: 'f.state=new,progress,waiting', ignoreRange: true }),
      chart('pie', 'Eingang nach Kanal', 'ticket', { groupBy: 'channel', dateField: 'createdAt' }),
      chart('line', 'Eingegangene Tickets', 'ticket', { dateField: 'createdAt', interval: 'week' }),
      list('Nächste Lösungsfristen', 'ticket', { dateField: 'resolveDue', filter: 'f.state=new,progress,waiting', sort: 'asc', ignoreRange: true }),
    ]),
  },
  {
    app: 'Projekte',
    name: 'Übersicht Projekte',
    description: 'Aktive Projekte, Fristen, erledigte Aufgaben',
    timeRange: '90d',
    panels: layout([
      stat('Aktive Projekte', 'project', { filter: 'f.state=active', ignoreRange: true, link: '/m/project' }),
      stat('Aufgaben über der Frist', 'task', { filter: 'f.doneAt=null&f.deadline__lt={{heute}}', ignoreRange: true, lowerIsBetter: true, link: '/m/task' }),
      stat('Aufgaben erledigt', 'task', { dateField: 'doneAt', compare: true }),
      stat('Fristen in 7 Tagen', 'task', { filter: 'f.doneAt=null&f.deadline__gte={{heute}}&f.deadline__lte={{heute+7}}', ignoreRange: true }),
      chart('bar', 'Aktive Projekte nach Geschäftsbereich', 'project', { groupBy: 'businessAreaId', filter: 'f.state=active', ignoreRange: true }),
      list('Nächste Fristen', 'task', { dateField: 'deadline', filter: 'f.doneAt=null&f.deadline__gte={{heute}}', sort: 'asc', ignoreRange: true }),
      chart('line', 'Erledigte Aufgaben', 'task', { dateField: 'doneAt', interval: 'week' }, {}, 12),
    ]),
  },
  {
    app: 'Einsatzplanung',
    name: 'Übersicht Einsatzplanung',
    description: 'Einsätze der nächsten Tage und je Person',
    timeRange: '30d',
    panels: layout([
      stat('Einsätze heute', 'assignment', { filter: 'f.start__gte={{heute}}&f.start__lt={{heute+1}}', ignoreRange: true, link: '/m/assignment' }),
      stat('Einsätze nächste 7 Tage', 'assignment', { filter: 'f.start__gte={{heute}}&f.start__lt={{heute+7}}', ignoreRange: true }),
      stat('Einsätze im Zeitraum', 'assignment', { dateField: 'start', compare: true }, ),
      stat('Abwesend heute', 'leave', { filter: 'f.state=approved&f.dateFrom__lte={{heute}}&f.dateTo__gte={{heute}}', ignoreRange: true }),
      chart('bar', 'Einsätze nächste 7 Tage je Person', 'assignment', { groupBy: 'employeeId', filter: 'f.start__gte={{heute}}&f.start__lt={{heute+7}}', ignoreRange: true, limit: 15 }),
      chart('line', 'Einsätze je Tag', 'assignment', { dateField: 'start', interval: 'day' }),
    ]),
  },
  {
    app: 'Außendienst',
    name: 'Übersicht Außendienst',
    description: 'Tagesberichte und Formulare',
    timeRange: '30d',
    panels: layout([
      stat('Tagesberichte', 'work_report', { dateField: 'date', compare: true, link: '/m/work_report' }),
      stat('Noch nicht unterschrieben', 'work_report', { filter: 'f.state=draft', ignoreRange: true, lowerIsBetter: true }),
      stat('Formulare abgeschlossen', 'form_entry', { dateField: 'date', filter: 'f.state=done', compare: true }),
      stat('Mängel in Formularen', 'form_entry', { measure: 'sum', field: 'issueCount', dateField: 'date', lowerIsBetter: true }),
      chart('bar', 'Formulare nach Vorlage', 'form_entry', { groupBy: 'templateId', dateField: 'date' }),
      chart('line', 'Tagesberichte je Woche', 'work_report', { dateField: 'date', interval: 'week' }),
    ]),
  },
  {
    app: 'Einkauf',
    name: 'Übersicht Einkauf',
    description: 'Bestellvolumen, Freigaben, Lieferungen, Eingangsrechnungen',
    timeRange: '90d',
    panels: layout([
      stat('Bestellvolumen (netto)', 'purchase_order', { measure: 'sum', field: 'amountUntaxed', dateField: 'date', filter: 'f.state=approved,sent,received', unit: 'money', compare: true, link: '/m/purchase_order' }),
      stat('Warten auf Freigabe', 'purchase_order', { filter: 'f.state=to_approve', ignoreRange: true, link: '/m/purchase_order?f.state=to_approve' }),
      stat('Lieferungen überfällig', 'purchase_order', { filter: 'f.state=sent&f.expectedDate__lt={{heute}}', ignoreRange: true, lowerIsBetter: true }),
      stat('Eingangsrechnungen zu prüfen', 'vendor_bill', { filter: 'f.state=draft', ignoreRange: true, link: '/m/vendor_bill?f.state=draft' }),
      chart('bar', 'Bestellvolumen nach Lieferant', 'purchase_order', { measure: 'sum', field: 'amountUntaxed', groupBy: 'partnerId', dateField: 'date', filter: 'f.state=approved,sent,received', limit: 8 }, { unit: 'money' }),
      chart('line', 'Bestellvolumen je Monat', 'purchase_order', { measure: 'sum', field: 'amountUntaxed', dateField: 'date', interval: 'month', filter: 'f.state=approved,sent,received' }, { unit: 'money' }),
    ]),
  },
  {
    app: 'Lager',
    name: 'Übersicht Lager',
    description: 'Bewegungen und Bestand',
    timeRange: '30d',
    panels: layout([
      stat('Buchungen', 'stock_move', { dateField: 'doneAt', filter: 'f.state=done', compare: true, link: '/m/stock_move' }),
      stat('Bestandspositionen', 'stock_quant', { ignoreRange: true, link: '/m/stock_quant' }),
      chart('bar', 'Bestandspositionen je Lagerort', 'stock_quant', { groupBy: 'locationId', ignoreRange: true, limit: 12 }),
      chart('bar', 'Meistbewegte Produkte', 'stock_move', { groupBy: 'productId', dateField: 'doneAt', filter: 'f.state=done', limit: 10 }),
      chart('line', 'Buchungen je Tag', 'stock_move', { dateField: 'doneAt', interval: 'day', filter: 'f.state=done' }, {}, 12),
    ]),
  },
  {
    app: 'Fuhrpark',
    name: 'Übersicht Fuhrpark',
    description: 'Fahrzeuge, Wartungen, Unfälle',
    timeRange: '12m',
    panels: layout([
      stat('Fahrzeuge', 'vehicle', { ignoreRange: true, link: '/m/vehicle' }),
      stat('Wartungen überfällig', 'vehicle_maintenance', { filter: 'f.state=planned&f.plannedDate__lt={{heute}}', ignoreRange: true, lowerIsBetter: true, link: '/m/vehicle_maintenance' }),
      stat('Unfälle', 'vehicle_accident', { dateField: 'date', compare: true, lowerIsBetter: true }),
      stat('Schadenssumme', 'vehicle_accident', { measure: 'sum', field: 'damageValue', dateField: 'date', unit: 'money', lowerIsBetter: true }),
      list('Nächste Wartungen', 'vehicle_maintenance', { dateField: 'plannedDate', filter: 'f.state=planned&f.plannedDate__gte={{heute}}', sort: 'asc', ignoreRange: true }),
      chart('pie', 'Unfälle nach Art', 'vehicle_accident', { groupBy: 'accidentType', dateField: 'date' }),
    ]),
  },
  {
    app: 'Arbeitssicherheit',
    name: 'Übersicht Arbeitssicherheit',
    description: 'Begehungen und Feststellungen',
    timeRange: '12m',
    panels: layout([
      stat('Begehungen', 'inspection', { dateField: 'date', compare: true, link: '/m/inspection' }),
      stat('Offene Feststellungen', 'finding', { filter: 'f.closedAt=null', ignoreRange: true, lowerIsBetter: true, link: '/m/finding' }),
      stat('Frist überschritten', 'finding', { filter: 'f.closedAt=null&f.deadline__lt={{heute}}', ignoreRange: true, lowerIsBetter: true }),
      stat('Feststellungen erledigt', 'finding', { dateField: 'closedAt', compare: true }),
      chart('pie', 'Offene Feststellungen nach Bewertung', 'finding', { groupBy: 'rating', filter: 'f.closedAt=null', ignoreRange: true }),
      chart('bar', 'Begehungen je Monat', 'inspection', { dateField: 'date', interval: 'month' }),
    ]),
  },
  {
    app: 'Zeiterfassung',
    name: 'Übersicht Zeiterfassung',
    description: 'Stunden, Zeitkonten, Abwesenheiten',
    timeRange: '30d',
    panels: layout([
      stat('Gearbeitete Stunden', 'attendance_day', { measure: 'sum', field: 'netMinutes', dateField: 'day', unit: 'hours', compare: true, link: '/m/attendance_day' }),
      stat('Abwesenheiten zur Genehmigung', 'leave', { filter: 'f.state=requested', ignoreRange: true, link: '/urlaub' }),
      stat('Abwesend heute', 'leave', { filter: 'f.state=approved&f.dateFrom__lte={{heute}}&f.dateTo__gte={{heute}}', ignoreRange: true }),
      stat('Abwesenheitstage', 'leave', { measure: 'sum', field: 'days', dateField: 'dateFrom', filter: 'f.state=approved' }),
      chart('bar', 'Stunden je Person', 'attendance_day', { measure: 'sum', field: 'netMinutes', groupBy: 'employeeId', dateField: 'day', limit: 15 }, { unit: 'hours' }),
      chart('pie', 'Abwesenheitstage nach Art', 'leave', { measure: 'sum', field: 'days', groupBy: 'typeId', dateField: 'dateFrom', filter: 'f.state=approved' }),
    ]),
  },
  {
    app: 'Mitarbeiter',
    name: 'Übersicht Mitarbeiter',
    description: 'Belegschaft nach Abteilung und Beschäftigungsart',
    timeRange: 'ytd',
    panels: layout([
      stat('Mitarbeiter', 'employee', { ignoreRange: true, link: '/m/employee' }),
      stat('Eintritte', 'employee', { dateField: 'entryDate', compare: true }),
      stat('Austritte', 'employee', { dateField: 'exitDate', compare: true }),
      stat('Überstunden gesamt', 'employee', { measure: 'sum', field: 'overtimeMinutes', ignoreRange: true, unit: 'hours' }),
      chart('bar', 'Nach Abteilung', 'employee', { groupBy: 'departmentId', ignoreRange: true }),
      chart('pie', 'Nach Beschäftigungsart', 'employee', { groupBy: 'employmentType', ignoreRange: true }),
    ]),
  },
  {
    app: 'Kontakte',
    name: 'Übersicht Kontakte',
    description: 'Kunden und Lieferanten',
    timeRange: 'all',
    panels: layout([
      stat('Kunden', 'partner', { filter: 'f.isCustomer=true', link: '/m/partner?f.isCustomer=true' }),
      stat('Lieferanten', 'partner', { filter: 'f.isSupplier=true', link: '/m/partner?f.isSupplier=true' }),
      stat('Unternehmen', 'partner', { filter: 'f.isCompany=true' }),
      stat('Personen', 'partner', { filter: 'f.isCompany=false' }),
      chart('bar', 'Kunden nach Ort', 'partner', { groupBy: 'city', filter: 'f.isCustomer=true', limit: 10 }, {}, 12),
    ]),
  },
  {
    app: 'Produkte',
    name: 'Übersicht Produkte',
    description: 'Sortiment nach Kategorie und Art',
    timeRange: 'all',
    panels: layout([
      stat('Produkte', 'product', { link: '/m/product' }),
      stat('Verkaufbar', 'product', { filter: 'f.canBeSold=true' }),
      stat('Einkaufbar', 'product', { filter: 'f.canBePurchased=true' }),
      stat('Mit Seriennummer (Geräte)', 'device', { link: '/m/device' }),
      chart('bar', 'Produkte nach Kategorie', 'product', { groupBy: 'categoryId', limit: 12 }),
      chart('pie', 'Produkte nach Art', 'product', { groupBy: 'type' }),
    ]),
  },
  {
    app: null,
    name: 'Geschäftsführung',
    description: 'Umsatz, Auftragsbestand, Pipeline, Verträge und Einkauf auf einen Blick (Beispiel, frei anpassbar)',
    timeRange: 'ytd',
    visibility: 'roles',
    panels: layout([
      stat('Umsatz (netto)', 'invoice', { measure: 'sum', field: 'amountUntaxed', dateField: 'invoiceDate', filter: BOOKED, unit: 'money', compare: true, link: '/m/invoice' }),
      stat('Auftragsbestand (beauftragt)', 'sale_order', { measure: 'sum', field: 'amountUntaxed', filter: 'f.state=confirmed', ignoreRange: true, unit: 'money' }),
      stat('Pipeline offen', 'lead', { measure: 'sum', field: 'expectedRevenue', filter: 'f.state=open', ignoreRange: true, unit: 'money' }),
      stat('Vertragsumsatz im Jahr', 'service_contract', { measure: 'sum', field: 'amountPerYear', filter: 'f.state=active,notice', ignoreRange: true, unit: 'money' }),
      chart('bar', 'Umsatz je Monat', 'invoice', { measure: 'sum', field: 'amountUntaxed', dateField: 'invoiceDate', interval: 'month', filter: BOOKED }, { unit: 'money' }, 8),
      chart('pie', 'Umsatz nach Geschäftsbereich', 'invoice', { measure: 'sum', field: 'amountUntaxed', groupBy: 'businessAreaId', dateField: 'invoiceDate', filter: BOOKED }, { unit: 'money' }, 4),
      stat('Offene Posten', 'invoice', { measure: 'sum', field: 'amountResidual', filter: 'f.state=posted', ignoreRange: true, unit: 'money', lowerIsBetter: true }),
      stat('Bestellvolumen (netto)', 'purchase_order', { measure: 'sum', field: 'amountUntaxed', dateField: 'date', filter: 'f.state=approved,sent,received', unit: 'money', compare: true }),
      stat('Gearbeitete Stunden', 'attendance_day', { measure: 'sum', field: 'netMinutes', dateField: 'day', unit: 'hours', compare: true }),
      stat('Aufgaben über der Frist', 'task', { filter: 'f.doneAt=null&f.deadline__lt={{heute}}', ignoreRange: true, lowerIsBetter: true }),
      {
        title: 'Top-Kunden nach Umsatz (SQL-Beispiel)',
        type: 'bar',
        source: 'sql',
        w: 12,
        sql: `-- Beispiel für eine SQL-Abfrage wie in Grafana: Platzhalter $__timeFilter, $__companies
SELECT p.name AS kunde, sum(i.amount_untaxed) AS umsatz
FROM invoices i
JOIN partners p ON p.id = i.partner_id
WHERE i.state IN ('posted', 'paid') AND i.kind = 'invoice'
  AND $__timeFilter(i.invoice_date)
  AND i.company_id = ANY($__companies)
GROUP BY p.name
ORDER BY umsatz DESC
LIMIT 10`,
        options: { unit: 'money' },
      },
    ]),
  },
];
