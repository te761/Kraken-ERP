import { useMemo } from 'react';
import type { ModelMeta } from './api';
import { useMeta, useSession } from './session';

/**
 * Apps wie in Odoo: das Hauptmenü zeigt je App eine Kachel, die Menüleiste oben die Einträge der offenen App.
 * Einträge sind Listen der Modelle (aus der Server-Beschreibung) und eigene Arbeitsseiten (Mein Tag, Bankabgleich …).
 */
export interface AppEntry {
  to: string;
  label: string;
  icon: string;
  model?: string;
  /** öffnet in neuem Fenster (z. B. Node-RED) */
  external?: boolean;
}
export interface AppDef {
  name: string;
  icon: string;
  entries: AppEntry[];
  models: ModelMeta[];
}

/** Modelle mit eigener Arbeitsseite statt der Liste */
const MODEL_PAGES: Record<string, string> = { measurement_sheet: '/aufmassblaetter' };
export const modelLink = (name: string) => MODEL_PAGES[name] ?? `/m/${name}`;

/** Kachel der App im Hauptmenü, wo die erste Liste nicht passt */
const APP_ICON: Record<string, string> = {
  Kontakte: 'users',
  Vertrieb: 'funnel',
  Verträge: 'file-signature',
  Projekte: 'folder',
  Einsatzplanung: 'calendar-clock',
  Außendienst: 'hardhat',
  Faktura: 'receipt',
  Mitarbeiter: 'id-card',
  Produkte: 'box',
  Einkauf: 'cart',
  Lager: 'warehouse',
  Fuhrpark: 'truck',
  Arbeitssicherheit: 'shield',
  Zeiterfassung: 'clock',
  Einstellungen: 'settings',
};

export function useApps(): AppDef[] {
  const { data: models } = useMeta();
  const { me } = useSession();
  return useMemo(() => {
    if (!models) return [];
    const mayLeave = !!me && !!me.modules?.includes('leave') && (me.permissions.includes('*') || me.permissions.includes('leave.self'));
    const admin = !!me?.permissions.includes('*');
    const field = models.some((m) => m.name === 'assignment');
    const has = (n: string) => models.some((m) => m.name === n);
    const apps = new Map<string, AppDef>();
    const app = (name: string) => {
      if (!apps.has(name)) apps.set(name, { name, icon: APP_ICON[name] ?? '', entries: [], models: [] });
      return apps.get(name)!;
    };
    // eigene Seiten vor den Listen
    if (field) {
      app('Außendienst').entries.push({ to: '/heute', label: 'Mein Tag', icon: 'sun' });
      if (mayLeave) app('Außendienst').entries.push({ to: '/urlaub', label: 'Mein Urlaub', icon: 'calendar' });
    } else if (mayLeave) {
      app('Zeiterfassung').entries.push({ to: '/urlaub', label: 'Mein Urlaub', icon: 'calendar' });
    }
    if (has('stock_location')) app('Lager').entries.push({ to: '/scan', label: 'Scannen', icon: 'scan' });
    for (const m of models) {
      // versteckte Modelle (z. B. Positionen) gehören zur App, stehen aber nicht im Menü
      const a = app(m.app);
      a.models.push(m);
      if (!m.hideInMenu) a.entries.push({ to: modelLink(m.name), label: m.labelPlural, icon: m.icon ?? '', model: m.name });
    }
    if (has('lead')) app('Vertrieb').entries.push({ to: '/vertrieb/auswertung', label: 'Auswertung', icon: 'funnel' });
    if (has('bank_statement')) app('Faktura').entries.push({ to: '/bank', label: 'Bankabgleich', icon: 'bank' });
    if (has('invoice') && has('business_area')) app('Faktura').entries.push({ to: '/geschaeftsbereiche', label: 'Geschäftsbereiche', icon: 'sitemap' });
    if (admin && apps.has('Einstellungen')) {
      app('Einstellungen').entries.push({ to: '/einstellungen/module', label: 'Module', icon: 'columns' });
      app('Einstellungen').entries.push({ to: '/einstellungen/pakete', label: 'Vorlagenpakete', icon: 'box' });
      app('Einstellungen').entries.push({ to: '/prozesse/', label: 'Prozesse (Node-RED)', icon: 'flow', external: true });
    }
    for (const a of apps.values()) if (!a.icon) a.icon = a.entries.find((e) => e.model)?.icon ?? a.entries[0]?.icon ?? 'kraken';
    return [...apps.values()].filter((a) => a.entries.length);
  }, [models, me]);
}

/** Zu welcher App gehört die Seite? /m/<modell>/… über das Modell, sonst über die Einträge. */
export function appOfPath(apps: AppDef[], pathname: string): AppDef | undefined {
  const m = /^\/m\/([^/?]+)/.exec(pathname);
  if (m) return apps.find((a) => a.models.some((x) => x.name === m[1])) ?? undefined;
  return apps.find((a) => a.entries.some((e) => !e.external && (pathname === e.to || pathname.startsWith(`${e.to}/`))));
}
