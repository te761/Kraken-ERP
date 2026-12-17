/* Angebotskalkulation (Zuschlagskalkulation mit vorbestimmten Zuschlägen): je Angebotsposition die Einzelkosten der
   Teilleistung (Lohn in Stunden, Stoffe, Geräte, Sonstiges/Nachunternehmer) je Einheit, darauf die Zuschläge des
   Kalkulationsschemas (Baustellengemeinkosten, Allgemeine Geschäftskosten, Wagnis und Gewinn) → kalkulierter Einheitspreis.
   - calc_schemes          Kalkulationsschema: Mittellohn je Stunde, Zuschläge je Kostenart (eines je Unternehmen als Vorgabe)
   - calc_items            Kalkulationsansätze einer Angebotsposition: Art, Produkt, Menge bzw. Stunden je Einheit, Kosten
   - sale_order_lines.calc_*   je Einheit: Zeitansatz, Einzelkosten, Lohn/Stoffe/Geräte/Sonstiges einschl. Zuschlägen, Preis
   - sale_orders.calc_*    Schema, festgehaltene Sätze (calc_rates), Stunden, Einzelkosten, kalkulierte Summe, Deckungsbeitrag
   - products.calc_hours   Zeitansatz je Einheit: neue Angebotspositionen bekommen daraus und aus dem Einkaufspreis ihre Ansätze
   Mit der Beauftragung wird die Kalkulation festgeschrieben (Urkalkulation, Grundlage für Nachtragspreise). */

CREATE TABLE calc_schemes (
  id serial PRIMARY KEY,
  name varchar(100) NOT NULL,
  is_default boolean NOT NULL DEFAULT false,
  wage_rate numeric(10, 2),
  labor_site numeric(6, 2) NOT NULL DEFAULT 0,
  labor_overhead numeric(6, 2) NOT NULL DEFAULT 0,
  labor_profit numeric(6, 2) NOT NULL DEFAULT 0,
  material_site numeric(6, 2) NOT NULL DEFAULT 0,
  material_overhead numeric(6, 2) NOT NULL DEFAULT 0,
  material_profit numeric(6, 2) NOT NULL DEFAULT 0,
  equipment_site numeric(6, 2) NOT NULL DEFAULT 0,
  equipment_overhead numeric(6, 2) NOT NULL DEFAULT 0,
  equipment_profit numeric(6, 2) NOT NULL DEFAULT 0,
  other_site numeric(6, 2) NOT NULL DEFAULT 0,
  other_overhead numeric(6, 2) NOT NULL DEFAULT 0,
  other_profit numeric(6, 2) NOT NULL DEFAULT 0,
  labor_surcharge numeric(7, 2) GENERATED ALWAYS AS (labor_site + labor_overhead + labor_profit) STORED,
  material_surcharge numeric(7, 2) GENERATED ALWAYS AS (material_site + material_overhead + material_profit) STORED,
  equipment_surcharge numeric(7, 2) GENERATED ALWAYS AS (equipment_site + equipment_overhead + equipment_profit) STORED,
  other_surcharge numeric(7, 2) GENERATED ALWAYS AS (other_site + other_overhead + other_profit) STORED,
  notes text,
  company_id integer REFERENCES companies(id),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT calc_schemes_wage_ck CHECK (wage_rate IS NULL OR wage_rate > 0),
  CONSTRAINT calc_schemes_rates_ck CHECK (
    least(labor_site, labor_overhead, labor_profit, material_site, material_overhead, material_profit,
          equipment_site, equipment_overhead, equipment_profit, other_site, other_overhead, other_profit) >= 0
    AND greatest(labor_site, labor_overhead, labor_profit, material_site, material_overhead, material_profit,
                 equipment_site, equipment_overhead, equipment_profit, other_site, other_overhead, other_profit) <= 500)
);
--> statement-breakpoint
CREATE INDEX calc_schemes_company_idx ON calc_schemes (company_id);
--> statement-breakpoint
CREATE UNIQUE INDEX calc_schemes_default_uq ON calc_schemes (coalesce(company_id, 0)) WHERE is_default AND active;
--> statement-breakpoint

ALTER TABLE products ADD COLUMN calc_hours numeric(10, 4);
--> statement-breakpoint
ALTER TABLE products ADD CONSTRAINT products_calc_hours_ck CHECK (calc_hours IS NULL OR calc_hours >= 0);
--> statement-breakpoint

ALTER TABLE sale_orders ADD COLUMN calc_scheme_id integer REFERENCES calc_schemes(id);
--> statement-breakpoint
ALTER TABLE sale_orders ADD COLUMN calc_rates jsonb;
--> statement-breakpoint
ALTER TABLE sale_orders ADD COLUMN calc_hours numeric(14, 2) NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE sale_orders ADD COLUMN calc_cost numeric(14, 2) NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE sale_orders ADD COLUMN calc_amount numeric(14, 2) NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE sale_orders ADD COLUMN calc_lines integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE sale_orders ADD COLUMN calc_missing integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE sale_orders ADD COLUMN calc_margin numeric(14, 2) GENERATED ALWAYS AS (amount_untaxed - calc_cost) STORED;
--> statement-breakpoint
ALTER TABLE sale_orders ADD COLUMN calc_margin_percent numeric(7, 1)
  GENERATED ALWAYS AS (CASE WHEN amount_untaxed <> 0 THEN round((amount_untaxed - calc_cost) / amount_untaxed * 100, 1) END) STORED;
--> statement-breakpoint
CREATE INDEX sale_orders_calc_scheme_idx ON sale_orders (calc_scheme_id);
--> statement-breakpoint

ALTER TABLE sale_order_lines ADD COLUMN calc_hours numeric(12, 4);
--> statement-breakpoint
ALTER TABLE sale_order_lines ADD COLUMN calc_cost numeric(14, 4);
--> statement-breakpoint
ALTER TABLE sale_order_lines ADD COLUMN calc_labor numeric(14, 4);
--> statement-breakpoint
ALTER TABLE sale_order_lines ADD COLUMN calc_material numeric(14, 4);
--> statement-breakpoint
ALTER TABLE sale_order_lines ADD COLUMN calc_equipment numeric(14, 4);
--> statement-breakpoint
ALTER TABLE sale_order_lines ADD COLUMN calc_other numeric(14, 4);
--> statement-breakpoint
ALTER TABLE sale_order_lines ADD COLUMN calc_price numeric(14, 2);
--> statement-breakpoint

CREATE TABLE calc_items (
  id serial PRIMARY KEY,
  line_id integer NOT NULL REFERENCES sale_order_lines(id) ON DELETE CASCADE,
  sequence integer NOT NULL DEFAULT 10,
  kind varchar(10) NOT NULL DEFAULT 'labor',
  product_id integer REFERENCES products(id),
  description varchar(200) NOT NULL,
  quantity numeric(12, 4) NOT NULL DEFAULT 1,
  uom_id integer REFERENCES uoms(id),
  unit_cost numeric(14, 4),
  waste_percent numeric(5, 2) NOT NULL DEFAULT 0,
  cost numeric(14, 4) NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT calc_items_kind_ck CHECK (kind IN ('labor', 'material', 'equipment', 'other')),
  CONSTRAINT calc_items_quantity_ck CHECK (quantity >= 0),
  CONSTRAINT calc_items_cost_ck CHECK (unit_cost IS NULL OR unit_cost >= 0),
  CONSTRAINT calc_items_waste_ck CHECK (waste_percent >= 0 AND waste_percent <= 100)
);
--> statement-breakpoint
CREATE INDEX calc_items_line_idx ON calc_items (line_id);
--> statement-breakpoint
CREATE INDEX calc_items_product_idx ON calc_items (product_id);
--> statement-breakpoint

/* ───────────── Kalkulationsschema ───────────── */

CREATE OR REPLACE FUNCTION calc_scheme_logic() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.name := btrim(NEW.name);
  IF NEW.name = '' THEN
    RAISE EXCEPTION 'Bitte einen Namen angeben' USING ERRCODE = 'KR400', HINT = 'name';
  END IF;
  -- neue Vorgabe: die bisherige des Unternehmens tritt zurück
  IF NEW.is_default AND NEW.active AND (TG_OP = 'INSERT' OR NOT OLD.is_default OR NOT OLD.active OR NEW.company_id IS DISTINCT FROM OLD.company_id) THEN
    UPDATE calc_schemes SET is_default = false
      WHERE is_default AND active AND coalesce(company_id, 0) = coalesce(NEW.company_id, 0) AND id <> NEW.id;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER calc_scheme_logic BEFORE INSERT OR UPDATE ON calc_schemes FOR EACH ROW EXECUTE FUNCTION calc_scheme_logic();
--> statement-breakpoint

-- Sätze für einen Auftrag: Mittellohn (leer = Kostensatz des Unternehmens) und Zuschläge je Kostenart in %
CREATE OR REPLACE FUNCTION calc_rates_of(p_scheme int, p_company int) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'scheme', s.name,
    'wage', coalesce(s.wage_rate, c.default_hourly_cost),
    'labor', jsonb_build_object('site', coalesce(s.labor_site, 0), 'overhead', coalesce(s.labor_overhead, 0), 'profit', coalesce(s.labor_profit, 0), 'total', coalesce(s.labor_surcharge, 0)),
    'material', jsonb_build_object('site', coalesce(s.material_site, 0), 'overhead', coalesce(s.material_overhead, 0), 'profit', coalesce(s.material_profit, 0), 'total', coalesce(s.material_surcharge, 0)),
    'equipment', jsonb_build_object('site', coalesce(s.equipment_site, 0), 'overhead', coalesce(s.equipment_overhead, 0), 'profit', coalesce(s.equipment_profit, 0), 'total', coalesce(s.equipment_surcharge, 0)),
    'other', jsonb_build_object('site', coalesce(s.other_site, 0), 'overhead', coalesce(s.other_overhead, 0), 'profit', coalesce(s.other_profit, 0), 'total', coalesce(s.other_surcharge, 0)))
  FROM (SELECT 1) x
  LEFT JOIN calc_schemes s ON s.id = p_scheme
  LEFT JOIN companies c ON c.id = coalesce(s.company_id, p_company);
$$;
--> statement-breakpoint

/* ───────────── Auftrag: Schema und festgehaltene Sätze ───────────── */

CREATE OR REPLACE FUNCTION sale_order_calc_scheme() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW.calc_scheme_id IS NULL THEN
    SELECT s.id INTO NEW.calc_scheme_id FROM calc_schemes s
      WHERE s.is_default AND s.active AND (s.company_id = NEW.company_id OR s.company_id IS NULL)
      ORDER BY s.company_id NULLS LAST LIMIT 1;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.calc_scheme_id IS DISTINCT FROM OLD.calc_scheme_id AND OLD.state NOT IN ('draft', 'sent') THEN
    RAISE EXCEPTION 'Die Kalkulation ist mit der Beauftragung festgeschrieben (Urkalkulation) – das Kalkulationsschema lässt sich nicht mehr wechseln'
      USING ERRCODE = 'KR409', HINT = 'calcSchemeId';
  END IF;
  IF NEW.calc_scheme_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM calc_schemes s WHERE s.id = NEW.calc_scheme_id AND (s.company_id IS NULL OR s.company_id = NEW.company_id)) THEN
    RAISE EXCEPTION 'Das Kalkulationsschema gehört zu einem anderen Unternehmen' USING ERRCODE = 'KR400', HINT = 'calcSchemeId';
  END IF;
  IF TG_OP = 'INSERT' OR NEW.calc_scheme_id IS DISTINCT FROM OLD.calc_scheme_id THEN
    NEW.calc_rates := calc_rates_of(NEW.calc_scheme_id, NEW.company_id);
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER sale_order_calc_scheme BEFORE INSERT OR UPDATE OF calc_scheme_id ON sale_orders FOR EACH ROW EXECUTE FUNCTION sale_order_calc_scheme();
--> statement-breakpoint

-- andere Sätze (Schema gewechselt oder geändert, Kostensatz des Unternehmens): Ansätze und Preise neu rechnen
CREATE OR REPLACE FUNCTION sale_order_calc_rates_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  l record;
BEGIN
  UPDATE calc_items i SET cost = calc_item_cost(i.kind, i.quantity, i.unit_cost, i.waste_percent, (NEW.calc_rates ->> 'wage')::numeric)
    FROM sale_order_lines sl WHERE sl.id = i.line_id AND sl.order_id = NEW.id AND i.kind = 'labor' AND i.unit_cost IS NULL;
  FOR l IN SELECT DISTINCT i.line_id FROM calc_items i JOIN sale_order_lines sl ON sl.id = i.line_id WHERE sl.order_id = NEW.id LOOP
    PERFORM calc_line_refresh(l.line_id);
  END LOOP;
  RETURN NULL;
END $$;
--> statement-breakpoint

-- Sätze geändert: offene Angebote mit diesem Schema folgen, beauftragte bleiben bei ihrer Urkalkulation
CREATE OR REPLACE FUNCTION calc_scheme_follow() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE sale_orders o SET calc_rates = calc_rates_of(o.calc_scheme_id, o.company_id)
    WHERE o.calc_scheme_id = NEW.id AND o.state IN ('draft', 'sent')
      AND o.calc_rates IS DISTINCT FROM calc_rates_of(o.calc_scheme_id, o.company_id);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER calc_scheme_follow AFTER UPDATE ON calc_schemes FOR EACH ROW EXECUTE FUNCTION calc_scheme_follow();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION calc_company_wage_follow() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE sale_orders o SET calc_rates = calc_rates_of(o.calc_scheme_id, o.company_id)
    WHERE o.company_id = NEW.id AND o.state IN ('draft', 'sent')
      AND o.calc_rates IS DISTINCT FROM calc_rates_of(o.calc_scheme_id, o.company_id);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER calc_company_wage_follow AFTER UPDATE OF default_hourly_cost ON companies FOR EACH ROW
  WHEN (OLD.default_hourly_cost IS DISTINCT FROM NEW.default_hourly_cost) EXECUTE FUNCTION calc_company_wage_follow();
--> statement-breakpoint

/* ───────────── Ansätze, Position, Auftrag ───────────── */

-- Einzelkosten je Einheit der Position: Menge × Kosten (Lohn ohne eigenen Satz: Mittellohn) × Verschnitt
CREATE OR REPLACE FUNCTION calc_item_cost(p_kind text, p_qty numeric, p_unit_cost numeric, p_waste numeric, p_wage numeric) RETURNS numeric
LANGUAGE sql IMMUTABLE AS $$
  SELECT round(p_qty * coalesce(p_unit_cost, CASE WHEN p_kind = 'labor' THEN p_wage END, 0) * (1 + coalesce(p_waste, 0) / 100), 4);
$$;
--> statement-breakpoint

-- Position: Zeitansatz, Einzelkosten und Teilkosten einschl. Zuschlägen je Einheit, kalkulierter Einheitspreis
CREATE OR REPLACE FUNCTION calc_line_refresh(p_line int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_rates jsonb;
  v record;
  v_labor numeric; v_material numeric; v_equipment numeric; v_other numeric;
BEGIN
  SELECT o.calc_rates INTO v_rates FROM sale_order_lines sl JOIN sale_orders o ON o.id = sl.order_id WHERE sl.id = p_line;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT count(*) AS n,
         coalesce(sum(quantity) FILTER (WHERE kind = 'labor'), 0) AS hours,
         coalesce(sum(cost), 0) AS cost,
         coalesce(sum(cost) FILTER (WHERE kind = 'labor'), 0) AS labor,
         coalesce(sum(cost) FILTER (WHERE kind = 'material'), 0) AS material,
         coalesce(sum(cost) FILTER (WHERE kind = 'equipment'), 0) AS equipment,
         coalesce(sum(cost) FILTER (WHERE kind = 'other'), 0) AS other
    INTO v FROM calc_items WHERE line_id = p_line AND active;
  IF v.n = 0 THEN
    UPDATE sale_order_lines SET calc_hours = NULL, calc_cost = NULL, calc_labor = NULL, calc_material = NULL, calc_equipment = NULL, calc_other = NULL, calc_price = NULL
      WHERE id = p_line AND calc_cost IS NOT NULL;
    RETURN;
  END IF;
  v_labor := round(v.labor * (1 + coalesce((v_rates #>> '{labor,total}')::numeric, 0) / 100), 4);
  v_material := round(v.material * (1 + coalesce((v_rates #>> '{material,total}')::numeric, 0) / 100), 4);
  v_equipment := round(v.equipment * (1 + coalesce((v_rates #>> '{equipment,total}')::numeric, 0) / 100), 4);
  v_other := round(v.other * (1 + coalesce((v_rates #>> '{other,total}')::numeric, 0) / 100), 4);
  UPDATE sale_order_lines SET calc_hours = v.hours, calc_cost = v.cost, calc_labor = v_labor, calc_material = v_material,
         calc_equipment = v_equipment, calc_other = v_other, calc_price = round(v_labor + v_material + v_equipment + v_other, 2)
    WHERE id = p_line
      AND (calc_hours, calc_cost, calc_labor, calc_material, calc_equipment, calc_other, calc_price)
          IS DISTINCT FROM (v.hours, v.cost, v_labor, v_material, v_equipment, v_other, round(v_labor + v_material + v_equipment + v_other, 2));
END $$;
--> statement-breakpoint

-- Auftrag: Stunden, Einzelkosten und kalkulierte Summe der gezählten Positionen (wie die Auftragssumme: ohne Wahlpositionen)
CREATE OR REPLACE FUNCTION calc_order_refresh(p_order int) RETURNS void LANGUAGE sql AS $$
  UPDATE sale_orders o SET calc_hours = x.hours, calc_cost = x.cost, calc_amount = x.amount, calc_lines = x.lines, calc_missing = x.missing
  FROM (
    SELECT coalesce(round(sum(quantity * calc_hours), 2), 0) AS hours,
           coalesce(round(sum(quantity * calc_cost), 2), 0) AS cost,
           coalesce(round(sum(round(quantity * calc_price, 2)), 2), 0) AS amount,
           count(*) FILTER (WHERE calc_price IS NOT NULL)::int AS lines,
           count(*) FILTER (WHERE calc_price IS NULL AND quantity <> 0)::int AS missing
    FROM sale_order_lines WHERE order_id = p_order AND active AND NOT optional AND display_type = 'item'
  ) x
  WHERE o.id = p_order
    AND (o.calc_hours, o.calc_cost, o.calc_amount, o.calc_lines, o.calc_missing) IS DISTINCT FROM (x.hours, x.cost, x.amount, x.lines, x.missing);
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION calc_item_logic() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_line int := CASE WHEN TG_OP = 'DELETE' THEN OLD.line_id ELSE NEW.line_id END;
  v_state text;
  v_type text;
  v_number text;
  v_wage numeric;
  p record;
BEGIN
  SELECT o.state, sl.display_type, o.number, (o.calc_rates ->> 'wage')::numeric INTO v_state, v_type, v_number, v_wage
    FROM sale_order_lines sl JOIN sale_orders o ON o.id = sl.order_id WHERE sl.id = v_line;
  -- Position oder Auftrag gelöscht: Ansätze gehen mit
  IF NOT FOUND THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF v_state NOT IN ('draft', 'sent') THEN
    RAISE EXCEPTION 'Die Kalkulation von % ist mit der Beauftragung festgeschrieben (Urkalkulation)', v_number USING ERRCODE = 'KR409';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF v_type <> 'item' THEN
    RAISE EXCEPTION 'Kalkuliert werden nur Positionen – keine Überschriften oder Hinweistexte' USING ERRCODE = 'KR400', HINT = 'lineId';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.line_id <> OLD.line_id THEN
    RAISE EXCEPTION 'Ansätze bleiben bei ihrer Position' USING ERRCODE = 'KR400', HINT = 'lineId';
  END IF;

  -- aus dem Produkt: Bezeichnung, Einheit, Einkaufspreis (Stoffe, Geräte, Sonstiges)
  IF NEW.product_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.product_id IS DISTINCT FROM OLD.product_id) THEN
    SELECT name, uom_id, cost_price INTO p FROM products WHERE id = NEW.product_id;
    IF nullif(btrim(coalesce(NEW.description, '')), '') IS NULL THEN NEW.description := p.name; END IF;
    NEW.uom_id := coalesce(NEW.uom_id, p.uom_id);
    IF NEW.kind <> 'labor' AND NEW.unit_cost IS NULL THEN NEW.unit_cost := p.cost_price; END IF;
  END IF;
  NEW.description := btrim(coalesce(NEW.description, ''));
  IF NEW.description = '' THEN
    NEW.description := CASE NEW.kind WHEN 'labor' THEN 'Lohn' WHEN 'material' THEN 'Stoffe' WHEN 'equipment' THEN 'Geräte' ELSE 'Sonstiges' END;
  END IF;
  IF NEW.kind <> 'labor' AND NEW.unit_cost IS NULL THEN
    RAISE EXCEPTION 'Bitte die Kosten je Einheit angeben' USING ERRCODE = 'KR400', HINT = 'unitCost';
  END IF;
  IF NEW.kind = 'labor' AND NEW.unit_cost IS NULL AND v_wage IS NULL THEN
    RAISE EXCEPTION 'Kein Mittellohn: im Kalkulationsschema oder als Kostensatz des Unternehmens eintragen – oder hier einen Stundensatz angeben'
      USING ERRCODE = 'KR400', HINT = 'unitCost';
  END IF;
  IF NEW.kind = 'labor' THEN NEW.waste_percent := 0; END IF;
  NEW.cost := calc_item_cost(NEW.kind, NEW.quantity, NEW.unit_cost, NEW.waste_percent, v_wage);
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER calc_item_logic BEFORE INSERT OR UPDATE OR DELETE ON calc_items FOR EACH ROW EXECUTE FUNCTION calc_item_logic();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION calc_item_refresh() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN PERFORM calc_line_refresh(OLD.line_id); END IF;
  IF TG_OP <> 'DELETE' AND (TG_OP = 'INSERT' OR NEW.line_id <> OLD.line_id) THEN PERFORM calc_line_refresh(NEW.line_id); END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER calc_item_refresh AFTER INSERT OR DELETE OR UPDATE ON calc_items FOR EACH ROW EXECUTE FUNCTION calc_item_refresh();
--> statement-breakpoint

CREATE TRIGGER sale_order_calc_rates_changed AFTER UPDATE ON sale_orders FOR EACH ROW
  WHEN (OLD.calc_rates IS DISTINCT FROM NEW.calc_rates) EXECUTE FUNCTION sale_order_calc_rates_changed();
--> statement-breakpoint

-- Positionen: Summen der Kalkulation am Auftrag
CREATE OR REPLACE FUNCTION sale_order_line_calc_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN PERFORM calc_order_refresh(OLD.order_id); END IF;
  IF TG_OP <> 'DELETE' AND (TG_OP = 'INSERT' OR NEW.order_id <> OLD.order_id) THEN PERFORM calc_order_refresh(NEW.order_id); END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER sale_order_line_calc_changed AFTER INSERT OR DELETE OR UPDATE OF quantity, active, optional, display_type, order_id, calc_hours, calc_cost, calc_price
  ON sale_order_lines FOR EACH ROW EXECUTE FUNCTION sale_order_line_calc_changed();
--> statement-breakpoint

-- neue Angebotsposition mit Produkt: Ansätze aus dem Produkt (Einkaufspreis als Stoffe bzw. Sonstiges, Zeitansatz als Lohn)
CREATE OR REPLACE FUNCTION sale_order_line_calc_defaults() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  p record;
  v_state text;
  v_wage numeric;
BEGIN
  IF NEW.product_id IS NULL OR NEW.display_type <> 'item' THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' AND EXISTS (SELECT 1 FROM calc_items WHERE line_id = NEW.id) THEN RETURN NULL; END IF;
  SELECT o.state, (o.calc_rates ->> 'wage')::numeric INTO v_state, v_wage FROM sale_orders o WHERE o.id = NEW.order_id;
  IF v_state NOT IN ('draft', 'sent') THEN RETURN NULL; END IF;
  SELECT id, name, type, uom_id, cost_price, calc_hours INTO p FROM products WHERE id = NEW.product_id;
  IF p.cost_price > 0 THEN
    INSERT INTO calc_items (line_id, sequence, kind, product_id, description, quantity, uom_id, unit_cost, created_by, updated_by)
      VALUES (NEW.id, 10, CASE WHEN p.type = 'service' THEN 'other' ELSE 'material' END, p.id, p.name, 1, p.uom_id, p.cost_price, NEW.updated_by, NEW.updated_by);
  END IF;
  -- Lohn nur, wenn ein Mittellohn feststeht (sonst trägt man den Ansatz selbst ein)
  IF p.calc_hours > 0 AND v_wage IS NOT NULL THEN
    INSERT INTO calc_items (line_id, sequence, kind, description, quantity, created_by, updated_by)
      VALUES (NEW.id, 20, 'labor', 'Lohn', p.calc_hours, NEW.updated_by, NEW.updated_by);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER sale_order_line_calc_defaults AFTER INSERT OR UPDATE OF product_id ON sale_order_lines FOR EACH ROW EXECUTE FUNCTION sale_order_line_calc_defaults();
--> statement-breakpoint

-- bestehende Aufträge: Sätze festhalten (ohne Schema: Kostensatz des Unternehmens, keine Zuschläge)
UPDATE sale_orders SET calc_rates = calc_rates_of(NULL, company_id);
--> statement-breakpoint

/* ───────────── Rechte ───────────── */

UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY[
    'calc_scheme.read', 'calc_scheme.create', 'calc_scheme.write', 'calc_scheme.delete',
    'calc_item.read', 'calc_item.create', 'calc_item.write', 'calc_item.delete', 'sale_order.costing']) ORDER BY 1)
  WHERE name = 'Faktura';
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY[
    'calc_scheme.read', 'calc_item.read', 'calc_item.create', 'calc_item.write', 'calc_item.delete', 'sale_order.costing']) ORDER BY 1)
  WHERE name = 'Vertrieb';
