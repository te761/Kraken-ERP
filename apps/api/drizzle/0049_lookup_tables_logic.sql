/* Feste Listen und Namensvergleiche werden Daten:
   - Geräte-Arten (device_kinds) statt fester Liste; „installierte Leistung“ zählt die Arten mit sum_power
   - Steuerhinweise (tax_notes) statt fest eingebautem Hinweis für einen bestimmten Nullsteuersatz
   - Phase „storniert“ als Kennzeichen (cancelled) statt Namensvergleich
   Bestehende Daten werden übernommen; eine neue Installation bleibt ohne Einträge (Vorlagenpakete füllen sie). */

ALTER TABLE device_kinds ADD CONSTRAINT device_kinds_name_ck CHECK (btrim(name) <> '');
--> statement-breakpoint
ALTER TABLE tax_notes ADD CONSTRAINT tax_notes_ck CHECK (btrim(name) <> '' AND btrim(invoice_note) <> '' AND rate IN ('0', '7', '19'));
--> statement-breakpoint
ALTER TABLE task_stages ADD COLUMN IF NOT EXISTS cancelled boolean NOT NULL DEFAULT false;
--> statement-breakpoint
UPDATE task_stages SET cancelled = true WHERE closed AND name ~* 'storn';
--> statement-breakpoint

/* ── Geräte-Arten: vorhandene Kennungen übernehmen ── */
DO $$
DECLARE
  k record;
  kid int;
BEGIN
  FOR k IN
    SELECT DISTINCT v FROM (SELECT device_kind AS v FROM products UNION SELECT kind FROM devices) x WHERE v IS NOT NULL ORDER BY v
  LOOP
    INSERT INTO device_kinds (name, sum_power, sequence)
    VALUES (
      CASE k.v WHEN 'pv_module' THEN 'PV-Modul' WHEN 'inverter' THEN 'Wechselrichter' WHEN 'battery' THEN 'Stromspeicher'
               WHEN 'wallbox' THEN 'Ladestation' WHEN 'heat_pump' THEN 'Wärmepumpe' WHEN 'meter' THEN 'Zähler' ELSE 'Sonstiges' END,
      k.v = 'pv_module',
      CASE k.v WHEN 'pv_module' THEN 10 WHEN 'inverter' THEN 20 WHEN 'battery' THEN 30 WHEN 'wallbox' THEN 40
               WHEN 'heat_pump' THEN 50 WHEN 'meter' THEN 60 ELSE 90 END)
    RETURNING id INTO kid;
    UPDATE products SET device_kind_id = kid WHERE device_kind = k.v;
    UPDATE devices SET kind_id = kid WHERE kind = k.v;
  END LOOP;
END $$;
--> statement-breakpoint
UPDATE projects SET installed_power = installed_kwp WHERE installed_kwp <> 0;
--> statement-breakpoint

/* ── Steuerhinweis: bisheriges Kennzeichen übernehmen ── */
DO $$
DECLARE
  nid int;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM products WHERE pv_zero_rate) AND NOT EXISTS (SELECT 1 FROM invoice_lines WHERE pv_zero_rate) THEN
    RETURN;
  END IF;
  INSERT INTO tax_notes (name, rate, invoice_note)
  VALUES ('Nullsteuersatz Photovoltaik (§ 12 Abs. 3 UStG)', '0',
          'Nullsteuersatz nach § 12 Abs. 3 UStG für die Lieferung und Installation einer Photovoltaikanlage einschließlich Stromspeicher.')
  RETURNING id INTO nid;
  UPDATE products SET tax_note_id = nid WHERE pv_zero_rate;
  -- gebuchte Rechnungen sind gesperrt: Kennzeichen direkt setzen, Prüfungen dafür kurz aus
  ALTER TABLE sale_order_lines DISABLE TRIGGER USER;
  ALTER TABLE invoice_lines DISABLE TRIGGER USER;
  UPDATE sale_order_lines SET tax_note_id = nid WHERE pv_zero_rate;
  UPDATE invoice_lines SET tax_note_id = nid WHERE pv_zero_rate;
  ALTER TABLE sale_order_lines ENABLE TRIGGER USER;
  ALTER TABLE invoice_lines ENABLE TRIGGER USER;
END $$;
--> statement-breakpoint

/* ── alte Trigger und Funktionen ersetzen ── */
DROP TRIGGER IF EXISTS sale_order_line_pv ON sale_order_lines;
--> statement-breakpoint
DROP TRIGGER IF EXISTS invoice_line_pv ON invoice_lines;
--> statement-breakpoint
DROP FUNCTION IF EXISTS sale_order_line_pv();
--> statement-breakpoint
DROP FUNCTION IF EXISTS invoice_line_pv();
--> statement-breakpoint

-- Auftragsposition: Hinweis des Produkts, wenn der Satz passt
CREATE OR REPLACE FUNCTION sale_order_line_tax_note() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.tax_note_id := (SELECT n.id FROM products p JOIN tax_notes n ON n.id = p.tax_note_id WHERE p.id = NEW.product_id AND n.rate = NEW.tax_rate);
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER sale_order_line_tax_note BEFORE INSERT OR UPDATE OF product_id, tax_rate ON sale_order_lines
  FOR EACH ROW EXECUTE FUNCTION sale_order_line_tax_note();
--> statement-breakpoint

-- Rechnungsposition: aus Produkt, Auftragsposition oder (Abschlag/Abzug) aus den Positionen mit gleichem Satz
CREATE OR REPLACE FUNCTION invoice_line_tax_note() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.tax_note_id := coalesce(
    (SELECT n.id FROM products p JOIN tax_notes n ON n.id = p.tax_note_id WHERE p.id = NEW.product_id AND n.rate = NEW.tax_rate),
    (SELECT l.tax_note_id FROM sale_order_lines l JOIN tax_notes n ON n.id = l.tax_note_id WHERE l.id = NEW.order_line_id AND n.rate = NEW.tax_rate),
    CASE WHEN NEW.is_down_payment THEN (
      SELECT l.tax_note_id FROM invoices i JOIN sale_order_lines l ON l.order_id = i.order_id JOIN tax_notes n ON n.id = l.tax_note_id
      WHERE i.id = NEW.invoice_id AND l.active AND n.rate = NEW.tax_rate ORDER BY l.id LIMIT 1) END,
    CASE WHEN NEW.deducts_invoice_id IS NOT NULL THEN (
      SELECT d.tax_note_id FROM invoice_lines d JOIN tax_notes n ON n.id = d.tax_note_id
      WHERE d.invoice_id = NEW.deducts_invoice_id AND d.active AND n.rate = NEW.tax_rate ORDER BY d.id LIMIT 1) END);
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER invoice_line_tax_note BEFORE INSERT OR UPDATE OF product_id, tax_rate, order_line_id ON invoice_lines
  FOR EACH ROW EXECUTE FUNCTION invoice_line_tax_note();
--> statement-breakpoint

-- Gerät: Art und Leistung aus dem Produkt
CREATE OR REPLACE FUNCTION device_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  pr products;
  t tasks;
  pj projects;
BEGIN
  NEW.serial_number := btrim(NEW.serial_number);
  SELECT * INTO pr FROM products WHERE id = NEW.product_id;
  IF TG_OP = 'INSERT' OR NEW.product_id IS DISTINCT FROM OLD.product_id THEN
    NEW.kind_id := coalesce(NEW.kind_id, pr.device_kind_id);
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

DROP FUNCTION IF EXISTS project_kwp_refresh(int) CASCADE;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION project_power_refresh(pid int) RETURNS void LANGUAGE sql AS $$
  UPDATE projects p SET installed_power = s.total
  FROM (SELECT coalesce(sum(d.power_kw), 0) AS total FROM devices d JOIN device_kinds k ON k.id = d.kind_id
        WHERE d.project_id = pid AND k.sum_power AND d.state = 'installed' AND d.active) s
  WHERE p.id = pid AND p.installed_power IS DISTINCT FROM s.total;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION device_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.project_id IS NOT NULL THEN PERFORM project_power_refresh(OLD.project_id); END IF;
  IF TG_OP <> 'DELETE' AND NEW.project_id IS NOT NULL THEN PERFORM project_power_refresh(NEW.project_id); END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
-- Art umgestellt (z. B. „zusammenzählen“ an/aus): betroffene Projekte neu rechnen
CREATE OR REPLACE FUNCTION device_kind_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM project_power_refresh(pid) FROM (SELECT DISTINCT project_id AS pid FROM devices WHERE kind_id = NEW.id AND project_id IS NOT NULL) x;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER device_kind_changed AFTER UPDATE OF sum_power, active ON device_kinds FOR EACH ROW EXECUTE FUNCTION device_kind_changed();
--> statement-breakpoint
ALTER TABLE products DROP CONSTRAINT IF EXISTS products_device_ck;
--> statement-breakpoint
ALTER TABLE products ADD CONSTRAINT products_device_ck CHECK (
  (warranty_months IS NULL OR warranty_months BETWEEN 0 AND 600) AND (power_kw IS NULL OR power_kw >= 0));
