/**
 * Ereignisse für Anbindungen über die API (die Automatisierungen lesen sie direkt, siehe automation/engine.ts).
 *
 * GET /api/events?after=<cursor>&wait=<s>&models=a,b&limit=n
 *  - ohne `after`: liefert nur den aktuellen Stand (cursor), damit ein neuer Abnehmer „ab jetzt“ startet
 *  - mit `wait`: wartet bis zu so viele Sekunden auf neue Ereignisse (Long-Polling, geweckt per LISTEN/NOTIFY)
 * Der Cursor besteht aus Transaktions-ID und Ereignisnummer. Ausgeliefert wird nur, was vor der ältesten noch
 * laufenden Transaktion liegt – damit erscheint kein Ereignis „hinter“ dem Cursor, auch bei parallelen Buchungen.
 * Jeder sieht nur Modelle, die er lesen darf, und nur Ereignisse zu Datensätzen, die er auch in der Liste sähe.
 */
import { Controller, Get, Injectable, Logger, OnModuleDestroy, OnModuleInit, Query, Req } from '@nestjs/common';
import { getTableName, sql, type SQL } from 'drizzle-orm';
import type { Request } from 'express';
import { Client } from 'pg';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth';
import { config } from '../config';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { resolveOptions } from '../core/model';
import { allModels, canSeeField, getModel, hasPermission } from '../core/registry';
import { RecordsService } from '../core/records.service';
import { db } from '../db/client';
import { localCursor } from './rebase';
import { errText } from '../core/logsafe';

const camel = (s: string) => s.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
const RETENTION_DAYS = Number(process.env.EVENT_RETENTION_DAYS ?? 30);

@Injectable()
export class EventsService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Ereignisse');
  private client: Client | null = null;
  private waiters = new Set<() => void>();
  /** zählt jede Meldung der Datenbank – wer gerade arbeitet, verpasst so keine (siehe waitFor `since`) */
  private notified = 0;
  private timers: NodeJS.Timeout[] = [];
  private stopped = false;

  constructor(private readonly records: RecordsService) {}

  async onModuleInit() {
    await this.listen();
    const cleanup = () =>
      db.execute(sql`delete from events where created_at < now() - make_interval(days => ${RETENTION_DAYS})`).catch((e) => this.log.warn(errText(e)));
    void cleanup();
    this.timers.push(setInterval(cleanup, 6 * 3600 * 1000));
  }

  async onModuleDestroy() {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.wakeAll();
    await this.client?.end().catch(() => undefined);
  }

  private async listen() {
    if (this.stopped) return;
    const c = new Client({ connectionString: config.databaseUrl });
    c.on('notification', () => {
      this.notified++;
      this.wakeAll();
    });
    c.on('error', (err) => {
      this.log.warn(`Verbindung für Ereignisse unterbrochen: ${err.message}`);
      this.client = null;
      setTimeout(() => void this.listen(), 5000);
    });
    try {
      await c.connect();
      await c.query('LISTEN kraken_events');
      this.client = c;
    } catch (err) {
      this.log.warn(`LISTEN fehlgeschlagen, neuer Versuch in 5 s: ${errText(err)}`);
      setTimeout(() => void this.listen(), 5000);
    }
  }

  private wakeAll() {
    for (const w of this.waiters) w();
    this.waiters.clear();
  }

  /** Stand der Meldungen, für waitFor(…, since) */
  get version() {
    return this.notified;
  }

  /**
   * Wartet auf das nächste Ereignis oder höchstens ms Millisekunden. Mit `since` (früherer `version`): kam seitdem schon
   * eine Meldung (z. B. während der Aufrufer arbeitete), geht es sofort weiter.
   */
  waitFor(ms: number, abort: { aborted: boolean }, since?: number) {
    return new Promise<void>((resolve) => {
      if (since !== undefined && this.notified !== since) return resolve();
      const done = () => {
        clearTimeout(t);
        this.waiters.delete(done);
        resolve();
      };
      const t = setTimeout(done, ms);
      this.waiters.add(done);
      if (abort.aborted) done();
    });
  }

  /**
   * Welche Ereignisse der Benutzer sehen darf: dieselbe Zeilen-Sichtbarkeit wie in der Liste (Unternehmen, Positionen
   * über den Kopf, Zeilenrechte wie Ticket-Teams). Geprüft wird der Stand im Ereignis – so auch bei gelöschten Zeilen.
   */
  private visibility(user: UserContext, models: string[]): SQL {
    const free: string[] = [];
    const scoped: SQL[] = [];
    for (const name of models) {
      const def = getModel(name);
      const filter = def ? this.records.accessFilter(def, user) : [];
      if (!def || !filter.length) {
        free.push(name);
        continue;
      }
      const table = sql.identifier(getTableName(def.table as any));
      // kraken_event_row (Migration 0154): wie jsonb_populate_record, aber Daten, die nicht mehr zum Spaltentyp passen, ergeben keine Zeile
      scoped.push(sql`(model = ${name} and exists (select 1 from kraken_event_row(null::${table}, data) as ${table} where ${sql.join(filter, sql` and `)}))`);
    }
    const parts = [sql`model in (select jsonb_array_elements_text(${JSON.stringify(free)}::jsonb))`, ...scoped];
    return sql`(${sql.join(parts, sql` or `)})`;
  }

  /**
   * Ein Abruf in einem einzigen Snapshot: passende Ereignisse und der weiteste sicher gelesene Stand.
   * Beide Teile lesen `events` über den Index (xact_id, id) und hören nach `limit` Treffern bzw. einer Zeile auf – nicht
   * erst den ganzen Rückstand hinter dem Cursor einsammeln (das kostete nach einem Ausfall eines Abnehmers jede Seite neu).
   */
  async fetch(user: UserContext, cursor: [string, number], models: string[], limit: number) {
    const after = sql`e.xact_id < (select xmin from snap) and (e.xact_id, e.id) > (${cursor[0]}::xid8, ${cursor[1]}::bigint)`;
    const res = await db.execute(sql`
      with snap as materialized (select pg_snapshot_xmin(pg_current_snapshot()) as xmin),
      hit as (
        select e.id, e.xact_id::text as x, e.model, e.record_id, e.op, e.changed, e.state_from, e.state_to, e.data, e.company_id, e.user_id, e.created_at
        from events e
        where ${after}
          and ${this.visibility(user, models)}
          and (e.company_id is null or e.company_id in (select jsonb_array_elements_text(${JSON.stringify(user.companyIds)}::jsonb)::int))
        order by e.xact_id, e.id
        limit ${limit}
      ),
      top as (select e.xact_id::text as x, e.id from events e where ${after} order by e.xact_id desc, e.id desc limit 1)
      select
        (select coalesce(json_agg(h order by h.x::xid8, h.id), '[]'::json) from hit h) as hits,
        (select row_to_json(t) from top t) as top`);
    const row = res.rows[0] as { hits: Record<string, any>[]; top: { x: string; id: number } | null };
    const hits = row.hits.map((h) => ({
      id: Number(h.id),
      cursor: `${h.x}:${h.id}`,
      model: h.model as string,
      recordId: h.record_id as number,
      op: h.op as string,
      changed: ((h.changed as string[] | null) ?? []).map(camel),
      stateFrom: h.state_from as string | null,
      stateTo: h.state_to as string | null,
      data: Object.fromEntries(Object.entries((h.data as Record<string, unknown>) ?? {}).map(([k, v]) => [camel(k), v])),
      companyId: h.company_id as number | null,
      userId: h.user_id as number | null,
      at: h.created_at as string,
    }));
    // Felder mit Feldrecht (z. B. Privatdaten der Mitarbeiter) gehen nur an Abnehmer mit dem Recht – oder bei der eigenen Zeile
    for (const h of hits) {
      const def = getModel(h.model);
      if (!def) continue;
      for (const [key, f] of Object.entries(def.fields)) {
        if (!f.restricted || canSeeField(user, f) || !(key in h.data)) continue;
        const self = f.restricted.self;
        if (self && h.data[self] === user.id) continue;
        delete h.data[key];
      }
      h.changed = h.changed.filter((k) => !(def.fields[k]?.restricted && !canSeeField(user, def.fields[k]) && !(def.fields[k].restricted!.self && h.data[def.fields[k].restricted!.self!] === user.id)));
    }
    // Weiterrücken: bis zum letzten Treffer, wenn das Limit erreicht ist, sonst bis zum Ende des gelesenen Bereichs
    const next = hits.length >= limit ? hits[hits.length - 1].cursor : row.top ? `${row.top.x}:${row.top.id}` : `${cursor[0]}:${cursor[1]}`;
    return { events: hits, cursor: next };
  }

  /** Aktueller Stand für einen neuen Abnehmer („ab jetzt“). */
  async current() {
    const res = await db.execute(sql`
      select xact_id::text as x, id from events
      where xact_id < pg_snapshot_xmin(pg_current_snapshot())
      order by xact_id desc, id desc limit 1`);
    const r = res.rows[0] as { x: string; id: number } | undefined;
    return r ? `${r.x}:${r.id}` : '0:0';
  }
}

const query = z.object({
  after: z
    .string()
    .regex(/^\d+:\d+$/, 'Ungültiger Cursor')
    .optional(),
  wait: z.coerce.number().min(0).max(55).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  models: z.string().optional(),
});

@Controller('events')
export class EventsController {
  constructor(private readonly events: EventsService) {}

  @Get()
  async list(@CurrentUser() user: UserContext, @Query() q: unknown, @Req() req: Request) {
    const p = query.parse(q);
    const readable = allModels()
      .filter((m) => hasPermission(user.permissions, m.name, 'read'))
      .map((m) => m.name);
    const wanted = p.models ? p.models.split(',').map((s) => s.trim()).filter(Boolean) : readable;
    const unknown = wanted.filter((m) => !readable.includes(m));
    if (p.models && unknown.length) throw new UserError(`Keine Leserechte oder unbekannt: ${unknown.join(', ')}`, 403);
    if (!p.after) return { events: [], cursor: await this.events.current() };

    const [x, id] = p.after.split(':');
    let cursor = await localCursor([x, Number(id)]);
    const abort = { aborted: false };
    req.on('close', () => (abort.aborted = true));
    const deadline = Date.now() + p.wait * 1000;
    for (;;) {
      const r = await this.events.fetch(user, cursor, wanted, p.limit);
      if (r.events.length || Date.now() >= deadline || abort.aborted) return r;
      const [nx, nid] = r.cursor.split(':');
      cursor = [nx, Number(nid)];
      // geweckt per NOTIFY; spätestens jede Sekunde neu prüfen (falls eine lange Transaktion den Stand aufhält)
      await this.events.waitFor(Math.min(1000, deadline - Date.now()), abort);
    }
  }

  /** Welche Modelle Ereignisse liefern – für Anbindungen (Auswahl der Bereiche) */
  @Get('models')
  models(@CurrentUser() user: UserContext) {
    return allModels()
      .filter((m) => !m.hideInMenu && hasPermission(user.permissions, m.name, 'read'))
      .map((m) => ({
        name: m.name,
        label: m.labelPlural,
        app: m.app,
        states: m.fields.state?.type === 'selection' ? resolveOptions(m.fields.state) : [],
        actions: (m.actions ?? []).map((a) => ({ key: a.key, label: a.label })),
      }));
  }
}
