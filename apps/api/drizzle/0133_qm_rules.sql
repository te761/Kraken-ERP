/* QM (Issue #22): Lesebestätigungen für später Hinzugekommene, Dokumente ohne Unternehmen für alle, Vier-Augen-Prinzip
   gegen die einreichende Person, „gültig ab“ nicht vor dem Freigabetag */
ALTER TABLE "qm_doc_versions" ADD COLUMN "submitted_by" integer;
--> statement-breakpoint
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
    IF NEW.state = 'draft' THEN NEW.submitted_by := NULL; END IF;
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
      -- wer einreicht, hat den Stand erzeugt (auch bei einer fremden, zurückgewiesenen Fassung) – Issue #22
      NEW.submitted_by := coalesce(NEW.updated_by, NEW.created_by);
      IF t.four_eyes AND NEW.approver_id IN (NEW.created_by, NEW.submitted_by) THEN
        RAISE EXCEPTION 'Vier-Augen-Prinzip: Wer die Version erstellt oder eingereicht hat, kann sie nicht selbst freigeben' USING ERRCODE = 'KR400', HINT = 'approverId';
      END IF;
      IF t.four_eyes AND NEW.state = 'review' AND NEW.reviewer_id = NEW.submitted_by THEN
        RAISE EXCEPTION 'Vier-Augen-Prinzip: Wer einreicht, prüft nicht selbst' USING ERRCODE = 'KR400', HINT = 'reviewerId';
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
      IF t.four_eyes AND NEW.approved_by IN (NEW.created_by, NEW.submitted_by) THEN
        RAISE EXCEPTION 'Vier-Augen-Prinzip: eigene Version nicht selbst freigeben' USING ERRCODE = 'KR400';
      END IF;
      -- „gültig ab“ nicht vor dem Freigabetag: der Stempel auf dem PDF würde sonst etwas Falsches behaupten (Issue #22)
      IF NEW.valid_from IS NOT NULL AND NEW.valid_from < kraken_local_day(now()) THEN
        RAISE EXCEPTION '„Gültig ab“ (%) liegt vor dem Freigabetag – heute oder später wählen', to_char(NEW.valid_from, 'DD.MM.YYYY')
          USING ERRCODE = 'KR400', HINT = 'validFrom';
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
CREATE OR REPLACE FUNCTION qm_audience(p_doc int) RETURNS int[] LANGUAGE sql STABLE AS $$
  SELECT coalesce(array_agg(DISTINCT u.id), '{}')
  FROM qm_documents d
  -- ohne Unternehmen: Leser aller Unternehmen (Issue #22)
  JOIN users u ON u.active AND u.id = ANY (kraken_users_with('qm.read', d.company_id))
  WHERE d.id = p_doc
    AND (d.read_all
      OR EXISTS (SELECT 1 FROM qm_document_departments x JOIN employees e ON e.department_id = x.department_id AND e.active
                 WHERE x.document_id = d.id AND e.user_id = u.id)
      OR EXISTS (SELECT 1 FROM qm_document_roles x JOIN user_roles ur ON ur.role_id = x.role_id
                 WHERE x.document_id = d.id AND ur.user_id = u.id));
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION qm_reminders() RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  r record;
  n int := 0;
  added int[];
BEGIN
  -- Lesebestätigungen nachlegen: wer seit der Freigabe in den Verteiler kam (neu eingestellt, neue Rolle oder Abteilung),
  -- bekommt die gültige Fassung zum Lesen – Frist ab heute (Issue #22)
  FOR r IN SELECT d.id, d.number, d.title, d.current_version_id, v.revision FROM qm_documents d JOIN qm_doc_versions v ON v.id = d.current_version_id
           WHERE d.state = 'valid' AND coalesce(d.read_confirm, true) AND v.state = 'released' LOOP
    WITH ins AS (
      INSERT INTO qm_read_receipts (version_id, document_id, user_id, due_on)
      SELECT r.current_version_id, r.id, u, kraken_local_day(now()) + 14 FROM unnest(qm_audience(r.id)) u
      WHERE NOT EXISTS (SELECT 1 FROM qm_read_receipts x WHERE x.version_id = r.current_version_id AND x.user_id = u)
      ON CONFLICT DO NOTHING RETURNING user_id)
    SELECT array_agg(user_id) INTO added FROM ins;
    IF coalesce(array_length(added, 1), 0) > 0 THEN
      PERFORM kraken_notify(added, 'Bitte lesen: ' || r.number || ' ' || r.title, 'Gültige Fassung ' || r.revision || ' – neu für Sie im Verteiler',
        '/qm/' || r.id, 'qm_read', 'qm_document', r.id);
      n := n + array_length(added, 1);
    END IF;
  END LOOP;
  FOR r IN SELECT * FROM qm_documents WHERE state = 'valid' AND NOT review_reminded AND next_review <= kraken_local_day(now()) + 30 LOOP
    PERFORM kraken_notify(ARRAY[coalesce(r.owner_id, r.created_by)], 'Wiedervorlage: ' || r.number || ' ' || r.title,
      'Prüfen bis ' || to_char(r.next_review, 'DD.MM.YYYY') || ' – „Geprüft, bleibt gültig“ oder neue Version', '/m/qm_document/' || r.id, 'qm_review', 'qm_document', r.id);
    UPDATE qm_documents SET review_reminded = true WHERE id = r.id;
    n := n + 1;
  END LOOP;
  FOR r IN SELECT rr.id, rr.user_id, d.id AS doc, d.number, d.title FROM qm_read_receipts rr JOIN qm_documents d ON d.id = rr.document_id
           WHERE rr.confirmed_at IS NULL AND NOT rr.reminded AND rr.due_on < kraken_local_day(now()) LOOP
    PERFORM kraken_notify(ARRAY[r.user_id], 'Erinnerung – bitte lesen: ' || r.number || ' ' || r.title, 'Die Frist für die Kenntnisnahme ist abgelaufen', '/qm/' || r.doc, 'qm_read', 'qm_document', r.doc);
    UPDATE qm_read_receipts SET reminded = true WHERE id = r.id;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
