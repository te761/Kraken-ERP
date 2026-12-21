/**
 * Freigaberegeln (wie „Approval Rules“ in Odoo Studio): unter Einstellungen › Freigaberegeln legen Administratoren fest, welcher
 * Knopf unter welchen Bedingungen erst die Freigabe einer Rolle oder Person braucht – z. B. „Bestellen“ bei Bestellungen ab
 * 5.000 € durch die Geschäftsführung. Die Prüfung beim Ausführen steht in core/approvals.ts, die Rechte in Migration 0181.
 *
 * Die Anfragen stehen unter Freigaben: wer angefragt hat, sieht die eigenen, wer freigeben darf, die der eigenen Regeln.
 * Zurückziehen geht in der Leiste am Datensatz (nur wer angefragt hat).
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { approvalRequests, approvalRules } from '../db/schema';
import { defineModel, type HookContext, type Options } from '../core/model';
import { allModels, getModel } from '../core/registry';
import { UserError } from '../core/errors';
import { decideApproval, loadApprovals, notifyRequester, type Decision } from '../core/approvals';
import { checkConditions, condition } from '../automation/spec';

const OWN = ['approval_rule', 'approval_request'];

/** Bereiche mit Knöpfen */
const areas = (): Options =>
  allModels()
    .filter((m) => m.actions?.length && !OWN.includes(m.name))
    .map((m) => [m.name, m.labelPlural === m.app ? m.labelPlural : `${m.labelPlural} (${m.app})`] as [string, string])
    .sort((a, b) => a[1].localeCompare(b[1], 'de'));

/** Knopf und Bedingungen prüfen (der Bereich muss den Knopf haben, Bedingungen wie bei den Automatisierungen) */
function check(m: Record<string, unknown>, data: Record<string, unknown>) {
  const def = m.model ? getModel(String(m.model)) : undefined;
  if (!def || OWN.includes(def.name) || !def.actions?.length) throw new UserError('Bereich fehlt', 400, { model: 'Bitte wählen' });
  const action = def.actions.find((a) => a.key === m.action);
  if (!action) throw new UserError(`Welcher Knopf in ${def.labelPlural}?`, 400, { spec: 'Knopf wählen' });
  const parsed = z.array(condition).max(20).safeParse((m.spec as { conditions?: unknown } | null)?.conditions ?? []);
  if (!parsed.success) throw new UserError('Bedingungen unvollständig', 400, { spec: 'Feld und Vergleich wählen' });
  try {
    checkConditions(def, parsed.data, 'Bedingungen');
  } catch (e) {
    if (e instanceof UserError) throw new UserError((e.getResponse() as { message: string }).message, 400, { spec: (e.getResponse() as { message: string }).message });
    throw e;
  }
  data.spec = { conditions: parsed.data };
}

async function reload(ctx: HookContext) {
  await loadApprovals(ctx.tx);
}

export const approvalRuleModel = defineModel({
  name: 'approval_rule',
  label: 'Freigaberegel',
  labelPlural: 'Freigaberegeln',
  app: 'Einstellungen',
  icon: 'check',
  table: approvalRules,
  displayField: 'name',
  order: 'sequence',
  reloadsMeta: true,
  groups: [
    { key: 'main', label: 'Regel' },
    { key: 'rule', label: 'Knopf und Bedingungen' },
    { key: 'who', label: 'Wer gibt frei' },
    { key: 'log', label: 'Anfragen' },
  ],
  fields: {
    name: { label: 'Name', type: 'char', required: true, maxLength: 200, list: true, search: true, group: 'main', help: 'Z. B. „Einkauf ab 5.000 €“ – steht in der Meldung am Knopf' },
    model: { label: 'Bereich', type: 'selection', required: true, list: true, options: areas, group: 'main', help: 'Wo der Knopf ist, z. B. Bestellungen' },
    active: { label: 'Aktiv', type: 'bool', list: true, group: 'main', help: 'Aus = gespeichert, aber ohne Wirkung' },
    action: { label: 'Knopf', type: 'char', maxLength: 60, hidden: true },
    spec: {
      label: 'Knopf und Bedingungen',
      type: 'json',
      widget: 'approval',
      group: 'rule',
    },
    message: {
      label: 'Hinweis',
      type: 'text',
      group: 'rule',
      help: 'Steht bei der Meldung und in der Freigabe-Leiste, z. B. „Bitte Angebot anhängen“',
    },
    roleId: { label: 'Rolle', type: 'many2one', relation: 'role', list: true, group: 'who', help: 'Jedes Mitglied der Rolle darf freigeben (die Rolle sieht dann auch die Freigaben)' },
    userId: { label: 'Person', type: 'many2one', relation: 'user', list: true, group: 'who', help: 'Statt oder zusätzlich zur Rolle' },
    fourEyes: {
      label: 'Vier-Augen-Prinzip',
      type: 'bool',
      group: 'who',
      help: 'Die eigene Anfrage gibt jemand anderes frei. Aus = wer freigeben darf, drückt den Knopf ohne Anfrage.',
    },
    notify: { label: 'Benachrichtigen', type: 'bool', group: 'who', help: 'Freigebende erfahren von jeder Anfrage (App bzw. E-Mail, wie eingestellt)' },
    sequence: { label: 'Reihenfolge', type: 'int', group: 'who' },
    requestIds: { label: 'Anfragen', type: 'one2many', relation: 'approval_request', inverse: 'ruleId', group: 'log', readonly: true, showIf: { id: { not: null } } },
  },
  hooks: {
    async beforeCreate(data) {
      check(data, data);
    },
    async beforeWrite(data, old) {
      if (['model', 'action', 'spec'].some((k) => k in data)) check({ ...old, ...data }, data);
    },
    async afterCreate(_row, ctx) {
      await reload(ctx);
    },
    async afterWrite(_row, ctx) {
      await reload(ctx);
    },
    async afterDelete(_old, ctx) {
      await reload(ctx);
    },
  },
});

const STATES: Options = [
  ['pending', 'Angefragt'],
  ['approved', 'Freigegeben'],
  ['rejected', 'Abgelehnt'],
  ['withdrawn', 'Zurückgezogen'],
  ['used', 'Ausgeführt'],
];

async function decide(record: Record<string, unknown>, state: Decision, note: string | null, ctx: HookContext) {
  const d = await decideApproval(ctx.tx, ctx.user, record.id as number, state, note);
  await notifyRequester(ctx.user, d);
  return d;
}

export const approvalRequestModel = defineModel({
  name: 'approval_request',
  label: 'Freigabe',
  labelPlural: 'Freigaben',
  app: 'Freigaben',
  icon: 'check',
  table: approvalRequests,
  displayField: 'recordName',
  order: '-id',
  companyField: 'companyId',
  // eigene Anfragen und die der Regeln, bei denen man freigeben darf; Administratoren alle
  rowAccess: (user) =>
    user.permissions.has('*')
      ? undefined
      : sql`(${approvalRequests.requestedBy} = ${user.id} OR EXISTS (SELECT 1 FROM approval_rules r WHERE r.id = ${approvalRequests.ruleId} AND kraken_is_approver(r, ${user.id})))`,
  groups: [
    { key: 'main', label: 'Anfrage' },
    { key: 'decision', label: 'Entscheidung' },
  ],
  fields: {
    state: { label: 'Stand', type: 'selection', options: STATES, readonly: true, list: true, group: 'main' },
    actionLabel: { label: 'Knopf', type: 'char', readonly: true, list: true, group: 'main' },
    recordName: { label: 'Datensatz', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    model: { label: 'Bereich', type: 'selection', options: () => allModels().map((m) => [m.name, m.labelPlural] as [string, string]), readonly: true, list: true, group: 'main' },
    recordId: { label: 'Nummer', type: 'int', readonly: true, hidden: true },
    action: { label: 'Aktion', type: 'char', readonly: true, hidden: true },
    ruleId: { label: 'Regel', type: 'many2one', relation: 'approval_rule', readonly: true, list: true, group: 'main' },
    requestedBy: { label: 'Angefragt von', type: 'many2one', relation: 'user', readonly: true, list: true, group: 'main' },
    createdAt: { label: 'Angefragt am', type: 'datetime', readonly: true, list: true, group: 'main' },
    note: { label: 'Begründung', type: 'text', readonly: true, group: 'main' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', readonly: true, group: 'main' },
    decidedBy: { label: 'Entschieden von', type: 'many2one', relation: 'user', readonly: true, group: 'decision' },
    decidedAt: { label: 'Entschieden am', type: 'datetime', readonly: true, group: 'decision' },
    decisionNote: { label: 'Bemerkung', type: 'text', readonly: true, group: 'decision' },
    usedAt: { label: 'Ausgeführt am', type: 'datetime', readonly: true, group: 'decision' },
  },
  actions: [
    {
      key: 'approve',
      label: 'Freigeben',
      primary: true,
      permission: 'read',
      visibleIf: { state: 'pending' },
      bulk: true,
      run: async (r, _input, ctx) => {
        await decide(r, 'approved', null, ctx);
        return 'Freigegeben';
      },
    },
    {
      key: 'reject',
      label: 'Ablehnen',
      permission: 'read',
      visibleIf: { state: 'pending' },
      input: { decisionNote: { label: 'Grund', type: 'text', required: true, help: 'Sieht, wer angefragt hat' } },
      run: async (r, input, ctx) => {
        await decide(r, 'rejected', String(input.decisionNote ?? ''), ctx);
        return 'Abgelehnt';
      },
    },
    {
      key: 'open',
      label: 'Datensatz öffnen',
      permission: 'read',
      run: async (r) => ({ message: '', url: `/m/${r.model}/${r.recordId}` }),
    },
  ],
});
