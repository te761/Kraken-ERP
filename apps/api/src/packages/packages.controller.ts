/**
 * Vorlagenpakete (nur Administratoren):
 *  - GET  /api/packages               verfügbare Pakete, Inhalt, installiert?
 *  - POST /api/packages/:code/install Paket mit Voraussetzungen installieren (wiederholbar, ändert nichts Vorhandenes)
 *  - GET  /api/packages/export        eigene Einrichtung als Paketdatei (JSON) herunterladen
 *  - POST /api/packages/upload        Paketdatei hochladen und installieren (z. B. vom Test- ins Livesystem)
 */
import { Body, Controller, ForbiddenException, Get, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { UserError } from '../core/errors';
import { CurrentUser } from '../auth/auth';
import type { UserContext } from '../core/model';
import { exportPackage, InstallResult, installPackage, installUploaded, listPackages } from './packages';

@Controller('packages')
export class PackagesController {
  @Get()
  list(@CurrentUser() user: UserContext) {
    admin(user);
    return listPackages();
  }

  @Get('export')
  async export(@CurrentUser() user: UserContext, @Query() q: Record<string, string>, @Res() res: Response) {
    admin(user);
    const code = slug(q.code || '') || 'eigene-einrichtung';
    const pkg = await exportPackage({ code, name: (q.name || 'Eigene Einrichtung').slice(0, 120), description: q.description?.slice(0, 500) });
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${code}.json"`);
    res.send(JSON.stringify(pkg, null, 2) + '\n');
  }

  @Post('upload')
  async upload(@CurrentUser() user: UserContext, @Body() body: unknown) {
    admin(user);
    if (!body || typeof body !== 'object') throw new UserError('Paketdatei fehlt', 400);
    const r = await installUploaded(body, user.id);
    return { ...r, message: installMessage(r) };
  }

  @Post(':code/install')
  async install(@CurrentUser() user: UserContext, @Param('code') code: string) {
    admin(user);
    const r = await installPackage(code, user.id);
    return { ...r, message: installMessage(r) };
  }
}

function installMessage(r: InstallResult) {
  const n = Object.values(r.created).reduce((a, b) => a + b, 0);
  const u = Object.values(r.updated).reduce((a, b) => a + b, 0);
  if (!n && !u) return 'Installiert – alles war schon vorhanden';
  return `Installiert – ${[n ? `${n} Einträge angelegt` : '', u ? `${u} auf den Stand der neuen Paketversion gebracht` : ''].filter(Boolean).join(', ')}`;
}

function admin(user: UserContext) {
  if (!user.permissions.has('*')) throw new ForbiddenException({ message: 'Vorlagenpakete installieren nur Administratoren' });
}

/** Kennung für den Dateinamen: nur a–z, 0–9 und Bindestriche, ohne Bindestriche am Rand, höchstens 60 Zeichen */
export function slug(text: string): string {
  const s = text.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  let a = 0;
  let b = s.length;
  while (a < b && s[a] === '-') a++;
  while (b > a && s[b - 1] === '-') b--;
  return s.slice(a, b).slice(0, 60);
}
