import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from './api';
import type { DashboardList } from './dashboards/types';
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
  Tickets: 'lifebuoy',
  Qualität: 'book',
  Schulungen: 'graduation',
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
  Freigaben: 'check',
  Dashboards: 'chart',
};

export function useApps(): AppDef[] {
  const { data: models } = useMeta();
  const { me } = useSession();
  const dashboards = useQuery({ queryKey: ['dashboards'], queryFn: () => api<DashboardList>('/dashboards'), staleTime: 60_000, enabled: !!me }).data;
  return useMemo(() => {
    if (!models) return [];
    const mayLeave = !!me && !!me.modules?.includes('leave') && (me.permissions.includes('*') || me.permissions.includes('leave.self'));
    const admin = !!me?.permissions.includes('*');
    const mayExpense = !!me && !!me.modules?.includes('expenses') && (admin || me.permissions.includes('expense.self'));
    const mayFleet = !!me && !!me.modules?.includes('fleet') && (admin || me.permissions.includes('fleet.self'));
    const mayPerf = !!me && !!me.modules?.includes('performance') && (admin || me.permissions.includes('performance.self'));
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
    if (mayExpense) app(field ? 'Außendienst' : 'Zeiterfassung').entries.push({ to: '/spesen', label: 'Meine Spesen', icon: 'receipt' });
    if (me?.modules?.includes('attendance') && (admin || me.permissions.includes('attendance_day.write'))) app('Zeiterfassung').entries.push({ to: '/zeiten/pruefen', label: 'Tage prüfen', icon: 'clipboard' });
    if (me?.modules?.includes('payroll') && (admin || me.permissions.includes('payroll_export.create'))) app('Zeiterfassung').entries.push({ to: '/lohn/vorschau', label: 'Lohnvorschau', icon: 'file-text' });
    if (me?.modules?.includes('map') && (admin || me.permissions.includes('project.read'))) app('Projekte').entries.push({ to: '/karte', label: 'Karte', icon: 'map' });
    if (mayPerf) app('Projekte').entries.push({ to: '/auftraege/meine', label: 'Meine Aufträge', icon: 'clipboard' });
    if (mayPerf) app('Projekte').entries.push({ to: '/leistung', label: 'Meine Leistung', icon: 'clipboard' });
    if (me?.modules?.includes('performance') && (admin || me.permissions.includes('work_order.write'))) app('Projekte').entries.push({ to: '/auftraege', label: 'Aufträge zuteilen', icon: 'clipboard' });
    if (me?.modules?.includes('performance') && (admin || me.permissions.includes('performance.approve'))) app('Projekte').entries.push({ to: '/leistung/uebersicht', label: 'Leistungsübersicht', icon: 'chart' });
    if (mayFleet) app('Fuhrpark').entries.unshift({ to: '/fuhrpark', label: 'Tanken und Kilometer', icon: 'truck' });
    if (has('stock_location')) app('Lager').entries.push({ to: '/scan', label: 'Scannen', icon: 'scan' });
    if (has('stock_reorder_rule')) app('Lager').entries.push({ to: '/lager/nachbestellen', label: 'Nachbestellen', icon: 'cart' });
    if (has('equipment') && (admin || me?.permissions.includes('equipment_test.create'))) app('Arbeitssicherheit').entries.push({ to: '/pruefungen', label: 'Prüfungen', icon: 'plug' });
    // Anliegen an interne Teams (IT …) – für alle mit ticket.self, auch ohne Zugriff auf die Ticket-Listen
    if (me?.modules?.includes('helpdesk') && (admin || me.permissions.includes('ticket.self'))) app('Tickets').entries.push({ to: '/tickets', label: 'Meine Tickets', icon: 'lifebuoy' });
    if (me?.modules?.includes('qm') && (admin || me.permissions.includes('qm.read'))) {
      app('Qualität').entries.push({ to: '/qm', label: 'QM-Handbuch', icon: 'book' });
      app('Qualität').entries.push({ to: '/qm/prozesse', label: 'Prozesslandkarte', icon: 'flow' });
    }
    if (me?.modules?.includes('qm') && (admin || me.permissions.includes('qm_assessment.read'))) app('Qualität').entries.push({ to: '/qm/risiken', label: 'Risikoübersicht', icon: 'hardhat' });
    if (me?.modules?.includes('lms') && (admin || me.permissions.includes('lms.self'))) app('Schulungen').entries.push({ to: '/schulungen', label: 'Meine Schulungen', icon: 'graduation' });
    if (me?.modules?.includes('lms') && (admin || me.permissions.includes('lms_completion.read'))) app('Schulungen').entries.push({ to: '/schulungen/matrix', label: 'Qualifikationsmatrix', icon: 'columns' });
    for (const m of models) {
      // versteckte Modelle (z. B. Positionen) gehören zur App, stehen aber nicht im Menü
      const a = app(m.app);
      // neues Menü eines eigenen Bereichs: Symbol des ersten Bereichs
      if (!a.icon && m.icon) a.icon = m.icon;
      a.models.push(m);
      if (!m.hideInMenu) a.entries.push({ to: modelLink(m.name), label: m.labelPlural, icon: m.icon ?? '', model: m.name });
    }
    if (has('lead')) app('Vertrieb').entries.push({ to: '/vertrieb/auswertung', label: 'Auswertung', icon: 'funnel' });
    if (has('bank_statement')) app('Faktura').entries.push({ to: '/bank', label: 'Bankabgleich', icon: 'bank' });
    if (has('invoice') && has('business_area')) app('Faktura').entries.push({ to: '/geschaeftsbereiche', label: 'Geschäftsbereiche', icon: 'sitemap' });
    if (has('project') && (admin || me?.permissions.includes('project.costing') || me?.permissions.includes('project.*'))) app('Projekte').entries.push({ to: '/projekte/nachkalkulation', label: 'Nachkalkulation', icon: 'chart' });
    // Datenschutz: auch für Datenschutzbeauftragte ohne weitere Einstellungen
    if (admin || me?.permissions.includes('privacy.manage') || me?.permissions.includes('privacy.*')) app('Einstellungen').entries.push({ to: '/einstellungen/datenschutz', label: 'Datenschutz', icon: 'shield' });
    if (admin && apps.has('Einstellungen')) {
      app('Einstellungen').entries.push({ to: '/einstellungen/module', label: 'Module', icon: 'columns' });
      app('Einstellungen').entries.push({ to: '/einstellungen/system', label: 'System', icon: 'settings' });
      app('Einstellungen').entries.push({ to: '/einstellungen/pakete', label: 'Vorlagenpakete', icon: 'box' });
    }
    // Übersicht (Dashboard) als erster Menüpunkt jeder App, die eine hat
    for (const d of dashboards?.items ?? []) {
      if (!d.appDefault || !d.app || !apps.has(d.app)) continue;
      // persönliche Arbeitsseiten (Mein Tag, Mein Urlaub, Scannen) bleiben vorne – die Kachel öffnet weiter sie
      const es = apps.get(d.app)!.entries;
      const at = es.findIndex((e) => !['/heute', '/urlaub', '/spesen', '/fuhrpark', '/karte', '/auftraege/meine', '/auftraege', '/leistung', '/leistung/uebersicht', '/scan', '/tickets', '/qm', '/qm/prozesse', '/qm/risiken', '/schulungen', '/schulungen/matrix'].includes(e.to));
      es.splice(at < 0 ? es.length : at, 0, { to: `/dashboards/app/${encodeURIComponent(d.app)}`, label: 'Übersicht', icon: 'chart' });
    }
    if (dashboards) {
      const dash = app('Dashboards');
      dash.entries.push({ to: '/dashboards', label: 'Alle Dashboards', icon: 'chart' });
      for (const d of dashboards.items.filter((x) => !x.appDefault).slice(0, 6)) dash.entries.push({ to: `/dashboards/${d.id}`, label: d.name, icon: 'chart' });
      if (dashboards.can.sql) dash.entries.push({ to: '/datenmodell', label: 'Datenmodell', icon: 'sitemap' });
    }
    for (const a of apps.values()) if (!a.icon) a.icon = a.entries.find((e) => e.model)?.icon ?? a.entries[0]?.icon ?? 'kraken';
    return [...apps.values()].filter((a) => a.entries.length);
  }, [models, me, dashboards]);
}

/** Zu welcher App gehört die Seite? /m/<modell>/… über das Modell, sonst über die Einträge. */
export function appOfPath(apps: AppDef[], pathname: string): AppDef | undefined {
  const m = /^\/m\/([^/?]+)/.exec(pathname);
  if (m) return apps.find((a) => a.models.some((x) => x.name === m[1])) ?? undefined;
  const decoded = decodeURIComponent(pathname);
  const exact = apps.find((a) => a.entries.some((e) => decodeURIComponent(e.to) === decoded));
  if (exact) return exact;
  // App-Übersichten gehören zur App, nicht zu „Dashboards“
  const appDash = /^\/dashboards\/app\/([^/]+)/.exec(decoded);
  if (appDash) return apps.find((a) => a.name === appDash[1]);
  return apps.find((a) => a.entries.some((e) => e.to !== '/' && (pathname === e.to || pathname.startsWith(`${e.to}/`))));
}
