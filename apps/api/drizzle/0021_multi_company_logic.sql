-- Mehrere Unternehmen: eigene lückenlose Rechnungs- und Gutschriftsnummern je Unternehmen,
-- Bankkonten und Bestand folgen dem Unternehmen, Lager und Einkauf bleiben innerhalb eines Unternehmens.

-- Nummer je Unternehmen und Jahr. Das erste Unternehmen behält seine bisherigen Kreise (z. B. RE-2026-…);
-- weitere Unternehmen zählen getrennt, mit Kürzel falls hinterlegt (RE-NB-2026-…).
CREATE OR REPLACE FUNCTION kraken_next_number(base text, yr int, p_company int) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  v_main int := (SELECT min(id) FROM companies);
  v_code text;
  v_prefix text;
  v_name text;
  v_n int;
  v_padding int;
  c companies;
BEGIN
  SELECT * INTO c FROM companies WHERE id = coalesce(p_company, v_main);
  v_code := CASE WHEN c.id = v_main THEN base || '_' || yr ELSE base || '_c' || c.id || '_' || yr END;
  INSERT INTO sequences (code, name, prefix, padding, next_number)
    SELECT v_code, b.name || CASE WHEN c.id = v_main THEN '' ELSE ' ' || c.name END || ' ' || yr,
           b.prefix || coalesce(nullif(btrim(c.number_prefix), '') || '-', '') || yr || '-', b.padding, 1
    FROM sequences b WHERE b.code = base
  ON CONFLICT (code) DO NOTHING;
  UPDATE sequences SET next_number = next_number + step, updated_at = now()
    WHERE code = v_code AND active
    RETURNING next_number - step, prefix, padding INTO v_n, v_prefix, v_padding;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Nummernkreis % fehlt oder ist archiviert', v_code USING ERRCODE = 'KR400';
  END IF;
  RETURN v_prefix || lpad(v_n::text, v_padding, '0');
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION invoice_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  hit text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state <> 'draft' OR OLD.number IS NOT NULL THEN
      RAISE EXCEPTION 'Gebuchte Rechnungen können nicht gelöscht werden – bitte stornieren' USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'draft' THEN
      RAISE EXCEPTION 'Rechnungen werden als Entwurf angelegt' USING ERRCODE = 'KR400';
    END IF;
    NEW.number := NULL;
    RETURN NEW;
  END IF;

  IF OLD.state <> 'draft' THEN
    IF NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['state', 'paid_at', 'dunning_level', 'dunned_at', 'display_name', 'updated_at', 'updated_by']) THEN
      RAISE EXCEPTION 'Die Rechnung % ist gebucht und kann nicht mehr geändert werden. Korrektur nur per Storno (Gutschrift).', OLD.number USING ERRCODE = 'KR409';
    END IF;
    IF NEW.state = 'draft' THEN
      RAISE EXCEPTION 'Gebuchte Rechnungen können nicht zurück in den Entwurf' USING ERRCODE = 'KR409';
    END IF;
    IF OLD.state = 'cancelled' AND NEW.state <> 'cancelled' THEN
      RAISE EXCEPTION 'Die Rechnung % ist storniert', OLD.number USING ERRCODE = 'KR409';
    END IF;
    RETURN NEW;
  END IF;

  -- Entwurf: Nummer vergibt nur das Buchen
  NEW.number := OLD.number;
  IF NEW.state = 'posted' THEN
    IF NOT EXISTS (SELECT 1 FROM invoice_lines WHERE invoice_id = NEW.id AND active) THEN
      RAISE EXCEPTION 'Die Rechnung hat keine Positionen' USING ERRCODE = 'KR400';
    END IF;
    IF NEW.amount_total = 0 THEN
      RAISE EXCEPTION 'Der Rechnungsbetrag ist 0' USING ERRCODE = 'KR400';
    END IF;
    SELECT m.number INTO hit FROM invoice_lines il JOIN measurements m ON m.id = il.measurement_id
      WHERE il.invoice_id = NEW.id AND il.active AND m.state <> 'approved' LIMIT 1;
    IF hit IS NOT NULL THEN
      RAISE EXCEPTION 'Das Aufmaß % ist nicht (mehr) freigegeben oder bereits abgerechnet', hit USING ERRCODE = 'KR409';
    END IF;
    SELECT d.number INTO hit FROM invoice_lines il
      JOIN invoices d ON d.id = il.deducts_invoice_id
      WHERE il.invoice_id = NEW.id AND il.active AND (d.state NOT IN ('posted', 'paid') OR EXISTS (
        SELECT 1 FROM invoice_lines o JOIN invoices oi ON oi.id = o.invoice_id
        WHERE o.deducts_invoice_id = d.id AND o.active AND oi.id <> NEW.id AND oi.state IN ('posted', 'paid')))
      LIMIT 1;
    IF hit IS NOT NULL THEN
      RAISE EXCEPTION 'Der Abschlag % wurde bereits verrechnet oder ist nicht gebucht', hit USING ERRCODE = 'KR409';
    END IF;
    NEW.invoice_date := coalesce(NEW.invoice_date, current_date);
    NEW.service_start := coalesce(NEW.service_start, NEW.invoice_date);
    NEW.service_end := coalesce(NEW.service_end, NEW.service_start);
    NEW.due_date := coalesce(NEW.due_date, NEW.invoice_date + coalesce(NEW.payment_term_days, 0));
    NEW.number := kraken_next_number(CASE NEW.kind WHEN 'credit_note' THEN 'credit_note' ELSE 'invoice' END,
                                     extract(year FROM NEW.invoice_date)::int, NEW.company_id);
    NEW.posted_at := now();
  ELSIF NEW.state <> 'draft' THEN
    RAISE EXCEPTION 'Nur gebuchte Rechnungen können bezahlt oder storniert werden' USING ERRCODE = 'KR409';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

-- Bankkonten folgen dem Unternehmen des Kontakts
CREATE OR REPLACE FUNCTION partner_bank_company() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT company_id INTO NEW.company_id FROM partners WHERE id = NEW.partner_id;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER partner_bank_company BEFORE INSERT OR UPDATE OF partner_id ON partner_banks FOR EACH ROW EXECUTE FUNCTION partner_bank_company();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION partner_company_to_banks() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE partner_banks SET company_id = NEW.company_id WHERE partner_id = NEW.id;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER partner_company_to_banks AFTER UPDATE OF company_id ON partners FOR EACH ROW EXECUTE FUNCTION partner_company_to_banks();
--> statement-breakpoint
UPDATE partner_banks b SET company_id = p.company_id FROM partners p WHERE p.id = b.partner_id;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION stock_apply(p_product int, p_location int, p_delta numeric) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  new_qty numeric;
  pname text;
  lname text;
BEGIN
  IF NOT stock_tracked(p_location) THEN RETURN; END IF;
  INSERT INTO stock_quants (product_id, location_id, quantity, company_id)
  VALUES (p_product, p_location, p_delta, (SELECT company_id FROM stock_locations WHERE id = p_location))
  ON CONFLICT (product_id, location_id) DO UPDATE SET quantity = stock_quants.quantity + p_delta, updated_at = now()
  RETURNING quantity INTO new_qty;
  IF new_qty < 0 THEN
    SELECT name INTO pname FROM products WHERE id = p_product;
    SELECT name INTO lname FROM stock_locations WHERE id = p_location;
    RAISE EXCEPTION 'Nicht genug Bestand: % in % – verfügbar %', pname, lname, trim_scale(new_qty - p_delta) USING ERRCODE = 'KR400', HINT = 'quantity';
  END IF;
END $$;
--> statement-breakpoint
UPDATE stock_quants q SET company_id = l.company_id FROM stock_locations l WHERE l.id = q.location_id;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION stock_move_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  ptype text;
  c_from int;
  c_to int;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state = 'done' THEN
      RAISE EXCEPTION 'Gebuchte Lagerbewegungen bleiben erhalten – Korrektur per Gegenbuchung' USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.state IN ('done', 'cancelled') AND NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['note', 'updated_at', 'updated_by']) THEN
    RAISE EXCEPTION 'Gebuchte Lagerbewegungen sind unveränderlich – Korrektur per Gegenbuchung' USING ERRCODE = 'KR409';
  END IF;
  SELECT type INTO ptype FROM products WHERE id = NEW.product_id;
  IF ptype <> 'storable' THEN
    RAISE EXCEPTION 'Nur lagerfähige Produkte haben Bestand' USING ERRCODE = 'KR400', HINT = 'productId';
  END IF;
  -- Bewegungen bleiben innerhalb eines Unternehmens (technische Orte ohne Unternehmen gelten für alle)
  SELECT f.company_id, t.company_id INTO c_from, c_to FROM stock_locations f, stock_locations t WHERE f.id = NEW.from_location_id AND t.id = NEW.to_location_id;
  IF c_from IS NOT NULL AND c_to IS NOT NULL AND c_from <> c_to THEN
    RAISE EXCEPTION 'Umbuchungen zwischen Unternehmen sind nicht möglich – bitte über Verkauf und Einkauf' USING ERRCODE = 'KR400', HINT = 'toLocationId';
  END IF;
  NEW.company_id := coalesce(c_from, c_to, NEW.company_id);
  IF NEW.state = 'done' AND (TG_OP = 'INSERT' OR OLD.state <> 'done') THEN
    NEW.done_at := now();
    PERFORM stock_apply(NEW.product_id, NEW.from_location_id, -NEW.quantity);
    PERFORM stock_apply(NEW.product_id, NEW.to_location_id, NEW.quantity);
    PERFORM stock_product_refresh(NEW.product_id);
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

-- Anforderung und Bestellung: Lagerorte gehören zum selben Unternehmen
CREATE OR REPLACE FUNCTION kraken_same_company(p_company int, p_location int, p_field text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  lc int;
BEGIN
  IF p_location IS NULL OR p_company IS NULL THEN RETURN; END IF;
  SELECT company_id INTO lc FROM stock_locations WHERE id = p_location;
  IF lc IS NOT NULL AND lc <> p_company THEN
    RAISE EXCEPTION 'Der Lagerort gehört zu einem anderen Unternehmen' USING ERRCODE = 'KR400', HINT = p_field;
  END IF;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION material_request_company() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.company_id := coalesce(NEW.company_id, (SELECT company_id FROM stock_locations WHERE id = NEW.location_id));
  -- Quelllager: Hauptlager des eigenen Unternehmens
  IF NEW.source_location_id IS NULL THEN
    SELECT id INTO NEW.source_location_id FROM stock_locations
    WHERE kind = 'internal' AND active AND (company_id = NEW.company_id OR company_id IS NULL OR NEW.company_id IS NULL)
    ORDER BY (company_id IS NOT DISTINCT FROM NEW.company_id) DESC, parent_id NULLS FIRST, id LIMIT 1;
  END IF;
  PERFORM kraken_same_company(NEW.company_id, NEW.location_id, 'locationId');
  PERFORM kraken_same_company(NEW.company_id, NEW.source_location_id, 'sourceLocationId');
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER material_request_company BEFORE INSERT OR UPDATE OF company_id, location_id, source_location_id ON material_requests
  FOR EACH ROW EXECUTE FUNCTION material_request_company();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION purchase_order_company() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM kraken_same_company(NEW.company_id, NEW.location_id, 'locationId');
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER purchase_order_company BEFORE INSERT OR UPDATE OF company_id, location_id ON purchase_orders
  FOR EACH ROW EXECUTE FUNCTION purchase_order_company();
