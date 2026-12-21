/**
 * Automatisierungen ausführen (wie die „Automatisierten Aktionen“ in Odoo Studio, ohne Code).
 *
 *  - Ereignisse: liest den Ereignis-Ausgang (events) ab einem eigenen Stand und prüft je Ereignis die eingeschalteten Regeln
 *    des Bereichs (angelegt, geändert, Status wechselt). Höchstens einmal je Ereignis: der Stand rückt vor der Ausführung vor.
 *  - Zeitplan: fällige Regeln (next_run_at) werden atomar übernommen, dann je Datensatz, als Zusammenfassung oder gruppiert.
 *  - Webformular: POST /api/hooks/<pfad> (siehe hooks.controller.ts).
 *  - von Hand: „Jetzt ausführen“ bzw. an einem Datensatz (POST /api/automations/<id>/run).
 *
 * Jede Regel handelt mit den Rechten ihres Benutzers („Ausführen als“) – dieselben Prüfungen wie in der Oberfläche,
 * jede Änderung steht im Verlauf mit der Herkunft „Automatisierung „Name““. Schutz vor Schleifen: eine Regel löst sich nicht
 * selbst aus, Ketten (Regel → Regel) enden nach MAX_DEPTH Stufen; läuft eine Regel aus dem Ruder (RUNAWAY Läufe in
 * 10 Minuten), schaltet sie sich ab. Jeder Lauf steht im Protokoll (automation_runs, 90 Tage).
 *
 * Nur eine API-Instanz arbeitet zugleich (Advisory-Sperre); mit DISABLE_AUTOMATIONS=1 gar keine (Tests).
 */
import { ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { and, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { loadUserContext } from '../auth/auth';
import { appUrl } from '../auth/sso';
import { mayNote, modelFor, requiresOk } from '../core/access';
import { errorBody, UserError } from '../core/errors';
import { errText } from '../core/logsafe';
import type { FieldDef, ModelDef, UserContext } from '../core/model';
import { resolveOptions, TEXT_TYPES } from '../core/model';
import { isModelOn, isModuleOn } from '../core/modules';
import { RecordsService } from '../core/records.service';
import { getModel, hasPermission } from '../core/registry';
import { db, pool } from '../db/client';
import { auditLog, automationCursor, automationDone, automationRuns, automations, roles, userRoles, users } from '../db/schema';
import { EventsService } from '../events/events';
import { sendRecordMail } from '../notify/mail.controller';
import { intArray, sendNotification } from '../notify/send';
import { hasEvents, loadEventModels } from './eventModels';
import { nextRun } from './schedule';
import { type Action, checkSpec, type Condition, filterKey, isPersonField, missingRights, type Spec, type Trigger, actionLabel } from './spec';
import { fill, fillText, type ListContext, placeholders, type TemplateContext } from './template';

type Row = Record<string, unknown>;
type Rule = typeof automations.$inferSelect;
type Cause = 'event' | 'schedule' | 'webhook' | 'manual';

const LOCK = 7_310_002;
/** Ketten: Regel ändert Datensatz → nächste Regel … höchstens so viele Stufen */
export const MAX_DEPTH = 3;
/** so viele Läufe einer Regel durch Ereignisse in 10 Minuten: Regel schaltet sich ab */
const RUNAWAY = Number(process.env.AUTOMATION_RUNAWAY ?? 300);
const RETENTION_DAYS = 90;
const EVENT_BATCH = 200;
/** Ereignisse je Durchgang, dann ist der Zeitplan dran */
const EVENTS_PER_TICK = 2000;

export interface RunResult {
  ok: boolean;
  outcome: 'done' | 'skipped' | 'failed';
  message: string;
  /** Webformular: Nummer des angelegten Datensatzes */
  nummer?: string | number;
  /** Fehler einzelner Felder (Webformular) */
  fields?: Record<string, string>;
}

interface Run {
  rule: Rule;
  spec: Spec;
  user: UserContext;
  def?: ModelDef;
  record?: Row | null;
  related: Map<string, { def: ModelDef; row: Row | null }>;
  input?: Record<string, string>;
  created?: { def: ModelDef; row: Row } | null;
  found?: ListContext | null;
  list?: ListContext | null;
  group?: { label: string; value: unknown } | null;
  /** Meldungen der Schritte */
  notes: string[];
}

/** Lauf beendet ohne Fehler („nichts gefunden“) */
class Stop {
  constructor(readonly message: string) {}
}

class RuleBroken extends Error {}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

@Injectable()
export class AutomationService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Automatisierungen');
  private stopped = false;
  private abort = { aborted: false };
  private running: Promise<void> | null = null;
  /** Läufe je Regel durch Ereignisse (Zeitpunkte), für den Schutz vor Endlosschleifen */
  private recent = new Map<number, number[]>();
  /** letzte Fehlermeldung je Regel (Benachrichtigung höchstens stündlich) */
  private toldAt = new Map<number, number>();
  private lastSchedule = 0;
  private lastCleanup = 0;

  constructor(
    private readonly records: RecordsService,
    private readonly events: EventsService,
  ) {}

  async onModuleInit() {
    await loadEventModels().catch((e) => this.log.warn(`Bereiche mit Ereignissen: ${errText(e)}`));
  }

  /**
   * Schleife starten (main.ts, außer DISABLE_AUTOMATIONS=1). Der Lesestand steht danach fest – Änderungen ab hier gehen
   * nicht verloren, auch wenn der erste Durchgang erst später kommt (neue Installation: „ab jetzt“).
   */
  async start() {
    if (this.running) return;
    await this.cursor().catch((e) => this.log.warn(`Lesestand: ${errText(e)}`));
    this.running = this.loop();
  }

  async onModuleDestroy() {
    this.stopped = true;
    this.abort.aborted = true;
    await this.running?.catch(() => undefined);
  }

  private async loop() {
    await sleep(2000);
    while (!this.stopped) {
      // Meldungen während des Durchgangs (auch die der eigenen Aktionen) nicht verschlafen
      const seen = this.events.version;
      try {
        await this.tick();
      } catch (e) {
        this.log.error(errText(e));
      }
      if (this.stopped) break;
      await this.events.waitFor(30_000, this.abort, seen);
      await sleep(300); // mehrere Änderungen kurz hintereinander zusammen abarbeiten
    }
  }

  /** ein Durchgang unter der Sperre: Ereignisse, fällige Zeitpläne, einmal am Tag aufräumen */
  async tick() {
    const client = await pool.connect();
    try {
      const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK]);
      if (!rows[0].ok) return;
      try {
        await this.processEvents();
        if (Date.now() - this.lastSchedule > 30_000) {
          this.lastSchedule = Date.now();
          await this.processSchedules();
        }
        if (Date.now() - this.lastCleanup > 24 * 3600_000) {
          this.lastCleanup = Date.now();
          await db.execute(sql`DELETE FROM automation_runs WHERE at < now() - make_interval(days => ${RETENTION_DAYS})`);
        }
      } finally {
        await client.query('SELECT pg_advisory_unlock($1)', [LOCK]);
      }
    } finally {
      client.release();
    }
  }

  /* ───────────── Ereignisse ───────────── */

  private async cursor(): Promise<[string, number]> {
    const [c] = await db.select({ x: sql<string>`${automationCursor.xactId}::text`, id: automationCursor.eventId }).from(automationCursor).where(eq(automationCursor.id, 1));
    if (c) return [c.x, Number(c.id)];
    const [x, id] = (await this.events.current()).split(':');
    await db.execute(sql`INSERT INTO automation_cursor (id, xact_id, event_id) VALUES (1, ${x}::xid8, ${Number(id)}) ON CONFLICT (id) DO NOTHING`);
    return this.cursor();
  }

  private async saveCursor(x: string, id: number) {
    await db.execute(sql`UPDATE automation_cursor SET xact_id = ${x}::xid8, event_id = ${id}, updated_at = now() WHERE id = 1`);
  }

  /** eingeschaltete Regeln mit Datensatz-Auslöser, deren Bereich an ist */
  private async recordRules() {
    const rows = await db
      .select()
      .from(automations)
      .where(and(eq(automations.enabled, true), eq(automations.active, true), inArray(automations.trigger, ['created', 'updated', 'state'])))
      .orderBy(automations.sequence, automations.id);
    return rows.filter((r) => r.model && getModel(r.model) && isModelOn(r.model));
  }

  async processEvents() {
    let cursor = await this.cursor();
    // Stand VOR dem Lesen der Regeln: Ereignisse nach einer gerade eingeschalteten Regel liegen dann sicher dahinter
    const now = (await this.events.current()).split(':');
    const rules = await this.recordRules();
    if (!rules.length) {
      // nichts zu tun: Stand mitziehen, damit eine später eingeschaltete Regel nicht alte Ereignisse abarbeitet
      if (now[0] !== cursor[0] || Number(now[1]) !== cursor[1]) await this.saveCursor(now[0], Number(now[1]));
      return;
    }
    const models = [...new Set(rules.map((r) => r.model!))];
    // Regeln einmal je Durchgang prüfen; ungültige (z. B. Feld gelöscht) schalten sich ab
    const specs = new Map<number, Spec>();
    for (const rule of rules) {
      try {
        specs.set(rule.id, checkSpec(rule.trigger as Trigger, rule.model, rule.spec).spec);
      } catch (e) {
        await this.disable(rule, `Regel ungültig: ${errorBody(e, this.log).body.message}`);
        rule.enabled = false;
      }
    }
    let seen = 0;
    while (!this.stopped && seen < EVENTS_PER_TICK) {
      const after = sql`e.xact_id < (select xmin from snap) and (e.xact_id, e.id) > (${cursor[0]}::xid8, ${cursor[1]}::bigint)`;
      const res = await db.execute(sql`
        with snap as materialized (select pg_snapshot_xmin(pg_current_snapshot()) as xmin),
        hit as (
          select e.id, e.xact_id::text as x, e.model, e.record_id, e.op, e.changed, e.state_from, e.state_to, e.automation_id, e.automation_depth
          from events e
          where ${after} and e.model in (select jsonb_array_elements_text(${JSON.stringify(models)}::jsonb))
          order by e.xact_id, e.id
          limit ${EVENT_BATCH}
        ),
        top as (select e.xact_id::text as x, e.id from events e where ${after} order by e.xact_id desc, e.id desc limit 1)
        select
          (select coalesce(json_agg(h order by h.x::xid8, h.id), '[]'::json) from hit h) as hits,
          (select row_to_json(t) from top t) as top`);
      const { hits, top } = res.rows[0] as { hits: Row[]; top: { x: string; id: number } | null };
      for (const h of hits) {
        const ev = {
          x: String(h.x),
          id: Number(h.id),
          model: String(h.model),
          recordId: Number(h.record_id),
          op: String(h.op),
          changed: ((h.changed as string[] | null) ?? []).map((k) => k.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase())),
          stateFrom: (h.state_from as string | null) ?? null,
          stateTo: (h.state_to as string | null) ?? null,
          automationId: (h.automation_id as number | null) ?? null,
          depth: Number(h.automation_depth ?? 0),
        };
        let saved = false;
        for (const rule of rules) {
          const spec = specs.get(rule.id);
          if (!spec || !rule.enabled || rule.model !== ev.model || rule.id === ev.automationId) continue;
          if (!triggerMatches(rule.trigger as Trigger, spec, ev)) continue;
          if (!saved) {
            await this.saveCursor(ev.x, ev.id);
            saved = true;
          }
          if (ev.depth >= MAX_DEPTH) {
            await this.logRun(rule, { cause: 'event', model: ev.model, recordId: ev.recordId, outcome: 'skipped', message: `Nicht ausgeführt: Kette aus ${MAX_DEPTH} Automatisierungen (eine Regel löst die nächste aus) – Schutz vor Schleifen` });
            continue;
          }
          if (this.runaway(rule.id)) {
            await this.disable(rule, `Mehr als ${RUNAWAY} Läufe in 10 Minuten – vermutlich eine Schleife. Regel prüfen und wieder einschalten.`);
            rule.enabled = false;
            continue;
          }
          await this.runOnRecord(rule, spec, ev.recordId, 'event', ev.depth);
        }
      }
      seen += hits.length;
      const next: [string, number] | null = hits.length >= EVENT_BATCH ? [String(hits.at(-1)!.x), Number(hits.at(-1)!.id)] : top ? [top.x, Number(top.id)] : null;
      if (next && (next[0] !== cursor[0] || next[1] !== cursor[1])) {
        await this.saveCursor(next[0], next[1]);
        cursor = next;
      }
      if (hits.length < EVENT_BATCH) break;
    }
  }

  private runaway(id: number): boolean {
    const now = Date.now();
    const list = (this.recent.get(id) ?? []).filter((t) => now - t < 10 * 60_000);
    list.push(now);
    this.recent.set(id, list);
    return list.length > RUNAWAY;
  }

  /* ───────────── Zeitplan ───────────── */

  async processSchedules() {
    const now = new Date();
    const due = await db
      .select()
      .from(automations)
      .where(and(eq(automations.enabled, true), eq(automations.active, true), eq(automations.trigger, 'schedule'), or(isNull(automations.nextRunAt), lte(automations.nextRunAt, now))))
      .orderBy(automations.nextRunAt, automations.id);
    for (const rule of due) {
      if (this.stopped) return;
      if (!rule.model || !getModel(rule.model) || !isModelOn(rule.model)) continue;
      let spec: Spec;
      try {
        spec = checkSpec('schedule', rule.model, rule.spec).spec;
      } catch (e) {
        await this.disable(rule, `Regel ungültig: ${errorBody(e, this.log).body.message}`);
        continue;
      }
      const next = nextRun(spec.schedule!, new Date());
      // übernehmen: nur wer next_run_at umsetzt, führt aus (zwei Instanzen, „Jetzt ausführen“ zugleich)
      const claimed = await db
        .update(automations)
        .set({ nextRunAt: next })
        .where(and(eq(automations.id, rule.id), eq(automations.enabled, true), rule.nextRunAt ? lte(automations.nextRunAt, now) : isNull(automations.nextRunAt)))
        .returning({ id: automations.id });
      if (!claimed.length || !rule.nextRunAt) continue; // ohne Termin: nur einplanen
      await this.runSchedule(rule, spec, 'schedule');
    }
  }

  /** Zeitplan ausführen: je Datensatz, als Zusammenfassung oder gruppiert */
  async runSchedule(rule: Rule, spec: Spec, cause: Cause): Promise<RunResult> {
    const started = Date.now();
    const def = getModel(rule.model!)!;
    const user = await this.runUser(rule, 0);
    if (!user) return { ok: false, outcome: 'failed', message: 'Benutzer der Regel ist nicht mehr aktiv' };
    const base = { rule, spec, user, def, related: new Map(), notes: [] } as Run;
    let rows: Row[];
    try {
      this.checkRights(user, rule, spec);
      modelFor(def.name, user, 'read');
      const filters = this.filters(def, spec.conditions, this.tctx(base));
      if (!filters) rows = [];
      else if (spec.mode === 'each' && spec.once) rows = await this.listNotDone(def, user, rule.id, filters, spec);
      else rows = (await this.records.list(def, user, { filters, active: 'true', sort: spec.sort || undefined, limit: spec.limit, offset: 0 })).items as Row[];
    } catch (e) {
      return this.failed(rule, { cause, model: def.name }, e, started);
    }

    if (spec.mode === 'each') {
      if (!rows.length) return this.logRun(rule, { cause, model: def.name, outcome: 'skipped', message: 'Keine passenden Datensätze – nichts zu tun', ms: Date.now() - started });
      let done = 0;
      let failed = 0;
      for (const r of rows) {
        if (this.stopped) break;
        const res = await this.runOnRecord(rule, spec, Number(r.id), cause, 0, true);
        if (res.outcome === 'done') {
          done++;
          if (spec.once) await db.insert(automationDone).values({ automationId: rule.id, recordId: Number(r.id) }).onConflictDoNothing();
        } else if (res.outcome === 'failed') failed++;
      }
      return { ok: failed === 0, outcome: failed ? 'failed' : done ? 'done' : 'skipped', message: `${done} von ${rows.length} Datensätzen bearbeitet${failed ? `, ${failed} mit Fehler` : ''}` };
    }

    if (!rows.length) return this.logRun(rule, { cause, model: def.name, outcome: 'skipped', message: 'Keine passenden Datensätze – nichts zu tun', ms: Date.now() - started });
    if (spec.mode === 'summary') {
      const run: Run = { ...base, list: { def, rows, line: spec.line } };
      return this.finish(run, { cause, model: def.name, recordName: `${rows.length} ${rows.length === 1 ? def.label : def.labelPlural}` }, started);
    }

    // gruppiert: je Wert des Feldes ein Lauf (z. B. je Mitarbeiter seine überfälligen Aufgaben)
    const f = def.fields[spec.groupBy];
    const groups = new Map<string, { value: unknown; label: string; rows: Row[] }>();
    for (const r of rows) {
      const v = r[spec.groupBy] ?? null;
      const key = String(v);
      if (!groups.has(key)) {
        const label =
          v === null
            ? `ohne ${f.label}`
            : f.type === 'many2one'
              ? String(((r._display as Row | undefined)?.[spec.groupBy] as string | undefined) ?? `#${String(v)}`)
              : (resolveOptions(f).find(([k]) => k === v)?.[1] ?? String(v));
        groups.set(key, { value: v, label, rows: [] });
      }
      groups.get(key)!.rows.push(r);
    }
    let failed = 0;
    for (const g of groups.values()) {
      const run: Run = { ...base, related: new Map(), notes: [], list: { def, rows: g.rows, line: spec.line }, group: { label: g.label, value: g.value } };
      const res = await this.finish(run, { cause, model: def.name, recordName: cut(`${g.label}: ${g.rows.length}`, 200) }, Date.now());
      if (!res.ok) failed++;
    }
    return { ok: !failed, outcome: failed ? 'failed' : 'done', message: `${groups.size} Gruppen${failed ? `, ${failed} mit Fehler` : ''}` };
  }

  /** „nur einmal je Datensatz“: passende Datensätze ohne Eintrag in automation_done, seitenweise */
  private async listNotDone(def: ModelDef, user: UserContext, id: number, filters: Record<string, string>, spec: Spec) {
    const done = new Set((await db.select({ r: automationDone.recordId }).from(automationDone).where(eq(automationDone.automationId, id))).map((x) => x.r));
    const out: Row[] = [];
    for (let offset = 0, page = 0; out.length < spec.limit && page < 20; page++, offset += 500) {
      const { items } = await this.records.list(def, user, { filters, active: 'true', sort: spec.sort || undefined, limit: 500, offset });
      for (const r of items as Row[]) if (!done.has(Number(r.id)) && out.length < spec.limit) out.push(r);
      if (items.length < 500) break;
    }
    return out;
  }

  /* ───────────── Webformular ───────────── */

  async webhook(path: string, input: Record<string, string>): Promise<{ rule: Rule | null; spec?: Spec; result: RunResult }> {
    const [rule] = await db
      .select()
      .from(automations)
      .where(and(eq(automations.hookPath, path), eq(automations.trigger, 'webhook'), eq(automations.active, true), eq(automations.enabled, true)));
    if (!rule) return { rule: null, result: { ok: false, outcome: 'failed', message: 'Unbekanntes Formular' } };
    const started = Date.now();
    let spec: Spec;
    try {
      spec = checkSpec('webhook', null, rule.spec).spec;
    } catch (e) {
      await this.disable(rule, `Regel ungültig: ${errorBody(e, this.log).body.message}`);
      return { rule, result: { ok: false, outcome: 'failed', message: 'Das Formular ist gerade nicht verfügbar' } };
    }
    if (spec.honeypot && input[spec.honeypot]?.trim()) {
      // Roboter: freundlich antworten, nichts tun
      await this.logRun(rule, { cause: 'webhook', outcome: 'skipped', message: `Verworfen: Feld „${spec.honeypot}“ ausgefüllt (Roboter)`, ms: Date.now() - started });
      return { rule, spec, result: { ok: true, outcome: 'skipped', message: 'Danke' } };
    }
    const user = await this.runUser(rule, 0);
    if (!user) return { rule, spec, result: { ok: false, outcome: 'failed', message: 'Das Formular ist gerade nicht verfügbar' } };
    const run: Run = { rule, spec, user, related: new Map(), input, notes: [] };
    try {
      this.checkRights(user, rule, spec);
    } catch (e) {
      return { rule, spec, result: await this.failed(rule, { cause: 'webhook' }, e, started) };
    }
    const result = await this.finish(run, { cause: 'webhook', recordName: cut(input.name || input.email || input.betreff || '', 200) || null }, started);
    return { rule, spec, result };
  }

  /* ───────────── von Hand ───────────── */

  /** „Jetzt ausführen“ (Zeitplan) bzw. an einem Datensatz (Datensatz-Auslöser); der Aufrufer braucht automation.write */
  async runManual(id: number, caller: UserContext, recordId?: number): Promise<RunResult> {
    const [rule] = await db.select().from(automations).where(eq(automations.id, id));
    if (!rule) throw new NotFoundException({ message: 'Automatisierung nicht gefunden' });
    const trigger = rule.trigger as Trigger;
    if (trigger === 'webhook') throw new UserError('Ein Webformular läuft, wenn jemand es absendet – zum Testen das Formular absenden');
    const { spec } = checkSpec(trigger, rule.model, rule.spec);
    const def = getModel(rule.model!)!;
    if (!isModelOn(def.name)) throw new UserError(`${def.labelPlural}: Modul ist ausgeschaltet`);
    if (trigger === 'schedule') return this.runSchedule(rule, spec, 'manual');
    if (!recordId) throw new UserError('Welcher Datensatz? Bitte die Nummer angeben', 400, { recordId: 'Pflicht' });
    // der Aufrufer muss den Datensatz selbst sehen dürfen
    modelFor(def.name, caller, 'read');
    await this.records.read(def, caller, recordId);
    return this.runOnRecord(rule, spec, recordId, 'manual', 0);
  }

  /* ───────────── Ausführung ───────────── */

  /**
   * Regel an einem Datensatz: lesen (als Benutzer der Regel), Bedingungen prüfen, Aktionen ausführen.
   * Bei Ereignissen und Zeitplan wird ein nicht sichtbarer oder nicht passender Datensatz still übergangen.
   */
  private async runOnRecord(rule: Rule, spec: Spec, recordId: number, cause: Cause, depth: number, quiet = false): Promise<RunResult> {
    const started = Date.now();
    const def = getModel(rule.model!)!;
    const user = await this.runUser(rule, depth);
    if (!user) return { ok: false, outcome: 'failed', message: 'Benutzer der Regel ist nicht mehr aktiv' };
    const run: Run = { rule, spec, user, def, related: new Map(), notes: [] };
    const silent = cause === 'event' || quiet;
    try {
      this.checkRights(user, rule, spec);
      modelFor(def.name, user, 'read');
      try {
        run.record = await this.records.read(def, user, recordId);
      } catch (e) {
        if (!(e instanceof NotFoundException)) throw e;
        if (silent) return { ok: true, outcome: 'skipped', message: 'nicht sichtbar' };
        throw new UserError(`${def.label} Nr. ${recordId} gibt es nicht oder ${user.name} sieht ihn nicht`);
      }
      if (!(await this.matches(run))) {
        if (silent) return { ok: true, outcome: 'skipped', message: 'Bedingungen nicht erfüllt' };
        return this.logRun(rule, { cause, model: def.name, recordId, recordName: this.name(def, run.record), outcome: 'skipped', message: 'Bedingungen treffen nicht zu – nichts ausgeführt', ms: Date.now() - started });
      }
      await this.loadRelated(run);
    } catch (e) {
      return this.failed(rule, { cause, model: def.name, recordId, recordName: run.record ? this.name(def, run.record) : null }, e, started);
    }
    return this.finish(run, { cause, model: def.name, recordId, recordName: this.name(def, run.record!) }, started);
  }

  /** Aktionen ausführen und protokollieren */
  private async finish(run: Run, where: { cause: Cause; model?: string; recordId?: number; recordName?: string | null }, started: number): Promise<RunResult> {
    let did = 0;
    let step = 0;
    try {
      for (const [i, a] of run.spec.actions.entries()) {
        step = i;
        if (this.stopped) throw new Error('Server fährt herunter');
        if (await this.act(run, a, i)) did++;
      }
    } catch (e) {
      if (e instanceof Stop) {
        run.notes.push(e.message);
        return this.logRun(run.rule, { ...where, outcome: did ? 'done' : 'skipped', message: run.notes.join('\n'), ms: Date.now() - started });
      }
      const a = run.spec.actions[step];
      return this.failed(run.rule, where, e, started, `Schritt ${step + 1} (${actionLabel(a)}): `, run.notes, a.type === 'create' ? getModel(a.model) : undefined);
    }
    const res = await this.logRun(run.rule, { ...where, outcome: 'done', message: run.notes.join('\n'), ms: Date.now() - started });
    if (run.created) res.nummer = (run.created.row.number as string | undefined) ?? (run.created.row.reference as string | undefined) ?? Number(run.created.row.id);
    return res;
  }

  /** ein Schritt; true = hat etwas bewirkt */
  private async act(run: Run, a: Action, i: number): Promise<boolean> {
    const t = this.tctx(run);
    const user = run.user;
    switch (a.type) {
      case 'notify': {
        if (!user.permissions.has('*') && !user.permissions.has('notification.send')) throw new ForbiddenException({ message: `${user.name} darf keine Benachrichtigungen senden (notification.send)` });
        const userIds = new Set(a.userIds);
        const employeeIds = new Set<number>();
        const add = (f: FieldDef | undefined, v: unknown) => {
          if (!f || v === null || v === undefined) return;
          for (const x of Array.isArray(v) ? v : [v]) {
            if (typeof x !== 'number') continue;
            if (f.relation === 'user') userIds.add(x);
            else if (f.relation === 'employee') employeeIds.add(x);
          }
        };
        for (const k of a.fields) add(run.def?.fields[k], run.record?.[k]);
        if (a.group && run.group) add(run.def?.fields[run.spec.groupBy], run.group.value);
        const url = fillText(a.url, t).trim() || (run.record && run.def ? `/m/${run.def.name}/${String(run.record.id)}` : run.def ? `/m/${run.def.name}` : null);
        const n = await sendNotification(user, {
          title: cut(fillText(a.title, t).trim() || run.rule.name, 200),
          body: fillText(a.text, t).trim() || null,
          url,
          users: [...userIds],
          employees: [...employeeIds],
          roleIds: a.roleIds,
          topic: a.deputy ? 'automation.work' : 'automation',
          model: run.record && run.def ? run.def.name : null,
          recordId: run.record ? Number(run.record.id) : null,
        });
        run.notes.push(n ? `Benachrichtigt: ${n} ${n === 1 ? 'Person' : 'Personen'}` : 'Niemand benachrichtigt (keine passenden Empfänger)');
        return n > 0;
      }
      case 'note': {
        const target = await this.target(run, a.target);
        if (!mayNote(user, target.def)) throw new ForbiddenException({ message: `${user.name} darf an ${target.def.labelPlural} keine Notizen schreiben` });
        await this.records.addNote(target.def, user, target.id, fillText(a.text, t));
        run.notes.push(`Notiz an ${target.def.label} ${target.name}`);
        return true;
      }
      case 'mail': {
        if (!user.permissions.has('*') && !user.permissions.has('mail.send')) throw new ForbiddenException({ message: `${user.name} darf keine E-Mails versenden (mail.send)` });
        const target = await this.target(run, a.target);
        const m = await sendRecordMail(
          this.records,
          user,
          { model: target.def.name, recordId: target.id, to: fillText(a.to, t), toContact: a.toContact, subject: cut(fillText(a.subject, t).trim(), 300), message: fillText(a.text, t), attachPdf: a.pdf },
          'automation',
        );
        run.notes.push(`E-Mail an ${m.to}`);
        return true;
      }
      case 'update': {
        const target = await this.target(run, a.target);
        modelFor(target.def.name, user, 'write');
        const values = await this.values(run, target.def.fields, a.values, t);
        const row = await this.records.update(target.def, user, target.id, values);
        if (target.self) {
          run.record = row as Row;
          await this.loadRelated(run);
        } else if (a.target === '@neu' && run.created) run.created.row = row as Row;
        run.notes.push(`${target.def.label} ${target.name} geändert: ${a.values.map((v) => target.def.fields[v.field]?.label ?? v.field).join(', ')}`);
        return true;
      }
      case 'create': {
        const def = getModel(a.model)!;
        modelFor(def.name, user, 'create');
        const values = await this.values(run, def.fields, a.values, t);
        const row = (await this.records.create(def, user, values)) as Row;
        run.created = { def, row };
        run.notes.push(`${def.label} angelegt: ${this.name(def, row)}`);
        return true;
      }
      case 'action': {
        const target = await this.target(run, a.target);
        const act = target.def.actions?.find((x) => x.key === a.action && (!x.module || isModuleOn(x.module)));
        if (!act) throw new UserError(`Knopf „${a.action}“ gibt es nicht (mehr)`);
        modelFor(target.def.name, user, act.permission ?? 'write');
        if (!requiresOk(user, act.requires)) throw new ForbiddenException({ message: `${user.name} fehlt das Recht für „${act.label}“` });
        // leere Eingaben wie im Dialog vorbelegt (z. B. Empfänger und Text bei „Per E-Mail senden“)
        const { _display, ...defaults } = act.defaults ? await this.records.actionDefaults(target.def, user, target.id, a.action) : ({} as Row);
        void _display;
        const given = await this.values(run, act.input ?? {}, a.values, t);
        const input = { ...defaults, ...Object.fromEntries(Object.entries(given).filter(([, v]) => v !== null && v !== '')) };
        const res = await this.records.runAction(target.def, user, target.id, a.action, input);
        if (target.self && res.record) {
          run.record = res.record as Row;
          await this.loadRelated(run);
        }
        run.notes.push(`${act.label} (${target.def.label} ${target.name}): ${res.message}`);
        return true;
      }
      case 'find': {
        const def = getModel(a.model)!;
        modelFor(def.name, user, 'read');
        const filters = this.filters(def, a.conditions, t);
        const items = filters ? ((await this.records.list(def, user, { filters, active: 'true', sort: a.sort || undefined, limit: a.limit, offset: 0 })).items as Row[]) : [];
        run.found = { def, rows: items, line: a.line };
        if (!items.length && a.stopIfNone) throw new Stop(`Schritt ${i + 1}: keine ${def.labelPlural} gefunden – Ende`);
        run.notes.push(`${items.length} ${items.length === 1 ? def.label : def.labelPlural} gefunden`);
        return false;
      }
    }
  }

  /** Ziel einer Aktion: der Datensatz, ein verknüpfter (Feld) oder der zuvor angelegte (@neu) */
  private async target(run: Run, target: string): Promise<{ def: ModelDef; id: number; name: string; self: boolean }> {
    if (target === '@neu') {
      if (!run.created) throw new UserError('Es wurde noch kein Datensatz angelegt');
      return { def: run.created.def, id: Number(run.created.row.id), name: this.name(run.created.def, run.created.row), self: false };
    }
    if (!run.record || !run.def) throw new UserError('Hier gibt es keinen Datensatz');
    if (!target) return { def: run.def, id: Number(run.record.id), name: this.name(run.def, run.record), self: true };
    const f = run.def.fields[target];
    const id = run.record[target];
    if (typeof id !== 'number') throw new UserError(`„${f?.label ?? target}“ ist leer`);
    const def = getModel(f.relation!)!;
    const shown = (run.record._display as Row | undefined)?.[target];
    return { def, id, name: typeof shown === 'string' ? shown : `#${id}`, self: false };
  }

  private name(def: ModelDef, row: Row | null | undefined): string {
    if (!row) return '';
    const v = row[def.displayField];
    return cut(v === null || v === undefined || v === '' ? `#${String(row.id)}` : String(v), 200);
  }

  /** verknüpfte Datensätze für {{verweis.feld}} (nur die, die eine Aktion braucht, und nur mit Leserecht) */
  private async loadRelated(run: Run) {
    run.related = new Map();
    if (!run.def || !run.record) return;
    const heads = new Set(
      placeholders(JSON.stringify(run.spec.actions))
        .map((p) => p.path.split('.'))
        .filter((p) => p.length > 1)
        .map((p) => p[0]),
    );
    for (const head of heads) {
      const f = run.def.fields[head];
      if (f?.type !== 'many2one' || !f.relation) continue;
      const rel = getModel(f.relation);
      const id = run.record[head];
      if (!rel || typeof id !== 'number') continue;
      let row: Row | null = null;
      if (isModelOn(rel.name) && hasPermission(run.user.permissions, rel.name, 'read')) {
        row = (await this.records.read(rel, run.user, id).catch((e) => (e instanceof NotFoundException ? null : Promise.reject(e)))) as Row | null;
      }
      run.related.set(head, { def: rel, row });
    }
  }

  private tctx(run: Run): TemplateContext {
    return {
      def: run.def,
      record: run.record,
      related: run.related,
      input: run.input,
      created: run.created,
      found: run.found,
      list: run.list,
      group: run.group,
      appUrl: appUrl(),
    };
  }

  /** Bedingungen der Regel am Datensatz – wie ein Listenfilter, mit der Sichtbarkeit des Benutzers */
  private async matches(run: Run): Promise<boolean> {
    if (!run.spec.conditions.length) return true;
    const filters = this.filters(run.def!, run.spec.conditions, this.tctx(run));
    if (!filters) return false;
    const res = await this.records.list(run.def!, run.user, { filters: { ...filters, id: String(run.record!.id) }, active: 'all', limit: 1, offset: 0 });
    return res.items.length > 0;
  }

  /** Bedingungen als Listenfilter (f.feld=…, f.feld__ne=…); null = kann nicht zutreffen (Vergleich mit leerem Wert) */
  private filters(def: ModelDef, conds: Condition[], t: TemplateContext): Record<string, string> | null {
    const out: Record<string, string> = {};
    for (const c of conds) {
      const f = def.fields[c.field];
      const v = fill(c.value, t, true);
      let s = v === null || v === undefined ? '' : Array.isArray(v) ? v.join(',') : v instanceof Date ? v.toISOString() : String(v).trim();
      if (f?.type === 'bool' && s !== '') s = /^(true|ja|1|wahr|yes)$/i.test(s) ? 'true' : 'false';
      if (f?.type === 'date' && /^\d{4}-\d{2}-\d{2}T/.test(s)) s = s.slice(0, 10);
      const key = filterKey(c);
      switch (c.op) {
        case 'eq':
          out[key] = s === '' ? 'null' : s;
          break;
        case 'ne':
          if (s === '') out[`${c.field}__set`] = 'true';
          else out[key] = s;
          break;
        case 'set':
          out[key] = 'true';
          break;
        case 'empty':
          out[key] = 'false';
          break;
        case 'like':
          if (s !== '') out[key] = s;
          break;
        default:
          if (s === '') return null;
          out[key] = s;
      }
    }
    return out;
  }

  /** Werte für Felder (Anlegen, Ändern, Eingaben eines Knopfs) aus den Vorlagen, passend zum Feldtyp */
  private async values(run: Run, fields: Record<string, FieldDef>, list: { field: string; value: string }[], t: TemplateContext) {
    const out: Row = {};
    for (const { field, value } of list) {
      const f = fields[field];
      if (!f) throw new UserError(`Feld „${field}“ gibt es nicht (mehr)`);
      const v = fill(value, t, true);
      out[field] = await this.convert(run, f, v);
    }
    return out;
  }

  private async convert(run: Run, f: FieldDef, v: unknown): Promise<unknown> {
    if (v === null || v === undefined) return null;
    const s = Array.isArray(v) ? v.join(',') : v instanceof Date ? v.toISOString() : String(v).trim();
    if (s === '' && f.type !== 'bool') return null;
    switch (f.type) {
      case 'int':
      case 'many2one': {
        if (typeof v === 'number') return v;
        if (/^-?\d+$/.test(s)) return Number(s);
        if (f.type === 'int') throw new UserError(`„${f.label}“: „${cut(s, 40)}“ ist keine ganze Zahl`);
        return this.lookup(run, f, s);
      }
      case 'many2many':
        return Array.isArray(v) ? v.map(Number).filter(Number.isInteger) : s.split(/[,;\s]+/).map(Number).filter((n) => Number.isInteger(n) && n > 0);
      case 'money':
      case 'decimal': {
        if (typeof v === 'number') return v;
        // deutsch („1.234,50“) oder technisch („1234.50“)
        const n = s.replace(/\s|€/g, '');
        return /,\d{1,4}$/.test(n) ? n.replace(/\./g, '').replace(',', '.') : n.replace(/,/g, '');
      }
      case 'bool':
        return typeof v === 'boolean' ? v : /^(true|ja|1|wahr|yes|on|x)$/i.test(s);
      case 'date': {
        const de = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(s);
        if (de) return `${de[3]}-${de[2].padStart(2, '0')}-${de[1].padStart(2, '0')}`;
        return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : s;
      }
      case 'selection': {
        const opts = resolveOptions(f);
        return opts.find(([k]) => k === s)?.[0] ?? opts.find(([, l]) => l.toLowerCase() === s.toLowerCase())?.[0] ?? s;
      }
      case 'multiselect': {
        const opts = resolveOptions(f);
        const parts = Array.isArray(v) ? v.map(String) : s.split(',').map((x) => x.trim()).filter(Boolean);
        return parts.map((p) => opts.find(([k]) => k === p)?.[0] ?? opts.find(([, l]) => l.toLowerCase() === p.toLowerCase())?.[0] ?? p);
      }
      case 'html':
        return /<[a-z][^>]*>/i.test(s) ? s : s.split(/\n{2,}/).map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('');
      default:
        return typeof v === 'string' ? v : s;
    }
  }

  /** Verweis über den Namen finden (genau, ohne Groß-/Kleinschreibung); nicht oder mehrfach gefunden = leer */
  private async lookup(run: Run, f: FieldDef, s: string): Promise<number | null> {
    const rel = getModel(f.relation!);
    if (!rel || !hasPermission(run.user.permissions, rel.name, 'read')) throw new UserError(`„${f.label}“: „${cut(s, 40)}“ lässt sich nicht nachschlagen`);
    const df = rel.fields[rel.displayField];
    if (!df || ![...TEXT_TYPES, 'selection'].includes(df.type)) throw new UserError(`„${f.label}“: bitte die Nummer angeben, nicht den Namen`);
    const { items } = await this.records.list(rel, run.user, { filters: { [`${rel.displayField}__like`]: s }, active: 'true', limit: 20, offset: 0 });
    const exact = (items as Row[]).filter((r) => String(r[rel.displayField] ?? '').toLowerCase() === s.toLowerCase());
    if (exact.length === 1) return Number(exact[0].id);
    run.notes.push(`„${f.label}“: „${cut(s, 60)}“ ${exact.length ? 'mehrfach' : 'nicht'} gefunden – leer gelassen`);
    return null;
  }

  /* ───────────── Benutzer, Rechte, Protokoll ───────────── */

  /** Benutzer der Regel mit Herkunft und Kennung der Automatisierung; inaktiv = Regel ausschalten */
  private async runUser(rule: Rule, depth: number): Promise<UserContext | null> {
    const u = await loadUserContext(rule.runAsId);
    if (!u) {
      await this.disable(rule, 'Der Benutzer, mit dem die Regel läuft, ist nicht mehr aktiv – bitte einen anderen eintragen');
      return null;
    }
    return { ...u, source: cut(`Automatisierung „${rule.name}“`, 120), automation: { id: rule.id, depth: depth + 1 } };
  }

  /** Rechte des Benutzers für alles, was die Regel tut (vorab, damit nicht die Hälfte der Schritte läuft) */
  private checkRights(user: UserContext, rule: Rule, spec: Spec) {
    const { needs } = checkSpec(rule.trigger as Trigger, rule.model, spec);
    const missing = missingRights(user, needs);
    if (missing.length) throw new RuleBroken(`${user.name} fehlen Rechte: ${missing.join(', ')}`);
  }

  private async failed(
    rule: Rule,
    where: { cause: Cause; model?: string; recordId?: number; recordName?: string | null },
    e: unknown,
    started: number,
    prefix = '',
    notes: string[] = [],
    def?: ModelDef,
  ): Promise<RunResult> {
    let message: string;
    let fields: Record<string, string> | undefined;
    if (e instanceof RuleBroken) message = e.message;
    else {
      const { body } = errorBody(e, this.log);
      fields = body.fields;
      const detail = body.fields
        ? Object.entries(body.fields)
            .filter(([, m]) => m !== body.message)
            .map(([k, m]) => `${def?.fields[k]?.label ?? k}: ${m}`)
            .join('; ')
        : '';
      message = `${body.message}${detail ? ` (${detail})` : ''}${body.ref ? ` [${body.ref}]` : ''}`;
    }
    const res = await this.logRun(rule, { ...where, outcome: 'failed', message: [...notes, prefix + message].join('\n'), ms: Date.now() - started });
    // ohne Zuschauer (Änderung, Zeitplan, Webformular): Bescheid geben – höchstens einmal je Stunde und Regel
    if (where.cause !== 'manual' && Date.now() - (this.toldAt.get(rule.id) ?? 0) > 3600_000) {
      this.toldAt.set(rule.id, Date.now());
      const what = where.recordName ? ` (${where.recordName})` : '';
      await this.tell(rule, `Automatisierung fehlgeschlagen: ${rule.name}`, `${prefix}${message}${what}\nWeitere Fehler der nächsten Stunde stehen nur im Protokoll der Regel.`).catch((x) =>
        this.log.warn(errText(x)),
      );
    }
    res.message = prefix + message;
    res.fields = fields;
    return res;
  }

  /** Lauf protokollieren, Zähler und letzten Fehler an der Regel */
  private async logRun(
    rule: Rule,
    r: { cause: Cause; model?: string; recordId?: number; recordName?: string | null; outcome: RunResult['outcome']; message: string; ms?: number },
  ): Promise<RunResult> {
    const message = cut(r.message, 4000);
    try {
      await db.insert(automationRuns).values({
        automationId: rule.id,
        cause: r.cause,
        model: r.model ?? rule.model,
        recordId: r.recordId ?? null,
        recordName: r.recordName ?? null,
        ok: r.outcome !== 'failed',
        outcome: r.outcome,
        message: message || null,
        ms: r.ms ?? null,
      });
      await db
        .update(automations)
        .set({
          lastRunAt: new Date(),
          runCount: sql`${automations.runCount} + 1`,
          ...(r.outcome === 'failed' ? { lastError: message } : r.outcome === 'done' ? { lastError: null } : {}),
        })
        .where(eq(automations.id, rule.id));
    } catch (e) {
      this.log.error(`Protokoll für „${rule.name}“: ${errText(e)}`);
    }
    if (r.outcome === 'failed') this.log.warn(`„${rule.name}“: ${message.split('\n').at(-1)}`);
    return { ok: r.outcome !== 'failed', outcome: r.outcome, message };
  }

  /** Regel ausschalten (ungültig, Benutzer inaktiv, Schleife) – Verlauf, Protokoll, Nachricht an den Benutzer der Regel */
  private async disable(rule: Rule, reason: string, cause: Cause = rule.trigger === 'schedule' ? 'schedule' : rule.trigger === 'webhook' ? 'webhook' : 'event') {
    const [off] = await db
      .update(automations)
      .set({ enabled: false, lastError: reason })
      .where(and(eq(automations.id, rule.id), eq(automations.enabled, true)))
      .returning({ id: automations.id });
    if (!off) return;
    this.log.warn(`„${rule.name}“ ausgeschaltet: ${reason}`);
    await db.insert(auditLog).values({ model: 'automation', recordId: rule.id, action: 'write', changes: { enabled: [true, false] }, userId: null, source: 'Automatisierungen (abgeschaltet)' });
    await this.logRun(rule, { cause, outcome: 'failed', message: `Ausgeschaltet: ${reason}` });
    await this.tell(rule, `Automatisierung ausgeschaltet: ${rule.name}`, reason);
  }

  /** Nachricht zur Regel an „Ausführen als“; ist der Benutzer nicht mehr aktiv, an die Administratoren */
  private async tell(rule: Rule, title: string, body: string) {
    const [owner] = await db.select({ id: users.id }).from(users).where(and(eq(users.id, rule.runAsId), eq(users.active, true)));
    const to = owner
      ? [owner.id]
      : (
          await db
            .selectDistinct({ id: userRoles.userId })
            .from(userRoles)
            .innerJoin(roles, eq(roles.id, userRoles.roleId))
            .innerJoin(users, eq(users.id, userRoles.userId))
            .where(and(sql`'*' = ANY(${roles.permissions})`, eq(roles.active, true), eq(users.active, true)))
        ).map((x) => x.id);
    await db.execute(sql`
      SELECT kraken_notify(${intArray(to)}::int[], ${cut(title, 200)}, ${cut(body, 2000)},
                           ${`/m/automation/${rule.id}`}, 'automation', 'automation', ${rule.id})`);
  }
}

/** Passt das Ereignis zum Auslöser? */
export function triggerMatches(
  trigger: Trigger,
  spec: Spec,
  ev: { op: string; changed: string[]; stateFrom: string | null; stateTo: string | null },
): boolean {
  switch (trigger) {
    case 'created':
      return ev.op === 'created';
    case 'updated':
      // eigene Felder (x_…) stehen zusammen in der Spalte „custom“
      return ev.op === 'updated' && (!spec.fields.length || spec.fields.some((k) => ev.changed.includes(k.startsWith('x_') ? 'custom' : k)));
    case 'state':
      if (ev.op === 'created') return !!ev.stateTo && spec.stateTo.includes(ev.stateTo) && !spec.stateFrom.length;
      return ev.op === 'updated' && ev.changed.includes('state') && !!ev.stateTo && spec.stateTo.includes(ev.stateTo) && (!spec.stateFrom.length || spec.stateFrom.includes(ev.stateFrom ?? ''));
    default:
      return false;
  }
}

/** Personen-Felder des Bereichs (für die Oberfläche) */
export const personFields = (def: ModelDef) => Object.entries(def.fields).filter(([, f]) => isPersonField(f)).map(([k]) => k);

/** Bereiche, in denen Datensatz-Auslöser gehen */
export const recordTriggerOk = (model: string) => hasEvents(model);

function escapeHtml(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}
