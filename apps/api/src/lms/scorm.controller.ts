/**
 * SCORM-Kurse.
 *  - POST /api/lms/courses/:id/scorm            Paket hochladen (ZIP als Rohdaten, Name in X-File-Name; lms_course.write)
 *  - GET  /api/lms/courses/:id/scorm            gültiges Paket mit Vorschau-Adressen (lms_course.read)
 *  - GET  /api/lms/attempts/:id/scorm           Lerneinheiten des eigenen Durchgangs mit Startdaten
 *  - POST /api/lms/attempts/:id/scorm/:sco/commit  Stand speichern (scorm-again, ?final=true beim Beenden)
 *  - GET  /api/lms/run/:token/…                 Dateien des Pakets, abgeschottet (ohne Anmeldung, signiertes Zeichen)
 */
import { Body, Controller, ForbiddenException, Get, Headers, NotFoundException, Param, ParseIntPipe, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { and, eq, sql } from 'drizzle-orm';
import { CurrentUser, Public } from '../auth/auth';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { isModuleOn } from '../core/modules';
import { db } from '../db/client';
import { lmsScormFiles } from '../db/schema';
import { employeeOf } from './lms';
import { cleanPath, importPackage, injectBridge, readRunToken, runFile, SANDBOX_CSP, scormCommit, scormPreview, scormSession } from './scorm';

const may = (user: UserContext, perm: string) => user.permissions.has('*') || user.permissions.has(perm);
function need(user: UserContext, perm: string) {
  if (!isModuleOn('lms')) throw new NotFoundException({ message: 'Schulungen sind ausgeschaltet' });
  if (!may(user, perm)) throw new ForbiddenException('Keine Berechtigung');
}

@Controller('lms')
export class ScormController {
  @Post('courses/:id/scorm')
  async upload(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Body() body: unknown, @Headers('x-file-name') name: string | undefined) {
    need(user, 'lms_course.write');
    if (!Buffer.isBuffer(body) || !body.length) throw new UserError('Bitte die ZIP-Datei des SCORM-Pakets senden', 400);
    let fileName = 'paket.zip';
    try {
      if (name) fileName = decodeURIComponent(name);
    } catch {
      fileName = name ?? fileName; // fehlerhaft kodiert (z. B. „%E0“): Name wie gesendet statt Absturz
    }
    return db.transaction((tx) => importPackage(tx, user, id, body, fileName));
  }

  @Get('courses/:id/scorm')
  async preview(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    need(user, 'lms_course.read');
    return { package: await scormPreview(db, id) };
  }

  @Get('attempts/:id/scorm')
  async session(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    need(user, 'lms.self');
    const emp = await employeeOf(db, user);
    return scormSession(db, id, emp.id);
  }

  @Post('attempts/:id/scorm/:sco/commit')
  async commit(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number, @Param('sco') sco: string, @Query('final') final: string | undefined, @Body() body: unknown) {
    need(user, 'lms.self');
    const emp = await employeeOf(db, user);
    return db.transaction((tx) => scormCommit(tx, user, id, emp.id, sco, body, final === 'true'));
  }

  @Public()
  @Get('run/:token/*path')
  async run(@Param('token') tokenText: string, @Req() req: Request, @Res() res: Response) {
    const token = readRunToken(tokenText);
    res.setHeader('Content-Security-Policy', SANDBOX_CSP);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (!token || !isModuleOn('lms')) {
      res.status(403).type('text/plain').send('Link abgelaufen – bitte den Kurs in Kraken neu öffnen');
      return;
    }
    const prefix = `/run/${tokenText}/`;
    const urlPath = req.originalUrl.split(/[?#]/)[0];
    const rest = urlPath.slice(urlPath.indexOf(prefix) + prefix.length);
    let filePath: string | null;
    try {
      filePath = cleanPath(rest.split('/').map(decodeURIComponent).join('/'));
    } catch {
      filePath = null;
    }
    if (!filePath) {
      res.status(404).type('text/plain').send('Nicht gefunden');
      return;
    }
    const range = req.headers.range;
    // große Dateien (Videos) stückweise aus der Datenbank – Abspielen und Spulen im Browser
    if (range && filePath !== '__kraken__/bridge.js' && !/\.x?html?$/i.test(filePath)) {
      const pkgId = await this.packageOf(token);
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (pkgId && m) {
        const [meta] = await db
          .select({ mimeType: lmsScormFiles.mimeType, size: sql<number>`octet_length(${lmsScormFiles.data})` })
          .from(lmsScormFiles)
          .where(and(eq(lmsScormFiles.packageId, pkgId), eq(lmsScormFiles.path, filePath)));
        if (!meta) {
          res.status(404).type('text/plain').send('Nicht gefunden');
          return;
        }
        const size = Number(meta.size);
        let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
        let end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
        if (!m[1] && !m[2]) [start, end] = [0, size - 1];
        if (start >= size || start > end) {
          res.status(416).setHeader('Content-Range', `bytes */${size}`).end();
          return;
        }
        end = Math.min(end, start + 8 * 1024 ** 2 - 1);
        const [part] = await db
          .select({ chunk: sql<Buffer>`substring(${lmsScormFiles.data} from ${start + 1} for ${end - start + 1})` })
          .from(lmsScormFiles)
          .where(and(eq(lmsScormFiles.packageId, pkgId), eq(lmsScormFiles.path, filePath)));
        res.status(206);
        res.setHeader('Content-Type', meta.mimeType);
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
        res.setHeader('Cache-Control', 'private, max-age=86400');
        res.end(part.chunk);
        return;
      }
    }
    const f = await runFile(db, token, filePath);
    if (!f) {
      res.status(404).type('text/plain').send('Nicht gefunden');
      return;
    }
    res.setHeader('Content-Type', f.mimeType);
    res.setHeader('Accept-Ranges', 'bytes');
    if (f.bridge) {
      res.setHeader('Cache-Control', 'no-store');
      res.send(f.data);
      return;
    }
    if (/^(text\/html|application\/xhtml)/.test(f.mimeType)) {
      // byteweise einsetzen (Zeichensatz der Seite bleibt); UTF-8 nur ansagen, wenn die Seite es ist
      const utf8 = Buffer.from(f.data.toString('utf8'), 'utf8').equals(f.data);
      res.setHeader('Content-Type', utf8 ? f.mimeType : f.mimeType.replace(/;.*$/, ''));
      res.setHeader('Cache-Control', 'no-store');
      res.send(Buffer.from(injectBridge(f.data.toString('latin1'), `/api/lms/run/${tokenText}/__kraken__/bridge.js`), 'latin1'));
      return;
    }
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.send(f.data);
  }

  private async packageOf(token: { kind: 'a' | 'p'; id: number }) {
    if (token.kind === 'p') return token.id;
    const r = await db.execute<{ id: number | null }>(sql`SELECT scorm_package_id AS id FROM lms_attempts WHERE id = ${token.id}`);
    return r.rows[0]?.id ?? null;
  }
}
