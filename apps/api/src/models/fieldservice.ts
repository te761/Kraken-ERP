/**
 * Außendienst (Stufe 4): Bautagesbericht zur Aufgabe mit Kolonne, Leistungen/Material, Fotos und Unterschrift.
 * Nach dem Unterschreiben ist der Bericht gesperrt – wie die Odoo-Automatisierung
 * „Sperre für Übergabeprotokolle nach Unterschrift“.
 */
import { and, eq } from 'drizzle-orm';
import type { Content } from 'pdfmake/interfaces';
import { attachments, products, tasks, workReportCrew, workReportLines, workReports } from '../db/schema';
import { UserError } from '../core/errors';
import { defineModel, HookContext } from '../core/model';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Nur vollständige PNG/JPEG-Dateien ins PDF – eine kaputte Datei darf den Ausdruck nicht verhindern. */
export function isRenderableImage(buf: Buffer, mimeType: string) {
  const png = buf.length > 16 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) && buf.includes(Buffer.from('IEND'));
  const jpeg = buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9;
  return mimeType === 'image/png' ? png : mimeType === 'image/jpeg' ? jpeg : false;
}

function checkTimes(data: Record<string, unknown>, old: Record<string, unknown>) {
  const start = (data.workStart !== undefined ? data.workStart : old.workStart) as string | null;
  const end = (data.workEnd !== undefined ? data.workEnd : old.workEnd) as string | null;
  if (start && !TIME.test(start)) throw new UserError('Uhrzeit im Format HH:MM', 400, { workStart: 'z. B. 07:00' });
  if (end && !TIME.test(end)) throw new UserError('Uhrzeit im Format HH:MM', 400, { workEnd: 'z. B. 16:00' });
  if (start && end && end <= start) throw new UserError('Arbeitsende liegt vor dem Beginn', 400, { workEnd: 'Vor Beginn' });
}

async function projectOfTask(data: Record<string, unknown>, ctx: HookContext) {
  if (!data.taskId) return;
  const [t] = await ctx.tx.select({ projectId: tasks.projectId }).from(tasks).where(eq(tasks.id, data.taskId as number));
  data.projectId = t?.projectId ?? null;
}

export const workReportModel = defineModel({
  name: 'work_report',
  label: 'Bautagesbericht',
  labelPlural: 'Bautagesberichte',
  app: 'Außendienst',
  icon: 'clipboard',
  table: workReports,
  displayField: 'number',
  calendar: { start: 'date', title: ['taskId'], color: 'projectId', filter: 'projectId', holidays: true },
  order: '-date',
  companyField: 'companyId',
  readonlyIf: { state: 'signed' },
  groups: [
    { key: 'main', label: 'Bericht' },
    { key: 'work', label: 'Arbeiten' },
    { key: 'lines', label: 'Leistungen und Material' },
    { key: 'sign', label: 'Abnahme' },
  ],
  fields: {
    number: { label: 'Nummer', type: 'char', readonly: true, list: true, search: true, group: 'main' },
    taskId: { label: 'Aufgabe', type: 'many2one', relation: 'task', required: true, list: true, group: 'main' },
    projectId: { label: 'Projekt', type: 'many2one', relation: 'project', readonly: true, list: true, group: 'main' },
    date: { label: 'Datum', type: 'date', required: true, list: true, group: 'main', prefill: 'heute' },
    crewIds: {
      label: 'Kolonne',
      type: 'many2many',
      relation: 'employee',
      through: { table: workReportCrew, from: 'reportId', to: 'employeeId' },
      group: 'main',
    },
    workStart: { label: 'Arbeitsbeginn', type: 'char', maxLength: 5, group: 'main', widget: 'time' },
    workEnd: { label: 'Arbeitsende', type: 'char', maxLength: 5, group: 'main', widget: 'time' },
    breakMinutes: { label: 'Pause (Minuten)', type: 'int', group: 'main' },
    weather: {
      label: 'Wetter',
      type: 'selection',
      list: true,
      group: 'main',
      options: [
        ['sunny', 'Sonnig'],
        ['cloudy', 'Bewölkt'],
        ['rain', 'Regen'],
        ['snow', 'Schnee'],
        ['frost', 'Frost'],
        ['storm', 'Wind / Sturm'],
      ],
    },
    temperature: { label: 'Temperatur (°C)', type: 'int', widget: 'signed', group: 'main' },
    activities: { label: 'Ausgeführte Arbeiten', type: 'text', search: true, group: 'work' },
    obstacles: { label: 'Behinderungen und Besonderheiten', type: 'text', group: 'work' },
    lineIds: { label: 'Leistungen und Material', type: 'one2many', relation: 'work_report_line', inverse: 'reportId', group: 'lines' },
    state: {
      label: 'Status',
      type: 'selection',
      readonly: true,
      list: true,
      group: 'sign',
      options: [
        ['draft', 'Entwurf'],
        ['signed', 'Unterschrieben'],
      ],
    },
    signedBy: { label: 'Unterschrieben von', type: 'char', readonly: true, group: 'sign' },
    signedAt: { label: 'Unterschrieben am', type: 'datetime', readonly: true, list: true, group: 'sign' },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', group: 'main' },
  },
  actions: [
    {
      key: 'sign',
      label: 'Unterschreiben',
      primary: true,
      visibleIf: { state: 'draft' },
      input: {
        signedBy: { label: 'Name des Unterzeichners', type: 'char', required: true, maxLength: 120, help: 'z. B. Bauüberwachung des Auftraggebers' },
        signature: { label: 'Unterschrift', type: 'signature', required: true },
      },
      async run(record, input, ctx) {
        if (!String(record.activities ?? '').trim()) {
          throw new UserError('Bitte zuerst die ausgeführten Arbeiten eintragen', 400, { activities: 'Pflicht vor der Unterschrift' });
        }
        const png = Buffer.from(String(input.signature).split(',')[1], 'base64');
        if (!isRenderableImage(png, 'image/png')) throw new UserError('Die Unterschrift ist kein gültiges Bild', 400, { signature: 'Bitte erneut unterschreiben' });
        await ctx.attach({ name: `Unterschrift ${record.number}.png`, mimeType: 'image/png', data: png, purpose: 'signature' });
        await ctx.set({ state: 'signed', signedBy: input.signedBy, signedAt: new Date() });
        await ctx.note(`Unterschrieben von ${input.signedBy}. Der Bericht ist jetzt gesperrt.`);
        return 'Unterschrieben – der Bericht ist jetzt gesperrt';
      },
    },
  ],
  hooks: {
    async beforeCreate(data, ctx) {
      data.number = await ctx.nextSequence('work_report');
      await projectOfTask(data, ctx);
      checkTimes(data, {});
    },
    async beforeWrite(data, old, ctx) {
      if (old.state === 'signed') throw new UserError('Der Bericht ist unterschrieben und gesperrt', 409);
      if (data.taskId !== undefined) await projectOfTask(data, ctx);
      checkTimes(data, old);
    },
  },
  // Unterschrift und Fotos ans PDF anhängen
  async pdfAppend(record, { tx }) {
    const files = await tx
      .select({ name: attachments.name, mimeType: attachments.mimeType, purpose: attachments.purpose, data: attachments.data })
      .from(attachments)
      .where(and(eq(attachments.model, 'work_report'), eq(attachments.recordId, record.id as number)));
    const out: Content[] = [];
    const photos = files.filter((f) => f.purpose !== 'signature' && isRenderableImage(f.data, f.mimeType)).slice(0, 6);
    if (photos.length) {
      out.push({ text: 'Fotos', style: 'section' });
      const cells: Content[] = photos.map((p) => ({
        stack: [
          { image: `data:${p.mimeType};base64,${p.data.toString('base64')}`, fit: [230, 160] },
          { text: p.name, fontSize: 7, color: '#5c6b6e', margin: [0, 2, 0, 8] as [number, number, number, number] },
        ],
      }));
      const rows: Content[][] = [];
      for (let i = 0; i < cells.length; i += 2) rows.push([cells[i], cells[i + 1] ?? { text: '' }]);
      out.push({ table: { widths: ['*', '*'], body: rows }, layout: 'noBorders' });
    }
    const sig = files.find((f) => f.purpose === 'signature' && isRenderableImage(f.data, 'image/png'));
    if (sig) {
      out.push({
        unbreakable: true,
        stack: [
          { text: 'Unterschrift', style: 'section' },
          { image: `data:image/png;base64,${sig.data.toString('base64')}`, fit: [220, 90] },
          { canvas: [{ type: 'line', x1: 0, y1: 2, x2: 220, y2: 2, lineWidth: 0.6, lineColor: '#5c6b6e' }] },
          {
            text: `${record.signedBy ?? ''}, ${record.signedAt ? new Date(record.signedAt as string).toLocaleString('de-DE', { timeZone: 'Europe/Berlin' }) : ''}`,
            fontSize: 8,
            color: '#5c6b6e',
            margin: [0, 2, 0, 0],
          },
        ],
      });
    }
    return out;
  },
});

async function reportLocked(ctx: HookContext, reportId: number) {
  const [r] = await ctx.tx.select({ state: workReports.state }).from(workReports).where(eq(workReports.id, reportId));
  if (r?.state === 'signed') throw new UserError('Der Bericht ist unterschrieben und gesperrt', 409);
}

async function fromProduct(data: Record<string, unknown>, ctx: HookContext) {
  if (!data.productId) return;
  const [p] = await ctx.tx.select({ name: products.name, uomId: products.uomId }).from(products).where(eq(products.id, data.productId as number));
  if (!p) return;
  if (!data.description) data.description = p.name;
  if (!data.uomId) data.uomId = p.uomId;
}

export const workReportLineModel = defineModel({
  name: 'work_report_line',
  label: 'Leistung / Material',
  labelPlural: 'Leistungen und Material',
  app: 'Außendienst',
  table: workReportLines,
  companyVia: 'reportId',
  displayField: 'description',
  hideInMenu: true,
  readonlyIf: { locked: true },
  fields: {
    reportId: { label: 'Bericht', type: 'many2one', relation: 'work_report', required: true, list: true },
    productId: { label: 'Produkt / Leistung', type: 'many2one', relation: 'product', list: true },
    description: { label: 'Beschreibung', type: 'char', maxLength: 250, list: true, search: true, help: 'Leer = Produktname' },
    quantity: { label: 'Menge', type: 'decimal', required: true, list: true },
    uomId: { label: 'Einheit', type: 'many2one', relation: 'uom', list: true, help: 'Leer = Einheit des Produkts' },
    // von der Datenbank gepflegt: Bericht unterschrieben (Trigger work_report_mirror_lock)
    locked: { label: 'Gesperrt', type: 'bool', readonly: true, hidden: true },
  },
  hooks: {
    async beforeCreate(data, ctx) {
      await reportLocked(ctx, data.reportId as number);
      await fromProduct(data, ctx);
      if (!data.description) throw new UserError('Produkt oder Beschreibung angeben', 400, { description: 'Pflicht ohne Produkt' });
    },
    async beforeWrite(data, old, ctx) {
      await reportLocked(ctx, (data.reportId ?? old.reportId) as number);
      if (data.productId) await fromProduct({ ...data, description: data.description ?? null, uomId: data.uomId ?? null }, ctx);
    },
  },
});
