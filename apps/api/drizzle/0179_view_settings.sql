/* Formulare und Listen anpassen (wie Odoo Studio), je Bereich eine Zeile:
   - form  Abschnitte mit Feldern in Reihenfolge, je Feld ausblenden, Pflicht, Bedingung, Vorbelegung, Hilfetext
   - list  Spalten in Reihenfolge und Standardsortierung
   Die API liest die Zeilen beim Start und nach jeder Änderung (LISTEN kraken_custom_fields, wie eigene Felder). */

CREATE TABLE view_settings (
  id serial PRIMARY KEY,
  model varchar(60) NOT NULL UNIQUE,
  name varchar(200) NOT NULL,
  form jsonb,
  list jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT view_settings_form_ck CHECK (form IS NULL OR jsonb_typeof(form) = 'object'),
  CONSTRAINT view_settings_list_ck CHECK (list IS NULL OR jsonb_typeof(list) = 'object')
);
--> statement-breakpoint

CREATE OR REPLACE FUNCTION view_settings_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('kraken_custom_fields', 'views');
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER view_settings_changed AFTER INSERT OR UPDATE OR DELETE ON view_settings FOR EACH STATEMENT EXECUTE FUNCTION view_settings_changed();
