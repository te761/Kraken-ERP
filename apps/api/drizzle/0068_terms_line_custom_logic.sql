/* Eigene Felder an Positionen (Auftrag, Rechnung, Bestellung, Eingangsrechnung) */
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON sale_order_lines FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('sale_order_line');
--> statement-breakpoint
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON invoice_lines FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('invoice_line');
--> statement-breakpoint
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON purchase_order_lines FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('purchase_order_line');
--> statement-breakpoint
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON vendor_bill_lines FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('vendor_bill_line');
--> statement-breakpoint

/*
 * Werte gleichnamiger eigener Felder wandern mit: Auftragsposition → Rechnungsposition,
 * Bestellposition → Eingangsrechnungsposition (nur Felder, die es am Ziel gibt; eigene Eingaben gehen vor).
 * Der Name sortiert vor „kraken_custom“, damit die Prüfung die übernommenen Werte sieht.
 */
CREATE OR REPLACE FUNCTION kraken_copy_custom() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_src jsonb;
  -- über JSON, weil die Verweisspalte je Tabelle anders heißt
  v_id int := (to_jsonb(NEW) ->> CASE TG_ARGV[0] WHEN 'invoice_line' THEN 'order_line_id' ELSE 'purchase_line_id' END)::int;
BEGIN
  IF v_id IS NULL THEN RETURN NEW; END IF;
  IF TG_ARGV[0] = 'invoice_line' THEN
    SELECT custom INTO v_src FROM sale_order_lines WHERE id = v_id;
  ELSE
    SELECT custom INTO v_src FROM purchase_order_lines WHERE id = v_id;
  END IF;
  IF v_src IS NULL OR v_src = '{}'::jsonb THEN RETURN NEW; END IF;
  NEW.custom := coalesce((SELECT jsonb_object_agg(e.key, e.value) FROM jsonb_each(v_src) e
                          WHERE EXISTS (SELECT 1 FROM custom_fields f WHERE f.model = TG_ARGV[0] AND f.code = e.key AND f.active)), '{}'::jsonb)
                || coalesce(NEW.custom, '{}'::jsonb);
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER kraken_copy_custom BEFORE INSERT ON invoice_lines FOR EACH ROW EXECUTE FUNCTION kraken_copy_custom('invoice_line');
--> statement-breakpoint
CREATE TRIGGER kraken_copy_custom BEFORE INSERT ON vendor_bill_lines FOR EACH ROW EXECUTE FUNCTION kraken_copy_custom('vendor_bill_line');
--> statement-breakpoint

/* Eigene Bezeichnungen: Änderungen allen Server-Prozessen melden */
CREATE OR REPLACE FUNCTION terms_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('kraken_custom_fields', 'terms');
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER terms_changed AFTER INSERT OR UPDATE OR DELETE ON terms FOR EACH STATEMENT EXECUTE FUNCTION terms_changed();
