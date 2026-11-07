/* Eigene Felder (wie Odoo Studio): Definition in custom_fields, Werte im JSONB <tabelle>.custom.
   Die Datenbank prüft und normalisiert jeden Wert (Typ, Pflicht, Auswahl, Verknüpfung) und räumt beim Löschen eines Feldes auf. */

ALTER TABLE custom_fields ADD CONSTRAINT custom_fields_code_ck CHECK (code ~ '^[a-z][a-z0-9_]{0,39}$');
--> statement-breakpoint
ALTER TABLE custom_fields ADD CONSTRAINT custom_fields_type_ck CHECK (type IN ('char', 'text', 'int', 'decimal', 'money', 'date', 'datetime', 'bool', 'selection', 'many2one', 'email', 'phone', 'url'));
--> statement-breakpoint
ALTER TABLE custom_fields ADD CONSTRAINT custom_fields_digits_ck CHECK (digits IS NULL OR digits BETWEEN 0 AND 6);
--> statement-breakpoint

CREATE OR REPLACE FUNCTION kraken_slug(t text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT trim(both '_' FROM regexp_replace(
    replace(replace(replace(replace(lower(coalesce(t, '')), 'ä', 'ae'), 'ö', 'oe'), 'ü', 'ue'), 'ß', 'ss'),
    '[^a-z0-9]+', '_', 'g'));
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION custom_field_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  line text;
  v text;
  l text;
  opts jsonb := '[]'::jsonb;
BEGIN
  NEW.label := btrim(NEW.label);
  NEW.code := coalesce(nullif(btrim(NEW.code), ''), left(kraken_slug(NEW.label), 40));
  IF NEW.code !~ '^[a-z]' THEN NEW.code := left('f_' || NEW.code, 40); END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.model IS DISTINCT FROM OLD.model THEN
      RAISE EXCEPTION 'Der Bereich eines Feldes lässt sich nicht ändern – neues Feld anlegen' USING ERRCODE = 'KR409', HINT = 'model';
    END IF;
    IF NEW.code IS DISTINCT FROM OLD.code THEN
      RAISE EXCEPTION 'Das Kürzel lässt sich nicht ändern (daran hängen die Werte)' USING ERRCODE = 'KR409', HINT = 'code';
    END IF;
    IF NEW.type IS DISTINCT FROM OLD.type THEN
      RAISE EXCEPTION 'Der Feldtyp lässt sich nicht ändern – neues Feld anlegen' USING ERRCODE = 'KR409', HINT = 'type';
    END IF;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = NEW.table_name AND column_name = 'custom') THEN
    RAISE EXCEPTION 'In diesem Bereich gibt es keine eigenen Felder' USING ERRCODE = 'KR400', HINT = 'model';
  END IF;
  -- Auswahlwerte aus dem Text: je Zeile „wert=Bezeichnung“ oder nur die Bezeichnung
  IF NEW.type = 'selection' THEN
    FOR line IN SELECT btrim(x) FROM regexp_split_to_table(coalesce(NEW.options_text, ''), E'\\r?\\n') x LOOP
      CONTINUE WHEN line = '';
      IF position('=' IN line) > 0 THEN
        v := btrim(split_part(line, '=', 1));
        l := btrim(substr(line, position('=' IN line) + 1));
      ELSE
        v := kraken_slug(line);
        l := line;
      END IF;
      IF v = '' OR l = '' THEN
        RAISE EXCEPTION 'Auswahlwert „%“ unvollständig', line USING ERRCODE = 'KR400', HINT = 'optionsText';
      END IF;
      IF opts @> jsonb_build_array(jsonb_build_array(v)) OR EXISTS (SELECT 1 FROM jsonb_array_elements(opts) o WHERE o ->> 0 = v) THEN
        RAISE EXCEPTION 'Auswahlwert „%“ doppelt', v USING ERRCODE = 'KR400', HINT = 'optionsText';
      END IF;
      opts := opts || jsonb_build_array(jsonb_build_array(v, l));
    END LOOP;
    IF jsonb_array_length(opts) = 0 THEN
      RAISE EXCEPTION 'Bitte die Auswahlwerte angeben (eine Zeile je Wert)' USING ERRCODE = 'KR400', HINT = 'optionsText';
    END IF;
    NEW.options := opts;
  ELSE
    NEW.options := NULL;
    NEW.options_text := NULL;
  END IF;
  IF NEW.type = 'many2one' AND NEW.relation_table IS NULL THEN
    RAISE EXCEPTION 'Bitte angeben, worauf das Feld verweist' USING ERRCODE = 'KR400', HINT = 'relation';
  END IF;
  IF NEW.type <> 'many2one' THEN
    NEW.relation := NULL;
    NEW.relation_table := NULL;
  END IF;
  IF NEW.type NOT IN ('decimal', 'money') THEN NEW.digits := NULL; END IF;
  IF NEW.type = 'money' THEN NEW.digits := 2; END IF;
  IF NEW.reference AND NEW.type NOT IN ('char', 'int') THEN NEW.reference := false; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER custom_field_guard BEFORE INSERT OR UPDATE ON custom_fields FOR EACH ROW EXECUTE FUNCTION custom_field_guard();
--> statement-breakpoint

/* gelöschtes Feld: Werte aus allen Datensätzen entfernen */
CREATE OR REPLACE FUNCTION custom_field_removed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('kraken.custom_strip', 'on', true);
  EXECUTE format('UPDATE %I SET custom = custom - %L WHERE custom ? %L', OLD.table_name, OLD.code, OLD.code);
  PERFORM set_config('kraken.custom_strip', 'off', true);
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER custom_field_removed AFTER DELETE ON custom_fields FOR EACH ROW EXECUTE FUNCTION custom_field_removed();
--> statement-breakpoint

/* nach jeder Änderung: laufende Server laden die Felder neu (Zustellung erst beim Commit) */
CREATE OR REPLACE FUNCTION custom_fields_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('kraken_custom_fields', '');
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER custom_fields_changed AFTER INSERT OR UPDATE OR DELETE ON custom_fields FOR EACH STATEMENT EXECUTE FUNCTION custom_fields_changed();
--> statement-breakpoint

/* Werte prüfen und normalisieren; Argument = Modell */
CREATE OR REPLACE FUNCTION kraken_custom_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  f custom_fields;
  k text;
  v jsonb;
  t text;
  ok boolean;
BEGIN
  IF current_setting('kraken.custom_strip', true) = 'on' THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND NEW.custom IS NOT DISTINCT FROM OLD.custom THEN RETURN NEW; END IF;
  NEW.custom := coalesce(NEW.custom, '{}'::jsonb);
  IF jsonb_typeof(NEW.custom) <> 'object' THEN
    RAISE EXCEPTION 'Eigene Felder: Objekt erwartet' USING ERRCODE = 'KR400';
  END IF;
  FOR k IN SELECT jsonb_object_keys(NEW.custom) LOOP
    IF NOT EXISTS (SELECT 1 FROM custom_fields WHERE model = TG_ARGV[0] AND code = k) THEN
      RAISE EXCEPTION 'Unbekanntes eigenes Feld „%“', k USING ERRCODE = 'KR400';
    END IF;
  END LOOP;
  FOR f IN SELECT * FROM custom_fields WHERE model = TG_ARGV[0] AND active LOOP
    v := NEW.custom -> f.code;
    t := v #>> '{}';
    IF v IS NULL OR jsonb_typeof(v) = 'null' OR btrim(coalesce(t, '')) = '' THEN
      IF f.required THEN
        RAISE EXCEPTION '„%“ ist ein Pflichtfeld', f.label USING ERRCODE = 'KR400', HINT = 'x_' || f.code;
      END IF;
      NEW.custom := NEW.custom - f.code;
      CONTINUE;
    END IF;
    BEGIN
      CASE f.type
        WHEN 'int' THEN v := to_jsonb(t::int);
        WHEN 'decimal', 'money' THEN v := to_jsonb(round(t::numeric, coalesce(f.digits, 2))::text);
        WHEN 'bool' THEN v := to_jsonb(t::boolean);
        WHEN 'date' THEN v := to_jsonb(t::date::text);
        WHEN 'datetime' THEN v := to_jsonb(t::timestamptz);
        WHEN 'selection' THEN
          IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(f.options) o WHERE o ->> 0 = t) THEN
            RAISE EXCEPTION 'Ungültige Auswahl für „%“', f.label USING ERRCODE = 'KR400', HINT = 'x_' || f.code;
          END IF;
          v := to_jsonb(t);
        WHEN 'many2one' THEN
          EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE id = $1)', f.relation_table) INTO ok USING t::int;
          IF NOT ok THEN
            RAISE EXCEPTION '„%“: Datensatz % gibt es nicht', f.label, t USING ERRCODE = 'KR400', HINT = 'x_' || f.code;
          END IF;
          v := to_jsonb(t::int);
        ELSE
          t := btrim(t);
          IF length(t) > (CASE WHEN f.type = 'text' THEN 100000 ELSE 200 END) THEN
            RAISE EXCEPTION '„%“ ist zu lang', f.label USING ERRCODE = 'KR400', HINT = 'x_' || f.code;
          END IF;
          v := to_jsonb(t);
      END CASE;
    EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR datetime_field_overflow OR invalid_datetime_format THEN
      RAISE EXCEPTION 'Ungültiger Wert für „%“', f.label USING ERRCODE = 'KR400', HINT = 'x_' || f.code;
    END;
    NEW.custom := jsonb_set(NEW.custom, ARRAY[f.code], v);
  END LOOP;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE INDEX partners_custom_idx ON partners USING gin (custom jsonb_path_ops);
--> statement-breakpoint
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON partners FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('partner');
--> statement-breakpoint
CREATE INDEX departments_custom_idx ON departments USING gin (custom jsonb_path_ops);
--> statement-breakpoint
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON departments FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('department');
--> statement-breakpoint
CREATE INDEX employees_custom_idx ON employees USING gin (custom jsonb_path_ops);
--> statement-breakpoint
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON employees FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('employee');
--> statement-breakpoint
CREATE INDEX products_custom_idx ON products USING gin (custom jsonb_path_ops);
--> statement-breakpoint
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON products FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('product');
--> statement-breakpoint
CREATE INDEX vehicles_custom_idx ON vehicles USING gin (custom jsonb_path_ops);
--> statement-breakpoint
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON vehicles FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('vehicle');
--> statement-breakpoint
CREATE INDEX projects_custom_idx ON projects USING gin (custom jsonb_path_ops);
--> statement-breakpoint
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON projects FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('project');
--> statement-breakpoint
CREATE INDEX tasks_custom_idx ON tasks USING gin (custom jsonb_path_ops);
--> statement-breakpoint
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON tasks FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('task');
--> statement-breakpoint
CREATE INDEX assignments_custom_idx ON assignments USING gin (custom jsonb_path_ops);
--> statement-breakpoint
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON assignments FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('assignment');
--> statement-breakpoint
CREATE INDEX sale_orders_custom_idx ON sale_orders USING gin (custom jsonb_path_ops);
--> statement-breakpoint
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON sale_orders FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('sale_order');
--> statement-breakpoint
CREATE INDEX measurements_custom_idx ON measurements USING gin (custom jsonb_path_ops);
--> statement-breakpoint
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON measurements FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('measurement');
--> statement-breakpoint
CREATE INDEX invoices_custom_idx ON invoices USING gin (custom jsonb_path_ops);
--> statement-breakpoint
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON invoices FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('invoice');
--> statement-breakpoint
CREATE INDEX stock_locations_custom_idx ON stock_locations USING gin (custom jsonb_path_ops);
--> statement-breakpoint
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON stock_locations FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('stock_location');
--> statement-breakpoint
CREATE INDEX purchase_orders_custom_idx ON purchase_orders USING gin (custom jsonb_path_ops);
--> statement-breakpoint
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON purchase_orders FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('purchase_order');
--> statement-breakpoint
CREATE INDEX material_requests_custom_idx ON material_requests USING gin (custom jsonb_path_ops);
--> statement-breakpoint
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON material_requests FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('material_request');
--> statement-breakpoint
CREATE INDEX vendor_bills_custom_idx ON vendor_bills USING gin (custom jsonb_path_ops);
--> statement-breakpoint
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON vendor_bills FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('vendor_bill');
--> statement-breakpoint
CREATE INDEX business_areas_custom_idx ON business_areas USING gin (custom jsonb_path_ops);
--> statement-breakpoint
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON business_areas FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('business_area');
--> statement-breakpoint
CREATE INDEX devices_custom_idx ON devices USING gin (custom jsonb_path_ops);
--> statement-breakpoint
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON devices FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('device');
--> statement-breakpoint
CREATE INDEX leads_custom_idx ON leads USING gin (custom jsonb_path_ops);
--> statement-breakpoint
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON leads FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('lead');
