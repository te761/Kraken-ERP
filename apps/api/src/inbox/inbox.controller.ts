/**
 * Mails auch ohne SMTP einliefern, z. B. aus Node-RED (Baustein „E-Mail abrufen“ per IMAP) oder einem anderen Dienst:
 * POST /api/inbox/messages { raw: "<.eml als Base64>", to?: [...] } – Recht „inbox_message.create“ (API-Schlüssel).
 */
import { Body, Controller, ForbiddenException, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { hasPermission } from '../core/registry';
import { processMessage, queueMessage, storeMail } from './intake';
import { ModuleOn } from '../core/modules';

const BODY = z.object({ raw: z.string().min(10), from: z.string().max(320).nullish(), to: z.array(z.string().max(320)).max(50).default([]) });

@ModuleOn('vendor_bills')
@Controller('inbox')
export class InboxController {
  @Post('messages')
  async deliver(@CurrentUser() user: UserContext, @Body() body: unknown, @Query('wait') wait?: string) {
    if (!hasPermission(user.permissions, 'inbox_message', 'create')) throw new ForbiddenException('Keine Berechtigung');
    const r = BODY.safeParse(body);
    if (!r.success) throw new UserError('Bitte die E-Mail als Base64 in „raw“ senden', 400);
    const raw = Buffer.from(r.data.raw, 'base64');
    const to = r.data.to.length ? r.data.to : [...raw.subarray(0, 64 * 1024).toString('latin1').matchAll(/^(?:To|Delivered-To|X-Original-To):.*?([\w.+-]+@[\w.-]+)/gim)].map((m) => m[1]);
    const { id, duplicate } = await storeMail(raw, { from: r.data.from ?? null, to });
    if (duplicate) return { id, duplicate: true };
    if (wait) return { id, duplicate: false, ...(await queueMessage(id)) };
    void queueMessage(id);
    return { id, duplicate: false, state: 'new' };
  }

  /** erneut verarbeiten (z. B. nachdem der Lieferant als Kontakt angelegt wurde) */
  @Post('messages/reprocess')
  async reprocess(@CurrentUser() user: UserContext, @Body() body: { id?: number }) {
    if (!hasPermission(user.permissions, 'inbox_message', 'write')) throw new ForbiddenException('Keine Berechtigung');
    if (!Number.isInteger(body?.id)) throw new UserError('id fehlt', 400);
    return processMessage(body.id!);
  }
}
