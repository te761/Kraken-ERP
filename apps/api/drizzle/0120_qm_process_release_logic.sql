/* Prozess-Freigabe: der eingereichte Stand (Texte + Diagramm) gehört zur QM-Fassung und bleibt danach unveränderlich */
CREATE OR REPLACE FUNCTION qm_process_snapshot_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  st text;
BEGIN
  SELECT state INTO st FROM qm_doc_versions WHERE id = OLD.version_id;
  IF st IS NOT NULL AND st <> 'draft' THEN
    RAISE EXCEPTION 'Der Stand einer eingereichten oder freigegebenen Fassung ist unveränderlich' USING ERRCODE = 'KR409';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER qm_process_snapshot_guard BEFORE UPDATE OR DELETE ON qm_process_snapshots FOR EACH ROW EXECUTE FUNCTION qm_process_snapshot_guard();
--> statement-breakpoint

/* Dokumentart „Prozessbeschreibung“ gibt es seit der Dokumentenlenkung; falls sie gelöscht wurde, wieder anlegen */
INSERT INTO qm_doc_types (name, prefix, review_months, sequence) VALUES ('Prozessbeschreibung', 'PB', 24, 20) ON CONFLICT (prefix) DO NOTHING;
