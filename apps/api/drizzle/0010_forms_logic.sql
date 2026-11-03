-- Formular-Baukasten: Versionen der Vorlagen, Prüfung der Daten, Sperre nach dem Abschließen, Suche im Inhalt.

ALTER TABLE "form_entries" ADD CONSTRAINT "form_entries_data_ck" CHECK (jsonb_typeof("data") = 'object');
--> statement-breakpoint
ALTER TABLE "form_entries" ADD CONSTRAINT "form_entries_state_ck" CHECK ("state" IN ('draft', 'done'));
--> statement-breakpoint
ALTER TABLE "form_templates" ADD CONSTRAINT "form_templates_schema_ck" CHECK (jsonb_typeof("schema" -> 'sections') = 'array');
--> statement-breakpoint
ALTER TABLE "form_templates" ADD CONSTRAINT "form_templates_applies_ck" CHECK ("applies_to" IN ('task', 'vehicle', 'none'));
--> statement-breakpoint
-- Volltextähnliche Suche im Inhalt, z. B. nach einer Fabriknummer: data @> '{"fabriknummer":"…"}'
CREATE INDEX "form_entries_data_gin" ON "form_entries" USING gin ("data" jsonb_path_ops);
--> statement-breakpoint

-- Jede Änderung der Felder = neue Version; die alte bleibt für bereits ausgefüllte Einträge erhalten
CREATE OR REPLACE FUNCTION form_template_versioning() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.schema IS NOT DISTINCT FROM OLD.schema THEN
      NEW.version := OLD.version;
      RETURN NEW;
    END IF;
    NEW.version := OLD.version + 1;
  ELSE
    NEW.version := 1;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER form_template_versioning BEFORE INSERT OR UPDATE ON form_templates FOR EACH ROW EXECUTE FUNCTION form_template_versioning();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION form_template_keep_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO form_template_versions (template_id, version, schema) VALUES (NEW.id, NEW.version, NEW.schema)
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER form_template_keep_version AFTER INSERT OR UPDATE OF schema ON form_templates FOR EACH ROW EXECUTE FUNCTION form_template_keep_version();
--> statement-breakpoint

-- Neuer Eintrag: aktuelle Version der Vorlage festhalten, Projekt aus der Aufgabe
CREATE OR REPLACE FUNCTION form_entry_defaults() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.template_id <> OLD.template_id THEN
    SELECT version INTO NEW.template_version FROM form_templates WHERE id = NEW.template_id;
  END IF;
  IF NEW.task_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.task_id IS DISTINCT FROM OLD.task_id) THEN
    SELECT project_id INTO NEW.project_id FROM tasks WHERE id = NEW.task_id;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER form_entry_defaults BEFORE INSERT OR UPDATE OF template_id, task_id ON form_entries FOR EACH ROW EXECUTE FUNCTION form_entry_defaults();
--> statement-breakpoint

-- Abgeschlossen = gesperrt (wie der unterschriebene Bautagesbericht)
CREATE OR REPLACE FUNCTION form_entry_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state = 'done' THEN
      RAISE EXCEPTION 'Das Formular % ist abgeschlossen und kann nicht gelöscht werden', OLD.number USING ERRCODE = 'KR409';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.state = 'done' AND NOT kraken_only_changed(to_jsonb(OLD), to_jsonb(NEW), ARRAY['active', 'updated_at', 'updated_by']) THEN
    RAISE EXCEPTION 'Das Formular % ist abgeschlossen und gesperrt', OLD.number USING ERRCODE = 'KR409';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER form_entry_guard BEFORE UPDATE OR DELETE ON form_entries FOR EACH ROW EXECUTE FUNCTION form_entry_guard();
--> statement-breakpoint

-- Fotos an abgeschlossenen Formularen bleiben, wie sie sind
CREATE OR REPLACE FUNCTION attachment_guard_forms() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  a_model text := CASE WHEN TG_OP = 'DELETE' THEN OLD.model ELSE NEW.model END;
  a_record int := CASE WHEN TG_OP = 'DELETE' THEN OLD.record_id ELSE NEW.record_id END;
BEGIN
  IF a_model = 'form_entry' AND EXISTS (SELECT 1 FROM form_entries WHERE id = a_record AND state = 'done') THEN
    RAISE EXCEPTION 'Das Formular ist abgeschlossen und gesperrt' USING ERRCODE = 'KR409';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER attachment_guard_forms BEFORE INSERT OR UPDATE OR DELETE ON attachments FOR EACH ROW EXECUTE FUNCTION attachment_guard_forms();
