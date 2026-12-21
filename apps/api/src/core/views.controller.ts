/**
 * Grundlage für „Formular und Liste anpassen“: der Aufbau eines Bereichs, wie ihn das Modell vorgibt (mit eigenen Feldern
 * und eigenen Bezeichnungen, ohne Anpassungen), und was sich je Feld anpassen lässt.
 */
import { Controller, ForbiddenException, Get, NotFoundException, Param } from '@nestjs/common';
import { CurrentUser } from '../auth/auth';
import { resolveOptions, type UserContext } from './model';
import { isModelOn } from './modules';
import { columns, getModel, hasPermission, supportsCustomFields } from './registry';
import { originalLabel } from './terms';
import { defaultable, listable, requirable, sortable } from './views';

@Controller('views')
export class ViewsController {
  @Get(':model/base')
  base(@CurrentUser() user: UserContext, @Param('model') model: string) {
    if (!['create', 'write'].some((a) => hasPermission(user.permissions, 'view_setting', a))) throw new ForbiddenException({ message: 'Formulare und Listen anpassen dürfen nur Administratoren' });
    const def = getModel(model);
    if (!def || model === 'view_setting') throw new NotFoundException({ message: 'Diesen Bereich gibt es nicht' });
    const groups = def.groups?.length ? def.groups : [{ key: 'main', label: '' }];
    const cols = columns(def);
    const fields = Object.entries(def.fields)
      .filter(([, f]) => !f.hidden && (!f.relation || isModelOn(f.relation)))
      .map(([key, f]) => ({
        key,
        label: f.label,
        original: f.custom ? undefined : (originalLabel(def.name, key) ?? undefined),
        type: f.type,
        group: f.group ?? groups[0].key,
        required: !!f.required,
        // Pflichtfeld ohne Wert in der Datenbank: zum Ausblenden braucht es eine Vorbelegung
        needsInput: !!f.required && !cols[key]?.hasDefault && !f.readonly,
        readonly: !!f.readonly,
        help: f.help,
        options: f.options ? resolveOptions(f) : undefined,
        relation: f.relation,
        showIf: f.showIf,
        widget: f.widget,
        custom: f.custom ? true : undefined,
        list: !!f.list,
        can: { required: requirable(f), default: defaultable(f), list: listable(f), sort: sortable(f) },
      }));
    return {
      name: def.name,
      label: def.label,
      labelPlural: def.labelPlural,
      groups,
      fields,
      customFields: supportsCustomFields(def),
      rights: {
        terms: ['create', 'write', 'delete'].every((a) => hasPermission(user.permissions, 'term', a)),
        customFields: hasPermission(user.permissions, 'custom_field', 'create'),
      },
    };
  }
}
