/* Dokumentvorlagen: eigene PDF-Dokumente je Bereich (z. B. Prüfbericht), aus Bausteinen zusammengesetzt (spec, geprüft in
   core/printDocument.ts). Gedruckt am Datensatz oder als Anhang einer Automatisierung („E-Mail“, actions[].document). */

CREATE TABLE print_documents (
  id serial PRIMARY KEY,
  name varchar(100) NOT NULL,
  model varchar(60) NOT NULL,
  spec jsonb NOT NULL DEFAULT '{}',
  sequence integer NOT NULL DEFAULT 10,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT print_documents_spec_ck CHECK (jsonb_typeof(spec) = 'object')
);
--> statement-breakpoint
CREATE UNIQUE INDEX print_documents_name_uq ON print_documents (model, lower(name)) WHERE active;
--> statement-breakpoint

/* Löschen, archivieren oder in einen anderen Bereich legen geht nicht, solange eine Automatisierung das Dokument verschickt */
CREATE OR REPLACE FUNCTION print_document_in_use() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  rule text;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.model = OLD.model AND (NEW.active OR NOT OLD.active) THEN RETURN NEW; END IF;
  SELECT a.name INTO rule FROM automations a
  WHERE a.spec -> 'actions' @> jsonb_build_array(jsonb_build_object('type', 'mail', 'document', OLD.id)) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'Die Automatisierung „%“ verschickt dieses Dokument – erst dort ein anderes wählen', rule USING ERRCODE = 'KR409';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
--> statement-breakpoint
CREATE TRIGGER print_document_in_use BEFORE UPDATE OR DELETE ON print_documents FOR EACH ROW EXECUTE FUNCTION print_document_in_use();
--> statement-breakpoint

/* laufende Server laden die Auswahl am Knopf „Drucken“ neu (wie eigene Felder) */
CREATE OR REPLACE FUNCTION print_documents_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('kraken_custom_fields', 'documents');
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER print_documents_changed AFTER INSERT OR UPDATE OR DELETE ON print_documents FOR EACH STATEMENT EXECUTE FUNCTION print_documents_changed();
--> statement-breakpoint

/* mit einem eigenen Bereich verschwinden auch seine Dokumente (vor custom_area_removing, das die Tabelle löscht) */
CREATE OR REPLACE FUNCTION custom_area_documents() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM print_documents WHERE model = OLD.model;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER custom_area_documents AFTER DELETE ON custom_areas FOR EACH ROW EXECUTE FUNCTION custom_area_documents();
