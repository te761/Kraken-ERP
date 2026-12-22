import { eq, sql } from 'drizzle-orm';
import { hashPassword } from '../auth/password';
import { config } from '../config';
import { ENCRYPTED_COLUMNS, decryptSecretInfo, encryptSecret } from '../core/secrets';
import { productionSecretProblems, weakAllowed, weakSecretProblem } from '../core/weak';
import { db } from './client';
import { bodyParts, stockLocations, companies, findingStages, injuryStages, roles, sequences, taskStages, uoms, userCompanies, userRoles, users } from './schema';

/** Rechte für Fuhrpark-Wartung und Arbeitssicherheit (auch in Migration 0014 für bestehende Rollen nachgetragen) */
const DISPO_SAFETY = ['vehicle_maintenance', 'vehicle_accident', 'inspection', 'finding'];
const DISPO_READ = ['maintenance_tag.read', 'maintenance_tag.create', 'finding_stage.read'];
/** Fuhrpark: Karten, Tankungen, Kilometerstand, Wartungsintervalle, Verträge */
const FLEET = ['vehicle_card', 'vehicle_fueling', 'vehicle_odometer', 'vehicle_service_plan', 'vehicle_contract', 'vehicle_contract_type', 'driver_license', 'driver_license_check'];
/** Führerscheinkontrolle (auch in Migration 0172): Personal liest, Monteure sehen den eigenen */
const DRIVER_LICENSE_READ = ['driver_license.read', 'driver_license_check.read'];
/** Abnahme und Mängel (auch in Migration 0173): Disposition voll, Faktura Abnahmen, Monteure die zugewiesenen Mängel */
const ACCEPTANCE_FULL = ['acceptance', 'defect'].flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.write`]);
const ACCEPTANCE_READ = ['acceptance.read', 'defect.read'];
/** Nachträge (auch in Migration 0174): Faktura und Vertrieb voll, Disposition und Dienstzugang (API) lesen */
const CHANGE_ORDER_FULL = ['change_order', 'change_order_line'].flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.write`, `${m}.delete`]);
const CHANGE_ORDER_READ = ['change_order.read', 'change_order_line.read'];
/** Angebotskalkulation (auch in Migration 0175): Faktura pflegt die Schemata, Vertrieb kalkuliert */
const CALC_ITEMS = ['calc_item.read', 'calc_item.create', 'calc_item.write', 'calc_item.delete', 'sale_order.costing'];
const CALC_FULL = ['calc_scheme.read', 'calc_scheme.create', 'calc_scheme.write', 'calc_scheme.delete', ...CALC_ITEMS];
/** Genehmigungen und Auskünfte (auch in Migration 0176): Disposition voll, Monteure, Faktura und Dienstzugang (API) lesen */
const PERMIT_FULL = ['permit.read', 'permit.create', 'permit.write', 'permit.delete'];
const MONTEUR_SAFETY = ['vehicle_accident'];
const SAFETY_FULL = ['inspection', 'finding', 'injury', 'health_check', 'finding_stage', 'injury_stage', 'body_part', 'equipment', 'equipment_test', 'equipment_kind'];
const SAFETY_READ = ['employee', 'department', 'project', 'vehicle', 'user', 'company', 'partner'];
/** Stufe 6 */
const PURCHASE = ['purchase_order', 'purchase_order_line', 'material_request', 'material_request_line', 'vendor_bill', 'vendor_bill_line'];
const STOCK = ['stock_move', 'stock_location', 'cable_piece', 'stock_inventory', 'stock_inventory_line'];
const READONLY_SAFETY = ['vehicle_maintenance', 'maintenance_tag', 'inspection', 'finding', 'finding_stage'];
/** Lieferantenpreise, Rabattgruppen und Datanorm-Import (Einkauf, Stammdatenpflege: voll; Lager, Disposition, Faktura: lesen) */
const SUPPLIER_PRICES = ['supplier_item', 'supplier_discount', 'datanorm_import'].flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.write`, `${m}.delete`]);
const SUPPLIER_PRICES_READ = ['supplier_item.read', 'supplier_discount.read'];
const REORDER = ['stock_reorder_rule.read', 'stock_reorder_rule.create', 'stock_reorder_rule.write', 'stock_reorder_rule.delete'];
/** Sicherheiten und Bauabzugsteuer: Bürgschaften, Freistellungsbescheinigungen, Anmeldungen (Faktura voll; Einkauf pflegt die Bescheinigungen) */
const SECURITIES = ['guarantee', 'tax_exemption'].flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.write`, `${m}.delete`]).concat(['construction_tax_return.read', 'construction_tax_return.write']);
const SECURITIES_PURCHASE = ['tax_exemption.read', 'tax_exemption.create', 'tax_exemption.write', 'guarantee.read', 'construction_tax_return.read'];
const SECURITIES_READ = ['guarantee.read', 'tax_exemption.read', 'construction_tax_return.read'];
/** Prüfpflichtige Arbeitsmittel (auch in Migration 0170): alle sehen; Monteure sehen nur die eigenen und melden Defekte */
/** Preislisten und Textbausteine: wer Angebote oder Rechnungen schreibt, pflegt sie; Stammdaten und Nur Lesen sehen die Listen */
const PRICING = ['price_list', 'price_list_item', 'text_snippet'].flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.write`, `${m}.delete`]);
const PRICING_READ = ['price_list.read', 'price_list_item.read'];
const EQUIPMENT_ALL = ['equipment.read', 'equipment.all', 'equipment_test.read', 'equipment_kind.read'];
const EQUIPMENT_OWN = ['equipment.read', 'equipment_test.read'];
const EQUIPMENT_STORE = ['equipment.read', 'equipment.create', 'equipment.write', 'equipment_test.read', 'equipment_kind.read'];

/**
 * Grunddaten anlegen. Idempotent: läuft bei jedem Start, legt aber nur an, was fehlt,
 * und überschreibt nie Änderungen aus der Oberfläche.
 */
export async function seed() {
  await db.transaction(async (tx) => {
    let [company] = await tx.select().from(companies).orderBy(companies.id).limit(1);
    if (!company) {
      [company] = await tx.insert(companies).values({ name: config.seed.companyName }).returning();
    }

    const roleDefs = [
      { name: 'Administrator', description: 'Vollzugriff auf alles', permissions: ['*'] },
      {
        name: 'Stammdatenpflege',
        description: 'Kontakte, Mitarbeiter und Produkte lesen und bearbeiten',
        permissions: ['partner', 'partner_bank', 'employee', 'department', 'product', 'product_category', 'uom']
          .flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.write`])
          .concat(['company.read', 'user.read', 'employee.private'])
          .concat(SUPPLIER_PRICES, PRICING_READ),
      },
      {
        name: 'Disposition',
        description: 'Projekte, Aufgaben und Einsätze planen; Stammdaten lesen',
        permissions: ['project', 'task', 'assignment', 'vehicle', 'work_report', 'work_report_line', 'form_entry', 'material_request', 'material_request_line', ...DISPO_SAFETY, ...FLEET]
          .flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.write`])
          .concat(['work_unit_type', 'work_quota', 'work_target', 'work_output', 'work_order'].flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.write`, `${m}.delete`]).concat(['performance.approve']))
          .concat(['purchase_order.read', 'purchase_order_line.read', 'stock_quant.read', 'stock_location.read', 'cable_piece.read', 'product.read', 'uom.read', 'stock_reorder_rule.read', ...SUPPLIER_PRICES_READ])
          .concat(['assignment.delete', 'form_template.read', 'task_stage.read', 'partner.read', 'employee.read', 'department.read', 'company.read', ...DISPO_READ])
          .concat(['attendance.read', 'attendance_day.read', 'attendance.self', 'leave.read', 'leave_type.read', 'leave.self', 'expense.self', 'fleet.self', 'performance.self', ...EQUIPMENT_ALL])
          .concat(['business_area.read', 'project_template.read', 'project_template_step.read', 'device.read', 'device.create', 'device.write', 'device.delete'])
          .concat(['ticket.read', 'ticket.create', 'ticket.write', 'ticket_category.read', 'ticket_stage.read', 'ticket_team.read', ...ACCEPTANCE_FULL, ...CHANGE_ORDER_READ, ...PERMIT_FULL]),
      },
      {
        name: 'Schulungsverwaltung',
        description: 'Kurse und Schulungspflichten pflegen, Präsenz-Termine mit Unterschriftenliste durchführen, Nachweise prüfen, Qualifikationsmatrix',
        permissions: ['lms_course', 'lms_lesson', 'lms_question', 'lms_requirement', 'lms_assignment', 'lms_session', 'lms_session_participant', 'lms_completion', 'employee_function']
          .flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.write`, `${m}.delete`])
          .concat(['employee.read', 'department.read', 'user.read', 'qm_document.read', 'company.read']),
      },
      {
        name: 'Qualitätsmanagement',
        description: 'QM-Dokumente anlegen und pflegen, Fassungen einreichen, Dokumentarten, Normkapitel und Verteiler verwalten; sieht Lesebestätigungen. Prüfen und freigeben darf, wer in der Fassung eingetragen ist.',
        permissions: ['qm_document', 'qm_doc_version', 'qm_doc_type', 'qm_chapter', 'qm_process', 'qm_assessment', 'qm_hazard', 'qm_measure']
          .flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.write`])
          .concat(['qm_document.delete', 'qm_doc_version.delete', 'qm_process.delete', 'qm_hazard.delete', 'qm_measure.delete', 'qm_read_receipt.read', 'lms_course.read'])
          .concat(['user.read', 'role.read', 'department.read', 'employee.read', 'company.read']),
      },
      {
        name: 'Arbeitsschutz',
        description: 'Gefährdungsbeurteilungen erstellen und pflegen, Maßnahmen nach STOP mit Fristen und Wirksamkeitskontrolle; sieht Prozesslandkarte, QM-Dokumente und Kurse zum Verknüpfen',
        permissions: ['qm_assessment', 'qm_hazard', 'qm_measure']
          .flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.write`, `${m}.delete`])
          .concat(['qm_process.read', 'qm_document.read', 'lms_course.read', 'lms_requirement.read', 'user.read', 'department.read', 'employee.read', 'company.read']),
      },
      {
        name: 'Tickets bearbeiten',
        description: 'Tickets der eigenen Teams bearbeiten (Kundendienst, IT, Hausverwaltung …), antworten, Einsätze vor Ort anstoßen; Teams, Kategorien und Phasen pflegen. Welche Tickets man sieht, bestimmen die Teams.',
        permissions: ['ticket', 'ticket_category', 'ticket_stage', 'ticket_team']
          .flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.write`])
          .concat(['ticket_category.delete', 'ticket_stage.delete', 'partner.read', 'partner.create', 'partner.write', 'device.read', 'service_contract.read', 'project.read', 'task.read', 'task.create'])
          .concat(['form_template.read', 'task_stage.read', 'user.read', 'employee.read', 'department.read', 'company.read', 'business_area.read', 'invoice.read', 'sale_order.read', 'product.read', 'defect.read', 'defect.create', 'acceptance.read']),
      },
      {
        name: 'Monteur',
        description: 'Eigene Einsätze sehen, Bautagesberichte mit Fotos und Unterschrift erfassen',
        permissions: ['work_report', 'work_report_line', 'form_entry', 'material_request', 'material_request_line', ...MONTEUR_SAFETY]
          .flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.write`])
          .concat(['attendance.self', 'leave.self', 'expense.self', 'fleet.self', 'performance.self', 'cable_piece.read', 'cable_piece.write', 'cable_cut.read', 'stock_quant.read', 'stock_location.read', 'stock_move.read', 'stock_move.create', 'stock_move.write'])
          .concat(['form_template.read', 'task.read', 'project.read', 'assignment.read', 'employee.read', 'vehicle.read', 'product.read', 'uom.read', 'partner.read'])
          .concat(['business_area.read', 'device.read', 'device.create', 'device.write', ...EQUIPMENT_OWN, ...DRIVER_LICENSE_READ, 'defect.read', 'defect.write', 'permit.read']),
      },
      {
        name: 'Faktura',
        description: 'Aufträge, Aufmaße prüfen und freigeben, Rechnungen erstellen, buchen und stornieren; Nachkalkulation der Projekte',
        permissions: ['sale_order', 'sale_order_line', 'measurement', 'measurement_line', 'invoice', 'invoice_line', 'vendor_bill', 'vendor_bill_line']
          .flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.write`, `${m}.delete`])
          .concat(['invoice_payment.read', 'invoice_payment.create', 'invoice_payment.delete', 'vendor_bill_payment.read', 'vendor_bill_payment.create', 'vendor_bill_payment.delete', 'bank_statement.read', 'bank_statement.create', 'bank_statement.delete', 'datev_payment_export.read', 'datev_payment_export.create'])
          .concat(['business_area.read', 'project_template.read', 'device.read', 'lead.read', 'lead_stage.read', 'lead_source.read', 'lead_lost_reason.read'])
          .concat(['service_contract', 'service_contract_line'].flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.write`]).concat(['service_contract_line.delete']))
          .concat(['debit_run', 'debit_run_line', 'payment_run'].flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.write`, `${m}.delete`]))
          // Überweisungen entstehen nur durch „Fällige einsammeln“; vor dem Verbuchen lässt sich eine Zeile löschen
          .concat(['payment_run_line.read', 'payment_run_line.delete'])
          .concat(['bank_statement_line.read', 'bank_statement_line.write', 'measurement_sheet.read', 'measurement_sheet.create', 'measurement_sheet.write', 'measurement_sheet.delete', 'mail_outbox.read'])
          .concat(['inbox_message.read', 'inbox_message.write', 'purchase_order.read', 'purchase_order_line.read', 'product_category.read', 'partner.read', 'partner.write', 'project.read', 'task.read', 'work_report.read', 'work_report_line.read', 'product.read', 'uom.read', 'company.read', 'user.read'])
          .concat(['project.costing', ...SUPPLIER_PRICES_READ, ...SECURITIES, ...PRICING, 'acceptance.read', 'acceptance.create', 'acceptance.write', 'defect.read', ...CHANGE_ORDER_FULL, ...CALC_FULL, 'permit.read']),
      },
      {
        name: 'Vertrieb',
        description: 'Leads von Privat- und Geschäftskunden, Vor-Ort-Termine, Angebote mit Varianten und Wahlpositionen, Auftrag erhalten (mit Projekt aus Vorlage)',
        permissions: ['lead', 'partner', 'sale_order', 'sale_order_line', 'service_contract', 'service_contract_line']
          .flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.write`])
          .concat(['lead_stage.read', 'lead_source.read', 'lead_lost_reason.read', 'sale_order_line.delete', 'service_contract_line.delete', 'partner_bank.read', 'form_template.read'])
          .concat(['business_area.read', 'project_template.read', 'project.read', 'project.create', 'task.read', 'product.read', 'product_category.read', 'uom.read', 'employee.read', 'user.read', 'company.read', 'device.read'])
          .concat(['ticket.read', 'ticket.create', 'ticket.write', 'ticket_category.read', 'ticket_stage.read', 'ticket_team.read', ...PRICING, ...ACCEPTANCE_READ, ...CHANGE_ORDER_FULL, ...CALC_ITEMS, 'calc_scheme.read']),
      },
      {
        name: 'Arbeitssicherheit',
        description: 'Begehungen, Feststellungen, Personenschäden und arbeitsmedizinische Vorsorge (Fachkraft für Arbeitssicherheit)',
        permissions: SAFETY_FULL.flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.write`, `${m}.delete`]).concat(SAFETY_READ.map((m) => `${m}.read`)),
      },
      {
        name: 'Einkauf',
        description: 'Bestellungen anlegen, freigeben (bis zur eigenen Freigabegrenze) und Wareneingänge buchen; Lieferanten und Produkte pflegen',
        permissions: [...PURCHASE, 'product', 'partner', 'partner_bank']
          .flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.write`])
          .concat(['vendor_bill_payment.read', 'vendor_bill_payment.create', 'vendor_bill_payment.delete', 'inbox_message.read', 'inbox_message.write', 'purchase_order.delete', 'purchase_order_line.delete', 'stock_quant.read', 'stock_location.read', 'stock_move.read', 'project.read', 'task.read', 'uom.read', 'product_category.read', 'company.read', 'user.read', 'business_area.read', 'project_template.read', 'device.read'])
          .concat(SUPPLIER_PRICES, SECURITIES_PURCHASE, REORDER, ACCEPTANCE_READ),
      },
      {
        name: 'Lager',
        description: 'Bestand, Lagerbewegungen, Kabelstücke, Kommissionieren und Ausgeben, Wareneingang',
        permissions: [...STOCK, 'material_request', 'material_request_line']
          .flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.write`])
          .concat(['stock_quant.read', 'cable_cut.read', 'purchase_order.read', 'purchase_order.write', 'purchase_order_line.read', 'purchase_order_line.write', 'product.read', 'product.write', 'uom.read', 'vehicle.read', 'project.read', 'task.read', 'partner.read', 'business_area.read', 'project_template.read', 'device.read', ...SUPPLIER_PRICES_READ, ...REORDER, ...EQUIPMENT_STORE]),
      },
      {
        name: 'Personal',
        description: 'Mitarbeiter, Zeiterfassung (Anwesenheiten korrigieren, Tagesübersicht prüfen), Ausweise zuordnen, Urlaub und Abwesenheiten (alle Anträge genehmigen, Urlaubskonto)',
        permissions: ['employee', 'department', 'attendance', 'attendance_day', 'leave', 'leave_type', 'leave_adjustment', 'vacation_notice']
          .flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.write`])
          .concat(['attendance.delete', 'leave_adjustment.delete', 'vacation_notice.delete', 'company.read', 'user.read', 'attendance.self', 'leave.self', 'expense.self', 'fleet.self', 'performance.self', 'payout.approve', 'payroll_surcharge.read', 'payroll_surcharge.create', 'payroll_surcharge.write', 'payroll_surcharge.delete', 'overtime_payout.read', 'overtime_payout.create', 'overtime_payout.write', 'leave.approve', 'expense.read', 'expense.create', 'expense.write', 'expense.delete', 'expense.approve', 'expense_rate.read', 'expense_rate.create', 'expense_rate.write', 'expense_rate.delete', 'expense_trip.read', 'expense_trip.create', 'expense_trip.write', 'expense_trip.delete', 'expense_country.read', 'expense_country.create', 'expense_country.write', 'expense_country.delete', 'expense_advance.read', 'expense_advance.create', 'expense_advance.write', 'payroll_export.read', 'payroll_export.create', 'payroll_master_export.read', 'payroll_master_export.create', 'performance.approve', 'employee.private', ...DRIVER_LICENSE_READ].concat(['work_unit_type', 'work_quota', 'work_target', 'work_output', 'work_order'].flatMap((m) => [`${m}.read`, `${m}.create`, `${m}.write`, `${m}.delete`]))),
      },
      {
        name: 'Zeiterfassung (Terminal)',
        description: 'Für Stempel-Kiosk und Terminals: Kommen/Gehen mit RFID-Ausweis. Benutzer mit API-Schlüssel anlegen, sonst nichts.',
        permissions: ['attendance.kiosk'],
      },
      {
        name: 'Prozessverantwortliche',
        description: 'Automatisierungen anlegen und ändern (Einstellungen › Automatisierungen): Auslöser, Bedingungen und Aktionen ohne Programmierung. Eine Regel handelt mit den Rechten der Person, die zuletzt geändert hat, was sie tut – sie kann also nur, was diese Person auch darf. Webformulare richtet ein Administrator ein.',
        permissions: ['automation.read', 'automation.create', 'automation.write', 'automation.delete', 'automation_run.read', 'notification.send', 'mail.send', 'notes.write'],
      },
      {
        name: 'Dienstzugang (API)',
        description: 'Für Anbindungen über die API mit einem API-Schlüssel: liest Geschäftsdaten, Ereignisse und Abwesenheiten (ohne Diagnosen), schreibt Notizen, legt Leads und Tickets an, versendet E-Mails zu Datensätzen und Benachrichtigungen. Weitere Schreibrechte nur gezielt ergänzen.',
        permissions: [
          'partner', 'employee', 'department', 'product', 'project', 'task', 'task_stage', 'assignment', 'work_report', 'form_entry',
          'form_template', 'sale_order', 'measurement', 'invoice', 'vehicle', 'vehicle_maintenance', 'vehicle_accident', 'inspection',
          'finding', 'finding_stage', 'company', 'user', 'purchase_order', 'purchase_order_line', 'material_request', 'material_request_line',
          'stock_move', 'stock_quant', 'stock_location', 'cable_piece', 'stock_inventory', 'vendor_bill', 'vendor_bill_payment',
          'lead', 'lead_stage', 'lead_source', 'lead_lost_reason', 'service_contract', 'leave', 'leave_type', 'ticket', 'ticket_category', 'ticket_stage', 'ticket_team', 'debit_run', 'payment_run', 'qm_document', 'qm_doc_version', 'qm_doc_type', 'qm_process', 'qm_assessment', 'qm_hazard', 'qm_measure', 'lms_course', 'lms_completion', 'lms_assignment', 'lms_session', 'employee_function',
        ].map((m) => `${m}.read`).concat([...SUPPLIER_PRICES_READ, ...SECURITIES_READ, 'stock_reorder_rule.read', 'attendance_day.read', 'notes.write', 'notification.send', 'mail.send', 'lead.create', 'ticket.create', 'ticket.write', 'work_order.read', ...ACCEPTANCE_READ, ...CHANGE_ORDER_READ, 'permit.read']),
      },
      {
        name: 'Dashboards gestalten',
        description: 'Eigene Dashboards ohne Programmierung anlegen und mit Rollen oder allen teilen (z. B. Geschäftsführung, Bereichsleitung).',
        permissions: ['dashboard.create'],
      },
      {
        name: 'Dashboards mit SQL (Entwicklung)',
        description: 'Dashboards mit SQL-Abfragen wie in Grafana, Datenmodell ansehen, Übersichten der Apps ändern. Abfragen laufen nur lesend und ohne sensible Tabellen.',
        permissions: ['dashboard.create', 'dashboard.sql', 'dashboard.manage'],
      },
      {
        name: 'Nur Lesen',
        description: 'Stammdaten ansehen',
        permissions: ['partner', 'partner_bank', 'employee', 'department', 'product', 'product_category', 'uom', 'company', 'project', 'task', 'task_stage', 'assignment', 'vehicle', 'form_entry', 'form_template', ...READONLY_SAFETY].map(
          (m) => `${m}.read`,
        ).concat(EQUIPMENT_ALL, ACCEPTANCE_READ),
      },
      {
        name: 'Prüfer Arbeitsmittel',
        description: 'Prüfungen der Arbeitsmittel erfassen (Elektrofachkraft, befähigte Person): Prüfliste, Messwerte, Prüfprotokolle und Etiketten',
        permissions: [...EQUIPMENT_ALL, 'equipment.write', 'equipment_test.create', 'equipment_test.write', 'employee.read', 'vehicle.read', 'project.read', 'partner.read'],
      },
    ];
    // alle (außer Dienstzugängen) dürfen Anliegen an interne Teams melden (z. B. IT), das QM-Handbuch lesen und ihre Maßnahmen erledigen
    for (const r of roleDefs) if (!r.permissions.includes('*') && !['Dienstzugang (API)', 'Zeiterfassung (Terminal)'].includes(r.name)) r.permissions.push('ticket.self', 'qm.read', 'qm_doc_version.read', 'qm_measure.read', 'qm_measure.write', 'lms.self');
    for (const r of roleDefs) await tx.insert(roles).values(r).onConflictDoNothing({ target: roles.name });

    const seqDefs = [
      { code: 'partner', name: 'Kontaktnummer', prefix: 'K', padding: 6, nextNumber: 1 },
      { code: 'debitor', name: 'Debitorennummer (DATEV)', prefix: '', padding: 0, nextNumber: 10000 },
      { code: 'creditor', name: 'Kreditorennummer (DATEV)', prefix: '', padding: 0, nextNumber: 70000 },
      { code: 'employee', name: 'Personalnummer', prefix: '', padding: 5, nextNumber: 1 },
      { code: 'task', name: 'Aufgabennummer', prefix: 'A-', padding: 5, nextNumber: 1 },
      { code: 'assignment', name: 'Einsatznummer', prefix: 'E-', padding: 5, nextNumber: 1 },
      { code: 'work_report', name: 'Bautagesbericht', prefix: 'BTB-', padding: 5, nextNumber: 1 },
      { code: 'sale_order', name: 'Auftrag', prefix: 'AU-', padding: 5, nextNumber: 1 },
      { code: 'lead', name: 'Lead', prefix: 'LD-', padding: 5, nextNumber: 1 },
      { code: 'service_contract', name: 'Servicevertrag', prefix: 'SV-', padding: 5, nextNumber: 1 },
      { code: 'debit_run', name: 'Lastschrift-Lauf', prefix: 'LL-', padding: 5, nextNumber: 1 },
      { code: 'payment_run', name: 'Zahlungslauf', prefix: 'UL-', padding: 5, nextNumber: 1 },
      { code: 'ticket', name: 'Ticket', prefix: 'TK-', padding: 5, nextNumber: 1 },
      { code: 'form_entry', name: 'Außendienst-Formular', prefix: 'FB-', padding: 5, nextNumber: 1 },
      { code: 'measurement', name: 'Aufmaß', prefix: 'AM-', padding: 5, nextNumber: 1 },
      { code: 'measurement_sheet', name: 'Aufmaßblatt', prefix: 'AB-', padding: 5, nextNumber: 1 },
      // Vorlage für die Jahreskreise RE-2026-00001 usw. (legt die Datenbank beim Buchen an)
      { code: 'invoice', name: 'Rechnung', prefix: 'RE-', padding: 5, nextNumber: 1 },
      { code: 'credit_note', name: 'Gutschrift', prefix: 'GS-', padding: 5, nextNumber: 1 },
      { code: 'vehicle_accident', name: 'Unfallbericht', prefix: 'UB-', padding: 5, nextNumber: 1 },
      { code: 'inspection', name: 'Begehung', prefix: 'BG-', padding: 5, nextNumber: 1 },
      { code: 'injury', name: 'Personenschaden', prefix: 'PS-', padding: 5, nextNumber: 1 },
      { code: 'purchase_order', name: 'Bestellung', prefix: 'BE-', padding: 5, nextNumber: 1 },
      { code: 'material_request', name: 'Materialanforderung', prefix: 'MA-', padding: 5, nextNumber: 1 },
      { code: 'cable_piece', name: 'Kabelstück', prefix: 'KP-', padding: 5, nextNumber: 1 },
      { code: 'stock_inventory', name: 'Inventur', prefix: 'INV-', padding: 5, nextNumber: 1 },
      { code: 'vendor_bill', name: 'Eingangsrechnung', prefix: 'ER-', padding: 5, nextNumber: 1 },
      { code: 'guarantee', name: 'Bürgschaft', prefix: 'BS-', padding: 5, nextNumber: 1 },
      { code: 'equipment', name: 'Arbeitsmittel (Inventarnummer)', prefix: 'BM-', padding: 5, nextNumber: 1 },
      { code: 'equipment_test', name: 'Prüfprotokoll', prefix: 'PP-', padding: 5, nextNumber: 1 },
      { code: 'driver_license_check', name: 'Führerscheinkontrolle', prefix: 'FK-', padding: 5, nextNumber: 1 },
      { code: 'acceptance', name: 'Abnahme', prefix: 'ABN-', padding: 5, nextNumber: 1 },
      { code: 'defect', name: 'Mangel', prefix: 'MG-', padding: 5, nextNumber: 1 },
      { code: 'change_order', name: 'Nachtrag', prefix: 'NT-', padding: 5, nextNumber: 1 },
      { code: 'permit', name: 'Genehmigung / Auskunft', prefix: 'GA-', padding: 5, nextNumber: 1 },
    ];
    for (const s of seqDefs) await tx.insert(sequences).values(s).onConflictDoNothing({ target: sequences.code });

    const uomDefs = [
      ['Stück', 'Stk'],
      ['Stunde', 'h'],
      ['Tag', 'Tag'],
      ['Meter', 'm'],
      ['Quadratmeter', 'm²'],
      ['Kubikmeter', 'm³'],
      ['Kilogramm', 'kg'],
      ['Tonne', 't'],
      ['Liter', 'l'],
      ['Pauschal', 'psch'],
    ];
    for (const [name, symbol] of uomDefs) await tx.insert(uoms).values({ name, symbol }).onConflictDoNothing({ target: uoms.symbol });

    // Aufgabenphasen nur beim allerersten Start anlegen – danach gehören sie der Firma
    const [{ stages }] = await tx.select({ stages: sql<number>`count(*)::int` }).from(taskStages);
    if (stages === 0) {
      await tx.insert(taskStages).values([
        { name: 'Neu', sequence: 10 },
        { name: 'Vorbereitung', sequence: 20 },
        { name: 'Geplant', sequence: 30 },
        { name: 'In Ausführung', sequence: 40 },
        { name: 'Fertig gemeldet', sequence: 50 },
        { name: 'Abgeschlossen', sequence: 60, folded: true, closed: true },
        { name: 'Storniert', sequence: 70, folded: true, closed: true, cancelled: true },
      ]);
    }

    // Lagerorte beim ersten Start: Hauptlager und die technischen Orte für Lieferant, Verbrauch, Ausschuss, Inventur
    const [{ sl }] = await tx.select({ sl: sql<number>`count(*)::int` }).from(stockLocations).where(sql`kind <> 'vehicle'`);
    if (sl === 0) {
      await tx.insert(stockLocations).values([
        { name: 'Hauptlager', code: 'LAGER', kind: 'internal', companyId: company.id },
        { name: 'Lieferanten', kind: 'supplier' },
        { name: 'Verbrauch (Einsatzorte)', kind: 'site' },
        { name: 'Ausschuss', kind: 'scrap' },
        { name: 'Inventurdifferenz', kind: 'inventory' },
      ]);
    }

    // Phasen und Körperteile ebenfalls nur, solange noch keine da sind
    const [{ fs }] = await tx.select({ fs: sql<number>`count(*)::int` }).from(findingStages);
    if (fs === 0) {
      await tx.insert(findingStages).values([
        { name: 'Offen', sequence: 10 },
        { name: 'Maßnahme festgelegt', sequence: 20 },
        { name: 'In Umsetzung', sequence: 30 },
        { name: 'Wirksamkeit prüfen', sequence: 40 },
        { name: 'Erledigt', sequence: 50, folded: true, closed: true },
      ]);
    }
    const [{ is }] = await tx.select({ is: sql<number>`count(*)::int` }).from(injuryStages);
    if (is === 0) {
      await tx.insert(injuryStages).values([
        { name: 'Gemeldet', sequence: 10 },
        { name: 'In Klärung', sequence: 20 },
        { name: 'Maßnahmen', sequence: 30 },
        { name: 'Abgeschlossen', sequence: 40, folded: true, closed: true },
      ]);
    }
    const [{ bp }] = await tx.select({ bp: sql<number>`count(*)::int` }).from(bodyParts);
    if (bp === 0) {
      const parts = ['Kopf', 'Auge', 'Gesicht', 'Hals / Nacken', 'Schulter', 'Arm', 'Ellenbogen', 'Hand', 'Finger', 'Brust', 'Bauch', 'Rücken', 'Hüfte', 'Bein', 'Knie', 'Fuß', 'Zehen', 'Innere Organe'];
      await tx.insert(bodyParts).values(parts.map((name, i) => ({ name, sequence: (i + 1) * 10 })));
    }

    const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(users);
    if (n > 0 && config.isProduction) {
      const { stored } = productionSecretProblems(process.env);
      if (stored.length) console.warn(`[Kraken] Schwache Zugangsdaten in .env: ${stored.join('; ')}. Bei laufendem Betrieb nicht erzwungen – bitte planen und ändern (gespeicherte Geheimnisse danach neu eingeben).`);
    }
    // SECRET_KEY nachträglich gesetzt: Geheimnisse, die noch mit dem Schlüssel aus JWT_SECRET verschlüsselt sind, umschlüsseln
    if (process.env.SECRET_KEY) {
      let moved = 0;
      for (const [table, cols] of Object.entries(ENCRYPTED_COLUMNS)) {
        for (const col of cols) {
          const rows = (await tx.execute(sql`SELECT id, ${sql.identifier(col)} AS v FROM ${sql.identifier(table)} WHERE ${sql.identifier(col)} IS NOT NULL`)).rows as { id: number; v: string }[];
          for (const r of rows) {
            let info: { plain: string; legacy: boolean };
            try {
              info = decryptSecretInfo(r.v);
            } catch {
              continue; // nicht lesbar: bleibt, die Anmeldung meldet es
            }
            if (!info.legacy) continue;
            await tx.execute(sql`UPDATE ${sql.identifier(table)} SET ${sql.identifier(col)} = ${encryptSecret(info.plain)} WHERE id = ${r.id}`);
            moved++;
          }
        }
      }
      if (moved) console.log(`[Kraken] ${moved} gespeicherte(s) Geheimnis(se) auf SECRET_KEY umgeschlüsselt`);
    }
    if (n === 0) {
      // erster Start einer leeren Datenbank: Beispielwerte und schwache Zugangsdaten gar nicht erst zulassen
      // (bei laufenden Installationen nur Warnung beim Start, siehe unten – ein Wechsel dort ist aufwendig)
      const weak = weakSecretProblem(config.seed.adminPassword, 12);
      const stored = config.isProduction ? productionSecretProblems(process.env).stored : [];
      const problems = [...(weak ? [`ADMIN_PASSWORD ${weak}`] : []), ...stored];
      if (config.isProduction && problems.length && !weakAllowed()) {
        throw new Error(`Unsichere Zugangsdaten beim ersten Start – bitte in .env setzen (siehe .env.example):\n- ${problems.join('\n- ')}\n(Nur für einen Test: ALLOW_WEAK_SECRETS=1)`);
      }
      const [admin] = await tx
        .insert(users)
        .values({
          login: config.seed.adminLogin.toLowerCase(),
          name: 'Administrator',
          passwordHash: await hashPassword(config.seed.adminPassword),
          companyId: company.id,
        })
        .returning();
      const [adminRole] = await tx.select().from(roles).where(eq(roles.name, 'Administrator'));
      await tx.insert(userRoles).values({ userId: admin.id, roleId: adminRole.id });
      await tx.insert(userCompanies).values({ userId: admin.id, companyId: company.id });
      console.log(`Administrator angelegt: ${admin.login}`);
    }
  });
}
