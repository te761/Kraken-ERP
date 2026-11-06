/* Geschäftsbereiche, Projektvorlagen mit Fristen, Geräte beim Kunden, PV-Nullsteuersatz.
   Fristen, Fortschritt, Erinnerungen und Gerätedaten rechnet die Datenbank – die Oberfläche zeigt nur an. */

ALTER TABLE products ADD CONSTRAINT products_device_ck CHECK (
  (device_kind IS NULL OR device_kind IN ('pv_module', 'inverter', 'battery', 'wallbox', 'heat_pump', 'meter', 'other'))
  AND (warranty_months IS NULL OR warranty_months BETWEEN 0 AND 600) AND (power_kw IS NULL OR power_kw >= 0));
--> statement-breakpoint
ALTER TABLE project_template_steps ADD CONSTRAINT project_template_steps_ck CHECK (
  kind IN ('office', 'field', 'milestone') AND due_from IN ('start', 'step', 'none')
  AND (due_from = 'none' OR (due_days IS NOT NULL AND due_days BETWEEN 0 AND 3650))
  AND (due_from <> 'step' OR after_step_id IS NOT NULL) AND after_step_id IS DISTINCT FROM id);
--> statement-breakpoint
ALTER TABLE devices ADD CONSTRAINT devices_ck CHECK (
  state IN ('installed', 'removed') AND btrim(serial_number) <> '' AND (power_kw IS NULL OR power_kw >= 0)
  AND (state = 'installed' OR removed_on IS NOT NULL));
--> statement-breakpoint
-- dieselbe Seriennummer je Produkt nur einmal (Groß-/Kleinschreibung egal)
CREATE UNIQUE INDEX devices_serial_uq ON devices (product_id, upper(btrim(serial_number)));
--> statement-breakpoint
CREATE INDEX devices_serial_idx ON devices (upper(btrim(serial_number)));
--> statement-breakpoint

/* ───────────── Vorlagen: „nach Schritt“ nur innerhalb derselben Vorlage ───────────── */

CREATE OR REPLACE FUNCTION project_template_step_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.after_step_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM project_template_steps WHERE id = NEW.after_step_id AND template_id = NEW.template_id) THEN
    RAISE EXCEPTION 'Der vorherige Schritt gehört zu einer anderen Vorlage' USING ERRCODE = 'KR400', HINT = 'afterStepId';
  END IF;
  IF NEW.after_step_id IS NOT NULL AND NEW.due_from = 'none' THEN
    NEW.due_from := 'step';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER project_template_step_guard BEFORE INSERT OR UPDATE ON project_template_steps
  FOR EACH ROW EXECUTE FUNCTION project_template_step_guard();
--> statement-breakpoint

/* ───────────── Geschäftsbereich folgt Vorlage → Projekt → Auftrag → Rechnung ───────────── */

CREATE OR REPLACE FUNCTION project_area_default() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.business_area_id IS NULL AND NEW.template_id IS NOT NULL THEN
    SELECT business_area_id INTO NEW.business_area_id FROM project_templates WHERE id = NEW.template_id;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER project_area_default BEFORE INSERT OR UPDATE OF template_id ON projects FOR EACH ROW EXECUTE FUNCTION project_area_default();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION sale_order_area_default() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.business_area_id IS NULL AND NEW.project_id IS NOT NULL THEN
    SELECT business_area_id INTO NEW.business_area_id FROM projects WHERE id = NEW.project_id;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER sale_order_area_default BEFORE INSERT OR UPDATE OF project_id ON sale_orders FOR EACH ROW EXECUTE FUNCTION sale_order_area_default();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION invoice_area_default() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.business_area_id IS NULL THEN
    NEW.business_area_id := coalesce(
      (SELECT business_area_id FROM sale_orders WHERE id = NEW.order_id),
      (SELECT business_area_id FROM projects WHERE id = NEW.project_id),
      (SELECT business_area_id FROM invoices WHERE id = NEW.reversal_of_id));
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER invoice_area_default BEFORE INSERT ON invoices FOR EACH ROW EXECUTE FUNCTION invoice_area_default();
--> statement-breakpoint

/* ───────────── PV-Nullsteuersatz (§ 12 Abs. 3 UStG) an den Positionen ───────────── */

CREATE OR REPLACE FUNCTION sale_order_line_pv() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.pv_zero_rate := NEW.tax_rate = '0' AND coalesce((SELECT pv_zero_rate FROM products WHERE id = NEW.product_id), false);
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER sale_order_line_pv BEFORE INSERT OR UPDATE OF product_id, tax_rate ON sale_order_lines FOR EACH ROW EXECUTE FUNCTION sale_order_line_pv();
--> statement-breakpoint
-- Rechnungsposition: aus dem Produkt, der Auftragsposition oder (Abschlag/Abzug) aus PV-Positionen des Auftrags
CREATE OR REPLACE FUNCTION invoice_line_pv() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.pv_zero_rate := NEW.tax_rate = '0' AND (
    coalesce((SELECT pv_zero_rate FROM products WHERE id = NEW.product_id), false)
    OR coalesce((SELECT pv_zero_rate FROM sale_order_lines WHERE id = NEW.order_line_id), false)
    OR (NEW.is_down_payment AND EXISTS (
      SELECT 1 FROM invoices i JOIN sale_order_lines l ON l.order_id = i.order_id WHERE i.id = NEW.invoice_id AND l.pv_zero_rate AND l.active))
    OR (NEW.deducts_invoice_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM invoice_lines d WHERE d.invoice_id = NEW.deducts_invoice_id AND d.pv_zero_rate AND d.active)));
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER invoice_line_pv BEFORE INSERT OR UPDATE OF product_id, tax_rate, order_line_id ON invoice_lines FOR EACH ROW EXECUTE FUNCTION invoice_line_pv();
--> statement-breakpoint

/* ───────────── Schritte (Aufgaben aus der Vorlage): erledigt, Folgefristen, Fortschritt ───────────── */

CREATE OR REPLACE FUNCTION project_steps_refresh(pid int) RETURNS void LANGUAGE sql AS $$
  UPDATE projects p SET
    steps_total = s.total, steps_done = s.done, next_deadline = s.next
  FROM (
    SELECT count(*) FILTER (WHERE t.template_step_id IS NOT NULL)::int AS total,
           count(*) FILTER (WHERE t.template_step_id IS NOT NULL AND t.done_at IS NOT NULL)::int AS done,
           min(t.deadline) FILTER (WHERE t.done_at IS NULL) AS next
    FROM tasks t WHERE t.project_id = pid AND t.active
  ) s
  WHERE p.id = pid AND (p.steps_total, p.steps_done, p.next_deadline) IS DISTINCT FROM (s.total, s.done, s.next);
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION task_done_stamp() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_closed boolean;
BEGIN
  SELECT closed INTO v_closed FROM task_stages WHERE id = NEW.stage_id;
  IF coalesce(v_closed, false) THEN
    IF TG_OP = 'INSERT' OR OLD.done_at IS NULL THEN NEW.done_at := now(); END IF;
  ELSE
    NEW.done_at := NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.deadline IS DISTINCT FROM OLD.deadline THEN
    NEW.reminded := 0;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER task_done_stamp BEFORE INSERT OR UPDATE OF stage_id, deadline ON tasks FOR EACH ROW EXECUTE FUNCTION task_done_stamp();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION task_steps_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- erledigt: Fristen der Folgeschritte („x Tage nach …“) setzen, sofern noch keine Frist eingetragen ist
  IF TG_OP <> 'DELETE' AND NEW.template_step_id IS NOT NULL AND NEW.done_at IS NOT NULL
     AND (TG_OP = 'INSERT' OR OLD.done_at IS NULL) THEN
    UPDATE tasks t SET deadline = (NEW.done_at AT TIME ZONE 'Europe/Berlin')::date + s.due_days
      FROM project_template_steps s
      WHERE s.after_step_id = NEW.template_step_id AND s.due_from = 'step'
        AND t.template_step_id = s.id AND t.project_id = NEW.project_id AND t.deadline IS NULL AND t.done_at IS NULL;
  END IF;
  IF TG_OP <> 'INSERT' AND OLD.project_id IS NOT NULL THEN PERFORM project_steps_refresh(OLD.project_id); END IF;
  IF TG_OP <> 'DELETE' AND NEW.project_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.project_id IS DISTINCT FROM OLD.project_id OR
      NEW.done_at IS DISTINCT FROM OLD.done_at OR NEW.deadline IS DISTINCT FROM OLD.deadline OR NEW.active IS DISTINCT FROM OLD.active) THEN
    PERFORM project_steps_refresh(NEW.project_id);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER task_steps_changed AFTER INSERT OR DELETE OR UPDATE OF stage_id, deadline, project_id, active, done_at ON tasks
  FOR EACH ROW EXECUTE FUNCTION task_steps_changed();
--> statement-breakpoint
-- Projektbeginn verschoben: Fristen „x Tage ab Beginn“ wandern mit, solange niemand sie von Hand geändert hat
CREATE OR REPLACE FUNCTION project_start_moved() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE tasks t SET deadline = NEW.start_date + s.due_days
    FROM project_template_steps s
    WHERE t.template_step_id = s.id AND s.due_from = 'start' AND t.project_id = NEW.id AND t.done_at IS NULL
      AND NEW.start_date IS NOT NULL AND (t.deadline IS NULL OR t.deadline = OLD.start_date + s.due_days);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER project_start_moved AFTER UPDATE OF start_date ON projects FOR EACH ROW
  WHEN (NEW.start_date IS DISTINCT FROM OLD.start_date) EXECUTE FUNCTION project_start_moved();
--> statement-breakpoint

/* Erinnerung an Fristen (täglicher Job): einmal am Vortag bzw. am Tag selbst, einmal wenn überfällig.
   Empfänger: zugewiesene Mitarbeiter und Projektleitung mit Benutzerkonto, sonst alle mit Schreibrecht an Projekten. */
CREATE OR REPLACE FUNCTION task_deadline_reminders() RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  r record;
  v_users int[];
  v_level int;
  n int := 0;
BEGIN
  FOR r IN
    SELECT t.id, t.name, t.deadline, t.reminded, t.company_id, p.name AS project, p.manager_id
    FROM tasks t JOIN projects p ON p.id = t.project_id
    WHERE t.template_step_id IS NOT NULL AND t.done_at IS NULL AND t.active AND t.deadline IS NOT NULL
      AND p.active AND p.state IN ('offer', 'active') AND t.deadline <= current_date + 1
      AND t.reminded < CASE WHEN t.deadline < current_date THEN 2 ELSE 1 END
  LOOP
    v_level := CASE WHEN r.deadline < current_date THEN 2 ELSE 1 END;
    SELECT array_agg(DISTINCT e.user_id) INTO v_users FROM employees e
      WHERE e.user_id IS NOT NULL AND (e.id = r.manager_id OR e.id IN (SELECT employee_id FROM task_assignees WHERE task_id = r.id));
    IF v_users IS NULL THEN v_users := kraken_users_with('project.write', r.company_id); END IF;
    IF coalesce(array_length(v_users, 1), 0) > 0 THEN
      PERFORM kraken_notify(v_users,
        CASE WHEN v_level = 2 THEN 'Frist überschritten: ' WHEN r.deadline = current_date THEN 'Frist heute: ' ELSE 'Frist morgen: ' END || r.name,
        'Projekt ' || r.project || ' – fällig am ' || to_char(r.deadline, 'DD.MM.YYYY'),
        '/m/task/' || r.id, 'deadline', 'task', r.id);
      n := n + 1;
    END IF;
    UPDATE tasks SET reminded = v_level WHERE id = r.id;
  END LOOP;
  RETURN n;
END $$;
--> statement-breakpoint

/* ───────────── Geräte: Daten aus Produkt, Aufgabe und Projekt; Garantie; installierte PV-Leistung ───────────── */

CREATE OR REPLACE FUNCTION device_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  pr products;
  t tasks;
  pj projects;
BEGIN
  NEW.serial_number := btrim(NEW.serial_number);
  SELECT * INTO pr FROM products WHERE id = NEW.product_id;
  IF TG_OP = 'INSERT' OR NEW.product_id IS DISTINCT FROM OLD.product_id THEN
    NEW.kind := coalesce(NEW.kind, pr.device_kind, 'other');
    NEW.power_kw := coalesce(NEW.power_kw, pr.power_kw);
  END IF;
  IF NEW.task_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.task_id IS DISTINCT FROM OLD.task_id) THEN
    SELECT * INTO t FROM tasks WHERE id = NEW.task_id;
    NEW.project_id := coalesce(NEW.project_id, t.project_id);
    NEW.partner_id := coalesce(NEW.partner_id, t.partner_id);
    IF NEW.site_street IS NULL AND NEW.site_city IS NULL THEN
      NEW.site_street := t.site_street;
      NEW.site_zip := t.site_zip;
      NEW.site_city := t.site_city;
    END IF;
  END IF;
  IF NEW.project_id IS NOT NULL THEN
    SELECT * INTO pj FROM projects WHERE id = NEW.project_id;
    NEW.partner_id := coalesce(NEW.partner_id, pj.partner_id);
    NEW.company_id := coalesce(NEW.company_id, pj.company_id);
  END IF;
  IF NEW.installed_on IS NOT NULL AND pr.warranty_months IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.installed_on IS DISTINCT FROM OLD.installed_on OR NEW.warranty_until IS NULL) THEN
    NEW.warranty_until := CASE WHEN TG_OP = 'UPDATE' AND NEW.warranty_until IS DISTINCT FROM OLD.warranty_until THEN NEW.warranty_until
                               ELSE (NEW.installed_on + make_interval(months => pr.warranty_months))::date END;
  END IF;
  IF NEW.state = 'removed' THEN
    NEW.removed_on := coalesce(NEW.removed_on, current_date);
  ELSE
    NEW.removed_on := NULL;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER device_guard BEFORE INSERT OR UPDATE ON devices FOR EACH ROW EXECUTE FUNCTION device_guard();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION project_kwp_refresh(pid int) RETURNS void LANGUAGE sql AS $$
  UPDATE projects SET installed_kwp = coalesce((
    SELECT sum(power_kw) FROM devices WHERE project_id = pid AND kind = 'pv_module' AND state = 'installed' AND active), 0)
  WHERE id = pid;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION device_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.project_id IS NOT NULL THEN PERFORM project_kwp_refresh(OLD.project_id); END IF;
  IF TG_OP <> 'DELETE' AND NEW.project_id IS NOT NULL THEN PERFORM project_kwp_refresh(NEW.project_id); END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER device_changed AFTER INSERT OR DELETE OR UPDATE ON devices FOR EACH ROW EXECUTE FUNCTION device_changed();
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON devices FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('device');
--> statement-breakpoint

/* ───────────── Rechte ───────────── */

UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY[
    'business_area.read', 'project_template.read', 'project_template_step.read',
    'device.read', 'device.create', 'device.write', 'device.delete']) ORDER BY 1)
  WHERE name = 'Disposition';
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['business_area.read', 'device.read', 'device.create', 'device.write']) ORDER BY 1)
  WHERE name = 'Monteur';
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['business_area.read', 'project_template.read', 'device.read']) ORDER BY 1)
  WHERE name IN ('Faktura', 'Einkauf', 'Lager');
--> statement-breakpoint

/* ───────────── Geschäftsbereiche und Vorlagen (Start; frei änderbar) ───────────── */

INSERT INTO business_areas (name, code, sequence) VALUES
  ('Netzbau / Hausanschlüsse', 'NB', 10),
  ('PV privat', 'PVP', 20),
  ('PV Gewerbe', 'PVG', 30),
  ('Ladestationen', 'LS', 40),
  ('Wärmepumpen', 'WP', 50),
  ('Zählerwechsel', 'ZW', 60),
  ('Marktraumumstellung', 'MRU', 70)
ON CONFLICT (name) DO NOTHING;
--> statement-breakpoint
DO $$
DECLARE
  tpl int;
  ids int[];
BEGIN
  IF EXISTS (SELECT 1 FROM project_templates) THEN RETURN; END IF;
  CREATE TEMP TABLE _steps (tpl text, nr int, name text, kind text, due_from text, after_nr int, days int, note text) ON COMMIT DROP;
  INSERT INTO _steps VALUES
    ('PV privat', 1, 'Vor-Ort-Termin: Dach, Zählerschrank, Leitungsweg', 'field', 'start', NULL, 7, NULL),
    ('PV privat', 2, 'Angebot erstellen und senden', 'office', 'step', 1, 3, NULL),
    ('PV privat', 3, 'Auftrag erteilt, Anzahlung angefordert', 'milestone', 'none', NULL, NULL, NULL),
    ('PV privat', 4, 'Netzanschluss beim Netzbetreiber anmelden', 'office', 'step', 3, 5, 'Über das Portal des Netzbetreibers mit Datenblättern (VDE-AR-N 4105), vor Baubeginn.'),
    ('PV privat', 5, 'Material bestellen (Module, Wechselrichter, Speicher, Unterkonstruktion)', 'office', 'step', 3, 3, NULL),
    ('PV privat', 6, 'Gerüst stellen', 'field', 'none', NULL, NULL, NULL),
    ('PV privat', 7, 'Montage DC: Unterkonstruktion und Module', 'field', 'none', NULL, NULL, 'Seriennummern der Module und des Wechselrichters als Geräte erfassen.'),
    ('PV privat', 8, 'Montage AC: Wechselrichter, Speicher, Zählerschrank', 'field', 'none', NULL, NULL, NULL),
    ('PV privat', 9, 'Inbetriebnahme mit Prüfprotokoll (VDE 0100-600)', 'field', 'none', NULL, NULL, NULL),
    ('PV privat', 10, 'Inbetriebsetzung dem Netzbetreiber melden', 'office', 'step', 9, 5, NULL),
    ('PV privat', 11, 'Marktstammdatenregister: Anlage und Speicher eintragen', 'office', 'step', 9, 30, 'Pflicht des Betreibers innerhalb eines Monats nach Inbetriebnahme (MaStRV) – mit Vollmacht erledigen oder den Kunden erinnern.'),
    ('PV privat', 12, 'Zweirichtungszähler durch den Messstellenbetreiber gesetzt', 'milestone', 'none', NULL, NULL, NULL),
    ('PV privat', 13, 'Übergabe, Einweisung, Unterlagen an den Kunden', 'field', 'step', 9, 7, NULL),
    ('PV privat', 14, 'Schlussrechnung (0 % USt nach § 12 Abs. 3 UStG)', 'office', 'step', 13, 3, NULL),

    ('PV Gewerbe', 1, 'Vor-Ort-Termin und Lastgang/Verbrauch aufnehmen', 'field', 'start', NULL, 10, NULL),
    ('PV Gewerbe', 2, 'Planung, Ertragsprognose, Angebot', 'office', 'step', 1, 10, NULL),
    ('PV Gewerbe', 3, 'Auftrag erteilt', 'milestone', 'none', NULL, NULL, NULL),
    ('PV Gewerbe', 4, 'Netzanschlussbegehren und Netzverträglichkeitsprüfung', 'office', 'step', 3, 5, 'Anschlusszusage des Netzbetreibers abwarten.'),
    ('PV Gewerbe', 5, 'Anschlusszusage liegt vor', 'milestone', 'none', NULL, NULL, NULL),
    ('PV Gewerbe', 6, 'Anlagenzertifikat bzw. Einheitenzertifikate klären', 'office', 'step', 3, 14, 'Je nach Größe und Spannungsebene (VDE-AR-N 4105/4110).'),
    ('PV Gewerbe', 7, 'Material bestellen', 'office', 'step', 5, 3, NULL),
    ('PV Gewerbe', 8, 'Montage DC', 'field', 'none', NULL, NULL, 'Seriennummern als Geräte erfassen.'),
    ('PV Gewerbe', 9, 'Montage AC und Netzanschluss', 'field', 'none', NULL, NULL, NULL),
    ('PV Gewerbe', 10, 'Inbetriebnahme mit Prüfprotokoll', 'field', 'none', NULL, NULL, NULL),
    ('PV Gewerbe', 11, 'Inbetriebsetzung dem Netzbetreiber melden', 'office', 'step', 10, 5, NULL),
    ('PV Gewerbe', 12, 'Marktstammdatenregister: Anlage eintragen', 'office', 'step', 10, 30, 'Innerhalb eines Monats nach Inbetriebnahme (MaStRV).'),
    ('PV Gewerbe', 13, 'Übergabe, Dokumentation, Monitoring einrichten', 'field', 'step', 10, 7, NULL),
    ('PV Gewerbe', 14, 'Schlussrechnung', 'office', 'step', 13, 3, NULL),

    ('Ladestation (Wallbox)', 1, 'Vor-Ort-Check: Hausanschluss, Zählerschrank, Leitungsweg', 'field', 'start', NULL, 7, NULL),
    ('Ladestation (Wallbox)', 2, 'Angebot erstellen und senden', 'office', 'step', 1, 3, NULL),
    ('Ladestation (Wallbox)', 3, 'Auftrag erteilt', 'milestone', 'none', NULL, NULL, NULL),
    ('Ladestation (Wallbox)', 4, 'Beim Netzbetreiber anmelden (§ 14a EnWG)', 'office', 'step', 3, 5, 'Bis 11 kW anmelden, über 11 kW vorher die Zustimmung des Netzbetreibers einholen.'),
    ('Ladestation (Wallbox)', 5, 'Material bestellen', 'office', 'step', 3, 3, NULL),
    ('Ladestation (Wallbox)', 6, 'Installation und Anschluss', 'field', 'none', NULL, NULL, 'Seriennummer der Wallbox als Gerät erfassen.'),
    ('Ladestation (Wallbox)', 7, 'Inbetriebnahme mit Prüfprotokoll (VDE 0100-600)', 'field', 'none', NULL, NULL, NULL),
    ('Ladestation (Wallbox)', 8, 'Inbetriebnahme dem Netzbetreiber melden', 'office', 'step', 7, 5, NULL),
    ('Ladestation (Wallbox)', 9, 'Übergabe, Einweisung, App und Lastmanagement einrichten', 'field', 'step', 7, 3, NULL),
    ('Ladestation (Wallbox)', 10, 'Rechnung', 'office', 'step', 9, 3, NULL),

    ('Wärmepumpe', 1, 'Vor-Ort-Termin, Heizlast und Aufstellort', 'field', 'start', NULL, 10, NULL),
    ('Wärmepumpe', 2, 'Angebot erstellen und senden', 'office', 'step', 1, 5, NULL),
    ('Wärmepumpe', 3, 'Förderung: Bestätigung zum Antrag für den Kunden', 'office', 'step', 2, 5, 'Der Förderantrag muss vor Beginn der Arbeiten gestellt sein.'),
    ('Wärmepumpe', 4, 'Auftrag erteilt', 'milestone', 'none', NULL, NULL, NULL),
    ('Wärmepumpe', 5, 'Beim Netzbetreiber anmelden (§ 14a EnWG)', 'office', 'step', 4, 5, NULL),
    ('Wärmepumpe', 6, 'Material bestellen', 'office', 'step', 4, 3, NULL),
    ('Wärmepumpe', 7, 'Demontage der Altanlage', 'field', 'none', NULL, NULL, NULL),
    ('Wärmepumpe', 8, 'Montage Wärmepumpe und Hydraulik', 'field', 'none', NULL, NULL, 'Seriennummern als Geräte erfassen.'),
    ('Wärmepumpe', 9, 'Elektroanschluss', 'field', 'none', NULL, NULL, NULL),
    ('Wärmepumpe', 10, 'Inbetriebnahme und hydraulischer Abgleich, Protokoll', 'field', 'none', NULL, NULL, NULL),
    ('Wärmepumpe', 11, 'Fertigmeldung an den Netzbetreiber', 'office', 'step', 10, 5, NULL),
    ('Wärmepumpe', 12, 'Förderung: Bestätigung nach Durchführung', 'office', 'step', 10, 14, NULL),
    ('Wärmepumpe', 13, 'Übergabe und Einweisung', 'field', 'step', 10, 7, NULL),
    ('Wärmepumpe', 14, 'Rechnung', 'office', 'step', 13, 3, NULL);

  INSERT INTO project_templates (name, business_area_id, sequence)
    SELECT x.name, (SELECT id FROM business_areas WHERE name = x.area), x.seq
    FROM (VALUES ('PV privat', 'PV privat', 10), ('PV Gewerbe', 'PV Gewerbe', 20), ('Ladestation (Wallbox)', 'Ladestationen', 30), ('Wärmepumpe', 'Wärmepumpen', 40)) AS x(name, area, seq);
  -- erst alle Schritte, dann die Verweise „nach Schritt“
  INSERT INTO project_template_steps (template_id, sequence, name, description, kind, due_from, due_days)
    SELECT t.id, s.nr * 10, s.name, s.note, s.kind, CASE WHEN s.due_from = 'step' THEN 'none' ELSE s.due_from END, s.days
    FROM _steps s JOIN project_templates t ON t.name = s.tpl;
  UPDATE project_template_steps st SET after_step_id = prev.id, due_from = 'step'
    FROM _steps s JOIN project_templates t ON t.name = s.tpl
    JOIN project_template_steps prev ON prev.template_id = t.id AND prev.sequence = s.after_nr * 10
    WHERE st.template_id = t.id AND st.sequence = s.nr * 10 AND s.due_from = 'step';
END $$;
