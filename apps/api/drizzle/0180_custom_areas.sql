/* Eigene Bereiche (wie Odoo Studio „neue App“): Administratoren legen in der Oberfläche ganze Bereiche an, z. B. Prüfberichte.
   Je Bereich eine eigene Tabelle x_<kürzel> mit wenigen festen Spalten (Name, Nummer, Phase, Datum, Verantwortlich, Unternehmen);
   alle weiteren Felder sind eigene Felder (custom_fields, Werte im JSONB custom). Die Datenbank legt die Tabelle beim Anlegen
   des Bereichs an, prüft Phasen und Pflichtangaben je Datensatz und räumt beim Löschen auf (nur leere Bereiche).
   Dazu: eigene Verweisfelder können beim verknüpften Datensatz als Liste erscheinen (custom_fields.show_on_target). */

CREATE TABLE custom_areas (
  id serial PRIMARY KEY,
  code varchar(40) NOT NULL UNIQUE,
  model varchar(50) NOT NULL UNIQUE,
  label varchar(100) NOT NULL,
  label_plural varchar(100) NOT NULL,
  app varchar(60) NOT NULL,
  icon varchar(30),
  name_label varchar(60) NOT NULL DEFAULT 'Bezeichnung',
  number_prefix varchar(20),
  stages_text text,
  stages jsonb,
  with_date boolean NOT NULL DEFAULT false,
  with_user boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT custom_areas_code_ck CHECK (code ~ '^[a-z][a-z0-9_]{0,39}$'),
  CONSTRAINT custom_areas_model_ck CHECK (model = 'x_' || code),
  CONSTRAINT custom_areas_stages_ck CHECK (stages IS NULL OR jsonb_typeof(stages) = 'array')
);
--> statement-breakpoint

/* Rollen mit Zugriff: lesen, anlegen, bearbeiten (Löschen und Feineres in den Rollen) */
CREATE TABLE custom_area_roles (
  area_id integer NOT NULL REFERENCES custom_areas(id) ON DELETE CASCADE,
  role_id integer NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  PRIMARY KEY (area_id, role_id)
);
--> statement-breakpoint

ALTER TABLE custom_fields ADD COLUMN show_on_target boolean NOT NULL DEFAULT false;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION custom_area_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  line text;
  v text;
  l text;
  opts jsonb := '[]'::jsonb;
  used record;
BEGIN
  NEW.label := btrim(coalesce(NEW.label, ''));
  NEW.label_plural := btrim(coalesce(NEW.label_plural, ''));
  NEW.app := btrim(coalesce(NEW.app, ''));
  NEW.name_label := coalesce(nullif(btrim(NEW.name_label), ''), 'Bezeichnung');
  NEW.number_prefix := nullif(btrim(NEW.number_prefix), '');
  IF NEW.label_plural = '' THEN
    RAISE EXCEPTION 'Bitte den Namen im Menü angeben' USING ERRCODE = 'KR400', HINT = 'labelPlural';
  END IF;
  IF NEW.label = '' THEN
    RAISE EXCEPTION 'Bitte angeben, wie ein einzelner Datensatz heißt' USING ERRCODE = 'KR400', HINT = 'label';
  END IF;
  IF NEW.app = '' THEN
    RAISE EXCEPTION 'Bitte das Menü angeben' USING ERRCODE = 'KR400', HINT = 'app';
  END IF;
  NEW.code := coalesce(nullif(btrim(NEW.code), ''), left(kraken_slug(NEW.label), 40));
  IF NEW.code !~ '^[a-z]' THEN NEW.code := left('b_' || NEW.code, 40); END IF;
  IF NEW.code !~ '^[a-z][a-z0-9_]{0,39}$' THEN
    RAISE EXCEPTION 'Kürzel: Kleinbuchstaben, Ziffern und _' USING ERRCODE = 'KR400', HINT = 'code';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.code IS DISTINCT FROM OLD.code THEN
    RAISE EXCEPTION 'Das Kürzel lässt sich nicht ändern (daran hängen Tabelle, Rechte und Adressen)' USING ERRCODE = 'KR409', HINT = 'code';
  END IF;
  NEW.model := 'x_' || NEW.code;
  IF TG_OP = 'INSERT' AND to_regclass(NEW.model) IS NOT NULL THEN
    RAISE EXCEPTION 'Das Kürzel „%“ ist schon vergeben', NEW.code USING ERRCODE = 'KR409', HINT = 'code';
  END IF;

  -- Phasen aus dem Text: je Zeile „wert=Bezeichnung“ oder nur die Bezeichnung
  FOR line IN SELECT btrim(x) FROM regexp_split_to_table(coalesce(NEW.stages_text, ''), E'\\r?\\n') x LOOP
    CONTINUE WHEN line = '';
    IF position('=' IN line) > 0 THEN
      v := btrim(split_part(line, '=', 1));
      l := btrim(substr(line, position('=' IN line) + 1));
    ELSE
      v := left(kraken_slug(line), 60);
      l := line;
    END IF;
    IF v = '' OR l = '' THEN
      RAISE EXCEPTION 'Phase „%“ unvollständig', line USING ERRCODE = 'KR400', HINT = 'stagesText';
    END IF;
    IF length(v) > 60 OR length(l) > 100 THEN
      RAISE EXCEPTION 'Phase „%“ ist zu lang', line USING ERRCODE = 'KR400', HINT = 'stagesText';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(opts) o WHERE o ->> 0 = v) THEN
      RAISE EXCEPTION 'Phase „%“ doppelt', l USING ERRCODE = 'KR400', HINT = 'stagesText';
    END IF;
    opts := opts || jsonb_build_array(jsonb_build_array(v, l));
  END LOOP;
  IF jsonb_array_length(opts) > 30 THEN
    RAISE EXCEPTION 'Höchstens 30 Phasen' USING ERRCODE = 'KR400', HINT = 'stagesText';
  END IF;
  NEW.stages := CASE WHEN jsonb_array_length(opts) > 0 THEN opts END;

  -- weggefallene Phasen dürfen an keinem Datensatz mehr stehen
  IF TG_OP = 'UPDATE' THEN
    EXECUTE format(
      'SELECT stage, count(*) AS n FROM %I WHERE stage IS NOT NULL AND NOT (stage = ANY ($1)) GROUP BY stage ORDER BY 2 DESC LIMIT 1',
      NEW.model)
      INTO used
      USING ARRAY(SELECT o ->> 0 FROM jsonb_array_elements(coalesce(NEW.stages, '[]'::jsonb)) o);
    IF used.stage IS NOT NULL THEN
      RAISE EXCEPTION 'Die Phase „%“ ist noch bei % gesetzt – erst dort ändern', used.stage,
        CASE WHEN used.n = 1 THEN 'einem Datensatz' ELSE used.n || ' Datensätzen' END USING ERRCODE = 'KR409', HINT = 'stagesText';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER custom_area_guard BEFORE INSERT OR UPDATE ON custom_areas FOR EACH ROW EXECUTE FUNCTION custom_area_guard();
--> statement-breakpoint

/* Datensatz eines eigenen Bereichs prüfen; Argument = Modell (x_<kürzel>) */
CREATE OR REPLACE FUNCTION kraken_area_row() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  a custom_areas;
BEGIN
  SELECT * INTO a FROM custom_areas WHERE model = TG_ARGV[0];
  NEW.name := btrim(coalesce(NEW.name, ''));
  IF NEW.name = '' THEN
    RAISE EXCEPTION '„%“ ist ein Pflichtfeld', coalesce(a.name_label, 'Bezeichnung') USING ERRCODE = 'KR400', HINT = 'name';
  END IF;
  IF NEW.stage IS NULL AND TG_OP = 'INSERT' AND a.stages IS NOT NULL THEN
    NEW.stage := a.stages -> 0 ->> 0;
  END IF;
  IF NEW.stage IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.stage IS DISTINCT FROM OLD.stage)
     AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(a.stages, '[]'::jsonb)) o WHERE o ->> 0 = NEW.stage) THEN
    RAISE EXCEPTION 'Phase „%“ gibt es nicht', NEW.stage USING ERRCODE = 'KR400', HINT = 'stage';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint

/* neuer Bereich: Tabelle mit festen Spalten, Prüfungen, Ereignissen für Automatisierungen und Nummernkreis */
CREATE OR REPLACE FUNCTION custom_area_created() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  t text := NEW.model;
  last_id integer;
BEGIN
  EXECUTE format($f$
    CREATE TABLE %1$I (
      id serial PRIMARY KEY,
      company_id integer REFERENCES companies(id),
      name varchar(200) NOT NULL,
      number varchar(40),
      stage varchar(60),
      date date,
      user_id integer REFERENCES users(id) ON DELETE SET NULL,
      active boolean NOT NULL DEFAULT true,
      custom jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by integer,
      updated_at timestamptz NOT NULL DEFAULT now(),
      updated_by integer
    )$f$, t);
  EXECUTE format('CREATE UNIQUE INDEX %I ON %I (number) WHERE number IS NOT NULL', t || '_number_uq', t);
  EXECUTE format('CREATE INDEX %I ON %I (company_id)', t || '_company_idx', t);
  EXECUTE format('CREATE INDEX %I ON %I USING gin (custom jsonb_path_ops)', t || '_custom_idx', t);
  EXECUTE format('CREATE TRIGGER kraken_area_row BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION kraken_area_row(%L)', t, t);
  EXECUTE format('CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON %I FOR EACH ROW EXECUTE FUNCTION kraken_custom_check(%L)', t, t);
  EXECUTE format('CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION kraken_emit_event(%L)', t, t);
  -- gab es den Bereich schon einmal (gelöscht und neu angelegt): Nummern nicht wiederverwenden – Verlauf, Notizen und
  -- Dateien hängen an Modell und Nummer und bleiben (GoBD)
  SELECT greatest(
      (SELECT max(record_id) FROM audit_log WHERE model = t),
      (SELECT max(record_id) FROM messages WHERE model = t),
      (SELECT max(record_id) FROM attachments WHERE model = t))
    INTO last_id;
  IF last_id IS NOT NULL THEN
    PERFORM setval(pg_get_serial_sequence(t, 'id'), last_id);
  END IF;
  IF NEW.number_prefix IS NOT NULL THEN
    INSERT INTO sequences (code, name, prefix, padding)
    VALUES (t, NEW.label_plural, NEW.number_prefix, 4)
    ON CONFLICT (code) DO UPDATE SET prefix = EXCLUDED.prefix, name = EXCLUDED.name, active = true;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER custom_area_created AFTER INSERT ON custom_areas FOR EACH ROW EXECUTE FUNCTION custom_area_created();
--> statement-breakpoint

/* Präfix geändert oder neu: Nummernkreis nachziehen (vergebene Nummern bleiben) */
CREATE OR REPLACE FUNCTION custom_area_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.number_prefix IS NOT NULL AND (NEW.number_prefix IS DISTINCT FROM OLD.number_prefix OR NEW.label_plural IS DISTINCT FROM OLD.label_plural) THEN
    INSERT INTO sequences (code, name, prefix, padding)
    VALUES (NEW.model, NEW.label_plural, NEW.number_prefix, 4)
    ON CONFLICT (code) DO UPDATE SET prefix = EXCLUDED.prefix, name = EXCLUDED.name, active = true;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER custom_area_changed AFTER UPDATE ON custom_areas FOR EACH ROW EXECUTE FUNCTION custom_area_changed();
--> statement-breakpoint

/* Bereich löschen: nur leer und ohne Verweise; dann Felder, Einrichtung, Rechte, Nummernkreis und Tabelle entfernen */
CREATE OR REPLACE FUNCTION custom_area_removing() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  n bigint;
  r record;
BEGIN
  EXECUTE format('SELECT count(*) FROM %I', OLD.model) INTO n;
  IF n > 0 THEN
    RAISE EXCEPTION 'In „%“ gibt es noch % – erst löschen, dann den Bereich', OLD.label_plural,
      CASE WHEN n = 1 THEN 'einen Datensatz' ELSE n || ' Datensätze' END USING ERRCODE = 'KR409';
  END IF;
  SELECT f.label, f.model INTO r FROM custom_fields f WHERE f.relation = OLD.model AND f.model <> OLD.model LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'Das eigene Feld „%“ (%) verweist auf diesen Bereich – erst das Feld löschen', r.label, r.model USING ERRCODE = 'KR409';
  END IF;
  SELECT a.name INTO r FROM automations a WHERE a.model = OLD.model LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'Die Automatisierung „%“ gehört zu diesem Bereich – erst die Automatisierung löschen', r.name USING ERRCODE = 'KR409';
  END IF;
  DELETE FROM custom_fields WHERE model = OLD.model;
  DELETE FROM view_settings WHERE model = OLD.model;
  DELETE FROM terms WHERE model = OLD.model;
  DELETE FROM sequences WHERE code = OLD.model;
  UPDATE roles SET permissions = ARRAY(SELECT p FROM unnest(permissions) p WHERE p NOT LIKE OLD.model || '.%')
  WHERE EXISTS (SELECT 1 FROM unnest(permissions) p WHERE p LIKE OLD.model || '.%');
  EXECUTE format('DROP TABLE %I', OLD.model);
  RETURN OLD;
END $$;
--> statement-breakpoint
CREATE TRIGGER custom_area_removing BEFORE DELETE ON custom_areas FOR EACH ROW EXECUTE FUNCTION custom_area_removing();
--> statement-breakpoint

/* Rollen mit Zugriff: Rechte in der Rolle eintragen bzw. wieder entfernen */
CREATE OR REPLACE FUNCTION custom_area_role_link() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  m text;
  perms text[];
BEGIN
  SELECT model INTO m FROM custom_areas WHERE id = coalesce(NEW.area_id, OLD.area_id);
  IF m IS NULL THEN RETURN NULL; END IF; -- Bereich wird gelöscht: Rechte entfernt custom_area_removing
  perms := ARRAY[m || '.read', m || '.create', m || '.write'];
  IF TG_OP = 'INSERT' THEN
    UPDATE roles SET permissions = ARRAY(SELECT DISTINCT p FROM unnest(permissions || perms) p ORDER BY 1) WHERE id = NEW.role_id;
  ELSE
    UPDATE roles SET permissions = ARRAY(SELECT p FROM unnest(permissions) p WHERE NOT (p = ANY (perms))) WHERE id = OLD.role_id;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER custom_area_role_link AFTER INSERT OR DELETE ON custom_area_roles FOR EACH ROW EXECUTE FUNCTION custom_area_role_link();
--> statement-breakpoint

/* nach jeder Änderung: laufende Server laden Bereiche, Felder und Einrichtung neu (Zustellung erst beim Commit) */
CREATE OR REPLACE FUNCTION custom_areas_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('kraken_custom_fields', 'areas');
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER custom_areas_changed AFTER INSERT OR UPDATE OR DELETE ON custom_areas FOR EACH STATEMENT EXECUTE FUNCTION custom_areas_changed();
