/* Preislisten und Textbausteine.
   - price_lists / price_list_items  Kundenpreise: je Liste Regeln für ein Produkt, eine Produktkategorie (samt
                                      Unterkategorien) oder alle Produkte – Festpreis, Rabatt auf den Verkaufspreis oder
                                      Aufschlag auf den Einkaufspreis, mit Staffel (ab Menge) und Gültigkeit.
                                      Am Kunden hinterlegt; Aufträge und Rechnungen übernehmen sie, Positionen bekommen
                                      ihren Preis daraus (price_list_price), solange er nicht von Hand geändert ist.
   - text_snippets                   Textbausteine für Einleitung, Schlusstext und Positionen; je Belegart ein
                                      Standardtext (ersetzt die bisher fest eingebauten Texte). Platzhalter wie {kunde}
                                      werden erst beim Drucken gefüllt (billing/snippets.ts). */

CREATE TABLE price_lists (
  id serial PRIMARY KEY,
  name varchar(150) NOT NULL,
  valid_from date,
  valid_to date,
  show_discount boolean NOT NULL DEFAULT true,
  notes text,
  company_id integer REFERENCES companies(id) ON DELETE CASCADE,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT price_lists_valid_ck CHECK (valid_to IS NULL OR valid_from IS NULL OR valid_to >= valid_from)
);
--> statement-breakpoint
CREATE INDEX price_lists_company_idx ON price_lists (company_id);
--> statement-breakpoint

CREATE TABLE price_list_items (
  id serial PRIMARY KEY,
  price_list_id integer NOT NULL REFERENCES price_lists(id) ON DELETE CASCADE,
  applies_to varchar(10) NOT NULL DEFAULT 'product',
  product_id integer REFERENCES products(id) ON DELETE CASCADE,
  category_id integer REFERENCES product_categories(id) ON DELETE CASCADE,
  min_quantity numeric(14,3) NOT NULL DEFAULT 0,
  method varchar(10) NOT NULL DEFAULT 'fixed',
  fixed_price numeric(14,2),
  percent numeric(6,2),
  valid_from date,
  valid_to date,
  note varchar(300),
  display_name varchar(400),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT price_list_items_target_ck CHECK (
    (applies_to = 'product' AND product_id IS NOT NULL AND category_id IS NULL)
    OR (applies_to = 'category' AND category_id IS NOT NULL AND product_id IS NULL)
    OR (applies_to = 'all' AND product_id IS NULL AND category_id IS NULL)),
  CONSTRAINT price_list_items_method_ck CHECK (
    (method = 'fixed' AND fixed_price IS NOT NULL AND fixed_price >= 0 AND percent IS NULL)
    OR (method = 'discount' AND percent IS NOT NULL AND percent > 0 AND percent <= 100 AND fixed_price IS NULL)
    OR (method = 'markup' AND percent IS NOT NULL AND percent >= 0 AND fixed_price IS NULL)),
  CONSTRAINT price_list_items_qty_ck CHECK (min_quantity >= 0),
  CONSTRAINT price_list_items_valid_ck CHECK (valid_to IS NULL OR valid_from IS NULL OR valid_to >= valid_from)
);
--> statement-breakpoint
CREATE INDEX price_list_items_list_idx ON price_list_items (price_list_id, applies_to);
--> statement-breakpoint
CREATE INDEX price_list_items_product_idx ON price_list_items (product_id) WHERE product_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX price_list_items_category_idx ON price_list_items (category_id) WHERE category_id IS NOT NULL;
--> statement-breakpoint

ALTER TABLE partners ADD COLUMN price_list_id integer REFERENCES price_lists(id);
--> statement-breakpoint
CREATE INDEX partners_price_list_idx ON partners (price_list_id) WHERE price_list_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE sale_orders ADD COLUMN price_list_id integer REFERENCES price_lists(id), ADD COLUMN footer_text text;
--> statement-breakpoint
CREATE INDEX sale_orders_price_list_idx ON sale_orders (price_list_id) WHERE price_list_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE invoices ADD COLUMN price_list_id integer REFERENCES price_lists(id);
--> statement-breakpoint
CREATE INDEX invoices_price_list_idx ON invoices (price_list_id) WHERE price_list_id IS NOT NULL;
--> statement-breakpoint
-- Herkunft des Preises: aus welcher Regel; „von Hand“ = Preis oder Rabatt selbst eingetragen (dann rechnet nichts mehr nach)
ALTER TABLE sale_order_lines ADD COLUMN price_rule_id integer REFERENCES price_list_items(id), ADD COLUMN price_manual boolean NOT NULL DEFAULT false;
--> statement-breakpoint
CREATE INDEX sale_order_lines_price_rule_idx ON sale_order_lines (price_rule_id) WHERE price_rule_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE invoice_lines ADD COLUMN price_rule_id integer REFERENCES price_list_items(id), ADD COLUMN price_manual boolean NOT NULL DEFAULT false;
--> statement-breakpoint
CREATE INDEX invoice_lines_price_rule_idx ON invoice_lines (price_rule_id) WHERE price_rule_id IS NOT NULL;
--> statement-breakpoint

/* ───────────── Preis ermitteln ───────────── */

-- Preis aus einer Preisliste für Produkt, Menge und Tag. Es gilt die genaueste Regel: Produkt vor Kategorie (die nächste
-- Ebene zuerst) vor „alle Produkte“, dann die höchste Staffel, die die Menge erreicht. Keine Zeile = Verkaufspreis.
CREATE OR REPLACE FUNCTION price_list_price(p_list integer, p_product integer, p_qty numeric, p_day date)
RETURNS TABLE (rule_id integer, unit_price numeric, discount numeric) LANGUAGE sql STABLE AS $$
  WITH RECURSIVE prod AS (
    SELECT id, category_id, sale_price, cost_price FROM products WHERE id = p_product
  ), cats AS (
    SELECT c.id, c.parent_id, 1 AS depth FROM product_categories c JOIN prod ON c.id = prod.category_id
    UNION ALL
    SELECT c.id, c.parent_id, cats.depth + 1 FROM product_categories c JOIN cats ON c.id = cats.parent_id WHERE cats.depth < 20
  ), list AS (
    SELECT id, show_discount FROM price_lists
    WHERE id = p_list AND active
      AND (valid_from IS NULL OR valid_from <= p_day) AND (valid_to IS NULL OR valid_to >= p_day)
  ), rule AS (
    SELECT i.id, i.method, i.fixed_price, i.percent
    FROM price_list_items i JOIN list ON list.id = i.price_list_id CROSS JOIN prod
    LEFT JOIN cats ON i.applies_to = 'category' AND cats.id = i.category_id
    WHERE i.active
      AND (i.valid_from IS NULL OR i.valid_from <= p_day) AND (i.valid_to IS NULL OR i.valid_to >= p_day)
      AND i.min_quantity <= abs(coalesce(p_qty, 0))
      AND (i.applies_to = 'all' OR (i.applies_to = 'product' AND i.product_id = prod.id) OR cats.id IS NOT NULL)
      AND (i.method <> 'markup' OR prod.cost_price > 0)
    ORDER BY CASE i.applies_to WHEN 'product' THEN 0 WHEN 'category' THEN cats.depth ELSE 1000 END, i.min_quantity DESC, i.id DESC
    LIMIT 1
  )
  SELECT rule.id,
    CASE rule.method
      WHEN 'fixed' THEN rule.fixed_price
      WHEN 'discount' THEN CASE WHEN list.show_discount THEN prod.sale_price ELSE round(prod.sale_price * (1 - rule.percent / 100), 2) END
      ELSE round(prod.cost_price * (1 + rule.percent / 100), 2) END,
    CASE WHEN rule.method = 'discount' AND list.show_discount THEN rule.percent ELSE 0 END
  FROM rule CROSS JOIN list CROSS JOIN prod
$$;
--> statement-breakpoint

/* ───────────── Regeln prüfen ───────────── */

CREATE OR REPLACE FUNCTION price_list_item_logic() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  l price_lists%ROWTYPE;
  v_target text;
  v_other text;
  v_unit text;
BEGIN
  SELECT * INTO l FROM price_lists WHERE id = NEW.price_list_id;
  NEW.applies_to := coalesce(NEW.applies_to, 'product');
  NEW.method := coalesce(NEW.method, 'fixed');
  NEW.min_quantity := coalesce(NEW.min_quantity, 0);
  -- was zur Art nicht passt, leeren (das Formular schickt ausgeblendete Werte mit)
  IF NEW.applies_to <> 'product' THEN NEW.product_id := NULL; END IF;
  IF NEW.applies_to <> 'category' THEN NEW.category_id := NULL; END IF;
  IF NEW.method = 'fixed' THEN NEW.percent := NULL; ELSE NEW.fixed_price := NULL; END IF;

  IF NEW.applies_to = 'product' AND NEW.product_id IS NULL THEN
    RAISE EXCEPTION 'Bitte das Produkt angeben' USING ERRCODE = 'KR400', HINT = 'productId';
  END IF;
  IF NEW.applies_to = 'category' AND NEW.category_id IS NULL THEN
    RAISE EXCEPTION 'Bitte die Produktkategorie angeben' USING ERRCODE = 'KR400', HINT = 'categoryId';
  END IF;
  IF NEW.method = 'fixed' AND NEW.applies_to <> 'product' THEN
    RAISE EXCEPTION 'Ein Festpreis gilt nur für ein Produkt – für Kategorien und alle Produkte Rabatt oder Aufschlag wählen'
      USING ERRCODE = 'KR400', HINT = 'method';
  END IF;
  IF NEW.method = 'fixed' AND (NEW.fixed_price IS NULL OR NEW.fixed_price < 0) THEN
    RAISE EXCEPTION 'Bitte den Preis angeben (0 oder mehr)' USING ERRCODE = 'KR400', HINT = 'fixedPrice';
  END IF;
  IF NEW.method = 'discount' AND (NEW.percent IS NULL OR NEW.percent <= 0 OR NEW.percent > 100) THEN
    RAISE EXCEPTION 'Rabatt zwischen 0 und 100 %% angeben' USING ERRCODE = 'KR400', HINT = 'percent';
  END IF;
  IF NEW.method = 'markup' AND (NEW.percent IS NULL OR NEW.percent < 0) THEN
    RAISE EXCEPTION 'Aufschlag in %% angeben (0 oder mehr)' USING ERRCODE = 'KR400', HINT = 'percent';
  END IF;
  IF NEW.min_quantity < 0 THEN
    RAISE EXCEPTION 'Die Staffel beginnt bei 0 oder mehr' USING ERRCODE = 'KR400', HINT = 'minQuantity';
  END IF;
  IF NEW.valid_to < NEW.valid_from THEN
    RAISE EXCEPTION '„Gültig bis“ liegt vor „Gültig ab“' USING ERRCODE = 'KR400', HINT = 'validTo';
  END IF;
  -- Produkt eines anderen Unternehmens passt nicht in eine Liste nur für ein Unternehmen
  IF NEW.product_id IS NOT NULL AND l.company_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM products p WHERE p.id = NEW.product_id AND p.company_id IS NOT NULL AND p.company_id <> l.company_id) THEN
    RAISE EXCEPTION 'Das Produkt gehört zu einem anderen Unternehmen als die Preisliste' USING ERRCODE = 'KR400', HINT = 'productId';
  END IF;

  SELECT CASE NEW.applies_to
           WHEN 'product' THEN (SELECT coalesce(p.default_code || ' ', '') || p.name FROM products p WHERE p.id = NEW.product_id)
           WHEN 'category' THEN 'Kategorie ' || (SELECT c.name FROM product_categories c WHERE c.id = NEW.category_id)
           ELSE 'Alle Produkte' END,
         (SELECT u.symbol FROM products p JOIN uoms u ON u.id = p.uom_id WHERE p.id = NEW.product_id)
    INTO v_target, v_unit;

  -- zwei Regeln für dasselbe ab derselben Menge im selben Zeitraum: unklar, welche gilt
  IF NEW.active THEN
    SELECT i.display_name INTO v_other FROM price_list_items i
    WHERE i.price_list_id = NEW.price_list_id AND i.active AND i.id IS DISTINCT FROM NEW.id
      AND i.applies_to = NEW.applies_to
      AND i.product_id IS NOT DISTINCT FROM NEW.product_id AND i.category_id IS NOT DISTINCT FROM NEW.category_id
      AND i.min_quantity = NEW.min_quantity
      AND daterange(i.valid_from, i.valid_to, '[]') && daterange(NEW.valid_from, NEW.valid_to, '[]')
    LIMIT 1;
    IF v_other IS NOT NULL THEN
      RAISE EXCEPTION 'In dieser Preisliste gibt es schon eine Regel für % ab Menge % im selben Zeitraum (%) – Staffel oder Gültigkeit unterscheiden',
        v_target, kraken_de_dec(NEW.min_quantity), v_other USING ERRCODE = 'KR409', HINT = 'minQuantity';
    END IF;
  END IF;

  NEW.display_name := left(l.name || ': ' || v_target
    || CASE WHEN NEW.min_quantity > 0 THEN ' ab ' || kraken_de_dec(NEW.min_quantity) || coalesce(' ' || v_unit, '') ELSE '' END
    || ' – ' || CASE NEW.method
         WHEN 'fixed' THEN kraken_de_money(NEW.fixed_price) || ' €'
         WHEN 'discount' THEN kraken_de_dec(NEW.percent) || ' % Rabatt'
         ELSE 'Einkaufspreis + ' || kraken_de_dec(NEW.percent) || ' %' END, 400);
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER price_list_items_logic BEFORE INSERT OR UPDATE ON price_list_items FOR EACH ROW EXECUTE FUNCTION price_list_item_logic();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION price_list_logic() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.name := trim(NEW.name);
  IF NEW.valid_to < NEW.valid_from THEN
    RAISE EXCEPTION '„Gültig bis“ liegt vor „Gültig ab“' USING ERRCODE = 'KR400', HINT = 'validTo';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.company_id IS NOT NULL AND NEW.company_id IS DISTINCT FROM OLD.company_id THEN
    IF EXISTS (SELECT 1 FROM price_list_items i JOIN products p ON p.id = i.product_id
               WHERE i.price_list_id = NEW.id AND p.company_id IS NOT NULL AND p.company_id <> NEW.company_id) THEN
      RAISE EXCEPTION 'Die Liste enthält Produkte eines anderen Unternehmens' USING ERRCODE = 'KR400', HINT = 'companyId';
    END IF;
    IF EXISTS (SELECT 1 FROM partners p WHERE p.price_list_id = NEW.id AND p.company_id IS NOT NULL AND p.company_id <> NEW.company_id) THEN
      RAISE EXCEPTION 'Die Liste ist Kunden eines anderen Unternehmens zugeordnet' USING ERRCODE = 'KR400', HINT = 'companyId';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER price_lists_logic BEFORE INSERT OR UPDATE ON price_lists FOR EACH ROW EXECUTE FUNCTION price_list_logic();
--> statement-breakpoint

-- Anzeigename der Regeln enthält den Listennamen
CREATE OR REPLACE FUNCTION price_list_renamed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE price_list_items SET display_name = display_name WHERE price_list_id = NEW.id;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER price_lists_renamed AFTER UPDATE OF name ON price_lists FOR EACH ROW WHEN (NEW.name IS DISTINCT FROM OLD.name)
  EXECUTE FUNCTION price_list_renamed();
--> statement-breakpoint

-- Kunde, Auftrag, Rechnung: Liste des eigenen (oder aller) Unternehmen; archivierte Listen nicht neu zuordnen
CREATE OR REPLACE FUNCTION price_list_assign_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  l price_lists%ROWTYPE;
BEGIN
  IF NEW.price_list_id IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND NEW.price_list_id IS NOT DISTINCT FROM OLD.price_list_id AND NEW.company_id IS NOT DISTINCT FROM OLD.company_id THEN
    RETURN NEW;
  END IF;
  SELECT * INTO l FROM price_lists WHERE id = NEW.price_list_id;
  IF NOT l.active AND (TG_OP = 'INSERT' OR NEW.price_list_id IS DISTINCT FROM OLD.price_list_id) THEN
    RAISE EXCEPTION 'Die Preisliste „%“ ist archiviert', l.name USING ERRCODE = 'KR400', HINT = 'priceListId';
  END IF;
  IF l.company_id IS NOT NULL AND NEW.company_id IS NOT NULL AND l.company_id <> NEW.company_id THEN
    RAISE EXCEPTION 'Die Preisliste „%“ gehört zu einem anderen Unternehmen', l.name USING ERRCODE = 'KR400', HINT = 'priceListId';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER partners_price_list_check BEFORE INSERT OR UPDATE OF price_list_id, company_id ON partners FOR EACH ROW EXECUTE FUNCTION price_list_assign_check();
--> statement-breakpoint
CREATE TRIGGER sale_orders_price_list_check BEFORE INSERT OR UPDATE OF price_list_id, company_id ON sale_orders FOR EACH ROW EXECUTE FUNCTION price_list_assign_check();
--> statement-breakpoint
CREATE TRIGGER invoices_price_list_check BEFORE INSERT OR UPDATE OF price_list_id, company_id ON invoices FOR EACH ROW EXECUTE FUNCTION price_list_assign_check();
--> statement-breakpoint

/* ───────────── Textbausteine ───────────── */

CREATE TABLE text_snippets (
  id serial PRIMARY KEY,
  name varchar(100) NOT NULL,
  usage varchar(10) NOT NULL DEFAULT 'intro',
  document varchar(20) NOT NULL DEFAULT 'all',
  body text NOT NULL,
  is_default boolean NOT NULL DEFAULT false,
  business_area_id integer REFERENCES business_areas(id),
  sequence integer NOT NULL DEFAULT 10,
  company_id integer REFERENCES companies(id) ON DELETE CASCADE,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT text_snippets_usage_ck CHECK (usage IN ('intro', 'footer', 'line')),
  CONSTRAINT text_snippets_document_ck CHECK (document IN ('all', 'quote', 'confirmation', 'invoice', 'down_payment', 'final')),
  CONSTRAINT text_snippets_default_ck CHECK (NOT is_default OR usage <> 'line')
);
--> statement-breakpoint
CREATE INDEX text_snippets_pick_idx ON text_snippets (usage, document) WHERE active;
--> statement-breakpoint
CREATE INDEX text_snippets_company_idx ON text_snippets (company_id);
--> statement-breakpoint
-- je Unternehmen (oder alle), Verwendung, Belegart und Geschäftsbereich höchstens ein Standardtext
CREATE UNIQUE INDEX text_snippets_default_idx ON text_snippets (coalesce(company_id, 0), usage, document, coalesce(business_area_id, 0))
  WHERE is_default AND active;
--> statement-breakpoint

-- Platzhalter in Einleitung und Schlusstext; gefüllt beim Drucken (billing/snippets.ts)
CREATE OR REPLACE FUNCTION kraken_snippet_placeholders() RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
  SELECT ARRAY['kunde', 'projekt', 'bezeichnung', 'nummer', 'datum', 'gueltig_bis', 'zahlungsziel', 'faellig_am',
               'bestellnummer', 'leistungszeitraum', 'firma']
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION text_snippet_logic() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_found text[];
  v_bad text;
BEGIN
  NEW.name := trim(NEW.name);
  IF NEW.name = '' THEN
    RAISE EXCEPTION 'Bitte einen Namen angeben' USING ERRCODE = 'KR400', HINT = 'name';
  END IF;
  IF btrim(coalesce(NEW.body, '')) = '' THEN
    RAISE EXCEPTION 'Bitte den Text eingeben' USING ERRCODE = 'KR400', HINT = 'body';
  END IF;
  IF NEW.usage = 'line' THEN NEW.is_default := false; END IF;

  SELECT array_agg(DISTINCT m[1]) INTO v_found FROM regexp_matches(NEW.body, '\{([^{}\s]{1,40})\}', 'g') AS m;
  IF v_found IS NOT NULL THEN
    IF NEW.usage = 'line' THEN
      RAISE EXCEPTION 'Platzhalter wie {%} gehen nur in Einleitungs- und Schlusstexten', v_found[1] USING ERRCODE = 'KR400', HINT = 'body';
    END IF;
    SELECT string_agg('{' || f || '}', ', ' ORDER BY f) INTO v_bad FROM unnest(v_found) f WHERE f <> ALL (kraken_snippet_placeholders());
    IF v_bad IS NOT NULL THEN
      RAISE EXCEPTION 'Unbekannter Platzhalter %. Möglich: %', v_bad,
        (SELECT string_agg('{' || p || '}', ', ') FROM unnest(kraken_snippet_placeholders()) p) USING ERRCODE = 'KR400', HINT = 'body';
    END IF;
  END IF;

  -- neuer Standardtext löst den bisherigen ab
  IF NEW.is_default AND NEW.active THEN
    UPDATE text_snippets SET is_default = false
    WHERE is_default AND active AND id IS DISTINCT FROM NEW.id
      AND coalesce(company_id, 0) = coalesce(NEW.company_id, 0) AND usage = NEW.usage AND document = NEW.document
      AND coalesce(business_area_id, 0) = coalesce(NEW.business_area_id, 0);
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER text_snippets_logic BEFORE INSERT OR UPDATE ON text_snippets FOR EACH ROW EXECUTE FUNCTION text_snippet_logic();
--> statement-breakpoint

-- Standardtext für eine Belegart: genaueste Übereinstimmung (Unternehmen, Geschäftsbereich, Belegart vor „alle“)
CREATE OR REPLACE FUNCTION text_snippet_default(p_usage text, p_documents text[], p_company integer, p_area integer)
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT body FROM text_snippets
  WHERE active AND is_default AND usage = p_usage AND document = ANY (p_documents)
    AND (company_id IS NULL OR company_id = p_company)
    AND (business_area_id IS NULL OR business_area_id = p_area)
  ORDER BY (business_area_id IS NOT NULL) DESC, array_position(p_documents, document::text), (company_id IS NOT NULL) DESC, id
  LIMIT 1
$$;
--> statement-breakpoint

-- die bisher fest eingebauten Texte als Standard (für alle Unternehmen, änderbar)
INSERT INTO text_snippets (name, usage, document, body, is_default, sequence) VALUES
  ('Angebot', 'intro', 'quote', 'vielen Dank für Ihre Anfrage. Gerne bieten wir Ihnen an:', true, 10),
  ('Auftragsbestätigung', 'intro', 'confirmation', 'vielen Dank für Ihren Auftrag, den wir hiermit wie folgt bestätigen:', true, 20),
  ('Rechnung', 'intro', 'invoice', 'für die erbrachten Leistungen berechnen wir Ihnen:', true, 30),
  ('Abschlagsrechnung', 'intro', 'down_payment', 'vereinbarungsgemäß berechnen wir Ihnen folgenden Abschlag:', true, 40),
  ('Schlussrechnung', 'intro', 'final', 'für die erbrachten Leistungen stellen wir Ihnen die Schlussrechnung:', true, 50),
  ('Angebot nach Ortstermin', 'intro', 'quote', 'vielen Dank für das freundliche Gespräch vor Ort. Wie besprochen bieten wir Ihnen für {bezeichnung} an:', false, 60),
  ('Angebot: Rückfragen', 'footer', 'quote', 'Für Rückfragen stehen wir Ihnen gerne zur Verfügung. Wir würden uns freuen, den Auftrag für Sie ausführen zu dürfen.', false, 70),
  ('Rechnung: Verwendungszweck', 'footer', 'invoice', 'Bitte geben Sie bei der Zahlung die Rechnungsnummer {nummer} an.', false, 80),
  ('Oberfläche wiederherstellen', 'line', 'all', 'Wiederherstellung der Oberfläche in gleicher Art und Güte.', false, 90),
  ('Entsorgung nach Nachweis', 'line', 'all', 'Die Entsorgung von belastetem Aushub wird nach Nachweis (Wiegeschein, Analyse) gesondert berechnet.', false, 100);
--> statement-breakpoint

-- Rechte: wer Aufträge oder Rechnungen anlegt, pflegt Preislisten und Textbausteine
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY[
    'price_list.read', 'price_list.create', 'price_list.write', 'price_list.delete',
    'price_list_item.read', 'price_list_item.create', 'price_list_item.write', 'price_list_item.delete',
    'text_snippet.read', 'text_snippet.create', 'text_snippet.write', 'text_snippet.delete']) ORDER BY 1)
  WHERE 'sale_order.create' = ANY (permissions) OR 'invoice.create' = ANY (permissions);
--> statement-breakpoint
-- Stammdatenpflege sieht die Kundenpreise (Kunden und Produkte); „Nur Lesen“ bleibt ohne Faktura
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['price_list.read', 'price_list_item.read']) ORDER BY 1)
  WHERE name = 'Stammdatenpflege';
