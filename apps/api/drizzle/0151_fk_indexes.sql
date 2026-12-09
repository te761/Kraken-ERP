/* Indizes für Fremdschlüssel (Audit P1)

   Viele Verweise hatten keinen Index: Reiter mit verknüpften Datensätzen (z. B. Aufgaben eines Kontakts, Rechnungen
   eines Projekts), Filter, Prüfungen in Auslösern (z. B. Aufmaße beim Buchen einer Rechnung) und das Löschen eines
   Datensatzes (Prüfung, ob er noch verwendet wird) lasen dafür jeweils die ganze Tabelle.

   Bewusst ohne Index: company_id (wenige Unternehmen, Bedingung „leer oder eines der Unternehmen“ – ein Index hilft
   dort kaum), Verweise auf Benutzer als Bearbeiter/Genehmiger (außer user_id = „gehört zu“), Verweise auf kleine
   Auswahllisten (Einheiten, Phasen, Steuerhinweise …). test/api.test.mjs prüft, dass neue Verweise der Regel folgen.

   Hinweis Betrieb: CREATE INDEX sperrt Schreibzugriffe auf die jeweilige Tabelle, bis der Index steht – bei großen
   Datenbanken dauert das Update deshalb einige Sekunden bis Minuten. */

CREATE INDEX IF NOT EXISTS "api_keys_user_idx" ON "api_keys" ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "assignments_project_idx" ON "assignments" ("project_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "assignments_task_idx" ON "assignments" ("task_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "assignments_vehicle_idx" ON "assignments" ("vehicle_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bank_statement_lines_partner_idx" ON "bank_statement_lines" ("partner_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cable_cuts_move_idx" ON "cable_cuts" ("move_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cable_cuts_project_idx" ON "cable_cuts" ("project_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cable_cuts_task_idx" ON "cable_cuts" ("task_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cable_pieces_location_idx" ON "cable_pieces" ("location_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "datev_payment_items_export_idx" ON "datev_payment_items" ("export_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "debit_run_lines_invoice_idx" ON "debit_run_lines" ("invoice_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "debit_run_lines_partner_idx" ON "debit_run_lines" ("partner_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "debit_runs_file_idx" ON "debit_runs" ("file_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "departments_manager_idx" ON "departments" ("manager_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "departments_parent_idx" ON "departments" ("parent_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "devices_replaced_by_idx" ON "devices" ("replaced_by_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "devices_task_idx" ON "devices" ("task_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "employees_deputy_idx" ON "employees" ("deputy_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "employees_manager_idx" ON "employees" ("manager_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "employees_user_idx" ON "employees" ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "expense_trips_project_idx" ON "expense_trips" ("project_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "expenses_project_idx" ON "expenses" ("project_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "expenses_rate_idx" ON "expenses" ("rate_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "expenses_trip_idx" ON "expenses" ("trip_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "findings_user_idx" ON "findings" ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "form_entries_employee_idx" ON "form_entries" ("employee_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "form_entries_project_idx" ON "form_entries" ("project_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "form_entries_vehicle_idx" ON "form_entries" ("vehicle_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "injuries_department_idx" ON "injuries" ("department_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "injuries_project_idx" ON "injuries" ("project_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "injuries_user_idx" ON "injuries" ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inspections_department_idx" ON "inspections" ("department_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inspections_project_idx" ON "inspections" ("project_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inspections_user_idx" ON "inspections" ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "invoice_lines_deducts_invoice_idx" ON "invoice_lines" ("deducts_invoice_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "invoice_lines_measurement_idx" ON "invoice_lines" ("measurement_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "invoice_lines_order_line_idx" ON "invoice_lines" ("order_line_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "invoice_lines_product_idx" ON "invoice_lines" ("product_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "invoice_lines_task_idx" ON "invoice_lines" ("task_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "invoice_lines_vendor_bill_line_idx" ON "invoice_lines" ("vendor_bill_line_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "invoices_business_area_idx" ON "invoices" ("business_area_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "invoices_debit_run_idx" ON "invoices" ("debit_run_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "invoices_project_idx" ON "invoices" ("project_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "invoices_reversal_of_idx" ON "invoices" ("reversal_of_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "leads_business_area_idx" ON "leads" ("business_area_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "leads_order_idx" ON "leads" ("order_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "leads_project_idx" ON "leads" ("project_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "leads_user_idx" ON "leads" ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "leave_sick_cuts_employee_idx" ON "leave_sick_cuts" ("employee_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "leave_sick_cuts_restored_leave_idx" ON "leave_sick_cuts" ("restored_leave_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "leave_sick_cuts_tail_leave_idx" ON "leave_sick_cuts" ("tail_leave_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lms_assignments_completion_idx" ON "lms_assignments" ("completion_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lms_assignments_course_idx" ON "lms_assignments" ("course_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lms_assignments_requirement_idx" ON "lms_assignments" ("requirement_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lms_attempts_assignment_idx" ON "lms_attempts" ("assignment_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lms_attempts_course_idx" ON "lms_attempts" ("course_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lms_attempts_scorm_package_idx" ON "lms_attempts" ("scorm_package_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lms_completions_course_idx" ON "lms_completions" ("course_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lms_completions_session_idx" ON "lms_completions" ("session_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lms_courses_document_idx" ON "lms_courses" ("document_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lms_lessons_course_idx" ON "lms_lessons" ("course_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lms_lessons_document_idx" ON "lms_lessons" ("document_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lms_questions_lesson_idx" ON "lms_questions" ("lesson_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lms_requirement_departments_department_idx" ON "lms_requirement_departments" ("department_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lms_requirement_employees_employee_idx" ON "lms_requirement_employees" ("employee_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lms_requirements_course_idx" ON "lms_requirements" ("course_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lms_session_participants_employee_idx" ON "lms_session_participants" ("employee_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "lms_sessions_course_idx" ON "lms_sessions" ("course_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "material_request_lines_product_idx" ON "material_request_lines" ("product_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "material_requests_location_idx" ON "material_requests" ("location_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "material_requests_source_location_idx" ON "material_requests" ("source_location_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "material_requests_task_idx" ON "material_requests" ("task_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "measurement_lines_order_line_idx" ON "measurement_lines" ("order_line_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "measurement_lines_product_idx" ON "measurement_lines" ("product_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "measurement_lines_sheet_idx" ON "measurement_lines" ("sheet_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "measurement_lines_task_idx" ON "measurement_lines" ("task_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "measurement_sheets_measurement_idx" ON "measurement_sheets" ("measurement_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "measurement_sheets_order_idx" ON "measurement_sheets" ("order_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "measurement_sheets_partner_idx" ON "measurement_sheets" ("partner_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "measurement_sheets_project_idx" ON "measurement_sheets" ("project_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "measurements_invoice_idx" ON "measurements" ("invoice_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "measurements_partner_idx" ON "measurements" ("partner_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "measurements_project_idx" ON "measurements" ("project_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "partners_mandate_bank_idx" ON "partners" ("mandate_bank_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "products_supplier_idx" ON "products" ("supplier_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "project_templates_business_area_idx" ON "project_templates" ("business_area_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "projects_business_area_idx" ON "projects" ("business_area_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "projects_department_idx" ON "projects" ("department_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "projects_manager_idx" ON "projects" ("manager_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "projects_partner_idx" ON "projects" ("partner_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "purchase_order_lines_product_idx" ON "purchase_order_lines" ("product_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "purchase_order_lines_project_idx" ON "purchase_order_lines" ("project_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "purchase_orders_location_idx" ON "purchase_orders" ("location_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "purchase_orders_project_idx" ON "purchase_orders" ("project_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "qm_assessments_department_idx" ON "qm_assessments" ("department_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "qm_assessments_process_idx" ON "qm_assessments" ("process_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "qm_document_departments_department_idx" ON "qm_document_departments" ("department_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "qm_documents_current_version_idx" ON "qm_documents" ("current_version_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "qm_documents_department_idx" ON "qm_documents" ("department_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "qm_measures_course_idx" ON "qm_measures" ("course_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "qm_measures_document_idx" ON "qm_measures" ("document_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "qm_process_courses_course_idx" ON "qm_process_courses" ("course_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "qm_process_documents_document_idx" ON "qm_process_documents" ("document_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "qm_process_snapshots_process_idx" ON "qm_process_snapshots" ("process_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "qm_processes_department_idx" ON "qm_processes" ("department_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "qm_processes_document_idx" ON "qm_processes" ("document_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "qm_processes_parent_idx" ON "qm_processes" ("parent_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "qm_read_receipts_document_idx" ON "qm_read_receipts" ("document_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sale_order_lines_product_idx" ON "sale_order_lines" ("product_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sale_orders_business_area_idx" ON "sale_orders" ("business_area_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "service_contract_devices_device_idx" ON "service_contract_devices" ("device_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "service_contract_lines_contract_idx" ON "service_contract_lines" ("contract_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "service_contract_lines_product_idx" ON "service_contract_lines" ("product_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "service_contracts_business_area_idx" ON "service_contracts" ("business_area_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "service_contracts_project_idx" ON "service_contracts" ("project_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "service_contracts_user_idx" ON "service_contracts" ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_inventories_location_idx" ON "stock_inventories" ("location_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_inventory_lines_location_idx" ON "stock_inventory_lines" ("location_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_inventory_lines_product_idx" ON "stock_inventory_lines" ("product_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_locations_parent_idx" ON "stock_locations" ("parent_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_locations_vehicle_idx" ON "stock_locations" ("vehicle_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_moves_cable_piece_idx" ON "stock_moves" ("cable_piece_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_moves_from_location_idx" ON "stock_moves" ("from_location_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_moves_project_idx" ON "stock_moves" ("project_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_moves_task_idx" ON "stock_moves" ("task_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_moves_to_location_idx" ON "stock_moves" ("to_location_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_quants_warehouse_idx" ON "stock_quants" ("warehouse_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "task_assignees_employee_idx" ON "task_assignees" ("employee_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tasks_department_idx" ON "tasks" ("department_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tasks_parent_idx" ON "tasks" ("parent_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tasks_partner_idx" ON "tasks" ("partner_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ticket_categories_team_idx" ON "ticket_categories" ("team_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ticket_categories_user_idx" ON "ticket_categories" ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ticket_team_members_user_idx" ON "ticket_team_members" ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ticket_teams_department_idx" ON "ticket_teams" ("department_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tickets_business_area_idx" ON "tickets" ("business_area_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tickets_device_idx" ON "tickets" ("device_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tickets_project_idx" ON "tickets" ("project_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tickets_service_contract_idx" ON "tickets" ("service_contract_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tickets_task_idx" ON "tickets" ("task_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tickets_user_idx" ON "tickets" ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "vehicle_accidents_driver_idx" ON "vehicle_accidents" ("driver_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "vehicle_accidents_partner_idx" ON "vehicle_accidents" ("partner_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "vehicle_accidents_supervisor_idx" ON "vehicle_accidents" ("supervisor_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "vehicle_accidents_user_idx" ON "vehicle_accidents" ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "vehicle_contracts_partner_idx" ON "vehicle_contracts" ("partner_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "vehicle_fuelings_card_idx" ON "vehicle_fuelings" ("card_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "vehicle_fuelings_employee_idx" ON "vehicle_fuelings" ("employee_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "vehicle_maintenances_next_idx" ON "vehicle_maintenances" ("next_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "vehicle_maintenances_partner_idx" ON "vehicle_maintenances" ("partner_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "vehicle_maintenances_user_idx" ON "vehicle_maintenances" ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "vehicle_odometer_employee_idx" ON "vehicle_odometer" ("employee_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "vehicles_driver_idx" ON "vehicles" ("driver_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "vendor_bill_lines_product_idx" ON "vendor_bill_lines" ("product_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "vendor_bill_lines_rebill_invoice_idx" ON "vendor_bill_lines" ("rebill_invoice_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "vendor_bills_bank_line_idx" ON "vendor_bills" ("bank_line_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "vendor_bills_inbox_message_idx" ON "vendor_bills" ("inbox_message_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "vendor_bills_project_idx" ON "vendor_bills" ("project_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "work_outputs_project_idx" ON "work_outputs" ("project_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "work_report_crew_employee_idx" ON "work_report_crew" ("employee_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "work_report_lines_product_idx" ON "work_report_lines" ("product_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "work_reports_project_idx" ON "work_reports" ("project_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "work_targets_project_idx" ON "work_targets" ("project_id");
