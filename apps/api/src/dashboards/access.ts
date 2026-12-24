/**
 * Wer darf was in SQL-Panels lesen? Die Nur-Lese-Anmeldung (reader.ts) bekommt NUR die Tabellen aus READABLE_TABLES –
 * eine neue Tabelle ist also zunächst gesperrt, bis sie hier eingeordnet ist (der Test „jede Tabelle ist eingeordnet“ erinnert daran).
 * Früher galt das Gegenteil (alles lesbar, nur eine Liste gesperrt): eine vergessene Tabelle wäre sofort offen gewesen.
 *
 * Neue Tabelle in einer Migration? Hier eintragen:
 *  - READABLE_TABLES, wenn sie für Auswertungen taugt (ggf. mit HIDDEN_COLUMNS für einzelne heikle Spalten),
 *  - HIDDEN_TABLES bei Zugangsdaten, Dateien, Notizen, Verläufen, Postfächern, Gesundheits-, Bank- oder Lohndaten.
 */

/** gar nicht lesbar: Zugangsdaten, Dateien, Notizen und Verläufe, Postfächer, Gesundheitsdaten, Bankdaten, Lohn */
export const HIDDEN_TABLES = [
  'api_keys', 'revoked_tokens', 'auth_version', 'odoo_import_state', 'auth_providers', 'auth_group_roles', 'attachments', 'audit_log', 'events', 'messages', 'notifications', 'mail_outbox',
  'inbox_messages', 'health_checks', 'injuries', 'injury_body_parts', 'partner_banks', 'payroll_exports', '__drizzle_migrations',
  'lms_scorm_files', 'payroll_master_exports', 'job_runs', 'mail_server', 'privacy_log', 'calendar_feeds',
  // Automatisierungen: Regeln (Adressen der Webformulare), Protokoll mit Inhalten der Datensätze, Lesestand
  'automations', 'automation_runs', 'automation_done', 'automation_cursor',
  // Angebotskalkulation: Einzelkosten und Zuschläge (Feldrecht „sale_order.costing“)
  'calc_schemes', 'calc_items',
  // Antworten auf Anfragen einzelner Personen (Wiederholung nach Funkloch)
  'request_results',
  // Druckvorlagen: Bilddateien
  'print_logos',
];

/** Spalten, die fehlen (Rest der Tabelle lesbar): Kennwörter, private Anschrift, Bankverbindungen, Kartennummern, Freitexte zu Abwesenheiten, Kostensätze */
export const HIDDEN_COLUMNS: Record<string, string[]> = {
  users: ['password_hash', 'notify_email', 'last_login_at', 'external_id', 'sessions_valid_from', 'totp_secret_enc', 'totp_enabled_at', 'totp_pending_enc', 'totp_last_step', 'totp_recovery'],
  // alle Felder mit Feldrecht „employee.private“ oder „project.costing“ (models/hr.ts) – test/dashboard-access.test.mjs prüft das
  employees: [
    'private_street', 'private_house_number', 'private_zip', 'private_city', 'birthday', 'notes', 'badge',
    'overtime_minutes', 'wage_type', 'vacation_days', 'vacation_days_left', 'hourly_cost',
  ],
  // Kostensatz (Feldrecht „project.costing“): SQL-Panels zeigen allen Betrachtern dasselbe
  companies: ['default_hourly_cost'],
  // Angebotskalkulation (Feldrecht „sale_order.costing“, models/quote-costing.ts)
  sale_orders: ['calc_scheme_id', 'calc_rates', 'calc_hours', 'calc_cost', 'calc_amount', 'calc_lines', 'calc_missing', 'calc_margin', 'calc_margin_percent'],
  sale_order_lines: ['calc_hours', 'calc_cost', 'calc_labor', 'calc_material', 'calc_equipment', 'calc_other', 'calc_price'],
  // Preisliste am Kunden (Feldrecht „price_list.read“): der Name verrät oft den Rabatt
  partners: ['price_list_id'],
  bank_statements: ['iban', 'opening_balance', 'closing_balance'],
  bank_statement_lines: ['counterparty_name', 'counterparty_iban', 'remittance', 'end_to_end_id', 'bank_ref', 'dedupe_key', 'suggestions', 'note'],
  debit_run_lines: ['iban', 'bic', 'account_holder', 'mandate_ref'],
  payment_run_lines: ['iban', 'bic', 'account_holder'],
  vehicle_cards: ['number'],
  // Führerschein: Nummer, Auflagen (z. B. Sehhilfe) und Notizen sind persönlich
  driver_licenses: ['license_number', 'restrictions', 'notes'],
  driver_license_checks: ['notes'],
  leaves: ['note', 'reject_reason'],
  vacation_notices: ['note'],
  vendor_bills: ['document_text'],
  // Freigaben: Begründungen und Name des Datensatzes (sonst sähe man Datensätze, die man nicht lesen darf)
  approval_requests: ['note', 'decision_note', 'record_name'],
  tickets: ['reply_token'],
};

/** lesbar (ohne die Spalten aus HIDDEN_COLUMNS) – alles andere bleibt gesperrt */
export const READABLE_TABLES = [
  'acceptances', 'approval_requests', 'approval_rules', 'assignments', 'attendance_days', 'attendances', 'backup_log', 'bank_statement_lines', 'bank_statements', 'billing_reminders', 'body_parts', 'business_areas',
  'cable_cuts', 'cable_pieces', 'change_order_lines', 'change_orders', 'companies', 'construction_tax_returns', 'custom_area_roles', 'custom_areas', 'custom_fields', 'dashboards', 'datanorm_imports', 'datev_doc_exports', 'datev_payment_exports', 'datev_payment_items',
  'debit_run_lines', 'debit_runs', 'defects', 'departments', 'device_kinds', 'devices', 'driver_license_checks', 'driver_license_reminders', 'driver_licenses', 'employee_function_links', 'employee_functions', 'employees', 'equipment', 'equipment_kinds', 'equipment_reminders', 'equipment_tests',
  'expense_advances', 'expense_countries', 'expense_rates', 'expense_reminders', 'expense_trips', 'expenses', 'finding_stages', 'findings',
  'form_entries', 'form_template_versions', 'form_templates', 'geocode_cache', 'guarantees', 'injury_stages', 'inspections', 'installed_packages',
  'invoice_lines', 'invoice_payments', 'invoices', 'lead_lost_reasons', 'lead_sources', 'lead_stages', 'leads', 'leave_adjustments',
  'leave_sick_cuts', 'leave_types', 'leaves', 'lms_assignments', 'lms_attempts', 'lms_completions', 'lms_courses', 'lms_lessons', 'lms_questions',
  'lms_requirement_departments', 'lms_requirement_employees', 'lms_requirement_functions', 'lms_requirements', 'lms_scorm_packages',
  'lms_session_participants', 'lms_sessions', 'maintenance_tags', 'material_request_lines', 'material_requests', 'measurement_lines',
  'measurement_sheets', 'measurements', 'modules', 'overtime_payouts', 'partners', 'payment_run_lines', 'payment_runs', 'payroll_surcharges', 'permits', 'print_documents', 'print_layouts', 'price_list_items', 'price_lists', 'product_categories', 'products',
  'project_template_steps', 'project_templates', 'projects', 'purchase_order_lines', 'purchase_orders', 'qm_assessments', 'qm_chapters',
  'qm_doc_types', 'qm_doc_versions', 'qm_document_chapters', 'qm_document_departments', 'qm_document_roles', 'qm_documents', 'qm_hazards',
  'qm_measures', 'qm_process_automations', 'qm_process_courses', 'qm_process_documents', 'qm_process_snapshots', 'qm_processes', 'qm_read_receipts', 'roles',
  'sale_order_lines', 'sale_orders', 'sequences', 'service_contract_devices', 'service_contract_lines', 'service_contracts',
  'stock_inventories', 'stock_inventory_lines', 'stock_locations', 'stock_moves', 'stock_quants', 'stock_reorder_rules', 'supplier_discounts', 'supplier_items', 'task_assignees', 'task_stages', 'tasks',
  'tax_exemptions', 'tax_notes', 'terms', 'text_snippets', 'ticket_categories', 'ticket_stages', 'ticket_team_members', 'ticket_teams', 'tickets', 'uoms', 'user_companies',
  'user_roles', 'users', 'vacation_notices', 'vehicle_accidents', 'vehicle_cards', 'vehicle_contract_types', 'vehicle_contracts', 'vehicle_fuelings',
  'vehicle_maintenance_tags', 'vehicle_maintenances', 'vehicle_odometer', 'vehicle_reminders', 'vehicle_service_plans', 'vehicles',
  'vendor_bill_lines', 'vendor_bill_payments', 'vendor_bills', 'view_settings', 'work_orders', 'work_outputs', 'work_quotas', 'work_report_crew', 'work_report_lines',
  'work_reports', 'work_targets', 'work_unit_types'
];

const readable = new Set(READABLE_TABLES);
const hidden = new Set(HIDDEN_TABLES);
/** Tabellen eigener Bereiche (x_<kürzel>, Migration 0180): lesbar wie die festen Bereiche, die sie ergänzen */
export const isAreaTable = (t: string) => /^x_[a-z][a-z0-9_]*$/.test(t);
export const isReadableTable = (t: string) => readable.has(t) || isAreaTable(t);
/** eingeordnet = ausdrücklich lesbar oder ausdrücklich gesperrt */
export const isClassified = (t: string) => isReadableTable(t) || hidden.has(t);
