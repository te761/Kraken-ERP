import { is, SQL } from 'drizzle-orm';
import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  NotFoundException,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db, type Tx } from '../db/client';
import { attachments } from '../db/schema';
import { exportableFields, toCsv, toXlsx } from './export';
import { renderRecordPdf } from './recordPdf';
import { hasDuplicateCheck } from '../search/search';
import { CurrentUser } from '../auth/auth';
import { ModelDef, resolveOptions, UserContext } from './model';
import { listParams } from './query';
import { ruleMessage, UserError } from './errors';
import { attachmentData, attachmentInfo } from './files';
import { parseEInvoice } from '../inbox/einvoice';
import { renderEInvoice } from '../inbox/einvoice-view';
import { RecordsService } from './records.service';
import { allModels, canSeeField, columns, getModel, hasPermission, PERMISSION_ACTIONS } from './registry';
import { isModelOn, isModuleOn } from './modules';
import { mayNote, modelFor, requiresOk } from './access';
import { arrange, listColumns, listSort, tweakOf } from './views';
import { rulesFor } from './approvals';
import { documentsFor } from './documentCache';

@Controller()
export class RecordsController {
  constructor(private readonly records: RecordsService) {}

  /** Beschreibung aller Modelle, die der Benutzer sehen darf – daraus baut die Oberfläche Menü, Listen und Formulare. */
  @Get('meta')
  meta(@CurrentUser() user: UserContext) {
    return allModels()
      .filter((m) => hasPermission(user.permissions, m.name, 'read') && isModelOn(m.name))
      .map((m) => ({ m, view: arrange(m), cols: listColumns(m) }))
      .map(({ m, view, cols }) => ({
        name: m.name,
        label: m.label,
        labelPlural: m.labelPlural,
        app: m.app,
        icon: m.icon,
        displayField: m.displayField,
        hideInMenu: !!m.hideInMenu,
        defaultView: m.defaultView ?? 'list',
        reloadsMeta: m.reloadsMeta ? true : undefined,
        attachAccept: m.attachAccept === undefined ? undefined : (m.attachAccept ?? ''),
        duplicateCheck: hasDuplicateCheck(m.name) || undefined,
        readonlyIf: m.readonlyIf,
        // Dokumentvorlagen: Auswahl am Knopf „Drucken“
        documents: documentsFor(m.name),
        actions: (m.actions ?? [])
          .filter((a) => hasPermission(user.permissions, m.name, a.permission ?? 'write') && requiresOk(user, a.requires) && (!a.module || isModuleOn(a.module)))
          .map((a) => ({
            key: a.key,
            label: a.label,
            visibleIf: a.visibleIf,
            confirm: a.confirm,
            primary: !!a.primary,
            bulk: a.bulk || undefined,
            hasDefaults: !!a.defaults,
            // Freigaberegel am Knopf: das Formular zeigt die Freigabe-Leiste
            approval: rulesFor(m.name, a.key).length ? true : undefined,
            input: Object.entries(a.input ?? {}).map(([key, f]) => ({ key, label: f.label, type: f.type, required: !!f.required, help: f.help, options: f.options ? resolveOptions(f) : undefined, relation: f.relation, showIf: f.showIf, hidden: f.hidden || undefined, domain: f.domain ? domainMeta(m, f.domain) : undefined })),
          })),
        listActions: (m.listActions ?? [])
          .filter((a) => hasPermission(user.permissions, m.name, a.permission ?? 'read'))
          .map((a) => ({
            key: a.key,
            label: a.label,
            primary: false,
            hasDefaults: !!a.defaults,
            hasHint: a.hint ? true : undefined,
            input: Object.entries(a.input ?? {}).map(([key, f]) => ({ key, label: f.label, type: f.type, required: !!f.required, help: f.help, options: f.options ? resolveOptions(f) : undefined, relation: f.relation, showIf: f.showIf, hidden: f.hidden || undefined, domain: f.domain ? domainMeta(m, f.domain) : undefined })),
          })),
        kanban: m.kanban,
        orgChart: m.orgChart,
        calendar: m.calendar,
        archivable: !!columns(m).active,
        // Formular und Liste wie unter „Anpassen“ eingerichtet (core/views.ts)
        groups: view.groups,
        listColumns: cols,
        defaultSort: listSort(m),
        access: {
          ...Object.fromEntries(PERMISSION_ACTIONS.map(([a]) => [a, hasPermission(user.permissions, m.name, a) && (a !== 'create' || creatable(m))])),
          note: hasPermission(user.permissions, m.name, 'write') || user.permissions.has('notes.write'),
        },
        // Verweise auf ausgeschaltete Module ausblenden
        fields: view.order.map((key) => [key, m.fields[key], tweakOf(m, key)] as const).filter(([, f]) => !f.relation || isModelOn(f.relation)).map(([key, f, t]) => ({
          key,
          label: f.label,
          type: f.type,
          required: !!f.required || !!t.required,
          readonly: !!f.readonly,
          help: t.help ?? f.help,
          maxLength: f.maxLength,
          options: f.options ? resolveOptions(f) : undefined,
          suggestions: f.suggest?.(),
          relation: f.relation,
          inverse: f.inverse,
          list: cols.includes(key),
          search: !!f.search,
          group: view.groupOf.get(key),
          showIf: f.showIf,
          // angepasst: im Formular ausgeblendet bzw. nur unter dieser Bedingung (zusätzlich zu showIf)
          formHidden: t.hidden,
          viewIf: t.showIf,
          hidden: !!f.hidden,
          widget: f.widget,
          domain: f.domain ? domainMeta(m, f.domain) : undefined,
          digits: f.digits,
          custom: f.custom ? true : undefined,
          // Feldrecht: ohne das Recht bleiben die Werte leer (außer in der eigenen Zeile) – die Oberfläche blendet sie dann aus
          restricted: f.restricted ? { canSee: canSeeField(user, f), self: f.restricted.self } : undefined,
          default: t.default !== undefined ? t.default : (f.prefill ?? staticDefault(m, key)),
        })),
      }));
  }

  @Get('models/:model')
  list(@CurrentUser() user: UserContext, @Param('model') model: string, @Query() query: Record<string, string>) {
    const def = this.model(model, user, 'read');
    const limit = Math.min(Math.max(Number(query.limit) || 80, 1), 2000);
    const include = query.include ? query.include.split(',') : undefined;
    // ohne Sortierung in der Adresse: Standardsortierung aus „Liste anpassen“, sonst die des Bereichs
    return this.records.list(def, user, { ...listParams(query), sort: query.sort || listSort(def), limit, include });
  }

  /**
   * Spalten des Boards (z. B. Aufgabenphasen): Name und Reihenfolge sieht jeder, der die Karten sieht – auch ohne Leserecht
   * auf die Phasen selbst (z. B. Monteur). Ohne sie bliebe sein Board leer.
   */
  @Get('models/:model/kanban-columns')
  async kanbanColumns(@CurrentUser() user: UserContext, @Param('model') model: string) {
    const def = this.model(model, user, 'read');
    const relation = def.kanban && def.fields[def.kanban.groupBy]?.relation;
    const target = relation && isModelOn(relation) ? getModel(relation) : undefined;
    if (!target) throw new NotFoundException({ message: 'Dieser Bereich hat kein Board mit Phasen' });
    const { items } = await this.records.list(target, user, { ...listParams({}), sort: listSort(target), limit: 200 });
    return items.map((r) => ({ id: r.id, title: String(r[target.displayField] ?? ''), folded: !!r.folded, closed: !!r.closed }));
  }

  /** Excel- oder CSV-Export mit denselben Filtern wie die Liste; optional nur ausgewählte Zeilen und Spalten. */
  @Get('models/:model/export')
  async export(
    @CurrentUser() user: UserContext,
    @Param('model') model: string,
    @Query() query: Record<string, string>,
    @Res() res: Response,
  ) {
    const def = this.model(model, user, 'read');
    const params = listParams(query);
    params.sort ||= listSort(def);
    if (query.ids) params.filters.id = query.ids;
    const { items, total } = await this.records.list(def, user, { ...params, offset: 0, limit: EXPORT_LIMIT });
    // nicht stillschweigend abschneiden: eine unvollständige Liste sähe in Excel vollständig aus
    if (total > items.length) {
      throw new UserError(`Der Export umfasst ${total.toLocaleString('de-DE')} Datensätze, möglich sind ${EXPORT_LIMIT.toLocaleString('de-DE')}. Bitte die Liste filtern und in Teilen exportieren.`, 400);
    }
    const fields = exportableFields(def, query.columns ? query.columns.split(',') : undefined);
    const csv = query.format === 'csv';
    const body = csv ? toCsv(fields, items) : await toXlsx(def, fields, items);
    const name = `${def.labelPlural}_${new Date().toISOString().slice(0, 10)}.${csv ? 'csv' : 'xlsx'}`;
    res
      .status(200)
      .set({
        'content-type': csv ? 'text/csv; charset=utf-8' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'content-disposition': contentDisposition(name),
      })
      .send(body);
  }

  /** Mehrere Datensätze auf einmal archivieren, wiederherstellen oder löschen. */
  @Post('models/:model/bulk')
  @HttpCode(200)
  async bulk(@CurrentUser() user: UserContext, @Param('model') model: string, @Body() body: unknown) {
    const { ids, action } = bulkSchema.parse(body);
    const def = this.model(model, user, action === 'delete' ? 'delete' : 'write');
    const { done, failed } = await this.records.bulk(def, user, ids, action);
    const errors = failed.map(({ id, error: err }) => {
      const r = (err as { getResponse?: () => { message?: string } }).getResponse?.();
      const pgCode = (err as { cause?: { code?: string } }).cause?.code;
      return { id, message: r?.message ?? ruleMessage(err) ?? (pgCode === '23503' ? 'Wird noch verwendet' : 'Fehler') };
    });
    return { done, errors };
  }

  /** Eine Aktion (bulk) für mehrere ausgewählte Datensätze, jeden für sich – was scheitert, wird gemeldet */
  @Post('models/:model/bulk-action')
  @HttpCode(200)
  async bulkAction(@CurrentUser() user: UserContext, @Param('model') model: string, @Body() body: unknown) {
    const { ids, key, input } = bulkActionSchema.parse(body);
    const def = this.model(model, user, 'read');
    const action = def.actions?.find((a) => a.key === key && a.bulk);
    if (!action) throw new NotFoundException({ message: `Aktion "${key}" gibt es nicht für mehrere Datensätze` });
    this.model(model, user, action.permission ?? 'write');
    if (!requiresOk(user, action.requires)) throw new ForbiddenException({ message: 'Keine Berechtigung' });
    const { done, failed } = await this.records.bulkAction(def, user, ids, key, input ?? {});
    const errors = failed.map(({ id, error: err }) => {
      const r = (err as { getResponse?: () => { message?: string } }).getResponse?.();
      return { id, message: r?.message ?? ruleMessage(err) ?? 'Fehler' };
    });
    return { done, errors };
  }

  /* ───────────── Notizen, Anhänge, Aktionen ───────────── */

  @Post('models/:model/:id/notes')
  async note(@CurrentUser() user: UserContext, @Param('model') model: string, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    const { text } = z.object({ text: z.string() }).parse(body);
    // Notizen: Bearbeiten-Recht am Modell oder Lesen + „notes.write“ (z. B. Dienstzugang); gesperrte Datensätze nie
    const def = this.model(model, user, 'read');
    if (!mayNote(user, def)) {
      throw new ForbiddenException({ message: 'Dafür fehlen Ihnen die Rechte' });
    }
    await this.records.addNote(def, user, id, text);
    return { ok: true };
  }

  @Get('models/:model/:id/attachments')
  listAttachments(@CurrentUser() user: UserContext, @Param('model') model: string, @Param('id', ParseIntPipe) id: number) {
    return this.records.listAttachments(this.model(model, user, 'read'), user, id);
  }

  @Post('models/:model/:id/attachments')
  async addAttachment(@CurrentUser() user: UserContext, @Param('model') model: string, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    const f = z
      .object({ name: z.string().trim().min(1).max(255), mimeType: z.string().max(100), data: z.string().min(1) })
      .parse(body);
    const data = Buffer.from(f.data, 'base64');
    if (data.length > MAX_FILE) throw new UserError(`Datei zu groß (höchstens ${MAX_FILE / 1024 / 1024} MB)`, 413);
    const newId = await this.records.addAttachment(this.model(model, user, 'write'), user, id, { name: f.name, mimeType: f.mimeType || 'application/octet-stream', data });
    return { id: newId };
  }

  @Get('attachments/:id')
  async attachment(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Res() res: Response) {
    const a = await attachmentInfo(id);
    if (!a) throw new NotFoundException({ message: 'Datei nicht gefunden' });
    const def = this.model(a.model, user, 'read');
    await this.records.assertVisible(def, user, a.recordId);
    const data = await attachmentData(id);
    if (!data) throw new NotFoundException({ message: 'Datei nicht gefunden' });
    // Nur Bilder und PDFs im Browser anzeigen; alles andere (auch HTML/SVG) nur herunterladen
    const inline = /^image\/(png|jpeg|gif|webp)$|^application\/pdf$/.test(a.mimeType);
    res
      .status(200)
      .set({
        'content-type': inline ? a.mimeType : 'application/octet-stream',
        'content-disposition': contentDisposition(a.name, inline ? 'inline' : 'attachment'),
        'cache-control': 'private, max-age=3600',
        'x-content-type-options': 'nosniff',
      })
      .send(data);
  }

  /** Lesbare Ansicht einer angehängten E-Rechnung (XRechnung/ZUGFeRD-XML) als PDF */
  @Get('attachments/:id/view')
  async attachmentView(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Res() res: Response) {
    const a = await attachmentInfo(id);
    if (!a) throw new NotFoundException({ message: 'Datei nicht gefunden' });
    const def = this.model(a.model, user, 'read');
    await this.records.assertVisible(def, user, a.recordId);
    const data = await attachmentData(id);
    if (!data) throw new NotFoundException({ message: 'Datei nicht gefunden' });
    const einvoice = parseEInvoice(data);
    if (!einvoice) throw new UserError('Die Datei ist keine E-Rechnung (XRechnung oder ZUGFeRD-XML)', 415);
    const pdf = await renderEInvoice(einvoice, a.name);
    res
      .status(200)
      .set({
        'content-type': 'application/pdf',
        'content-disposition': contentDisposition(`${a.name.replace(/\.xml$/i, '')}-Ansicht.pdf`, 'inline'),
        'cache-control': 'private, max-age=3600',
        'x-content-type-options': 'nosniff',
      })
      .send(pdf);
  }

  @Delete('attachments/:id')
  @HttpCode(204)
  async deleteAttachment(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    const [a] = await db.select({ model: attachments.model, recordId: attachments.recordId, purpose: attachments.purpose, name: attachments.name }).from(attachments).where(eq(attachments.id, id));
    if (!a) throw new NotFoundException({ message: 'Datei nicht gefunden' });
    const def = this.model(a.model, user, 'write');
    this.records.assertNotLocked(def, await this.records.assertVisible(def, user, a.recordId));
    if (a.purpose === 'signature') throw new UserError('Unterschriften können nicht gelöscht werden', 409);
    await db.delete(attachments).where(eq(attachments.id, id));
    await this.records.audit(db, def, a.recordId, 'detach', user, { name: a.name });
  }

  /** Aktionen ohne Datensatz (Listenansicht), z. B. DATEV-Export */
  @Get('models/:model/list-actions/:key/defaults')
  listActionDefaults(@CurrentUser() user: UserContext, @Param('model') model: string, @Param('key') key: string) {
    const def = this.model(model, user, 'read');
    return def.listActions?.find((a) => a.key === key)?.defaults?.() ?? {};
  }

  /** Hinweis im Dialog, passend zur bisherigen Eingabe (JSON) */
  @Get('models/:model/list-actions/:key/hint')
  async listActionHint(@CurrentUser() user: UserContext, @Param('model') model: string, @Param('key') key: string, @Query('input') input?: string) {
    const action = getModel(model)?.listActions?.find((a) => a.key === key);
    this.model(model, user, action?.permission ?? 'read');
    let values: unknown;
    try {
      values = JSON.parse(input || '{}');
    } catch {
      throw new UserError('Ungültige Eingabe', 400);
    }
    return { hint: (await action?.hint?.((values ?? {}) as Record<string, unknown>, { tx: db as unknown as Tx, user })) ?? null };
  }

  @Post('models/:model/list-actions/:key')
  @HttpCode(200)
  listAction(@CurrentUser() user: UserContext, @Param('model') model: string, @Param('key') key: string, @Body() body: unknown) {
    const action = getModel(model)?.listActions?.find((a) => a.key === key);
    return this.records.runListAction(this.model(model, user, action?.permission ?? 'read'), user, key, body);
  }

  @Get('models/:model/:id/actions/:key/defaults')
  actionDefaults(
    @CurrentUser() user: UserContext,
    @Param('model') model: string,
    @Param('id', ParseIntPipe) id: number,
    @Param('key') key: string,
  ) {
    return this.records.actionDefaults(this.model(model, user, 'read'), user, id, key);
  }

  @Post('models/:model/:id/actions/:key')
  @HttpCode(200)
  action(
    @CurrentUser() user: UserContext,
    @Param('model') model: string,
    @Param('id', ParseIntPipe) id: number,
    @Param('key') key: string,
    @Body() body: unknown,
  ) {
    const def = getModel(model);
    const action = def?.actions?.find((a) => a.key === key);
    if (action && !requiresOk(user, action.requires)) throw new ForbiddenException('Keine Berechtigung');
    return this.records.runAction(this.model(model, user, action?.permission ?? 'write'), user, id, key, body);
  }

  /** PDF des Datensatzes (Beleg oder Stammdatenblatt); ?document=<Nummer> = Dokumentvorlage des Bereichs */
  @Get('models/:model/:id/pdf')
  async pdf(
    @CurrentUser() user: UserContext,
    @Param('model') model: string,
    @Param('id', ParseIntPipe) id: number,
    @Query('document', new ParseIntPipe({ optional: true })) document: number | undefined,
    @Res() res: Response,
  ) {
    const def = this.model(model, user, 'read');
    const { buf, fileName } = await renderRecordPdf(this.records, def, user, id, document);
    res.status(200).set({ 'content-type': 'application/pdf', 'content-disposition': contentDisposition(fileName, 'inline') }).send(buf);
  }

  @Get('models/:model/:id')
  read(@CurrentUser() user: UserContext, @Param('model') model: string, @Param('id', ParseIntPipe) id: number) {
    return this.records.read(this.model(model, user, 'read'), user, id);
  }

  @Get('models/:model/:id/history')
  history(@CurrentUser() user: UserContext, @Param('model') model: string, @Param('id', ParseIntPipe) id: number) {
    return this.records.history(this.model(model, user, 'read'), user, id);
  }

  @Post('models/:model')
  create(@CurrentUser() user: UserContext, @Param('model') model: string, @Body() body: unknown) {
    return this.records.create(this.model(model, user, 'create'), user, body);
  }

  @Patch('models/:model/:id')
  update(
    @CurrentUser() user: UserContext,
    @Param('model') model: string,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: unknown,
    @Headers('x-kraken-base-updated-at') base?: string,
  ) {
    // offline vorgemerkte Änderungen schicken den Stand mit, auf dem sie beruhen (sonst überschreiben sich zwei Geräte)
    return this.records.update(this.model(model, user, 'write'), user, id, body, { baseUpdatedAt: base || undefined });
  }

  @Delete('models/:model/:id')
  @HttpCode(204)
  async remove(@CurrentUser() user: UserContext, @Param('model') model: string, @Param('id', ParseIntPipe) id: number) {
    await this.records.remove(this.model(model, user, 'delete'), user, id);
  }

  private model(name: string, user: UserContext, action: string): ModelDef {
    return modelFor(name, user, action);
  }

}

/** Fester Standardwert der Spalte (z. B. true, 'DE', '19') als Vorbelegung für neue Datensätze. */
/**
 * Lässt sich der Bereich im Formular anlegen? Nicht, wenn es dort nichts einzugeben gibt oder ein Pflichtfeld nur lesbar ist
 * (Kontoauszüge, Postausgang, Protokolle … füllt der Ablauf) – dann bietet die Oberfläche kein „Neu“ an.
 */
function creatable(m: ModelDef): boolean {
  if (m.madeByFlow) return false;
  const fields = Object.entries(m.fields).filter(([, f]) => f.type !== 'one2many');
  return fields.some(([, f]) => !f.readonly) && !fields.some(([k, f]) => f.required && f.readonly && !columns(m)[k]?.hasDefault);
}

function staticDefault(m: ModelDef, key: string): unknown {
  const col = columns(m)[key];
  if (!col?.hasDefault || col.default === undefined || is(col.default, SQL)) return undefined;
  // Auswahl über einer Zahlenspalte (z. B. Abrechnung alle 12 Monate): Die Werte einer Auswahl sind Text
  return m.fields[key]?.type === 'selection' && typeof col.default === 'number' ? String(col.default) : col.default;
}

const EXPORT_LIMIT = 20_000;
const MAX_FILE = 15 * 1024 * 1024;

const bulkActionSchema = z.object({
  ids: z.array(z.number().int().positive()).min(1).max(500),
  key: z.string().min(1).max(50),
  input: z.record(z.string(), z.unknown()).optional(),
});

const bulkSchema = z.object({
  ids: z.array(z.number().int().positive()).min(1).max(1000),
  action: z.enum(['archive', 'unarchive', 'delete']),
});

/** Auswahl einschränken: { Zielfeld: 'feld' | 'feld.feldImVerknüpften' | '=wert' } → wie die Oberfläche den Wert findet */
function domainMeta(m: ModelDef, domain: Record<string, string>) {
  return Object.entries(domain).map(([target, path]) => {
    if (path.startsWith('=')) return { target, field: '', value: path.slice(1) };
    const [field, via] = path.split('.');
    return { target, field, via: via ? { model: m.fields[field]?.relation ?? '', field: via } : undefined };
  });
}

/** Dateiname mit Umlauten korrekt übertragen (RFC 6266). */
function contentDisposition(name: string, type: 'attachment' | 'inline' = 'attachment') {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** Zusatzrecht einer Aktion („modell.recht“) */
