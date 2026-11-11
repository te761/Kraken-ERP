/* ───────────── QM: Dokumentenlenkung ─────────────
   Nummern je Dokumentart, Fassungen mit festem Ablauf (Entwurf → Prüfung → Freigabe → gültig → ersetzt),
   Vier-Augen-Prinzip, freigegebene Fassungen unveränderlich, Lesebestätigungen, Wiedervorlage. */

ALTER TABLE qm_documents ADD CONSTRAINT qm_documents_state_chk CHECK (state IN ('draft', 'valid', 'withdrawn'));
--> statement-breakpoint
ALTER TABLE qm_doc_versions ADD CONSTRAINT qm_doc_versions_state_chk CHECK (state IN ('draft', 'review', 'approval', 'released', 'superseded', 'withdrawn'));
--> statement-breakpoint
ALTER TABLE qm_doc_versions ADD CONSTRAINT qm_doc_versions_kind_chk CHECK (content_kind IN ('text', 'file'));
--> statement-breakpoint
ALTER TABLE qm_doc_types ADD CONSTRAINT qm_doc_types_prefix_chk CHECK (prefix ~ '^[A-Z0-9]{1,10}$');
--> statement-breakpoint
ALTER TABLE qm_doc_types ADD CONSTRAINT qm_doc_types_review_chk CHECK (review_months BETWEEN 1 AND 120);
--> statement-breakpoint

CREATE OR REPLACE FUNCTION qm_document_defaults() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  t qm_doc_types;
BEGIN
  SELECT * INTO t FROM qm_doc_types WHERE id = NEW.type_id;
  IF TG_OP = 'INSERT' THEN
    IF NEW.number IS NULL THEN
      -- laufende Nummer je Art: VA-001, VA-002 …
      PERFORM pg_advisory_xact_lock(hashtext('qm_doc_number:' || t.prefix));
      NEW.number := t.prefix || '-' || lpad((coalesce((SELECT max(substring(number FROM '^' || t.prefix || '-(\d+)$')::int) FROM qm_documents), 0) + 1)::text, 3, '0');
    END IF;
    NEW.owner_id := coalesce(NEW.owner_id, NEW.created_by);
    NEW.review_months := coalesce(NEW.review_months, t.review_months);
    NEW.read_confirm := coalesce(NEW.read_confirm, t.read_confirm);
  ELSIF NEW.type_id IS DISTINCT FROM OLD.type_id AND OLD.state <> 'draft' THEN
    RAISE EXCEPTION 'Die Dokumentart eines freigegebenen Dokuments lässt sich nicht ändern (Nummer bleibt)' USING ERRCODE = 'KR409', HINT = 'typeId';
  END IF;
  -- Wiedervorlage folgt der Prüffrist
  IF TG_OP = 'UPDATE' AND NEW.review_months IS DISTINCT FROM OLD.review_months AND NEW.valid_since IS NOT NULL THEN
    NEW.next_review := (NEW.valid_since + make_interval(months => NEW.review_months))::date;
    NEW.review_reminded := false;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER qm_document_defaults BEFORE INSERT OR UPDATE ON qm_documents FOR EACH ROW EXECUTE FUNCTION qm_document_defaults();
--> statement-breakpoint

/* Wer eine Fassung lesen muss: Mitarbeitende mit QM-Leserecht – alle oder aus Verteiler-Abteilungen/-Rollen */
CREATE OR REPLACE FUNCTION qm_audience(p_doc int) RETURNS int[] LANGUAGE sql STABLE AS $$
  SELECT coalesce(array_agg(DISTINCT u.id), '{}')
  FROM qm_documents d
  JOIN users u ON u.active AND u.id = ANY (kraken_users_with('qm.read', coalesce(d.company_id, 1)))
  WHERE d.id = p_doc
    AND (d.read_all
      OR EXISTS (SELECT 1 FROM qm_document_departments x JOIN employees e ON e.department_id = x.department_id AND e.active
                 WHERE x.document_id = d.id AND e.user_id = u.id)
      OR EXISTS (SELECT 1 FROM qm_document_roles x JOIN user_roles ur ON ur.role_id = x.role_id
                 WHERE x.document_id = d.id AND ur.user_id = u.id));
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION qm_version_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  t qm_doc_types;
  ok boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.revision := coalesce((SELECT max(revision) FROM qm_doc_versions WHERE document_id = NEW.document_id), 0) + 1;
    NEW.state := 'draft';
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
CREATE TRIGGER qm_version_guard BEFORE INSERT OR UPDATE ON qm_doc_versions FOR EACH ROW EXECUTE FUNCTION qm_version_guard();
--> statement-breakpoint

/* nur eine offene (nicht freigegebene) Fassung je Dokument */
CREATE UNIQUE INDEX qm_doc_versions_open_uq ON qm_doc_versions (document_id) WHERE state IN ('draft', 'review', 'approval');
--> statement-breakpoint

CREATE OR REPLACE FUNCTION qm_version_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  d qm_documents;
  v_users int[];
BEGIN
  IF NEW.state IS NOT DISTINCT FROM OLD.state THEN RETURN NULL; END IF;
  SELECT * INTO d FROM qm_documents WHERE id = NEW.document_id;
  IF NEW.state = 'review' THEN
    PERFORM kraken_notify(ARRAY[NEW.reviewer_id], 'Bitte prüfen: ' || d.number || ' ' || d.title, 'Fassung ' || NEW.revision || coalesce(' – ' || NEW.change_reason, ''),
      '/m/qm_doc_version/' || NEW.id, 'qm_review', 'qm_doc_version', NEW.id);
  ELSIF NEW.state = 'approval' THEN
    PERFORM kraken_notify(ARRAY[NEW.approver_id], 'Bitte freigeben: ' || d.number || ' ' || d.title, 'Fassung ' || NEW.revision || coalesce(' – ' || NEW.change_reason, ''),
      '/m/qm_doc_version/' || NEW.id, 'qm_review', 'qm_doc_version', NEW.id);
  ELSIF NEW.state = 'draft' AND OLD.state IN ('review', 'approval') THEN
    PERFORM kraken_notify(ARRAY[NEW.created_by], 'Zurückgewiesen: ' || d.number || ' ' || d.title, coalesce(NEW.last_comment, ''),
      '/m/qm_doc_version/' || NEW.id, 'qm_review', 'qm_doc_version', NEW.id);
  ELSIF NEW.state = 'released' THEN
    -- vorherige gültige Fassung wird ersetzt, offene Lesebestätigungen dafür entfallen
    UPDATE qm_doc_versions SET state = 'superseded', updated_at = now() WHERE document_id = NEW.document_id AND state = 'released' AND id <> NEW.id;
    DELETE FROM qm_read_receipts WHERE document_id = NEW.document_id AND confirmed_at IS NULL AND version_id <> NEW.id;
    UPDATE qm_documents SET state = 'valid', current_version_id = NEW.id, valid_since = NEW.valid_from,
      next_review = (NEW.valid_from + make_interval(months => coalesce(review_months, 24)))::date, review_reminded = false, updated_at = now()
      WHERE id = NEW.document_id;
    IF coalesce(d.read_confirm, true) THEN
      INSERT INTO qm_read_receipts (version_id, document_id, user_id, due_on)
      SELECT NEW.id, NEW.document_id, u, kraken_local_day(now()) + 14 FROM unnest(qm_audience(NEW.document_id)) u
      ON CONFLICT DO NOTHING;
      v_users := ARRAY(SELECT user_id FROM qm_read_receipts WHERE version_id = NEW.id);
      IF coalesce(array_length(v_users, 1), 0) > 0 THEN
        PERFORM kraken_notify(v_users, 'Bitte lesen: ' || d.number || ' ' || d.title, 'Neue Fassung ' || NEW.revision || ' gültig ab ' || to_char(NEW.valid_from, 'DD.MM.YYYY') || coalesce(' – ' || NEW.change_reason, ''),
          '/qm/' || d.id, 'qm_read', 'qm_document', d.id);
      END IF;
    END IF;
    PERFORM kraken_notify(array_remove(ARRAY[NEW.created_by, d.owner_id], NEW.approved_by), 'Freigegeben: ' || d.number || ' ' || d.title, 'Fassung ' || NEW.revision || ' gültig ab ' || to_char(NEW.valid_from, 'DD.MM.YYYY'),
      '/m/qm_document/' || d.id, 'qm_review', 'qm_document', d.id);
  ELSIF NEW.state = 'withdrawn' THEN
    DELETE FROM qm_read_receipts WHERE version_id = NEW.id AND confirmed_at IS NULL;
    UPDATE qm_documents SET state = 'withdrawn', next_review = NULL, updated_at = now() WHERE id = NEW.document_id;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER qm_version_changed AFTER UPDATE OF state ON qm_doc_versions FOR EACH ROW EXECUTE FUNCTION qm_version_changed();
--> statement-breakpoint

/* Anhänge einer Fassung nur im Entwurf änderbar (das erzeugte PDF legt Kraken selbst ab) */
CREATE OR REPLACE FUNCTION qm_attachment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r attachments;
  s text;
BEGIN
  r := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  IF r.model <> 'qm_doc_version' OR coalesce(r.purpose, '') = 'qm_pdf' THEN RETURN r; END IF;
  SELECT state INTO s FROM qm_doc_versions WHERE id = r.record_id;
  IF s IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'Dateien einer Fassung lassen sich nur im Entwurf ändern' USING ERRCODE = 'KR409';
  END IF;
  RETURN r;
END $$;
--> statement-breakpoint
CREATE TRIGGER qm_attachment_guard BEFORE INSERT OR DELETE ON attachments FOR EACH ROW EXECUTE FUNCTION qm_attachment_guard();
--> statement-breakpoint

/* täglich: Wiedervorlage 30 Tage vorher an die verantwortliche Person, offene Lesebestätigungen nach Frist erinnern */
CREATE OR REPLACE FUNCTION qm_reminders() RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  r record;
  n int := 0;
BEGIN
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
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON qm_documents FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('qm_document');
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON qm_doc_versions FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('qm_doc_version');
--> statement-breakpoint
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON qm_documents FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('qm_document');
--> statement-breakpoint

INSERT INTO qm_doc_types (name, prefix, review_months, sequence) VALUES
  ('Handbuch', 'HB', 36, 10),
  ('Prozessbeschreibung', 'PB', 24, 20),
  ('Verfahrensanweisung', 'VA', 24, 30),
  ('Arbeitsanweisung', 'AA', 24, 40),
  ('Betriebsanweisung', 'BA', 12, 50),
  ('Formular / Vorlage', 'FB', 36, 60),
  ('Checkliste', 'CL', 36, 70),
  ('Externes Dokument', 'EXT', 12, 80);
--> statement-breakpoint
INSERT INTO qm_chapters (standard, code, title, sequence) VALUES
  ('ISO 9001:2015', '4', 'Kontext der Organisation', 10),
  ('ISO 9001:2015', '4.1', 'Verstehen der Organisation und ihres Kontextes', 20),
  ('ISO 9001:2015', '4.2', 'Verstehen der Erfordernisse und Erwartungen interessierter Parteien', 30),
  ('ISO 9001:2015', '4.3', 'Festlegen des Anwendungsbereichs des Qualitätsmanagementsystems', 40),
  ('ISO 9001:2015', '4.4', 'Qualitätsmanagementsystem und seine Prozesse', 50),
  ('ISO 9001:2015', '5', 'Führung', 60),
  ('ISO 9001:2015', '5.1', 'Führung und Verpflichtung', 70),
  ('ISO 9001:2015', '5.2', 'Politik', 80),
  ('ISO 9001:2015', '5.3', 'Rollen, Verantwortlichkeiten und Befugnisse in der Organisation', 90),
  ('ISO 9001:2015', '6', 'Planung', 100),
  ('ISO 9001:2015', '6.1', 'Maßnahmen zum Umgang mit Risiken und Chancen', 110),
  ('ISO 9001:2015', '6.2', 'Qualitätsziele und Planung zu deren Erreichung', 120),
  ('ISO 9001:2015', '6.3', 'Planung von Änderungen', 130),
  ('ISO 9001:2015', '7', 'Unterstützung', 140),
  ('ISO 9001:2015', '7.1', 'Ressourcen', 150),
  ('ISO 9001:2015', '7.2', 'Kompetenz', 160),
  ('ISO 9001:2015', '7.3', 'Bewusstsein', 170),
  ('ISO 9001:2015', '7.4', 'Kommunikation', 180),
  ('ISO 9001:2015', '7.5', 'Dokumentierte Information', 190),
  ('ISO 9001:2015', '8', 'Betrieb', 200),
  ('ISO 9001:2015', '8.1', 'Betriebliche Planung und Steuerung', 210),
  ('ISO 9001:2015', '8.2', 'Anforderungen an Produkte und Dienstleistungen', 220),
  ('ISO 9001:2015', '8.3', 'Entwicklung von Produkten und Dienstleistungen', 230),
  ('ISO 9001:2015', '8.4', 'Steuerung von extern bereitgestellten Prozessen, Produkten und Dienstleistungen', 240),
  ('ISO 9001:2015', '8.5', 'Produktion und Dienstleistungserbringung', 250),
  ('ISO 9001:2015', '8.6', 'Freigabe von Produkten und Dienstleistungen', 260),
  ('ISO 9001:2015', '8.7', 'Steuerung nichtkonformer Ergebnisse', 270),
  ('ISO 9001:2015', '9', 'Bewertung der Leistung', 280),
  ('ISO 9001:2015', '9.1', 'Überwachung, Messung, Analyse und Bewertung', 290),
  ('ISO 9001:2015', '9.2', 'Internes Audit', 300),
  ('ISO 9001:2015', '9.3', 'Managementbewertung', 310),
  ('ISO 9001:2015', '10', 'Verbesserung', 320),
  ('ISO 9001:2015', '10.1', 'Allgemeines', 330),
  ('ISO 9001:2015', '10.2', 'Nichtkonformität und Korrekturmaßnahmen', 340),
  ('ISO 9001:2015', '10.3', 'Fortlaufende Verbesserung', 350);
--> statement-breakpoint
INSERT INTO qm_chapters (standard, code, title, sequence) VALUES
  ('ISO 45001:2018', '4', 'Kontext der Organisation', 10),
  ('ISO 45001:2018', '4.1', 'Verstehen der Organisation und ihres Kontextes', 20),
  ('ISO 45001:2018', '4.2', 'Verstehen der Erfordernisse und Erwartungen von Beschäftigten und anderen interessierten Parteien', 30),
  ('ISO 45001:2018', '4.3', 'Festlegen des Anwendungsbereichs des SGA-Managementsystems', 40),
  ('ISO 45001:2018', '4.4', 'SGA-Managementsystem', 50),
  ('ISO 45001:2018', '5', 'Führung und Beteiligung der Beschäftigten', 60),
  ('ISO 45001:2018', '5.1', 'Führung und Verpflichtung', 70),
  ('ISO 45001:2018', '5.2', 'SGA-Politik', 80),
  ('ISO 45001:2018', '5.3', 'Rollen, Verantwortlichkeiten und Befugnisse in der Organisation', 90),
  ('ISO 45001:2018', '5.4', 'Konsultation und Beteiligung der Beschäftigten', 100),
  ('ISO 45001:2018', '6', 'Planung', 110),
  ('ISO 45001:2018', '6.1', 'Maßnahmen zum Umgang mit Risiken und Chancen', 120),
  ('ISO 45001:2018', '6.1.2', 'Ermittlung von Gefährdungen und Bewertung von Risiken und Chancen', 130),
  ('ISO 45001:2018', '6.1.3', 'Bestimmung rechtlicher und anderer Anforderungen', 140),
  ('ISO 45001:2018', '6.2', 'SGA-Ziele und Planung zu deren Erreichung', 150),
  ('ISO 45001:2018', '7', 'Unterstützung', 160),
  ('ISO 45001:2018', '7.1', 'Ressourcen', 170),
  ('ISO 45001:2018', '7.2', 'Kompetenz', 180),
  ('ISO 45001:2018', '7.3', 'Bewusstsein', 190),
  ('ISO 45001:2018', '7.4', 'Kommunikation', 200),
  ('ISO 45001:2018', '7.5', 'Dokumentierte Information', 210),
  ('ISO 45001:2018', '8', 'Betrieb', 220),
  ('ISO 45001:2018', '8.1', 'Betriebliche Planung und Steuerung', 230),
  ('ISO 45001:2018', '8.1.2', 'Beseitigung von Gefährdungen und Minimierung von SGA-Risiken', 240),
  ('ISO 45001:2018', '8.2', 'Notfallvorsorge und Gefahrenabwehr', 250),
  ('ISO 45001:2018', '9', 'Bewertung der Leistung', 260),
  ('ISO 45001:2018', '9.1', 'Überwachung, Messung, Analyse und Leistungsbewertung', 270),
  ('ISO 45001:2018', '9.2', 'Internes Audit', 280),
  ('ISO 45001:2018', '9.3', 'Managementbewertung', 290),
  ('ISO 45001:2018', '10', 'Verbesserung', 300),
  ('ISO 45001:2018', '10.1', 'Allgemeines', 310),
  ('ISO 45001:2018', '10.2', 'Vorfall, Nichtkonformität und Korrekturmaßnahmen', 320),
  ('ISO 45001:2018', '10.3', 'Fortlaufende Verbesserung', 330);
--> statement-breakpoint
-- alle (außer Dienstzugängen) lesen das gültige QM-Handbuch; Fachrolle „Qualitätsmanagement“ legt der Start an
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['qm.read', 'qm_doc_version.read']) ORDER BY 1)
  WHERE NOT ('*' = ANY (permissions)) AND name NOT IN ('Prozesse (Node-RED)', 'Zeiterfassung (Terminal)');
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['qm_document.read', 'qm_doc_version.read', 'qm_doc_type.read']) ORDER BY 1)
  WHERE name = 'Prozesse (Node-RED)';
