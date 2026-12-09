/**
 * SCORM-Kurse.
 *  - POST /api/lms/courses/:id/scorm            Paket hochladen (ZIP als Rohdaten, Name in X-File-Name; lms_course.write;
 *                                               wird in eine temporäre Datei geschrieben und Datei für Datei eingelesen)
 *  - GET  /api/lms/courses/:id/scorm            gültiges Paket mit Vorschau-Adressen (lms_course.read)
 *  - GET  /api/lms/attempts/:id/scorm           Lerneinheiten des eigenen Durchgangs mit Startdaten
 *  - POST /api/lms/attempts/:id/scorm/:sco/commit  Stand speichern (scorm-again, ?final=true beim Beenden)
 *  - GET  /api/lms/run/:token/…                 Dateien des Pakets, abgeschottet (ohne Anmeldung, signiertes Zeichen)
 */
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Body, Controller, ForbiddenException, Get, Headers, NotFoundException, Param, ParseIntPipe, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { and, eq, sql } from 'drizzle-orm';
import { CurrentUser, Public } from '../auth/auth';
import { UserError } from '../core/errors';
import type { UserContext } from '../core/model';
import { isModuleOn } from '../core/modules';
import { RecordsService } from '../core/records.service';
import { getModel } from '../core/registry';
import { db } from '../db/client';
import { lmsScormFiles } from '../db/schema';
import { employeeOf } from './lms';
import { checkCourse, cleanPath, importPackage, injectBridge, readRunToken, runFile, SANDBOX_CSP, scormCommit, scormPreview, scormSession } from './scorm';
import { scormUploadAllowed } from './uploadGuard';

const may = (user: UserContext, perm: string) => user.permissions.has('*') || user.permissions.has(perm);
function need(user: UserContext, perm: string) {
  if (!isModuleOn('lms')) throw new NotFoundException({ message: 'Schulungen sind ausgeschaltet' });
  if (!may(user, perm)) throw new ForbiddenException('Keine Berechtigung');
}

/** höchstens so groß darf ein hochgeladenes Paket sein (nginx: client_max_body_size 1g) */
const MAX_UPLOAD = 1024 ** 3;
const ZIP_TYPES = new Set(['application/zip', 'application/x-zip-compressed']);

/**
 * Schreibt den Upload in eine temporäre Datei (statt ihn im Speicher zu sammeln) und rechnet dabei SHA-256.
 * Zu groß: 413 und Verbindung schließen, damit der Rest nicht mehr gelesen wird.
 */
async function receive(req: Request, res: Response) {
  const dir = await mkdtemp(path.join(tmpdir(), 'kraken-scorm-'));
  const file = path.join(dir, 'paket.zip');
  const hash = createHash('sha256');
  let size = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      const out = createWriteStream(file, { flags: 'wx', mode: 0o600 });
      const fail = (err: Error) => {
        req.unpipe(out);
        out.destroy();
        reject(err);
      };
      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_UPLOAD) {
          res.setHeader('Connection', 'close');
          fail(new UserError('Das Paket ist zu groß (höchstens 1 GB)', 413));
          req.pause();
          return;
        }
        hash.update(chunk);
      });
      req.on('aborted', () => fail(new UserError('Upload abgebrochen', 400)));
      req.on('error', fail);
      out.on('error', fail);
      out.on('finish', () => resolve());
      req.pipe(out);
    });
    return { dir, zip: { path: file, size, sha256: hash.digest('hex') } };
  } catch (err) {
    await rm(dir, { recursive: true, force: true });
    throw err;
  }
}

async function isZip(file: string, size: number) {
  if (size < 22) return false;
  const fh = await open(file, 'r');
  try {
    const head = Buffer.alloc(4);
    await fh.read(head, 0, 4, 0);
    return head.readUInt32LE(0) === 0x04034b50;
  } finally {
    await fh.close();
  }
}

@Controller('lms')
export class ScormController {
  constructor(private readonly records: RecordsService) {}

  /** Kurs nur, wenn er im gewählten Unternehmen sichtbar ist (sonst 404 wie in der Liste) */
  private course(user: UserContext, id: number) {
    return this.records.fetchRow(db as any, getModel('lms_course')!, user, id);
  }

  @Post('courses/:id/scorm')
  async upload(
    @CurrentUser() user: UserContext,
    @Param('id', ParseIntPipe) id: number,
    @Headers('x-file-name') name: string | undefined,
    @Headers('content-type') contentType: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    try {
      need(user, 'lms_course.write');
      // guardScormUpload hat Recht und „nur einer gleichzeitig“ geprüft – ohne das wird nichts eingelesen
      if (!scormUploadAllowed(req) || !ZIP_TYPES.has(String(contentType ?? '').split(';')[0].trim())) {
        throw new UserError('Bitte die ZIP-Datei des SCORM-Pakets senden', 400);
      }
      checkCourse((await this.course(user, id)) as { kind: string });
    } catch (err) {
      res.setHeader('Connection', 'close'); // Paket nicht mehr lesen
      throw err;
    }
    let fileName = 'paket.zip';
    try {
      if (name) fileName = decodeURIComponent(name);
    } catch {
      fileName = name ?? fileName; // fehlerhaft kodiert (z. B. „%E0“): Name wie gesendet statt Absturz
    }
    const { dir, zip } = await receive(req, res);
    try {
      if (!zip.size) throw new UserError('Bitte die ZIP-Datei des SCORM-Pakets senden', 400);
      if (!(await isZip(zip.path, zip.size))) throw new UserError('Die Datei ist kein ZIP-Archiv', 400);
      return await db.transaction((tx) => importPackage(tx, user, id, zip, fileName));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  @Get('courses/:id/scorm')
  async preview(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    need(user, 'lms_course.read');
    await this.course(user, id);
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
