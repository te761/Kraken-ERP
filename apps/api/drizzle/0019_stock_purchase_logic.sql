-- Stufe 6: Lager, Einkauf mit Freigaben, Materialanforderung mit Lieferstatus, Kabelstücke.
-- Bestand, Freigaberegeln, Sperren und Lieferstatus rechnet die Datenbank; Importe und Node-RED kommen nicht daran vorbei.

/* ───────────── Prüfungen ───────────── */

ALTER TABLE "stock_locations" ADD CONSTRAINT "stock_locations_kind_ck" CHECK ("kind" IN ('internal', 'vehicle', 'site', 'supplier', 'scrap', 'inventory'));
--> statement-breakpoint
ALTER TABLE "stock_moves" ADD CONSTRAINT "stock_moves_qty_ck" CHECK ("quantity" > 0);
--> statement-breakpoint
ALTER TABLE "stock_moves" ADD CONSTRAINT "stock_moves_state_ck" CHECK ("state" IN ('draft', 'done', 'cancelled'));
--> statement-breakpoint
ALTER TABLE "stock_moves" ADD CONSTRAINT "stock_moves_locations_ck" CHECK ("from_location_id" <> "to_location_id");
--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_state_ck" CHECK ("state" IN ('draft', 'to_approve', 'approved', 'sent', 'received', 'cancelled'));
--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_receipt_ck" CHECK ("receipt_state" IN ('none', 'partial', 'full'));
--> statement-breakpoint
ALTER TABLE "purchase_order_lines" ADD CONSTRAINT "purchase_order_lines_qty_ck" CHECK ("quantity" > 0 AND "unit_price" >= 0 AND ("receive_now" IS NULL OR "receive_now" >= 0));
--> statement-breakpoint
ALTER TABLE "material_requests" ADD CONSTRAINT "material_requests_state_ck" CHECK ("state" IN ('draft', 'to_approve', 'approved', 'done', 'cancelled'));
--> statement-breakpoint
ALTER TABLE "material_request_lines" ADD CONSTRAINT "material_request_lines_qty_ck" CHECK ("quantity" > 0);
--> statement-breakpoint
ALTER TABLE "cable_pieces" ADD CONSTRAINT "cable_pieces_length_ck" CHECK ("original_length" > 0 AND "remaining_length" >= 0 AND "remaining_length" <= "original_length");
--> statement-breakpoint
ALTER TABLE "cable_pieces" ADD CONSTRAINT "cable_pieces_state_ck" CHECK ("state" IN ('available', 'used', 'scrap'));
--> statement-breakpoint
ALTER TABLE "cable_cuts" ADD CONSTRAINT "cable_cuts_length_ck" CHECK ("length" > 0);
--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_approval_limit_ck" CHECK ("approval_limit" IS NULL OR "approval_limit" >= 0);
--> statement-breakpoint

/* ───────────── Freigaberecht (für Einkauf und Materialanforderung) ───────────── */

-- Freigabegrenze eines Benutzers; Administratoren ohne Grenze
CREATE OR REPLACE FUNCTION kraken_approval_limit(p_user int) RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = p_user AND r.active AND '*' = ANY (r.permissions)) THEN 'Infinity'::numeric
    ELSE (SELECT approval_limit FROM users WHERE id = p_user)
  END
$$;
--> statement-breakpoint

-- Prüft eine Freigabe; liefert true, wenn eine echte Freigabe nötig war (ab Schwelle), false bei Freigabe ohne Prüfung
CREATE OR REPLACE FUNCTION kraken_check_approval(p_company int, p_amount numeric, p_approver int, p_requester int, p_what text) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  threshold numeric;
  lim numeric;
BEGIN
  SELECT purchase_approval_threshold INTO threshold FROM companies WHERE id = coalesce(p_company, (SELECT min(id) FROM companies));
  IF p_amount < coalesce(threshold, 0) THEN
    RETURN false;
  END IF;
  IF p_approver IS NULL THEN
    RAISE EXCEPTION '% über % € braucht eine Freigabe durch eine berechtigte Person', p_what, threshold USING ERRCODE = 'KR400';
  END IF;
  IF p_requester IS NOT NULL AND p_approver = p_requester THEN
    RAISE EXCEPTION 'Vier-Augen-Prinzip: Wer anfordert, gibt nicht selbst frei' USING ERRCODE = 'KR400';
  END IF;
  lim := kraken_approval_limit(p_approver);
  IF lim IS NULL OR lim < p_amount THEN
    RAISE EXCEPTION 'Ihre Freigabegrenze (% €) reicht für % € nicht aus', coalesce(lim, 0), p_amount USING ERRCODE = 'KR400';
  END IF;
  RETURN true;
END $$;
--> statement-breakpoint

/* ───────────── Lager: Bestand nur über Bewegungen ───────────── */

CREATE OR REPLACE FUNCTION stock_tracked(p_location int) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT kind IN ('internal', 'vehicle') FROM stock_locations WHERE id = p_location
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION stock_product_refresh(p_product int) RETURNS void LANGUAGE sql AS $$
  UPDATE products p SET qty_on_hand = coalesce((
    SELECT sum(q.quantity) FROM stock_quants q JOIN stock_locations l ON l.id = q.location_id
    WHERE q.product_id = p_product AND l.kind IN ('internal', 'vehicle')), 0)
  WHERE p.id = p_product
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION stock_apply(p_product int, p_location int, p_delta numeric) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  new_qty numeric;
  pname text;
  lname text;
BEGIN
  IF NOT stock_tracked(p_location) THEN RETURN; END IF;
  INSERT INTO stock_quants (product_id, location_id, quantity) VALUES (p_product, p_location, p_delta)
  ON CONFLICT (product_id, location_id) DO UPDATE SET quantity = stock_quants.quantity + p_delta, updated_at = now()
  RETURNING quantity INTO new_qty;
  IF new_qty < 0 THEN
    SELECT name INTO pname FROM products WHERE id = p_product;
    SELECT name INTO lname FROM stock_locations WHERE id = p_location;
    RAISE EXCEPTION 'Nicht genug Bestand: % in % – verfügbar %', pname, lname, trim_scale(new_qty - p_delta) USING ERRCODE = 'KR400', HINT = 'quantity';
  END IF;
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION stock_move_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  ptype text;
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
  IF NEW.company_id IS NULL THEN
    SELECT company_id INTO NEW.company_id FROM stock_locations WHERE id = NEW.from_location_id;
  END IF;
  IF NEW.state = 'done' AND (TG_OP = 'INSERT' OR OLD.state <> 'done') THEN
    NEW.done_at := now();
    PERFORM stock_apply(NEW.product_id, NEW.from_location_id, -NEW.quantity);
    PERFORM stock_apply(NEW.product_id, NEW.to_location_id, NEW.quantity);
    PERFORM stock_product_refresh(NEW.product_id);
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER stock_move_guard BEFORE INSERT OR UPDATE OR DELETE ON stock_moves FOR EACH ROW EXECUTE FUNCTION stock_move_guard();
--> statement-breakpoint

-- Jedes Fahrzeug ist ein rollendes Lager
CREATE OR REPLACE FUNCTION vehicle_stock_location() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO stock_locations (name, kind, vehicle_id, company_id)
    VALUES ('Fahrzeug ' || coalesce(NEW.license_plate, NEW.name), 'vehicle', NEW.id, NEW.company_id);
  ELSE
    UPDATE stock_locations SET name = 'Fahrzeug ' || coalesce(NEW.license_plate, NEW.name), active = NEW.active WHERE vehicle_id = NEW.id;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER vehicle_stock_location AFTER INSERT OR UPDATE OF name, license_plate, active ON vehicles FOR EACH ROW EXECUTE FUNCTION vehicle_stock_location();
--> statement-breakpoint
INSERT INTO stock_locations (name, kind, vehicle_id, company_id)
SELECT 'Fahrzeug ' || coalesce(v.license_plate, v.name), 'vehicle', v.id, v.company_id FROM vehicles v
WHERE NOT EXISTS (SELECT 1 FROM stock_locations l WHERE l.vehicle_id = v.id);
--> statement-breakpoint

/* ───────────── Einkauf ───────────── */

CREATE OR REPLACE FUNCTION purchase_amounts(p_order int) RETURNS void LANGUAGE sql AS $$
  UPDATE purchase_orders o SET
    amount_untaxed = coalesce(t.net, 0),
    amount_total = coalesce(t.net, 0) + coalesce(t.tax, 0)
  FROM (
    SELECT sum(net) AS net, sum(round(net * rate::numeric / 100, 2)) AS tax
    FROM (SELECT tax_rate AS rate, sum(subtotal) AS net FROM purchase_order_lines WHERE order_id = p_order AND active GROUP BY tax_rate) x
  ) t
  WHERE o.id = p_order
$$;
--> statement-breakpoint

-- Wareneingang: erhaltene Mengen und Lieferstand der Bestellung
CREATE OR REPLACE FUNCTION purchase_receipt_refresh(p_order int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  open_lines int;
  any_received boolean;
BEGIN
  UPDATE purchase_order_lines pl SET qty_received = coalesce((
    SELECT sum(CASE WHEN f.kind = 'supplier' THEN m.quantity WHEN t.kind = 'supplier' THEN -m.quantity ELSE 0 END)
    FROM stock_moves m JOIN stock_locations f ON f.id = m.from_location_id JOIN stock_locations t ON t.id = m.to_location_id
    WHERE m.purchase_line_id = pl.id AND m.state = 'done'), 0)
  -- nur Lagerprodukte; bei Verbrauchsmaterial und Leistungen wird die erhaltene Menge direkt vermerkt
  WHERE pl.order_id = p_order AND EXISTS (SELECT 1 FROM products p WHERE p.id = pl.product_id AND p.type = 'storable');
  SELECT count(*) FILTER (WHERE qty_received < quantity), bool_or(qty_received > 0)
    INTO open_lines, any_received FROM purchase_order_lines WHERE order_id = p_order AND active;
  UPDATE purchase_orders SET
    receipt_state = CASE WHEN open_lines = 0 AND any_received THEN 'full' WHEN any_received THEN 'partial' ELSE 'none' END,
    state = CASE WHEN open_lines = 0 AND any_received AND state = 'sent' THEN 'received' ELSE state END
  WHERE id = p_order;
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION purchase_line_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN PERFORM purchase_amounts(OLD.order_id); END IF;
  IF TG_OP <> 'DELETE' THEN PERFORM purchase_amounts(NEW.order_id); END IF;
  IF TG_OP <> 'INSERT' AND OLD.request_line_id IS NOT NULL THEN PERFORM material_line_refresh(OLD.request_line_id); END IF;
  IF TG_OP <> 'DELETE' AND NEW.request_line_id IS NOT NULL THEN PERFORM material_line_refresh(NEW.request_line_id); END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint

-- Nach der Freigabe sind Positionen gesperrt; nur der Wareneingang ändert noch etwas
CREATE OR REPLACE FUNCTION purchase_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  st text;
  num text;
BEGIN
  SELECT state, coalesce(number, '#' || id) INTO st, num FROM purchase_orders
  WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.order_id ELSE NEW.order_id END;
  IF st = 'draft' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['receive_now', 'qty_received', 'subtotal', 'updated_at', 'updated_by']) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Die Bestellung % ist nicht mehr im Entwurf – Positionen sind gesperrt', num USING ERRCODE = 'KR409';
END $$;
--> statement-breakpoint
CREATE TRIGGER purchase_line_guard BEFORE INSERT OR UPDATE OR DELETE ON purchase_order_lines FOR EACH ROW EXECUTE FUNCTION purchase_line_guard();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION purchase_order_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state NOT IN ('draft', 'cancelled') THEN
      RAISE EXCEPTION 'Bestellung % ist nicht mehr im Entwurf – bitte stornieren statt löschen', OLD.number USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.requested_by := coalesce(NEW.requested_by, NEW.created_by);
    IF NEW.state NOT IN ('draft') THEN
      RAISE EXCEPTION 'Neue Bestellungen beginnen als Entwurf' USING ERRCODE = 'KR400';
    END IF;
    RETURN NEW;
  END IF;
  -- Kopf nach dem Entwurf nur noch eingeschränkt änderbar
  IF OLD.state <> 'draft' AND NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW),
      ARRAY['state', 'receipt_state', 'amount_untaxed', 'amount_total', 'approved_by', 'approved_at', 'reject_reason', 'expected_date', 'supplier_ref', 'notes', 'active', 'updated_at', 'updated_by']) THEN
    RAISE EXCEPTION 'Bestellung % ist nicht mehr im Entwurf – nur Liefertermin, Lieferanten-Nr. und Notizen sind änderbar', OLD.number USING ERRCODE = 'KR409';
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    IF NOT (OLD.state, NEW.state) IN (('draft', 'to_approve'), ('draft', 'approved'), ('to_approve', 'approved'), ('to_approve', 'draft'),
        ('approved', 'sent'), ('sent', 'received'), ('received', 'sent'), ('draft', 'cancelled'), ('to_approve', 'cancelled'),
        ('approved', 'cancelled'), ('sent', 'cancelled'), ('cancelled', 'draft')) THEN
      RAISE EXCEPTION 'Statuswechsel von % nach % ist nicht möglich', OLD.state, NEW.state USING ERRCODE = 'KR400';
    END IF;
    IF NEW.state = 'approved' THEN
      IF kraken_check_approval(NEW.company_id, NEW.amount_untaxed, NEW.updated_by, NEW.requested_by, 'Eine Bestellung') THEN
        NEW.approved_by := NEW.updated_by;
      ELSE
        NEW.approved_by := NULL;
      END IF;
      NEW.approved_at := now();
      NEW.reject_reason := NULL;
    END IF;
    IF NEW.state = 'cancelled' AND OLD.receipt_state <> 'none' THEN
      RAISE EXCEPTION 'Es ist schon Ware eingegangen – Stornieren nicht möglich, Rest bitte über die Positionen klären' USING ERRCODE = 'KR400';
    END IF;
    IF NEW.state = 'draft' THEN
      NEW.approved_by := NULL;
      NEW.approved_at := NULL;
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER purchase_order_guard BEFORE INSERT OR UPDATE OR DELETE ON purchase_orders FOR EACH ROW EXECUTE FUNCTION purchase_order_guard();
--> statement-breakpoint

-- Statuswechsel der Bestellung ändert den Lieferstatus verknüpfter Anforderungen
CREATE OR REPLACE FUNCTION purchase_order_state_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  rl int;
BEGIN
  FOR rl IN SELECT DISTINCT request_line_id FROM purchase_order_lines WHERE order_id = NEW.id AND request_line_id IS NOT NULL LOOP
    PERFORM material_line_refresh(rl);
  END LOOP;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER purchase_order_state_changed AFTER UPDATE OF state, expected_date ON purchase_orders FOR EACH ROW EXECUTE FUNCTION purchase_order_state_changed();
--> statement-breakpoint

/* ───────────── Materialanforderung und Lieferstatus ───────────── */

CREATE OR REPLACE FUNCTION material_request_amount(p_request int) RETURNS void LANGUAGE sql AS $$
  UPDATE material_requests r SET amount_estimated = coalesce((
    SELECT round(sum(l.quantity * p.cost_price), 2) FROM material_request_lines l JOIN products p ON p.id = l.product_id
    WHERE l.request_id = p_request AND l.active), 0)
  WHERE r.id = p_request
$$;
--> statement-breakpoint

-- Lieferstatus einer Position – ausdrücklich verknüpft mit Bestell- und Lagerpositionen, keine Schätzung über Produkt und Lager
CREATE OR REPLACE FUNCTION material_line_refresh(p_line int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  l material_request_lines;
  r material_requests;
  delivered numeric;
  reserved numeric;
  ordered_open numeric;
  awaiting numeric;
  draft_qty numeric;
  received numeric;
  available numeric;
  next_date date;
  remaining numeric;
  st text;
BEGIN
  SELECT * INTO l FROM material_request_lines WHERE id = p_line;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO r FROM material_requests WHERE id = l.request_id;

  SELECT coalesce(sum(m.quantity) FILTER (WHERE m.state = 'done'), 0), coalesce(sum(m.quantity) FILTER (WHERE m.state = 'draft'), 0)
    INTO delivered, reserved FROM stock_moves m WHERE m.request_line_id = p_line;
  SELECT
    coalesce(sum(greatest(pl.quantity - pl.qty_received, 0)) FILTER (WHERE o.state = 'sent'), 0),
    coalesce(sum(pl.quantity) FILTER (WHERE o.state = 'to_approve'), 0),
    coalesce(sum(pl.quantity) FILTER (WHERE o.state IN ('draft', 'approved')), 0),
    coalesce(sum(pl.qty_received) FILTER (WHERE o.state IN ('sent', 'received')), 0),
    min(o.expected_date) FILTER (WHERE o.state = 'sent' AND pl.qty_received < pl.quantity)
    INTO ordered_open, awaiting, draft_qty, received, next_date
  FROM purchase_order_lines pl JOIN purchase_orders o ON o.id = pl.order_id
  WHERE pl.request_line_id = p_line AND pl.active;
  -- frei = Bestand am Quelllager minus schon kommissionierte (geplante) Bewegungen
  SELECT coalesce((SELECT sum(q.quantity) FROM stock_quants q WHERE q.product_id = l.product_id AND q.location_id = r.source_location_id), 0)
       - coalesce((SELECT sum(m.quantity) FROM stock_moves m WHERE m.product_id = l.product_id AND m.from_location_id = r.source_location_id AND m.state = 'draft'), 0)
    INTO available;

  remaining := l.quantity - delivered - reserved;
  st := CASE
    WHEN r.state = 'cancelled' THEN 'cancelled'
    WHEN delivered >= l.quantity THEN 'delivered'
    WHEN remaining <= 0 THEN 'ready'
    WHEN r.state IN ('draft', 'to_approve') THEN 'open'
    WHEN available >= remaining THEN 'in_stock'
    WHEN ordered_open > 0 THEN CASE WHEN delivered + reserved > 0 OR received > 0 THEN 'partial' ELSE 'ordered' END
    WHEN awaiting > 0 THEN 'awaiting_approval'
    WHEN draft_qty > 0 THEN 'requested'
    WHEN delivered + reserved > 0 THEN 'partial'
    ELSE 'not_ordered'
  END;
  UPDATE material_request_lines SET
    delivery_state = st, qty_delivered = delivered, qty_reserved = reserved,
    qty_ordered = ordered_open + awaiting + draft_qty + received, expected_date = next_date
  WHERE id = p_line AND (delivery_state, qty_delivered, qty_reserved, qty_ordered, expected_date) IS DISTINCT FROM (st, delivered, reserved, ordered_open + awaiting + draft_qty + received, next_date);

  -- Kopf: abholbereit, sobald alles kommissioniert ist; erledigt, wenn alles ausgegeben ist
  UPDATE material_requests mr SET
    ready_for_pickup = x.all_ready AND x.any_ready,
    state = CASE WHEN mr.state = 'approved' AND x.all_delivered THEN 'done' ELSE mr.state END
  FROM (
    SELECT bool_and(delivery_state IN ('ready', 'delivered')) AS all_ready, bool_or(delivery_state = 'ready') AS any_ready,
           bool_and(delivery_state = 'delivered') AS all_delivered
    FROM material_request_lines WHERE request_id = l.request_id AND active
  ) x
  WHERE mr.id = l.request_id AND (mr.ready_for_pickup IS DISTINCT FROM (x.all_ready AND x.any_ready) OR (mr.state = 'approved' AND x.all_delivered));
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION material_line_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN PERFORM material_request_amount(OLD.request_id); END IF;
  IF TG_OP <> 'DELETE' THEN
    PERFORM material_request_amount(NEW.request_id);
    PERFORM material_line_refresh(NEW.id);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER material_line_changed AFTER INSERT OR DELETE OR UPDATE OF quantity, product_id, request_id, active ON material_request_lines
  FOR EACH ROW EXECUTE FUNCTION material_line_changed();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION material_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  st text;
  num text;
BEGIN
  SELECT state, coalesce(number, '#' || id) INTO st, num FROM material_requests
  WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.request_id ELSE NEW.request_id END;
  IF st = 'draft' OR (TG_OP = 'UPDATE' AND kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW),
      ARRAY['delivery_state', 'expected_date', 'qty_delivered', 'qty_reserved', 'qty_ordered', 'note', 'updated_at', 'updated_by'])) THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Die Anforderung % ist nicht mehr im Entwurf – Positionen sind gesperrt', num USING ERRCODE = 'KR409';
END $$;
--> statement-breakpoint
CREATE TRIGGER material_line_guard BEFORE INSERT OR UPDATE OR DELETE ON material_request_lines FOR EACH ROW EXECUTE FUNCTION material_line_guard();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION material_request_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state NOT IN ('draft', 'cancelled') THEN
      RAISE EXCEPTION 'Anforderung % ist schon angefordert – bitte abbrechen statt löschen', OLD.number USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.requested_by := coalesce(NEW.requested_by, NEW.created_by);
    IF NEW.source_location_id IS NULL THEN
      SELECT id INTO NEW.source_location_id FROM stock_locations WHERE kind = 'internal' AND active ORDER BY parent_id NULLS FIRST, id LIMIT 1;
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    IF NOT (OLD.state, NEW.state) IN (('draft', 'to_approve'), ('draft', 'approved'), ('to_approve', 'approved'), ('to_approve', 'draft'),
        ('approved', 'done'), ('draft', 'cancelled'), ('to_approve', 'cancelled'), ('approved', 'cancelled'), ('cancelled', 'draft')) THEN
      RAISE EXCEPTION 'Statuswechsel von % nach % ist nicht möglich', OLD.state, NEW.state USING ERRCODE = 'KR400';
    END IF;
    IF NEW.state = 'approved' THEN
      IF NOT EXISTS (SELECT 1 FROM material_request_lines WHERE request_id = NEW.id AND active) THEN
        RAISE EXCEPTION 'Die Anforderung hat keine Positionen' USING ERRCODE = 'KR400';
      END IF;
      IF kraken_check_approval(NEW.company_id, NEW.amount_estimated, NEW.updated_by, NEW.requested_by, 'Eine Materialanforderung') THEN
        NEW.approved_by := NEW.updated_by;
      ELSE
        NEW.approved_by := NULL;
      END IF;
      NEW.approved_at := now();
      NEW.reject_reason := NULL;
    END IF;
    IF NEW.state = 'cancelled' AND EXISTS (SELECT 1 FROM stock_moves m JOIN material_request_lines l ON l.id = m.request_line_id WHERE l.request_id = NEW.id AND m.state = 'done') THEN
      RAISE EXCEPTION 'Es wurde schon Material ausgegeben – Abbrechen nicht möglich' USING ERRCODE = 'KR400';
    END IF;
  ELSIF OLD.state NOT IN ('draft') AND NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW),
      ARRAY['ready_for_pickup', 'amount_estimated', 'needed_by', 'notes', 'active', 'reject_reason', 'updated_at', 'updated_by']) THEN
    RAISE EXCEPTION 'Anforderung % ist schon angefordert – nur Termin und Notizen sind änderbar', OLD.number USING ERRCODE = 'KR409';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER material_request_guard BEFORE INSERT OR UPDATE OR DELETE ON material_requests FOR EACH ROW EXECUTE FUNCTION material_request_guard();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION material_request_state_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  rl int;
BEGIN
  -- Abbrechen: offene Kommissionierungen verwerfen
  IF NEW.state = 'cancelled' THEN
    UPDATE stock_moves m SET state = 'cancelled' FROM material_request_lines l
    WHERE l.id = m.request_line_id AND l.request_id = NEW.id AND m.state = 'draft';
  END IF;
  FOR rl IN SELECT id FROM material_request_lines WHERE request_id = NEW.id LOOP
    PERFORM material_line_refresh(rl);
  END LOOP;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER material_request_state_changed AFTER UPDATE OF state, source_location_id ON material_requests FOR EACH ROW EXECUTE FUNCTION material_request_state_changed();
--> statement-breakpoint

-- Lagerbewegungen: Wareneingang an Bestellung, Kommissionierung/Ausgabe an Anforderung
CREATE OR REPLACE FUNCTION stock_move_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  rl int;
BEGIN
  IF NEW.purchase_line_id IS NOT NULL THEN
    PERFORM purchase_receipt_refresh((SELECT order_id FROM purchase_order_lines WHERE id = NEW.purchase_line_id));
  END IF;
  IF NEW.request_line_id IS NOT NULL THEN
    PERFORM material_line_refresh(NEW.request_line_id);
  END IF;
  -- neuer Bestand: offene Anforderungen für dieses Produkt neu bewerten (z. B. „im Lager verfügbar“)
  IF NEW.state = 'done' THEN
    FOR rl IN SELECT l.id FROM material_request_lines l JOIN material_requests r ON r.id = l.request_id
      WHERE l.product_id = NEW.product_id AND r.state = 'approved' AND l.delivery_state NOT IN ('delivered', 'cancelled') AND l.id IS DISTINCT FROM NEW.request_line_id LOOP
      PERFORM material_line_refresh(rl);
    END LOOP;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER stock_move_changed AFTER INSERT OR UPDATE OF state ON stock_moves FOR EACH ROW EXECUTE FUNCTION stock_move_changed();
--> statement-breakpoint

CREATE TRIGGER purchase_line_changed AFTER INSERT OR DELETE OR UPDATE OF quantity, unit_price, tax_rate, order_id, active, request_line_id, qty_received ON purchase_order_lines
  FOR EACH ROW EXECUTE FUNCTION purchase_line_changed();
--> statement-breakpoint

/* ───────────── Kabelstücke ───────────── */

CREATE OR REPLACE FUNCTION cable_product_refresh(p_product int) RETURNS void LANGUAGE sql AS $$
  UPDATE products SET pieces_length = coalesce((
    SELECT sum(remaining_length) FROM cable_pieces WHERE product_id = p_product AND state = 'available' AND active), 0)
  WHERE id = p_product
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION cable_piece_logic() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM products WHERE id = NEW.product_id AND track_pieces) THEN
      RAISE EXCEPTION 'Für dieses Produkt werden keine Kabelstücke geführt (Häkchen „Kabelstücke einzeln verfolgen“ am Produkt)' USING ERRCODE = 'KR400', HINT = 'productId';
    END IF;
    NEW.remaining_length := coalesce(NEW.remaining_length, NEW.original_length);
  END IF;
  IF NEW.remaining_length = 0 AND NEW.state = 'available' THEN NEW.state := 'used'; END IF;
  IF TG_OP = 'UPDATE' AND NEW.state = 'available' AND OLD.state <> 'available' AND NEW.remaining_length = 0 THEN
    RAISE EXCEPTION 'Ohne Restlänge kann das Stück nicht wieder verfügbar sein' USING ERRCODE = 'KR400';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.original_length <> OLD.original_length AND EXISTS (SELECT 1 FROM cable_cuts WHERE piece_id = NEW.id) THEN
    RAISE EXCEPTION 'Nach dem ersten Zuschnitt ist die Ursprungslänge fest' USING ERRCODE = 'KR409';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER cable_piece_logic BEFORE INSERT OR UPDATE ON cable_pieces FOR EACH ROW EXECUTE FUNCTION cable_piece_logic();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION cable_piece_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM cable_product_refresh(coalesce(NEW.product_id, OLD.product_id));
  IF TG_OP = 'UPDATE' AND NEW.product_id <> OLD.product_id THEN PERFORM cable_product_refresh(OLD.product_id); END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER cable_piece_changed AFTER INSERT OR UPDATE OR DELETE ON cable_pieces FOR EACH ROW EXECUTE FUNCTION cable_piece_changed();
--> statement-breakpoint

-- Zuschnitt: Restlänge sinkt, Verbrauch wird als Lagerbewegung gebucht; das Protokoll ist unveränderlich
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
    SELECT id INTO site FROM stock_locations WHERE kind = 'site' AND active ORDER BY id LIMIT 1;
    IF site IS NOT NULL THEN
      INSERT INTO stock_moves (reference, product_id, quantity, from_location_id, to_location_id, state, project_id, task_id, cable_piece_id, created_by, updated_by)
      VALUES ('Zuschnitt ' || p.number, p.product_id, NEW.length, p.location_id, site, 'done',
              coalesce(NEW.project_id, (SELECT project_id FROM tasks WHERE id = NEW.task_id)), NEW.task_id, p.id, NEW.created_by, NEW.created_by)
      RETURNING id INTO mv;
      NEW.move_id := mv;
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER cable_cut_logic BEFORE INSERT OR UPDATE OR DELETE ON cable_cuts FOR EACH ROW EXECUTE FUNCTION cable_cut_logic();
--> statement-breakpoint

/* ───────────── Ereignisse für Node-RED ───────────── */

CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON purchase_orders FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('purchase_order');
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON material_requests FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('material_request');
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON stock_moves FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('stock_move');
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON cable_pieces FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('cable_piece');
--> statement-breakpoint

/* ───────────── Rechte bestehender Standardrollen ergänzen (einmalig) ───────────── */

UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY[
  'material_request.read', 'material_request.create', 'material_request.write',
  'material_request_line.read', 'material_request_line.create', 'material_request_line.write',
  'purchase_order.read', 'purchase_order_line.read', 'stock_quant.read', 'stock_location.read', 'cable_piece.read', 'product.read', 'uom.read']) ORDER BY 1)
WHERE name = 'Disposition';
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY[
  'material_request.read', 'material_request.create', 'material_request.write',
  'material_request_line.read', 'material_request_line.create', 'material_request_line.write',
  'cable_piece.read', 'cable_piece.write', 'cable_cut.read', 'stock_quant.read', 'stock_location.read']) ORDER BY 1)
WHERE name = 'Monteur';
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY[
  'purchase_order.read', 'purchase_order_line.read', 'material_request.read', 'material_request_line.read',
  'stock_move.read', 'stock_quant.read', 'stock_location.read', 'cable_piece.read']) ORDER BY 1)
WHERE name = 'Prozesse (Node-RED)';
