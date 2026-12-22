/**
 * Zugriff auf ein Modell prüfen – dieselben Regeln für die API (RecordsController) und die Automatisierungen:
 * Modell bekannt, Modul eingeschaltet, Recht am Modell; bei Aktionen zusätzlich ihr „requires“.
 */
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { ModelDef, UserContext } from './model';
import { isModelOn } from './modules';
import { getModel, hasPermission } from './registry';

export function modelFor(name: string, user: UserContext, action: string): ModelDef {
  const def = getModel(name);
  if (!def) throw new NotFoundException({ message: `Unbekanntes Modell "${name}"` });
  if (!isModelOn(def.name)) throw new NotFoundException({ message: `${def.labelPlural}: Modul ist ausgeschaltet` });
  if (!hasPermission(user.permissions, def.name, action)) {
    throw new ForbiddenException({ message: 'Dafür fehlen Ihnen die Rechte' });
  }
  return def;
}

/** Zusatzrecht einer Aktion (z. B. „vendor_bill.create“ für „Rechnung erfassen“ an der Bestellung) */
export function requiresOk(user: UserContext, requires?: string) {
  if (!requires) return true;
  const [model, action] = requires.split('.');
  return hasPermission(user.permissions, model, action);
}

/** Notizen: Bearbeiten-Recht am Modell oder Lesen + „notes.write“; Vollzugriff immer */
export function mayNote(user: UserContext, def: ModelDef) {
  return hasPermission(user.permissions, def.name, 'write') || user.permissions.has('notes.write') || user.permissions.has('*');
}
