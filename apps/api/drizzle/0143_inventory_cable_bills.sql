/* Issue #3: Inventur, Kabelzuschnitt und Eingangsrechnungen

   Inventur: Was nach dem Start der Zählung in den Bereich kommt, fehlte bisher auf der Zählliste und blieb beim
   Abschluss unbeachtet. „Zählliste ergänzen“ und der Abschluss nehmen solche Bestände jetzt auf (added_after_start).
   Nicht gezählte Nachzügler werden auch mit „nicht Gezähltes mit 0 buchen“ nicht ausgebucht – sie waren beim Start
   nicht da, der Bestand stammt aus einer Buchung während der Zählung.

   Kabelzuschnitt: gebucht wird auf den Einsatzort des eigenen Unternehmens; fehlt er, bricht der Zuschnitt ab statt
   still nichts zu buchen.

   Eingangsrechnungen: Mehr berechnet als bestellt (bei Mehrlieferung) ist eine Abweichung; eine von Hand eingetragene
   Fälligkeit bleibt beim Wechsel von Lieferant oder Rechnungsdatum stehen; eine geleerte wird wieder berechnet. */

ALTER TABLE stock_inventory_lines ADD COLUMN added_after_start boolean NOT NULL DEFAULT false;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION stock_inventory_refresh(p_inventory int, p_user int) RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  inv stock_inventories;
  n int;
BEGIN
  SELECT * INTO inv FROM stock_inventories WHERE id = p_inventory;
  IF inv.state <> 'counting' THEN
    RAISE EXCEPTION 'Ergänzt wird nur eine laufende Zählung' USING ERRCODE = 'KR400';
  END IF;
  INSERT INTO stock_inventory_lines (inventory_id, location_id, product_id, added_after_start, created_by, updated_by)
  SELECT p_inventory, q.location_id, q.product_id, true, p_user, p_user
  FROM stock_quants q
  WHERE q.location_id IN (SELECT stock_location_tree(inv.location_id)) AND q.quantity <> 0
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION stock_inventory_apply(p_inventory int, p_user int, p_zero_uncounted boolean) RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  inv stock_inventories;
  diff_loc int;
  l record;
  cur numeric;
  diff numeric;
  n int := 0;
BEGIN
  SELECT * INTO inv FROM stock_inventories WHERE id = p_inventory FOR UPDATE;
  IF inv.state <> 'counting' THEN
    RAISE EXCEPTION 'Nur eine laufende Zählung lässt sich abschließen' USING ERRCODE = 'KR400';
  END IF;
  SELECT id INTO diff_loc FROM stock_locations WHERE kind = 'inventory' AND active ORDER BY id LIMIT 1;
  IF diff_loc IS NULL THEN
    RAISE EXCEPTION 'Es fehlt ein Lagerort der Art „Inventurdifferenz“' USING ERRCODE = 'KR400';
  END IF;
  PERFORM stock_inventory_refresh(p_inventory, p_user);   -- was seit dem Start dazukam, steht jetzt auch auf der Liste
  FOR l IN SELECT * FROM stock_inventory_lines WHERE inventory_id = p_inventory ORDER BY id LOOP
    IF l.counted_qty IS NULL AND (NOT p_zero_uncounted OR l.added_after_start) THEN CONTINUE; END IF;
    SELECT coalesce(quantity, 0) INTO cur FROM stock_quants WHERE product_id = l.product_id AND location_id = l.location_id;
    cur := coalesce(cur, 0);
    IF l.counted_qty IS NULL THEN
      diff := -cur;                                  -- nicht gezählt, auf 0 gesetzt
    ELSE
      diff := l.counted_qty - l.expected_qty;        -- Differenz zum Buchbestand beim Zählen
      IF cur + diff < 0 THEN diff := -cur; END IF;   -- inzwischen entnommen: nicht unter 0
    END IF;
    IF diff > 0 THEN
      INSERT INTO stock_moves (reference, product_id, quantity, from_location_id, to_location_id, state, created_by, updated_by)
      VALUES (inv.number, l.product_id, diff, diff_loc, l.location_id, 'done', p_user, p_user);
      n := n + 1;
    ELSIF diff < 0 THEN
      INSERT INTO stock_moves (reference, product_id, quantity, from_location_id, to_location_id, state, created_by, updated_by)
      VALUES (inv.number, l.product_id, -diff, l.location_id, diff_loc, 'done', p_user, p_user);
      n := n + 1;
    END IF;
  END LOOP;
  UPDATE stock_inventories SET state = 'done', done_at = now(), updated_by = p_user, updated_at = now() WHERE id = p_inventory;
  RETURN n;
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION cable_cut_logic() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  p cable_pieces;
  site int;
  mv int;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Das Zuschnittprotokoll ist unveränderlich' USING ERRCODE = 'KR409';
  END IF;
  SELECT * INTO p FROM cable_pieces WHERE id = NEW.piece_id FOR UPDATE;
  IF p.state <> 'available' THEN
    RAISE EXCEPTION 'Kabelstück % ist nicht verfügbar', p.number USING ERRCODE = 'KR400';
  END IF;
  IF NEW.length > p.remaining_length THEN
    RAISE EXCEPTION 'Nur noch % m auf %', trim_scale(p.remaining_length), p.number USING ERRCODE = 'KR400', HINT = 'length';
  END IF;
  UPDATE cable_pieces SET remaining_length = remaining_length - NEW.length, updated_by = NEW.created_by, updated_at = now() WHERE id = p.id;
  IF p.location_id IS NOT NULL AND stock_tracked(p.location_id) AND EXISTS (SELECT 1 FROM products WHERE id = p.product_id AND type = 'storable') THEN
    -- Verbrauchsort des Unternehmens, dem der Lagerplatz gehört; sonst ein Verbrauchsort ohne Unternehmen
    SELECT s.id INTO site FROM stock_locations s, stock_locations src
    WHERE src.id = p.location_id AND s.kind = 'site' AND s.active
      AND (s.company_id IS NOT DISTINCT FROM src.company_id OR s.company_id IS NULL)
    ORDER BY (s.company_id IS NULL), s.id LIMIT 1;
    IF site IS NULL THEN
      RAISE EXCEPTION 'Es fehlt ein aktiver Lagerort der Art „Einsatzort“ für dieses Unternehmen – ohne ihn lässt sich der Zuschnitt nicht vom Bestand abbuchen'
        USING ERRCODE = 'KR400';
    END IF;
    BEGIN
      INSERT INTO stock_moves (reference, product_id, quantity, from_location_id, to_location_id, state, project_id, task_id, cable_piece_id, created_by, updated_by)
      VALUES ('Zuschnitt ' || p.number, p.product_id, NEW.length, p.location_id, site, 'done',
              coalesce(NEW.project_id, (SELECT project_id FROM tasks WHERE id = NEW.task_id)), NEW.task_id, p.id, NEW.created_by, NEW.created_by)
      RETURNING id INTO mv;
      NEW.move_id := mv;
    END;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION vendor_bill_match(p_bill int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  b vendor_bills;
  l record;
  issues text[] := ARRAY[]::text[];
  linked int := 0;
  st text;
BEGIN
  SELECT * INTO b FROM vendor_bills WHERE id = p_bill;
  IF NOT FOUND OR b.state <> 'draft' THEN RETURN; END IF; -- nach der Freigabe bleibt das Prüfergebnis stehen
  FOR l IN
    SELECT bl.*, pl.unit_price AS po_price, pl.tax_rate AS po_tax, pl.qty_received, pl.quantity AS po_qty, pl.order_id AS po_id, o.number AS po_number,
      coalesce(u.symbol, '') AS uom,
      (SELECT coalesce(sum(x.quantity), 0) FROM vendor_bill_lines x JOIN vendor_bills xb ON xb.id = x.bill_id
        WHERE x.purchase_line_id = bl.purchase_line_id AND x.active AND xb.active AND xb.state <> 'cancelled') AS billed_total
    FROM vendor_bill_lines bl
    LEFT JOIN purchase_order_lines pl ON pl.id = bl.purchase_line_id
    LEFT JOIN purchase_orders o ON o.id = pl.order_id
    LEFT JOIN uoms u ON u.id = pl.uom_id
    WHERE bl.bill_id = p_bill AND bl.active
    ORDER BY bl.sequence, bl.id
  LOOP
    IF l.purchase_line_id IS NULL THEN
      IF b.purchase_order_id IS NOT NULL THEN
        issues := issues || format('„%s“ steht nicht in der Bestellung', l.description);
      END IF;
      CONTINUE;
    END IF;
    linked := linked + 1;
    IF l.billed_total > l.qty_received THEN
      issues := issues || format('„%s“: insgesamt %s %s berechnet, aber erst %s %s geliefert', l.description,
        replace(trim_scale(l.billed_total)::text, '.', ','), l.uom, replace(trim_scale(l.qty_received)::text, '.', ','), l.uom);
    ELSIF l.billed_total > l.po_qty THEN
      -- Mehrlieferung: auch wenn alles geliefert ist, bestellt war weniger
      issues := issues || format('„%s“: insgesamt %s %s berechnet, aber nur %s %s bestellt', l.description,
        replace(trim_scale(l.billed_total)::text, '.', ','), l.uom, replace(trim_scale(l.po_qty)::text, '.', ','), l.uom);
    END IF;
    IF abs(l.unit_price - l.po_price) > 0.005 THEN
      issues := issues || format('„%s“: Preis %s € statt %s € laut %s', l.description,
        kraken_de_money(l.unit_price), kraken_de_money(l.po_price), l.po_number);
    END IF;
    IF l.tax_rate <> l.po_tax THEN
      issues := issues || format('„%s“: %s %% USt statt %s %% laut Bestellung', l.description, l.tax_rate, l.po_tax);
    END IF;
  END LOOP;
  -- Summe laut Beleg (E-Rechnung oder Texterkennung) gegen die erfassten Positionen
  SELECT * INTO b FROM vendor_bills WHERE id = p_bill;
  IF b.document_total IS NOT NULL AND abs(b.document_total - b.amount_total) > 0.01 THEN
    issues := issues || format('Summe laut Beleg %s € brutto, erfasst sind %s €', kraken_de_money(b.document_total), kraken_de_money(b.amount_total));
  END IF;
  st := CASE WHEN cardinality(issues) > 0 THEN 'deviation' WHEN linked > 0 THEN 'ok' ELSE 'none' END;
  UPDATE vendor_bills SET match_state = st, match_notes = nullif(array_to_string(issues, E'\n'), '')
  WHERE id = p_bill AND (match_state, match_notes) IS DISTINCT FROM (st, nullif(array_to_string(issues, E'\n'), ''));
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION vendor_bill_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o purchase_orders;
  p partners;
  dup text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state NOT IN ('draft', 'cancelled') THEN
      RAISE EXCEPTION 'Eingangsrechnung % ist freigegeben – bitte zurücknehmen oder stornieren statt löschen', OLD.number USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.state <> 'draft' AND NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW),
      ARRAY['state', 'paid_at', 'bank_line_id', 'approved_by', 'approved_at', 'notes', 'active', 'updated_at', 'updated_by', 'document_text']) THEN
    RAISE EXCEPTION 'Eingangsrechnung % ist nicht mehr in Prüfung – nur Zahlung und Notizen sind änderbar', OLD.number USING ERRCODE = 'KR409';
  END IF;

  IF TG_OP = 'INSERT' AND NEW.state <> 'draft' THEN
    RAISE EXCEPTION 'Neue Eingangsrechnungen beginnen in Prüfung' USING ERRCODE = 'KR400';
  END IF;

  IF NEW.state = 'draft' THEN
    NEW.vendor_ref := nullif(btrim(NEW.vendor_ref), '');
    -- Bestellung gehört zum Lieferanten und ist bestellt
    IF NEW.purchase_order_id IS NOT NULL THEN
      SELECT * INTO o FROM purchase_orders WHERE id = NEW.purchase_order_id;
      NEW.partner_id := coalesce(NEW.partner_id, o.partner_id);
      IF o.partner_id <> NEW.partner_id THEN
        RAISE EXCEPTION 'Die Bestellung % ist bei einem anderen Lieferanten', o.number USING ERRCODE = 'KR400', HINT = 'purchaseOrderId';
      END IF;
      IF o.state NOT IN ('approved', 'sent', 'received') THEN
        RAISE EXCEPTION 'Die Bestellung % ist noch nicht bestellt oder storniert', o.number USING ERRCODE = 'KR400', HINT = 'purchaseOrderId';
      END IF;
      NEW.company_id := coalesce(NEW.company_id, o.company_id);
      IF o.company_id IS NOT NULL AND NEW.company_id <> o.company_id THEN
        RAISE EXCEPTION 'Die Bestellung gehört zu einem anderen Unternehmen' USING ERRCODE = 'KR400', HINT = 'purchaseOrderId';
      END IF;
      NEW.project_id := coalesce(NEW.project_id, o.project_id);
    END IF;
    -- Doppelt erfasst? (gleiche Rechnungsnummer beim selben Lieferanten)
    SELECT number INTO dup FROM vendor_bills
    WHERE NEW.vendor_ref IS NOT NULL AND partner_id = NEW.partner_id AND lower(vendor_ref) = lower(NEW.vendor_ref) AND state <> 'cancelled' AND active
      AND id IS DISTINCT FROM NEW.id LIMIT 1;
    IF dup IS NOT NULL AND NEW.active THEN
      RAISE EXCEPTION 'Diese Rechnung des Lieferanten ist schon als % erfasst', dup USING ERRCODE = 'KR409', HINT = 'vendorRef';
    END IF;
    IF NEW.invoice_date > current_date + 1 THEN
      RAISE EXCEPTION 'Das Rechnungsdatum liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'invoiceDate';
    END IF;
    IF NEW.invoice_date IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.due_date IS NULL OR NEW.partner_id IS DISTINCT FROM OLD.partner_id OR NEW.invoice_date IS DISTINCT FROM OLD.invoice_date) THEN
      SELECT * INTO p FROM partners WHERE id = NEW.partner_id;
      IF TG_OP = 'INSERT' OR NEW.partner_id IS DISTINCT FROM OLD.partner_id THEN NEW.reverse_charge := NEW.reverse_charge OR coalesce(p.reverse_charge, false); END IF;
      -- Neu berechnet wird nur eine leere oder selbst berechnete Fälligkeit; eine von Hand eingetragene bleibt stehen
      IF NEW.due_date IS NULL OR (TG_OP = 'UPDATE' AND NEW.due_date IS NOT DISTINCT FROM OLD.due_date
          AND (OLD.invoice_date IS NULL OR OLD.due_date = OLD.invoice_date
               + coalesce((SELECT payment_term_days FROM partners WHERE id = OLD.partner_id), 30))) THEN
        NEW.due_date := NEW.invoice_date + coalesce(p.payment_term_days, 30);
      END IF;
    END IF;
    IF NEW.due_date < NEW.invoice_date THEN
      RAISE EXCEPTION 'Die Fälligkeit liegt vor dem Rechnungsdatum' USING ERRCODE = 'KR400', HINT = 'dueDate';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.state IS DISTINCT FROM OLD.state THEN
    IF NOT (OLD.state, NEW.state) IN (('draft', 'approved'), ('approved', 'draft'), ('approved', 'paid'), ('paid', 'approved'),
        ('draft', 'cancelled'), ('cancelled', 'draft')) THEN
      RAISE EXCEPTION 'Statuswechsel von % nach % ist nicht möglich', OLD.state, NEW.state USING ERRCODE = 'KR400';
    END IF;
    IF NEW.state = 'approved' AND OLD.state = 'draft' THEN
      IF NEW.partner_id IS NULL THEN
        RAISE EXCEPTION 'Bitte den Lieferanten eintragen' USING ERRCODE = 'KR400', HINT = 'partnerId';
      END IF;
      IF NEW.vendor_ref IS NULL THEN
        RAISE EXCEPTION 'Bitte die Rechnungsnummer des Lieferanten eintragen' USING ERRCODE = 'KR400', HINT = 'vendorRef';
      END IF;
      IF NEW.invoice_date IS NULL THEN
        RAISE EXCEPTION 'Bitte das Rechnungsdatum eintragen' USING ERRCODE = 'KR400', HINT = 'invoiceDate';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM vendor_bill_lines WHERE bill_id = NEW.id AND active) THEN
        RAISE EXCEPTION 'Die Rechnung hat keine Positionen' USING ERRCODE = 'KR400';
      END IF;
      IF NEW.match_state = 'deviation' AND nullif(btrim(NEW.deviation_note), '') IS NULL THEN
        RAISE EXCEPTION 'Die Rechnung weicht von Bestellung oder Wareneingang ab – bitte begründen, warum sie trotzdem stimmt'
          USING ERRCODE = 'KR400', HINT = 'deviationNote';
      END IF;
      -- Freigabegrenze und Vier-Augen-Prinzip wie bei Bestellungen (ab der Schwelle des Unternehmens)
      PERFORM kraken_check_approval(NEW.company_id, NEW.amount_untaxed, NEW.updated_by, NEW.created_by, 'Eine Eingangsrechnung');
      NEW.approved_by := NEW.updated_by;
      NEW.approved_at := now();
    END IF;
    IF NEW.state = 'draft' THEN
      NEW.approved_by := NULL;
      NEW.approved_at := NULL;
    END IF;
    IF NEW.state = 'paid' THEN
      NEW.paid_at := coalesce(NEW.paid_at, current_date);
    ELSIF OLD.state = 'paid' THEN
      NEW.paid_at := NULL;
    END IF;
  END IF;
  RETURN NEW;
END $$;
