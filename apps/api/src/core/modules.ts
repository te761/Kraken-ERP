/**
 * Module: optionale Bereiche, die ein Betrieb ausschalten kann (Kern = Kontakte, Projekte/Aufgaben, Mitarbeiter,
 * Produkte, Angebote/Aufträge/Rechnungen, Einstellungen bleibt immer an). Ausgeschaltet heißt: nicht im Menü,
 * nicht in der Modellbeschreibung, Verweise darauf ausgeblendet, API antwortet 404. Daten bleiben erhalten.
 */
import { CanActivate, Injectable, Logger, NotFoundException, UseGuards } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { db, pool, Tx } from '../db/client';
import { modules } from '../db/schema';
import { UserError } from './errors';
import { errText } from './logsafe';

export interface ModuleDef {
  code: string;
  label: string;
  description: string;
  /** Modelle des Moduls */
  models: string[];
  /** braucht diese Module */
  requires?: string[];
}

export const MODULES: ModuleDef[] = [
  { code: 'sales', label: 'Vertrieb', description: 'Leads mit Board, Wiedervorlagen und Auswertung', models: ['lead', 'lead_stage', 'lead_source', 'lead_lost_reason'] },
  { code: 'areas', label: 'Geschäftsbereiche und Projektvorlagen', description: 'Sparten mit Kostenstelle, Vorlagen mit Schritten und Fristen, Auswertung je Bereich', models: ['business_area', 'project_template', 'project_template_step'] },
  { code: 'planning', label: 'Einsatzplanung', description: 'Plantafel mit Einsätzen, Konflikten und Abwesenheiten; „Mein Tag“', models: ['assignment'] },
  { code: 'reports', label: 'Tagesberichte vor Ort', description: 'Bericht je Aufgabe und Tag mit Leistungen, Material, Fotos und Unterschrift', models: ['work_report', 'work_report_line'] },
  { code: 'forms', label: 'Formulare vor Ort', description: 'Formular-Baukasten, Prüfprotokolle und Checklisten mit Unterschrift', models: ['form_entry', 'form_template'] },
  { code: 'measurement', label: 'Abrechnung nach Aufmaß', description: 'Mengen erfassen, prüfen und abrechnen; Aufmaßblätter hochladen', models: ['measurement', 'measurement_line', 'measurement_sheet'] },
  { code: 'bank', label: 'Bankabgleich', description: 'Kontoauszüge (camt) einlesen und Zahlungen zuordnen', models: ['bank_statement', 'bank_statement_line', 'datev_payment_export'] },
  {
    code: 'map',
    label: 'Karte',
    description:
      'Projekte und Aufträge auf der Karte. Achtung Datenschutz: Zur Berechnung der Koordinaten gehen die Adressen an den Adressdienst (Standard: Nominatim von OpenStreetMap), und der Browser lädt Kartenkacheln von tile.openstreetmap.org – das ist eine Übermittlung an Dritte, bitte in die Datenschutzhinweise aufnehmen oder eigene Dienste einstellen (MAP_GEOCODER_URL, MAP_TILE_URL). Für Nominatim ist MAP_GEOCODER_CONTACT Pflicht.',
    models: [],
  },
  { code: 'devices', label: 'Geräte beim Kunden', description: 'Verbaute Geräte mit Seriennummer, Garantie und Tausch', models: ['device', 'device_kind'] },
  { code: 'stock', label: 'Lager', description: 'Lagerorte und Fahrzeuglager, Bestand, Scannen, Inventur', models: ['stock_quant', 'stock_move', 'stock_inventory', 'stock_inventory_line', 'stock_location'] },
  { code: 'pieces', label: 'Reststücke mit Länge', description: 'Einzelne Stücke (z. B. Kabel, Rohr) mit Restlänge und Zuschnitt', models: ['cable_piece', 'cable_cut'], requires: ['stock'] },
  { code: 'purchase', label: 'Einkauf', description: 'Materialanforderungen und Bestellungen mit Freigabe, Lieferantenpreise und Datanorm-Import, Meldebestände und Nachbestellen', models: ['material_request', 'material_request_line', 'purchase_order', 'purchase_order_line', 'supplier_item', 'supplier_discount', 'datanorm_import', 'stock_reorder_rule'], requires: ['stock'] },
  { code: 'vendor_bills', label: 'Eingangsrechnungen', description: 'Erfassen, abgleichen, freigeben, Rechnungseingang per E-Mail, DATEV', models: ['vendor_bill', 'vendor_bill_line', 'vendor_bill_payment', 'inbox_message'] },
  { code: 'performance', label: 'Leistungsvorgaben', description: 'Kontingente je Projekt, Tagesvorgaben je Mitarbeiter, Einzelaufträge zuteilen und zurückmelden, Tagesleistung, Bonus für Mehrleistung', models: ['work_unit_type', 'work_quota', 'work_target', 'work_output', 'work_order'] },
  { code: 'fleet', label: 'Fuhrpark', description: 'Wartungstermine, Unfallberichte, Tank- und Servicekarten, Tankungen mit Verbrauch, Kilometerstand, Wartungsintervalle, Fahrzeugverträge und Führerscheinkontrolle', models: ['vehicle_maintenance', 'vehicle_accident', 'maintenance_tag', 'vehicle_card', 'vehicle_fueling', 'vehicle_odometer', 'vehicle_service_plan', 'vehicle_contract', 'vehicle_contract_type', 'driver_license', 'driver_license_check'] },
  { code: 'safety', label: 'Arbeitssicherheit', description: 'Begehungen, Feststellungen, Personenschäden, Vorsorge, Prüfungen der Arbeitsmittel (DGUV Vorschrift 3, Leitern, Anschlagmittel …)', models: ['inspection', 'finding', 'injury', 'health_check', 'finding_stage', 'injury_stage', 'body_part', 'equipment', 'equipment_test', 'equipment_kind'] },
  {
    code: 'acceptance',
    label: 'Abnahme und Mängel',
    description: 'Abnahme verlangen, Protokoll mit Vorbehalten und Unterschrift, fiktive Abnahme nach Fristablauf, Gewährleistung bis; Mängel mit Frist, Verantwortlichen und Nachunternehmer; Sicherheitseinbehalt und Bürgschaften laufen ab der Abnahme',
    models: ['acceptance', 'defect'],
  },
  {
    code: 'change_orders',
    label: 'Nachträge',
    description: 'Zusätzliche und geänderte Leistungen, Mengenänderungen und Behinderungen zum Auftrag: ankündigen, als Nachtrag anbieten, beauftragt in den Auftrag übernehmen; Erinnerung bei fehlender Ankündigung und ausbleibender Antwort',
    models: ['change_order', 'change_order_line'],
  },
  {
    code: 'quote_costing',
    label: 'Angebotskalkulation',
    description: 'Kalkulationsschemata mit Mittellohn und Zuschlägen, Einzelkosten je Angebotsposition (Lohn, Stoffe, Geräte, Sonstiges), kalkulierter Einheitspreis und Deckungsbeitrag, Preisblätter angelehnt an die Formblätter 221/223; mit der Beauftragung festgeschrieben (Urkalkulation)',
    models: ['calc_scheme', 'calc_item'],
  },
  {
    code: 'permits',
    label: 'Genehmigungen und Auskünfte',
    description: 'Leitungsauskünfte, verkehrsrechtliche Anordnungen, Aufbruch- und Sondernutzungserlaubnisse u. a. je Projekt mit Aktenzeichen, Gültigkeit und Auflagen; Hinweis an Einsätzen ohne gültige Genehmigung, Erinnerung vor Ablauf',
    models: ['permit'],
  },
  { code: 'attendance', label: 'Zeiterfassung', description: 'Kommen/Gehen (Ausweis, App, Kiosk), Tagesübersicht, Monatsliste', models: ['attendance', 'attendance_day'] },
  { code: 'leave', label: 'Abwesenheiten', description: 'Urlaub, Krankheit, Freigaben, Urlaubskonto', models: ['leave', 'leave_type', 'leave_adjustment', 'vacation_notice'] },
  { code: 'expenses', label: 'Spesen', description: 'Verpflegungspauschalen, Auslöse, Fahrtkosten und Belege mit Prüfung und Übergabe an die Lohnabrechnung', models: ['expense', 'expense_rate'], requires: ['attendance'] },
  { code: 'contracts', label: 'Serviceverträge', description: 'Wartungs- und Serviceverträge mit Laufzeit, wiederkehrenden Rechnungen und Terminen vor Ort', models: ['service_contract', 'service_contract_line'] },
  { code: 'debit', label: 'SEPA-Lastschrift', description: 'Mandate am Kunden, Einzugsläufe mit pain.008-Datei für die Bank', models: ['debit_run', 'debit_run_line'] },
  {
    code: 'securities',
    label: 'Sicherheiten und Bauabzugsteuer',
    description: 'Bürgschaften (gestellt und erhalten) mit Rückgabe-Erinnerung, Freistellungsbescheinigungen der Nachunternehmer, Anmeldungen der Bauabzugsteuer (§ 48 EStG) mit Abrechnungsbeleg',
    models: ['guarantee', 'tax_exemption', 'construction_tax_return'],
  },
  { code: 'transfer', label: 'SEPA-Überweisung', description: 'Zahlungsläufe für fällige Eingangsrechnungen mit Skonto und pain.001-Datei für die Bank', models: ['payment_run', 'payment_run_line'], requires: ['vendor_bills'] },
  { code: 'helpdesk', label: 'Tickets', description: 'Tickets für Kunden und intern (z. B. IT) mit Teams je Abteilung, Fristen, Antwort per E-Mail, Meine Tickets und Einsatz vor Ort', models: ['ticket', 'ticket_category', 'ticket_stage', 'ticket_team'] },
  { code: 'qm', label: 'Qualitätsmanagement', description: 'Dokumentenlenkung mit Prüfung, Freigabe, Lesebestätigung und Wiedervorlage; QM-Handbuch für alle; Prozesslandkarte; Gefährdungsbeurteilungen und Risiken mit Maßnahmen', models: ['qm_document', 'qm_doc_version', 'qm_read_receipt', 'qm_doc_type', 'qm_chapter', 'qm_process', 'qm_assessment', 'qm_hazard', 'qm_measure'] },
  { code: 'lms', label: 'Schulungen', description: 'Kurse online, SCORM, Präsenz und extern; Schulungspflichten mit Fälligkeit, Unterschriftenliste, Qualifikationsmatrix', models: ['lms_course', 'lms_lesson', 'lms_question', 'lms_requirement', 'lms_assignment', 'lms_session', 'lms_session_participant', 'lms_completion', 'employee_function'] },
  { code: 'payroll', label: 'Lohnexport', description: 'Monatsexport nach DATEV LODAS mit Zuschlägen, Überstundenauszahlung und Kostenstellen', models: ['payroll_export', 'payroll_master_export', 'payroll_surcharge', 'overtime_payout'], requires: ['attendance', 'leave'] },
];

const moduleOfModel = new Map(MODULES.flatMap((m) => m.models.map((n) => [n, m.code] as const)));
let off = new Set<string>();

export const isModuleOn = (code: string) => !off.has(code);
/** Ist das Modell eingeschaltet? (Kernmodelle immer) */
export const isModelOn = (model: string) => {
  const m = moduleOfModel.get(model);
  return !m || !off.has(m);
};

/** Für Endpunkte ohne Modell (z. B. Bankabgleich): 404, wenn das Modul aus ist */
export function requireModule(code: string) {
  if (off.has(code)) throw new NotFoundException({ message: `${MODULES.find((m) => m.code === code)?.label ?? code} ist ausgeschaltet` });
}

export async function loadModules(tx: Tx = db) {
  const rows = await tx.select().from(modules);
  off = new Set(rows.filter((r) => !r.active).map((r) => r.code));
}

export function listModules() {
  return MODULES.map((m) => ({ code: m.code, label: m.label, description: m.description, requires: m.requires ?? [], active: !off.has(m.code) }));
}

/** Ein-/Ausschalten mit Prüfung der Abhängigkeiten */
export async function setModule(code: string, active: boolean, userId: number) {
  const m = MODULES.find((x) => x.code === code);
  if (!m) throw new NotFoundException({ message: `Modul „${code}“ gibt es nicht` });
  if (active) {
    const missing = (m.requires ?? []).filter((r) => off.has(r));
    if (missing.length) throw new UserError(`Erst einschalten: ${missing.map((r) => MODULES.find((x) => x.code === r)!.label).join(', ')}`, 409);
  } else {
    const users = MODULES.filter((x) => x.requires?.includes(code) && !off.has(x.code));
    if (users.length) throw new UserError(`Erst ausschalten: ${users.map((x) => x.label).join(', ')} (braucht ${m.label})`, 409);
  }
  await db.transaction(async (tx) => {
    await tx.insert(modules).values({ code, active, updatedBy: userId }).onConflictDoUpdate({ target: modules.code, set: { active, updatedAt: new Date(), updatedBy: userId } });
    await loadModules(tx);
  });
  return listModules().find((x) => x.code === code)!;
}

let listener: PoolClient | null = null;
export function listenModules() {
  const log = new Logger('Module');
  const reload = () => void loadModules().catch((e) => log.error(errText(e)));
  const listen = async () => {
    try {
      listener = await pool.connect();
      listener.on('notification', reload);
      listener.on('error', () => {
        listener?.release(true);
        listener = null;
        setTimeout(listen, 5_000).unref();
      });
      await listener.query('LISTEN kraken_modules');
    } catch {
      setTimeout(listen, 5_000).unref();
    }
  };
  void listen();
}

export const moduleCodes = () => MODULES.map((m) => m.code);

/** Endpunkte eines Moduls: antworten mit 404, solange das Modul ausgeschaltet ist (an Klasse oder Methode) */
export function ModuleOn(code: string) {
  @Injectable()
  class ModuleGuard implements CanActivate {
    canActivate() {
      requireModule(code);
      return true;
    }
  }
  return UseGuards(ModuleGuard);
}
