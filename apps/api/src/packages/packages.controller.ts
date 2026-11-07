/**
 * Vorlagenpakete (nur Administratoren):
 *  - GET  /api/packages               verfügbare Pakete, Inhalt, installiert?
 *  - POST /api/packages/:code/install Paket mit Voraussetzungen installieren (wiederholbar, ändert nichts Vorhandenes)
 */
import { Controller, ForbiddenException, Get, Param, Post } from '@nestjs/common';
import { CurrentUser } from '../auth/auth';
import type { UserContext } from '../core/model';
import { installPackage, listPackages } from './packages';

@Controller('packages')
export class PackagesController {
  @Get()
  list(@CurrentUser() user: UserContext) {
    admin(user);
    return listPackages();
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
