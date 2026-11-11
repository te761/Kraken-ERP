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
import { exportPackage, installPackage, installUploaded, listPackages } from './packages';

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
    const code = (q.code || 'eigene-einrichtung').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'eigene-einrichtung';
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
    const n = Object.values(r.created).reduce((a, b) => a + b, 0);
    return { ...r, message: n ? `Installiert – ${n} Einträge angelegt` : 'Installiert – alles war schon vorhanden' };
  }

  @Post(':code/install')
  async install(@CurrentUser() user: UserContext, @Param('code') code: string) {
    admin(user);
    const r = await installPackage(code, user.id);
    const n = Object.values(r.created).reduce((a, b) => a + b, 0);
    return { ...r, message: n ? `Installiert – ${n} Einträge angelegt` : 'Installiert – alles war schon vorhanden' };
  }
}

function admin(user: UserContext) {
  if (!user.permissions.has('*')) throw new ForbiddenException({ message: 'Vorlagenpakete installieren nur Administratoren' });
}
