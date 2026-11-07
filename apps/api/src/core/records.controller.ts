import { is, SQL } from 'drizzle-orm';
import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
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
import { db } from '../db/client';
import { attachments, companies } from '../db/schema';
import { exportableFields, toCsv, toXlsx } from './export';
import { renderLetter, recordSheet } from './pdf';
import { CurrentUser } from '../auth/auth';
import { ModelDef, resolveOptions, UserContext } from './model';
import { ListParams } from './records.service';
import { UserError } from './errors';
import { parseEInvoice } from '../inbox/einvoice';
import { renderEInvoice } from '../inbox/einvoice-view';
import { RecordsService } from './records.service';
import { allModels, columns, getModel, hasPermission, PERMISSION_ACTIONS } from './registry';
import { isModelOn, isModuleOn } from './modules';

@Controller()
export class RecordsController {
  constructor(private readonly records: RecordsService) {}

  /** Beschreibung aller Modelle, die der Benutzer sehen darf – daraus baut die Oberfläche Menü, Listen und Formulare. */
  @Get('meta')
  meta(@CurrentUser() user: UserContext) {
    return allModels()
      .filter((m) => hasPermission(user.permissions, m.name, 'read') && isModelOn(m.name))
      .map((m) => ({
        name: m.name,
        label: m.label,
        labelPlural: m.labelPlural,
        app: m.app,
        icon: m.icon,
        displayField: m.displayField,
        hideInMenu: !!m.hideInMenu,
        defaultView: m.defaultView ?? 'list',
        reloadsMeta: m.reloadsMeta ? true : undefined,
        readonlyIf: m.readonlyIf,
        actions: (m.actions ?? [])
          .filter((a) => hasPermission(user.permissions, m.name, a.permission ?? 'write') && requiresOk(user, a.requires) && (!a.module || isModuleOn(a.module)))
          .map((a) => ({
            key: a.key,
            label: a.label,
            visibleIf: a.visibleIf,
            confirm: a.confirm,
            primary: !!a.primary,
            hasDefaults: !!a.defaults,
            input: Object.entries(a.input ?? {}).map(([key, f]) => ({ key, label: f.label, type: f.type, required: !!f.required, help: f.help, options: f.options ? resolveOptions(f) : undefined, relation: f.relation, showIf: f.showIf, domain: f.domain ? domainMeta(m, f.domain) : undefined })),
          })),
        listActions: (m.listActions ?? [])
          .filter((a) => hasPermission(user.permissions, m.name, a.permission ?? 'read'))
          .map((a) => ({
            key: a.key,
            label: a.label,
            primary: false,
            hasDefaults: !!a.defaults,
            input: Object.entries(a.input ?? {}).map(([key, f]) => ({ key, label: f.label, type: f.type, required: !!f.required, help: f.help, options: f.options ? resolveOptions(f) : undefined, relation: f.relation, showIf: f.showIf, domain: f.domain ? domainMeta(m, f.domain) : undefined })),
          })),
        kanban: m.kanban,
        orgChart: m.orgChart,
        calendar: m.calendar,
        archivable: !!columns(m).active,
        groups: m.groups ?? [],
        access: Object.fromEntries(PERMISSION_ACTIONS.map(([a]) => [a, hasPermission(user.permissions, m.name, a)])),
        // Verweise auf ausgeschaltete Module ausblenden
        fields: Object.entries(m.fields).filter(([, f]) => !f.relation || isModelOn(f.relation)).map(([key, f]) => ({
          key,
          label: f.label,
          type: f.type,
          required: !!f.required,
          readonly: !!f.readonly,
          help: f.help,
          maxLength: f.maxLength,
          options: f.options ? resolveOptions(f) : undefined,
          relation: f.relation,
          inverse: f.inverse,
          list: !!f.list,
          search: !!f.search,
          group: f.group,
          showIf: f.showIf,
          hidden: !!f.hidden,
          widget: f.widget,
          domain: f.domain ? domainMeta(m, f.domain) : undefined,
          digits: f.digits,
          custom: f.custom ? true : undefined,
          default: staticDefault(m, key),
        })),
      }));
  }

  @Get('models/:model')
  list(@CurrentUser() user: UserContext, @Param('model') model: string, @Query() query: Record<string, string>) {
    const def = this.model(model, user, 'read');
    const limit = Math.min(Math.max(Number(query.limit) || 80, 1), 2000);
    const include = query.include ? query.include.split(',') : undefined;
    return this.records.list(def, user, { ...listParams(query), limit, include });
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
    if (query.ids) params.filters.id = query.ids;
    const { items } = await this.records.list(def, user, { ...params, offset: 0, limit: EXPORT_LIMIT });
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
    const errors: { id: number; message: string }[] = [];
    let done = 0;
    for (const id of ids) {
      try {
        if (action === 'delete') await this.records.remove(def, user, id);
        else await this.records.update(def, user, id, { active: action === 'unarchive' });
        done++;
      } catch (err) {
        const r = (err as { getResponse?: () => { message?: string } }).getResponse?.();
        const pgCode = (err as { cause?: { code?: string } }).cause?.code;
        errors.push({
          id,
          message: r?.message ?? (pgCode === '23503' ? 'Wird noch verwendet' : 'Fehler'),
        });
      }
    }
    return { done, errors };
  }

  /* ───────────── Notizen, Anhänge, Aktionen ───────────── */

  @Post('models/:model/:id/notes')
  async note(@CurrentUser() user: UserContext, @Param('model') model: string, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    const { text } = z.object({ text: z.string() }).parse(body);
    await this.records.addNote(this.model(model, user, 'read'), user, id, text);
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
    const [a] = await db.select().from(attachments).where(eq(attachments.id, id));
    if (!a) throw new NotFoundException({ message: 'Datei nicht gefunden' });
    const def = this.model(a.model, user, 'read');
    await this.records.assertVisible(def, user, a.recordId);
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
      .send(a.data);
  }

  /** Lesbare Ansicht einer angehängten E-Rechnung (XRechnung/ZUGFeRD-XML) als PDF */
  @Get('attachments/:id/view')
  async attachmentView(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Res() res: Response) {
    const [a] = await db.select().from(attachments).where(eq(attachments.id, id));
    if (!a) throw new NotFoundException({ message: 'Datei nicht gefunden' });
    const def = this.model(a.model, user, 'read');
    await this.records.assertVisible(def, user, a.recordId);
    const einvoice = parseEInvoice(a.data);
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

  /** Stammdatenblatt als PDF nach DIN 5008. */
  @Get('models/:model/:id/pdf')
  async pdf(
    @CurrentUser() user: UserContext,
    @Param('model') model: string,
    @Param('id', ParseIntPipe) id: number,
    @Res() res: Response,
  ) {
    const def = this.model(model, user, 'read');
    const row = await this.records.read(def, user, id);
    if (def.pdfDocument) {
      const doc = await def.pdfDocument(row, { tx: db, user });
      const companyIdDoc = typeof row.companyId === 'number' ? row.companyId : user.companyId;
      const [comp] = await db.select().from(companies).where(eq(companies.id, companyIdDoc));
      const buf = doc.archived ?? (await renderLetter({ company: comp, recipient: doc.recipient, info: doc.info, subject: doc.subject, body: doc.body }));
      res
        .status(200)
        .set({ 'content-type': 'application/pdf', 'content-disposition': contentDisposition(doc.fileName, 'inline') })
        .send(buf);
      return;
    }
    const children = [];
    for (const [key, f] of Object.entries(def.fields)) {
      if (f.type !== 'one2many') continue;
      const target = getModel(f.relation!)!;
      if (!hasPermission(user.permissions, target.name, 'read')) continue;
      const { items } = await this.records.list(target, user, {
        filters: { [f.inverse!]: String(id) },
        active: 'true',
        limit: 100,
        offset: 0,
      });
      children.push({ key, def: target, inverse: f.inverse!, rows: items });
    }
    const companyId = typeof row.companyId === 'number' && def.name !== 'company' ? row.companyId : user.companyId;
    const [company] = await db.select().from(companies).where(eq(companies.id, def.name === 'company' ? id : companyId));
    const display = String(row[def.displayField] ?? `#${id}`);
    const numberKey = ['ref', 'personnelNumber', 'defaultCode', 'code'].find((k) => row[k]);
    const info: [string, string][] = [
      ['Datum', new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Europe/Berlin' }).format(new Date())],
      ...(numberKey ? [[def.fields[numberKey].label, String(row[numberKey])] as [string, string]] : []),
      ['Erstellt von', user.name],
    ];
    const pdf = await renderLetter({
      company,
      recipient: (def.pdfAddress?.(row) ?? []).filter((l): l is string => !!l && l.trim() !== ''),
      info,
      subject: `Stammdatenblatt ${def.label}: ${display}`,
      body: [...recordSheet(def, row, children), ...((await def.pdfAppend?.(row, { tx: db })) ?? [])],
    });
    res
      .status(200)
      .set({
        'content-type': 'application/pdf',
        'content-disposition': contentDisposition(`${def.label}_${display}.pdf`, 'inline'),
      })
      .send(pdf);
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
  ) {
    return this.records.update(this.model(model, user, 'write'), user, id, body);
  }

  @Delete('models/:model/:id')
  @HttpCode(204)
  async remove(@CurrentUser() user: UserContext, @Param('model') model: string, @Param('id', ParseIntPipe) id: number) {
    await this.records.remove(this.model(model, user, 'delete'), user, id);
  }

  private model(name: string, user: UserContext, action: string): ModelDef {
    const def = getModel(name);
    if (!def) throw new NotFoundException({ message: `Unbekanntes Modell "${name}"` });
    if (!isModelOn(def.name)) throw new NotFoundException({ message: `${def.labelPlural}: Modul ist ausgeschaltet` });
    if (!hasPermission(user.permissions, def.name, action)) {
      throw new ForbiddenException({ message: 'Dafür fehlen Ihnen die Rechte' });
    }
    return def;
  }
}

/** Fester Standardwert der Spalte (z. B. true, 'DE', '19') als Vorbelegung für neue Datensätze. */
function staticDefault(m: ModelDef, key: string): unknown {
  const col = columns(m)[key];
  if (!col?.hasDefault || col.default === undefined || is(col.default, SQL)) return undefined;
  return col.default;
}

const EXPORT_LIMIT = 20_000;
const MAX_FILE = 15 * 1024 * 1024;

const bulkSchema = z.object({
  ids: z.array(z.number().int().positive()).min(1).max(1000),
  action: z.enum(['archive', 'unarchive', 'delete']),
});

/** Gemeinsame Auswertung der Listen-Parameter: q, f.<feld>, active, sort, offset. */
function listParams(query: Record<string, string>): Omit<ListParams, 'limit'> {
  const filters: Record<string, string> = {};
  for (const [k, v] of Object.entries(query)) if (k.startsWith('f.')) filters[k.slice(2)] = String(v);
  const active = query.active === 'false' || query.active === 'all' ? query.active : 'true';
  return { q: query.q, filters, active, sort: query.sort, offset: Math.max(Number(query.offset) || 0, 0) };
}

/** Dateiname mit Umlauten korrekt übertragen (RFC 6266). */
/** Auswahl einschränken: { Zielfeld: 'feld' | 'feld.feldImVerknüpften' } → wie die Oberfläche den Wert findet */
function domainMeta(m: ModelDef, domain: Record<string, string>) {
  return Object.entries(domain).map(([target, path]) => {
    const [field, via] = path.split('.');
    return { target, field, via: via ? { model: m.fields[field]?.relation ?? '', field: via } : undefined };
  });
}

function contentDisposition(name: string, type: 'attachment' | 'inline' = 'attachment') {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** Zusatzrecht einer Aktion („modell.recht“) */
function requiresOk(user: UserContext, requires?: string) {
  if (!requires) return true;
  const [model, action] = requires.split('.');
  return hasPermission(user.permissions, model, action);
}
