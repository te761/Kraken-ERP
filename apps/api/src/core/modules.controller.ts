/**
 * Module ein- und ausschalten (nur Administratoren):
 *  - GET /api/modules            alle optionalen Module mit Zustand und Abhängigkeiten
 *  - PUT /api/modules/:code      { active: true|false }
 */
import { Body, Controller, ForbiddenException, Get, Param, Put } from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth';
import type { UserContext } from './model';
import { listModules, setModule } from './modules';

@Controller('modules')
export class ModulesController {
  @Get()
  list(@CurrentUser() user: UserContext) {
    admin(user);
    return listModules();
  }

  @Put(':code')
  set(@CurrentUser() user: UserContext, @Param('code') code: string, @Body() body: unknown) {
    admin(user);
    const { active } = z.object({ active: z.boolean() }).parse(body);
    return setModule(code, active, user.id);
  }
}

function admin(user: UserContext) {
  if (!user.permissions.has('*')) throw new ForbiddenException({ message: 'Module schalten nur Administratoren' });
}
