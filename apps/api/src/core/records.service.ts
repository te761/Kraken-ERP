/* eslint-disable @typescript-eslint/no-explicit-any -- generischer Zugriff auf beliebige Tabellen */
import { Injectable, NotFoundException } from '@nestjs/common';
import { and, arrayOverlaps, asc, desc, eq, gt, gte, ilike, inArray, is, isNotNull, isNull, lt, lte, not, notInArray, or, sql, SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { db, Tx } from '../db/client';
import { attachments, auditLog, messages, users } from '../db/schema';
import { encryptSecret } from './secrets';
import { hashPassword } from '../auth/password';
import { UserError } from './errors';
import { ActionContext, ActionDef, ActionResult, FieldDef, HookContext, isColumnField, matchesCondition, ModelDef, TEXT_TYPES, UserContext } from './model';
import { canSeeField, columns, getModel } from './registry';
import { nextSequence } from './sequences';
import { userTransaction } from './userTransaction';
import { isModuleOn } from './modules';
import { actionSchema, createSchema, updateSchema } from './validation';
import { checkRequired, withDefaults } from './views';
import { customPrefilter, docExpression, searchTerms, termsCondition } from '../search/search';
import { namesFor, relatedIds } from './history';
import { loadCustomizing } from './customFields';
import { checkApprovals, consumeApprovals, type FilterSql } from './approvals';

export interface ListParams {
  q?: string;
  filters: Record<string, string>;
  active: 'true' | 'false' | 'all';
  sort?: string;
  limit: number;
  offset: number;
  /** many2many-Felder, die zusätzlich mitgeliefert werden sollen (z. B. Ausführende auf Kanban-Karten) */
  include?: string[];
}

type Row = Record<string, any>;

export interface WriteOptions {
  system?: Row;
  /** Meldet nach dem Speichern, ob sich tatsächlich etwas geändert hat. */
  onResult?: (changed: boolean) => void;
  /** Stand (updatedAt), auf dem die Änderung beruht: weicht der gespeicherte ab, wird nicht überschrieben (409) */
  baseUpdatedAt?: string;
}

const SYSTEM_COLUMNS = ['id', 'active', 'createdAt', 'updatedAt'];

@Injectable()
export class RecordsService {
  /* ───────────── Lesen ───────────── */

  /** Bedingungen einer Liste (Rechte/Unternehmen, Archiv, Suche, Filter) – auch für Dashboards */
  conditions(def: ModelDef, user: UserContext, p: Pick<ListParams, 'q' | 'filters' | 'active'>): SQL[] {
    const cols = columns(def);
    const where: SQL[] = [...this.accessFilter(def, user)];

    if (cols.active && p.active !== 'all') where.push(eq(cols.active, p.active === 'true'));

    if (p.q?.trim()) {
      // wie die Suche in der Menüleiste: jedes Wort kommt vor oder ist ähnlich (Tippfehler, Umlaute); eigene Felder per Textvergleich
      const doc = docExpression(def);
      const custom = Object.entries(def.fields).filter(([k, f]) => f.search && f.custom && cols[k] && !f.restricted);
      const customHit = (t: { like: string }) =>
        custom.length ? and(customPrefilter(cols.custom, t.like), or(...custom.map(([k]) => ilike(sql`(${cols[k]})::text`, `%${t.like}%`)))) : undefined;
      if (doc) where.push(termsCondition(doc, searchTerms(p.q), customHit));
      else {
        const term = `%${p.q.trim().replace(/[\\%_]/g, (c) => '\\' + c)}%`;
        const searchCols = Object.entries(def.fields)
          .filter(([k, f]) => f.search && cols[k] && !f.restricted)
          .map(([k, f]) => (f.custom ? ilike(sql`(${cols[k]})::text`, term) : ilike(cols[k], term)));
        if (searchCols.length) where.push(or(...searchCols)!);
      }
    }

    for (const [rawKey, raw] of Object.entries(p.filters)) {
      // Vergleiche: f.feld__ne=… (ungleich bzw. keiner der Werte, leer zählt als ungleich), f.feld__set=true|false
      // (gesetzt bzw. leer), f.feld__like=… (Text enthält, ohne Groß-/Kleinschreibung) – u. a. für Bedingungen der Automatisierungen
      const cmp = /^(.+?)__(ne|set|like)$/.exec(rawKey);
      if (cmp) {
        const [, key, op] = cmp;
        const col = cols[key];
        const f = def.fields[key];
        if (!col || (!f && key !== 'id')) throw new UserError(`Filter auf unbekanntes Feld "${key}"`);
        if (f?.restricted && !canSeeField(user, f)) throw new UserError(`Filter auf "${key}" nicht möglich`);
        if (op === 'set') where.push(raw === 'false' ? isNull(col) : isNotNull(col));
        else if (op === 'like') {
          if (!f || ![...TEXT_TYPES, 'html', 'selection'].includes(f.type)) throw new UserError(`„enthält“ geht nur bei Textfeldern ("${key}")`);
          where.push(ilike(f.custom ? sql`(${col})::text` : col, `%${raw.replace(/[\\%_]/g, (c) => '\\' + c)}%`));
        } else if (f?.type === 'bool') where.push(sql`${col} IS DISTINCT FROM ${raw === 'true'}`);
        else if (key === 'id' || ['many2one', 'int'].includes(f!.type)) {
          const ids = raw.split(',').map(Number);
          if (ids.some((n) => !Number.isInteger(n))) throw new UserError(`Ungültiger Filterwert für "${key}"`);
          where.push(or(isNull(col), notInArray(col, ids))!);
        } else if (f?.type === 'multiselect') where.push(or(isNull(col), not(arrayOverlaps(col, raw.split(','))))!);
        else where.push(or(isNull(col), notInArray(col, f?.type === 'selection' ? raw.split(',') : [raw]))!);
        continue;
      }
      // Bereichsfilter: f.start__lt=…, f.end__gte=… (für Datum, Zeit, Zahlen)
      const m = /^(.+?)__(lt|lte|gt|gte)$/.exec(rawKey);
      if (m) {
        const [, key, op] = m;
        const col = cols[key];
        const f = def.fields[key];
        if (f?.restricted && !canSeeField(user, f)) throw new UserError(`Filter auf "${key}" nicht möglich`);
        if (!col || !f || !['date', 'datetime', 'int', 'money', 'decimal', 'minutes'].includes(f.type)) {
          throw new UserError(`Bereichsfilter auf "${key}" nicht möglich`);
        }
        const value = f.type === 'datetime' ? new Date(raw) : ['int', 'money', 'decimal', 'minutes'].includes(f.type) ? Number(raw) : raw;
        if (value instanceof Date ? isNaN(value.getTime()) : f.type === 'date' ? !/^\d{4}-\d{2}-\d{2}$/.test(raw) : Number.isNaN(value)) {
          throw new UserError(`Ungültiger Wert für "${key}"`);
        }
        where.push({ lt, lte, gt, gte }[op as 'lt'](col, value));
        continue;
      }
      const key = rawKey;
      const col = cols[key];
      const f = def.fields[key];
      // Mehrfachverknüpfung (z. B. Ausführende): mindestens einer der Datensätze ist verknüpft
      if (f?.type === 'many2many' && f.through && !f.restricted) {
        const ids = raw.split(',').map(Number);
        if (ids.some((n) => !Number.isInteger(n))) throw new UserError(`Ungültiger Filterwert für "${key}"`);
        const t = columns({ table: f.through.table } as ModelDef);
        where.push(inArray(cols.id, db.select({ id: t[f.through.from] }).from(f.through.table as any).where(inArray(t[f.through.to], ids))));
        continue;
      }
      if (!col || (!f && key !== 'id')) throw new UserError(`Filter auf unbekanntes Feld "${key}"`);
      // Felder mit Feldrecht: ohne das Recht auch nicht filterbar (sonst ließen sich Werte erraten)
      if (f?.restricted && !canSeeField(user, f)) throw new UserError(`Filter auf "${key}" nicht möglich`);
      if (raw === 'null') where.push(isNull(col));
      else if (f?.type === 'bool') where.push(eq(col, raw === 'true'));
      else if (key === 'id' || ['many2one', 'int'].includes(f!.type)) {
        const ids = raw.split(',').map(Number);
        if (ids.some((n) => !Number.isInteger(n))) throw new UserError(`Ungültiger Filterwert für "${key}"`);
        where.push(inArray(col, ids));
      } else if (f?.type === 'selection' && raw.includes(',')) where.push(inArray(col, raw.split(',')));
      // Mehrfachauswahl: mindestens einer der Werte gesetzt
      else if (f?.type === 'multiselect') where.push(arrayOverlaps(col, raw.split(',')));
      else where.push(eq(col, raw));
    }

    return where;
  }

  async list(def: ModelDef, user: UserContext, p: ListParams) {
    const where = this.conditions(def, user, p);
    const cond = where.length ? and(...where) : undefined;
    const rows = await db
      .select(this.selection(def, user))
      .from(def.table as any)
      .where(cond)
      .orderBy(...this.ordering(def, p.sort, user))
      .limit(p.limit)
      .offset(p.offset);

    // Gesamtzahl nur zählen, wenn sie sich nicht aus der Seite ergibt (die letzte Seite – oft die einzige – braucht keine
    // zweite Abfrage; bei unscharfer Suche über große Tabellen ist count(*) so teuer wie die Suche selbst)
    const total = rows.length < p.limit && (rows.length > 0 || p.offset === 0) ? p.offset + rows.length : await db.$count(def.table, cond);

    await this.attachDisplay(def, rows, user);
    for (const key of p.include ?? []) {
      const f = def.fields[key];
      if (f?.type !== 'many2many' || !rows.length) continue;
      const t = columns({ table: f.through!.table } as ModelDef);
      const links = await db
        .select({ owner: t[f.through!.from], target: t[f.through!.to] })
        .from(f.through!.table as any)
        .where(inArray(t[f.through!.from], rows.map((r) => r.id)));
      const names = new Map(
        (await this.displayNames(db, getModel(f.relation!)!, [...new Set(links.map((l) => l.target as number))], user)).map((d) => [d.id, d.name]),
      );
      const byOwner = new Map<number, number[]>();
      for (const l of links) {
        const list = byOwner.get(l.owner as number);
        if (list) list.push(l.target as number);
        else byOwner.set(l.owner as number, [l.target as number]);
      }
      for (const r of rows as Row[]) {
        const mine = byOwner.get(r.id as number) ?? [];
        r[key] = mine;
        r._display ??= {};
        r._display[key] = mine.map((id) => ({ id, name: names.get(id) ?? `#${id}` }));
      }
    }
    return { items: rows, total: Number(total) };
  }

  async read(def: ModelDef, user: UserContext, id: number, tx: Tx = db) {
    const row = await this.fetchRow(tx, def, user, id);
    await this.attachDisplay(def, [row], user, tx);
    const m2m = await this.m2mAll(tx, def, id);
    // Namen je Zielmodell nur einmal nachschlagen (z. B. mehrere Felder mit Benutzern)
    const wanted = new Map<string, Set<number>>();
    for (const [key, ids] of m2m) {
      const target = def.fields[key].relation!;
      if (!wanted.has(target)) wanted.set(target, new Set());
      for (const x of ids) wanted.get(target)!.add(x);
    }
    const names = new Map<string, Map<number, string>>();
    for (const [target, ids] of wanted) {
      names.set(target, new Map((await this.displayNames(tx, getModel(target)!, [...ids], user)).map((d) => [d.id, d.name])));
    }
    for (const [key, ids] of m2m) {
      row[key] = ids;
      row._display ??= {};
      const n = names.get(def.fields[key].relation!)!;
      row._display[key] = ids.map((x) => ({ id: x, name: n.get(x) ?? `#${x}` }));
    }
    return row;
  }

  async history(def: ModelDef, user: UserContext, id: number) {
    const row = await this.fetchRow(db, def, user, id); // Zugriff prüfen
    const entries = await db
      .select({
        id: auditLog.id,
        action: auditLog.action,
        changes: auditLog.changes,
        at: auditLog.at,
        userId: auditLog.userId,
        userName: users.name,
        source: auditLog.source,
      })
      .from(auditLog)
      .leftJoin(users, eq(users.id, auditLog.userId))
      .where(and(eq(auditLog.model, def.name), eq(auditLog.recordId, id)))
      .orderBy(desc(auditLog.at), desc(auditLog.id))
      .limit(200);

    const notes = await db
      .select({ id: messages.id, body: messages.body, at: messages.createdAt, userName: users.name })
      .from(messages)
      .leftJoin(users, eq(users.id, messages.createdBy))
      .where(and(eq(messages.model, def.name), eq(messages.recordId, id)))
      .orderBy(desc(messages.createdAt))
      .limit(200);

    // Für geänderte Verknüpfungen die Namen mitliefern: names.feld["5"] = "Muster GmbH" – eine Abfrage je verknüpftem Modell
    const lookup = new Map<string, Map<number, string>>();
    await Promise.all(
      [...relatedIds(def, entries)].map(async ([model, ids]) => {
        const target = getModel(model);
        if (!target) return;
        lookup.set(model, new Map((await this.displayNames(db, target, [...ids], user)).map((d) => [d.id, d.name])));
      }),
    );
    // Felder mit Feldrecht bleiben auch im Verlauf verborgen – außer bei der eigenen Zeile, je Feld (nicht jedes Feld kennt
    // diese Ausnahme, z. B. der Kostensatz am Mitarbeiter)
    const hidden = Object.entries(def.fields)
      .filter(([, f]) => f.restricted && !canSeeField(user, f) && !(f.restricted.self && row[f.restricted.self] === user.id))
      .map(([k]) => k);
    const audit = entries.map((e) => ({
      ...e,
      changes: hidden.length && e.changes && typeof e.changes === 'object' ? Object.fromEntries(Object.entries(e.changes as Row).filter(([k]) => !hidden.includes(k))) : e.changes,
    })).map((e) => ({ ...e, names: namesFor(def, e.changes, lookup) }));
    const merged = [
      ...audit,
      ...notes.map((n) => ({ id: -n.id, action: 'note', changes: { body: n.body }, at: n.at, userId: null, userName: n.userName, names: {} })),
    ];
    return merged.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
  }

  /* ───────────── Notizen und Anhänge ───────────── */

  /** Prüft, ob der Benutzer den Datensatz sehen darf (Mandant), wirft sonst 404. */
  async assertVisible(def: ModelDef, user: UserContext, id: number) {
    return this.fetchRow(db, def, user, id);
  }

  /** Gesperrte Datensätze (z. B. unterschriebener Bericht): keine Dateien ändern, nicht löschen. */
  assertNotLocked(def: ModelDef, row: Row) {
    if (def.readonlyIf && matchesCondition(def.readonlyIf, row)) {
      throw new UserError(`${def.label} ist gesperrt und kann nicht mehr geändert werden`, 409);
    }
  }

  async addNote(def: ModelDef, user: UserContext, id: number, body: string) {
    this.assertNotLocked(def, await this.assertVisible(def, user, id));
    const text = body.trim();
    if (!text) throw new UserError('Die Notiz ist leer');
    if (text.length > 10_000) throw new UserError('Die Notiz ist zu lang');
    await db.insert(messages).values({ model: def.name, recordId: id, body: text, createdBy: user.id });
  }

  async listAttachments(def: ModelDef, user: UserContext, id: number) {
    await this.assertVisible(def, user, id);
    return db
      .select({
        id: attachments.id,
        name: attachments.name,
        mimeType: attachments.mimeType,
        size: attachments.size,
        purpose: attachments.purpose,
        createdAt: attachments.createdAt,
        userName: users.name,
      })
      .from(attachments)
      .leftJoin(users, eq(users.id, attachments.createdBy))
      .where(and(eq(attachments.model, def.name), eq(attachments.recordId, id)))
      .orderBy(desc(attachments.createdAt));
  }

  async addAttachment(def: ModelDef, user: UserContext, id: number, file: { name: string; mimeType: string; data: Buffer }) {
    this.assertNotLocked(def, await this.assertVisible(def, user, id));
    const [row] = await db
      .insert(attachments)
      .values({ model: def.name, recordId: id, name: file.name, mimeType: file.mimeType, size: file.data.length, data: file.data, createdBy: user.id })
      .returning({ id: attachments.id });
    await this.audit(db, def, id, 'attach', user, { name: file.name });
    return row.id;
  }

  /* ───────────── Aktionen ───────────── */

  /** Vorbelegung eines Aktionsdialogs für diesen Datensatz */
  async actionDefaults(def: ModelDef, user: UserContext, id: number, key: string) {
    const action = def.actions?.find((a) => a.key === key && (!a.module || isModuleOn(a.module)));
    if (!action) throw new NotFoundException({ message: `Aktion "${key}" gibt es nicht` });
    const row = await this.read(def, user, id);
    const values: Row = (await action.defaults?.(row, this.hookContext(db, user))) ?? {};
    // Anzeigenamen für vorbelegte Verknüpfungen, damit der Dialog den Namen statt „#1“ zeigt
    for (const [key, f] of Object.entries(action.input ?? {})) {
      if (f.type !== 'many2one' || typeof values[key] !== 'number') continue;
      const [d] = await this.displayNames(db, getModel(f.relation!)!, [values[key] as number], user);
      if (d) values._display = { ...(values._display as object), [key]: d.name };
    }
    return values;
  }

  async runAction(def: ModelDef, user: UserContext, id: number, key: string, input: unknown) {
    const action = def.actions?.find((a) => a.key === key && (!a.module || isModuleOn(a.module)));
    if (!action) throw new NotFoundException({ message: `Aktion "${key}" gibt es nicht` });
    const data: Row = actionSchema(action.input).parse(input ?? {});
    let result: ActionResult | string | void = undefined;
    await userTransaction(user, async (tx) => {
      result = await this.runActionIn(tx, def, user, id, action, data);
    });
    const r = result as ActionResult | string | void;
    const message = typeof r === 'string' ? r : (r?.message ?? `„${action.label}“ ausgeführt`);
    // die Aktion darf den Datensatz auch entfernen (z. B. „Zahlung zurücknehmen“)
    const record = await this.read(def, user, id).catch((e) => (e instanceof NotFoundException ? null : Promise.reject(e)));
    return { message, open: typeof r === 'object' ? r.open : undefined, url: typeof r === 'object' ? r.url : undefined, download: typeof r === 'object' ? r.download : undefined, record };
  }

  /** Aktion an einem Datensatz innerhalb einer Transaktion: Sichtbarkeit, Zustand, Verweise prüfen, ausführen, protokollieren */
  private async runActionIn(tx: Tx, def: ModelDef, user: UserContext, id: number, action: ActionDef, data: Row) {
    const row = await this.fetchRow(tx, def, user, id, true);
    await this.checkReferences(tx, action.input ?? {}, data, user);
    if (!matchesCondition(action.visibleIf, row)) {
      throw new UserError(`„${action.label}“ ist in diesem Zustand nicht möglich`, 409);
    }
    const cols = columns(def);
    const ctx: ActionContext = {
      ...this.hookContext(tx, user),
      set: async (values) => {
        const changes: Record<string, [unknown, unknown]> = {};
        for (const [k, v] of Object.entries(values)) if (!same(row[k], v)) changes[k] = [row[k] ?? null, v];
        await tx.update(def.table).set({ ...values, updatedBy: user.id, updatedAt: new Date() } as any).where(eq(cols.id, id));
        Object.assign(row, values);
        if (Object.keys(changes).length) await this.audit(tx, def, id, 'write', user, changes);
      },
      attach: async (file) => {
        const [a] = await tx
          .insert(attachments)
          .values({ model: def.name, recordId: id, name: file.name, mimeType: file.mimeType, size: file.data.length, purpose: file.purpose, data: file.data, createdBy: user.id })
          .returning({ id: attachments.id });
        return a.id;
      },
      note: async (text) => {
        await tx.insert(messages).values({ model: def.name, recordId: id, body: text, createdBy: user.id });
      },
    };
    // Freigaberegeln: ohne gültige Freigabe bricht der Knopf hier ab; nach dem Ausführen ist sie verbraucht
    const approvals = await checkApprovals(tx, def, user, row, action, this.approvalFilter(user));
    const result = await action.run(row, data, ctx);
    await consumeApprovals(tx, user, approvals);
    await this.audit(tx, def, id, 'action', user, { action: action.label });
    return result;
  }

  /**
   * Bedingungen einer Freigaberegel als SQL – wie ein Listenfilter, aber ohne Feldrechte: eine Regel auf „Betrag“ gilt auch
   * für jemanden, der den Betrag nicht sehen darf. Der Datensatz selbst ist schon mit den Rechten des Benutzers gelesen.
   */
  approvalFilter(user: UserContext): FilterSql {
    const all: UserContext = { ...user, permissions: new Set(['*']) };
    return (def, filters) => this.conditions(def, all, { filters, active: 'all' });
  }

  /** Aktion (bulk) für mehrere Datensätze in einer Transaktion, jeder in einem Sicherungspunkt – wie bulk() */
  async bulkAction(def: ModelDef, user: UserContext, ids: number[], key: string, input: unknown) {
    const action = def.actions?.find((a) => a.key === key && a.bulk && (!a.module || isModuleOn(a.module)));
    if (!action) throw new NotFoundException({ message: `Aktion "${key}" gibt es nicht` });
    const data: Row = actionSchema(action.input).parse(input ?? {});
    const failed: { id: number; error: unknown }[] = [];
    let done = 0;
    await userTransaction(user, async (tx) => {
      for (const id of ids) {
        try {
          await tx.transaction((sp) => this.runActionIn(sp, def, user, id, action, data).then(() => undefined));
          done++;
        } catch (error) {
          failed.push({ id, error });
        }
      }
    });
    return { done, failed };
  }

  async runListAction(def: ModelDef, user: UserContext, key: string, input: unknown) {
    const action = def.listActions?.find((a) => a.key === key);
    if (!action) throw new NotFoundException({ message: `Aktion "${key}" gibt es nicht` });
    const data: Row = actionSchema(action.input).parse(input ?? {});
    const res = await userTransaction(user, async (tx) => {
      await this.checkReferences(tx, action.input ?? {}, data, user);
      return action.run(data, this.hookContext(tx, user));
    });
    return { message: res.message, file: res.file ? { name: res.file.name, mimeType: res.file.mimeType, base64: res.file.data.toString('base64') } : undefined };
  }

  /* ───────────── Schreiben ───────────── */

  /**
   * @param opts.system Werte für Spalten, die nicht über die Oberfläche schreibbar sind (z. B. odooRef beim Import).
   */
  async create(def: ModelDef, user: UserContext, input: unknown, opts: WriteOptions = {}) {
    // Vorbelegungen aus „Formular anpassen“ für alles, was nicht mitkommt
    const data: Row = createSchema(def).parse(withDefaults(def, input ?? {}));
    this.checkRestrictedWrite(def, user, data);
    const id = await userTransaction(user, async (tx) => {
      const ctx = this.hookContext(tx, user);
      if (def.companyField && def.companyField !== 'id' && data[def.companyField] === undefined) {
        data[def.companyField] = user.companyId;
      }
      this.checkCompany(def, user, data);
      await this.checkReferences(tx, def.fields, data, user);
      await def.hooks?.beforeCreate?.(data, ctx);
      checkRequired(def, data);

      const { values, m2m } = await this.split(def, data, 'create');
      Object.assign(values, opts.system);
      values.createdBy = user.id;
      values.updatedBy = user.id;
      const cols = columns(def);
      const [row] = await tx
        .insert(def.table)
        .values(values as any)
        .returning({ id: cols.id });
      const id = row.id as number;
      for (const [key, ids] of Object.entries(m2m)) await this.writeM2m(tx, def.fields[key], id, ids);

      await this.audit(tx, def, id, 'create', user, this.loggable(def, data));
      await def.hooks?.afterCreate?.({ ...data, id }, ctx);
      return id;
    });
    await this.reloadCustomizing(def);
    return this.read(def, user, id);
  }

  async update(def: ModelDef, user: UserContext, id: number, input: unknown, opts: WriteOptions = {}) {
    const data: Row = updateSchema(def).parse(input ?? {});
    this.checkRestrictedWrite(def, user, data);
    const changed = await userTransaction(user, (tx) => this.updateIn(tx, def, user, id, data, opts));
    await this.reloadCustomizing(def);
    opts.onResult?.(changed);
    return this.read(def, user, id);
  }

  /** Ändern innerhalb einer Transaktion; true, wenn sich etwas geändert hat. */
  private async updateIn(tx: Tx, def: ModelDef, user: UserContext, id: number, data: Row, opts: WriteOptions): Promise<boolean> {
    const old = await this.fetchRow(tx, def, user, id, true);
    if (opts.baseUpdatedAt && old.updatedAt) {
      const base = Date.parse(opts.baseUpdatedAt);
      if (Number.isFinite(base) && new Date(old.updatedAt as string | Date).getTime() !== base)
        throw new UserError('Inzwischen auf einem anderen Gerät oder von jemand anderem geändert – bitte neu laden, prüfen und die Änderung noch einmal eintragen', 409);
    }
    for (const [key, ids] of await this.m2mAll(tx, def, id)) old[key] = ids;
    this.checkCompany(def, user, data);
    await this.checkReferences(tx, def.fields, data, user, old);
    await def.hooks?.beforeWrite?.(data, old, this.hookContext(tx, user));
    checkRequired(def, data, old);

    const changes: Record<string, [unknown, unknown]> = {};
    for (const [key, value] of Object.entries(data)) {
      const f = def.fields[key];
      if (f?.type === 'password' || f?.type === 'secret') changes[key] = ['***', '***'];
      else if (f?.type === 'many2many') {
        // Reihenfolge spielt bei Mehrfachverknüpfungen keine Rolle
        const sorted = [...new Set((value as number[] | null) ?? [])].sort((a, b) => a - b);
        if (!same(old[key], sorted)) changes[key] = [old[key] ?? [], sorted];
      } else if (!same(old[key], value)) changes[key] = [old[key] ?? null, value];
    }
    // Systemwerte (z. B. Status beim Import) nur übernehmen, wenn sie sich unterscheiden
    const system: Row = {};
    for (const [key, value] of Object.entries(opts.system ?? {})) {
      if (!same(old[key], value)) {
        system[key] = value;
        changes[key] = [old[key] ?? null, value];
      }
    }
    if (!Object.keys(changes).length) return false;
    // gesperrte Datensätze (readonlyIf): nur noch archivieren; Aktionen schreiben am Sperrcheck vorbei
    if (Object.keys(changes).some((k) => k !== 'active')) this.assertNotLocked(def, old);

    const { values, m2m } = await this.split(def, data, 'update');
    Object.assign(values, system);
    // auch ohne Spaltenwerte (nur many2many geändert): Bearbeiter und Zeitpunkt nachführen
    await tx
      .update(def.table)
      .set({ ...values, updatedBy: user.id, updatedAt: new Date() } as any)
      .where(eq(columns(def).id, id));
    for (const [key, ids] of Object.entries(m2m)) await this.writeM2m(tx, def.fields[key], id, ids);

    const action = Object.keys(changes).length === 1 && 'active' in changes
      ? (data.active ? 'unarchive' : 'archive')
      : 'write';
    await this.audit(tx, def, id, action, user, changes);
    await def.hooks?.afterWrite?.({ ...old, ...data, id }, this.hookContext(tx, user));
    return true;
  }

  async remove(def: ModelDef, user: UserContext, id: number) {
    await userTransaction(user, (tx) => this.removeIn(tx, def, user, id));
    await this.reloadCustomizing(def);
  }

  /**
   * Eigene Felder, Bereiche, Bezeichnungen usw. nach dem Commit neu laden, bevor die Antwort hinausgeht. Die Hooks laden schon im
   * Vorgang; ein gleichzeitiger Ladevorgang, der die Änderung noch nicht sieht, kann das überschreiben. Bis zur Meldung der Datenbank
   * (LISTEN kraken_custom_fields) fehlte dann z. B. das gerade angelegte Feld im Formular-Editor.
   */
  private async reloadCustomizing(def: ModelDef) {
    if (def.reloadsMeta) await loadCustomizing();
  }

  private async removeIn(tx: Tx, def: ModelDef, user: UserContext, id: number) {
    const old = await this.fetchRow(tx, def, user, id, true);
    this.assertNotLocked(def, old);
    await tx.delete(def.table).where(eq(columns(def).id, id));
    await this.audit(tx, def, id, 'delete', user, this.loggable(def, old));
    await def.hooks?.afterDelete?.(old, this.hookContext(tx, user));
  }

  /**
   * Mehrere Datensätze archivieren, wiederherstellen oder löschen: eine Transaktion mit einem Sicherungspunkt je
   * Datensatz (statt bis zu 1000 einzelner Transaktionen). Was scheitert, wird nur für diesen Datensatz
   * zurückgenommen und gemeldet; der Rest bleibt.
   */
  async bulk(def: ModelDef, user: UserContext, ids: number[], action: 'archive' | 'unarchive' | 'delete') {
    const data: Row = action === 'delete' ? {} : updateSchema(def).parse({ active: action === 'unarchive' });
    if (action !== 'delete') this.checkRestrictedWrite(def, user, data);
    const failed: { id: number; error: unknown }[] = [];
    let done = 0;
    await userTransaction(user, async (tx) => {
      for (const id of ids) {
        try {
          await tx.transaction((sp) => (action === 'delete' ? this.removeIn(sp, def, user, id) : this.updateIn(sp, def, user, id, data, {}).then(() => undefined)));
          done++;
        } catch (error) {
          failed.push({ id, error });
        }
      }
    });
    await this.reloadCustomizing(def);
    return { done, failed };
  }

  /* ───────────── Hilfsfunktionen ───────────── */

  /** Zeilen-Sichtbarkeit: Mandantentrennung (entspricht Odoo record rules für company_id). */
  accessFilter(def: ModelDef, user: UserContext, depth = 0): SQL[] {
    const extra = def.rowAccess?.(user);
    const rows = extra ? [extra] : [];
    if (def.companyVia) {
      // Positionen: sichtbar, wenn der übergeordnete Datensatz sichtbar ist (rekursiv, z. B. Frage → Lektion → Kurs)
      const parent = getModel(def.fields[def.companyVia].relation!);
      if (!parent || depth > 5) throw new Error(`${def.name}: companyVia ohne erreichbares Unternehmen`);
      const parentFilter = this.accessFilter(parent, user, depth + 1);
      if (!parentFilter.length) return rows;
      const col = columns(def)[def.companyVia];
      const visible = sql`${col} IN (SELECT ${columns(parent).id} FROM ${parent.table} WHERE ${and(...parentFilter)})`;
      return [or(isNull(col), visible)!, ...rows];
    }
    if (!def.companyField) return rows;
    const col = columns(def)[def.companyField];
    if (def.companyField === 'id') return [inArray(col, user.companyIds), ...rows];
    return [or(isNull(col), inArray(col, user.companyIds))!, ...rows];
  }

  private checkCompany(def: ModelDef, user: UserContext, data: Row) {
    if (!def.companyField || def.companyField === 'id') return;
    const c = data[def.companyField];
    if (c != null && !user.companyIds.includes(c)) {
      throw new UserError('Kein Zugriff auf dieses Unternehmen', 403, { [def.companyField]: 'Nicht erlaubt' });
    }
  }

  async fetchRow(tx: Tx, def: ModelDef, user: UserContext, id: number, forUpdate = false) {
    if (!Number.isInteger(id)) throw new NotFoundException({ message: 'Datensatz nicht gefunden' });
    let q = tx
      .select(this.selection(def, user))
      .from(def.table as any)
      .where(and(eq(columns(def).id, id), ...this.accessFilter(def, user)))
      .$dynamic();
    if (forUpdate) q = q.for('update');
    const [row] = await q;
    if (!row) throw new NotFoundException({ message: `${def.label} nicht gefunden` });
    return row as Row;
  }

  private selection(def: ModelDef, user?: UserContext): Record<string, PgColumn> {
    const cols = columns(def);
    const sel: Record<string, PgColumn> = {};
    for (const k of SYSTEM_COLUMNS) if (cols[k]) sel[k] = cols[k];
    for (const [k, f] of Object.entries(def.fields)) {
      if (!isColumnField(f)) continue;
      if (user && f.restricted && !canSeeField(user, f)) {
        // Feldrecht fehlt: leer – außer bei der eigenen Zeile (Feld `self` = Benutzer des Datensatzes)
        const own = f.restricted.self && cols[f.restricted.self];
        sel[k] = (own ? sql`CASE WHEN ${own} = ${user.id} THEN ${cols[k]} END` : sql`NULL`) as unknown as PgColumn;
      } else sel[k] = cols[k];
    }
    return sel;
  }

  /**
   * Verweise (many2one/many2many) aus der Eingabe: nur auf Datensätze, die der Benutzer sehen darf (Unternehmen, Zeilenrechte).
   * Sonst ließe sich z. B. eine Position an die Rechnung eines fremden Unternehmens hängen oder über den Anzeigenamen
   * herausfinden, wie ein Kunde eines anderen Unternehmens heißt. Nicht vorhanden und nicht sichtbar melden dasselbe.
   * Bei Änderungen zählen nur neu gesetzte Verweise – bestehende (z. B. aus dem Import) bleiben unangetastet.
   */
  async checkReferences(tx: Tx, fields: Record<string, FieldDef>, data: Row, user: UserContext, old?: Row) {
    const scope = fullScope(user);
    const wanted = new Map<string, { ids: Set<number>; keys: string[] }>();
    for (const [key, value] of Object.entries(data)) {
      const f = fields[key];
      if (!f?.relation || (f.type !== 'many2one' && f.type !== 'many2many') || value == null) continue;
      let ids = (f.type === 'many2one' ? [value] : (value as unknown[])).map(Number);
      if (old) {
        const before = new Set<unknown>(f.type === 'many2one' ? [old[key]] : ((old[key] as unknown[] | null) ?? []));
        ids = ids.filter((id) => !before.has(id));
      }
      if (!ids.length) continue;
      const w = wanted.get(f.relation) ?? { ids: new Set<number>(), keys: [] };
      for (const id of ids) w.ids.add(id);
      w.keys.push(key);
      wanted.set(f.relation, w);
    }
    for (const [model, w] of wanted) {
      const target = getModel(model);
      if (!target) continue;
      const filter = this.accessFilter(target, scope);
      if (!filter.length) continue; // ohne Unternehmen/Zeilenrechte (z. B. Einheiten): Fremdschlüssel prüft die Datenbank
      const ids = [...w.ids];
      const cols = columns(target);
      const found = await tx.select({ id: cols.id }).from(target.table as any).where(and(inArray(cols.id, ids), ...filter));
      if (found.length === ids.length) continue;
      const seen = new Set(found.map((r) => r.id as number));
      const bad = w.keys.filter((k) => {
        const v = data[k];
        return (fields[k].type === 'many2one' ? [v] : (v as unknown[])).some((id) => !seen.has(Number(id)) && w.ids.has(Number(id)));
      });
      throw new UserError(
        `${bad.map((k) => `„${fields[k].label}“`).join(', ')}: Datensatz nicht gefunden`,
        400,
        Object.fromEntries(bad.map((k) => [k, 'Nicht gefunden oder gehört zu einem anderen Unternehmen'])),
      );
    }
  }

  /** Schreibt jemand ohne Feldrecht in ein Feld mit Feldrecht? → 403 */
  private checkRestrictedWrite(def: ModelDef, user: UserContext, data: Row) {
    for (const key of Object.keys(data)) {
      const f = def.fields[key];
      if (f?.restricted && !canSeeField(user, f)) {
        throw new UserError(`„${f.label}“ ändert nur, wer das Recht „${f.restricted.perm}“ hat`, 403, { [key]: 'Nicht erlaubt' });
      }
    }
  }

  private ordering(def: ModelDef, sort?: string, user?: UserContext): SQL[] {
    const cols = columns(def);
    const allowed = (k: string) => cols[k] && (def.fields[k] ? isColumnField(def.fields[k]) && !(user && def.fields[k].restricted && !canSeeField(user, def.fields[k])) : SYSTEM_COLUMNS.includes(k));
    const spec = sort && allowed(sort.replace(/^-/, '')) ? sort : (def.order ?? def.displayField);
    const key = spec.replace(/^-/, '');
    const order = [spec.startsWith('-') ? desc(cols[key]) : asc(cols[key])];
    if (key !== 'id') order.push(asc(cols.id));
    return order;
  }

  /** Anzeigenamen für many2one-Felder nachladen: row._display.feld = "Name". */
  private async attachDisplay(def: ModelDef, rows: Row[], user: UserContext, tx: Tx = db) {
    for (const [key, f] of Object.entries(def.fields)) {
      if (f.type !== 'many2one') continue;
      const ids = [...new Set(rows.map((r) => r[key]).filter((v) => v != null))] as number[];
      if (!ids.length) continue;
      const target = getModel(f.relation!)!;
      const names = new Map((await this.displayNames(tx, target, ids, user)).map((d) => [d.id, d.name]));
      for (const r of rows) {
        if (r[key] == null) continue;
        r._display ??= {};
        r._display[key] = names.get(r[key]) ?? `#${r[key]}`;
      }
    }
  }

  /** Anzeigenamen nur für Datensätze, die der Benutzer sehen darf (sonst zeigt der Aufrufer „#id“) */
  private async displayNames(tx: Tx, def: ModelDef, ids: number[], user: UserContext) {
    if (!ids.length) return [];
    const cols = columns(def);
    const rows = await tx
      .select({ id: cols.id, name: cols[def.displayField] })
      .from(def.table as any)
      .where(and(inArray(cols.id, ids), ...this.accessFilter(def, fullScope(user))));
    return rows as { id: number; name: string }[];
  }

  /** Alle many2many-Felder eines Datensatzes mit einer Abfrage (UNION ALL über die Verknüpfungstabellen), sortiert. */
  private async m2mAll(tx: Tx, def: ModelDef, id: number): Promise<Map<string, number[]>> {
    const keys = Object.entries(def.fields).filter(([, f]) => f.type === 'many2many');
    const out = new Map<string, number[]>(keys.map(([k]) => [k, []]));
    if (!keys.length) return out;
    const parts = keys.map(([key, f]) => {
      const t = columns({ table: f.through!.table } as ModelDef);
      return sql`(SELECT ${key}::text AS k, ${t[f.through!.to]}::int AS v FROM ${f.through!.table} WHERE ${t[f.through!.from]} = ${id})`;
    });
    const res = await tx.execute<{ k: string; v: number }>(sql.join(parts, sql` UNION ALL `));
    for (const r of res.rows) out.get(r.k)!.push(Number(r.v));
    for (const ids of out.values()) ids.sort((a, b) => a - b);
    return out;
  }

  private async writeM2m(tx: Tx, f: ModelDef['fields'][string], id: number, ids: number[]) {
    const t = columns({ table: f.through!.table } as ModelDef);
    await tx.delete(f.through!.table).where(eq(t[f.through!.from], id));
    const unique = [...new Set(ids)];
    if (unique.length) {
      await tx.insert(f.through!.table).values(unique.map((v) => ({ [f.through!.from]: id, [f.through!.to]: v })) as any);
    }
  }

  /**
   * Eingabe in Tabellenspalten, many2many-Listen und Passwort-Hashes aufteilen.
   * Leere Werte für Pflichtspalten mit Standardwert (z. B. Preis 0, Häkchen) nimmt die Datenbank-Vorgabe.
   */
  private async split(def: ModelDef, data: Row, mode: 'create' | 'update') {
    const values: Row = {};
    const m2m: Record<string, number[]> = {};
    const cols = columns(def);
    const custom: Row = {};
    for (const [key, value] of Object.entries(data)) {
      const f = def.fields[key];
      if (f?.custom) {
        custom[f.custom] = value instanceof Date ? value.toISOString() : value;
        continue;
      }
      const col = cols[key];
      if (value === null && col?.notNull && col.hasDefault) {
        if (mode === 'create') continue;
        if (col.default !== undefined && !is(col.default, SQL)) {
          values[key] = col.default;
          continue;
        }
      }
      if (!f) values[key] = value; // z. B. active
      else if (f.type === 'many2many') m2m[key] = (value as number[] | null) ?? [];
      else if (f.type === 'password') {
        if (value) values[f.hashColumn!] = await hashPassword(value as string);
      } else if (f.type === 'secret') {
        // verschlüsselt in die Speicherspalte; leer = unverändert lassen
        if (value) values[f.hashColumn!] = encryptSecret(value as string);
      } else values[key] = value;
    }
    // eigene Felder: ins JSONB mischen, leere Werte entfernen (Prüfung im Trigger kraken_custom_check)
    if (Object.keys(custom).length) {
      const set = Object.fromEntries(Object.entries(custom).filter(([, v]) => v !== null && v !== undefined));
      const drop = Object.keys(custom).filter((k) => custom[k] === null || custom[k] === undefined);
      values.custom =
        mode === 'create' ? set : sql`(coalesce(${cols.custom}, '{}'::jsonb) - ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(drop)}::jsonb))) || ${JSON.stringify(set)}::jsonb`;
    }
    return { values, m2m };
  }

  private loggable(def: ModelDef, data: Row) {
    const out: Row = {};
    for (const [k, v] of Object.entries(data)) {
      if (k === '_display' || v === undefined || v === null) continue;
      out[k] = def.fields[k]?.type === 'password' || def.fields[k]?.type === 'secret' ? '***' : v;
    }
    return out;
  }

  async audit(tx: Tx, def: ModelDef, recordId: number, action: string, user: UserContext, changes: unknown) {
    await tx.insert(auditLog).values({ model: def.name, recordId, action, changes, userId: user.id, source: user.source ?? null });
  }

  private hookContext(tx: Tx, user: UserContext): HookContext {
    return { tx, user, nextSequence: (code) => nextSequence(tx, code) };
  }
}

/** Benutzer mit allen freigeschalteten Unternehmen (die Anzeige-Einschränkung der Oberfläche gilt nur für Listen) */
function fullScope(user: UserContext): UserContext {
  return user.allCompanyIds ? { ...user, companyIds: user.allCompanyIds } : user;
}

function norm(v: unknown): unknown {
  if (v instanceof Date) return v.toISOString();
  if (v === undefined || v === '') return null;
  return v;
}

function same(a: unknown, b: unknown) {
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

