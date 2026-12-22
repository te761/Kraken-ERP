/**
 * Suche über alles (Menüleiste) und Dubletten-Hinweis beim Anlegen – mit PostgreSQL-Bordmitteln (pg_trgm, unaccent).
 *
 * Je Modell ist der Suchtext die Verbindung seiner Suchfelder (search: true) in Vergleichsform kraken_norm(…).
 * Darauf liegt ein GIN-Trigramm-Index, den der Server beim Start anlegt (Name mit Prüfsumme des Ausdrucks;
 * ändern sich die Suchfelder, wird der alte Index ersetzt). Ein Wort trifft, wenn es im Text vorkommt oder –
 * ab 4 Zeichen – ähnlich genug ist (Tippfehler: „Schmitt“ findet „Schmidt“). Rechte, Unternehmen und Module
 * gelten wie in den Listen.
 */
import { Body, Controller, Get, HttpCode, Injectable, Logger, OnModuleInit, Post, Query } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { sql, SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth';
import { UserError } from '../core/errors';
import type { ModelDef, UserContext } from '../core/model';
import { isModelOn } from '../core/modules';
import { RecordsService } from '../core/records.service';
import { allModels, columns, getModel, hasPermission, tableOf } from '../core/registry';
import { db } from '../db/client';
import { errText } from '../core/logsafe';

const TEXT_TYPES = ['char', 'text', 'email', 'phone', 'url'];
/** ab dieser Ähnlichkeit (0…1) gilt ein Wort als Treffer trotz Tippfehler */
export const FUZZY = 0.55;
/** ab dieser Ähnlichkeit (0…1) der ganzen Namen meldet der Dubletten-Hinweis „ähnlicher Name“ */
const SIMILAR_NAME = 0.6;

/** Nachschlagetabellen und Technisches: in ihrer Liste suchbar, aber nicht in der Suche über alles */
const NOT_GLOBAL = new Set([
  'body_part', 'custom_field', 'device_kind', 'finding_stage', 'injury_stage', 'maintenance_tag', 'role', 'sequence', 'tax_note',
  'mail_outbox', 'invoice_payment', 'vendor_bill_payment', 'stock_move', 'stock_quant', 'task_stage', 'uom', 'lead_lost_reason', 'lead_source', 'lead_stage',
  'leave_type', 'leave_adjustment', 'vacation_notice', 'attendance', 'attendance_day',
]);

const q = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** SQL-Text des Suchtexts eines Modells (gleich für Index und Abfrage), null = keine Suchfelder */
export function docExpression(def: ModelDef): string | null {
  const cols = columns(def);
  const names = Object.entries(def.fields)
    .filter(([k, f]) => f.search && !f.custom && !f.restricted && TEXT_TYPES.includes(f.type) && (cols[k] as PgColumn | undefined)?.name)
    .map(([k]) => (cols[k] as PgColumn).name);
  if (!names.length) return null;
  return `kraken_norm(${names.map((n) => `coalesce(${q(n)}, '')`).join(` || ' ' || `)})`;
}

/** hat das Modell durchsuchbare eigene Felder? (Werte im JSONB custom) */
const hasCustomSearch = (def: ModelDef) => !!columns(def).custom && Object.values(def.fields).some((f) => f.search && f.custom && !f.restricted);

/**
 * Vorauswahl für eigene Felder über den ganzen JSONB-Text: dafür gibt es einen Trigramm-Index (ensureIndexes). Ohne sie muss
 * die Datenbank für die ODER-Bedingung jede Zeile der Tabelle lesen. Trifft nie weniger als die genaue Prüfung je Feld – außer
 * bei Zeichen, die JSON maskiert (Anführungszeichen, Rückstrich): dann entfällt sie.
 */
export function customPrefilter(col: PgColumn | undefined, like: string): SQL | undefined {
  if (!col || /["\\\p{Cc}]/u.test(like)) return undefined;
  return sql`(${col})::text ILIKE ${`%${like}%`}`;
}

/** Suchbegriff in Wörter zerlegen (höchstens 6, Platzhalter für LIKE maskiert) */
export function searchTerms(input: string) {
  return input
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .slice(0, 6)
    .map((t) => ({ raw: t, like: t.replace(/[\\%_]/g, (c) => '\\' + c) }));
}

/** Bedingung: jedes Wort kommt vor oder ist (ab 4 Zeichen) ähnlich; extra = weitere Treffer je Wort (z. B. eigene Felder) */
export function termsCondition(doc: string, terms: ReturnType<typeof searchTerms>, extra?: (t: { raw: string; like: string }) => SQL | undefined): SQL {
  const d = sql.raw(doc);
  return sql.join(
    terms.map((t) => {
      const parts: SQL[] = [sql`${d} LIKE '%' || kraken_norm(${t.like}) || '%'`];
      // Tippfehler nur bei Wörtern aus Buchstaben (Namen); Nummern und Kürzel müssen genau passen
      if (t.raw.length >= 4 && /^\p{L}+$/u.test(t.raw)) parts.push(sql`kraken_norm(${t.raw}) <% ${d}`);
      const x = extra?.(t);
      if (x) parts.push(x);
      return sql`(${sql.join(parts, sql` OR `)})`;
    }),
    sql` AND `,
  );
}

@Injectable()
export class SearchService implements OnModuleInit {
  private readonly log = new Logger('Suche');

  async onModuleInit() {
    await this.ensureIndexes().catch((e) => this.log.warn(`Suchindizes: ${errText(e)}`));
  }

  /** GIN-Trigramm-Index je Tabelle auf den Suchtext; veraltete (andere Suchfelder) ersetzen */
  async ensureIndexes() {
    await db.execute(sql`SELECT pg_advisory_lock(hashtext('kraken_search_indexes'))`);
    try {
      const wanted = new Map<string, { table: string; expr: string }>();
      for (const def of allModels()) {
        // eigene Felder: ein Index je Tabelle, sobald eines durchsuchbar ist (für später angelegte Felder ab dem nächsten Start)
        if (hasCustomSearch(def)) wanted.set(`${tableOf(def).slice(0, 40)}_ks_custom`, { table: tableOf(def), expr: '("custom")::text' });
        const expr = docExpression(def);
        if (!expr) continue;
        const table = tableOf(def);
        const name = `${table.slice(0, 40)}_ks_${createHash('sha1').update(expr).digest('hex').slice(0, 8)}`;
        wanted.set(name, { table, expr });
      }
      const existing = (await db.execute(sql`SELECT indexname, tablename FROM pg_indexes WHERE schemaname = 'public' AND indexname LIKE '%\\_ks\\_%'`)).rows as {
        indexname: string;
      }[];
      for (const { indexname } of existing) if (!wanted.has(indexname)) await db.execute(sql.raw(`DROP INDEX IF EXISTS ${q(indexname)}`));
      let created = 0;
      for (const [name, { table, expr }] of wanted) {
        if (existing.some((e) => e.indexname === name)) continue;
        await db.execute(sql.raw(`CREATE INDEX IF NOT EXISTS ${q(name)} ON ${q(table)} USING gin ((${expr}) gin_trgm_ops)`));
        created++;
      }
      if (created) this.log.log(`${created} Suchindex/-indizes angelegt`);
    } finally {
      await db.execute(sql`SELECT pg_advisory_unlock(hashtext('kraken_search_indexes'))`);
    }
  }
}

const SEARCH = z.object({ q: z.string().trim().min(2, 'Mindestens 2 Zeichen').max(200), limit: z.coerce.number().int().min(1).max(20).default(5) });

/* ───────────── Dubletten ───────────── */

interface DuplicateRule {
  /** wo gesucht wird */
  model: string;
  /** Felder im gesuchten Modell */
  name: string[];
  email: string[];
  phone: string[];
  /** Felder der Eingabe, wenn sie anders heißen als im gesuchten Modell */
  from?: { name: string[]; email: string[]; phone: string[] };
  /** nur offene Datensätze (z. B. Leads ohne Abschluss) */
  openOnly?: string;
}

/** Welche Modelle beim Anlegen auf Dubletten geprüft werden (Kern-Modelle, branchenneutral) */
const DUPLICATES: Record<string, DuplicateRule[]> = {
  partner: [{ model: 'partner', name: ['name'], email: ['email'], phone: ['phone', 'mobile'] }],
  lead: [
    { model: 'lead', name: ['companyName', 'contactName'], email: ['email'], phone: ['phone'], openOnly: 'closedAt' },
    { model: 'partner', name: ['name'], email: ['email'], phone: ['phone', 'mobile'], from: { name: ['companyName', 'contactName'], email: ['email'], phone: ['phone'] } },
  ],
};
export const hasDuplicateCheck = (model: string) => model in DUPLICATES;

const DUP = z.object({ model: z.string().max(60), id: z.number().int().optional(), values: z.record(z.string(), z.unknown()) });

@Controller('search')
export class SearchController {
  constructor(private readonly records: RecordsService) {}

  /** Suche über alle Bereiche, die der Benutzer lesen darf: je Bereich die besten Treffer */
  @Get()
  async search(@CurrentUser() user: UserContext, @Query() query: unknown) {
    const p = SEARCH.safeParse(query);
    if (!p.success) throw new UserError(p.error.issues[0]?.message ?? 'Suchbegriff fehlt', 400);
    const terms = searchTerms(p.data.q);
    const defs = allModels().filter((m) => !m.hideInMenu && !NOT_GLOBAL.has(m.name) && hasPermission(user.permissions, m.name, 'read') && isModelOn(m.name) && docExpression(m));
    if (!defs.length) return [];
    const limit = p.data.limit;
    // Eine Verbindung, eine Abfrage für alle Bereiche: früher je Bereich eine eigene Transaktion parallel (gut ein Dutzend je
    // Tastendruck) – mehr als der Verbindungs-Pool (10) hat; ein paar Leute im Suchfeld ließen dann alle anderen Anfragen warten.
    const rows = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('pg_trgm.word_similarity_threshold', ${String(FUZZY)}, true)`);
      const parts = defs.map((def) => this.modelQuery(def, user, terms, limit));
      const r = await tx.execute(sql.join(parts, sql` UNION ALL `));
      return r.rows as { model: string; id: number; title: string | null; subtitle: string | null; score: number }[];
    });
    const byModel = new Map<string, typeof rows>();
    for (const r of rows) {
      if (!byModel.has(r.model)) byModel.set(r.model, []);
      byModel.get(r.model)!.push(r);
    }
    return defs
      .map((def) => {
        // je Bereich in der Reihenfolge der Teilabfrage (UNION ALL hält sie nicht zugesichert ein)
        const hits = (byModel.get(def.name) ?? []).sort((a, b) => Number(b.score) - Number(a.score) || b.id - a.id);
        return {
          model: def.name,
          label: def.labelPlural,
          app: def.app,
          icon: def.icon,
          more: hits.length > limit,
          best: hits.length ? Number(hits[0].score) : 0,
          items: hits.slice(0, limit).map((r) => ({ id: r.id, title: r.title || `#${r.id}`, subtitle: r.subtitle || null })),
        };
      })
      .filter((g) => g.items.length)
      .sort((a, b) => b.best - a.best)
      .map(({ best: _best, ...g }) => g);
  }

  /** Teilabfrage für einen Bereich: die besten limit+1 Treffer (eins mehr = „weitere Treffer“) */
  private modelQuery(def: ModelDef, user: UserContext, terms: ReturnType<typeof searchTerms>, limit: number): SQL {
    const cols = columns(def);
    const doc = docExpression(def)!;
    const d = sql.raw(doc);
    const title = cols[def.displayField] ?? cols.id;
    const others = Object.entries(def.fields)
      .filter(([k, f]) => f.search && k !== def.displayField && !f.custom && TEXT_TYPES.includes(f.type) && cols[k])
      .slice(0, 3)
      .map(([k]) => cols[k]);
    const where: SQL[] = [termsCondition(doc, terms), ...this.records.accessFilter(def, user)];
    if (cols.active) where.push(sql`${cols.active} = true`);
    const score = sql`(${sql.join(
      terms.map((t) => sql`word_similarity(kraken_norm(${t.raw}), ${d})`),
      sql` + `,
    )}) + CASE WHEN kraken_norm(${title}::text) LIKE kraken_norm(${terms[0].like}) || '%' THEN 1 ELSE 0 END`;
    return sql`(
        SELECT ${def.name}::text AS model, ${cols.id}::int AS id, ${title}::text AS title,
               ${others.length ? sql`concat_ws(', ', ${sql.join(others.map((c) => sql`nullif(${c}::text, '')`), sql`, `)})` : sql`NULL::text`} AS subtitle,
               (${score})::float8 AS score
        FROM ${def.table} WHERE ${sql.join(where, sql` AND `)}
        ORDER BY 5 DESC, 2 DESC LIMIT ${limit + 1})`;
  }

  /** Mögliche Dubletten zu Eingaben im Formular (gleiche E-Mail, gleiche Telefonnummer, ähnlicher Name) */
  @Post('duplicates')
  @HttpCode(200)
  async duplicates(@CurrentUser() user: UserContext, @Body() body: unknown) {
    const p = DUP.safeParse(body);
    if (!p.success) throw new UserError('Angaben unvollständig', 400);
    const rules = DUPLICATES[p.data.model];
    if (!rules) return [];
    const v = p.data.values;
    const str = (k: string) => (typeof v[k] === 'string' ? (v[k] as string).trim() : '');
    const queries: { def: ModelDef; query: SQL }[] = [];
    for (const rule of rules) {
      const def = getModel(rule.model);
      if (!def || !isModelOn(def.name) || !hasPermission(user.permissions, def.name, 'read')) continue;
      const cols = columns(def);
      const src = rule.from ?? { name: rule.name, email: rule.email, phone: rule.phone };
      const names = src.name.map(str).filter((s) => s.length >= 3);
      const emails = src.email.map(str).filter((s) => s.includes('@')).map((s) => s.toLowerCase());
      const phones = src.phone.map(str).filter((s) => s.replace(/\D/g, '').length >= 7);
      if (!names.length && !emails.length && !phones.length) continue;
      const hit = (cond: SQL[]) => (cond.length ? sql`(${sql.join(cond, sql` OR `)})` : sql`false`);
      const emailHit = hit(rule.email.flatMap((f) => emails.map((e) => sql`lower(${cols[f]}) = ${e}`)));
      const phoneHit = hit(rule.phone.flatMap((f) => phones.map((ph) => sql`kraken_phone_key(${cols[f]}) = kraken_phone_key(${ph})`)));
      // % heißt similarity(…) >= pg_trgm.similarity_threshold (unten je Transaktion gesetzt) und nutzt den Trigramm-Index
      // auf kraken_norm(Name); mit similarity(…) >= … verglich jede Prüfung beim Tippen alle Zeilen der Tabelle
      const nameHit = hit(rule.name.flatMap((f) => names.map((n) => sql`kraken_norm(${cols[f]}) % kraken_norm(${n})`)));
      const where: SQL[] = [sql`(${emailHit} OR ${phoneHit} OR ${nameHit})`, ...this.records.accessFilter(def, user)];
      if (cols.active) where.push(sql`${cols.active} = true`);
      if (rule.openOnly && cols[rule.openOnly]) where.push(sql`${cols[rule.openOnly]} IS NULL`);
      if (p.data.id && rule.model === p.data.model) where.push(sql`${cols.id} <> ${p.data.id}`);
      const place = cols.city ? sql`${cols.city}::text` : sql`NULL`;
      queries.push({
        def,
        query: sql`
        SELECT ${cols.id} AS id, ${cols[def.displayField]}::text AS title, ${place} AS place,
               ${emailHit} AS email, ${phoneHit} AS phone, ${nameHit} AS name
        FROM ${def.table} WHERE ${sql.join(where, sql` AND `)}
        ORDER BY (${emailHit})::int + (${phoneHit})::int DESC, ${cols.id} DESC LIMIT 5`,
      });
    }
    if (!queries.length) return [];
    const out: { model: string; label: string; id: number; title: string; subtitle: string | null; reasons: string[] }[] = [];
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('pg_trgm.similarity_threshold', ${String(SIMILAR_NAME)}, true)`);
      for (const { def, query } of queries) {
        const r = await tx.execute(query);
        for (const x of r.rows as { id: number; title: string; place: string | null; email: boolean; phone: boolean; name: boolean }[]) {
          out.push({
            model: def.name,
            label: def.label,
            id: x.id,
            title: x.title,
            subtitle: x.place,
            reasons: [x.email && 'gleiche E-Mail', x.phone && 'gleiche Telefonnummer', x.name && 'ähnlicher Name'].filter((s): s is string => !!s),
          });
        }
      }
    });
    return out;
  }
}
