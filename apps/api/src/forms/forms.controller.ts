import { Controller, ForbiddenException, Get, Param, ParseIntPipe, Query } from '@nestjs/common';
import { asc, eq } from 'drizzle-orm';
import { CurrentUser } from '../auth/auth';
import type { UserContext } from '../core/model';
import { hasPermission } from '../core/registry';
import { db } from '../db/client';
import { formTemplates } from '../db/schema';
import { schemaOf } from '../models/forms';
import { FORM_FIELD_TYPES } from './schema';
import { ModuleOn } from '../core/modules';

/** Aufbau einer Formularvorlage (in der Version, mit der ein Eintrag ausgefüllt wurde) */
@ModuleOn('forms')
@Controller('forms')
export class FormsController {
  private allowed(user: UserContext) {
    if (!hasPermission(user.permissions, 'form_entry', 'read') && !hasPermission(user.permissions, 'form_template', 'read')) {
      throw new ForbiddenException({ message: 'Dafür fehlen Ihnen die Rechte' });
    }
  }

  @Get('templates')
  async templates(@CurrentUser() user: UserContext) {
    this.allowed(user);
    return db
      .select({ id: formTemplates.id, name: formTemplates.name, code: formTemplates.code, appliesTo: formTemplates.appliesTo, version: formTemplates.version })
      .from(formTemplates)
      .where(eq(formTemplates.active, true))
      .orderBy(asc(formTemplates.sequence), asc(formTemplates.name));
  }

  @Get('field-types')
  fieldTypes() {
    return FORM_FIELD_TYPES.map(([key, label]) => ({ key, label }));
  }

  @Get('schema/:templateId')
  async schema(@CurrentUser() user: UserContext, @Param('templateId', ParseIntPipe) templateId: number, @Query('version') version?: string) {
    this.allowed(user);
    return schemaOf(db, templateId, version ? Number(version) : undefined);
  }
}
