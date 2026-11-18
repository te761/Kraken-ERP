/* Inventur (Issue #19): Der Abschluss bucht die Differenz zum Buchbestand ZUM ZÄHLZEITPUNKT, nicht zum Bestand beim
   Abschluss. Bewegungen zwischen Zählen und Abschluss (Wareneingang, Entnahmen) bleiben dadurch erhalten.
   Der Buchbestand (expected_qty) wird beim Anlegen der Zeile und bei jeder Änderung der Zählmenge auf den dann gültigen
   Bestand gesetzt; für nicht gezählte Zeilen bleibt er der Stand der Zählliste. */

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
  ELSIF NEW.counted_qty IS DISTINCT FROM OLD.counted_qty THEN
    -- gezählt wird jetzt: der Buchbestand dieses Augenblicks ist die Vergleichsgröße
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
  FOR l IN SELECT * FROM stock_inventory_lines WHERE inventory_id = p_inventory ORDER BY id LOOP
    IF l.counted_qty IS NULL AND NOT p_zero_uncounted THEN CONTINUE; END IF;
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
