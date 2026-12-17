/* Meldebestände (Nachbestellen).
   - stock_reorder_rules  je Produkt und Lagerort (Lager oder Fahrzeug, samt Regalen und Fächern) ein Meldebestand und ein
                          Höchstbestand, optional „bestellen in Vielfachen von“, ein bevorzugter Lieferant oder ein Lager,
                          aus dem nachgefüllt wird (Fahrzeuge: Materialanforderung statt Bestellung)
   - erwarteter Bestand = Bestand − schon kommissioniert/geplant hinaus + offene Bestellungen an diesen Ort
                          (ohne die für Materialanforderungen) + geplante Bewegungen herein + laufende Nachfüllungen
   - erreicht oder unterschreitet er den Meldebestand, ist bis zum Höchstbestand nachzubestellen
   Die Datenbank hält die Zahlen aktuell (Trigger an Bestand, Bewegungen, Bestellungen und Anforderungen). Vorschläge,
   Lieferant und Preis: stock/replenish.ts. */

CREATE TABLE stock_reorder_rules (
  id serial PRIMARY KEY,
  product_id integer NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  location_id integer NOT NULL REFERENCES stock_locations(id),
  min_qty numeric(14,3) NOT NULL DEFAULT 0,
  max_qty numeric(14,3) NOT NULL,
  multiple numeric(14,3),
  supplier_id integer REFERENCES partners(id),
  source_location_id integer REFERENCES stock_locations(id),
  notes text,
  display_name text,
  qty_on_hand numeric(14,3) NOT NULL DEFAULT 0,
  qty_reserved numeric(14,3) NOT NULL DEFAULT 0,
  qty_incoming numeric(14,3) NOT NULL DEFAULT 0,
  qty_forecast numeric(14,3) NOT NULL DEFAULT 0,
  triggered boolean NOT NULL DEFAULT false,
  qty_to_order numeric(14,3) NOT NULL DEFAULT 0,
  notified_on date,
  refreshed_at timestamptz,
  company_id integer REFERENCES companies(id),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT stock_reorder_rules_qty_ck CHECK (min_qty >= 0 AND max_qty > min_qty AND (multiple IS NULL OR multiple > 0)),
  CONSTRAINT stock_reorder_rules_source_ck CHECK (source_location_id IS NULL OR source_location_id <> location_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX stock_reorder_rules_unique_idx ON stock_reorder_rules (product_id, location_id) WHERE active;
--> statement-breakpoint
CREATE INDEX stock_reorder_rules_product_idx ON stock_reorder_rules (product_id);
--> statement-breakpoint
CREATE INDEX stock_reorder_rules_location_idx ON stock_reorder_rules (location_id);
--> statement-breakpoint
CREATE INDEX stock_reorder_rules_supplier_idx ON stock_reorder_rules (supplier_id);
--> statement-breakpoint
CREATE INDEX stock_reorder_rules_source_idx ON stock_reorder_rules (source_location_id);
--> statement-breakpoint
CREATE INDEX stock_reorder_rules_company_idx ON stock_reorder_rules (company_id);
--> statement-breakpoint
CREATE INDEX stock_reorder_rules_triggered_idx ON stock_reorder_rules (company_id) WHERE active AND triggered;
--> statement-breakpoint

-- woraus eine Bestell- bzw. Anforderungsposition entstanden ist (Löschen der Regel: archivieren statt löschen)
ALTER TABLE purchase_order_lines ADD COLUMN reorder_rule_id integer REFERENCES stock_reorder_rules(id);
--> statement-breakpoint
CREATE INDEX purchase_order_lines_reorder_rule_idx ON purchase_order_lines (reorder_rule_id);
--> statement-breakpoint
ALTER TABLE material_request_lines ADD COLUMN reorder_rule_id integer REFERENCES stock_reorder_rules(id);
--> statement-breakpoint
CREATE INDEX material_request_lines_reorder_rule_idx ON material_request_lines (reorder_rule_id);
--> statement-breakpoint

/* Prüfen und rechnen: bei jedem Speichern (auch dem „Anstoßen“ durch reorder_touch) */
CREATE OR REPLACE FUNCTION stock_reorder_rule_logic() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  p products;
  loc stock_locations;
  src stock_locations;
  v_tree int[];
  v_on_hand numeric;
  v_out numeric;
  v_in numeric;
  v_po numeric;
  v_req numeric;
  v_need numeric;
BEGIN
  SELECT * INTO loc FROM stock_locations WHERE id = NEW.location_id;
  IF TG_OP = 'INSERT' OR (NEW.product_id, NEW.location_id, NEW.source_location_id, NEW.min_qty, NEW.max_qty, NEW.multiple, NEW.active)
      IS DISTINCT FROM (OLD.product_id, OLD.location_id, OLD.source_location_id, OLD.min_qty, OLD.max_qty, OLD.multiple, OLD.active) THEN
    SELECT * INTO p FROM products WHERE id = NEW.product_id;
    IF p.type <> 'storable' THEN
      RAISE EXCEPTION 'Meldebestände gibt es nur für Lagerprodukte (% ist kein Lagerprodukt)', p.name USING ERRCODE = 'KR400', HINT = 'productId';
    END IF;
    IF loc.kind NOT IN ('internal', 'vehicle') THEN
      RAISE EXCEPTION 'Ein Meldebestand gilt für ein Lager oder ein Fahrzeug' USING ERRCODE = 'KR400', HINT = 'locationId';
    END IF;
    IF NEW.max_qty <= NEW.min_qty THEN
      RAISE EXCEPTION 'Der Höchstbestand muss über dem Meldebestand liegen' USING ERRCODE = 'KR400', HINT = 'maxQty';
    END IF;
    IF NEW.source_location_id IS NOT NULL THEN
      SELECT * INTO src FROM stock_locations WHERE id = NEW.source_location_id;
      IF src.kind <> 'internal' THEN
        RAISE EXCEPTION 'Nachgefüllt wird aus einem Lager' USING ERRCODE = 'KR400', HINT = 'sourceLocationId';
      END IF;
      IF NEW.source_location_id IN (SELECT stock_location_tree(NEW.location_id)) OR NEW.location_id IN (SELECT stock_location_tree(NEW.source_location_id)) THEN
        RAISE EXCEPTION 'Das Lager zum Nachfüllen darf nicht der Lagerort selbst sein und ihn nicht enthalten' USING ERRCODE = 'KR400', HINT = 'sourceLocationId';
      END IF;
    END IF;
    IF NEW.active AND EXISTS (SELECT 1 FROM stock_reorder_rules r WHERE r.product_id = NEW.product_id AND r.location_id = NEW.location_id AND r.active AND r.id <> NEW.id) THEN
      RAISE EXCEPTION 'Für % in % gibt es schon einen Meldebestand', p.name, coalesce(loc.complete_name, loc.name) USING ERRCODE = 'KR409', HINT = 'productId';
    END IF;
  END IF;
  NEW.company_id := loc.company_id;
  NEW.display_name := (SELECT name FROM products WHERE id = NEW.product_id) || ' – ' || coalesce(loc.complete_name, loc.name);

  v_tree := ARRAY(SELECT stock_location_tree(NEW.location_id));
  SELECT coalesce(sum(q.quantity), 0) INTO v_on_hand FROM stock_quants q WHERE q.product_id = NEW.product_id AND q.location_id = ANY (v_tree);
  -- kommissioniert bzw. geplant hinaus (noch nicht gebucht)
  SELECT coalesce(sum(m.quantity), 0) INTO v_out FROM stock_moves m
    WHERE m.product_id = NEW.product_id AND m.state = 'draft' AND m.from_location_id = ANY (v_tree) AND NOT m.to_location_id = ANY (v_tree);
  -- geplant herein, ohne Anforderungen (Material für einen Auftrag füllt kein Lager auf; Nachfüllungen zählen unten)
  SELECT coalesce(sum(m.quantity), 0) INTO v_in FROM stock_moves m
    WHERE m.product_id = NEW.product_id AND m.state = 'draft' AND m.to_location_id = ANY (v_tree) AND NOT m.from_location_id = ANY (v_tree)
      AND m.request_line_id IS NULL;
  -- offene Bestellungen an diesen Ort (Entwurf bis bestellt); die für eine Materialanforderung sind schon verplant
  SELECT coalesce(sum(greatest(pl.quantity - pl.qty_received, 0)), 0) INTO v_po
    FROM purchase_order_lines pl JOIN purchase_orders o ON o.id = pl.order_id
    WHERE pl.product_id = NEW.product_id AND pl.active AND o.active AND o.state IN ('draft', 'to_approve', 'approved', 'sent')
      AND pl.request_line_id IS NULL AND o.location_id = ANY (v_tree);
  -- laufende Nachfüllungen aus diesem Meldebestand (noch nicht ausgegeben)
  SELECT coalesce(sum(greatest(ml.quantity - ml.qty_delivered, 0)), 0) INTO v_req
    FROM material_request_lines ml JOIN material_requests mr ON mr.id = ml.request_id
    WHERE ml.reorder_rule_id = NEW.id AND ml.active AND mr.active AND mr.state IN ('draft', 'to_approve', 'approved');

  NEW.qty_on_hand := v_on_hand;
  NEW.qty_reserved := v_out;
  NEW.qty_incoming := v_in + v_po + v_req;
  NEW.qty_forecast := v_on_hand - v_out + v_in + v_po + v_req;
  NEW.triggered := NEW.active AND NEW.qty_forecast <= NEW.min_qty;
  IF NEW.triggered THEN
    v_need := NEW.max_qty - NEW.qty_forecast;
    NEW.qty_to_order := CASE WHEN NEW.multiple IS NOT NULL THEN ceil(v_need / NEW.multiple) * NEW.multiple ELSE v_need END;
  ELSE
    NEW.qty_to_order := 0;
    NEW.notified_on := NULL;
  END IF;
  NEW.refreshed_at := now();
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER stock_reorder_rule_logic BEFORE INSERT OR UPDATE ON stock_reorder_rules FOR EACH ROW EXECUTE FUNCTION stock_reorder_rule_logic();
--> statement-breakpoint

-- Meldebestände eines Produkts neu rechnen (der Trigger oben rechnet)
CREATE OR REPLACE FUNCTION reorder_touch(p_product int) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_product IS NULL OR NOT EXISTS (SELECT 1 FROM stock_reorder_rules WHERE product_id = p_product AND active) THEN RETURN; END IF;
  UPDATE stock_reorder_rules SET refreshed_at = now() WHERE product_id = p_product AND active;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION reorder_refresh_all() RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  n int;
BEGIN
  UPDATE stock_reorder_rules SET refreshed_at = now() WHERE active;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
--> statement-breakpoint

/* Anstoßen, wenn sich etwas ändert, das in den erwarteten Bestand eingeht */
CREATE OR REPLACE FUNCTION reorder_quant_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM reorder_touch(CASE WHEN TG_OP = 'DELETE' THEN OLD.product_id ELSE NEW.product_id END);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER reorder_quant_changed AFTER INSERT OR UPDATE OR DELETE ON stock_quants FOR EACH ROW EXECUTE FUNCTION reorder_quant_changed();
--> statement-breakpoint

-- geplante Bewegungen (gebuchte ändern den Bestand, das stößt oben an)
CREATE OR REPLACE FUNCTION reorder_move_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'DELETE' AND (NEW.state = 'draft' OR (TG_OP = 'UPDATE' AND OLD.state = 'draft')) THEN
    PERFORM reorder_touch(NEW.product_id);
  END IF;
  IF TG_OP <> 'INSERT' AND OLD.state = 'draft' AND (TG_OP = 'DELETE' OR OLD.product_id <> NEW.product_id) THEN
    PERFORM reorder_touch(OLD.product_id);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER reorder_move_changed AFTER INSERT OR UPDATE OR DELETE ON stock_moves FOR EACH ROW EXECUTE FUNCTION reorder_move_changed();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION reorder_purchase_line_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'DELETE' THEN PERFORM reorder_touch(NEW.product_id); END IF;
  IF TG_OP = 'DELETE' OR OLD.product_id IS DISTINCT FROM NEW.product_id THEN PERFORM reorder_touch(OLD.product_id); END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER reorder_purchase_line_changed AFTER INSERT OR DELETE OR UPDATE OF product_id, quantity, qty_received, request_line_id, active
  ON purchase_order_lines FOR EACH ROW EXECUTE FUNCTION reorder_purchase_line_changed();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION reorder_purchase_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v int;
BEGIN
  FOR v IN SELECT DISTINCT product_id FROM purchase_order_lines WHERE order_id = NEW.id AND product_id IS NOT NULL LOOP
    PERFORM reorder_touch(v);
  END LOOP;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER reorder_purchase_changed AFTER UPDATE OF state, location_id, active ON purchase_orders FOR EACH ROW
  WHEN ((OLD.state, OLD.location_id, OLD.active) IS DISTINCT FROM (NEW.state, NEW.location_id, NEW.active)) EXECUTE FUNCTION reorder_purchase_changed();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION reorder_request_line_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'DELETE' AND NEW.reorder_rule_id IS NOT NULL THEN PERFORM reorder_touch(NEW.product_id); END IF;
  IF TG_OP <> 'INSERT' AND OLD.reorder_rule_id IS NOT NULL AND (TG_OP = 'DELETE' OR OLD.product_id <> NEW.product_id OR NEW.reorder_rule_id IS NULL) THEN
    PERFORM reorder_touch(OLD.product_id);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER reorder_request_line_changed AFTER INSERT OR DELETE OR UPDATE OF product_id, quantity, qty_delivered, reorder_rule_id, active
  ON material_request_lines FOR EACH ROW EXECUTE FUNCTION reorder_request_line_changed();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION reorder_request_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v int;
BEGIN
  FOR v IN SELECT DISTINCT product_id FROM material_request_lines WHERE request_id = NEW.id AND reorder_rule_id IS NOT NULL LOOP
    PERFORM reorder_touch(v);
  END LOOP;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER reorder_request_changed AFTER UPDATE OF state, active ON material_requests FOR EACH ROW
  WHEN ((OLD.state, OLD.active) IS DISTINCT FROM (NEW.state, NEW.active)) EXECUTE FUNCTION reorder_request_changed();
--> statement-breakpoint

-- Lagerplätze umgehängt: die Bäume der Lager ändern sich
CREATE OR REPLACE FUNCTION reorder_location_moved() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM reorder_refresh_all();
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER reorder_location_moved AFTER UPDATE OF parent_id ON stock_locations FOR EACH ROW
  WHEN (OLD.parent_id IS DISTINCT FROM NEW.parent_id) EXECUTE FUNCTION reorder_location_moved();
--> statement-breakpoint

-- Produkt oder Lagerort umbenannt: Bezeichnung der Meldebestände nachziehen
CREATE OR REPLACE FUNCTION reorder_renamed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'products' THEN
    UPDATE stock_reorder_rules SET refreshed_at = now() WHERE product_id = NEW.id;
  ELSE
    UPDATE stock_reorder_rules SET refreshed_at = now() WHERE location_id = NEW.id;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER reorder_product_renamed AFTER UPDATE OF name ON products FOR EACH ROW
  WHEN (OLD.name IS DISTINCT FROM NEW.name) EXECUTE FUNCTION reorder_renamed();
--> statement-breakpoint
CREATE TRIGGER reorder_location_renamed AFTER UPDATE OF name, complete_name ON stock_locations FOR EACH ROW
  WHEN ((OLD.name, OLD.complete_name) IS DISTINCT FROM (NEW.name, NEW.complete_name)) EXECUTE FUNCTION reorder_renamed();
--> statement-breakpoint

/* Erinnerung: neu erreichte Meldebestände je Unternehmen in einer Nachricht (je Regel einmal, bis sie wieder aufgefüllt ist) */
CREATE OR REPLACE FUNCTION reorder_notify() RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  c record;
  n int := 0;
BEGIN
  FOR c IN
    SELECT r.company_id, count(*) AS cnt, array_agg(r.id) AS ids,
           string_agg(p.name || ' (' || coalesce(l.complete_name, l.name) || ')', ', ' ORDER BY p.name) FILTER (WHERE r.rn <= 5) AS names
    FROM (SELECT x.*, row_number() OVER (PARTITION BY x.company_id ORDER BY x.id) AS rn
          FROM stock_reorder_rules x WHERE x.active AND x.triggered AND x.notified_on IS NULL) r
    JOIN products p ON p.id = r.product_id
    JOIN stock_locations l ON l.id = r.location_id
    GROUP BY r.company_id
  LOOP
    PERFORM kraken_notify(kraken_users_with('stock_reorder_rule.write', c.company_id),
      'Meldebestand erreicht: ' || c.cnt || ' Artikel',
      c.names || CASE WHEN c.cnt > 5 THEN ' und ' || (c.cnt - 5) || ' weitere' ELSE '' END || '. Unter „Nachbestellen“ bestellen bzw. nachfüllen.',
      '/lager/nachbestellen', 'stock', NULL, NULL);
    UPDATE stock_reorder_rules SET notified_on = kraken_local_day(now()) WHERE id = ANY (c.ids);
    n := n + c.cnt;
  END LOOP;
  RETURN n;
END $$;
--> statement-breakpoint

-- Rechte in den vorhandenen Rollen (neue Installationen: db/seed.ts)
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY[
    'stock_reorder_rule.read', 'stock_reorder_rule.write', 'stock_reorder_rule.create', 'stock_reorder_rule.delete']) ORDER BY 1)
  WHERE name IN ('Einkauf', 'Lager');
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['stock_reorder_rule.read']) ORDER BY 1)
  WHERE name IN ('Disposition', 'Prozesse (Node-RED)');
