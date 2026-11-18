/* Ein Auftrag wird nicht doppelt abgerechnet (Issue #20, Punkt 2):
   Beim Buchen einer Rechnung darf eine Auftragsposition, die schon (teilweise) in anderen gebuchten Rechnungen steht,
   zusammen nicht mehr als die Auftragsmenge ergeben. Eine bewusste Mehrmenge in einer einzigen Rechnung bleibt möglich
   (Nachtrag), ebenso Mengen aus Aufmaßen (die Aufmaß-Prüfung schützt dort vor Doppelverrechnung).
   Die Auftragspositionen werden gesperrt, damit zwei gleichzeitige Buchungen nacheinander geprüft werden. */
CREATE OR REPLACE FUNCTION invoice_order_qty_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT ol.id, ol.description, ol.quantity, o.number AS order_number, sum(il.quantity) AS this_qty
    FROM invoice_lines il
      JOIN sale_order_lines ol ON ol.id = il.order_line_id
      JOIN sale_orders o ON o.id = ol.order_id
    WHERE il.invoice_id = NEW.id AND il.active AND NOT il.is_down_payment AND il.deducts_invoice_id IS NULL AND il.measurement_id IS NULL
    GROUP BY ol.id, ol.description, ol.quantity, o.number
    ORDER BY ol.id
  LOOP
    PERFORM 1 FROM sale_order_lines WHERE id = r.id FOR UPDATE;
    DECLARE
      other numeric;
      refs text;
    BEGIN
      SELECT coalesce(sum(il.quantity), 0), string_agg(DISTINCT i.number, ', ') INTO other, refs
      FROM invoice_lines il JOIN invoices i ON i.id = il.invoice_id
      WHERE il.order_line_id = r.id AND il.invoice_id <> NEW.id AND il.active AND NOT il.is_down_payment AND il.deducts_invoice_id IS NULL
        AND i.kind = 'invoice' AND i.state IN ('posted', 'paid');
      IF other > 0.005 AND other + r.this_qty > r.quantity + 0.005 THEN
        RAISE EXCEPTION 'Auftrag %: „%“ ist schon mit % von % abgerechnet (%) – diese Rechnung käme auf %. Bitte die Menge prüfen oder den Entwurf löschen.',
          r.order_number, left(r.description, 60), trim_scale(other), trim_scale(r.quantity), refs, trim_scale(other + r.this_qty)
          USING ERRCODE = 'KR409', HINT = 'lines';
      END IF;
    END;
  END LOOP;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER invoice_order_qty_guard BEFORE UPDATE OF state ON invoices FOR EACH ROW
  WHEN (OLD.state = 'draft' AND NEW.state IN ('posted', 'paid') AND NEW.kind = 'invoice')
  EXECUTE FUNCTION invoice_order_qty_guard();
