/**
 * Kalender-Abos (ICS) – siehe docs/module/kalender-abo.md.
 *
 * Ein Abo ist eine geheime Adresse (…/api/calendar/feed/<Schlüssel>.ics), die Outlook, Google, Apple oder Thunderbird
 * regelmäßig abrufen. Zwei Arten:
 *  - „Mein Kalender“ (personal): eigene Einsätze, Abwesenheiten, Aufgaben-Fristen, Vor-Ort-Termine, Schulungen, Maßnahmen,
 *    Wartungen und Fahrzeugtermine – jede Quelle nur mit dem passenden Recht (bzw. Selbstbedienungs-Recht).
 *  - Kalender einer Ansicht (view): jedes Modell mit Kalender, mit den Filtern der Ansicht, gelesen mit den Rechten des Benutzers.
 * Beim Abruf gilt immer der aktuelle Stand: Benutzer gesperrt → keine Daten; Recht weg → Quelle bzw. Kalender leer/abgelehnt;
 * Unternehmen schaltet Abos aus → abgelehnt.
 */
import { createHash, randomBytes } from 'node:crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import { loadUserContext } from '../auth/auth';
import { appUrl } from '../auth/sso';
import { UserError } from '../core/errors';
import type { FieldDef, ModelDef, UserContext } from '../core/model';
import { isModelOn } from '../core/modules';
import { textValue } from '../core/pdf';
import { getModel, hasPermission } from '../core/registry';
import { RecordsService } from '../core/records.service';
import { decryptSecret, encryptSecret } from '../core/secrets';
import { db } from '../db/client';
import { calendarFeeds, companies, users } from '../db/schema';
import { IcsEvent, renderIcs } from './ics';

type Row = Record<string, any>;
type Feed = typeof calendarFeeds.$inferSelect;

export const MAX_FEEDS = 20;
/** Zeitraum eines Abrufs: so weit zurück und voraus */
const PAST_DAYS = 60;
const FUTURE_DAYS = 400;
const MAX_EVENTS = 2000;

/* ───────────── Schlüssel ───────────── */

export const TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;
const hashToken = (t: string) => createHash('sha256').update(`kraken-calendar:${t}`).digest('hex');

export function newToken() {
  const token = randomBytes(24).toString('base64url'); // 32 Zeichen
  return { token, tokenHash: hashToken(token), tokenEnc: encryptSecret(token), prefix: token.slice(0, 6) };
}

export const feedPath = (token: string) => `/api/calendar/feed/${token}.ics`;

/* ───────────── Zeitraum, Hilfen ───────────── */

const berlinDay = (d: Date) => d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86400_000);

interface Range {
  from: Date;
  to: Date;
  fromDay: string;
  toDay: string;
}

function rangeNow(now = new Date()): Range {
  const from = addDays(now, -PAST_DAYS);
  const to = addDays(now, FUTURE_DAYS);
  return { from, to, fromDay: berlinDay(from), toDay: berlinDay(to) };
}

const uidHost = () => {
  try {
    return appUrl() ? new URL(appUrl()).hostname : 'kraken-erp';
  } catch {
    return 'kraken-erp';
  }
};
const link = (path: string) => (appUrl() ? `${appUrl()}${path}` : null);
const join = (parts: (string | null | undefined)[], sep: string) => parts.map((p) => (p ?? '').toString().trim()).filter(Boolean).join(sep);
const address = (street?: string | null, zip?: string | null, city?: string | null) => join([street, join([zip, city], ' ')], ', ');
const lines = (pairs: [string, string | null | undefined][]) => pairs.filter(([, v]) => v && String(v).trim()).map(([k, v]) => `${k}: ${String(v).trim()}`);

/* ───────────── Mein Kalender: Quellen ───────────── */

interface Ctx {
  user: UserContext;
  employeeId: number | null;
  range: Range;
  details: boolean;
  feedId: number;
}

interface Source {
  key: string;
  label: string;
  /** Kurztitel ohne Einzelheiten */
  plain: string;
  /** standardmäßig angehakt */
  preset: boolean;
  needsEmployee?: boolean;
  /** eines dieser Rechte (Modell.Aktion bzw. Selbstbedienung) */
  perms: string[];
  /** Modul der Quelle (ausgeschaltet → nicht angeboten) */
  model?: string;
  load(ctx: Ctx): Promise<IcsEvent[]>;
}

const may = (user: UserContext, perm: string) => {
  const [m, a] = perm.split('.');
  return hasPermission(user.permissions, m, a);
};

const uid = (feedId: number, model: string, id: number | string) => `${model}-${id}-f${feedId}@${uidHost()}`;

async function rows(q: ReturnType<typeof sql>): Promise<Row[]> {
  return (await db.execute(q)).rows as Row[];
}

export const SOURCES: Source[] = [
  {
    key: 'assignments',
    label: 'Einsätze (Einsatzplanung)',
    plain: 'Einsatz',
    preset: true,
    needsEmployee: true,
    perms: ['assignment.read', 'attendance.self'],
    model: 'assignment',
    async load(ctx) {
      const list = await rows(sql`
        SELECT a.id, a.start, a."end", a.label, a.note, a.number, a.updated_at,
          p.name AS project, p.code, p.street AS p_street, p.zip AS p_zip, p.city AS p_city,
          t.name AS task, t.number AS task_number, t.site_street, t.site_zip, t.site_city,
          v.license_plate, v.name AS vehicle
        FROM assignments a
        LEFT JOIN projects p ON p.id = a.project_id
        LEFT JOIN tasks t ON t.id = a.task_id
        LEFT JOIN vehicles v ON v.id = a.vehicle_id
        WHERE a.employee_id = ${ctx.employeeId} AND a.active AND a."end" >= ${ctx.range.from} AND a.start < ${ctx.range.to}
        ORDER BY a.start LIMIT ${MAX_EVENTS}`);
      return list.map((r) => {
        const project = r.project ? join([r.code, r.project], ' ') : null;
        const own = r.label && r.label !== r.code ? r.label : null;
        const day = berlinDay(new Date(r.start));
        return {
          uid: uid(ctx.feedId, 'assignment', r.id),
          start: r.start,
          end: r.end,
          allDay: false,
          summary: ctx.details ? join([own, project, r.task], ' – ') || 'Einsatz' : 'Einsatz',
          location: ctx.details ? address(r.site_street, r.site_zip, r.site_city) || address(r.p_street, r.p_zip, r.p_city) : null,
          description: ctx.details
            ? [
                ...lines([
                  ['Projekt', project],
                  ['Aufgabe', join([r.task_number, r.task], ' ')],
                  ['Fahrzeug', r.license_plate ? join([r.license_plate, r.vehicle && `(${r.vehicle})`], ' ') : r.vehicle],
                  ['Einsatz', r.number],
                ]),
                ...(r.note ? ['', r.note] : []),
              ].join('\n')
            : null,
          url: link(`/heute?d=${day}`),
          categories: ['Einsatz'],
          lastModified: r.updated_at,
        };
      });
    },
  },
  {
    key: 'leave',
    label: 'Abwesenheiten (Urlaub, Gleitzeit …)',
    plain: 'Abwesend',
    preset: true,
    needsEmployee: true,
    perms: ['leave.self', 'leave.read'],
    model: 'leave',
    async load(ctx) {
      const list = await rows(sql`
        SELECT l.id, l.date_from::text AS date_from, l.date_to::text AS date_to, l.day_part, l.state, l.updated_at, lt.name AS type
        FROM leaves l JOIN leave_types lt ON lt.id = l.type_id
        WHERE l.employee_id = ${ctx.employeeId} AND l.active AND l.state IN ('requested', 'approved')
          AND l.date_to >= ${ctx.range.fromDay}::date AND l.date_from <= ${ctx.range.toDay}::date
        ORDER BY l.date_from LIMIT ${MAX_EVENTS}`);
      return list.map((r) => {
        const part = r.day_part === 'am' ? ' (vormittags)' : r.day_part === 'pm' ? ' (nachmittags)' : '';
        const requested = r.state === 'requested';
        return {
          uid: uid(ctx.feedId, 'leave', r.id),
          start: r.date_from,
          end: r.date_to,
          allDay: true,
          summary: `${ctx.details ? r.type : 'Abwesend'}${part}${requested ? ' – beantragt' : ''}`,
          status: requested ? 'TENTATIVE' : 'CONFIRMED',
          url: link('/urlaub'),
          categories: ['Abwesenheit'],
          lastModified: r.updated_at,
        } satisfies IcsEvent;
      });
    },
  },
  {
    key: 'tasks',
    label: 'Fristen meiner Aufgaben',
    plain: 'Frist',
    preset: true,
    needsEmployee: true,
    perms: ['task.read'],
    model: 'task',
    async load(ctx) {
      const list = await rows(sql`
        SELECT t.id, t.number, t.name, t.deadline::text AS deadline, t.priority, t.site_street, t.site_zip, t.site_city, t.updated_at,
          p.name AS project, p.code
        FROM tasks t
        JOIN task_assignees ta ON ta.task_id = t.id AND ta.employee_id = ${ctx.employeeId}
        LEFT JOIN task_stages s ON s.id = t.stage_id
        LEFT JOIN projects p ON p.id = t.project_id
        WHERE t.active AND t.deadline IS NOT NULL AND NOT coalesce(s.closed, false)
          AND t.deadline BETWEEN ${ctx.range.fromDay}::date AND ${ctx.range.toDay}::date
        ORDER BY t.deadline LIMIT ${MAX_EVENTS}`);
      return list.map((r) => ({
        uid: uid(ctx.feedId, 'task', r.id),
        start: r.deadline,
        allDay: true,
        summary: ctx.details ? `Frist: ${join([r.number, r.name], ' ')}${r.priority === '1' ? ' (dringend)' : ''}` : 'Frist',
        location: ctx.details ? address(r.site_street, r.site_zip, r.site_city) : null,
        description: ctx.details ? lines([['Projekt', r.project ? join([r.code, r.project], ' ') : null]]).join('\n') : null,
        url: link(`/m/task/${r.id}`),
        transparent: true,
        categories: ['Aufgabe'],
        lastModified: r.updated_at,
      }));
    },
  },
  {
    key: 'visits',
    label: 'Vor-Ort-Termine (Vertrieb)',
    plain: 'Vor-Ort-Termin',
    preset: true,
    perms: ['lead.read'],
    model: 'lead',
    async load(ctx) {
      const list = await rows(sql`
        SELECT id, name, site_visit_at, contact_name, phone, street, zip, city, updated_at FROM leads
        WHERE user_id = ${ctx.user.id} AND active AND state = 'open' AND site_visit_at >= ${ctx.range.from} AND site_visit_at < ${ctx.range.to}
        ORDER BY site_visit_at LIMIT ${MAX_EVENTS}`);
      return list.map((r) => ({
        uid: uid(ctx.feedId, 'lead', r.id),
        start: r.site_visit_at,
        allDay: false,
        summary: ctx.details ? `Vor-Ort-Termin: ${r.name}` : 'Vor-Ort-Termin',
        location: ctx.details ? address(r.street, r.zip, r.city) : null,
        description: ctx.details ? lines([['Ansprechpartner', r.contact_name], ['Telefon', r.phone]]).join('\n') : null,
        url: link(`/m/lead/${r.id}`),
        categories: ['Vertrieb'],
        lastModified: r.updated_at,
      }));
    },
  },
  {
    key: 'trainings',
    label: 'Schulungstermine',
    plain: 'Schulung',
    preset: true,
    needsEmployee: true,
    perms: ['lms.self', 'lms_session.read'],
    model: 'lms_session',
    async load(ctx) {
      const list = await rows(sql`
        SELECT s.id, s.name, s.starts_at, s.ends_at, s.location, s.updated_at, c.title, c.duration_minutes
        FROM lms_session_participants sp
        JOIN lms_sessions s ON s.id = sp.session_id
        JOIN lms_courses c ON c.id = s.course_id
        WHERE sp.employee_id = ${ctx.employeeId} AND s.state <> 'cancelled' AND s.starts_at >= ${ctx.range.from} AND s.starts_at < ${ctx.range.to}
        ORDER BY s.starts_at LIMIT ${MAX_EVENTS}`);
      return list.map((r) => ({
        uid: uid(ctx.feedId, 'lms_session', r.id),
        start: r.starts_at,
        end: r.ends_at ?? (r.duration_minutes ? new Date(new Date(r.starts_at).getTime() + Number(r.duration_minutes) * 60_000) : null),
        allDay: false,
        summary: ctx.details ? `Schulung: ${r.name || r.title}` : 'Schulung',
        location: ctx.details ? r.location : null,
        description: ctx.details && r.name && r.name !== r.title ? lines([['Kurs', r.title]]).join('\n') : null,
        url: link(`/schulungen/termin/${r.id}`),
        categories: ['Schulung'],
        lastModified: r.updated_at,
      }));
    },
  },
  {
    key: 'findings',
    label: 'Maßnahmen Arbeitsschutz (verantwortlich)',
    plain: 'Maßnahme fällig',
    preset: true,
    perms: ['finding.read'],
    model: 'finding',
    async load(ctx) {
      const list = await rows(sql`
        SELECT f.id, f.name, f.deadline::text AS deadline, f.updated_at, i.name AS inspection
        FROM findings f LEFT JOIN inspections i ON i.id = f.inspection_id
        WHERE f.user_id = ${ctx.user.id} AND f.active AND f.closed_at IS NULL AND f.deadline IS NOT NULL
          AND f.deadline BETWEEN ${ctx.range.fromDay}::date AND ${ctx.range.toDay}::date
        ORDER BY f.deadline LIMIT ${MAX_EVENTS}`);
      return list.map((r) => ({
        uid: uid(ctx.feedId, 'finding', r.id),
        start: r.deadline,
        allDay: true,
        summary: ctx.details ? `Maßnahme fällig: ${r.name}` : 'Maßnahme fällig',
        description: ctx.details ? lines([['Begehung', r.inspection]]).join('\n') : null,
        url: link(`/m/finding/${r.id}`),
        transparent: true,
        categories: ['Arbeitsschutz'],
        lastModified: r.updated_at,
      }));
    },
  },
  {
    key: 'service',
    label: 'Wartungen aus Serviceverträgen (zuständig)',
    plain: 'Wartung fällig',
    preset: true,
    perms: ['service_contract.read'],
    model: 'service_contract',
    async load(ctx) {
      const list = await rows(sql`
        SELECT c.id, c.name, c.next_service_on::text AS day, c.site_street, c.site_zip, c.site_city, c.updated_at, p.name AS partner
        FROM service_contracts c LEFT JOIN partners p ON p.id = c.partner_id
        WHERE c.user_id = ${ctx.user.id} AND c.active AND c.state IN ('active', 'notice') AND c.next_service_on IS NOT NULL
          AND c.next_service_on BETWEEN ${ctx.range.fromDay}::date AND ${ctx.range.toDay}::date
        ORDER BY c.next_service_on LIMIT ${MAX_EVENTS}`);
      return list.map((r) => ({
        uid: uid(ctx.feedId, 'service_contract', r.id),
        start: r.day,
        allDay: true,
        summary: ctx.details ? `Wartung fällig: ${r.name}` : 'Wartung fällig',
        location: ctx.details ? address(r.site_street, r.site_zip, r.site_city) : null,
        description: ctx.details ? lines([['Kunde', r.partner]]).join('\n') : null,
        url: link(`/m/service_contract/${r.id}`),
        transparent: true,
        categories: ['Service'],
        lastModified: r.updated_at,
      }));
    },
  },
  {
    key: 'equipment',
    label: 'Prüftermine meiner Arbeitsmittel (bei mir oder in meinem Fahrzeug)',
    plain: 'Prüfung fällig',
    preset: true,
    needsEmployee: true,
    perms: ['equipment.read'],
    model: 'equipment',
    async load(ctx) {
      const list = await rows(sql`
        SELECT e.id, e.number, e.name, e.next_due::text AS day, e.updated_at, v.license_plate
        FROM equipment e LEFT JOIN vehicles v ON v.id = e.vehicle_id
        WHERE e.active AND e.next_due IS NOT NULL AND (e.employee_id = ${ctx.employeeId} OR v.driver_id = ${ctx.employeeId})
          AND e.next_due BETWEEN ${ctx.range.fromDay}::date AND ${ctx.range.toDay}::date
        ORDER BY e.next_due LIMIT ${MAX_EVENTS}`);
      return list.map((r) => ({
        uid: uid(ctx.feedId, 'equipment', r.id),
        start: r.day,
        allDay: true,
        summary: ctx.details ? `Prüfung fällig: ${r.name} (${r.number})` : 'Prüfung fällig',
        description: ctx.details ? lines([['Fahrzeug', r.license_plate], ['Hinweis', 'Bis zu diesem Tag zur Prüfung abgeben – danach ist es gesperrt']]).join('\n') : null,
        url: link(`/m/equipment/${r.id}`),
        transparent: true,
        categories: ['Arbeitsschutz'],
        lastModified: r.updated_at,
      }));
    },
  },
  {
    key: 'fleet',
    label: 'Termine meines Fahrzeugs (Werkstatt, Prüfungen)',
    plain: 'Fahrzeugtermin',
    preset: true,
    perms: ['fleet.self', 'vehicle_maintenance.read'],
    model: 'vehicle_maintenance',
    async load(ctx) {
      const list = await rows(sql`
        SELECT m.id, m.name, m.planned_date::text AS day, m.updated_at, v.license_plate, v.name AS vehicle, p.name AS partner
        FROM vehicle_maintenances m
        JOIN vehicles v ON v.id = m.vehicle_id
        LEFT JOIN partners p ON p.id = m.partner_id
        WHERE m.active AND m.state = 'planned' AND (m.user_id = ${ctx.user.id} OR (${ctx.employeeId}::int IS NOT NULL AND v.driver_id = ${ctx.employeeId}))
          AND m.planned_date BETWEEN ${ctx.range.fromDay}::date AND ${ctx.range.toDay}::date
        ORDER BY m.planned_date LIMIT ${MAX_EVENTS}`);
      return list.map((r) => ({
        uid: uid(ctx.feedId, 'vehicle_maintenance', r.id),
        start: r.day,
        allDay: true,
        summary: ctx.details ? `${r.license_plate || r.vehicle}: ${r.name}` : 'Fahrzeugtermin',
        description: ctx.details ? lines([['Fahrzeug', r.vehicle], ['Werkstatt', r.partner]]).join('\n') : null,
        url: link(hasPermission(ctx.user.permissions, 'vehicle_maintenance', 'read') ? `/m/vehicle_maintenance/${r.id}` : '/fuhrpark'),
        transparent: true,
        categories: ['Fuhrpark'],
        lastModified: r.updated_at,
      }));
    },
  },
  {
    key: 'holidays',
    label: 'Gesetzliche Feiertage',
    plain: 'Feiertag',
    preset: false,
    perms: [],
    async load(ctx) {
      const list = await rows(sql`
        SELECT h.day::text AS day, h.name FROM companies c,
          generate_series(${Number(ctx.range.fromDay.slice(0, 4))}::int, ${Number(ctx.range.toDay.slice(0, 4))}::int) y,
          kraken_holidays(y, c.holiday_state) h
        WHERE c.id = ${ctx.user.companyId} AND h.day BETWEEN ${ctx.range.fromDay}::date AND ${ctx.range.toDay}::date
        ORDER BY h.day`);
      return list.map((r) => ({
        uid: uid(ctx.feedId, 'holiday', r.day),
        start: r.day,
        allDay: true,
        summary: r.name,
        transparent: true,
        categories: ['Feiertag'],
      }));
    },
  },
];

const sourceOf = (key: string) => SOURCES.find((s) => s.key === key);

async function employeeOfUser(userId: number): Promise<number | null> {
  const [r] = await rows(sql`SELECT id FROM employees WHERE user_id = ${userId} AND active ORDER BY id LIMIT 1`);
  return r ? Number(r.id) : null;
}

/** Warum eine Quelle nicht geht (null = verfügbar) */
function unavailable(s: Source, user: UserContext, employeeId: number | null): string | null {
  if (s.model && !isModelOn(s.model)) return 'Modul ausgeschaltet';
  if (s.perms.length && !s.perms.some((p) => may(user, p))) return 'keine Berechtigung';
  if (s.needsEmployee && !employeeId) return 'Benutzer ist mit keinem Mitarbeiter verknüpft';
  return null;
}

export async function sourceList(user: UserContext) {
  const employeeId = await employeeOfUser(user.id);
  return SOURCES.map((s) => ({ key: s.key, label: s.label, preset: s.preset, unavailable: unavailable(s, user, employeeId) }));
}

/** Vorbelegung: alle verfügbaren, die standardmäßig angehakt sind */
export async function presetSources(user: UserContext) {
  return (await sourceList(user)).filter((s) => s.preset && !s.unavailable).map((s) => s.key);
}

async function personalEvents(feed: Feed, user: UserContext, range: Range): Promise<IcsEvent[]> {
  const employeeId = await employeeOfUser(user.id);
  const ctx: Ctx = { user, employeeId, range, details: feed.details, feedId: feed.id };
  const out: IcsEvent[] = [];
  for (const key of feed.sources) {
    const s = sourceOf(key);
    if (!s || unavailable(s, user, employeeId)) continue; // Recht oder Mitarbeiter weggefallen: Quelle still weglassen
    out.push(...(await s.load(ctx)));
  }
  return out;
}

/* ───────────── Kalender einer Ansicht ───────────── */

/** Modell mit Kalender, das der Benutzer lesen darf */
export function viewModel(name: string, user: UserContext): ModelDef {
  const def = getModel(name);
  if (!def?.calendar) throw new UserError('Für diese Ansicht gibt es keinen Kalender', 400);
  if (!isModelOn(def.name)) throw new UserError(`${def.labelPlural}: Modul ist ausgeschaltet`, 403);
  if (!hasPermission(user.permissions, def.name, 'read')) throw new UserError(`Keine Berechtigung für ${def.labelPlural}`, 403);
  return def;
}

/**
 * Filter der Ansicht übernehmen: nur Feldnamen (mit Bereich __lt …), keine Zeitraum-Filter auf Beginn/Ende (den Zeitraum
 * bestimmt das Abo), Suchtext als „q“.
 */
export function cleanFilters(def: ModelDef, raw: Record<string, unknown>): Record<string, string> {
  const cal = def.calendar!;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw ?? {})) {
    if (v === null || v === undefined || v === '') continue;
    const value = String(v).slice(0, 500);
    if (k === 'q') {
      out.q = value.slice(0, 200);
      continue;
    }
    const m = /^([A-Za-z][A-Za-z0-9]*)(__(lt|lte|gt|gte))?$/.exec(k);
    if (!m) throw new UserError(`Ungültiger Filter „${k}“`, 400);
    if (m[2] && (m[1] === cal.start || m[1] === cal.end)) continue;
    if (m[1] !== 'id' && !def.fields[m[1]]) throw new UserError(`Filter auf unbekanntes Feld „${m[1]}“`, 400);
    out[k] = value;
  }
  if (Object.keys(out).length > 20) throw new UserError('Zu viele Filter', 400);
  return out;
}

/** Filter lesbar: „Mitarbeiter: Max Muster · Suche: Kanal“ */
export async function filterText(records: RecordsService, def: ModelDef, user: UserContext, filters: Record<string, string>) {
  return (await filterParts(records, def, user, filters)).map((p) => `${p.label}: ${p.value}`).join(' · ');
}

/** Vorschlag für den Namen: „Einsätze – Max Muster“ (Auswahlfeld des Kalenders ohne Bezeichnung, andere Filter mit) */
export async function suggestName(records: RecordsService, def: ModelDef, user: UserContext, filters: Record<string, string>) {
  const parts = await filterParts(records, def, user, filters);
  const text = parts.map((p) => (p.key === def.calendar?.filter ? p.value : `${p.label}: ${p.value}`)).join(' · ');
  return `${def.labelPlural}${text ? ` – ${text}` : ''}`.slice(0, 100);
}

async function filterParts(records: RecordsService, def: ModelDef, user: UserContext, filters: Record<string, string>) {
  const parts: { key: string; label: string; value: string }[] = [];
  for (const [k, v] of Object.entries(filters)) {
    if (k === 'q') {
      parts.push({ key: k, label: 'Suche', value: v });
      continue;
    }
    const [key, op] = k.split('__');
    const f: FieldDef | undefined = def.fields[key];
    const label = f?.label ?? key;
    let value = v;
    if (v === 'null') value = 'leer';
    else if (f?.type === 'many2one' && f.relation) {
      const rel = getModel(f.relation);
      const ids = v.split(',').filter((x) => /^\d+$/.test(x));
      if (rel && ids.length && hasPermission(user.permissions, rel.name, 'read')) {
        const res = await records.list(rel, user, { filters: { id: ids.join(',') }, active: 'all', limit: 20, offset: 0 }).catch(() => null);
        if (res?.items.length) value = res.items.map((r) => String(r[rel.displayField] ?? `#${r.id}`)).join(', ');
      }
    } else if (f) value = v.split(',').map((x) => textValue(f, key, { [key]: x })).join(', ') || v;
    const opText = op ? { lt: ' vor', lte: ' bis', gt: ' nach', gte: ' ab' }[op] ?? '' : '';
    parts.push({ key: k, label: `${label}${opText}`, value });
  }
  return parts;
}

const LOCATION_FIELDS: [string, string, string][] = [
  ['siteStreet', 'siteZip', 'siteCity'],
  ['street', 'zip', 'city'],
];

function matches(v: unknown, values?: string[], empty?: boolean) {
  const isEmpty = v === null || v === undefined || v === '' || v === false || (Array.isArray(v) && !v.length);
  if (empty) return isEmpty;
  if (Array.isArray(v)) return values ? v.some((x) => values.includes(String(x))) : v.length > 0;
  return values ? values.includes(String(v)) : !isEmpty;
}

async function viewEvents(records: RecordsService, feed: Feed, user: UserContext, range: Range): Promise<IcsEvent[]> {
  const def = viewModel(feed.model!, user);
  const cal = def.calendar!;
  const startField = def.fields[cal.start];
  const isDate = startField.type === 'date';
  const at = (d: Date) => (isDate ? berlinDay(d) : d.toISOString());
  const { q, ...filters } = feed.filters ?? {};
  const base = { q, active: 'true' as const, sort: cal.start, offset: 0, limit: MAX_EVENTS };
  const parts = [
    await records.list(def, user, { ...base, filters: { ...filters, [`${cal.start}__gte`]: at(range.from), [`${cal.start}__lt`]: at(range.to) } }),
  ];
  // Einträge, die vorher begonnen haben und noch hineinreichen (z. B. Projekte über Monate)
  if (cal.end) parts.push(await records.list(def, user, { ...base, filters: { ...filters, [`${cal.start}__lt`]: at(range.from), [`${cal.end}__gte`]: at(range.from) } }));
  const seen = new Set<number>();
  const items = parts.flatMap((p) => p.items as Row[]).filter((r) => !seen.has(r.id) && !!seen.add(r.id));

  // der gefilterte Wert (z. B. ein Mitarbeiter) steht im Namen des Kalenders – in den Titeln weglassen
  const fixed = cal.filter && /^\d+$/.test(filters[cal.filter] ?? '') ? cal.filter : null;
  const titleKeys = cal.title.filter((k) => k !== fixed && def.fields[k]);
  const extraKeys = Object.entries(def.fields)
    .filter(([k, f]) => f.list && !f.hidden && k !== cal.start && k !== cal.end && k !== fixed && !titleKeys.includes(k) && !['many2many', 'one2many', 'text', 'html', 'password', 'secret', 'binary', 'image', 'signature'].includes(f.type))
    .map(([k]) => k)
    .slice(0, 8);
  const loc = LOCATION_FIELDS.find(([s, , c]) => def.fields[s] || def.fields[c]);
  const now = new Date();

  const out: IcsEvent[] = [];
  for (const r of items) {
    const start = r[cal.start];
    if (!start) continue;
    if (cal.muted && matches(r[cal.muted.field], cal.muted.values)) continue; // abgelehnt, storniert, erledigt …
    const w = cal.warn;
    const overduePast = (v: string) => (v.length === 10 ? v < berlinDay(now) : new Date(v) < now);
    const warned = !!w && !(w.unless && r[w.unless]) && (!w.overdue || overduePast(String(start))) && matches(r[w.field], w.values, w.empty);
    let end = cal.end ? r[cal.end] : null;
    if (cal.end && !end && !isDate && new Date(start) < now) end = now; // läuft noch (z. B. Anwesenheit)
    const title = titleKeys.map((k) => textValue(def.fields[k], k, r)).filter(Boolean).join(' · ') || def.label;
    const locationText = loc ? address(r[loc[0]], r[loc[1]], r[loc[2]]) : def.fields.location?.type === 'char' ? r.location : null;
    out.push({
      uid: uid(feed.id, def.name, r.id),
      start: isDate ? String(start).slice(0, 10) : start,
      end: end ? (isDate ? String(end).slice(0, 10) : end) : null,
      allDay: isDate,
      summary: (feed.details ? title : def.label) + (warned ? ` – ${w!.label ?? 'prüfen'}` : ''),
      location: feed.details ? locationText || null : null,
      description: feed.details ? extraKeys.map((k) => [def.fields[k].label, textValue(def.fields[k], k, r)] as [string, string]).filter(([, v]) => v).map(([l, v]) => `${l}: ${v}`).join('\n') : null,
      url: link(`/m/${def.name}/${r.id}`),
      // Fristen ohne Ende belegen keine Zeit; Zeiträume (Einsätze, Abwesenheiten) schon
      transparent: !cal.end,
      categories: [def.label],
      lastModified: r.updatedAt ?? null,
    });
  }
  return out;
}

/* ───────────── Abruf ───────────── */

/** Kontext des Besitzers mit allen freigeschalteten Unternehmen (wie bei einer Anmeldung ohne Auswahl) */
async function ownerContext(userId: number) {
  const user = await loadUserContext(userId);
  if (!user) return null;
  user.allCompanyIds = [...user.companyIds];
  return user;
}

/** Schalter am Hauptunternehmen des Benutzers (nicht am gerade gewählten – das Abo kennt keine Auswahl) */
async function companyAllows(userId: number) {
  const [c] = await db
    .select({ on: companies.calendarFeeds })
    .from(users)
    .innerJoin(companies, eq(companies.id, users.companyId))
    .where(eq(users.id, userId));
  return !!c?.on;
}

export async function assertAllowed(user: UserContext) {
  if (!(await companyAllows(user.id))) {
    throw new UserError('Kalender-Abos sind in Ihrem Unternehmen ausgeschaltet (Einstellungen › Unternehmen › Datenschutz)', 403);
  }
}

export async function eventsOf(records: RecordsService, feed: Feed, user: UserContext, now = new Date()): Promise<IcsEvent[]> {
  const range = rangeNow(now);
  const list = feed.kind === 'personal' ? await personalEvents(feed, user, range) : await viewEvents(records, feed, user, range);
  const startOf = (e: IcsEvent) => (typeof e.start === 'string' ? e.start : e.start.toISOString());
  return list.sort((a, b) => startOf(a).localeCompare(startOf(b))).slice(0, MAX_EVENTS);
}

export function calendarName(feed: Pick<Feed, 'name'>, user: UserContext) {
  return feed.name.toLowerCase().includes(user.name.toLowerCase()) ? `Kraken: ${feed.name}` : `Kraken: ${feed.name} (${user.name})`;
}

const lastUse = new Map<number, number>();

/** Abruf über die geheime Adresse: ICS-Text oder Fehler (404 unbekannt/gesperrt, 403 ausgeschaltet bzw. ohne Recht) */
export async function renderFeed(records: RecordsService, token: string, client: string | null) {
  if (!TOKEN_RE.test(token)) throw new UserError('Kalender-Abo nicht gefunden', 404);
  const [feed] = await db.select().from(calendarFeeds).where(eq(calendarFeeds.tokenHash, hashToken(token)));
  if (!feed?.active) throw new UserError('Kalender-Abo nicht gefunden', 404);
  const user = await ownerContext(feed.userId);
  if (!user) throw new UserError('Kalender-Abo nicht gefunden', 404);
  await assertAllowed(user);
  const events = await eventsOf(records, feed, user);
  // „Zuletzt abgerufen“ höchstens alle fünf Minuten schreiben
  if ((lastUse.get(feed.id) ?? 0) < Date.now() - 5 * 60_000) {
    lastUse.set(feed.id, Date.now());
    const agent = client ? client.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 100) : null;
    await db.update(calendarFeeds).set({ lastUsedAt: new Date(), lastClient: agent }).where(eq(calendarFeeds.id, feed.id));
  }
  return renderIcs({ name: calendarName(feed, user), description: 'Kalender-Abo aus Kraken ERP – Änderungen bitte in Kraken vornehmen', events });
}

/* ───────────── Verwaltung (eigene Abos) ───────────── */

export async function myFeeds(records: RecordsService, user: UserContext) {
  const list = await db.select().from(calendarFeeds).where(and(eq(calendarFeeds.userId, user.id), eq(calendarFeeds.active, true))).orderBy(asc(calendarFeeds.id));
  return Promise.all(list.map((f) => present(records, f, user)));
}

export async function present(records: RecordsService, f: Feed, user: UserContext) {
  let token: string | null = null;
  try {
    token = decryptSecret(f.tokenEnc);
  } catch {
    token = null; // Schlüssel geändert: Adresse nicht mehr lesbar → „Neue Adresse“
  }
  const def = f.model ? getModel(f.model) : undefined;
  let filters = '';
  if (def) filters = await filterText(records, def, user, f.filters ?? {}).catch(() => '');
  return {
    id: f.id,
    name: f.name,
    kind: f.kind,
    model: f.model,
    modelLabel: def?.labelPlural ?? null,
    filters,
    sources: f.sources,
    details: f.details,
    path: token ? feedPath(token) : null,
    prefix: f.prefix,
    createdAt: f.createdAt,
    lastUsedAt: f.lastUsedAt,
    lastClient: f.lastClient,
  };
}

export async function ownFeed(user: UserContext, id: number): Promise<Feed> {
  const [f] = await db.select().from(calendarFeeds).where(and(eq(calendarFeeds.id, id), eq(calendarFeeds.userId, user.id), eq(calendarFeeds.active, true)));
  if (!f) throw new UserError('Kalender-Abo nicht gefunden', 404);
  return f;
}

export async function countFeeds(userId: number) {
  const [r] = await rows(sql`SELECT count(*)::int AS n FROM calendar_feeds WHERE user_id = ${userId} AND active`);
  return Number(r?.n ?? 0);
}

export const validSources = (keys: string[]) => {
  const bad = keys.filter((k) => !sourceOf(k));
  if (bad.length) throw new UserError(`Unbekannte Quelle: ${bad.join(', ')}`, 400);
  return [...new Set(keys)];
};
