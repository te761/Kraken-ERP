/* Gefährdungsbeurteilung und Wiedervorlage (Issue #22, Punkt 7): Restrisiko nicht höher als vorher, In-Kraft-Setzen nur mit
   Maßnahmen für hohe Gefährdungen, Hinweis „Restrisiko neu bewerten“ bei wirksamer Maßnahme, wöchentliche Erinnerung bei
   überschrittener Wiedervorlage */
CREATE OR REPLACE FUNCTION qm_hazard_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.residual_probability IS NULL) <> (NEW.residual_severity IS NULL) THEN
    RAISE EXCEPTION 'Für das Restrisiko bitte Wahrscheinlichkeit und Schwere angeben' USING ERRCODE = 'KR400',
      HINT = CASE WHEN NEW.residual_probability IS NULL THEN 'residualProbability' ELSE 'residualSeverity' END;
  END IF;
  -- Restrisiko nach den Maßnahmen kann nicht höher sein als vorher (bei Chancen ist höher gerade erwünscht) – Issue #22
  IF NOT NEW.opportunity AND NEW.residual_probability IS NOT NULL AND NEW.residual_severity IS NOT NULL
     AND NEW.residual_probability::int * NEW.residual_severity::int > NEW.probability::int * NEW.severity::int THEN
    RAISE EXCEPTION 'Das Restrisiko (%) ist höher als das Risiko vor den Maßnahmen (%) – bitte prüfen',
      NEW.residual_probability::int * NEW.residual_severity::int, NEW.probability::int * NEW.severity::int
      USING ERRCODE = 'KR400', HINT = 'residualSeverity';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION qm_assessment_defaults() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_prefix text := CASE NEW.kind WHEN 'risk' THEN 'RI' ELSE 'GB' END;
BEGIN
  IF TG_OP = 'INSERT' AND NEW.number IS NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('qm_assessment_number'));
    NEW.number := v_prefix || '-' || lpad((coalesce((SELECT max(substring(number FROM '\d+$')::int) FROM qm_assessments WHERE number LIKE v_prefix || '-%'), 0) + 1)::text, 3, '0');
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.kind <> OLD.kind THEN
    RAISE EXCEPTION 'Die Art lässt sich nachträglich nicht ändern' USING ERRCODE = 'KR400', HINT = 'kind';
  END IF;
  -- In Kraft nur, wenn jede hohe oder sehr hohe Gefährdung (Risiko ab 10) eine Maßnahme hat (§ 5 ArbSchG) – Issue #22
  IF NEW.state = 'active' AND TG_OP = 'UPDATE' AND OLD.state <> 'active' THEN
    DECLARE
      open_high text;
    BEGIN
      SELECT string_agg(left(h.description, 60), '; ' ORDER BY h.sequence, h.id) INTO open_high FROM qm_hazards h
      WHERE h.assessment_id = NEW.id AND NOT h.opportunity AND h.risk >= 10
        AND NOT EXISTS (SELECT 1 FROM qm_measures m WHERE m.hazard_id = h.id);
      IF open_high IS NOT NULL THEN
        RAISE EXCEPTION 'Hohe Gefährdungen ohne Maßnahme: % – bitte zuerst Maßnahmen festlegen', open_high USING ERRCODE = 'KR409';
      END IF;
    END;
  END IF;
  IF NEW.state = 'active' AND (TG_OP = 'INSERT' OR OLD.state <> 'active' OR NEW.assessed_on IS DISTINCT FROM OLD.assessed_on OR NEW.review_months <> OLD.review_months) THEN
    NEW.assessed_on := coalesce(NEW.assessed_on, kraken_local_day(now()));
    NEW.next_review := (NEW.assessed_on + make_interval(months => NEW.review_months))::date;
    NEW.review_reminded := false;
  END IF;
  NEW.company_id := coalesce(NEW.company_id, (SELECT company_id FROM users WHERE id = NEW.created_by));
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION qm_measure_notify() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  a record;
BEGIN
  SELECT x.id, x.number, x.title, x.responsible_id, h.description AS hazard INTO a
    FROM qm_hazards h JOIN qm_assessments x ON x.id = h.assessment_id WHERE h.id = NEW.hazard_id;
  IF NEW.responsible_id IS NOT NULL AND NEW.responsible_id IS DISTINCT FROM coalesce(NEW.updated_by, NEW.created_by)
     AND (TG_OP = 'INSERT' OR NEW.responsible_id IS DISTINCT FROM OLD.responsible_id) AND NEW.state = 'open' THEN
    PERFORM kraken_notify(ARRAY[NEW.responsible_id], 'Maßnahme für Sie: ' || left(NEW.description, 80),
      a.number || ' ' || a.title || coalesce(' – bis ' || to_char(NEW.due_on, 'DD.MM.YYYY'), ''), '/m/qm_measure/' || NEW.id, 'qm_measure', 'qm_measure', NEW.id);
  END IF;
  IF NEW.state = 'ineffective' AND (TG_OP = 'INSERT' OR OLD.state <> 'ineffective') AND a.responsible_id IS NOT NULL THEN
    PERFORM kraken_notify(ARRAY[a.responsible_id], 'Maßnahme wirkt nicht: ' || left(NEW.description, 80),
      a.number || ' – ' || coalesce(NEW.check_note, '') || ' Bitte die Gefährdung neu bewerten.', '/m/qm_assessment/' || a.id, 'qm_measure', 'qm_assessment', a.id);
  END IF;
  -- als wirksam geprüft: Restrisiko neu bewerten (es ändert sich nicht von selbst) – Issue #22
  IF NEW.state = 'effective' AND (TG_OP = 'INSERT' OR OLD.state <> 'effective') AND a.responsible_id IS NOT NULL
     AND a.responsible_id IS DISTINCT FROM coalesce(NEW.updated_by, NEW.created_by) THEN
    PERFORM kraken_notify(ARRAY[a.responsible_id], 'Maßnahme wirkt: ' || left(NEW.description, 80),
      a.number || ' – bitte das Restrisiko der Gefährdung „' || left(a.hazard, 60) || '“ eintragen bzw. anpassen.', '/m/qm_assessment/' || a.id, 'qm_measure', 'qm_assessment', a.id);
  END IF;
  RETURN NULL;
END $$;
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
  -- Wiedervorlage überschritten: wöchentlich erneut erinnern, bis geprüft oder neue Fassung (Issue #22)
  FOR r IN SELECT d.* FROM qm_documents d WHERE d.state = 'valid' AND d.next_review < kraken_local_day(now())
             AND NOT EXISTS (SELECT 1 FROM notifications x WHERE x.topic = 'qm_review' AND x.model = 'qm_document' AND x.record_id = d.id
                               AND x.created_at > now() - interval '7 days') LOOP
    PERFORM kraken_notify(ARRAY[coalesce(r.owner_id, r.created_by)], 'Wiedervorlage überfällig: ' || r.number || ' ' || r.title,
      'Fällig war der ' || to_char(r.next_review, 'DD.MM.YYYY') || ' – „Geprüft, bleibt gültig“ oder neue Version', '/m/qm_document/' || r.id, 'qm_review', 'qm_document', r.id);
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
