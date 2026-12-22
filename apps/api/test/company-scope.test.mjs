/**
 * Mandantentrennung im Modell-Register (ohne Datenbank): Jedes Modell ist entweder einem Unternehmen zugeordnet
 * (companyField), erbt es vom übergeordneten Datensatz (companyVia) oder steht ausdrücklich in GLOBAL.
 * Ein neues Modell ohne Einordnung lässt diesen Test scheitern – sonst sähe jede/r mit Leserecht die Daten aller Unternehmen.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { registerAllModels } = require('../dist/models');
const { allModels, getModel } = require('../dist/core/registry');

/** Für alle Unternehmen gemeinsame Stammdaten und Einstellungen (keine Geschäftsdaten eines Unternehmens) */
const GLOBAL = new Set([
  // Auswahllisten und Stufen
  'lead_stage', 'lead_source', 'lead_lost_reason', 'qm_doc_type', 'qm_chapter', 'employee_function', 'ticket_category', 'ticket_stage',
  'task_stage', 'product_category', 'uom', 'leave_type', 'vehicle_contract_type', 'expense_country', 'business_area', 'finding_stage',
  'injury_stage', 'body_part', 'maintenance_tag', 'device_kind', 'tax_note', 'term', 'equipment_kind', 'text_snippet',
  // Vorlagen
  'project_template', 'project_template_step', 'form_template',
  // Verwaltung (nur Administratoren)
  'role', 'sequence', 'api_key', 'calendar_feed', 'custom_field', 'auth_provider', 'auth_group_role', 'view_setting', 'custom_area', 'approval_rule', 'print_layout', 'print_document',
  // Automatisierungen: Regeln für die ganze Installation; was eine Regel sieht und tut, begrenzen die Rechte von „Ausführen als“
  'automation', 'automation_run',
]);

registerAllModels();

function scope(def, seen = []) {
  if (def.companyField) return 'company';
  if (!def.companyVia) return null;
  assert.ok(!seen.includes(def.name), `companyVia im Kreis: ${[...seen, def.name].join(' → ')}`);
  const parent = getModel(def.fields[def.companyVia].relation);
  return scope(parent, [...seen, def.name]) ? 'via' : null;
}

test('jedes Modell ist einem Unternehmen zugeordnet oder ausdrücklich gemeinsam', () => {
  const missing = allModels().filter((d) => !scope(d) && !GLOBAL.has(d.name)).map((d) => d.name);
  assert.deepEqual(missing, [], 'companyField oder companyVia setzen (oder in GLOBAL aufnehmen, wenn es wirklich gemeinsame Stammdaten sind)');
});

test('GLOBAL enthält nur Modelle, die es gibt und die nicht schon zugeordnet sind', () => {
  for (const name of GLOBAL) {
    const def = getModel(name);
    assert.ok(def, `${name} gibt es nicht mehr`);
    assert.equal(scope(def), null, `${name} ist zugeordnet – aus GLOBAL entfernen`);
  }
});

test('Positionen erben das Unternehmen ihres Belegs', () => {
  const via = Object.fromEntries(allModels().filter((d) => d.companyVia).map((d) => [d.name, d.companyVia]));
  for (const [model, field] of Object.entries({
    invoice_line: 'invoiceId', sale_order_line: 'orderId', vendor_bill_line: 'billId', purchase_order_line: 'orderId',
    measurement_line: 'measurementId', service_contract_line: 'contractId', work_report_line: 'reportId',
  })) assert.equal(via[model], field, model);
});
