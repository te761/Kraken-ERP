/* Prozesslandkarte, Gefährdungsbeurteilungen und Risiken: Regeln, Nummern, Fristen, Erinnerungen */
ALTER TABLE qm_processes ADD CONSTRAINT qm_processes_kind_chk CHECK (kind IN ('management', 'core', 'support'));
--> statement-breakpoint
ALTER TABLE qm_assessments ADD CONSTRAINT qm_assessments_kind_chk CHECK (kind IN ('hazard', 'risk'));
--> statement-breakpoint
ALTER TABLE qm_assessments ADD CONSTRAINT qm_assessments_state_chk CHECK (state IN ('draft', 'active', 'archived'));
--> statement-breakpoint
ALTER TABLE qm_assessments ADD CONSTRAINT qm_assessments_review_chk CHECK (review_months BETWEEN 1 AND 120);
--> statement-breakpoint
ALTER TABLE qm_hazards ADD CONSTRAINT qm_hazards_scale_chk CHECK (probability IN ('1', '2', '3', '4', '5') AND severity IN ('1', '2', '3', '4', '5')
  AND (residual_probability IS NULL OR residual_probability IN ('1', '2', '3', '4', '5')) AND (residual_severity IS NULL OR residual_severity IN ('1', '2', '3', '4', '5')));
--> statement-breakpoint
ALTER TABLE qm_measures ADD CONSTRAINT qm_measures_stop_chk CHECK (stop IN ('S', 'T', 'O', 'P'));
--> statement-breakpoint
ALTER TABLE qm_measures ADD CONSTRAINT qm_measures_state_chk CHECK (state IN ('open', 'done', 'effective', 'ineffective'));
--> statement-breakpoint
CREATE INDEX qm_measures_open_idx ON qm_measures (due_on) WHERE state IN ('open', 'done');
--> statement-breakpoint

/* Prozess: kein Kreis in der Gliederung */
CREATE OR REPLACE FUNCTION qm_process_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.parent_id IS NOT NULL AND EXISTS (
    WITH RECURSIVE up(id) AS (SELECT NEW.parent_id UNION SELECT p.parent_id FROM qm_processes p JOIN up ON p.id = up.id WHERE p.parent_id IS NOT NULL)
    SELECT 1 FROM up WHERE id = NEW.id) THEN
    RAISE EXCEPTION 'Ein Prozess kann nicht unter sich selbst hängen' USING ERRCODE = 'KR400', HINT = 'parentId';
  END IF;
  -- Teilprozesse gehören in dieselbe Spalte der Landkarte
  IF NEW.parent_id IS NOT NULL THEN
    NEW.kind := (SELECT kind FROM qm_processes WHERE id = NEW.parent_id);
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER qm_process_guard BEFORE INSERT OR UPDATE OF parent_id, kind ON qm_processes FOR EACH ROW EXECUTE FUNCTION qm_process_guard();
--> statement-breakpoint

/* Beurteilung: Nummer GB-001 / RI-001, Termine bei Inkraftsetzen */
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
  IF NEW.state = 'active' AND (TG_OP = 'INSERT' OR OLD.state <> 'active' OR NEW.assessed_on IS DISTINCT FROM OLD.assessed_on OR NEW.review_months <> OLD.review_months) THEN
    NEW.assessed_on := coalesce(NEW.assessed_on, kraken_local_day(now()));
    NEW.next_review := (NEW.assessed_on + make_interval(months => NEW.review_months))::date;
    NEW.review_reminded := false;
  END IF;
  NEW.company_id := coalesce(NEW.company_id, (SELECT company_id FROM users WHERE id = NEW.created_by));
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER qm_assessment_defaults BEFORE INSERT OR UPDATE ON qm_assessments FOR EACH ROW EXECUTE FUNCTION qm_assessment_defaults();
--> statement-breakpoint

/* Restrisiko nur vollständig (beides oder nichts) */
CREATE OR REPLACE FUNCTION qm_hazard_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.residual_probability IS NULL) <> (NEW.residual_severity IS NULL) THEN
    RAISE EXCEPTION 'Für das Restrisiko bitte Wahrscheinlichkeit und Schwere angeben' USING ERRCODE = 'KR400',
      HINT = CASE WHEN NEW.residual_probability IS NULL THEN 'residualProbability' ELSE 'residualSeverity' END;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER qm_hazard_guard BEFORE INSERT OR UPDATE ON qm_hazards FOR EACH ROW EXECUTE FUNCTION qm_hazard_guard();
--> statement-breakpoint

/* Maßnahme: erledigt → Wirksamkeitskontrolle in 30 Tagen; unwirksam braucht eine Begründung */
CREATE OR REPLACE FUNCTION qm_measure_defaults() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state = 'open' THEN
    NEW.done_on := NULL; NEW.check_on := NULL; NEW.checked_on := NULL;
  ELSE
    NEW.done_on := coalesce(NEW.done_on, kraken_local_day(now()));
    NEW.check_on := coalesce(NEW.check_on, NEW.done_on + 30);
  END IF;
  IF NEW.state IN ('effective', 'ineffective') THEN
    NEW.checked_on := coalesce(NEW.checked_on, kraken_local_day(now()));
  ELSE
    NEW.checked_on := NULL;
  END IF;
  IF NEW.state = 'ineffective' AND coalesce(btrim(NEW.check_note), '') = '' THEN
    RAISE EXCEPTION 'Bitte festhalten, warum die Maßnahme nicht wirkt' USING ERRCODE = 'KR400', HINT = 'checkNote';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.state <> OLD.state OR NEW.due_on IS DISTINCT FROM OLD.due_on OR NEW.check_on IS DISTINCT FROM OLD.check_on) THEN
    NEW.reminded := false;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER qm_measure_defaults BEFORE INSERT OR UPDATE ON qm_measures FOR EACH ROW EXECUTE FUNCTION qm_measure_defaults();
--> statement-breakpoint

/* Benachrichtigen: neue Zuständigkeit; unwirksame Maßnahme an die verantwortliche Person der Beurteilung */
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
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER qm_measure_notify AFTER INSERT OR UPDATE OF responsible_id, state ON qm_measures FOR EACH ROW EXECUTE FUNCTION qm_measure_notify();
--> statement-breakpoint

/* täglich: überfällige Maßnahmen, fällige Wirksamkeitskontrollen, Wiedervorlage der Beurteilungen (30 Tage vorher) */
CREATE OR REPLACE FUNCTION qm_risk_reminders() RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  r record;
  n int := 0;
  v_today date := kraken_local_day(now());
BEGIN
  FOR r IN SELECT m.id, m.description, m.due_on, coalesce(m.responsible_id, x.responsible_id, x.created_by) AS who, x.number
           FROM qm_measures m JOIN qm_hazards h ON h.id = m.hazard_id JOIN qm_assessments x ON x.id = h.assessment_id
           WHERE m.state = 'open' AND NOT m.reminded AND m.due_on < v_today AND x.state <> 'archived' LOOP
    PERFORM kraken_notify(ARRAY[r.who], 'Maßnahme überfällig: ' || left(r.description, 80), r.number || ' – fällig war ' || to_char(r.due_on, 'DD.MM.YYYY'),
      '/m/qm_measure/' || r.id, 'qm_measure', 'qm_measure', r.id);
    UPDATE qm_measures SET reminded = true WHERE id = r.id;
    n := n + 1;
  END LOOP;
  FOR r IN SELECT m.id, m.description, coalesce(x.responsible_id, x.created_by) AS who, x.number
           FROM qm_measures m JOIN qm_hazards h ON h.id = m.hazard_id JOIN qm_assessments x ON x.id = h.assessment_id
           WHERE m.state = 'done' AND NOT m.reminded AND m.check_on <= v_today AND x.state <> 'archived' LOOP
    PERFORM kraken_notify(ARRAY[r.who], 'Wirksamkeit prüfen: ' || left(r.description, 80), r.number || ' – wirkt die Maßnahme?',
      '/m/qm_measure/' || r.id, 'qm_measure', 'qm_measure', r.id);
    UPDATE qm_measures SET reminded = true WHERE id = r.id;
    n := n + 1;
  END LOOP;
  FOR r IN SELECT * FROM qm_assessments WHERE state = 'active' AND NOT review_reminded AND next_review <= v_today + 30 LOOP
    PERFORM kraken_notify(ARRAY[coalesce(r.responsible_id, r.created_by)], 'Überprüfen: ' || r.number || ' ' || r.title,
      'Fällig am ' || to_char(r.next_review, 'DD.MM.YYYY') || ' – „Überprüft“ setzt die nächste Frist', '/m/qm_assessment/' || r.id, 'qm_review', 'qm_assessment', r.id);
    UPDATE qm_assessments SET review_reminded = true WHERE id = r.id;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON qm_processes FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('qm_process');
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON qm_assessments FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('qm_assessment');
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON qm_measures FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('qm_measure');
--> statement-breakpoint
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON qm_processes FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('qm_process');
--> statement-breakpoint
CREATE TRIGGER kraken_custom BEFORE INSERT OR UPDATE OF custom ON qm_assessments FOR EACH ROW EXECUTE FUNCTION kraken_custom_check('qm_assessment');
--> statement-breakpoint

/* Rechte für bestehende Rollen (der Start legt neue Rollen nur an, ändert keine) */
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['qm_measure.read', 'qm_measure.write']) ORDER BY 1)
  WHERE NOT ('*' = ANY (permissions)) AND name NOT IN ('Prozesse (Node-RED)', 'Zeiterfassung (Terminal)');
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY[
    'qm_process.read', 'qm_process.create', 'qm_process.write', 'qm_process.delete', 'qm_assessment.read', 'qm_assessment.create', 'qm_assessment.write',
    'qm_hazard.read', 'qm_hazard.create', 'qm_hazard.write', 'qm_hazard.delete', 'qm_measure.create', 'qm_measure.delete', 'lms_course.read']) ORDER BY 1)
  WHERE name = 'Qualitätsmanagement';
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['qm_process.read', 'qm_assessment.read', 'qm_hazard.read', 'qm_measure.read']) ORDER BY 1)
  WHERE name = 'Prozesse (Node-RED)';
