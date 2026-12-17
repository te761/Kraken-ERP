/* Lieferantenpreise und Datanorm-Import.
   - supplier_items       Artikel eines Lieferanten: Artikelnummer, Texte, Listenpreis, Nettopreis oder Rabatt, Preiseinheit,
                          EAN, Warengruppe. Aus Datanorm oder von Hand; optional mit einem Produkt verknüpft (dann ein
                          Lieferantenpreis des Produkts). Ohne Produkt ist es ein Katalogartikel.
   - supplier_discounts   Rabattgruppen je Lieferant (Konditionen; aus DATANORM.RAB oder von Hand)
   - datanorm_imports     eine Lieferung des Großhändlers (Dateien als Anhang), mit Optionen und Zählern
   - products.cost_price  mit 4 Nachkommastellen (Kabel: 45,30 € je 100 m = 0,4530 €/m)
   Die Datenbank rechnet den Einkaufspreis je Einheit und hält den Einkaufspreis des Produkts beim Preis des
   Hauptlieferanten. Lesen der Dateien: stock/datanorm.ts. */

ALTER TABLE products ALTER COLUMN cost_price TYPE numeric(14,4);
--> statement-breakpoint
CREATE TABLE supplier_discounts (
  id serial PRIMARY KEY,
  partner_id integer NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  code varchar(20) NOT NULL,
  name varchar(100),
  discount numeric(9,5) NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT supplier_discounts_discount_ck CHECK (discount < 100 AND discount > -1000)
);
--> statement-breakpoint
CREATE UNIQUE INDEX supplier_discounts_uq ON supplier_discounts (partner_id, code);
--> statement-breakpoint
CREATE TABLE datanorm_imports (
  id serial PRIMARY KEY,
  number varchar(30) NOT NULL UNIQUE,
  partner_id integer NOT NULL REFERENCES partners(id),
  state varchar(10) NOT NULL DEFAULT 'draft',
  create_products boolean NOT NULL DEFAULT false,
  product_type varchar(20) NOT NULL DEFAULT 'consu',
  category_id integer REFERENCES product_categories(id),
  markup numeric(7,2),
  file_date date,
  info varchar(300),
  version varchar(5),
  files varchar(500),
  article_count integer NOT NULL DEFAULT 0,
  new_count integer NOT NULL DEFAULT 0,
  changed_count integer NOT NULL DEFAULT 0,
  deleted_count integer NOT NULL DEFAULT 0,
  price_count integer NOT NULL DEFAULT 0,
  discount_count integer NOT NULL DEFAULT 0,
  linked_count integer NOT NULL DEFAULT 0,
  product_count integer NOT NULL DEFAULT 0,
  list_only_count integer NOT NULL DEFAULT 0,
  imported_at timestamptz,
  notes text,
  company_id integer REFERENCES companies(id),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT datanorm_imports_state_ck CHECK (state IN ('draft', 'done')),
  CONSTRAINT datanorm_imports_type_ck CHECK (product_type IN ('storable', 'consu')),
  CONSTRAINT datanorm_imports_markup_ck CHECK (markup IS NULL OR markup > -100)
);
--> statement-breakpoint
CREATE INDEX datanorm_imports_partner_idx ON datanorm_imports (partner_id);
--> statement-breakpoint
CREATE INDEX datanorm_imports_company_idx ON datanorm_imports (company_id);
--> statement-breakpoint
CREATE TABLE supplier_items (
  id serial PRIMARY KEY,
  partner_id integer NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  code varchar(50),
  name varchar(200),
  long_text text,
  product_id integer REFERENCES products(id) ON DELETE SET NULL,
  uom varchar(10),
  price_unit integer NOT NULL DEFAULT 1,
  list_price numeric(14,2),
  net_price numeric(14,4),
  item_discount numeric(9,5),
  discount_group varchar(20),
  discount numeric(9,5),
  price numeric(14,4),
  price_basis varchar(10),
  ean varchar(20),
  matchcode varchar(30),
  main_group varchar(10),
  product_group varchar(20),
  group_name varchar(200),
  pack_qty numeric(14,3),
  min_qty numeric(14,3),
  lead_days integer,
  sequence integer NOT NULL DEFAULT 10,
  valid_from date,
  source varchar(10) NOT NULL DEFAULT 'manual',
  import_id integer REFERENCES datanorm_imports(id) ON DELETE SET NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT supplier_items_unit_ck CHECK (price_unit IN (1, 10, 100, 1000)),
  CONSTRAINT supplier_items_source_ck CHECK (source IN ('manual', 'datanorm')),
  CONSTRAINT supplier_items_prices_ck CHECK ((list_price IS NULL OR list_price >= 0) AND (net_price IS NULL OR net_price >= 0)),
  CONSTRAINT supplier_items_ident_ck CHECK (product_id IS NOT NULL OR (code IS NOT NULL AND name IS NOT NULL)),
  CONSTRAINT supplier_items_datanorm_ck CHECK (source = 'manual' OR code IS NOT NULL)
);
--> statement-breakpoint
CREATE UNIQUE INDEX supplier_items_code_uq ON supplier_items (partner_id, code);
--> statement-breakpoint
CREATE INDEX supplier_items_product_idx ON supplier_items (product_id);
--> statement-breakpoint
CREATE INDEX supplier_items_import_idx ON supplier_items (import_id);
--> statement-breakpoint
CREATE INDEX supplier_items_ean_idx ON supplier_items (ean);
--> statement-breakpoint
CREATE INDEX supplier_items_group_idx ON supplier_items (partner_id, discount_group);
--> statement-breakpoint

/* Einkaufspreis je Einheit:
   Nettopreis des Lieferanten / Preiseinheit, sonst Listenpreis abzüglich Artikelrabatt (P-Satz) oder Rabatt der Rabattgruppe.
   price_basis sagt, woher er kommt: net, item, group oder list (Listenpreis ohne Rabatt – Konditionen fehlen). */
CREATE FUNCTION supplier_item_price() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  d numeric;
BEGIN
  NEW.discount := NULL;
  NEW.price := NULL;
  NEW.price_basis := NULL;
  IF NEW.net_price IS NOT NULL THEN
    NEW.price := round(NEW.net_price / NEW.price_unit, 4);
    NEW.price_basis := 'net';
    IF NEW.list_price > 0 THEN
      NEW.discount := round((1 - NEW.net_price / NEW.list_price) * 100, 5);
    END IF;
  ELSIF NEW.list_price IS NOT NULL THEN
    IF NEW.item_discount IS NOT NULL THEN
      d := NEW.item_discount;
      NEW.price_basis := 'item';
    ELSE
      SELECT discount INTO d FROM supplier_discounts
        WHERE partner_id = NEW.partner_id AND code = NEW.discount_group AND active;
      NEW.price_basis := CASE WHEN d IS NULL THEN 'list' ELSE 'group' END;
    END IF;
    NEW.discount := d;
    NEW.price := round(NEW.list_price * (1 - coalesce(d, 0) / 100) / NEW.price_unit, 4);
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER supplier_items_price BEFORE INSERT OR UPDATE ON supplier_items
  FOR EACH ROW EXECUTE FUNCTION supplier_item_price();
--> statement-breakpoint

/* Einkaufspreis des Produkts = günstigster aktiver Preis des Hauptlieferanten (bei gleicher Reihenfolge) */
CREATE FUNCTION product_cost_refresh(pid integer) RETURNS void LANGUAGE sql AS $$
  UPDATE products p SET cost_price = s.price
  FROM (
    SELECT si.price FROM supplier_items si JOIN products pp ON pp.id = pid
    WHERE si.product_id = pid AND si.partner_id = pp.supplier_id AND si.active AND si.price IS NOT NULL
    ORDER BY si.sequence, si.price, si.id LIMIT 1
  ) s
  WHERE p.id = pid AND p.cost_price IS DISTINCT FROM s.price;
$$;
--> statement-breakpoint
CREATE FUNCTION supplier_item_sync() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.price IS NOT DISTINCT FROM OLD.price AND NEW.product_id IS NOT DISTINCT FROM OLD.product_id
     AND NEW.active = OLD.active AND NEW.sequence = OLD.sequence AND NEW.partner_id = OLD.partner_id THEN
    RETURN NULL;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.product_id IS NOT NULL THEN
    -- der erste Lieferant eines Produkts wird sein Hauptlieferant
    IF NEW.active THEN
      UPDATE products SET supplier_id = NEW.partner_id WHERE id = NEW.product_id AND supplier_id IS NULL;
    END IF;
    PERFORM product_cost_refresh(NEW.product_id);
  END IF;
  IF TG_OP <> 'INSERT' AND OLD.product_id IS NOT NULL AND (TG_OP = 'DELETE' OR OLD.product_id IS DISTINCT FROM NEW.product_id) THEN
    PERFORM product_cost_refresh(OLD.product_id);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER supplier_items_sync AFTER INSERT OR UPDATE OR DELETE ON supplier_items
  FOR EACH ROW EXECUTE FUNCTION supplier_item_sync();
--> statement-breakpoint

/* Hauptlieferant gewechselt: Einkaufspreis von dessen Preis übernehmen (falls hinterlegt) */
CREATE FUNCTION product_supplier_cost() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  p numeric;
BEGIN
  IF NEW.supplier_id IS NOT NULL AND NEW.supplier_id IS DISTINCT FROM OLD.supplier_id THEN
    SELECT price INTO p FROM supplier_items
      WHERE product_id = NEW.id AND partner_id = NEW.supplier_id AND active AND price IS NOT NULL
      ORDER BY sequence, price, id LIMIT 1;
    IF FOUND THEN
      NEW.cost_price := p;
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER products_supplier_cost BEFORE UPDATE OF supplier_id ON products
  FOR EACH ROW EXECUTE FUNCTION product_supplier_cost();
--> statement-breakpoint

/* Rabatt einer Rabattgruppe geändert: Preise der Artikel dieser Gruppe neu rechnen */
CREATE FUNCTION supplier_discount_reprice() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    UPDATE supplier_items SET discount_group = discount_group
      WHERE partner_id = OLD.partner_id AND discount_group = OLD.code AND net_price IS NULL AND item_discount IS NULL;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    UPDATE supplier_items SET discount_group = discount_group
      WHERE partner_id = NEW.partner_id AND discount_group = NEW.code AND net_price IS NULL AND item_discount IS NULL;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER supplier_discounts_reprice AFTER INSERT OR UPDATE OF partner_id, code, discount, active OR DELETE ON supplier_discounts
  FOR EACH ROW EXECUTE FUNCTION supplier_discount_reprice();
--> statement-breakpoint

/* Ein eingelesener Import bleibt, wie er war: nur Notizen änderbar, nicht löschbar (Artikel verweisen darauf) */
CREATE FUNCTION datanorm_import_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state = 'done' THEN
      RAISE EXCEPTION 'Ein eingelesener Datanorm-Import kann nicht gelöscht werden – bitte archivieren'
        USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.state = 'done' AND (NEW.state <> 'done' OR NEW.partner_id <> OLD.partner_id OR NEW.create_products <> OLD.create_products
      OR NEW.product_type <> OLD.product_type OR NEW.category_id IS DISTINCT FROM OLD.category_id OR NEW.markup IS DISTINCT FROM OLD.markup) THEN
    RAISE EXCEPTION 'Der Datanorm-Import ist schon eingelesen' USING ERRCODE = 'KR409';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER datanorm_imports_guard BEFORE UPDATE OR DELETE ON datanorm_imports
  FOR EACH ROW EXECUTE FUNCTION datanorm_import_guard();
--> statement-breakpoint
INSERT INTO sequences (code, name, prefix, padding, next_number) VALUES ('datanorm_import', 'Datanorm-Import', 'DN-', 5, 1) ON CONFLICT (code) DO NOTHING;
--> statement-breakpoint

/* Rollen: Einkauf und Stammdatenpflege pflegen Lieferantenpreise und lesen Datanorm ein; Lager, Disposition, Faktura
   (Eingangsrechnungen) und Node-RED lesen die Lieferantenpreise */
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY[
    'supplier_item.read', 'supplier_item.write', 'supplier_item.create', 'supplier_item.delete',
    'supplier_discount.read', 'supplier_discount.write', 'supplier_discount.create', 'supplier_discount.delete',
    'datanorm_import.read', 'datanorm_import.write', 'datanorm_import.create', 'datanorm_import.delete']) ORDER BY 1)
  WHERE name IN ('Einkauf', 'Stammdatenpflege');
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['supplier_item.read', 'supplier_discount.read']) ORDER BY 1)
  WHERE name IN ('Lager', 'Disposition', 'Faktura', 'Prozesse (Node-RED)');
