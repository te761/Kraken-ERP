/**
 * Automatisierungen (wie „Automatisierte Aktionen“ in Odoo Studio): Regeln „wenn … dann …“ ohne Code, eingerichtet unter
 * Einstellungen. Aufbau der Regel siehe automation/spec.ts, Ausführung automation/engine.ts.
 *
 * Sicherheit: Eine Regel handelt mit den Rechten ihres Benutzers („Ausführen als“). Wer kein Administrator ist und Auslöser,
 * Bereich oder Regel ändert, wird selbst dieser Benutzer – niemand bekommt so mehr Rechte, als er hat. Ein- und Ausschalten,
 * Name und Beschreibung lassen den Benutzer stehen. Webformulare (öffentliche Adresse) richten nur Administratoren ein.
 * Beim Speichern prüft Kraken Felder, Platzhalter und die Rechte des Benutzers für jeden Schritt.
 */
import { automationRuns, automations } from '../db/schema';
import { defineModel, type HookContext, type Options } from '../core/model';
import { allModels, getModel } from '../core/registry';
import { UserError } from '../core/errors';
import { loadUserContext } from '../auth/auth';
import { checkSpec, missingRights, TRIGGERS, type Trigger } from '../automation/spec';
import { nextRun } from '../automation/schedule';
import { hasEvents } from '../automation/eventModels';

const areas = (): Options =>
  allModels()
    .filter((m) => !['automation', 'automation_run'].includes(m.name))
    .map((m) => [m.name, m.labelPlural === m.app ? m.labelPlural : `${m.labelPlural} (${m.app})`] as [string, string])
    .sort((a, b) => a[1].localeCompare(b[1], 'de'));

const RULE_KEYS = ['trigger', 'model', 'spec', 'hookPath'];
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export const automationModel = defineModel({
  name: 'automation',
  label: 'Automatisierung',
  labelPlural: 'Automatisierungen',
  app: 'Einstellungen',
  icon: 'zap',
  table: automations,
  displayField: 'name',
  order: 'sequence',
  groups: [
    { key: 'main', label: 'Regel' },
    { key: 'rule', label: 'Wann und was' },
    { key: 'run', label: 'Ausführung' },
    { key: 'log', label: 'Protokoll' },
  ],
  fields: {
    name: { label: 'Name', type: 'char', required: true, maxLength: 200, list: true, search: true, group: 'main' },
    enabled: {
      label: 'Eingeschaltet',
      type: 'bool',
      list: true,
      group: 'main',
      help: 'Aus = gespeichert, aber ohne Wirkung. Zum Ausprobieren erst „An einem Datensatz ausführen“ bzw. „Jetzt ausführen“.',
    },
    trigger: { label: 'Auslöser', type: 'selection', required: true, list: true, options: TRIGGERS, group: 'main' },
    model: {
      label: 'Bereich',
      type: 'selection',
      list: true,
      options: areas,
      group: 'main',
      showIf: { trigger: ['created', 'updated', 'state', 'schedule'] },
      help: 'Wo die Regel greift, z. B. Rechnungen',
    },
    description: { label: 'Beschreibung', type: 'text', group: 'main', help: 'Wozu die Regel da ist – für die Kolleginnen und Kollegen' },
    hookPath: {
      label: 'Adresse des Formulars',
      type: 'char',
      maxLength: 60,
      group: 'main',
      showIf: { trigger: 'webhook' },
      help: 'Das Formular auf der Webseite sendet an https://<Kraken>/api/hooks/<Adresse>, z. B. „kontakt“ (Kleinbuchstaben, Ziffern, Bindestrich)',
    },
    spec: { label: 'Regel', type: 'json', widget: 'automation', group: 'rule' },
    runAsId: {
      label: 'Ausführen als',
      type: 'many2one',
      relation: 'user',
      group: 'run',
      help: 'Die Regel handelt mit den Rechten dieses Benutzers; im Verlauf steht „Automatisierung …“. Wer die Regel ändert, wird es selbst (außer Administratoren).',
    },
    nextRunAt: { label: 'Nächster Lauf', type: 'datetime', readonly: true, group: 'run', showIf: { trigger: 'schedule' } },
    lastRunAt: { label: 'Letzter Lauf', type: 'datetime', readonly: true, list: true, group: 'run' },
    runCount: { label: 'Läufe', type: 'int', readonly: true, group: 'run' },
    lastError: { label: 'Letzter Fehler', type: 'text', readonly: true, group: 'run' },
    sequence: { label: 'Reihenfolge', type: 'int', group: 'run', help: 'Mehrere Regeln zum selben Ereignis laufen in dieser Reihenfolge' },
    runIds: { label: 'Läufe', type: 'one2many', relation: 'automation_run', inverse: 'automationId', group: 'log', readonly: true },
  },
  hooks: {
    async beforeCreate(data, ctx) {
      if (!ctx.user.permissions.has('*') || !data.runAsId) data.runAsId = ctx.user.id;
      await check(data, {}, data, ctx, true);
    },
    async beforeWrite(data, old, ctx) {
      const admin = ctx.user.permissions.has('*');
      const merged = { ...old, ...data };
      if (!admin && (old.trigger === 'webhook' || merged.trigger === 'webhook')) {
        throw new UserError('Webformulare richten nur Administratoren ein', 403, { trigger: 'Nur Administratoren' });
      }
      if ('runAsId' in data && !data.runAsId) data.runAsId = ctx.user.id;
      const ruleChanged = RULE_KEYS.some((k) => k in data && !same(data[k], old[k]));
      if (!admin) {
        if ('runAsId' in data && data.runAsId !== old.runAsId && data.runAsId !== ctx.user.id) {
          throw new UserError('Einen anderen Benutzer tragen nur Administratoren ein', 403, { runAsId: 'Nur Administratoren' });
        }
        if (ruleChanged) data.runAsId = ctx.user.id;
      }
      merged.runAsId = data.runAsId ?? old.runAsId;
      // nur Ausschalten, Umbenennen, Beschreibung: keine Prüfung (eine kaputte Regel muss sich abschalten lassen)
      const enabling = data.enabled === true && !old.enabled;
      if (ruleChanged || enabling || ('runAsId' in data && data.runAsId !== old.runAsId)) await check(merged, old, data, ctx, ruleChanged || enabling);
    },
  },
});

/** Regel prüfen, bereinigte Regel und nächsten Lauf eintragen */
async function check(m: Record<string, unknown>, old: Record<string, unknown>, data: Record<string, unknown>, ctx: HookContext, reschedule: boolean) {
  const trigger = String(m.trigger) as Trigger;
  if (!TRIGGERS.some(([k]) => k === trigger)) throw new UserError('Auslöser unbekannt', 400, { trigger: 'Bitte wählen' });
  if (trigger === 'webhook') {
    if (!ctx.user.permissions.has('*')) throw new UserError('Webformulare richten nur Administratoren ein', 403, { trigger: 'Nur Administratoren' });
    const path = String(m.hookPath ?? '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(path)) throw new UserError('Adresse: Kleinbuchstaben, Ziffern und Bindestrich, z. B. „kontakt“', 400, { hookPath: 'z. B. kontakt' });
    data.hookPath = path;
    data.model = null;
  } else {
    if (m.hookPath) data.hookPath = null;
    const def = m.model ? getModel(String(m.model)) : undefined;
    if (!def) throw new UserError('Bereich fehlt', 400, { model: 'Bitte wählen' });
    if (trigger !== 'schedule' && !hasEvents(def.name)) {
      throw new UserError(`${def.labelPlural} melden keine Änderungen – hier geht nur der Auslöser „Zeitplan“`, 400, { trigger: 'Zeitplan wählen' });
    }
  }
  const { spec, needs } = checkSpec(trigger, trigger === 'webhook' ? null : String(m.model), m.spec);
  data.spec = spec;

  const runAs = await loadUserContext(Number(m.runAsId));
  if (!runAs) throw new UserError('Der Benutzer, mit dem die Regel läuft, ist nicht aktiv', 400, { runAsId: 'Nicht aktiv' });
  const missing = missingRights(runAs, needs);
  if (missing.length) {
    const msg = `${runAs.id === ctx.user.id ? 'Ihnen' : runAs.name} fehlen Rechte für diese Regel: ${missing.join(', ')}`;
    throw new UserError(msg, 403, { runAsId: msg });
  }

  if (trigger === 'schedule') {
    if (reschedule || !old.nextRunAt || !same(spec.schedule, (old.spec as { schedule?: unknown } | undefined)?.schedule)) data.nextRunAt = nextRun(spec.schedule!, new Date());
  } else if (old.nextRunAt !== null && old.nextRunAt !== undefined) data.nextRunAt = null;
}

export const automationRunModel = defineModel({
  name: 'automation_run',
  label: 'Lauf einer Automatisierung',
  labelPlural: 'Läufe der Automatisierungen',
  app: 'Einstellungen',
  icon: 'zap',
  table: automationRuns,
  displayField: 'recordName',
  order: '-at',
  hideInMenu: true,
  fields: {
    automationId: { label: 'Automatisierung', type: 'many2one', relation: 'automation', readonly: true, list: true },
    at: { label: 'Zeitpunkt', type: 'datetime', readonly: true, list: true },
    cause: {
      label: 'Anlass',
      type: 'selection',
      readonly: true,
      list: true,
      options: [
        ['event', 'Änderung'],
        ['schedule', 'Zeitplan'],
        ['webhook', 'Webformular'],
        ['manual', 'von Hand'],
      ],
    },
    outcome: {
      label: 'Ergebnis',
      type: 'selection',
      readonly: true,
      list: true,
      options: [
        ['done', 'ausgeführt'],
        ['skipped', 'nichts zu tun'],
        ['failed', 'Fehler'],
      ],
    },
    recordName: { label: 'Datensatz', type: 'char', readonly: true, list: true, search: true },
    model: { label: 'Bereich', type: 'selection', readonly: true, options: areas },
    recordId: { label: 'Nr. des Datensatzes', type: 'int', readonly: true },
    message: { label: 'Meldung', type: 'text', readonly: true, list: true },
    ms: { label: 'Dauer (ms)', type: 'int', readonly: true },
    ok: { label: 'Erfolgreich', type: 'bool', readonly: true, hidden: true },
  },
});
