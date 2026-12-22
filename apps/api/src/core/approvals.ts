/**
 * Freigaberegeln (wie in Odoo Studio): ein Knopf, z. B. „Bestellen“, braucht unter Bedingungen erst die Freigabe einer Rolle
 * oder Person. Eingerichtet unter Einstellungen › Freigaberegeln (models/approvals.ts); die Regeln liegen im Speicher und
 * laden mit den eigenen Feldern neu (LISTEN kraken_custom_fields).
 *
 * Geprüft wird beim Ausführen jedes Knopfs (RecordsService.runActionIn) – also auch für mehrere Datensätze auf einmal und für
 * Automatisierungen. Eine Freigabe gilt nur, solange der Datensatz danach nicht geändert wurde, und wird beim Ausführen
 * verbraucht. Wer freigeben darf, das Vier-Augen-Prinzip und die erlaubten Übergänge prüft die Datenbank (Migration 0181).
 */
import { NotFoundException } from '@nestjs/common';
import { and, asc, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db, type Tx } from '../db/client';
import { approvalRequests, approvalRules, messages, roles, userRoles, users } from '../db/schema';
import { type Condition, conditionFilters } from '../automation/spec';
import { sendNotification } from '../notify/send';
import { UserError } from './errors';
import { type ActionDef, matchesCondition, type ModelDef, type UserContext } from './model';
import { isModuleOn } from './modules';
import { columns, getModel, hasPermission } from './registry';
import { requiresOk } from './access';

export interface ApprovalRule {
  id: number;
  name: string;
  model: string;
  action: string;
  conditions: Condition[];
  roleId: number | null;
  userId: number | null;
  fourEyes: boolean;
  notify: boolean;
  message: string | null;
}

type Row = Record<string, unknown>;

/** SQL-Bedingungen eines Listenfilters für den Bereich (RecordsService.conditions ohne Feldrechte) */
export type FilterSql = (def: ModelDef, filters: Record<string, string>) => SQL[];

let byAction = new Map<string, ApprovalRule[]>();

export const readApprovals = (tx: Tx = db) =>
  tx.select().from(approvalRules).where(eq(approvalRules.active, true)).orderBy(asc(approvalRules.sequence), asc(approvalRules.id));

export async function loadApprovals(tx: Tx = db) {
  applyApprovals(await readApprovals(tx));
}

export function applyApprovals(rows: Awaited<ReturnType<typeof readApprovals>>) {
  const next = new Map<string, ApprovalRule[]>();
  for (const r of rows) {
    const key = `${r.model}:${r.action}`;
    const { spec, ...rest } = r;
    next.set(key, [...(next.get(key) ?? []), { ...rest, conditions: (spec?.conditions ?? []) as Condition[] }]);
  }
  byAction = next;
}

export const rulesFor = (model: string, action: string) => byAction.get(`${model}:${action}`) ?? [];

/** Knöpfe eines Bereichs mit Freigaberegel (für die Oberfläche: Hinweis am Knopf, Freigabe-Leiste im Formular) */
export function approvalActions(model: string): string[] {
  const out: string[] = [];
  for (const [key, list] of byAction) if (list.length && key.startsWith(`${model}:`)) out.push(key.slice(model.length + 1));
  return out;
}

/** Stand (Änderungszeit) des Datensatzes als Unterabfrage; null = Bereich ohne Änderungszeit */
function stamp(def: ModelDef, id: number): SQL | null {
  const cols = columns(def);
  return cols.updatedAt ? sql`(SELECT ${cols.updatedAt} FROM ${def.table} WHERE ${cols.id} = ${id})` : null;
}

const recordName = (def: ModelDef, row: Row) => String(row[def.displayField] ?? `${def.label} #${row.id}`).slice(0, 300);
const companyOf = (def: ModelDef, row: Row) => (def.companyField ? ((row[def.companyField] as number | null) ?? null) : null);
const findAction = (def: ModelDef, key: string) => def.actions?.find((a) => a.key === key && (!a.module || isModuleOn(a.module)));

/** Regeln des Knopfs, deren Bedingungen der Datensatz erfüllt. Eine Regel mit ungültiger Bedingung gilt (im Zweifel freigeben lassen). */
async function applyingRules(tx: Tx, def: ModelDef, id: number, action: string, where: FilterSql): Promise<ApprovalRule[]> {
  const out: ApprovalRule[] = [];
  const cols = columns(def);
  for (const r of rulesFor(def.name, action)) {
    if (!r.conditions.length) {
      out.push(r);
      continue;
    }
    const filters = conditionFilters(def, r.conditions);
    if (!filters) continue;
    let conds: SQL[];
    try {
      conds = where(def, filters);
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      out.push(r);
      continue;
    }
    const [hit] = await tx
      .select({ id: cols.id })
      .from(def.table as never)
      .where(and(eq(cols.id, id), ...conds))
      .limit(1);
    if (hit) out.push(r);
  }
  return out;
}

/** Gültige Freigaben je Regel: freigegeben, danach nicht geändert, noch nicht verbraucht (Regel → Anfrage) */
async function validApprovals(tx: Tx, def: ModelDef, id: number, action: string, ruleIds: number[]): Promise<Map<number, number>> {
  if (!ruleIds.length) return new Map();
  const s = stamp(def, id);
  const rows = await tx
    .select({ id: approvalRequests.id, ruleId: approvalRequests.ruleId })
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.model, def.name),
        eq(approvalRequests.recordId, id),
        eq(approvalRequests.action, action),
        eq(approvalRequests.state, 'approved'),
        inArray(approvalRequests.ruleId, ruleIds),
        s ? sql`${approvalRequests.recordUpdatedAt} >= ${s}` : undefined,
      ),
    );
  return new Map(rows.map((r) => [r.ruleId, r.id]));
}

/** Regeln, bei denen der Benutzer freigeben darf (die Person der Regel oder Mitglied ihrer Rolle) */
async function approverOf(tx: Tx, ruleIds: number[], userId: number): Promise<Set<number>> {
  if (!ruleIds.length) return new Set();
  const res = await tx.execute<{ id: number }>(
    sql`SELECT r.id FROM approval_rules r WHERE r.id = ANY(${`{${ruleIds.join(',')}}`}::int[]) AND kraken_is_approver(r, ${userId})`,
  );
  return new Set(res.rows.map((r) => Number(r.id)));
}

/**
 * Vor dem Ausführen eines Knopfs: fehlt eine Freigabe, bricht er mit einer Meldung ab. Ohne Vier-Augen-Prinzip gibt frei, wer
 * selbst freigeben darf (mit Eintrag in den Freigaben). Rückgabe: Freigaben, die das Ausführen verbraucht (consumeApprovals).
 */
export async function checkApprovals(tx: Tx, def: ModelDef, user: UserContext, row: Row, action: ActionDef, where: FilterSql): Promise<number[]> {
  if (!rulesFor(def.name, action.key).length) return [];
  const id = row.id as number;
  const applying = await applyingRules(tx, def, id, action.key, where);
  if (!applying.length) return [];
  const valid = await validApprovals(
    tx,
    def,
    id,
    action.key,
    applying.map((r) => r.id),
  );
  const used = [...valid.values()];
  const open = applying.filter((r) => !valid.has(r.id));
  const self = await approverOf(
    tx,
    open.filter((r) => !r.fourEyes).map((r) => r.id),
    user.id,
  );
  const missing: ApprovalRule[] = [];
  for (const r of open) {
    if (!self.has(r.id)) {
      missing.push(r);
      continue;
    }
    const [a] = await tx
      .insert(approvalRequests)
      .values({
        ruleId: r.id,
        model: def.name,
        recordId: id,
        action: action.key,
        recordName: recordName(def, row),
        actionLabel: action.label.slice(0, 100),
        companyId: companyOf(def, row),
        state: 'approved',
        requestedBy: user.id,
        decidedBy: user.id,
        recordUpdatedAt: stamp(def, id) ?? undefined,
        createdBy: user.id,
        updatedBy: user.id,
      })
      .returning({ id: approvalRequests.id });
    used.push(a.id);
  }
  if (missing.length) {
    const extra = missing
      .map((r) => r.message)
      .filter(Boolean)
      .join(' ');
    throw new UserError(`„${action.label}“ braucht erst eine Freigabe: ${missing.map((r) => r.name).join(', ')}.${extra ? ` ${extra}` : ''}`, 409);
  }
  return used;
}

/** Nach dem Ausführen: die Freigaben sind verbraucht (für ein weiteres Mal braucht es eine neue) */
export async function consumeApprovals(tx: Tx, user: UserContext, ids: number[]) {
  if (!ids.length) return;
  await tx
    .update(approvalRequests)
    .set({ state: 'used', updatedBy: user.id, updatedAt: new Date() })
    .where(and(inArray(approvalRequests.id, ids), eq(approvalRequests.state, 'approved')));
}

/* ───────────── Stand am Datensatz, anfragen, entscheiden ───────────── */

export interface RuleStatus {
  id: number;
  name: string;
  message: string | null;
  approver: string;
  fourEyes: boolean;
  /** freigegeben und danach nicht geändert */
  valid: boolean;
  /** darf beim Ausführen selbst freigeben (ohne Vier-Augen-Prinzip) */
  self: boolean;
  request: {
    id: number;
    state: string;
    note: string | null;
    requestedBy: string;
    requestedAt: Date;
    decidedBy: string | null;
    decidedAt: Date | null;
    decisionNote: string | null;
    /** freigegeben, aber der Datensatz wurde danach geändert */
    stale: boolean;
  } | null;
  canDecide: boolean;
  canWithdraw: boolean;
}

export interface ActionStatus {
  key: string;
  label: string;
  /** Knopf passt gerade zum Zustand des Datensatzes */
  visible: boolean;
  /** alle Freigaben da (oder selbst freigebbar) */
  ready: boolean;
  canRequest: boolean;
  rules: RuleStatus[];
}

/** Namen der Freigebenden je Regel: „Rolle Geschäftsführung“, „Kim Muster“ oder beides */
async function approverLabels(tx: Tx, rules: { id: number; roleId: number | null; userId: number | null }[]): Promise<Map<number, string>> {
  const roleIds = [...new Set(rules.map((r) => r.roleId).filter((x): x is number => !!x))];
  const userIds = [...new Set(rules.map((r) => r.userId).filter((x): x is number => !!x))];
  const roleNames = new Map(roleIds.length ? (await tx.select({ id: roles.id, name: roles.name }).from(roles).where(inArray(roles.id, roleIds))).map((r) => [r.id, r.name]) : []);
  const userNames = new Map(userIds.length ? (await tx.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, userIds))).map((u) => [u.id, u.name]) : []);
  return new Map(
    rules.map((r) => [
      r.id,
      [r.roleId ? `Rolle ${roleNames.get(r.roleId) ?? r.roleId}` : '', r.userId ? (userNames.get(r.userId) ?? `#${r.userId}`) : ''].filter(Boolean).join(' oder '),
    ]),
  );
}

/** Freigaben eines Datensatzes je Knopf – für die Leiste im Formular */
export async function approvalStatus(tx: Tx, def: ModelDef, user: UserContext, row: Row, where: FilterSql): Promise<ActionStatus[]> {
  const keys = approvalActions(def.name);
  if (!keys.length) return [];
  const id = row.id as number;
  const s = stamp(def, id);
  const requests = await tx
    .select({
      id: approvalRequests.id,
      ruleId: approvalRequests.ruleId,
      action: approvalRequests.action,
      state: approvalRequests.state,
      note: approvalRequests.note,
      requestedById: approvalRequests.requestedBy,
      requestedBy: sql<string>`(SELECT name FROM users WHERE id = ${approvalRequests.requestedBy})`,
      requestedAt: approvalRequests.createdAt,
      decidedBy: sql<string | null>`(SELECT name FROM users WHERE id = ${approvalRequests.decidedBy})`,
      decidedAt: approvalRequests.decidedAt,
      decisionNote: approvalRequests.decisionNote,
      stale: s ? sql<boolean>`(${approvalRequests.state} = 'approved' AND ${approvalRequests.recordUpdatedAt} < ${s})` : sql<boolean>`false`,
    })
    .from(approvalRequests)
    .where(and(eq(approvalRequests.model, def.name), eq(approvalRequests.recordId, id), inArray(approvalRequests.action, keys)))
    .orderBy(desc(approvalRequests.id));

  const out: ActionStatus[] = [];
  for (const key of keys) {
    const action = findAction(def, key);
    if (!action) continue;
    const visible = matchesCondition(action.visibleIf, row);
    const pending = requests.filter((r) => r.action === key && r.state === 'pending');
    if (!visible && !pending.length) continue;
    const applying = visible ? await applyingRules(tx, def, id, key, where) : [];
    // offene Anfragen auch zu Regeln, die (so) nicht mehr gelten – zum Zurückziehen oder Entscheiden
    const ruleIds = new Set([...applying.map((r) => r.id), ...pending.map((r) => r.ruleId)]);
    if (!ruleIds.size) continue;
    const rules = await tx
      .select()
      .from(approvalRules)
      .where(inArray(approvalRules.id, [...ruleIds]))
      .orderBy(asc(approvalRules.sequence), asc(approvalRules.id));
    const labels = await approverLabels(tx, rules);
    const mine = await approverOf(
      tx,
      rules.map((r) => r.id),
      user.id,
    );
    const statuses: RuleStatus[] = rules.map((r) => {
      const latest = requests.find((q) => q.action === key && q.ruleId === r.id && q.state !== 'used') ?? null;
      const valid = !!latest && latest.state === 'approved' && !latest.stale;
      const pendingReq = latest?.state === 'pending';
      return {
        id: r.id,
        name: r.name,
        message: r.message,
        approver: labels.get(r.id) ?? '',
        fourEyes: r.fourEyes,
        valid,
        self: !valid && !r.fourEyes && mine.has(r.id),
        request: latest
          ? {
              id: latest.id,
              state: latest.state,
              note: latest.note,
              requestedBy: latest.requestedBy,
              requestedAt: latest.requestedAt,
              decidedBy: latest.decidedBy,
              decidedAt: latest.decidedAt,
              decisionNote: latest.decisionNote,
              stale: !!latest.stale,
            }
          : null,
        canDecide: pendingReq && mine.has(r.id) && !(r.fourEyes && latest!.requestedById === user.id),
        canWithdraw: pendingReq && latest!.requestedById === user.id,
      };
    });
    const allowed = hasPermission(user.permissions, def.name, action.permission ?? 'write') && requiresOk(user, action.requires);
    const applyingIds = new Set(applying.map((r) => r.id));
    const needed = statuses.filter((r) => applyingIds.has(r.id));
    out.push({
      key,
      label: action.label,
      visible,
      ready: visible && needed.every((r) => r.valid || r.self),
      canRequest: visible && allowed && needed.some((r) => !r.valid && !r.self && r.request?.state !== 'pending'),
      rules: statuses,
    });
  }
  return out;
}

export interface CreatedRequest {
  id: number;
  rule: ApprovalRule;
}

/** Freigabe für einen Knopf anfragen: je fehlender Regel eine Anfrage, mit Notiz am Datensatz */
export async function requestApproval(tx: Tx, def: ModelDef, user: UserContext, row: Row, key: string, note: string, where: FilterSql): Promise<CreatedRequest[]> {
  const action = findAction(def, key);
  if (!action) throw new NotFoundException({ message: `Aktion "${key}" gibt es nicht` });
  if (!matchesCondition(action.visibleIf, row)) throw new UserError(`„${action.label}“ ist in diesem Zustand nicht möglich`, 409);
  const id = row.id as number;
  const applying = await applyingRules(tx, def, id, key, where);
  if (!applying.length) throw new UserError(`„${action.label}“ braucht hier keine Freigabe`, 409);
  const valid = await validApprovals(
    tx,
    def,
    id,
    key,
    applying.map((r) => r.id),
  );
  const pending = new Set(
    (
      await tx
        .select({ ruleId: approvalRequests.ruleId })
        .from(approvalRequests)
        .where(and(eq(approvalRequests.model, def.name), eq(approvalRequests.recordId, id), eq(approvalRequests.action, key), eq(approvalRequests.state, 'pending')))
    ).map((r) => r.ruleId),
  );
  const todo = applying.filter((r) => !valid.has(r.id) && !pending.has(r.id));
  if (!todo.length) throw new UserError(pending.size ? 'Die Freigabe ist schon angefragt' : `Schon freigegeben – „${action.label}“ lässt sich ausführen`, 409);
  const created: CreatedRequest[] = [];
  for (const r of todo) {
    const [a] = await tx
      .insert(approvalRequests)
      .values({
        ruleId: r.id,
        model: def.name,
        recordId: id,
        action: key,
        recordName: recordName(def, row),
        actionLabel: action.label.slice(0, 100),
        companyId: companyOf(def, row),
        note: note || null,
        requestedBy: user.id,
        createdBy: user.id,
        updatedBy: user.id,
      })
      .returning({ id: approvalRequests.id });
    created.push({ id: a.id, rule: r });
  }
  await tx.insert(messages).values({
    model: def.name,
    recordId: id,
    body: `Freigabe für „${action.label}“ angefragt (${todo.map((r) => r.name).join(', ')})${note ? `: ${note}` : ''}`,
    createdBy: user.id,
  });
  return created;
}

export type Decision = 'approved' | 'rejected' | 'withdrawn';

export interface Decided {
  id: number;
  model: string;
  recordId: number;
  recordName: string;
  actionLabel: string;
  ruleName: string;
  requestedBy: number;
  state: Decision;
  note: string | null;
}

/** Anfrage freigeben, ablehnen oder zurückziehen – mit Notiz am Datensatz. Wer darf, prüft die Datenbank. */
export async function decideApproval(tx: Tx, user: UserContext, requestId: number, state: Decision, note?: string | null): Promise<Decided> {
  const [req] = await tx.select().from(approvalRequests).where(eq(approvalRequests.id, requestId)).for('update');
  if (!req) throw new NotFoundException({ message: 'Anfrage nicht gefunden' });
  const [rule] = await tx.select().from(approvalRules).where(eq(approvalRules.id, req.ruleId));
  // sehen dürfen sie: wer angefragt hat, wer freigeben darf, Administratoren
  if (!user.permissions.has('*') && req.requestedBy !== user.id && !(await approverOf(tx, [rule.id], user.id)).has(rule.id)) {
    throw new NotFoundException({ message: 'Anfrage nicht gefunden' });
  }
  const def = getModel(req.model);
  await tx
    .update(approvalRequests)
    .set({
      state,
      decidedBy: user.id,
      decisionNote: note?.trim() || null,
      ...(state === 'approved' && def ? { recordUpdatedAt: stamp(def, req.recordId) ?? undefined } : {}),
      updatedBy: user.id,
      updatedAt: new Date(),
    })
    .where(eq(approvalRequests.id, requestId));
  const text = note?.trim() ? `: ${note.trim()}` : '';
  const body =
    state === 'approved'
      ? `„${req.actionLabel}“ freigegeben (${rule.name})${text}`
      : state === 'rejected'
        ? `Freigabe für „${req.actionLabel}“ abgelehnt (${rule.name})${text}`
        : `Anfrage zur Freigabe von „${req.actionLabel}“ zurückgezogen`;
  await tx.insert(messages).values({ model: req.model, recordId: req.recordId, body, createdBy: user.id });
  return {
    id: req.id,
    model: req.model,
    recordId: req.recordId,
    recordName: req.recordName,
    actionLabel: req.actionLabel,
    ruleName: rule.name,
    requestedBy: req.requestedBy,
    state,
    note: note?.trim() || null,
  };
}

/* ───────────── Benachrichtigungen (nach dem Speichern) ───────────── */

/** Freigebende der Regel (Person und Mitglieder der Rolle) – ohne die anfragende Person */
async function approverIds(rule: ApprovalRule, except: number): Promise<number[]> {
  const ids = new Set<number>(rule.userId ? [rule.userId] : []);
  if (rule.roleId) {
    const rows = await db
      .select({ id: userRoles.userId })
      .from(userRoles)
      .innerJoin(roles, eq(roles.id, userRoles.roleId))
      .where(and(eq(userRoles.roleId, rule.roleId), eq(roles.active, true)));
    for (const r of rows) ids.add(r.id);
  }
  ids.delete(except);
  return [...ids];
}

/** Wer davon die Liste der Freigaben öffnen darf (Recht über eine Rolle) – die anderen bekommen den Link zum Datensatz */
async function withListAccess(ids: number[]): Promise<Set<number>> {
  if (!ids.length) return new Set();
  const res = await db.execute<{ id: number }>(sql`
    SELECT DISTINCT ur.user_id AS id FROM user_roles ur JOIN roles r ON r.id = ur.role_id
    WHERE r.active AND ur.user_id = ANY(${`{${ids.join(',')}}`}::int[])
      AND r.permissions && ARRAY['*', 'approval_request.read', 'approval_request.*']::text[]`);
  return new Set(res.rows.map((r) => Number(r.id)));
}

export async function notifyApprovers(user: UserContext, created: CreatedRequest[], record: { model: string; id: number; name: string }, actionLabel: string, note: string) {
  for (const c of created) {
    if (!c.rule.notify) continue;
    const ids = await approverIds(c.rule, user.id);
    if (!ids.length) continue;
    const list = await withListAccess(ids);
    const base = {
      title: `Freigabe erbeten: ${actionLabel} – ${record.name}`,
      body: `${user.name} bittet um Freigabe (${c.rule.name}).${note ? `\n${note}` : ''}`,
      topic: 'approval',
    };
    const inList = ids.filter((i) => list.has(i));
    const others = ids.filter((i) => !list.has(i));
    if (inList.length) await sendNotification(user, { ...base, url: `/m/approval_request/${c.id}`, users: inList, model: 'approval_request', recordId: c.id });
    if (others.length) await sendNotification(user, { ...base, url: `/m/${record.model}/${record.id}`, users: others, model: record.model, recordId: record.id });
  }
}

export async function notifyRequester(user: UserContext, d: Decided) {
  if (d.state === 'withdrawn' || d.requestedBy === user.id) return;
  await sendNotification(user, {
    title: `${d.state === 'approved' ? 'Freigegeben' : 'Abgelehnt'}: ${d.actionLabel} – ${d.recordName}`,
    body: `${user.name} hat ${d.state === 'approved' ? 'freigegeben' : 'abgelehnt'} (${d.ruleName}).${d.note ? `\n${d.note}` : ''}`,
    url: `/m/${d.model}/${d.recordId}`,
    users: [d.requestedBy],
    topic: 'approval',
    model: d.model,
    recordId: d.recordId,
  });
}
