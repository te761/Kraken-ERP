/**
 * Datenschutz (DSGVO) für Kontakte, Mitarbeiter, Leads und Tickets:
 *  - Auskunft (Art. 15, Kopie und maschinenlesbar nach Art. 20): alle Datensätze, die auf die Person verweisen,
 *    Verlauf, Notizen und Dateien als ZIP mit Datenauskunft.html, Datenauskunft.json und Dateien/… – nur gestreamt,
 *    nie gespeichert
 *  - Anonymisieren (Art. 17) unter Wahrung der Aufbewahrungspflichten (Art. 17 Abs. 3 lit. b): die Person verschwindet,
 *    Rechnungen, Buchungen, Aufträge und ihre Dateien bleiben. Vorher werden Aufträge, Bestellungen und Anmeldungen der
 *    Bauabzugsteuer als PDF archiviert (unveränderbar), damit sie mit Anschrift reproduzierbar bleiben (§ 257 HGB).
 *  - Löschvorschläge (Fristen abgelaufen, nichts offen), monatliche Erinnerung, Protokoll ohne Namen
 *
 * Fristen, offene Vorgänge und das Anonymisieren selbst rechnet die Datenbank (Migration 0168: privacy_retention,
 * privacy_open_business, privacy_anonymize_*, privacy_due). Recht: „privacy.manage“ – es zeigt alle Daten der Person,
 * auch ohne Leserecht an den einzelnen Modellen, aber nur in den eigenen Unternehmen.
 */
import { and, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { strToU8, zipSync, type Zippable } from 'fflate';
import { Logger, NotFoundException } from '@nestjs/common';
import { db, type Tx } from '../db/client';
import { attachments, companies, privacyLog, users } from '../db/schema';
import { ruleMessage, UserError } from '../core/errors';
import { errText } from '../core/logsafe';
import type { FieldDef, ModelDef, UserContext } from '../core/model';
import { isModelOn } from '../core/modules';
import { formatDate, textValue } from '../core/pdf';
import { renderRecordPdf } from '../core/recordPdf';
import type { RecordsService } from '../core/records.service';
import { allModels, getModel } from '../core/registry';

const log = new Logger('Datenschutz');

export const SUBJECT_MODELS = ['partner', 'employee', 'lead', 'ticket'] as const;
export type SubjectModel = (typeof SUBJECT_MODELS)[number];
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- Datensätze beliebiger Modelle

/** höchstens so viele Einträge je Abschnitt der Auskunft (mehr: Hinweis, gesondert anfordern) */
const ROW_LIMIT = 1000;
/** Dateien in der Auskunft zusammen höchstens so groß – der ZIP entsteht im Speicher */
const FILE_BUDGET = 64 * 1024 * 1024;

/**
 * Verweise, die nicht zur Person gehören: Lieferantenkonditionen und Produkte eines Lieferanten, Ansprechpartner einer
 * Firma (eigene Personen), andere Mitarbeiter mit dieser Person als Vorgesetzter oder Vertretung.
 */
const EXCLUDE = new Set([
  'partner.parentId',
  'product.supplierId',
  'supplier_item.partnerId',
  'supplier_discount.partnerId',
  'datanorm_import.partnerId',
  'stock_reorder_rule.supplierId',
  'employee.managerId',
  'employee.deputyId',
]);
/** Verweise auf das Benutzerkonto eines Mitarbeiters, die die Person selbst betreffen (nicht: was sie als Sachbearbeiter tat) */
const USER_SOURCES = ['ticket.requesterId', 'qm_read_receipt.userId'];

/** Datenschutz sieht alles in den eigenen Unternehmen – auch Felder mit Feldrecht und Modelle ohne Leserecht */
export function privileged(user: UserContext): UserContext {
  return { ...user, permissions: new Set(['*']), companyIds: user.allCompanyIds ?? user.companyIds };
}

export function isSubjectModel(m: string): m is SubjectModel {
  return (SUBJECT_MODELS as readonly string[]).includes(m);
}

function subjectDef(model: string): ModelDef {
  const def = isSubjectModel(model) && isModelOn(model) ? getModel(model) : undefined;
  if (!def) throw new NotFoundException({ message: 'Unbekannte Art von Person' });
  return def;
}

/** Bezeichnung ohne Namen für das Protokoll, z. B. „Kontakt K-00012“ – bleibt nach dem Anonymisieren verständlich */
function refOf(def: ModelDef, row: Row): string {
  const nr = def.name === 'partner' ? row.ref : def.name === 'employee' ? row.personnelNumber : row.number;
  return `${def.label} ${nr || `#${row.id}`}`;
}

const nameOf = (def: ModelDef, row: Row) => String(row[def.displayField] ?? '').trim() || `#${row.id}`;

function emailsOf(model: string, row: Row): string[] {
  const list = model === 'partner' ? [row.email, row.invoiceEmail] : model === 'lead' ? [row.email] : model === 'ticket' ? [row.contactEmail] : [row.workEmail];
  return [...new Set(list.filter((e): e is string => typeof e === 'string' && e.trim() !== '').map((e) => e.trim().toLowerCase()))];
}

function summary(def: ModelDef, row: Row) {
  const info =
    def.name === 'partner'
      ? [row.ref, row.isCompany ? 'Firma' : null, row.email, [row.zip, row.city].filter(Boolean).join(' ')]
      : def.name === 'employee'
        ? [row.personnelNumber ? `Personalnummer ${row.personnelNumber}` : null, row.exitDate ? `ausgetreten ${formatDate(row.exitDate)}` : null, row.workEmail]
        : def.name === 'lead'
          ? [row.number, row.contactName, row.companyName, row.email]
          : [row.number, row.contactName, row.contactEmail];
  return {
    model: def.name,
    id: row.id as number,
    label: nameOf(def, row),
    modelLabel: def.label,
    info: info.filter(Boolean).join(' · '),
    anonymizedAt: (row.anonymizedAt as string | null) ?? null,
    companyId: (row.companyId as number | null) ?? null,
  };
}

const inList = (values: string[]) => sql.join(values.map((v) => sql`${v}`), sql`, `);
const idsOf = (rows: unknown[]) => (rows as { id: number }[]).map((r) => r.id);

/* ───────────── Suche ───────────── */

export async function search(records: RecordsService, user: UserContext, q: string) {
  const priv = privileged(user);
  const term = q.trim();
  if (term.length < 2) return { items: [] };
  const email = term.includes('@') ? term.toLowerCase() : null;
  const items: ReturnType<typeof summary>[] = [];
  for (const model of SUBJECT_MODELS) {
    if (!isModelOn(model)) continue;
    const def = getModel(model)!;
    // Leads und Tickets eines Kontakts gehören zu dessen Auskunft – einzeln nur die ohne Kontakt
    const filters: Record<string, string> = model === 'lead' || model === 'ticket' ? { partnerId: 'null' } : {};
    if (email) {
      const where =
        model === 'partner'
          ? sql`lower(email) = ${email} OR lower(invoice_email) = ${email}`
          : model === 'employee'
            ? sql`lower(work_email) = ${email}`
            : model === 'lead'
              ? sql`lower(email) = ${email}`
              : sql`lower(contact_email) = ${email}`;
      const ids = idsOf((await db.execute(sql`SELECT id FROM ${sql.identifier(TABLES[model])} WHERE ${where} LIMIT 50`)).rows);
      if (!ids.length) continue;
      filters.id = ids.join(',');
    }
    const { items: rows } = await records.list(def, priv, { q: email ? undefined : term, filters, active: 'all', limit: 20, offset: 0 });
    for (const r of rows) items.push(summary(def, r));
  }
  return { items };
}

const TABLES: Record<SubjectModel, string> = { partner: 'partners', employee: 'employees', lead: 'leads', ticket: 'tickets' };

/* ───────────── Quellen: was auf die Person verweist ───────────── */

interface Source {
  key: string;
  title: string;
  def: ModelDef;
  /** Feld, über das der Datensatz zur Person gehört (in der Tabelle nicht noch einmal zeigen) */
  via: string | null;
  filters: Record<string, string>;
}

async function sourcesFor(model: SubjectModel, row: Row): Promise<Source[]> {
  const found: { def: ModelDef; key: string; value: number }[] = [];
  for (const def of allModels()) {
    if (!isModelOn(def.name)) continue;
    for (const [key, f] of Object.entries(def.fields)) {
      if (f.type === 'many2one' && f.relation === model && !EXCLUDE.has(`${def.name}.${key}`)) found.push({ def, key, value: row.id });
    }
  }
  if (model === 'employee' && row.userId) {
    for (const k of USER_SOURCES) {
      const [m, key] = k.split('.');
      const def = getModel(m);
      if (def && isModelOn(m)) found.push({ def, key, value: row.userId });
    }
  }
  // Modell nur einmal dabei: „Rechnungen“; mehrfach: „Unfallberichte – Fahrer“, „Unfallberichte – Vorgesetzter“
  const perModel = new Map<string, number>();
  for (const s of found) perModel.set(s.def.name, (perModel.get(s.def.name) ?? 0) + 1);
  const out: Source[] = found.map((s) => ({
    key: `${s.def.name}.${s.key}`,
    title: perModel.get(s.def.name)! > 1 || s.value !== row.id ? `${s.def.labelPlural} – ${s.def.fields[s.key].label}` : s.def.labelPlural,
    def: s.def,
    via: s.key,
    filters: { [s.key]: String(s.value) },
  }));
  if (model === 'employee' && row.userId && isModelOn('user')) {
    out.unshift({ key: 'user', title: 'Benutzerkonto', def: getModel('user')!, via: null, filters: { id: String(row.userId) } });
  }

  // Anfragen, Tickets und E-Mails ohne Kontakt mit derselben Adresse
  const emails = model === 'employee' ? [] : emailsOf(model, row);
  if (emails.length) {
    const self = (m: string) => (m === model ? row.id : 0);
    const byEmail = async (m: string, title: string, query: ReturnType<typeof sql>) => {
      if (!isModelOn(m) || !getModel(m)) return;
      const ids = idsOf((await db.execute(query)).rows);
      if (ids.length) out.push({ key: `${m}.email`, title, def: getModel(m)!, via: null, filters: { id: ids.join(',') } });
    };
    await byEmail(
      'lead',
      'Leads mit derselben E-Mail-Adresse',
      sql`SELECT id FROM leads WHERE partner_id IS NULL AND lower(email) IN (${inList(emails)}) AND id <> ${self('lead')} ORDER BY id LIMIT ${ROW_LIMIT}`,
    );
    await byEmail(
      'ticket',
      'Tickets mit derselben E-Mail-Adresse',
      sql`SELECT id FROM tickets WHERE partner_id IS NULL AND requester_id IS NULL AND lower(contact_email) IN (${inList(emails)}) AND id <> ${self('ticket')} ORDER BY id LIMIT ${ROW_LIMIT}`,
    );
    await byEmail(
      'inbox_message',
      'Eingegangene E-Mails',
      sql`SELECT id FROM inbox_messages WHERE lower(substring(mail_from FROM '[^<\\s]+@[^>\\s]+')) IN (${inList(emails)}) ORDER BY id LIMIT ${ROW_LIMIT}`,
    );
  }
  return out;
}

/* ───────────── Übersicht einer Person ───────────── */

async function retentionOf(tx: Tx, model: string, id: number) {
  const [r] = (await tx.execute(sql`SELECT until::text AS until, reason, until >= kraken_local_day(now()) AS running FROM privacy_retention(${model}, ${id})`))
    .rows as { until: string | null; reason: string | null; running: boolean | null }[];
  return r?.until ? { until: r.until, reason: r.reason ?? '', running: !!r.running } : null;
}

async function openOf(tx: Tx, model: string, id: number) {
  const [r] = (await tx.execute(sql`SELECT privacy_open_business(${model}, ${id}) AS open`)).rows as { open: string | null }[];
  return r?.open ?? null;
}

/** Belege eines Kontakts, die vor dem Anonymisieren als PDF archiviert werden (je Modell die Nummern) */
async function documentsToArchive(tx: Tx, partnerId: number) {
  const rows = (
    await tx.execute(sql`
      SELECT m, id FROM (
        SELECT 'sale_order' AS m, s.id FROM sale_orders s WHERE s.partner_id = ${partnerId} AND s.state <> 'draft'
        UNION ALL SELECT 'purchase_order', p.id FROM purchase_orders p WHERE p.partner_id = ${partnerId} AND p.state <> 'draft'
        UNION ALL SELECT 'construction_tax_return', c.id FROM construction_tax_returns c WHERE c.partner_id = ${partnerId}
        -- Rechnungen haben ihr PDF seit dem Buchen; nur ältere (z. B. aus Odoo übernommene) ohne
        UNION ALL SELECT 'invoice', i.id FROM invoices i WHERE i.partner_id = ${partnerId} AND i.state <> 'draft'
          AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.model = 'invoice' AND a.record_id = i.id AND a.purpose = 'invoice_pdf')
      ) d
      WHERE NOT EXISTS (SELECT 1 FROM attachments a WHERE a.model = d.m AND a.record_id = d.id AND a.purpose = 'archive')
      ORDER BY m, id`)
  ).rows as { m: string; id: number }[];
  return rows.filter((r) => isModelOn(r.m) && getModel(r.m));
}

export async function subjectInfo(records: RecordsService, user: UserContext, model: string, id: number) {
  const priv = privileged(user);
  const def = subjectDef(model);
  const row = await records.read(def, priv, id);
  const sources = await sourcesFor(def.name as SubjectModel, row);
  const counts: { title: string; count: number }[] = [];
  for (const s of sources) {
    const cond = records.conditions(s.def, priv, { filters: s.filters, active: 'all' });
    const count = await db.$count(s.def.table, cond.length ? and(...cond) : undefined);
    if (count) counts.push({ title: s.title, count });
  }
  const [files] = (await db.execute(sql`SELECT count(*)::int AS n FROM attachments WHERE model = ${def.name} AND record_id = ${id}`)).rows as { n: number }[];
  return {
    ...summary(def, row),
    ref: refOf(def, row),
    retention: await retentionOf(db, def.name, id),
    open: row.anonymizedAt ? null : await openOf(db, def.name, id),
    counts,
    files: files.n,
    archive: def.name === 'partner' && !row.anonymizedAt ? (await documentsToArchive(db, id)).length : 0,
    /** Mitarbeiter mit Benutzerkonto: das Konto wird mit anonymisiert (außer dem eigenen) */
    userId: def.name === 'employee' ? ((row.userId as number | null) ?? null) : null,
  };
}

/* ───────────── Auskunft ───────────── */

interface Section {
  key: string;
  title: string;
  def: ModelDef;
  via: string | null;
  rows: Row[];
  total: number;
}

interface FileEntry {
  id: number;
  path: string;
  name: string;
  size: number;
  section: string;
  included: boolean;
}

/** Felder, die in die Auskunft gehören: keine technischen, keine Geheimnisse, keine Unterlisten (die sind eigene Abschnitte) */
function exportFields(def: ModelDef): [string, FieldDef][] {
  return Object.entries(def.fields).filter(([, f]) => !f.hidden && !['one2many', 'password', 'secret'].includes(f.type));
}

function display(f: FieldDef, key: string, row: Row): string {
  const v = row[key];
  if (v === null || v === undefined || v === '') return '';
  if (f.type === 'signature') return '(Unterschrift gespeichert)';
  if (f.type === 'json') return JSON.stringify(v).slice(0, 2000);
  return textValue(f, key, row);
}

/** Wert für die JSON-Datei: Verknüpfungen mit Namen, Auswahl als Text, sonst wie gespeichert */
function jsonValue(f: FieldDef, key: string, row: Row): unknown {
  const v = row[key];
  if (v === null || v === undefined) return null;
  if (f.type === 'many2one') return { id: v, name: row._display?.[key] ?? null };
  if (f.type === 'many2many') return ((row._display?.[key] as { id: number; name: string }[]) ?? []).map((d) => ({ id: d.id, name: d.name }));
  if (f.type === 'selection' || f.type === 'multiselect') return textValue(f, key, row);
  if (f.type === 'signature') return '(Unterschrift gespeichert)';
  return v;
}

function jsonRow(def: ModelDef, row: Row) {
  const out: Row = { id: row.id };
  for (const [k, f] of exportFields(def)) if (k in row) out[k] = jsonValue(f, k, row);
  if ('createdAt' in row) out.createdAt = row.createdAt;
  if ('updatedAt' in row) out.updatedAt = row.updatedAt;
  return out;
}

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const safeName = (s: string) =>
  s
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || 'Datei';
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const sizeText = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toLocaleString('de-DE', { maximumFractionDigits: 1 })} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const dateTime = new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Berlin' });

const ACTIONS: Record<string, string> = { create: 'angelegt', write: 'geändert', delete: 'gelöscht', archive: 'archiviert', unarchive: 'wiederhergestellt', note: 'Notiz', action: 'Aktion', attach: 'Datei' };

type NameLookup = Map<string, Map<number, string>>;

/** Namen für Verweise in angelegten Einträgen ({ feld: 5 } statt { feld: [alt, neu] }) – die nennt der Verlauf nur als Nummer */
async function historyNames(records: RecordsService, priv: UserContext, def: ModelDef, history: { changes: unknown }[]): Promise<NameLookup> {
  const wanted = new Map<string, Set<number>>();
  for (const e of history) {
    for (const [k, v] of Object.entries((e.changes ?? {}) as Row)) {
      const f = def.fields[k];
      if (f?.type !== 'many2one' || typeof v !== 'number' || !f.relation) continue;
      if (!wanted.has(f.relation)) wanted.set(f.relation, new Set());
      wanted.get(f.relation)!.add(v);
    }
  }
  const out: NameLookup = new Map();
  for (const [m, ids] of wanted) {
    const target = getModel(m);
    if (!target) continue;
    const { items } = await records.list(target, priv, { filters: { id: [...ids].join(',') }, active: 'all', limit: ids.size, offset: 0 });
    out.set(m, new Map(items.map((r) => [r.id as number, nameOf(target, r)])));
  }
  return out;
}

function changeText(def: ModelDef, e: { action: string; changes: unknown; names?: Record<string, Record<string, string>> }, lookup?: NameLookup): string {
  const c = e.changes as Row | null;
  if (!c || typeof c !== 'object') return '';
  if (e.action === 'note') return String(c.body ?? '');
  return Object.entries(c)
    .map(([k, v]) => {
      const f = def.fields[k];
      const label = f?.label ?? k;
      if (f && (f.type === 'password' || f.type === 'secret')) return `${label}: geändert`;
      const show = (x: unknown) => {
        if (x === null || x === undefined || x === '') return '–';
        if (f?.type === 'many2one') return e.names?.[k]?.[String(x)] ?? lookup?.get(f.relation!)?.get(Number(x)) ?? `#${x}`;
        if (f && f.type !== 'many2many') return display(f, k, { [k]: x }) || String(x);
        return typeof x === 'object' ? JSON.stringify(x) : String(x);
      };
      return Array.isArray(v) && v.length === 2 && f?.type !== 'many2many' ? `${label}: ${show(v[0])} → ${show(v[1])}` : `${label}: ${show(v)}`;
    })
    .join('; ');
}

const CSS = `body{font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;color:#1d2b2e;max-width:1100px;margin:24px auto;padding:0 16px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:28px 0 8px;border-bottom:2px solid #1f7a7a;padding-bottom:3px}
small,.muted{color:#5c6b6e}dl{display:grid;grid-template-columns:200px 1fr;gap:4px 12px;margin:14px 0}dt{color:#5c6b6e}dd{margin:0;white-space:pre-wrap}
table{border-collapse:collapse;width:100%;font-size:13px}th,td{border-bottom:1px solid #dde3e4;padding:4px 6px;text-align:left;vertical-align:top}
th{background:#f1f5f5;font-weight:600}table.kv th{width:240px;background:none;font-weight:400;color:#5c6b6e}
.notice{background:#f1f5f5;border-left:4px solid #1f7a7a;padding:10px 14px;white-space:pre-wrap}td.pre{white-space:pre-wrap}
@media print{body{margin:0}h2{break-after:avoid}}`;

export async function buildExport(records: RecordsService, user: UserContext, model: string, id: number) {
  const priv = privileged(user);
  const def = subjectDef(model);
  const row = await records.read(def, priv, id);
  const sources = await sourcesFor(def.name as SubjectModel, row);

  const sections: Section[] = [];
  for (const s of sources) {
    const { items, total } = await records.list(s.def, priv, { filters: s.filters, active: 'all', limit: ROW_LIMIT, offset: 0 });
    if (items.length) sections.push({ key: s.key, title: s.title, def: s.def, via: s.via, rows: items, total });
  }
  const history = await records.history(def, priv, id);
  const names = await historyNames(records, priv, def, history);
  const retention = await retentionOf(db, def.name, id);
  const companyId = (row.companyId as number | null) ?? user.companyId;
  const [company] = await db.select().from(companies).where(eq(companies.id, companyId));

  // Dateien: erst die der Person, dann die der Abschnitte – bis zur Obergrenze
  const files: FileEntry[] = [];
  const seen = new Set<number>();
  const used = new Set<string>();
  let budget = FILE_BUDGET;
  const collectFiles = async (m: ModelDef, ids: number[], section: string, labels: Map<number, string>) => {
    if (!ids.length) return;
    const meta = await db
      .select({ id: attachments.id, recordId: attachments.recordId, name: attachments.name, size: attachments.size })
      .from(attachments)
      .where(and(eq(attachments.model, m.name), inArray(attachments.recordId, ids)))
      .orderBy(attachments.recordId, attachments.id);
    for (const a of meta) {
      if (seen.has(a.id)) continue;
      seen.add(a.id);
      const base = `Dateien/${safeName(section)}/${safeName(`${labels.get(a.recordId) ?? `#${a.recordId}`} - ${a.name}`)}`;
      let path = base;
      for (let n = 2; used.has(path.toLowerCase()); n++) path = base.replace(/(\.[^./]{1,8})?$/, ` (${n})$1`);
      used.add(path.toLowerCase());
      const size = Number(a.size ?? 0);
      const included = size <= budget;
      if (included) budget -= size;
      files.push({ id: a.id, path, name: a.name, size, section, included });
    }
  };
  await collectFiles(def, [id], 'Stammdaten', new Map([[id, nameOf(def, row)]]));
  for (const s of sections) await collectFiles(s.def, idsOf(s.rows), s.title, new Map(s.rows.map((r) => [r.id as number, nameOf(s.def, r)])));

  const now = new Date();
  const label = nameOf(def, row);
  const html = renderHtml({ def, row, label, sections, history, names, retention, company, user, files, now });
  const json = {
    erstellt: now.toISOString(),
    verantwortlich: company ? { name: company.name, strasse: company.street, plz: company.zip, ort: company.city, email: company.email, telefon: company.phone } : null,
    datenschutzKontakt: company?.privacyContact ?? null,
    person: { art: def.label, modell: def.name, ...jsonRow(def, row) },
    aufbewahrung: retention ? { bis: retention.until, grund: retention.reason } : null,
    abschnitte: sections.map((s) => ({
      titel: s.title,
      modell: s.def.name,
      felder: Object.fromEntries(exportFields(s.def).map(([k, f]) => [k, f.label])),
      anzahl: s.total,
      gekuerzt: s.total > s.rows.length,
      datensaetze: s.rows.map((r) => jsonRow(s.def, r)),
    })),
    verlauf: history.map((e) => ({ zeit: e.at, benutzer: e.userName ?? null, aktion: ACTIONS[e.action] ?? e.action, aenderungen: changeText(def, e, names) })),
    dateien: files.map((f) => ({ datei: f.included ? f.path : null, name: f.name, groesse: f.size, abschnitt: f.section, enthalten: f.included })),
  };

  const zip: Zippable = {
    'Datenauskunft.html': strToU8(html),
    'Datenauskunft.json': strToU8(JSON.stringify(json, null, 2)),
  };
  const included = files.filter((f) => f.included);
  for (let i = 0; i < included.length; i += 20) {
    const chunk = included.slice(i, i + 20);
    const data = await db.select({ id: attachments.id, data: attachments.data }).from(attachments).where(inArray(attachments.id, chunk.map((f) => f.id)));
    const byId = new Map(data.map((d) => [d.id, d.data as Buffer | null]));
    for (const f of chunk) {
      const buf = byId.get(f.id);
      // bereits gepackte Formate (PDF, Bilder, Office) nur speichern statt erneut zu packen
      if (buf) zip[f.path] = [new Uint8Array(buf), { level: /\.(pdf|jpe?g|png|gif|webp|heic|zip|docx|xlsx|pptx|odt|ods|mp4|mov)$/i.test(f.name) ? 0 : 6 }];
    }
  }
  const buf = Buffer.from(zipSync(zip, { level: 6 }));
  const day = now.toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  const rowsTotal = sections.reduce((n, s) => n + s.total, 0);
  const details = [
    `${plural(sections.length, 'Abschnitt', 'Abschnitte')}, ${plural(rowsTotal, 'Datensatz', 'Datensätze')}`,
    included.length ? `${plural(included.length, 'Datei', 'Dateien')} (${sizeText(included.reduce((n, f) => n + f.size, 0))})` : 'keine Dateien',
    files.length > included.length ? `${plural(files.length - included.length, 'Datei', 'Dateien')} zu groß, nicht enthalten` : null,
  ]
    .filter(Boolean)
    .join(', ');
  return { buf, fileName: `Datenauskunft_${safeName(refOf(def, row)).replace(/\s+/g, '_')}_${day}.zip`, ref: refOf(def, row), companyId: (row.companyId as number | null) ?? null, details };
}

function renderHtml(p: {
  def: ModelDef;
  row: Row;
  label: string;
  sections: Section[];
  history: Awaited<ReturnType<RecordsService['history']>>;
  names: NameLookup;
  retention: Awaited<ReturnType<typeof retentionOf>>;
  company: typeof companies.$inferSelect | undefined;
  user: UserContext;
  files: FileEntry[];
  now: Date;
}) {
  const { def, row, sections, company, files } = p;
  const kv = exportFields(def)
    .map(([k, f]) => [f.label, display(f, k, row)] as const)
    .filter(([, v]) => v !== '')
    .map(([l, v]) => `<tr><th>${esc(l)}</th><td class="pre">${esc(v)}</td></tr>`)
    .join('');

  const sectionHtml = sections
    .map((s, i) => {
      const cols = exportFields(s.def).filter(([k, f]) => k !== s.via && k !== 'companyId' && (k === s.def.displayField || f.list));
      const ordered = [...cols.filter(([k]) => k === s.def.displayField), ...cols.filter(([k]) => k !== s.def.displayField)].slice(0, 9);
      const head = ordered.map(([, f]) => `<th>${esc(f.label)}</th>`).join('');
      const body = s.rows.map((r) => `<tr>${ordered.map(([k, f]) => `<td>${esc(display(f, k, r))}</td>`).join('')}</tr>`).join('');
      const more = s.total > s.rows.length ? `<p class="muted">Weitere ${s.total - s.rows.length} Einträge – vollständige Liste auf Anfrage.</p>` : '';
      return `<section id="s${i + 1}"><h2>${esc(s.title)} <small>(${s.total})</small></h2><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>${more}</section>`;
    })
    .join('\n');

  const historyHtml = p.history.length
    ? `<table><thead><tr><th>Zeit</th><th>Benutzer</th><th>Vorgang</th><th>Inhalt</th></tr></thead><tbody>${p.history
        .map(
          (e) =>
            `<tr><td>${esc(dateTime.format(new Date(e.at as unknown as string)))}</td><td>${esc(e.userName ?? '')}</td><td>${esc(ACTIONS[e.action] ?? e.action)}</td><td class="pre">${esc(changeText(def, e, p.names))}</td></tr>`,
        )
        .join('')}</tbody></table>`
    : '<p class="muted">Keine Einträge.</p>';

  const filesHtml = files.length
    ? `<table><thead><tr><th>Datei</th><th>Zu</th><th>Größe</th></tr></thead><tbody>${files
        .map((f) => `<tr><td>${f.included ? `<a href="${esc(encodeURI(f.path))}">${esc(f.name)}</a>` : `${esc(f.name)} <small>(nicht enthalten – zu groß, auf Anfrage)</small>`}</td><td>${esc(f.section)}</td><td>${sizeText(f.size)}</td></tr>`)
        .join('')}</tbody></table>`
    : '<p class="muted">Keine Dateien.</p>';

  const retentionText = p.retention?.running
    ? `Unterlagen mit diesen Daten (${esc(p.retention.reason)}) müssen wir aus steuer- und handelsrechtlichen Gründen bis ${esc(formatDate(p.retention.until))} aufbewahren (§ 147 AO, § 257 HGB, Art. 17 Abs. 3 lit. b DSGVO). Danach werden die Daten gelöscht bzw. anonymisiert, soweit keine weiteren Pflichten bestehen.`
    : 'Für diese Daten laufen keine gesetzlichen Aufbewahrungsfristen mehr. Sie werden gelöscht bzw. anonymisiert, sobald sie für den Zweck, für den sie erhoben wurden, nicht mehr gebraucht werden.';

  const toc = [`<li><a href="#s0">Stammdaten</a></li>`, ...sections.map((s, i) => `<li><a href="#s${i + 1}">${esc(s.title)}</a> (${s.total})</li>`), '<li><a href="#verlauf">Verlauf und Notizen</a></li>', '<li><a href="#dateien">Dateien</a></li>'].join('');
  const addr = company ? [company.name, company.street, [company.zip, company.city].filter(Boolean).join(' '), company.email, company.phone].filter(Boolean).join('\n') : '';

  return `<!DOCTYPE html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Datenauskunft ${esc(p.label)}</title><style>${CSS}</style></head>
<body>
<h1>Auskunft über gespeicherte personenbezogene Daten</h1>
<div class="muted">nach Art. 15 DSGVO</div>
<dl>
<dt>Verantwortlich</dt><dd>${esc(addr)}</dd>
${company?.privacyContact ? `<dt>Datenschutz</dt><dd>${esc(company.privacyContact)}</dd>` : ''}
<dt>Betroffene Person</dt><dd>${esc(p.label)} (${esc(refOf(def, row))})</dd>
<dt>Stand</dt><dd>${esc(dateTime.format(p.now))}</dd>
<dt>Erstellt von</dt><dd>${esc(p.user.name)}</dd>
</dl>
${company?.privacyNotice ? `<div class="notice">${esc(company.privacyNotice)}</div>` : ''}
<h2>Speicherdauer</h2><p>${retentionText}</p>
<h2>Inhalt</h2><ol>${toc}</ol>
<p class="muted">Dieselben Daten maschinenlesbar: Datenauskunft.json (Art. 20 DSGVO). Dateien liegen im Ordner „Dateien“.</p>
<section id="s0"><h2>Stammdaten: ${esc(def.label)}</h2><table class="kv"><tbody>${kv}</tbody></table></section>
${sectionHtml}
<section id="verlauf"><h2>Verlauf und Notizen</h2>${historyHtml}</section>
<section id="dateien"><h2>Dateien</h2>${filesHtml}</section>
</body></html>`;
}

/* ───────────── Anonymisieren ───────────── */

export async function anonymizeOne(records: RecordsService, user: UserContext, model: string, id: number, reason: string, despiteRetention: boolean): Promise<string> {
  const priv = privileged(user);
  const def = subjectDef(model);
  const row = await records.read(def, priv, id);
  const ref = refOf(def, row);
  if (row.anonymizedAt) throw new UserError(`${ref} ist bereits anonymisiert`, 409);
  const open = await openOf(db, def.name, id);
  if (open) throw new UserError(`${ref}: Anonymisieren erst ohne offene Vorgänge – ${open}`, 409);
  const retention = await retentionOf(db, def.name, id);
  if (retention?.running && !despiteRetention) {
    throw new UserError(`${ref}: Aufbewahrungsfrist bis ${formatDate(retention.until)} (${retention.reason}) – nur mit „trotz Aufbewahrungsfrist“`, 409);
  }

  return db.transaction(async (tx) => {
    let archived = 0;
    if (def.name === 'partner') {
      // Belege mit Anschrift als PDF festhalten, bevor sie verschwindet (unveränderbar, siehe attachment_guard)
      for (const d of await documentsToArchive(tx, id)) {
        const { buf, fileName } = await renderRecordPdf(records, getModel(d.m)!, priv, d.id);
        await tx.insert(attachments).values({
          model: d.m,
          recordId: d.id,
          name: `Archiv_${fileName}`,
          mimeType: 'application/pdf',
          size: buf.length,
          purpose: 'archive',
          data: buf,
          createdBy: user.id,
        });
        archived++;
      }
    }
    await tx.execute(sql`SELECT ${sql.raw(`privacy_anonymize_${def.name}`)}(${id}::int, ${user.id}::int)`);
    // im Verlauf des Datensatzes sichtbar (die bisherigen Einträge stehen dort ohne Werte)
    await records.audit(tx, def, id, 'action', user, { action: 'Anonymisieren (Datenschutz)' });
    const details = [
      archived ? `${plural(archived, 'Beleg', 'Belege')} als PDF archiviert` : null,
      retention?.running ? `trotz Aufbewahrungsfrist bis ${formatDate(retention.until)} (${retention.reason})` : null,
      def.name === 'employee' && row.userId ? 'mit Benutzerkonto' : null,
    ]
      .filter(Boolean)
      .join('; ');
    await tx.insert(privacyLog).values({ action: 'anonymize', model: def.name, recordId: id, label: ref, reason, details: details || null, userId: user.id, companyId: (row.companyId as number | null) ?? null });
    return `${ref} anonymisiert${archived ? ` – ${plural(archived, 'Beleg', 'Belege')} als PDF archiviert` : ''}`;
  });
}

export async function anonymizeMany(records: RecordsService, user: UserContext, items: { model: string; id: number }[], reason: string, despiteRetention: boolean) {
  const results: { model: string; id: number; ok: boolean; message: string }[] = [];
  for (const it of items) {
    try {
      results.push({ ...it, ok: true, message: await anonymizeOne(records, user, it.model, it.id, reason, despiteRetention) });
    } catch (e) {
      const r = (e as { getResponse?: () => { message?: string } }).getResponse?.();
      const message = r?.message ?? ruleMessage(e);
      if (!message) log.error(`Anonymisieren ${it.model} #${it.id}: ${errText(e)}`);
      results.push({ ...it, ok: false, message: message ?? 'Fehler beim Anonymisieren' });
    }
  }
  return { results, done: results.filter((r) => r.ok).length };
}

/* ───────────── Protokoll, Löschvorschläge, Erinnerung ───────────── */

export async function logExport(user: UserContext, model: string, id: number, ref: string, companyId: number | null, reason: string | null, details: string) {
  await db.insert(privacyLog).values({ action: 'export', model, recordId: id, label: ref, reason, details, userId: user.id, companyId });
}

const companyScope = (user: UserContext) => user.allCompanyIds ?? user.companyIds;

export async function dueList(user: UserContext) {
  const ids = companyScope(user);
  const rows = (
    await db.execute(sql`
      SELECT d.model, d.record_id AS id, d.label, d.until::text AS until, d.reason, d.company_id AS "companyId"
      FROM privacy_due() d
      WHERE d.company_id IS NULL OR d.company_id = ANY (${`{${ids.join(',')}}`}::int[])
      ORDER BY d.model, d.until NULLS FIRST, d.record_id
      LIMIT 1000`)
  ).rows as { model: string; id: number; label: string; until: string | null; reason: string | null; companyId: number | null }[];
  return {
    items: rows.filter((r) => isModelOn(r.model)).map((r) => ({ ...r, modelLabel: getModel(r.model)?.label ?? r.model })),
  };
}

export async function logList(user: UserContext, limit = 200) {
  const ids = companyScope(user);
  const rows = await db
    .select({
      id: privacyLog.id,
      action: privacyLog.action,
      model: privacyLog.model,
      recordId: privacyLog.recordId,
      label: privacyLog.label,
      reason: privacyLog.reason,
      details: privacyLog.details,
      at: privacyLog.at,
      userName: users.name,
    })
    .from(privacyLog)
    .leftJoin(users, eq(users.id, privacyLog.userId))
    .where(or(isNull(privacyLog.companyId), inArray(privacyLog.companyId, ids)))
    .orderBy(desc(privacyLog.at), desc(privacyLog.id))
    .limit(limit);
  return { items: rows };
}

/** Einmal im Monat (beim ersten Lauf eines neuen Monats) die Löschvorschläge melden – Nachricht: privacy_remind() (Migration 0168) */
export async function privacyRemind(tx: Tx, lastDay: string | null) {
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });
  if (lastDay && lastDay.slice(0, 7) === today.slice(0, 7)) return 0;
  const [r] = (await tx.execute(sql`SELECT privacy_remind() AS n`)).rows as { n: number }[];
  return r.n;
}
