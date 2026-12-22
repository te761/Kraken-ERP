/**
 * Automatisierungen über HTTP:
 *  POST /api/hooks/<pfad>          Webformular (öffentlich): Felder als JSON oder Formular (application/x-www-form-urlencoded).
 *                                  Antwort { ok: true, nummer } bzw. 400 { ok: false, fehler }; mit „Weiterleitung“ in der Regel
 *                                  303 zur angegebenen Seite (bei Fehlern mit ?fehler=…). Begrenzt je Formular und je Absender.
 *  POST /api/automations/<id>/run  von Hand ausführen ({ recordId } bei Datensatz-Auslösern) – Recht automation.write
 *  GET  /api/automations/info      Angaben für den Editor: Bereiche mit Ereignissen, Rollen, Adresse der Webformulare
 */
import { Body, Controller, ForbiddenException, Get, HttpCode, Options, Param, ParseIntPipe, Post, Req, Res } from '@nestjs/common';
import { asc, eq } from 'drizzle-orm';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { CurrentUser, Public } from '../auth/auth';
import { appUrl } from '../auth/sso';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { allModels, hasPermission, isAreaModel } from '../core/registry';
import { db } from '../db/client';
import { roles } from '../db/schema';
import { AutomationService, MAX_DEPTH } from './engine';
import { eventModels } from './eventModels';

/** Anfragen je Minute: je Formular, je Absender (Adresse) */
const PER_PATH = Number(process.env.HOOK_LIMIT_PATH ?? 30);
const PER_IP = Number(process.env.HOOK_LIMIT_IP ?? 10);
const hits = new Map<string, number[]>();

function limited(key: string, max: number): boolean {
  const now = Date.now();
  const list = (hits.get(key) ?? []).filter((t) => now - t < 60_000);
  list.push(now);
  hits.set(key, list);
  if (hits.size > 10_000) for (const [k, v] of hits) if (!v.some((t) => now - t < 60_000)) hits.delete(k);
  return list.length > max;
}

const MAX_FIELDS = 100;
const MAX_VALUE = 10_000;

/** Felder des Formulars als einfache Texte: verschachtelte Angaben als a_b, Listen durch Komma getrennt */
export function flattenInput(body: unknown): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  let n = 0;
  const walk = (v: unknown, key: string, depth: number) => {
    if (n >= MAX_FIELDS || v === null || v === undefined || depth > 4) return;
    if (Array.isArray(v)) {
      if (!/^[\w-]{1,60}$/.test(key)) return;
      out[key] = v.filter((x) => x !== null && typeof x !== 'object').map(String).join(', ').slice(0, MAX_VALUE);
      n++;
      return;
    }
    if (typeof v === 'object') {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) walk(x, key ? `${key}_${k}` : k, depth + 1);
      return;
    }
    if (!/^[\w-]{1,60}$/.test(key)) return;
    out[key] = String(v).slice(0, MAX_VALUE);
    n++;
  };
  if (body && typeof body === 'object' && !Array.isArray(body)) walk(body, '', 0);
  return out;
}

const cors = (res: Response) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '600');
};

const RUN = z.object({ recordId: z.coerce.number().int().positive().optional() });

@Controller()
export class AutomationController {
  constructor(private readonly engine: AutomationService) {}

  @Public()
  @Options('hooks/:path')
  preflight(@Res() res: Response) {
    cors(res);
    res.status(204).end();
  }

  @Public()
  @Post('hooks/:path')
  async hook(@Param('path') path: string, @Body() body: unknown, @Req() req: Request, @Res() res: Response) {
    cors(res);
    const fail = (status: number, fehler: string, redirect?: string) => {
      if (redirect) return res.redirect(303, `${redirect}${redirect.includes('?') ? '&' : '?'}fehler=${encodeURIComponent(fehler)}`);
      return res.status(status).json({ ok: false, fehler });
    };
    if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(path)) return fail(404, 'Unbekanntes Formular');
    if (limited(`p:${path}`, PER_PATH) || limited(`i:${req.ip ?? '-'}`, PER_IP)) return fail(429, 'Zu viele Anfragen – bitte in einer Minute erneut versuchen');
    const { rule, spec, result } = await this.engine.webhook(path, flattenInput(body));
    if (!rule) return fail(404, 'Unbekanntes Formular');
    // ohne „Schritt 1 (Datensatz anlegen):“ und Fehlerkennung – wer das Formular absendet, braucht nur den Grund
    if (!result.ok) return fail(400, result.message.replace(/^Schritt \d+ \([^)]*\): /, '').replace(/ \[[0-9a-f]+\]$/, ''), spec?.redirect || undefined);
    if (spec?.redirect) return res.redirect(303, spec.redirect);
    return res.status(200).json({ ok: true, ...(result.nummer !== undefined ? { nummer: result.nummer } : {}) });
  }

  @Post('automations/:id/run')
  @HttpCode(200)
  async run(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Body() body: unknown) {
    if (!hasPermission(user.permissions, 'automation', 'write')) throw new ForbiddenException({ message: 'Dafür fehlen Ihnen die Rechte' });
    const p = RUN.safeParse(body ?? {});
    if (!p.success) throw new UserError('Datensatz-Nummer ungültig', 400, { recordId: 'Ganze Zahl' });
    return this.engine.runManual(id, user, p.data.recordId);
  }

  @Get('automations/info')
  async info(@CurrentUser() user: UserContext) {
    if (!hasPermission(user.permissions, 'automation', 'read')) throw new ForbiddenException({ message: 'Dafür fehlen Ihnen die Rechte' });
    const list = await db.select({ id: roles.id, name: roles.name }).from(roles).where(eq(roles.active, true)).orderBy(asc(roles.name));
    return {
      // eigene Bereiche haben immer Ereignisse (auch die nach dem Start angelegten)
      eventModels: [...new Set([...(eventModels() ?? []), ...allModels().filter((m) => isAreaModel(m.name)).map((m) => m.name)])],
      roles: list,
      hookBase: `${appUrl()}/api/hooks/`,
      maxDepth: MAX_DEPTH,
      admin: user.permissions.has('*'),
    };
  }
}
