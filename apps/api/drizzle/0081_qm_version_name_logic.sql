/* Fassungen mit lesbarem Namen („VA-003 Fassung 2“) */
CREATE OR REPLACE FUNCTION qm_version_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  t qm_doc_types;
  ok boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.revision := coalesce((SELECT max(revision) FROM qm_doc_versions WHERE document_id = NEW.document_id), 0) + 1;
    NEW.state := 'draft';
    NEW.name := (SELECT number FROM qm_documents WHERE id = NEW.document_id) || ' Fassung ' || NEW.revision;
    RETURN NEW;
  END IF;
  SELECT dt.* INTO t FROM qm_documents d JOIN qm_doc_types dt ON dt.id = d.type_id WHERE d.id = NEW.document_id;

  -- freigegebene, ersetzte und zurückgezogene Fassungen sind unveränderlich
  IF OLD.state IN ('released', 'superseded', 'withdrawn') THEN
    IF NOT (OLD.state = 'released' AND NEW.state IN ('superseded', 'withdrawn'))
       OR (to_jsonb(NEW) - 'state' - 'updated_at' - 'updated_by') IS DISTINCT FROM (to_jsonb(OLD) - 'state' - 'updated_at' - 'updated_by') THEN
      RAISE EXCEPTION 'Freigegebene Fassungen sind unveränderlich – bitte eine neue Version anlegen' USING ERRCODE = 'KR409';
    END IF;
    RETURN NEW;
  END IF;
  -- in Prüfung/Freigabe bleibt der Inhalt stehen
  IF OLD.state IN ('review', 'approval') AND (NEW.content IS DISTINCT FROM OLD.content OR NEW.file_id IS DISTINCT FROM OLD.file_id
      OR NEW.content_kind IS DISTINCT FROM OLD.content_kind OR NEW.change_reason IS DISTINCT FROM OLD.change_reason) THEN
    RAISE EXCEPTION 'Während Prüfung und Freigabe lässt sich der Inhalt nicht ändern – erst zurückweisen' USING ERRCODE = 'KR409', HINT = 'content';
  END IF;

  IF NEW.state IS DISTINCT FROM OLD.state THEN
    ok := (OLD.state, NEW.state) IN (('draft', 'review'), ('draft', 'approval'), ('review', 'approval'), ('review', 'draft'), ('approval', 'released'), ('approval', 'draft'));
    IF NOT ok THEN
      RAISE EXCEPTION 'Dieser Schritt ist hier nicht möglich (% → %)', OLD.state, NEW.state USING ERRCODE = 'KR409';
    END IF;
    IF NEW.state IN ('review', 'approval') AND OLD.state = 'draft' THEN
      IF NEW.approver_id IS NULL THEN
        RAISE EXCEPTION 'Bitte angeben, wer freigibt' USING ERRCODE = 'KR400', HINT = 'approverId';
      END IF;
      IF NEW.content_kind = 'text' AND coalesce(btrim(regexp_replace(NEW.content, '<[^>]+>', '', 'g')), '') = '' THEN
        RAISE EXCEPTION 'Der Text ist leer' USING ERRCODE = 'KR400', HINT = 'content';
      END IF;
      IF NEW.content_kind = 'file' AND NEW.file_id IS NULL THEN
        RAISE EXCEPTION 'Bitte zuerst die Datei (Word, Excel oder PDF) an diese Version hängen' USING ERRCODE = 'KR400', HINT = 'fileId';
      END IF;
      IF NEW.revision > 1 AND coalesce(btrim(NEW.change_reason), '') = '' THEN
        RAISE EXCEPTION 'Bitte den Änderungsgrund angeben' USING ERRCODE = 'KR400', HINT = 'changeReason';
      END IF;
      IF t.four_eyes AND NEW.approver_id = NEW.created_by THEN
        RAISE EXCEPTION 'Vier-Augen-Prinzip: Wer die Version erstellt hat, kann sie nicht selbst freigeben' USING ERRCODE = 'KR400', HINT = 'approverId';
      END IF;
      IF NEW.state = 'review' AND NEW.reviewer_id IS NULL THEN
        RAISE EXCEPTION 'Bitte angeben, wer prüft' USING ERRCODE = 'KR400', HINT = 'reviewerId';
      END IF;
      NEW.submitted_at := now();
    END IF;
    IF OLD.state = 'review' AND NEW.state = 'approval' THEN
      IF NEW.reviewed_by IS DISTINCT FROM NEW.reviewer_id THEN
        RAISE EXCEPTION 'Nur die eingetragene Person kann die Prüfung bestätigen' USING ERRCODE = 'KR400';
      END IF;
      NEW.reviewed_at := now();
    END IF;
    IF NEW.state = 'released' THEN
      IF NEW.approved_by IS DISTINCT FROM NEW.approver_id THEN
        RAISE EXCEPTION 'Nur die eingetragene Person kann freigeben' USING ERRCODE = 'KR400';
      END IF;
      IF t.four_eyes AND NEW.approved_by = NEW.created_by THEN
        RAISE EXCEPTION 'Vier-Augen-Prinzip: eigene Version nicht selbst freigeben' USING ERRCODE = 'KR400';
      END IF;
      IF NEW.content_hash IS NULL THEN
        RAISE EXCEPTION 'Freigabe ohne Prüfsumme' USING ERRCODE = 'KR400';
      END IF;
      NEW.approved_at := now();
      NEW.valid_from := coalesce(NEW.valid_from, kraken_local_day(now()));
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
ALTER TABLE qm_doc_versions DISABLE TRIGGER qm_version_guard;
--> statement-breakpoint
UPDATE qm_doc_versions v SET name = d.number || ' Fassung ' || v.revision FROM qm_documents d WHERE d.id = v.document_id AND v.name IS NULL;
--> statement-breakpoint
ALTER TABLE qm_doc_versions ENABLE TRIGGER qm_version_guard;
