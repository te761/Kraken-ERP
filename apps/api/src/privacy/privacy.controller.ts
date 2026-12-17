/**
 * Datenschutz (Seite Einstellungen › Datenschutz), Recht „privacy.manage“:
 *  - GET  /api/privacy/search?q=        Kontakte, Mitarbeiter, Leads und Tickets ohne Kontakt (Name, Nummer oder E-Mail)
 *  - GET  /api/privacy/subject/:model/:id  Übersicht: Aufbewahrung, offene Vorgänge, wo Daten stehen
 *  - POST /api/privacy/export           { model, id, reason? } → ZIP (Datenauskunft.html/.json, Dateien), protokolliert
 *  - POST /api/privacy/anonymize        { items: [{ model, id }], reason, despiteRetention? } – eine Person: Fehler als
 *                                       Antwort (409), mehrere: Ergebnis je Person
 *  - GET  /api/privacy/due              Löschvorschläge (Fristen abgelaufen, nichts offen)
 *  - GET  /api/privacy/log              Protokoll (ohne Namen)
 */
import { Body, Controller, ForbiddenException, Get, HttpCode, Param, ParseIntPipe, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth';
import type { UserContext } from '../core/model';
import { hasPermission } from '../core/registry';
import { RecordsService } from '../core/records.service';
import { anonymizeMany, anonymizeOne, buildExport, dueList, logExport, logList, search, SUBJECT_MODELS, subjectInfo } from './privacy';

function mayManage(user: UserContext) {
  if (!hasPermission(user.permissions, 'privacy', 'manage')) throw new ForbiddenException({ message: 'Keine Berechtigung für Datenschutz' });
}

const model = z.enum(SUBJECT_MODELS);
const exportSchema = z.object({ model, id: z.number().int().positive(), reason: z.string().trim().max(500).optional() });
const anonymizeSchema = z.object({
  items: z
    .array(z.object({ model, id: z.number().int().positive() }))
    .min(1)
    .max(200),
  reason: z.string().trim().min(3, 'Bitte einen Grund angeben (z. B. Löschantrag vom …, Frist abgelaufen)').max(500),
  despiteRetention: z.boolean().optional(),
});

function contentDisposition(name: string) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

@Controller('privacy')
export class PrivacyController {
  constructor(private readonly records: RecordsService) {}

  @Get('search')
  find(@CurrentUser() user: UserContext, @Query('q') q?: string) {
    mayManage(user);
    return search(this.records, user, String(q ?? '').slice(0, 200));
  }

  @Get('subject/:model/:id')
  subject(@CurrentUser() user: UserContext, @Param('model') m: string, @Param('id', ParseIntPipe) id: number) {
    mayManage(user);
    return subjectInfo(this.records, user, model.parse(m), id);
  }

  @Post('export')
  async export(@CurrentUser() user: UserContext, @Body() body: unknown, @Res() res: Response) {
    mayManage(user);
    const p = exportSchema.parse(body);
    const out = await buildExport(this.records, user, p.model, p.id);
    await logExport(user, p.model, p.id, out.ref, out.companyId, p.reason || null, out.details);
    res
      .status(200)
      .set({
        'content-type': 'application/zip',
        'content-disposition': contentDisposition(out.fileName),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      })
      .send(out.buf);
  }

  @Post('anonymize')
  @HttpCode(200)
  async anonymize(@CurrentUser() user: UserContext, @Body() body: unknown) {
    mayManage(user);
    const p = anonymizeSchema.parse(body);
    if (p.items.length === 1) {
      const [it] = p.items;
      const message = await anonymizeOne(this.records, user, it.model, it.id, p.reason, !!p.despiteRetention);
      return { results: [{ ...it, ok: true, message }], done: 1 };
    }
    return anonymizeMany(this.records, user, p.items, p.reason, !!p.despiteRetention);
  }

  @Get('due')
  due(@CurrentUser() user: UserContext) {
    mayManage(user);
    return dueList(user);
  }

  @Get('log')
  log(@CurrentUser() user: UserContext) {
    mayManage(user);
    return logList(user);
  }
}
