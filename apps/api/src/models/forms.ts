/**
 * Außendienst-Formulare (Stufe 4): Vorlagen aus dem Baukasten und ausgefüllte Formulare.
 * Ersetzt die Odoo-Studio-Arbeitsblätter; Vorlagen kommen aus Vorlagenpaketen oder werden selbst gebaut.
 */
import { and, eq } from 'drizzle-orm';
import type { Content } from 'pdfmake/interfaces';
import { attachments, employees, formEntries, formTemplates, formTemplateVersions, tasks, vehicles } from '../db/schema';
import { UserError } from '../core/errors';
import { defineModel, HookContext } from '../core/model';
import { formatDate, GREY, mm } from '../core/pdf';
import { isRenderableImage } from './fieldservice';
import { CHECK_LABELS, countIssues, FormSchema, parseFormSchema, validateFormData } from '../forms/schema';
import type { Tx } from '../db/client';

export async function schemaOf(tx: Tx, templateId: number, version?: number): Promise<{ name: string; schema: FormSchema; version: number }> {
  const [t] = await tx.select().from(formTemplates).where(eq(formTemplates.id, templateId));
  if (!t) throw new UserError('Formularvorlage nicht gefunden', 404);
  if (!version || version === t.version) return { name: t.name, schema: t.schema as FormSchema, version: t.version };
  const [v] = await tx
    .select()
    .from(formTemplateVersions)
    .where(and(eq(formTemplateVersions.templateId, templateId), eq(formTemplateVersions.version, version)));
  return { name: t.name, schema: (v?.schema ?? t.schema) as FormSchema, version: v ? version : t.version };
}

async function checkData(data: Record<string, unknown>, old: Record<string, unknown>, ctx: HookContext) {
  if (data.data === undefined) return;
  const templateId = (data.templateId ?? old.templateId) as number;
  // Neuer Eintrag oder Vorlage gewechselt: aktuelle Version, sonst die Version des Eintrags
  const version = data.templateId !== undefined && data.templateId !== old.templateId ? undefined : (old.templateVersion as number | undefined);
  const { schema } = await schemaOf(ctx.tx, templateId, version);
  const clean = validateFormData(schema, data.data);
  data.data = clean;
  data.issueCount = countIssues(schema, clean);
}

export const formTemplateModel = defineModel({
  name: 'form_template',
  label: 'Formularvorlage',
  labelPlural: 'Formularvorlagen',
  app: 'Einstellungen',
  icon: 'file-text',
  table: formTemplates,
  displayField: 'name',
  order: 'sequence',
  groups: [
    { key: 'main', label: 'Vorlage' },
    { key: 'schema', label: 'Aufbau' },
  ],
  fields: {
    name: { label: 'Name', type: 'char', required: true, maxLength: 150, list: true, search: true, group: 'main' },
    code: { label: 'Kürzel', type: 'char', required: true, maxLength: 50, list: true, group: 'main', help: 'eindeutig, z. B. „abnahmeprotokoll“' },
    appliesTo: {
      label: 'Ausfüllen zu',
      type: 'selection',
      required: true,
      list: true,
      group: 'main',
      options: [
        ['task', 'Aufgabe / Einsatzort'],
        ['vehicle', 'Fahrzeug'],
        ['none', 'frei'],
      ],
    },
    sequence: { label: 'Reihenfolge', type: 'int', group: 'main' },
    version: { label: 'Version', type: 'int', readonly: true, list: true, group: 'main', help: 'steigt bei jeder Änderung des Aufbaus; ausgefüllte Formulare behalten ihre Version' },
    description: { label: 'Beschreibung', type: 'text', group: 'main' },
    schema: { label: 'Abschnitte und Felder', type: 'json', widget: 'formschema', group: 'schema' },
  },
  hooks: {
    beforeCreate(data) {
      data.schema = parseFormSchema(data.schema ?? { sections: [] });
    },
    beforeWrite(data) {
      if (data.schema !== undefined) data.schema = parseFormSchema(data.schema);
    },
  },
});

export const formEntryModel = defineModel({
  name: 'form_entry',
  label: 'Formular',
  labelPlural: 'Formulare',
  app: 'Außendienst',
  icon: 'check',
  table: formEntries,
  displayField: 'number',
  order: '-id',
  companyField: 'companyId',
  readonlyIf: { state: 'done' },
  // Inhalt zuerst – auf dem Handy zählt das Ausfüllen, die Kopfdaten stehen darunter
  groups: [
    { key: 'data', label: 'Inhalt' },
    { key: 'main', label: 'Formular' },
  ],
  fields: {
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    templateId: { label: 'Vorlage', type: 'many2one', relation: 'form_template', required: true, list: true, group: 'main' },
    templateVersion: { label: 'Version der Vorlage', type: 'int', readonly: true, hidden: true },
    taskId: { label: 'Aufgabe', type: 'many2one', relation: 'task', list: true, group: 'main' },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', readonly: true, group: 'main' },
    vehicleId: { label: 'Fahrzeug', type: 'many2one', relation: 'vehicle', group: 'main' },
    employeeId: { label: 'Ausgefüllt von', type: 'many2one', relation: 'employee', list: true, group: 'main' },
    date: { label: 'Datum', type: 'date', list: true, group: 'main' },
    state: {
      label: 'Status',
      type: 'selection',
      readonly: true,
      list: true,
      group: 'main',
      options: [
        ['draft', 'In Arbeit'],
        ['done', 'Abgeschlossen'],
      ],
    },
    issueCount: { label: 'Mängel', type: 'int', readonly: true, list: true, group: 'main', help: 'Prüfpunkte „n.i.O.“ und als Mangel geltende Antworten' },
    data: { label: 'Inhalt', type: 'json', widget: 'formdata', group: 'data' },
    completedAt: { label: 'Abgeschlossen am', type: 'datetime', readonly: true, group: 'main' },
    completedBy: { label: 'Abgeschlossen von', type: 'many2one', relation: 'user', readonly: true, group: 'main' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
  },
  actions: [
    {
      key: 'complete',
      label: 'Abschließen',
      primary: true,
      visibleIf: { state: 'draft' },
      confirm: 'Formular abschließen? Danach ist es gesperrt und kann nicht mehr geändert werden.',
      async run(record, _input, ctx) {
        const { schema } = await schemaOf(ctx.tx, record.templateId as number, record.templateVersion as number);
        validateFormData(schema, record.data ?? {}, { complete: true });
        await ctx.set({ state: 'done', completedAt: new Date(), completedBy: ctx.user.id });
        await ctx.note('Formular abgeschlossen und gesperrt.');
        return 'Abgeschlossen – das Formular ist jetzt gesperrt';
      },
    },
  ],
  async pdfDocument(record, { tx }) {
    const { name, schema } = await schemaOf(tx, record.templateId as number, record.templateVersion as number);
    const data = (record.data ?? {}) as Record<string, unknown>;
    const disp = (record._display ?? {}) as Record<string, string>;
    const photoIds = Object.values(data).filter(Array.isArray).flat() as number[];
    const files = photoIds.length
      ? await tx.select({ id: attachments.id, mimeType: attachments.mimeType, data: attachments.data }).from(attachments).where(and(eq(attachments.model, 'form_entry'), eq(attachments.recordId, record.id as number)))
      : [];
    const body: Content[] = [];
    if (record.state !== 'done') body.push({ text: 'In Arbeit – noch nicht abgeschlossen', color: '#b3261e', bold: true, margin: [0, 0, 0, mm(3)] });
    for (const sec of schema.sections) {
      const rows: Content[][] = [];
      const extra: Content[] = [];
      for (const f of sec.fields) {
        const v = data[f.key];
        if (f.type === 'signature') {
          if (typeof v === 'string') {
            extra.push({
              unbreakable: true,
              stack: [
                { image: v, fit: [200, 70], margin: [0, mm(2), 0, 0] },
                { canvas: [{ type: 'line', x1: 0, y1: 2, x2: 200, y2: 2, lineWidth: 0.6, lineColor: GREY }] },
                { text: f.label, fontSize: 8, color: GREY },
              ],
            });
          }
          continue;
        }
        if (f.type === 'photo') {
          const imgs = (Array.isArray(v) ? v : []).map((id) => files.find((x) => x.id === id)).filter((x) => x && isRenderableImage(x.data, x.mimeType));
          if (imgs.length) {
            extra.push({ text: f.label, bold: true, fontSize: 9, margin: [0, mm(2), 0, mm(1)] });
            extra.push({ columns: imgs.slice(0, 3).map((x) => ({ image: `data:${x!.mimeType};base64,${x!.data.toString('base64')}`, fit: [150, 110] })), columnGap: 8 });
          }
          continue;
        }
        let text = '';
        if (v === undefined || v === null || v === '') text = '—';
        else if (f.type === 'check') text = CHECK_LABELS[v as string] ?? String(v);
        else if (f.type === 'bool') text = v ? 'Ja' : 'Nein';
        else if (f.type === 'date') text = formatDate(v);
        else if (f.type === 'datetime') text = new Date(String(v)).toLocaleString('de-DE', { timeZone: 'Europe/Berlin' });
        else if (f.type === 'number') text = `${Number(v).toLocaleString('de-DE')}${f.unit ? ` ${f.unit}` : ''}`;
        else text = `${String(v)}${f.unit ? ` ${f.unit}` : ''}`;
        const issue = (f.type === 'check' && v === 'nio') || (f.type === 'select' && f.issueOptions?.includes(v as string));
        rows.push([{ text: f.label, color: GREY, fontSize: 9 }, { text, fontSize: 9, bold: issue, color: issue ? '#b3261e' : undefined }]);
      }
      if (!rows.length && !extra.length) continue;
      body.push({
        stack: [
          { text: sec.title, style: 'section' },
          ...(rows.length ? [{ table: { widths: [mm(70), '*'], body: rows }, layout: 'lightHorizontalLines' } as Content] : []),
          ...extra,
        ],
        unbreakable: rows.length <= 14,
      });
    }
    const info: [string, string][] = [
      ['Nummer', String(record.number ?? '')],
      ['Datum', formatDate(record.date)],
      ...(disp.taskId ? [['Aufgabe', disp.taskId] as [string, string]] : []),
      ...(disp.vehicleId ? [['Fahrzeug', disp.vehicleId] as [string, string]] : []),
      ...(disp.employeeId ? [['Ausgefüllt von', disp.employeeId] as [string, string]] : []),
    ];
    return { subject: `${name} ${record.number}`, recipient: [], info, body, fileName: `${name.replace(/\W+/g, '_')}_${record.number}.pdf` };
  },
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('form_entry');
      if (data.data === undefined) data.data = {};
      await checkData(data, {}, ctx);
      // Vorbelegen: Mitarbeiter des Benutzers und Felder der Aufgabe
      if (!data.employeeId) {
        const [e] = await ctx.tx.select({ id: employees.id }).from(employees).where(eq(employees.userId, ctx.user.id)).limit(1);
        if (e) data.employeeId = e.id;
      }
      const [tpl] = await ctx.tx.select().from(formTemplates).where(eq(formTemplates.id, data.templateId as number));
      if (tpl?.appliesTo === 'task' && !data.taskId) throw new UserError('Bitte die Aufgabe angeben', 400, { taskId: 'Pflicht für dieses Formular' });
      if (tpl?.appliesTo === 'vehicle' && !data.vehicleId) throw new UserError('Bitte das Fahrzeug angeben', 400, { vehicleId: 'Pflicht für dieses Formular' });
      if (data.taskId) {
        const [t] = await ctx.tx.select().from(tasks).where(eq(tasks.id, data.taskId as number));
        // Vorbelegen: je Formularfeld „prefill“ = Feld(er) der Aufgabe, auch eigene Felder (x_…)
        const d = data.data as Record<string, unknown>;
        const of = (k: string) => (k.startsWith('x_') ? t?.custom?.[k.slice(2)] : (t as Record<string, unknown> | undefined)?.[k]);
        for (const f of (tpl?.schema as FormSchema).sections.flatMap((s) => s.fields)) {
          if (!f.prefill || d[f.key] !== undefined) continue;
          const v = f.prefill
            .split(' ')
            .map(of)
            .filter((x) => x !== null && x !== undefined && x !== '')
            .map(String)
            .join(' ');
          if (v) d[f.key] = v;
        }
      }
      if (data.vehicleId) {
        const [v] = await ctx.tx.select().from(vehicles).where(eq(vehicles.id, data.vehicleId as number));
        if (!v) throw new UserError('Fahrzeug nicht gefunden', 400, { vehicleId: 'Unbekannt' });
      }
    },
    async beforeWrite(data, old, ctx) {
      if (old.state === 'done') throw new UserError('Das Formular ist abgeschlossen und gesperrt', 409);
      await checkData(data, old, ctx);
    },
  },
});
