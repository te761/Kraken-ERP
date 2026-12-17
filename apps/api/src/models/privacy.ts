/**
 * Datenschutz an Kontakten, Mitarbeitern, Leads und Tickets: Feld „Anonymisiert am“ und der Knopf zur Seite
 * Einstellungen › Datenschutz (Auskunft, Anonymisieren). Die Logik steht in src/privacy und Migration 0168.
 */
import type { ActionDef, FieldDef } from '../core/model';

export const anonymizedAtField = (group: string): FieldDef => ({
  label: 'Anonymisiert am',
  type: 'datetime',
  readonly: true,
  group,
  showIf: { anonymizedAt: { not: null } },
  help: 'Personenbezogene Daten sind gelöscht (Datenschutz); aufbewahrungspflichtige Belege bleiben unverändert',
});

export const privacyAction = (model: string): ActionDef => ({
  key: 'privacy',
  label: 'Datenschutz',
  permission: 'read',
  requires: 'privacy.manage',
  async run(record) {
    return { message: 'Datenschutz öffnen', url: `/einstellungen/datenschutz?model=${model}&id=${record.id}` };
  },
});
