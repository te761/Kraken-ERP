import { is, SQL } from 'drizzle-orm';
import { Body, Controller, Delete, ForbiddenException, Get, HttpCode, NotFoundException, Param, ParseIntPipe, Patch, Post, Query } from '@nestjs/common';
import { CurrentUser } from '../auth/auth';
import { ModelDef, resolveOptions, UserContext } from './model';
import { RecordsService } from './records.service';
import { allModels, columns, getModel, hasPermission, PERMISSION_ACTIONS } from './registry';

@Controller()
export class RecordsController {
  constructor(private readonly records: RecordsService) {}

  /** Beschreibung aller Modelle, die der Benutzer sehen darf – daraus baut die Oberfläche Menü, Listen und Formulare. */
  @Get('meta')
  meta(@CurrentUser() user: UserContext) {
    return allModels()
      .filter((m) => hasPermission(user.permissions, m.name, 'read'))
      .map((m) => ({
        name: m.name,
        label: m.label,
        labelPlural: m.labelPlural,
        app: m.app,
        icon: m.icon,
        displayField: m.displayField,
        hideInMenu: !!m.hideInMenu,
        archivable: !!columns(m).active,
        groups: m.groups ?? [],
        access: Object.fromEntries(PERMISSION_ACTIONS.map(([a]) => [a, hasPermission(user.permissions, m.name, a)])),
        fields: Object.entries(m.fields).map(([key, f]) => ({
          key,
          label: f.label,
          type: f.type,
          required: !!f.required,
          readonly: !!f.readonly,
          help: f.help,
          maxLength: f.maxLength,
          options: f.options ? resolveOptions(f) : undefined,
          relation: f.relation,
          inverse: f.inverse,
          list: !!f.list,
          search: !!f.search,
          group: f.group,
          showIf: f.showIf,
          default: staticDefault(m, key),
        })),
      }));
  }

  @Get('models/:model')
  list(@CurrentUser() user: UserContext, @Param('model') model: string, @Query() query: Record<string, string>) {
    const def = this.model(model, user, 'read');
    const filters: Record<string, string> = {};
    for (const [k, v] of Object.entries(query)) if (k.startsWith('f.')) filters[k.slice(2)] = String(v);
    const limit = Math.min(Math.max(Number(query.limit) || 80, 1), 500);
    const offset = Math.max(Number(query.offset) || 0, 0);
    const active = query.active === 'false' || query.active === 'all' ? query.active : 'true';
    return this.records.list(def, user, { q: query.q, filters, active, sort: query.sort, limit, offset });
  }

  @Get('models/:model/:id')
  read(@CurrentUser() user: UserContext, @Param('model') model: string, @Param('id', ParseIntPipe) id: number) {
    return this.records.read(this.model(model, user, 'read'), user, id);
  }

  @Get('models/:model/:id/history')
  history(@CurrentUser() user: UserContext, @Param('model') model: string, @Param('id', ParseIntPipe) id: number) {
    return this.records.history(this.model(model, user, 'read'), user, id);
  }

  @Post('models/:model')
  create(@CurrentUser() user: UserContext, @Param('model') model: string, @Body() body: unknown) {
    return this.records.create(this.model(model, user, 'create'), user, body);
  }

  @Patch('models/:model/:id')
  update(
    @CurrentUser() user: UserContext,
    @Param('model') model: string,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: unknown,
  ) {
    return this.records.update(this.model(model, user, 'write'), user, id, body);
  }

  @Delete('models/:model/:id')
  @HttpCode(204)
  async remove(@CurrentUser() user: UserContext, @Param('model') model: string, @Param('id', ParseIntPipe) id: number) {
    await this.records.remove(this.model(model, user, 'delete'), user, id);
  }

  private model(name: string, user: UserContext, action: string): ModelDef {
    const def = getModel(name);
    if (!def) throw new NotFoundException({ message: `Unbekanntes Modell "${name}"` });
    if (!hasPermission(user.permissions, def.name, action)) {
      throw new ForbiddenException({ message: 'Dafür fehlen Ihnen die Rechte' });
    }
    return def;
  }
}

/** Fester Standardwert der Spalte (z. B. true, 'DE', '19') als Vorbelegung für neue Datensätze. */
function staticDefault(m: ModelDef, key: string): unknown {
  const col = columns(m)[key];
  if (!col?.hasDefault || col.default === undefined || is(col.default, SQL)) return undefined;
  return col.default;
}
