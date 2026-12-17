/* Gegliederte Angebote und GAEB: Auftragspositionen können Überschriften (Titel/Lose) und Hinweistexte sein, mit
   Ordnungszahl (OZ) und Langtext. Überschriften und Hinweise haben weder Menge noch Preis – Summen, Aufmaß und Rechnung
   bleiben bei den echten Positionen. Die GAEB-Angaben (IDs, Gliederung) werden für die Angebotsabgabe (X84) aufbewahrt. */
ALTER TABLE "sale_order_lines" ADD COLUMN IF NOT EXISTS "display_type" varchar(10) NOT NULL DEFAULT 'item';
--> statement-breakpoint
ALTER TABLE "sale_order_lines" ADD CONSTRAINT "sale_order_lines_display_type_ck" CHECK (display_type IN ('item', 'section', 'note'));
--> statement-breakpoint
-- Ordnungszahl wie im Leistungsverzeichnis, z. B. 01.02.0010 (leer = fortlaufend nummeriert)
ALTER TABLE "sale_order_lines" ADD COLUMN IF NOT EXISTS "position_no" varchar(30);
--> statement-breakpoint
ALTER TABLE "sale_order_lines" ADD COLUMN IF NOT EXISTS "long_text" text;
--> statement-breakpoint
-- Gliederungsebene einer Überschrift (1 = Titel/Los, 2 = Untertitel …)
ALTER TABLE "sale_order_lines" ADD COLUMN IF NOT EXISTS "level" smallint NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE "sale_order_lines" ADD CONSTRAINT "sale_order_lines_level_ck" CHECK (level BETWEEN 1 AND 5);
--> statement-breakpoint
-- aus GAEB: ID und RNoPart des Elements, Einheit laut LV, Positionsart (Bedarfs-/Pauschalposition)
ALTER TABLE "sale_order_lines" ADD COLUMN IF NOT EXISTS "gaeb" jsonb;
--> statement-breakpoint
ALTER TABLE "sale_order_lines" ADD CONSTRAINT "sale_order_lines_structure_ck"
  CHECK (display_type = 'item' OR (quantity = 0 AND unit_price = 0 AND discount = 0 AND product_id IS NULL AND NOT optional));
--> statement-breakpoint
-- Kopf des eingelesenen Leistungsverzeichnisses (Projekt, LV-Bezeichnung, Gliederung der OZ, Währung)
ALTER TABLE "sale_orders" ADD COLUMN IF NOT EXISTS "gaeb" jsonb;
--> statement-breakpoint
ALTER TABLE "sale_orders" ADD COLUMN IF NOT EXISTS "print_long_text" boolean NOT NULL DEFAULT true;
--> statement-breakpoint

/* Aufmaß und Rechnung nur auf echte Positionen: eine Überschrift hat keine Menge und keinen Preis */
CREATE OR REPLACE FUNCTION order_line_is_item(p_line int) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_line IS NOT NULL AND EXISTS (SELECT 1 FROM sale_order_lines WHERE id = p_line AND display_type <> 'item') THEN
    RAISE EXCEPTION 'Überschriften und Hinweistexte werden weder aufgemessen noch berechnet – bitte eine Position wählen'
      USING ERRCODE = 'KR400', HINT = 'orderLineId';
  END IF;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION measurement_line_order_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_order int;
  v_line_order int;
BEGIN
  IF NEW.order_line_id IS NULL THEN RETURN NEW; END IF;
  SELECT order_id INTO v_order FROM measurements WHERE id = NEW.measurement_id;
  SELECT order_id INTO v_line_order FROM sale_order_lines WHERE id = NEW.order_line_id;
  IF v_line_order IS DISTINCT FROM v_order THEN
    RAISE EXCEPTION 'Die Auftragsposition gehört nicht zum Auftrag dieses Aufmaßes' USING ERRCODE = 'KR400', HINT = 'orderLineId';
  END IF;
  PERFORM order_line_is_item(NEW.order_line_id);
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION invoice_line_item_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM order_line_is_item(NEW.order_line_id);
  RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS invoice_line_item_check ON invoice_lines;
--> statement-breakpoint
CREATE TRIGGER invoice_line_item_check BEFORE INSERT OR UPDATE OF order_line_id ON invoice_lines
  FOR EACH ROW WHEN (NEW.order_line_id IS NOT NULL) EXECUTE FUNCTION invoice_line_item_check();
--> statement-breakpoint

/* Aus einer aufgemessenen oder berechneten Position wird keine Überschrift */
CREATE OR REPLACE FUNCTION sale_order_line_type_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.display_type <> 'item' AND (
       EXISTS (SELECT 1 FROM measurement_lines WHERE order_line_id = NEW.id)
    OR EXISTS (SELECT 1 FROM invoice_lines WHERE order_line_id = NEW.id)) THEN
    RAISE EXCEPTION 'Die Position ist schon aufgemessen oder berechnet und bleibt eine Position'
      USING ERRCODE = 'KR409', HINT = 'displayType';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS sale_order_line_type_guard ON sale_order_lines;
--> statement-breakpoint
CREATE TRIGGER sale_order_line_type_guard BEFORE UPDATE OF display_type ON sale_order_lines
  FOR EACH ROW WHEN (OLD.display_type IS DISTINCT FROM NEW.display_type) EXECUTE FUNCTION sale_order_line_type_guard();
