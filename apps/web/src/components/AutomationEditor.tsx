/**
 * Regel einer Automatisierung bearbeiten (Einstellungen › Automatisierungen) – ohne Code, wie in Odoo Studio:
 * wann (je nach Auslöser), unter welchen Bedingungen, dann welche Schritte. Platzhalter wie {{name}} oder {{heute+7}}
 * lassen sich aus Listen einfügen. Darunter: von Hand ausführen und das Ergebnis sehen.
 * Die Prüfung macht der Server beim Speichern (automation/spec.ts) – Fehler erscheinen oben im Editor.
 */
import { NumberInput } from './NumberInput';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useId, useState } from 'react';
import { api, FieldMeta, ModelMeta } from '../api';
import { useMeta } from '../session';
import { Combobox } from './Fields';

/* ───────────── Aufbau (wie automation/spec.ts) ───────────── */

export interface Cond {
  field: string;
  op: string;
  value: string;
}
interface FV {
  field: string;
  value: string;
}
type Act =
  | { type: 'notify'; roleIds: number[]; userIds: number[]; fields: string[]; group: boolean; deputy: boolean; title: string; text: string; url: string }
  | { type: 'note'; target: string; text: string }
  | { type: 'mail'; target: string; toContact: boolean; to: string; subject: string; text: string; pdf: boolean; document?: number | null }
  | { type: 'update'; target: string; values: FV[] }
  | { type: 'create'; model: string; values: FV[] }
  | { type: 'action'; target: string; action: string; values: FV[] }
  | { type: 'find'; model: string; conditions: Cond[]; sort: string; limit: number; line: string; stopIfNone: boolean };
type ActType = Act['type'];

interface Schedule {
  every: 'hour' | 'day' | 'workday' | 'week' | 'month';
  time: string;
  weekday: number;
  day: number;
}

export interface AutomationSpec {
  fields: string[];
  stateTo: string[];
  stateFrom: string[];
  schedule?: Schedule;
  mode: 'each' | 'summary' | 'group';
  groupBy: string;
  once: boolean;
  sort: string;
  limit: number;
  line: string;
  honeypot: string;
  redirect: string;
  conditions: Cond[];
  actions: Act[];
}

interface Info {
  eventModels: string[];
  roles: { id: number; name: string }[];
  hookBase: string;
  maxDepth: number;
  admin: boolean;
}

const EMPTY: AutomationSpec = {
  fields: [],
  stateTo: [],
  stateFrom: [],
  mode: 'each',
  groupBy: '',
  once: false,
  sort: '',
  limit: 200,
  line: '',
  honeypot: 'website',
  redirect: '',
  conditions: [],
  actions: [],
};

const ACTIONS: [ActType, string, string][] = [
  ['notify', 'Benachrichtigen', 'Nachricht in Kraken (und je nach Einstellung per E-Mail) an Rollen, Benutzer oder Personen aus dem Datensatz'],
  ['note', 'Notiz schreiben', 'Notiz im Verlauf des Datensatzes'],
  ['mail', 'E-Mail senden', 'E-Mail zum Datensatz, z. B. an den Kontakt – auf Wunsch mit PDF'],
  ['update', 'Felder setzen', 'Werte am Datensatz oder an einem verknüpften Datensatz ändern'],
  ['create', 'Datensatz anlegen', 'z. B. eine Aufgabe, ein Ticket oder einen Lead'],
  ['action', 'Knopf ausführen', 'einen Knopf des Datensatzes drücken, z. B. „Bestätigen“'],
  ['find', 'Datensätze suchen', 'andere Datensätze suchen – für {{gefunden.anzahl}}, {{gefunden.liste}} oder den ersten Treffer'],
];

const blank = (t: ActType): Act => {
  switch (t) {
    case 'notify':
      return { type: t, roleIds: [], userIds: [], fields: [], group: false, deputy: false, title: '', text: '', url: '' };
    case 'note':
      return { type: t, target: '', text: '' };
    case 'mail':
      return { type: t, target: '', toContact: true, to: '', subject: '', text: '', pdf: false };
    case 'update':
      return { type: t, target: '', values: [{ field: '', value: '' }] };
    case 'create':
      return { type: t, model: '', values: [{ field: '', value: '' }] };
    case 'action':
      return { type: t, target: '', action: '', values: [] };
    case 'find':
      return { type: t, model: '', conditions: [], sort: '', limit: 100, line: '', stopIfNone: true };
  }
};

const FILTERABLE = ['char', 'text', 'email', 'phone', 'url', 'int', 'money', 'decimal', 'minutes', 'bool', 'date', 'datetime', 'selection', 'multiselect', 'many2one', 'html'];
const TEXTISH = ['char', 'text', 'email', 'phone', 'url', 'html'];
const ORDERED = ['int', 'money', 'decimal', 'minutes', 'date', 'datetime'];
const NOT_WRITABLE = ['one2many', 'password', 'secret', 'signature', 'json'];

function opsFor(f: FieldMeta | undefined): [string, string][] {
  if (!f) return [['eq', 'ist']];
  const dates = ['date', 'datetime'].includes(f.type);
  const ordered: [string, string][] = dates
    ? [['lt', 'vor'], ['lte', 'bis'], ['gt', 'nach'], ['gte', 'ab']]
    : [['lt', 'kleiner als'], ['lte', 'höchstens'], ['gt', 'größer als'], ['gte', 'mindestens']];
  const base: [string, string][] = [['eq', 'ist'], ['ne', 'ist nicht']];
  if (f.type === 'bool') return base;
  return [...base, ...(ORDERED.includes(f.type) ? ordered : []), ...(TEXTISH.includes(f.type) ? ([['like', 'enthält']] as [string, string][]) : []), ['set', 'ist gesetzt'], ['empty', 'ist leer']];
}

const hasRecord = (trigger: string, spec: AutomationSpec) => ['created', 'updated', 'state'].includes(trigger) || (trigger === 'schedule' && spec.mode === 'each');
const isPerson = (f: FieldMeta) => ['many2one', 'many2many'].includes(f.type) && ['user', 'employee'].includes(f.relation ?? '');
const writable = (f: FieldMeta) => !f.readonly && !f.hidden && !NOT_WRITABLE.includes(f.type);

/* ───────────── Editor ───────────── */

export function AutomationEditor(props: {
  record: Record<string, unknown>;
  value: Partial<AutomationSpec> | undefined;
  readOnly: boolean;
  /** ungespeicherte Änderungen: Ausführen erst nach dem Speichern */
  dirty: boolean;
  error?: string;
  onChange: (v: AutomationSpec) => void;
}) {
  const spec: AutomationSpec = { ...EMPTY, ...(props.value ?? {}) };
  const trigger = String(props.record.trigger ?? '');
  const { data: models = [] } = useMeta();
  const { data: info } = useQuery({ queryKey: ['automation-info'], queryFn: () => api<Info>('/automations/info'), staleTime: 60_000 });
  const model = models.find((m) => m.name === props.record.model);
  const set = (patch: Partial<AutomationSpec>) => props.onChange({ ...spec, ...patch });

  if (!trigger) return <p className="muted">Zuerst den Auslöser wählen.</p>;
  if (trigger !== 'webhook' && !model) return <p className="muted">Zuerst den Bereich wählen.</p>;
  if (trigger !== 'schedule' && trigger !== 'webhook' && info && model && !info.eventModels.includes(model.name)) {
    return <p className="banner error">{model.labelPlural} melden keine Änderungen – bitte den Auslöser „Zeitplan“ wählen.</p>;
  }

  const ctx: Ctx = { models, model, trigger, spec, info, hookPath: String(props.record.hookPath ?? '') };
  const summary = describe(ctx);

  if (props.readOnly) {
    return (
      <div className="au">
        <p className="au-summary">{summary}</p>
        {!!props.record.id && <TestRun id={Number(props.record.id)} trigger={trigger} model={model} dirty={props.dirty} />}
      </div>
    );
  }

  return (
    <div className="au">
      {props.error && (
        <p className="banner error" role="alert">
          {props.error}
        </p>
      )}
      <p className="au-summary">{summary}</p>

      <section className="au-block">
        <h3>Wann</h3>
        <When ctx={ctx} set={set} />
      </section>

      {trigger !== 'webhook' && model && (
        <section className="au-block">
          <h3>Bedingungen</h3>
          <p className="field-help">
            {trigger === 'schedule' ? 'Welche Datensätze? ' : 'Nur ausführen, wenn … '}
            Alle Bedingungen müssen zutreffen. Ohne Bedingung: {trigger === 'schedule' ? 'alle (nicht archivierten).' : 'immer.'}
          </p>
          <Conditions ctx={ctx} upTo={0} model={model} conds={spec.conditions} onChange={(conditions) => set({ conditions })} />
        </section>
      )}

      <section className="au-block">
        <h3>Dann</h3>
        <ol className="au-steps">
          {spec.actions.map((a, i) => (
            <Step
              key={i}
              ctx={ctx}
              index={i}
              action={a}
              onChange={(next) => set({ actions: spec.actions.map((x, j) => (j === i ? next : x)) })}
              onMove={(d) => {
                const list = [...spec.actions];
                const j = i + d;
                if (j < 0 || j >= list.length) return;
                [list[i], list[j]] = [list[j], list[i]];
                set({ actions: list });
              }}
              onRemove={() => set({ actions: spec.actions.filter((_, j) => j !== i) })}
            />
          ))}
        </ol>
        <AddStep onAdd={(t) => set({ actions: [...spec.actions, blank(t)] })} />
      </section>

      {!!props.record.id && <TestRun id={Number(props.record.id)} trigger={trigger} model={model} dirty={props.dirty} />}
    </div>
  );
}

interface Ctx {
  models: ModelMeta[];
  model?: ModelMeta;
  trigger: string;
  spec: AutomationSpec;
  info?: Info;
  hookPath?: string;
}

/* ───────────── Wann ───────────── */

const EVERY: [Schedule['every'], string][] = [
  ['hour', 'stündlich'],
  ['day', 'täglich'],
  ['workday', 'werktags (Mo–Fr)'],
  ['week', 'wöchentlich'],
  ['month', 'monatlich'],
];
const WEEKDAYS = ['Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag', 'Sonntag'];

function When({ ctx, set }: { ctx: Ctx; set: (p: Partial<AutomationSpec>) => void }) {
  const { trigger, spec, model, info } = ctx;
  const id = useId();
  if (trigger === 'created')
    return <p className="muted">Sobald ein Datensatz in „{model?.labelPlural}“ angelegt wird – auch über die API, ein Webformular oder eine andere Regel.</p>;
  if (trigger === 'updated') {
    const fields = (model?.fields ?? []).filter((f) => !f.hidden && f.type !== 'one2many' && f.type !== 'json');
    return (
      <div className="au-grid">
        <label className="au-wide">
          Nur wenn sich eines dieser Felder ändert (leer = bei jeder Änderung)
          <Chips options={fields.map((f) => [f.key, f.label])} value={spec.fields} onChange={(v) => set({ fields: v })} add="+ Feld" />
        </label>
      </div>
    );
  }
  if (trigger === 'state') {
    const st = model?.fields.find((f) => f.key === 'state');
    if (!st?.options) return <p className="banner error">{model?.labelPlural} haben keinen Status – bitte einen anderen Auslöser wählen.</p>;
    return (
      <div className="au-grid">
        <label>
          Wechselt nach
          <Chips options={st.options} value={spec.stateTo} onChange={(v) => set({ stateTo: v })} add="+ Status" />
        </label>
        <label>
          von (optional)
          <Chips options={st.options} value={spec.stateFrom} onChange={(v) => set({ stateFrom: v })} add="+ Status" />
        </label>
      </div>
    );
  }
  if (trigger === 'schedule') {
    const s: Schedule = { every: 'workday', time: '07:00', weekday: 1, day: 1, ...(spec.schedule ?? {}) };
    const setS = (p: Partial<Schedule>) => set({ schedule: { ...s, ...p } });
    const groupable = (model?.fields ?? []).filter((f) => ['many2one', 'selection'].includes(f.type) && !f.hidden);
    const sortable = (model?.fields ?? []).filter((f) => FILTERABLE.includes(f.type) && f.type !== 'html' && !f.hidden);
    const desc = spec.sort.startsWith('-');
    return (
      <div className="au-grid">
        <label>
          Wie oft
          <select value={s.every} onChange={(e) => setS({ every: e.target.value as Schedule['every'] })}>
            {EVERY.map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </select>
        </label>
        <label>
          {s.every === 'hour' ? 'zur Minute (Uhrzeit)' : 'Uhrzeit'}
          <input type="time" value={s.time} onChange={(e) => setS({ time: e.target.value })} />
        </label>
        {s.every === 'week' && (
          <label>
            Wochentag
            <select value={s.weekday} onChange={(e) => setS({ weekday: Number(e.target.value) })}>
              {WEEKDAYS.map((d, i) => (
                <option key={d} value={i + 1}>
                  {d}
                </option>
              ))}
            </select>
          </label>
        )}
        {s.every === 'month' && (
          <label>
            Tag im Monat
            <input type="number" min={1} max={31} value={s.day} onChange={(e) => setS({ day: Number(e.target.value) || 1 })} />
          </label>
        )}
        <fieldset className="au-wide au-mode">
          <legend>Ausführen</legend>
          {(
            [
              ['each', 'je Datensatz', 'die Schritte für jeden passenden Datensatz einzeln'],
              ['summary', 'als Zusammenfassung', 'einmal mit allen passenden Datensätzen – {{anzahl}} und {{liste}}'],
              ['group', 'gruppiert', 'einmal je Wert eines Feldes, z. B. je Mitarbeiter seine Liste – {{gruppe}}, {{anzahl}}, {{liste}}'],
            ] as const
          ).map(([k, l, h]) => (
            <label key={k} className="au-radio">
              <input type="radio" name={`${id}-mode`} checked={spec.mode === k} onChange={() => set({ mode: k })} />
              <span>
                <b>{l}</b> <span className="muted">– {h}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {spec.mode === 'group' && (
          <label>
            Gruppieren nach
            <select value={spec.groupBy} onChange={(e) => set({ groupBy: e.target.value })}>
              <option value="">– bitte wählen –</option>
              {groupable.map((f) => (
                <option key={f.key} value={f.key}>
                  {f.label}
                </option>
              ))}
            </select>
          </label>
        )}
        {spec.mode === 'each' && (
          <label className="au-check">
            <input type="checkbox" checked={spec.once} onChange={(e) => set({ once: e.target.checked })} />
            nur einmal je Datensatz (z. B. eine Erinnerung)
          </label>
        )}
        <label>
          Sortieren nach
          <span className="au-inline">
            <select value={spec.sort.replace(/^-/, '')} onChange={(e) => set({ sort: e.target.value ? (desc ? '-' : '') + e.target.value : '' })}>
              <option value="">Standard</option>
              {sortable.map((f) => (
                <option key={f.key} value={f.key}>
                  {f.label}
                </option>
              ))}
            </select>
            {spec.sort && (
              <select aria-label="Richtung" value={desc ? 'desc' : 'asc'} onChange={(e) => set({ sort: (e.target.value === 'desc' ? '-' : '') + spec.sort.replace(/^-/, '') })}>
                <option value="asc">aufsteigend</option>
                <option value="desc">absteigend</option>
              </select>
            )}
          </span>
        </label>
        <label>
          höchstens
          <input type="number" min={1} max={1000} value={spec.limit} onChange={(e) => set({ limit: Math.max(1, Math.min(1000, Number(e.target.value) || 1)) })} />
        </label>
        {spec.mode !== 'each' && model && (
          <label className="au-wide">
            Zeile je Datensatz in {'{{liste}}'} (leer = Name)
            <TextWithPlaceholders value={spec.line} onChange={(line) => set({ line })} groups={recordGroups(ctx.models, model, false)} placeholder="z. B. {{name}} – fällig {{deadline}}" />
          </label>
        )}
      </div>
    );
  }
  // Webformular
  const path = ctx.hookPath || 'adresse';
  return (
    <div className="au-grid">
      <p className="au-wide">
        Das Formular auf der Webseite sendet an <code>{info?.hookBase ?? '/api/hooks/'}&lt;Adresse&gt;</code> (Feld „Adresse des Formulars“ oben). Die Felder des
        Formulars stehen als {'{{eingang.feldname}}'} bereit, z. B. {'{{eingang.email}}'}.
      </p>
      <label>
        Schutz vor Robotern: Feld, das leer bleiben muss
        <input value={spec.honeypot} onChange={(e) => set({ honeypot: e.target.value })} placeholder="website" />
      </label>
      <label>
        Nach dem Absenden weiterleiten zu (optional)
        <input value={spec.redirect} onChange={(e) => set({ redirect: e.target.value })} placeholder="https://www.example.de/danke" />
      </label>
      <details className="au-wide">
        <summary>Beispiel für die Webseite</summary>
        <pre className="au-code">{sampleForm(`${info?.hookBase ?? '/api/hooks/'}${path}`, spec, ctx.models)}</pre>
        <p className="field-help">Ohne Weiterleitung antwortet Kraken mit JSON: {'{ "ok": true, "nummer": … }'} bzw. {'{ "ok": false, "fehler": "…" }'}.</p>
      </details>
    </div>
  );
}

/* ───────────── Bedingungen ───────────── */

/** Bedingungen bearbeiten; ohne `ctx` ohne Platzhalter (z. B. Freigaberegeln: feste Werte) */
export function Conditions(props: { ctx?: Ctx; upTo?: number; model: ModelMeta; conds: Cond[]; onChange: (c: Cond[]) => void }) {
  const fields = props.model.fields.filter((f) => FILTERABLE.includes(f.type) && !f.hidden);
  const setAt = (i: number, patch: Partial<Cond>) => props.onChange(props.conds.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  return (
    <div className="au-rows">
      {props.conds.map((c, i) => {
        const f = fields.find((x) => x.key === c.field);
        const ops = opsFor(f);
        return (
          <div key={i} className="au-row">
            <select aria-label="Feld" value={c.field} onChange={(e) => setAt(i, { field: e.target.value, op: 'eq', value: '' })}>
              <option value="">– Feld –</option>
              {fields.map((x) => (
                <option key={x.key} value={x.key}>
                  {x.label}
                </option>
              ))}
            </select>
            <select aria-label="Vergleich" value={c.op} onChange={(e) => setAt(i, { op: e.target.value })}>
              {ops.map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>
            {!['set', 'empty'].includes(c.op) && f && <ValueInput field={f} value={c.value} onChange={(value) => setAt(i, { value })} suggest={props.ctx ? valueSuggestions(props.ctx, f, props.upTo ?? 0, true) : []} multi={['eq', 'ne'].includes(c.op)} />}
            <button type="button" className="btn small" aria-label="Bedingung entfernen" onClick={() => props.onChange(props.conds.filter((_, j) => j !== i))}>
              ×
            </button>
          </div>
        );
      })}
      <button type="button" className="btn small" onClick={() => props.onChange([...props.conds, { field: '', op: 'eq', value: '' }])}>
        + Bedingung
      </button>
    </div>
  );
}

/** Wert eines Feldes: Auswahl, ja/nein, Verweis oder Text – dazu „Wert aus …“ (Platzhalter) */
function ValueInput(props: { field: FieldMeta; value: string; onChange: (v: string) => void; suggest: Group[]; multi?: boolean }) {
  const { field: f, value } = props;
  const placeholder = value.includes('{{');
  const orPlaceholder = props.suggest.some((g) => g.items.length) ? ' oder Platzhalter' : '';
  let input: ReactNode;
  // Platzhalter zeigt das Zahlenfeld unverändert
  if (f.type === 'money' || f.type === 'decimal') input = <NumberInput inputMode="text" value={value} minDigits={0} onChange={props.onChange} />;
  else if (placeholder) input = <input value={value} onChange={(e) => props.onChange(e.target.value)} />;
  else if ((f.type === 'selection' || f.type === 'multiselect') && f.options) {
    input = props.multi || f.type === 'multiselect' ? (
      <Chips options={f.options} value={value ? value.split(',') : []} onChange={(v) => props.onChange(v.join(','))} add="+ Wert" />
    ) : (
      <select value={value} onChange={(e) => props.onChange(e.target.value)}>
        <option value="">–</option>
        {f.options.map(([k, l]) => (
          <option key={k} value={k}>
            {l}
          </option>
        ))}
      </select>
    );
  } else if (f.type === 'bool') {
    input = (
      <select value={value === 'true' ? 'true' : 'false'} onChange={(e) => props.onChange(e.target.value)}>
        <option value="true">ja</option>
        <option value="false">nein</option>
      </select>
    );
  } else if (f.type === 'many2one' && f.relation) input = <RecordPick relation={f.relation} value={value} onChange={props.onChange} />;
  else
    input = (
      <input
        value={value}
        onChange={(e) => props.onChange(e.target.value)}
        placeholder={f.type === 'date' ? `JJJJ-MM-TT${orPlaceholder}` : f.type === 'datetime' ? `JJJJ-MM-TTThh:mm${orPlaceholder}` : ''}
      />
    );
  return (
    <span className="au-value">
      {input}
      <PlaceholderSelect groups={props.suggest} label="Wert aus …" onPick={(p) => props.onChange(p)} />
    </span>
  );
}

/** Datensatz wählen (Nummer als Wert) */
function RecordPick(props: { relation: string; value: string; onChange: (v: string) => void }) {
  const id = useId();
  const { data: models = [] } = useMeta();
  const target = models.find((m) => m.name === props.relation);
  const num = /^\d+$/.test(props.value) ? Number(props.value) : null;
  const { data: rec } = useQuery({
    queryKey: ['record', props.relation, num],
    queryFn: () => api<Record<string, unknown>>(`/models/${props.relation}/${num}`),
    enabled: !!num && !!target,
  });
  if (!target) return <input value={props.value} onChange={(e) => props.onChange(e.target.value)} placeholder="Nummer" />;
  return (
    <Combobox
      id={id}
      relation={props.relation}
      displayField={target.displayField}
      text={num ? String(rec?.[target.displayField] ?? `#${num}`) : ''}
      onPick={(rid) => props.onChange(String(rid))}
      onClear={props.value ? () => props.onChange('') : undefined}
    />
  );
}

/* ───────────── Schritte ───────────── */

function AddStep({ onAdd }: { onAdd: (t: ActType) => void }) {
  return (
    <div className="au-add">
      {ACTIONS.map(([t, l, h]) => (
        <button key={t} type="button" className="btn small" title={h} onClick={() => onAdd(t)}>
          + {l}
        </button>
      ))}
    </div>
  );
}

function Step(props: { ctx: Ctx; index: number; action: Act; onChange: (a: Act) => void; onMove: (d: number) => void; onRemove: () => void }) {
  const { ctx, index: i, action: a } = props;
  const patch = (p: Partial<Act>) => props.onChange({ ...a, ...p } as Act);
  const label = ACTIONS.find(([t]) => t === a.type)?.[1];
  const groups = placeholderGroups(ctx, i);
  return (
    <li className="au-step">
      <div className="au-step-head">
        <b>
          {i + 1}. {label}
        </b>
        <span className="fb-tools">
          <button type="button" className="btn small" aria-label="Schritt nach oben" onClick={() => props.onMove(-1)}>
            ↑
          </button>
          <button type="button" className="btn small" aria-label="Schritt nach unten" onClick={() => props.onMove(1)}>
            ↓
          </button>
          <button type="button" className="btn small danger" onClick={props.onRemove}>
            Entfernen
          </button>
        </span>
      </div>
      <StepBody ctx={ctx} index={i} action={a} patch={patch} groups={groups} />
    </li>
  );
}

function StepBody({ ctx, index, action: a, patch, groups }: { ctx: Ctx; index: number; action: Act; patch: (p: Partial<Act>) => void; groups: Group[] }) {
  const record = hasRecord(ctx.trigger, ctx.spec);
  switch (a.type) {
    case 'notify': {
      const persons = record ? (ctx.model?.fields ?? []).filter(isPerson) : [];
      const groupPerson = ctx.trigger === 'schedule' && ctx.spec.mode === 'group' && !!ctx.model?.fields.find((f) => f.key === ctx.spec.groupBy && isPerson(f));
      return (
        <div className="au-grid">
          <label>
            an Rollen
            <Chips options={(ctx.info?.roles ?? []).map((r) => [String(r.id), r.name])} value={a.roleIds.map(String)} onChange={(v) => patch({ roleIds: v.map(Number) })} add="+ Rolle" />
          </label>
          <label>
            an Benutzer
            <UserChips value={a.userIds} onChange={(userIds) => patch({ userIds })} />
          </label>
          {persons.length > 0 && (
            <label>
              an Personen aus dem Datensatz
              <Chips options={persons.map((f) => [f.key, f.label])} value={a.fields} onChange={(fields) => patch({ fields })} add="+ Feld" />
            </label>
          )}
          {groupPerson && (
            <label className="au-check">
              <input type="checkbox" checked={a.group} onChange={(e) => patch({ group: e.target.checked })} />
              an die Person der Gruppe
            </label>
          )}
          <label className="au-check">
            <input type="checkbox" checked={a.deputy} onChange={(e) => patch({ deputy: e.target.checked })} />
            bei Abwesenheit auch an die Vertretung
          </label>
          <label className="au-wide">
            Betreff
            <TextWithPlaceholders value={a.title} onChange={(title) => patch({ title })} groups={groups} />
          </label>
          <label className="au-wide">
            Text
            <TextWithPlaceholders multiline value={a.text} onChange={(text) => patch({ text })} groups={groups} />
          </label>
          <label className="au-wide">
            Link (optional, leer = {record ? 'der Datensatz' : 'die Liste'})
            <TextWithPlaceholders value={a.url} onChange={(url) => patch({ url })} groups={groups} placeholder="/m/…" />
          </label>
        </div>
      );
    }
    case 'note':
      return (
        <div className="au-grid">
          <Target ctx={ctx} index={index} value={a.target} onChange={(target) => patch({ target })} />
          <label className="au-wide">
            Text
            <TextWithPlaceholders multiline value={a.text} onChange={(text) => patch({ text })} groups={groups} />
          </label>
        </div>
      );
    case 'mail':
      return (
        <div className="au-grid">
          <Target ctx={ctx} index={index} value={a.target} onChange={(target) => patch({ target, document: null })} />
          <label className="au-check">
            <input type="checkbox" checked={a.toContact} onChange={(e) => patch({ toContact: e.target.checked })} />
            an den Kontakt des Datensatzes
          </label>
          <label>
            {a.toContact ? 'weitere Adressen' : 'an'}
            <TextWithPlaceholders value={a.to} onChange={(to) => patch({ to })} groups={groups} placeholder="name@firma.de, …" />
          </label>
          <label className="au-check">
            <input type="checkbox" checked={a.pdf} onChange={(e) => patch({ pdf: e.target.checked })} />
            PDF des Datensatzes anhängen
          </label>
          <MailDocument documents={targetModel(ctx, index, a.target)?.documents ?? []} mail={a} onChange={(document) => patch({ document })} />
          <label className="au-wide">
            Betreff
            <TextWithPlaceholders value={a.subject} onChange={(subject) => patch({ subject })} groups={groups} />
          </label>
          <label className="au-wide">
            Text
            <TextWithPlaceholders multiline value={a.text} onChange={(text) => patch({ text })} groups={groups} />
          </label>
        </div>
      );
    case 'update': {
      const t = targetModel(ctx, index, a.target);
      return (
        <div className="au-grid">
          <Target ctx={ctx} index={index} value={a.target} onChange={(target) => patch({ target, values: [{ field: '', value: '' }] })} />
          {t && <Values ctx={ctx} index={index} fields={t.fields.filter(writable)} values={a.values} onChange={(values) => patch({ values })} />}
        </div>
      );
    }
    case 'create': {
      const t = ctx.models.find((m) => m.name === a.model);
      return (
        <div className="au-grid">
          <label>
            Bereich
            <select value={a.model} onChange={(e) => patch({ model: e.target.value, values: [{ field: '', value: '' }] })}>
              <option value="">– bitte wählen –</option>
              {ctx.models
                .filter((m) => m.access.create && !['automation', 'automation_run'].includes(m.name))
                .sort((x, y) => x.labelPlural.localeCompare(y.labelPlural, 'de'))
                .map((m) => (
                  <option key={m.name} value={m.name}>
                    {m.labelPlural} ({m.app})
                  </option>
                ))}
            </select>
          </label>
          {t && <Values ctx={ctx} index={index} fields={t.fields.filter(writable)} values={a.values} onChange={(values) => patch({ values })} required />}
        </div>
      );
    }
    case 'action': {
      const t = targetModel(ctx, index, a.target);
      const act = t?.actions.find((x) => x.key === a.action);
      return (
        <div className="au-grid">
          <Target ctx={ctx} index={index} value={a.target} onChange={(target) => patch({ target, action: '', values: [] })} />
          {t && (
            <label>
              Knopf
              <select value={a.action} onChange={(e) => patch({ action: e.target.value, values: [] })}>
                <option value="">– bitte wählen –</option>
                {t.actions.map((x) => (
                  <option key={x.key} value={x.key}>
                    {x.label}
                  </option>
                ))}
              </select>
            </label>
          )}
          {act && act.input.length > 0 && <Values ctx={ctx} index={index} fields={act.input} values={a.values} onChange={(values) => patch({ values })} />}
          {act?.hasDefaults && <p className="field-help au-wide">Leere Eingaben werden wie im Dialog des Knopfs vorbelegt.</p>}
          {act?.confirm && <p className="field-help au-wide">Hinweis des Knopfs: {act.confirm}</p>}
        </div>
      );
    }
    case 'find': {
      const t = ctx.models.find((m) => m.name === a.model);
      const sortable = (t?.fields ?? []).filter((f) => FILTERABLE.includes(f.type) && f.type !== 'html' && !f.hidden);
      return (
        <div className="au-grid">
          <label>
            In
            <select value={a.model} onChange={(e) => patch({ model: e.target.value, conditions: [], sort: '' })}>
              <option value="">– bitte wählen –</option>
              {ctx.models
                .filter((m) => m.access.read && !['automation', 'automation_run'].includes(m.name))
                .sort((x, y) => x.labelPlural.localeCompare(y.labelPlural, 'de'))
                .map((m) => (
                  <option key={m.name} value={m.name}>
                    {m.labelPlural} ({m.app})
                  </option>
                ))}
            </select>
          </label>
          {t && (
            <>
              <div className="au-wide">
                <span className="au-label">mit</span>
                <Conditions ctx={ctx} upTo={index} model={t} conds={a.conditions} onChange={(conditions) => patch({ conditions })} />
              </div>
              <label>
                Sortieren nach
                <select value={a.sort} onChange={(e) => patch({ sort: e.target.value })}>
                  <option value="">Standard</option>
                  {sortable.flatMap((f) => [
                    <option key={f.key} value={f.key}>
                      {f.label} ↑
                    </option>,
                    <option key={`-${f.key}`} value={`-${f.key}`}>
                      {f.label} ↓
                    </option>,
                  ])}
                </select>
              </label>
              <label>
                höchstens
                <input type="number" min={1} max={500} value={a.limit} onChange={(e) => patch({ limit: Math.max(1, Math.min(500, Number(e.target.value) || 1)) })} />
              </label>
              <label className="au-wide">
                Zeile je Treffer in {'{{gefunden.liste}}'} (leer = Name)
                <TextWithPlaceholders value={a.line} onChange={(line) => patch({ line })} groups={recordGroups(ctx.models, t, false)} />
              </label>
              <label className="au-check au-wide">
                <input type="checkbox" checked={a.stopIfNone} onChange={(e) => patch({ stopIfNone: e.target.checked })} />
                nichts gefunden: Regel hier beenden (kein Fehler)
              </label>
            </>
          )}
        </div>
      );
    }
  }
}

/** Ziel eines Schritts: dieser Datensatz, ein verknüpfter oder der zuvor angelegte */
function Target(props: { ctx: Ctx; index: number; value: string; onChange: (v: string) => void }) {
  const { ctx } = props;
  const record = hasRecord(ctx.trigger, ctx.spec);
  const created = createdBefore(ctx, props.index);
  const links = record ? (ctx.model?.fields ?? []).filter((f) => f.type === 'many2one' && !f.hidden && ctx.models.some((m) => m.name === f.relation)) : [];
  return (
    <label>
      Ziel
      <select value={props.value} onChange={(e) => props.onChange(e.target.value)}>
        {record && <option value="">dieser Datensatz ({ctx.model?.label})</option>}
        {!record && !props.value && <option value="">– bitte wählen –</option>}
        {created && <option value="@neu">der angelegte Datensatz ({created.label})</option>}
        {links.map((f) => (
          <option key={f.key} value={f.key}>
            verknüpft: {f.label}
          </option>
        ))}
      </select>
    </label>
  );
}

function targetModel(ctx: Ctx, index: number, target: string): ModelMeta | undefined {
  if (target === '@neu') return createdBefore(ctx, index);
  if (!target) return hasRecord(ctx.trigger, ctx.spec) ? ctx.model : undefined;
  const f = ctx.model?.fields.find((x) => x.key === target);
  return ctx.models.find((m) => m.name === f?.relation);
}

function createdBefore(ctx: Ctx, index: number): ModelMeta | undefined {
  const c = [...ctx.spec.actions.slice(0, index)].reverse().find((a) => a.type === 'create') as Extract<Act, { type: 'create' }> | undefined;
  return c ? ctx.models.find((m) => m.name === c.model) : undefined;
}

function foundBefore(ctx: Ctx, index: number): ModelMeta | undefined {
  const c = [...ctx.spec.actions.slice(0, index)].reverse().find((a) => a.type === 'find') as Extract<Act, { type: 'find' }> | undefined;
  return c ? ctx.models.find((m) => m.name === c.model) : undefined;
}

/** Feldwerte (Felder setzen, Datensatz anlegen, Eingaben eines Knopfs) */
function Values(props: { ctx: Ctx; index: number; fields: FieldMeta[]; values: FV[]; onChange: (v: FV[]) => void; required?: boolean }) {
  const setAt = (i: number, p: Partial<FV>) => props.onChange(props.values.map((v, j) => (j === i ? { ...v, ...p } : v)));
  const missing = props.required ? props.fields.filter((f) => f.required && !props.values.some((v) => v.field === f.key)) : [];
  return (
    <div className="au-wide au-rows">
      {props.values.map((v, i) => {
        const f = props.fields.find((x) => x.key === v.field);
        return (
          <div key={i} className="au-row">
            <select aria-label="Feld" value={v.field} onChange={(e) => setAt(i, { field: e.target.value, value: '' })}>
              <option value="">– Feld –</option>
              {props.fields.map((x) => (
                <option key={x.key} value={x.key}>
                  {x.label}
                  {x.required ? ' *' : ''}
                </option>
              ))}
            </select>
            <span className="au-eq">=</span>
            {f ? (
              ['text', 'html'].includes(f.type) ? (
                <TextWithPlaceholders multiline value={v.value} onChange={(value) => setAt(i, { value })} groups={placeholderGroups(props.ctx, props.index)} />
              ) : (
                <ValueInput field={f} value={v.value} onChange={(value) => setAt(i, { value })} suggest={valueSuggestions(props.ctx, f, props.index, false)} />
              )
            ) : (
              <input disabled value="" />
            )}
            <button type="button" className="btn small" aria-label="Wert entfernen" onClick={() => props.onChange(props.values.filter((_, j) => j !== i))}>
              ×
            </button>
          </div>
        );
      })}
      <button type="button" className="btn small" onClick={() => props.onChange([...props.values, { field: '', value: '' }])}>
        + Feld
      </button>
      {missing.length > 0 && <p className="field-help">Pflichtfelder: {missing.map((f) => f.label).join(', ')}</p>}
    </div>
  );
}

/** Welches PDF: Standard oder eine Dokumentvorlage des Bereichs */
function MailDocument({ documents, mail, onChange }: { documents: { id: number; name: string }[]; mail: Extract<Act, { type: 'mail' }>; onChange: (id: number | null) => void }) {
  if (!mail.pdf || (!documents.length && !mail.document)) return null;
  return (
    <label>
      Dokument
      <select value={mail.document ?? ''} onChange={(e) => onChange(e.target.value ? Number(e.target.value) : null)}>
        <option value="">Standard</option>
        {documents.map((d) => (
          <option key={d.id} value={d.id}>
            {d.name}
          </option>
        ))}
        {mail.document && !documents.some((d) => d.id === mail.document) && <option value={mail.document}>(nicht mehr vorhanden)</option>}
      </select>
    </label>
  );
}

/* ───────────── Platzhalter ───────────── */

export type Group = { label: string; items: [string, string][] };

/** Felder eines Bereichs als Platzhalter (optional mit Feldern der Verweise eine Ebene tiefer) */
export function recordGroups(models: ModelMeta[], m: ModelMeta, deep: boolean, prefix = '', title?: string, types?: string[]): Group[] {
  const fits = (f: FieldMeta) => !types || types.includes(f.type);
  const own = m.fields.filter((f) => !f.hidden && !['one2many', 'password', 'secret', 'signature', 'json'].includes(f.type));
  const out: Group[] = [
    { label: title ?? m.label, items: [...(types ? [] : ([[`{{${prefix}id}}`, 'Nummer (intern)']] as [string, string][])), ...own.filter(fits).map((f) => [`{{${prefix}${f.key}}}`, f.label] as [string, string])] },
  ];
  if (deep) {
    for (const f of own.filter((x) => x.type === 'many2one')) {
      const rel = models.find((x) => x.name === f.relation);
      if (!rel) continue;
      out.push({
        label: `${f.label} ›`,
        items: rel.fields
          .filter((x) => !x.hidden && !['one2many', 'many2many', 'password', 'secret', 'signature', 'json'].includes(x.type) && fits(x))
          .map((x) => [`{{${f.key}.${x.key}}}`, `${f.label} › ${x.label}`]),
      });
    }
  }
  return out.filter((g) => g.items.length);
}

export const DATES: Group = {
  label: 'Datum',
  items: [
    ['{{heute}}', 'heute'],
    ['{{heute+1}}', 'morgen'],
    ['{{heute+7}}', 'in 7 Tagen'],
    ['{{heute-7}}', 'vor 7 Tagen'],
    ['{{heute+30}}', 'in 30 Tagen'],
    ['{{jetzt}}', 'jetzt (Datum und Uhrzeit)'],
  ],
};

/** Platzhalter, die vor Schritt `index` bereitstehen (wie checkText in spec.ts) */
function placeholderGroups(ctx: Ctx, index: number, types?: string[]): Group[] {
  const out: Group[] = [];
  if (hasRecord(ctx.trigger, ctx.spec) && ctx.model) {
    out.push(...recordGroups(ctx.models, ctx.model, true, '', undefined, types));
    if (!types) out.push({ label: 'Datensatz', items: [['{{link}}', 'Link zum Datensatz in Kraken']] });
  }
  if (types) {
    const created = createdBefore(ctx, index);
    if (created) out.push(...recordGroups(ctx.models, created, false, 'neu.', `Angelegt: ${created.label}`, types));
    const found = foundBefore(ctx, index);
    if (found) out.push(...recordGroups(ctx.models, found, false, 'gefunden.', `Erster Treffer: ${found.label}`, types));
    out.push(DATES);
    return out;
  }
  if (ctx.trigger === 'schedule' && ctx.spec.mode !== 'each') {
    out.push({
      label: 'Zeitplan',
      items: [
        ['{{anzahl}}', 'Anzahl der Datensätze'],
        ['{{liste}}', 'Liste der Datensätze'],
        ...(ctx.spec.mode === 'group' ? ([
              ['{{gruppe}}', 'Gruppe (z. B. Name des Mitarbeiters)'],
              ['{{gruppe.id}}', 'Gruppe: Nummer (für Links)'],
            ] as [string, string][]) : []),
      ],
    });
  }
  if (ctx.trigger === 'webhook') {
    out.push({
      label: 'Webformular',
      items: [
        ['{{eingang.name}}', 'Feld „name“ des Formulars'],
        ['{{eingang.email}}', 'Feld „email“'],
        ['{{eingang.telefon}}', 'Feld „telefon“'],
        ['{{eingang.nachricht}}', 'Feld „nachricht“'],
      ],
    });
  }
  const created = createdBefore(ctx, index);
  if (created) out.push(...recordGroups(ctx.models, created, false, 'neu.', `Angelegt: ${created.label}`));
  const found = foundBefore(ctx, index);
  if (found) {
    out.push({ label: 'Gefunden', items: [['{{gefunden.anzahl}}', 'Anzahl der Treffer'], ['{{gefunden.liste}}', 'Liste der Treffer']] });
    out.push(...recordGroups(ctx.models, found, false, 'gefunden.', `Erster Treffer: ${found.label}`));
  }
  out.push(DATES);
  return out;
}

/** Platzhalter, die als Wert eines Feldes passen (Verweis: nur gleiches Ziel; Datum: Datumsangaben) */
function valueSuggestions(ctx: Ctx, f: FieldMeta, index: number, condition: boolean): Group[] {
  // Bedingungen der Regel selbst beziehen sich beim Zeitplan nur auf heute/jetzt
  const groups = condition && index === 0 && ctx.trigger === 'schedule' ? [DATES] : placeholderGroups(ctx, index);
  if (f.type === 'many2one') {
    const out: Group[] = [];
    if (hasRecord(ctx.trigger, ctx.spec) && ctx.model && (!condition || index > 0)) {
      const items: [string, string][] = ctx.model.fields.filter((x) => x.type === 'many2one' && x.relation === f.relation).map((x) => [`{{${x.key}}}`, x.label]);
      if (ctx.model.name === f.relation) items.unshift(['{{id}}', `dieser ${ctx.model.label}`]);
      if (items.length) out.push({ label: 'aus dem Datensatz', items });
    }
    const created = createdBefore(ctx, index);
    if (created && created.name === f.relation) out.push({ label: 'Angelegt', items: [['{{neu.id}}', `der angelegte ${created.label}`]] });
    const found = foundBefore(ctx, index);
    if (found && found.name === f.relation) out.push({ label: 'Gefunden', items: [['{{gefunden.id}}', `erster Treffer (${found.label})`]] });
    return out;
  }
  if (['date', 'datetime'].includes(f.type)) return condition && index === 0 && ctx.trigger === 'schedule' ? [DATES] : placeholderGroups(ctx, index, ['date', 'datetime']);
  return groups;
}

function PlaceholderSelect(props: { groups: Group[]; label: string; onPick: (p: string) => void }) {
  if (!props.groups.some((g) => g.items.length)) return null;
  return (
    <select className="au-ph" aria-label={props.label} value="" onChange={(e) => e.target.value && props.onPick(e.target.value)}>
      <option value="">{props.label}</option>
      {props.groups.map((g) => (
        <optgroup key={g.label} label={g.label}>
          {g.items.map(([p, l]) => (
            <option key={p} value={p}>
              {l} – {p}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

/** Text mit „Platzhalter einfügen“ (wird am Ende angehängt) */
export function TextWithPlaceholders(props: { value: string; onChange: (v: string) => void; groups: Group[]; multiline?: boolean; placeholder?: string }) {
  const add = (p: string) => props.onChange(props.value + (props.value && !/[\s(„"]$/.test(props.value) ? ' ' : '') + p);
  return (
    <span className={`au-text${props.multiline ? ' multi' : ''}`}>
      {props.multiline ? (
        <textarea rows={4} value={props.value} onChange={(e) => props.onChange(e.target.value)} placeholder={props.placeholder} />
      ) : (
        <input value={props.value} onChange={(e) => props.onChange(e.target.value)} placeholder={props.placeholder} />
      )}
      <PlaceholderSelect groups={props.groups} label="Platzhalter einfügen …" onPick={add} />
    </span>
  );
}

/* ───────────── Auswahl als Chips ───────────── */

function Chips(props: { options: [string, string][]; value: string[]; onChange: (v: string[]) => void; add: string }) {
  const rest = props.options.filter(([k]) => !props.value.includes(k));
  return (
    <span className="au-chips">
      {props.value.map((k) => (
        <span key={k} className="fb-badge">
          {props.options.find(([x]) => x === k)?.[1] ?? k}
          <button type="button" className="au-x" aria-label="entfernen" onClick={() => props.onChange(props.value.filter((x) => x !== k))}>
            ×
          </button>
        </span>
      ))}
      {rest.length > 0 && (
        <select aria-label={props.add} value="" onChange={(e) => e.target.value && props.onChange([...props.value, e.target.value])}>
          <option value="">{props.add}</option>
          {rest.map(([k, l]) => (
            <option key={k} value={k}>
              {l}
            </option>
          ))}
        </select>
      )}
    </span>
  );
}

function UserChips(props: { value: number[]; onChange: (v: number[]) => void }) {
  const id = useId();
  const { data } = useQuery({
    queryKey: ['list', 'user', `ids:${props.value.join(',')}`],
    queryFn: () => api<{ items: { id: number; name: string }[] }>(`/models/user?f.id=${props.value.join(',')}&active=all`),
    enabled: props.value.length > 0,
  });
  const name = (uid: number) => data?.items.find((u) => u.id === uid)?.name ?? `#${uid}`;
  return (
    <span className="au-chips">
      {props.value.map((uid) => (
        <span key={uid} className="fb-badge">
          {name(uid)}
          <button type="button" className="au-x" aria-label="entfernen" onClick={() => props.onChange(props.value.filter((x) => x !== uid))}>
            ×
          </button>
        </span>
      ))}
      <Combobox id={id} relation="user" displayField="name" text="" exclude={props.value} placeholder="+ Benutzer" onPick={(uid) => props.onChange([...props.value, uid])} />
    </span>
  );
}

/* ───────────── Zusammenfassung ───────────── */

/** Bedingungen als Satz: „Betrag“ mindestens/ab 5000 und „Status“ ist Entwurf */
export function conditionsText(model: ModelMeta | undefined, conds: Cond[]): string {
  const label = (k: string) => model?.fields.find((f) => f.key === k)?.label ?? k;
  const opt = (k: string, v: string) => model?.fields.find((f) => f.key === k)?.options?.find(([x]) => x === v)?.[1] ?? v;
  return conds
    .map((c) => `„${label(c.field)}“ ${opsFor(model?.fields.find((f) => f.key === c.field)).find(([k]) => k === c.op)?.[1] ?? c.op}${['set', 'empty'].includes(c.op) ? '' : ` ${c.value.split(',').map((v) => opt(c.field, v)).join('/')}`}`)
    .join(' und ');
}

function describe(ctx: Ctx): string {
  const { trigger, spec, model, models } = ctx;
  const label = (m: ModelMeta | undefined, k: string) => m?.fields.find((f) => f.key === k)?.label ?? k;
  const opt = (k: string, v: string) => model?.fields.find((f) => f.key === k)?.options?.find(([x]) => x === v)?.[1] ?? v;
  const area = model ? `„${model.labelPlural}“` : 'diesem Bereich';
  const conds = conditionsText(model, spec.conditions);
  let when = '';
  if (trigger === 'created') when = `Wenn ein Datensatz in ${area} angelegt wird${conds ? ` und gilt: ${conds}` : ''}`;
  else if (trigger === 'updated')
    when = `Wenn sich in ${area} ${spec.fields.length ? spec.fields.map((k) => `„${label(model, k)}“`).join(' oder ') : 'etwas'} ändert${conds ? ` und gilt: ${conds}` : ''}`;
  else if (trigger === 'state')
    when = `Wenn ein Datensatz in ${area} ${spec.stateFrom.length ? `von ${spec.stateFrom.map((s) => `„${opt('state', s)}“`).join('/')} ` : ''}nach ${spec.stateTo.map((s) => `„${opt('state', s)}“`).join(' oder ') || '…'} wechselt${conds ? ` und gilt: ${conds}` : ''}`;
  else if (trigger === 'schedule') {
    const s = spec.schedule;
    const every = s ? (s.every === 'week' ? `${WEEKDAYS[s.weekday - 1]}s` : s.every === 'month' ? `am ${s.day}. jedes Monats` : EVERY.find(([k]) => k === s.every)?.[1]) : '…';
    const mode = spec.mode === 'each' ? 'je Datensatz' : spec.mode === 'summary' ? 'als Zusammenfassung' : `gruppiert nach „${label(model, spec.groupBy)}“`;
    when = `${every ?? ''} ${s?.every === 'hour' ? `zur Minute ${s.time.slice(3)}` : `um ${s?.time ?? '…'}`}, ${mode}: ${conds ? `alle ${model?.labelPlural ?? 'Datensätze'}, für die gilt: ${conds}` : `alle ${model?.labelPlural ?? 'Datensätze'}`}`;
  } else when = 'Wenn das Webformular abgeschickt wird';
  const steps = spec.actions.map((a, i) => {
    const name = ACTIONS.find(([t]) => t === a.type)?.[1] ?? a.type;
    const extra =
      a.type === 'create' || a.type === 'find'
        ? ` (${models.find((m) => m.name === a.model)?.label ?? '…'})`
        : a.type === 'update'
          ? ` (${a.values.map((v) => label(targetModel(ctx, i, a.target), v.field)).join(', ')})`
          : a.type === 'notify' && a.title
            ? ` („${a.title}“)`
            : '';
    return `${i + 1}. ${name}${extra}`;
  });
  return `${when.charAt(0).toUpperCase()}${when.slice(1)} → ${steps.length ? steps.join(', ') : 'noch keine Schritte'}.`;
}

/** Beispielformular mit den Feldern, die die Regel als {{eingang.…}} verwendet */
function sampleForm(action: string, spec: AutomationSpec, models: ModelMeta[]): string {
  const names = [...new Set([...JSON.stringify(spec.actions).matchAll(/\{\{\s*eingang\.([\w-]+)/g)].map((m) => m[1]))];
  const used = names.length ? names : ['name', 'email', 'nachricht'];
  // Eingang direkt in ein Auswahlfeld (z. B. Kundenart): im Formular als Auswahl mit den Schlüsseln
  const choices = new Map<string, [string, string][]>();
  for (const a of spec.actions)
    if (a.type === 'create')
      for (const v of a.values) {
        const m = /^\s*\{\{\s*eingang\.([\w-]+)\s*\}\}\s*$/.exec(v.value);
        const f = models.find((x) => x.name === a.model)?.fields.find((x) => x.key === v.field);
        if (m && f?.type === 'selection' && f.options?.length) choices.set(m[1], f.options);
      }
  const lines = used.flatMap((n) => {
    const label = n.charAt(0).toUpperCase() + n.slice(1);
    const opts = choices.get(n);
    if (opts) return [`  <select name="${n}">`, ...opts.map(([k, l]) => `    <option value="${k}">${l}</option>`), '  </select>'];
    if (/nachricht|text|beschreibung|anliegen/i.test(n)) return [`  <textarea name="${n}" placeholder="${label}"></textarea>`];
    const type = /mail/i.test(n) ? ' type="email"' : /telefon|phone/i.test(n) ? ' type="tel"' : '';
    return [`  <input name="${n}"${type} placeholder="${label}">`];
  });
  return [
    `<form method="post" action="${action}">`,
    ...lines,
    '  <!-- bleibt leer; Roboter füllen es aus -->',
    `  <input name="${spec.honeypot || 'website'}" tabindex="-1" autocomplete="off" style="display:none">`,
    '  <button>Senden</button>',
    '</form>',
  ].join('\n');
}

/* ───────────── Ausführen ───────────── */

function TestRun(props: { id: number; trigger: string; model?: ModelMeta; dirty: boolean }) {
  const qc = useQueryClient();
  const [recordId, setRecordId] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  if (props.trigger === 'webhook') return <p className="field-help">Zum Ausprobieren das Formular absenden – jeder Lauf steht unten im Protokoll.</p>;
  const schedule = props.trigger === 'schedule';
  async function run() {
    setBusy(true);
    setResult(null);
    try {
      const r = await api<{ ok: boolean; outcome: string; message: string }>(`/automations/${props.id}/run`, { method: 'POST', body: schedule ? {} : { recordId: Number(recordId) } });
      setResult({ ok: r.ok, text: `${r.outcome === 'done' ? 'Ausgeführt' : r.outcome === 'skipped' ? 'Nichts zu tun' : 'Fehler'}: ${r.message || '–'}` });
    } catch (e) {
      setResult({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
      qc.invalidateQueries({ queryKey: ['list'] });
      qc.invalidateQueries({ queryKey: ['record', 'automation', props.id] });
    }
  }
  return (
    <section className="au-block au-test">
      <h3>Ausprobieren</h3>
      <p className="field-help">
        {schedule ? 'Führt die Regel jetzt einmal aus – auch wenn sie ausgeschaltet ist; der Zeitplan bleibt.' : 'Führt die Regel an einem Datensatz aus – auch wenn sie ausgeschaltet ist. Die Bedingungen gelten.'} Die
        Schritte wirken wirklich (Nachrichten, Änderungen).
      </p>
      <div className="au-row">
        {!schedule && props.model && <RecordPick relation={props.model.name} value={recordId} onChange={setRecordId} />}
        <button type="button" className="btn" disabled={busy || props.dirty || (!schedule && !recordId)} title={props.dirty ? 'Erst speichern' : undefined} onClick={() => void run()}>
          {busy ? 'Läuft …' : schedule ? 'Jetzt ausführen' : 'An diesem Datensatz ausführen'}
        </button>
      </div>
      {result && (
        <p className={`banner ${result.ok ? 'ok' : 'error'} pre`} role="status">
          {result.text}
        </p>
      )}
    </section>
  );
}
