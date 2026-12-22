/**
 * Editor der Druckvorlagen: Auswahl (Spalten, Angaben, Bausteine), Logo hochladen und Vorschau als Bild.
 * Die Vorschau druckt erfundene Beispieldaten mit denselben Funktionen wie die echten Belege (billing/printSamples.ts).
 */
import { Body, Controller, ForbiddenException, Get, HttpCode, NotFoundException, Param, ParseIntPipe, Post, Res } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Response } from 'express';
import { PNG } from 'pngjs';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth';
import { sampleDocument } from '../billing/printSamples';
import { db } from '../db/client';
import { companies, printLogos } from '../db/schema';
import { renderPdfPages } from '../inbox/reader';
import { isRenderableImage } from '../models/fieldservice';
import { UserError } from './errors';
import type { UserContext } from './model';
import { renderLetter } from './pdf';
import { catalogForEditor, checkSpec, DOC_KINDS, type DocKind, layoutOf } from './printLayout';
import { hasPermission } from './registry';

const previewBody = z.object({ spec: z.unknown(), companyId: z.number().int().nullable().optional(), document: z.enum(DOC_KINDS as [DocKind, ...DocKind[]]) });
const logoBody = z.object({ data: z.string().max(2_800_000, 'Das Logo ist zu groß (höchstens 2 MB)') });
const MAX_PIXELS = 4000 * 4000;

function may(user: UserContext, write = false) {
  if (!(write ? ['create', 'write'] : ['read']).some((a) => hasPermission(user.permissions, 'print_layout', a))) {
    throw new ForbiddenException({ message: 'Dafür fehlt das Recht „Druckvorlagen“' });
  }
}

/** Bildgröße aus dem Kopf der Datei – ein winziges Bild mit riesigen Maßen würde beim Drucken den Speicher füllen */
function tooManyPixels(buf: Buffer, png: boolean) {
  if (png) return buf.readUInt32BE(16) * buf.readUInt32BE(20) > MAX_PIXELS;
  for (let i = 2; i + 9 < buf.length && buf[i] === 0xff; i += 2 + buf.readUInt16BE(i + 2)) {
    if (buf[i + 1] >= 0xc0 && buf[i + 1] <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(buf[i + 1])) return buf.readUInt16BE(i + 5) * buf.readUInt16BE(i + 7) > MAX_PIXELS;
  }
  return true;
}

@Controller('print-layouts')
export class PrintLayoutController {
  @Get('catalog')
  catalog(@CurrentUser() user: UserContext) {
    may(user);
    return catalogForEditor();
  }

  @Post('preview')
  @HttpCode(200)
  async preview(@CurrentUser() user: UserContext, @Body() body: unknown) {
    may(user);
    const p = previewBody.parse(body);
    const companyId = p.companyId ?? user.companyId;
    if (!(user.allCompanyIds ?? user.companyIds).includes(companyId)) throw new ForbiddenException({ message: 'Kein Zugriff auf dieses Unternehmen' });
    const [company] = await db.select().from(companies).where(eq(companies.id, companyId));
    const layout = await layoutOf(db, await checkSpec(db, p.spec));
    const doc = sampleDocument(p.document, company, layout.doc(p.document));
    const pdf = await renderLetter({ design: layout.design, company, recipient: doc.recipient, info: doc.info, subject: doc.subject, body: doc.body });
    const pages = await renderPdfPages(pdf, { dpi: 130, maxPages: 2 });
    return { pages: pages.map((b) => `data:image/png;base64,${b.toString('base64')}`) };
  }

  @Post('logo')
  @HttpCode(200)
  async upload(@CurrentUser() user: UserContext, @Body() body: unknown) {
    may(user, true);
    const data = Buffer.from(logoBody.parse(body).data, 'base64');
    if (data.length > 2_000_000) throw new UserError('Das Logo ist zu groß (höchstens 2 MB)');
    const png = data.subarray(0, 4).toString('hex') === '89504e47';
    const mimeType = png ? 'image/png' : 'image/jpeg';
    let ok = data.length > 40 && isRenderableImage(data, mimeType) && !tooManyPixels(data, png);
    // ganz lesen: eine beschädigte Datei soll hier auffallen, nicht beim Drucken der nächsten Rechnung
    if (ok && png) {
      try {
        PNG.sync.read(data);
      } catch {
        ok = false;
      }
    }
    if (!ok) throw new UserError('Das ist kein lesbares Bild (PNG oder JPEG, höchstens 4000 × 4000 Punkte)');
    const sha256 = createHash('sha256').update(data).digest('hex');
    await db.insert(printLogos).values({ sha256, mimeType, data, createdBy: user.id }).onConflictDoNothing();
    const [row] = await db.select({ id: printLogos.id }).from(printLogos).where(eq(printLogos.sha256, sha256));
    return row;
  }

  @Get('logo/:id')
  async logo(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Res() res: Response) {
    may(user);
    const [row] = await db.select().from(printLogos).where(eq(printLogos.id, id));
    if (!row) throw new NotFoundException({ message: 'Logo nicht gefunden' });
    res.status(200).set({ 'content-type': row.mimeType, 'x-content-type-options': 'nosniff', 'cache-control': 'private, max-age=86400' }).send(row.data);
  }
}
