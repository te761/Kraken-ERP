/* Löschen nur, solange nichts freigegeben ist – sonst „Außer Kraft setzen“ (Nachweis bleibt) */
CREATE OR REPLACE FUNCTION qm_delete_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'qm_documents' AND OLD.state <> 'draft' THEN
    RAISE EXCEPTION 'Ein freigegebenes Dokument lässt sich nicht löschen – bitte außer Kraft setzen' USING ERRCODE = 'KR409';
  END IF;
  IF TG_TABLE_NAME = 'qm_doc_versions' AND OLD.state <> 'draft' THEN
    RAISE EXCEPTION 'Nur Entwürfe lassen sich löschen' USING ERRCODE = 'KR409';
  END IF;
  RETURN OLD;
END $$;
--> statement-breakpoint
CREATE TRIGGER qm_delete_guard BEFORE DELETE ON qm_documents FOR EACH ROW EXECUTE FUNCTION qm_delete_guard();
--> statement-breakpoint
CREATE TRIGGER qm_delete_guard BEFORE DELETE ON qm_doc_versions FOR EACH ROW EXECUTE FUNCTION qm_delete_guard();
