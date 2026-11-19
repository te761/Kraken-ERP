/* Rechnung zu einem stornierten oder abgeschlossenen Auftrag nicht mehr buchen (Issue #21). Der Auftrag hängt an der Rechnung
   (order_id) oder an ihren Positionen (Auftragspositionen, auch bei Sammelrechnungen). Gutschriften bleiben möglich. */
CREATE OR REPLACE FUNCTION invoice_order_state_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o record;
BEGIN
  SELECT so.number, so.state INTO o FROM sale_orders so
  WHERE so.state IN ('cancel', 'done') AND (so.id = NEW.order_id OR so.id IN (
    SELECT ol.order_id FROM invoice_lines il JOIN sale_order_lines ol ON ol.id = il.order_line_id WHERE il.invoice_id = NEW.id AND il.active))
  ORDER BY so.id LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'Der Auftrag % ist %: die Rechnung lässt sich nicht mehr buchen – Entwurf löschen', o.number,
      CASE o.state WHEN 'cancel' THEN 'storniert' ELSE 'abgeschlossen' END USING ERRCODE = 'KR409';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER invoice_order_state_guard BEFORE UPDATE OF state ON invoices FOR EACH ROW
  WHEN (OLD.state = 'draft' AND NEW.state IN ('posted', 'paid') AND NEW.kind = 'invoice')
  EXECUTE FUNCTION invoice_order_state_guard();
