-- Lagerplätze (Lager › Regal › Fach), Etiketten-Barcodes, Bestand je Lager inkl. Unterplätzen, Inventur.

ALTER TABLE "stock_inventories" ADD CONSTRAINT "stock_inventories_state_ck" CHECK ("state" IN ('draft', 'counting', 'done', 'cancelled'));
--> statement-breakpoint
ALTER TABLE "stock_inventory_lines" ADD CONSTRAINT "stock_inventory_lines_qty_ck" CHECK ("counted_qty" IS NULL OR "counted_qty" >= 0);
--> statement-breakpoint

-- Lagerort mit allen Unterplätzen
CREATE OR REPLACE FUNCTION stock_location_tree(p_location int) RETURNS SETOF int LANGUAGE sql STABLE AS $$
  WITH RECURSIVE t(id) AS (
    SELECT p_location
    UNION ALL
    SELECT l.id FROM stock_locations l JOIN t ON l.parent_id = t.id
  )
  SELECT id FROM t
$$;
--> statement-breakpoint

-- oberster Lagerort (das Lager, zu dem ein Fach gehört)
CREATE OR REPLACE FUNCTION stock_location_root(p_location int) RETURNS int LANGUAGE sql STABLE AS $$
  WITH RECURSIVE up(id, parent_id, depth) AS (
    SELECT id, parent_id, 0 FROM stock_locations WHERE id = p_location
    UNION ALL
    SELECT l.id, l.parent_id, up.depth + 1 FROM stock_locations l JOIN up ON l.id = up.parent_id WHERE up.depth < 20
  )
  SELECT id FROM up ORDER BY depth DESC LIMIT 1
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION stock_location_logic() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  p stock_locations;
BEGIN
  IF NEW.parent_id IS NOT NULL THEN
    IF TG_OP = 'UPDATE' AND NEW.parent_id IN (SELECT stock_location_tree(NEW.id)) THEN
      RAISE EXCEPTION 'Ein Lagerort kann nicht in sich selbst oder einem seiner Plätze liegen' USING ERRCODE = 'KR400', HINT = 'parentId';
    END IF;
    SELECT * INTO p FROM stock_locations WHERE id = NEW.parent_id;
    IF p.kind <> NEW.kind THEN
      RAISE EXCEPTION 'Ein Platz hat dieselbe Art wie sein übergeordneter Lagerort (%)', p.kind USING ERRCODE = 'KR400', HINT = 'kind';
    END IF;
    IF NEW.company_id IS NULL THEN NEW.company_id := p.company_id; END IF;
    IF p.company_id IS NOT NULL AND NEW.company_id <> p.company_id THEN
      RAISE EXCEPTION 'Der Platz gehört zu einem anderen Unternehmen als sein Lager' USING ERRCODE = 'KR400', HINT = 'companyId';
    END IF;
    NEW.complete_name := coalesce(p.complete_name, p.name) || ' / ' || NEW.name;
  ELSE
    NEW.complete_name := NEW.name;
  END IF;
  NEW.barcode := coalesce(nullif(btrim(NEW.barcode), ''), 'LP-' || lpad(NEW.id::text, 5, '0'));
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER stock_location_logic BEFORE INSERT OR UPDATE ON stock_locations FOR EACH ROW EXECUTE FUNCTION stock_location_logic();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION stock_location_children() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Pfad der Unterplätze nachziehen (deren Trigger rechnet weiter nach unten)
  UPDATE stock_locations SET complete_name = NULL WHERE parent_id = NEW.id;
  IF NEW.parent_id IS DISTINCT FROM OLD.parent_id THEN
    UPDATE stock_quants SET warehouse_id = stock_location_root(location_id) WHERE location_id IN (SELECT stock_location_tree(NEW.id));
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER stock_location_children AFTER UPDATE ON stock_locations FOR EACH ROW
  WHEN (OLD.complete_name IS DISTINCT FROM NEW.complete_name OR OLD.parent_id IS DISTINCT FROM NEW.parent_id) EXECUTE FUNCTION stock_location_children();
--> statement-breakpoint
-- vorhandene Lagerorte: Pfad und Barcode setzen (der Trigger rechnet beides)
UPDATE stock_locations SET name = name;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION stock_apply(p_product int, p_location int, p_delta numeric) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  new_qty numeric;
  pname text;
  lname text;
BEGIN
  IF NOT stock_tracked(p_location) THEN RETURN; END IF;
  INSERT INTO stock_quants (product_id, location_id, quantity, company_id, warehouse_id)
  VALUES (p_product, p_location, p_delta, (SELECT company_id FROM stock_locations WHERE id = p_location), stock_location_root(p_location))
  ON CONFLICT (product_id, location_id) DO UPDATE SET quantity = stock_quants.quantity + p_delta, updated_at = now()
  RETURNING quantity INTO new_qty;
  IF new_qty < 0 THEN
    SELECT name INTO pname FROM products WHERE id = p_product;
    SELECT name INTO lname FROM stock_locations WHERE id = p_location;
    RAISE EXCEPTION 'Nicht genug Bestand: % in % – verfügbar %', pname, lname, trim_scale(new_qty - p_delta) USING ERRCODE = 'KR400', HINT = 'quantity';
  END IF;
END $$;
--> statement-breakpoint
UPDATE stock_quants SET warehouse_id = stock_location_root(location_id);
--> statement-breakpoint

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
  -- frei = Bestand im Quelllager inkl. Regale und Fächer minus schon kommissionierte (geplante) Bewegungen
  SELECT coalesce((SELECT sum(q.quantity) FROM stock_quants q WHERE q.product_id = l.product_id AND q.location_id IN (SELECT stock_location_tree(r.source_location_id))), 0)
       - coalesce((SELECT sum(m.quantity) FROM stock_moves m WHERE m.product_id = l.product_id AND m.state = 'draft' AND m.from_location_id IN (SELECT stock_location_tree(r.source_location_id))), 0)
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

/* ───────────── Inventur ───────────── */

CREATE OR REPLACE FUNCTION stock_inventory_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state = 'done' THEN
      RAISE EXCEPTION 'Abgeschlossene Inventuren bleiben erhalten' USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.state IN ('done', 'cancelled') AND NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['notes', 'active', 'updated_at', 'updated_by']) THEN
    RAISE EXCEPTION 'Die Inventur % ist abgeschlossen', OLD.number USING ERRCODE = 'KR409';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.state <> 'draft' AND NEW.location_id <> OLD.location_id THEN
    RAISE EXCEPTION 'Der Lagerort ist nach dem Start der Zählung fest' USING ERRCODE = 'KR409';
  END IF;
  NEW.company_id := coalesce(NEW.company_id, (SELECT company_id FROM stock_locations WHERE id = NEW.location_id));
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER stock_inventory_guard BEFORE INSERT OR UPDATE OR DELETE ON stock_inventories FOR EACH ROW EXECUTE FUNCTION stock_inventory_guard();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION stock_inventory_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  inv stock_inventories;
BEGIN
  SELECT * INTO inv FROM stock_inventories WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.inventory_id ELSE NEW.inventory_id END;
  IF inv.state <> 'counting' THEN
    RAISE EXCEPTION 'Gezählt wird nur in einer laufenden Inventur (%)', inv.number USING ERRCODE = 'KR409';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF NEW.location_id NOT IN (SELECT stock_location_tree(inv.location_id)) THEN
    RAISE EXCEPTION 'Dieser Platz gehört nicht zum Inventurbereich' USING ERRCODE = 'KR400', HINT = 'locationId';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.expected_qty := coalesce((SELECT quantity FROM stock_quants WHERE product_id = NEW.product_id AND location_id = NEW.location_id), 0);
  ELSIF NEW.expected_qty <> OLD.expected_qty THEN
    RAISE EXCEPTION 'Der Buchbestand der Zählliste ist fest' USING ERRCODE = 'KR409';
  END IF;
  IF NEW.counted_qty IS DISTINCT FROM (CASE WHEN TG_OP = 'UPDATE' THEN OLD.counted_qty END) THEN
    NEW.counted_at := now();
    NEW.counted_by := NEW.updated_by;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER stock_inventory_line_guard BEFORE INSERT OR UPDATE OR DELETE ON stock_inventory_lines FOR EACH ROW EXECUTE FUNCTION stock_inventory_line_guard();
--> statement-breakpoint

-- Zählliste: alle Bestände im Bereich (Lager mit Regalen und Fächern)
CREATE OR REPLACE FUNCTION stock_inventory_start(p_inventory int, p_user int) RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  inv stock_inventories;
  n int;
BEGIN
  SELECT * INTO inv FROM stock_inventories WHERE id = p_inventory FOR UPDATE;
  IF inv.state <> 'draft' THEN
    RAISE EXCEPTION 'Die Zählung läuft schon oder ist beendet' USING ERRCODE = 'KR400';
  END IF;
  UPDATE stock_inventories SET state = 'counting', updated_by = p_user, updated_at = now() WHERE id = p_inventory;
  INSERT INTO stock_inventory_lines (inventory_id, location_id, product_id, created_by, updated_by)
  SELECT p_inventory, q.location_id, q.product_id, p_user, p_user
  FROM stock_quants q
  WHERE q.location_id IN (SELECT stock_location_tree(inv.location_id)) AND q.quantity <> 0
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
--> statement-breakpoint

-- Abschließen: Differenz zum aktuellen Bestand als Bewegung gegen „Inventurdifferenz“ buchen
CREATE OR REPLACE FUNCTION stock_inventory_apply(p_inventory int, p_user int, p_zero_uncounted boolean) RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  inv stock_inventories;
  diff_loc int;
  l record;
  cur numeric;
  target numeric;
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
  FOR l IN SELECT * FROM stock_inventory_lines WHERE inventory_id = p_inventory ORDER BY id LOOP
    IF l.counted_qty IS NULL AND NOT p_zero_uncounted THEN CONTINUE; END IF;
    target := coalesce(l.counted_qty, 0);
    SELECT coalesce(quantity, 0) INTO cur FROM stock_quants WHERE product_id = l.product_id AND location_id = l.location_id;
    cur := coalesce(cur, 0);
    IF target > cur THEN
      INSERT INTO stock_moves (reference, product_id, quantity, from_location_id, to_location_id, state, created_by, updated_by)
      VALUES (inv.number, l.product_id, target - cur, diff_loc, l.location_id, 'done', p_user, p_user);
      n := n + 1;
    ELSIF target < cur THEN
      INSERT INTO stock_moves (reference, product_id, quantity, from_location_id, to_location_id, state, created_by, updated_by)
      VALUES (inv.number, l.product_id, cur - target, l.location_id, diff_loc, 'done', p_user, p_user);
      n := n + 1;
    END IF;
  END LOOP;
  UPDATE stock_inventories SET state = 'done', done_at = now(), updated_by = p_user, updated_at = now() WHERE id = p_inventory;
  RETURN n;
END $$;
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON stock_inventories FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('stock_inventory');
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY[
  'stock_inventory.read', 'stock_inventory.create', 'stock_inventory.write', 'stock_inventory_line.read', 'stock_inventory_line.create', 'stock_inventory_line.write']) ORDER BY 1)
WHERE name = 'Lager';
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['stock_inventory.read']) ORDER BY 1)
WHERE name = 'Prozesse (Node-RED)';
--> statement-breakpoint
-- Scannen: Monteure buchen Entnahmen aus dem Fahrzeug und Umlagerungen selbst
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['stock_move.read', 'stock_move.create', 'stock_move.write', 'stock_quant.read', 'stock_location.read', 'product.read']) ORDER BY 1)
WHERE name = 'Monteur';
