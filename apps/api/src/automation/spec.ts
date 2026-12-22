/**
 * Automatisierungen: Aufbau einer Regel (spec) und ihre Prüfung beim Speichern.
 *
 * Auslöser (Spalte trigger):
 *  - created   Datensatz angelegt
 *  - updated   Datensatz geändert – optional nur, wenn eines der Felder `fields` sich ändert
 *  - state     Status wechselt (nach `stateTo`, optional von `stateFrom`); auch beim Anlegen mit diesem Status
 *  - schedule  Zeitplan (`schedule`): passende Datensätze je einzeln (`mode` each), als eine Zusammenfassung (summary) oder
 *              gruppiert nach einem Feld (group); „nur einmal je Datensatz“ (`once`)
 *  - webhook   Webformular unter /api/hooks/<pfad> (nur Administratoren): Felder des Formulars als {{eingang.feld}}
 * Bedingungen: Feld, Vergleich, Wert – die Datenbank prüft sie wie einen Listenfilter (mit der Sichtbarkeit des Benutzers).
 * Aktionen der Reihe nach: benachrichtigen, Notiz, E-Mail, Felder setzen, Datensatz anlegen, Knopf ausführen, Datensätze suchen.
 * Ziel einer Aktion (`target`): '' = der Datensatz, Feldname = der verknüpfte Datensatz, '@neu' = der zuvor angelegte.
 */
import { z } from 'zod';
import { UserError } from '../core/errors';
import type { FieldDef, ModelDef, UserContext } from '../core/model';
import { resolveOptions } from '../core/model';
import { getModel, hasPermission } from '../core/registry';
import { requiresOk } from '../core/access';
import { documentsFor } from '../core/documentCache';
import { placeholders } from './template';

export const TRIGGERS: [string, string][] = [
  ['created', 'Datensatz angelegt'],
  ['updated', 'Datensatz geändert'],
  ['state', 'Status wechselt'],
  ['schedule', 'Zeitplan'],
  ['webhook', 'Webformular (Webhook)'],
];
export type Trigger = 'created' | 'updated' | 'state' | 'schedule' | 'webhook';

export const OPERATORS: [string, string][] = [
  ['eq', 'ist'],
  ['ne', 'ist nicht'],
  ['lt', 'kleiner/vor'],
  ['lte', 'höchstens/bis'],
  ['gt', 'größer/nach'],
  ['gte', 'mindestens/ab'],
  ['set', 'ist gesetzt'],
  ['empty', 'ist leer'],
  ['like', 'enthält'],
];

const fieldKey = z.string().trim().min(1).max(80);
export const condition = z.object({
  field: fieldKey,
  op: z.enum(['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'set', 'empty', 'like']),
  value: z.string().max(500).default(''),
});
const fieldValue = z.object({ field: fieldKey, value: z.string().max(5000) });
const target = z.string().max(80).default('');

const actionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('notify'),
    roleIds: z.array(z.number().int().positive()).max(50).default([]),
    userIds: z.array(z.number().int().positive()).max(200).default([]),
    /** Personen aus Feldern des Datensatzes (Verweise auf Benutzer oder Mitarbeiter) */
    fields: z.array(fieldKey).max(20).default([]),
    /** gruppierter Zeitplan: die Person der Gruppe */
    group: z.boolean().default(false),
    /** bei Abwesenheit auch an die Vertretung */
    deputy: z.boolean().default(false),
    title: z.string().trim().min(1, 'Betreff fehlt').max(200),
    text: z.string().max(5000).default(''),
    url: z.string().max(300).default(''),
  }),
  z.object({ type: z.literal('note'), target, text: z.string().trim().min(1, 'Text fehlt').max(10000) }),
  z.object({
    type: z.literal('mail'),
    target,
    toContact: z.boolean().default(false),
    to: z.string().max(1000).default(''),
    subject: z.string().trim().min(1, 'Betreff fehlt').max(300),
    text: z.string().trim().min(1, 'Text fehlt').max(20000),
    pdf: z.boolean().default(false),
    /** statt des Standard-PDFs: Dokumentvorlage des Bereichs (nur mit `pdf`) */
    document: z.number().int().positive().nullable().default(null),
  }),
  z.object({ type: z.literal('update'), target, values: z.array(fieldValue).min(1, 'Welche Felder?').max(50) }),
  z.object({ type: z.literal('create'), model: z.string().min(1).max(50), values: z.array(fieldValue).min(1, 'Welche Felder?').max(80) }),
  z.object({ type: z.literal('action'), target, action: z.string().min(1).max(60), values: z.array(fieldValue).max(50).default([]) }),
  z.object({
    type: z.literal('find'),
    model: z.string().min(1).max(50),
    conditions: z.array(condition).max(30).default([]),
    sort: z.string().max(81).default(''),
    limit: z.number().int().min(1).max(500).default(100),
    /** eine Zeile je Treffer in {{gefunden.liste}}, z. B. „{{start}} {{projectId}}“; leer = Anzeigename */
    line: z.string().max(1000).default(''),
    /** nichts gefunden: Regel hier beenden (kein Fehler) */
    stopIfNone: z.boolean().default(true),
  }),
]);
export type Action = z.infer<typeof actionSchema>;
export type Condition = z.infer<typeof condition>;

const scheduleSchema = z.object({
  every: z.enum(['hour', 'day', 'workday', 'week', 'month']),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Uhrzeit als HH:MM').default('07:00'),
  /** Wochentag 1 = Montag … 7 = Sonntag */
  weekday: z.number().int().min(1).max(7).default(1),
  /** Tag im Monat (31 = letzter Tag, wenn der Monat kürzer ist) */
  day: z.number().int().min(1).max(31).default(1),
});
export type Schedule = z.infer<typeof scheduleSchema>;

export const specSchema = z.object({
  fields: z.array(fieldKey).max(50).default([]),
  stateTo: z.array(z.string().max(30)).max(30).default([]),
  stateFrom: z.array(z.string().max(30)).max(30).default([]),
  schedule: scheduleSchema.optional(),
  mode: z.enum(['each', 'summary', 'group']).default('each'),
  groupBy: z.string().max(80).default(''),
  once: z.boolean().default(false),
  sort: z.string().max(81).default(''),
  limit: z.number().int().min(1).max(1000).default(200),
  /** Zeile je Datensatz in {{liste}} (Zusammenfassung, Gruppe) */
  line: z.string().max(1000).default(''),
  /** Webformular: Feld, das leer bleiben muss (Schutz vor Robotern) */
  honeypot: z.string().max(60).default('website'),
  /** Webformular: nach dem Absenden zu dieser Seite weiterleiten (sonst Antwort als JSON) */
  redirect: z.string().max(500).default(''),
  conditions: z.array(condition).max(30).default([]),
  actions: z.array(actionSchema, 'Bitte mindestens einen Schritt hinzufügen').min(1, 'Bitte mindestens einen Schritt hinzufügen').max(20),
});
export type Spec = z.infer<typeof specSchema>;

/** Auslöser mit einem Datensatz, auf den sich die Aktionen beziehen */
export const hasRecord = (trigger: Trigger, spec: Pick<Spec, 'mode'>) => ['created', 'updated', 'state'].includes(trigger) || (trigger === 'schedule' && spec.mode === 'each');

/** Personen-Felder: Verweise auf Benutzer oder Mitarbeiter (für „benachrichtigen“) */
export const isPersonField = (f: FieldDef | undefined) => !!f && ['many2one', 'many2many'].includes(f.type) && ['user', 'employee'].includes(f.relation ?? '');

const LABEL: Record<Action['type'], string> = {
  notify: 'Benachrichtigen',
  note: 'Notiz',
  mail: 'E-Mail',
  update: 'Felder setzen',
  create: 'Datensatz anlegen',
  action: 'Knopf ausführen',
  find: 'Datensätze suchen',
};
export const actionLabel = (a: Action) => LABEL[a.type];

/** Feld eines Modells, das in Bedingungen und Filtern taugt (Spalte vorhanden) */
const FILTERABLE = ['char', 'text', 'email', 'phone', 'url', 'int', 'money', 'decimal', 'minutes', 'bool', 'date', 'datetime', 'selection', 'multiselect', 'many2one', 'html'];

export interface Checked {
  spec: Spec;
  /** Rechte, die die Regel braucht, z. B. „invoice.read“, „notification.send“ */
  needs: Set<string>;
}

/**
 * Regel prüfen: Aufbau, Felder, Ziele, Platzhalter. Fehler nennen Schritt und Feld, damit sie im Formular verständlich sind.
 * Gibt die bereinigte spec (mit Standardwerten) und die nötigen Rechte zurück.
 */
export function checkSpec(trigger: Trigger, modelName: string | null, raw: unknown): Checked {
  const parsed = specSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    const i = parsed.error.issues[0];
    throw bad(`${where(i.path)}${i.message}`);
  }
  const spec = parsed.data;
  const needs = new Set<string>();
  const def = modelName ? getModel(modelName) : undefined;
  if (trigger !== 'webhook') {
    if (!def) throw new UserError('Bereich fehlt oder ist unbekannt', 400, { model: 'Bitte wählen' });
    needs.add(`${def.name}.read`);
  }
  const record = hasRecord(trigger, spec);

  if (trigger === 'updated') for (const k of spec.fields) field(def!, k, 'Geänderte Felder');
  if (trigger === 'state') {
    const st = def!.fields.state;
    if (st?.type !== 'selection') throw bad(`${def!.labelPlural} haben keinen Status – anderen Auslöser wählen`);
    const keys = resolveOptions(st).map(([k]) => k);
    for (const v of [...spec.stateTo, ...spec.stateFrom]) if (!keys.includes(v)) throw bad(`Status „${v}“ gibt es in ${def!.labelPlural} nicht`);
    if (!spec.stateTo.length) throw bad('Status: nach welchem Status? Bitte mindestens einen wählen');
  }
  if (trigger === 'schedule') {
    if (!spec.schedule) throw bad('Zeitplan fehlt: wann soll die Regel laufen?');
    if (spec.mode === 'group') {
      const g = field(def!, spec.groupBy, 'Gruppieren nach');
      if (!['many2one', 'selection'].includes(g.type)) throw bad('Gruppieren nach: bitte ein Verweis- oder Auswahlfeld');
    }
    if (spec.sort) field(def!, spec.sort.replace(/^-/, ''), 'Sortieren nach');
  }
  if (trigger === 'webhook' && spec.conditions.length) throw bad('Webformular: Bedingungen gibt es hier nicht – der Schutz vor Robotern prüft das Feld „' + spec.honeypot + '“');
  if (spec.redirect && !/^https?:\/\/[^\s]+$/.test(spec.redirect)) throw bad('Weiterleitung: vollständige Adresse mit http:// oder https://');
  checkConditions(def, spec.conditions, 'Bedingungen');

  // Platzhalter der Bedingungen beziehen sich auf den Datensatz nur, wo es einen gibt (Zeitplan: nur heute/jetzt)
  const scope: Scope = { def, record, list: trigger === 'schedule' && spec.mode !== 'each', group: spec.mode === 'group' && trigger === 'schedule', input: trigger === 'webhook' };
  for (const c of spec.conditions) checkText(c.value, trigger === 'schedule' ? { ...scope, record: false, list: false, group: false } : scope, 'Bedingungen');
  if (spec.line) checkText(spec.line, { def, record: true, flat: true }, 'Zeile je Datensatz');

  spec.actions.forEach((a, i) => {
    const step = `Schritt ${i + 1} (${LABEL[a.type]}): `;
    const targetDef = (t: string): ModelDef => {
      if (t === '@neu') {
        if (!scope.created) throw bad(`${step}„angelegter Datensatz“ gibt es erst nach einem Schritt „Datensatz anlegen“`);
        return scope.created;
      }
      if (!record) throw bad(`${step}hier gibt es keinen einzelnen Datensatz – Ziel „angelegter Datensatz“ wählen oder den Zeitplan „je Datensatz“ ausführen`);
      if (!t) return def!;
      const f = field(def!, t, step + 'Ziel');
      if (f.type !== 'many2one' || !f.relation) throw bad(`${step}Ziel „${f.label}“ ist kein Verweis`);
      return getModel(f.relation)!;
    };
    const texts: string[] = [];
    switch (a.type) {
      case 'notify': {
        needs.add('notification.send');
        if (!a.roleIds.length && !a.userIds.length && !a.fields.length && !a.group) throw bad(`${step}an wen? Rollen, Benutzer oder Personen aus dem Datensatz wählen`);
        for (const k of a.fields) {
          if (!record) throw bad(`${step}Personen aus Feldern gibt es nur mit einem Datensatz`);
          const f = field(def!, k, step + 'Empfänger');
          if (!isPersonField(f)) throw bad(`${step}„${f.label}“ verweist auf keine Person`);
        }
        if (a.group && !(scope.group && isPersonField(def!.fields[spec.groupBy]))) throw bad(`${step}„die Person der Gruppe“ geht nur beim Zeitplan, gruppiert nach Mitarbeiter oder Benutzer`);
        if (a.url && !/^\/[^/]/.test(a.url.replace(/\{\{[^}]*\}\}/g, 'x'))) throw bad(`${step}Link: nur Wege innerhalb von Kraken, z. B. /m/invoice`);
        texts.push(a.title, a.text, a.url);
        break;
      }
      case 'note': {
        const t = targetDef(a.target);
        needs.add(`${t.name}.read`);
        needs.add(`note:${t.name}`);
        texts.push(a.text);
        break;
      }
      case 'mail': {
        const t = targetDef(a.target);
        needs.add(`${t.name}.read`);
        needs.add('mail.send');
        if (!a.toContact && !a.to.trim()) throw bad(`${step}an wen? Adresse eintragen oder „an den Kontakt“ wählen`);
        if (!a.pdf) a.document = null;
        if (a.document && !documentsFor(t.name).some((d) => d.id === a.document)) throw bad(`${step}diese Dokumentvorlage gibt es für ${t.labelPlural} nicht`);
        texts.push(a.to, a.subject, a.text);
        break;
      }
      case 'update': {
        const t = targetDef(a.target);
        needs.add(`${t.name}.write`);
        for (const v of a.values) writable(t, v.field, step);
        texts.push(...a.values.map((v) => v.value));
        break;
      }
      case 'create': {
        const t = getModel(a.model);
        if (!t) throw bad(`${step}Bereich „${a.model}“ unbekannt`);
        needs.add(`${t.name}.create`);
        for (const v of a.values) writable(t, v.field, step);
        texts.push(...a.values.map((v) => v.value));
        // Platzhalter der Werte: Datensatz bzw. Eingang, noch nicht der neue
        for (const x of texts) checkText(x, scope, step);
        texts.length = 0;
        scope.created = t;
        break;
      }
      case 'action': {
        const t = targetDef(a.target);
        const act = t.actions?.find((x) => x.key === a.action);
        if (!act) throw bad(`${step}Knopf „${a.action}“ gibt es in ${t.labelPlural} nicht`);
        needs.add(`${t.name}.${act.permission ?? 'write'}`);
        if (act.requires) needs.add(act.requires);
        for (const v of a.values) if (!act.input?.[v.field]) throw bad(`${step}Eingabe „${v.field}“ gibt es bei „${act.label}“ nicht`);
        texts.push(...a.values.map((v) => v.value));
        break;
      }
      case 'find': {
        const t = getModel(a.model);
        if (!t) throw bad(`${step}Bereich „${a.model}“ unbekannt`);
        needs.add(`${t.name}.read`);
        checkConditions(t, a.conditions, step + 'Bedingungen');
        if (a.sort) field(t, a.sort.replace(/^-/, ''), step + 'Sortieren nach');
        for (const c of a.conditions) checkText(c.value, scope, step);
        if (a.line) checkText(a.line, { def: t, record: true, flat: true }, step + 'Zeile je Treffer');
        scope.found = t;
        break;
      }
    }
    for (const x of texts) checkText(x, scope, step);
  });
  return { spec, needs };
}

/** Fehlende Rechte des Benutzers, mit dem die Regel läuft (lesbar) */
export function missingRights(user: UserContext, needs: Set<string>): string[] {
  if (user.permissions.has('*')) return [];
  const out: string[] = [];
  for (const n of needs) {
    if (n.startsWith('note:')) {
      const m = n.slice(5);
      if (!hasPermission(user.permissions, m, 'write') && !user.permissions.has('notes.write')) out.push(`Notizen in ${getModel(m)?.labelPlural ?? m}`);
      continue;
    }
    if (n === 'notification.send' || n === 'mail.send') {
      if (!user.permissions.has(n)) out.push(n === 'mail.send' ? 'E-Mails zu Datensätzen versenden' : 'Benachrichtigungen senden');
      continue;
    }
    const [m, act] = n.split('.');
    if (!requiresOk(user, n)) out.push(`${getModel(m)?.labelPlural ?? m}: ${{ read: 'Lesen', create: 'Anlegen', write: 'Bearbeiten', delete: 'Löschen' }[act] ?? act}`);
  }
  return out;
}

/* ───────────── Hilfen ───────────── */

interface Scope {
  def: ModelDef | undefined;
  record: boolean;
  list?: boolean;
  group?: boolean;
  input?: boolean;
  created?: ModelDef;
  /** Bereich des letzten Schritts „Datensätze suchen“ */
  found?: ModelDef;
  /** Zeile einer Liste: Felder ohne Punkt (Verweise zeigen ihren Namen) */
  flat?: boolean;
}

function bad(message: string) {
  return new UserError(message, 400, { spec: message });
}

function where(path: PropertyKey[]): string {
  const names: Record<string, string> = { actions: 'Schritt', conditions: 'Bedingung', values: 'Wert', schedule: 'Zeitplan' };
  const parts: string[] = [];
  for (let i = 0; i < path.length; i++) {
    const p = path[i];
    if (typeof p === 'number') parts.push(String(p + 1));
    else parts.push(names[String(p)] ?? String(p));
  }
  return parts.length ? `${parts.join(' ')}: ` : '';
}

function field(def: ModelDef, key: string, what: string): FieldDef {
  const f = def.fields[key];
  if (!f) throw bad(`${what}: Feld „${key}“ gibt es in ${def.labelPlural} nicht`);
  return f;
}

function writable(def: ModelDef, key: string, step: string) {
  const f = field(def, key, step);
  if (f.readonly || ['one2many', 'password', 'secret', 'signature'].includes(f.type)) throw bad(`${step}„${f.label}“ lässt sich nicht setzen`);
}

/** Schlüssel des Listenfilters einer Bedingung (zwei Bedingungen mit gleichem Schlüssel gingen ineinander auf) */
export const filterKey = (c: Condition) => (c.op === 'eq' ? c.field : ['set', 'empty'].includes(c.op) ? `${c.field}__set` : `${c.field}__${c.op}`);

/**
 * Bedingungen als Listenfilter (f.feld=…, f.feld__ne=…) – für Automatisierungen und Freigaberegeln.
 * `valueOf` liefert den Vergleichswert (bei Automatisierungen mit Platzhaltern); null = kann nicht zutreffen (Vergleich mit leerem Wert).
 */
export function conditionFilters(def: ModelDef, conds: Condition[], valueOf: (c: Condition) => unknown = (c) => c.value): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const c of conds) {
    const f = def.fields[c.field];
    const v = valueOf(c);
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

export function checkConditions(def: ModelDef | undefined, conds: Condition[], what: string) {
  const seen = new Set<string>();
  for (const c of conds) {
    if (seen.has(filterKey(c))) throw bad(`${what}: „${def?.fields[c.field]?.label ?? c.field}“ steht doppelt mit demselben Vergleich – bitte zusammenfassen (mehrere Werte durch Komma)`);
    seen.add(filterKey(c));
    if (!def) throw bad(`${what}: ohne Bereich keine Bedingungen`);
    if (c.field === 'id') continue;
    const f = field(def, c.field, what);
    if (!FILTERABLE.includes(f.type)) throw bad(`${what}: nach „${f.label}“ lässt sich nicht filtern`);
    if (['lt', 'lte', 'gt', 'gte'].includes(c.op) && !['date', 'datetime', 'int', 'money', 'decimal', 'minutes'].includes(f.type)) throw bad(`${what}: „${f.label}“ lässt sich nicht größer/kleiner vergleichen`);
    if (c.op === 'like' && !['char', 'text', 'email', 'phone', 'url', 'html', 'selection'].includes(f.type)) throw bad(`${what}: „enthält“ geht nur bei Textfeldern`);
    if (['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'like'].includes(c.op) && c.value.trim() === '' && f.type !== 'bool') throw bad(`${what}: Wert für „${f.label}“ fehlt`);
  }
}

/** Platzhalter eines Textes prüfen: nur bekannte Namen, damit Tippfehler beim Speichern auffallen */
export function checkText(text: string, scope: Scope, step: string) {
  for (const p of placeholders(text)) {
    const [head, ...rest] = p.path.split('.');
    const fail = (why: string) => {
      throw bad(`${step}Platzhalter {{${p.path}}}: ${why}`);
    };
    if (/^heute([+-]\d+)?$/.test(p.path) || p.path === 'jetzt') continue;
    if (head === 'eingang') {
      if (!scope.input) fail('nur beim Webformular');
      if (rest.length !== 1 || !/^[\w-]{1,60}$/.test(rest[0])) fail('Feld des Formulars, z. B. {{eingang.email}}');
      continue;
    }
    if (head === 'neu') {
      if (!scope.created) fail('erst nach einem Schritt „Datensatz anlegen“');
      if (rest.length !== 1 || !(scope.created!.fields[rest[0]] || rest[0] === 'id')) fail(`Feld gibt es in ${scope.created!.labelPlural} nicht`);
      continue;
    }
    if (head === 'gefunden') {
      if (!scope.found) fail('erst nach einem Schritt „Datensätze suchen“');
      const k = rest.join('.');
      if (!['anzahl', 'liste', 'id'].includes(k) && !(rest.length === 1 && scope.found!.fields[k])) fail(`{{gefunden.anzahl}}, {{gefunden.liste}} oder ein Feld des ersten Treffers aus ${scope.found!.labelPlural}`);
      continue;
    }
    if (['anzahl', 'liste'].includes(p.path)) {
      if (!scope.list) fail('nur beim Zeitplan „Zusammenfassung“ oder „gruppiert“');
      continue;
    }
    if (p.path === 'gruppe' || p.path === 'gruppe.id') {
      if (!scope.group) fail('nur beim Zeitplan „gruppiert“');
      continue;
    }
    if (p.path === 'link') {
      if (!scope.record) fail('nur mit einem Datensatz');
      continue;
    }
    if (!scope.record || !scope.def) fail('hier gibt es keinen Datensatz');
    if (head === 'id' && !rest.length) continue;
    const f = scope.def!.fields[head];
    if (!f) fail(`Feld gibt es in ${scope.def!.labelPlural} nicht`);
    if (rest.length) {
      if (scope.flat) fail('in einer Zeile je Datensatz nur Felder ohne Punkt – ein Verweis zeigt seinen Namen');
      if (f!.type !== 'many2one' || rest.length > 1) fail('Punkt nur nach einem Verweis, z. B. {{partnerId.email}}');
      const rel = getModel(f!.relation!);
      if (!rel || !(rel.fields[rest[0]] || rest[0] === 'id')) fail(`Feld „${rest[0]}“ gibt es in ${rel?.labelPlural ?? f!.relation} nicht`);
    }
  }
}
