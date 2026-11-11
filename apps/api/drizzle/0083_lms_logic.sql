/* ───────────── Schulungen (LMS) ─────────────
   Schulungspflichten → fällige Schulungen je Person, Nachweise mit Gültigkeit, Erinnerungen, Überfällig-Meldung. */

ALTER TABLE lms_courses ADD CONSTRAINT lms_courses_kind_chk CHECK (kind IN ('online', 'scorm', 'presence', 'external'));
--> statement-breakpoint
ALTER TABLE lms_courses ADD CONSTRAINT lms_courses_pass_chk CHECK (pass_percent BETWEEN 1 AND 100);
--> statement-breakpoint
ALTER TABLE lms_courses ADD CONSTRAINT lms_courses_validity_chk CHECK (validity_months IS NULL OR validity_months BETWEEN 1 AND 240);
--> statement-breakpoint
ALTER TABLE lms_lessons ADD CONSTRAINT lms_lessons_kind_chk CHECK (kind IN ('text', 'document', 'file', 'quiz'));
--> statement-breakpoint
ALTER TABLE lms_requirements ADD CONSTRAINT lms_requirements_applies_chk CHECK (applies_to IN ('all', 'departments', 'functions', 'employees'));
--> statement-breakpoint
ALTER TABLE lms_requirements ADD CONSTRAINT lms_requirements_interval_chk CHECK ((interval_months IS NULL OR interval_months BETWEEN 1 AND 240) AND first_due_days BETWEEN 0 AND 365 AND remind_days BETWEEN 0 AND 180);
--> statement-breakpoint
ALTER TABLE lms_sessions ADD CONSTRAINT lms_sessions_state_chk CHECK (state IN ('planned', 'done', 'cancelled'));
--> statement-breakpoint
ALTER TABLE lms_sessions ADD CONSTRAINT lms_sessions_time_chk CHECK (ends_at IS NULL OR ends_at > starts_at);
--> statement-breakpoint
ALTER TABLE lms_completions ADD CONSTRAINT lms_completions_method_chk CHECK (method IN ('online', 'scorm', 'presence', 'external'));
--> statement-breakpoint
ALTER TABLE lms_completions ADD CONSTRAINT lms_completions_valid_chk CHECK (valid_until IS NULL OR valid_until >= completed_on);
--> statement-breakpoint
ALTER TABLE lms_assignments ADD CONSTRAINT lms_assignments_state_chk CHECK (state IN ('open', 'done', 'cancelled'));
--> statement-breakpoint
CREATE UNIQUE INDEX lms_assignments_open_uq ON lms_assignments (employee_id, course_id) WHERE state = 'open';
--> statement-breakpoint
ALTER TABLE lms_attempts ADD CONSTRAINT lms_attempts_state_chk CHECK (state IN ('running', 'passed', 'failed'));
--> statement-breakpoint

/* Fragen: mindestens zwei Antworten, mindestens eine richtige (mit * davor) */
CREATE OR REPLACE FUNCTION lms_question_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  lines text[];
BEGIN
  lines := ARRAY(SELECT btrim(l) FROM regexp_split_to_table(NEW.answers_text, E'\n') l WHERE btrim(l) <> '');
  IF coalesce(array_length(lines, 1), 0) < 2 THEN
    RAISE EXCEPTION 'Bitte mindestens zwei Antworten angeben – eine je Zeile' USING ERRCODE = 'KR400', HINT = 'answersText';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM unnest(lines) l WHERE l LIKE '*%') THEN
    RAISE EXCEPTION 'Bitte die richtige(n) Antwort(en) mit * am Zeilenanfang markieren' USING ERRCODE = 'KR400', HINT = 'answersText';
  END IF;
  IF (SELECT kind FROM lms_lessons WHERE id = NEW.lesson_id) <> 'quiz' THEN
    RAISE EXCEPTION 'Fragen gehören in eine Lektion der Art „Test“' USING ERRCODE = 'KR400', HINT = 'lessonId';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER lms_question_guard BEFORE INSERT OR UPDATE ON lms_questions FOR EACH ROW EXECUTE FUNCTION lms_question_guard();
--> statement-breakpoint

/* Wen eine Pflicht betrifft: aktive Mitarbeitende (alle, Abteilungen, Funktionen oder einzeln) */
CREATE OR REPLACE FUNCTION lms_requirement_targets(p_req int) RETURNS TABLE (employee_id int) LANGUAGE sql STABLE AS $$
  SELECT e.id FROM lms_requirements r JOIN employees e ON e.active AND (r.company_id IS NULL OR e.company_id = r.company_id)
  WHERE r.id = p_req AND (
    r.applies_to = 'all'
    OR (r.applies_to = 'departments' AND e.department_id IN (SELECT department_id FROM lms_requirement_departments WHERE requirement_id = r.id))
    OR (r.applies_to = 'functions' AND EXISTS (SELECT 1 FROM employee_function_links f JOIN lms_requirement_functions rf ON rf.function_id = f.function_id AND rf.requirement_id = r.id WHERE f.employee_id = e.id))
    OR (r.applies_to = 'employees' AND e.id IN (SELECT employee_id FROM lms_requirement_employees WHERE requirement_id = r.id)));
$$;
--> statement-breakpoint

/* Gültig bis: kürzestes Intervall der Pflichten dieser Person für den Kurs, sonst Gültigkeit des Kurses */
CREATE OR REPLACE FUNCTION lms_valid_until(p_emp int, p_course int, p_done date) RETURNS date LANGUAGE sql STABLE AS $$
  SELECT (p_done + make_interval(months => m))::date FROM (
    SELECT coalesce(
      (SELECT min(r.interval_months) FROM lms_requirements r WHERE r.active AND r.course_id = p_course AND r.interval_months IS NOT NULL
         AND p_emp IN (SELECT employee_id FROM lms_requirement_targets(r.id))),
      (SELECT validity_months FROM lms_courses WHERE id = p_course)) AS m) x
  WHERE m IS NOT NULL;
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION lms_completion_defaults() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- externe Bescheinigungen bringen oft ihr eigenes Ablaufdatum mit; sonst wie bei allen aus Pflicht/Kurs
  IF NEW.valid_until IS NULL THEN
    NEW.valid_until := lms_valid_until(NEW.employee_id, NEW.course_id, NEW.completed_on);
  END IF;
  NEW.company_id := coalesce(NEW.company_id, (SELECT company_id FROM employees WHERE id = NEW.employee_id));
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER lms_completion_defaults BEFORE INSERT ON lms_completions FOR EACH ROW EXECUTE FUNCTION lms_completion_defaults();
--> statement-breakpoint

/* Nachweis (geprüft) erledigt offene fällige Schulungen dieses Kurses */
CREATE OR REPLACE FUNCTION lms_completion_done() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.verified AND (TG_OP = 'INSERT' OR NOT OLD.verified) THEN
    UPDATE lms_assignments SET state = 'done', completion_id = NEW.id, updated_at = now()
      WHERE employee_id = NEW.employee_id AND course_id = NEW.course_id AND state = 'open';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER lms_completion_done AFTER INSERT OR UPDATE OF verified ON lms_completions FOR EACH ROW EXECUTE FUNCTION lms_completion_done();
--> statement-breakpoint

/*
 * Abgleich: für jede aktive Pflicht und jede betroffene Person genau eine offene fällige Schulung, wenn
 *  - noch kein Nachweis da ist (fällig: Eintritt bzw. Beginn der Pflicht + Frist) oder
 *  - der letzte Nachweis in den nächsten 60 Tagen abläuft (fällig: Ablaufdatum).
 * Offene Schulungen aus Pflichten, die nicht mehr gelten, werden storniert.
 */
CREATE OR REPLACE FUNCTION lms_sync() RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  n int := 0;
  r record;
BEGIN
  FOR r IN
    SELECT q.id AS req, q.course_id, q.first_due_days, q.created_at, t.employee_id, e.entry_date, e.company_id,
      (SELECT c.valid_until FROM lms_completions c WHERE c.employee_id = t.employee_id AND c.course_id = q.course_id AND c.verified
         ORDER BY c.completed_on DESC, c.id DESC LIMIT 1) AS last_until,
      EXISTS (SELECT 1 FROM lms_completions c WHERE c.employee_id = t.employee_id AND c.course_id = q.course_id AND c.verified) AS has_done
    FROM lms_requirements q
    JOIN lms_courses co ON co.id = q.course_id AND co.active
    CROSS JOIN LATERAL lms_requirement_targets(q.id) t
    JOIN employees e ON e.id = t.employee_id
    WHERE q.active
      AND NOT EXISTS (SELECT 1 FROM lms_assignments a WHERE a.employee_id = t.employee_id AND a.course_id = q.course_id AND a.state = 'open')
  LOOP
    IF NOT r.has_done THEN
      INSERT INTO lms_assignments (employee_id, course_id, requirement_id, due_on, company_id)
      VALUES (r.employee_id, r.course_id, r.req,
        greatest(coalesce(r.entry_date, kraken_local_day(now())), kraken_local_day(r.created_at), kraken_local_day(now())) + r.first_due_days, r.company_id)
      ON CONFLICT DO NOTHING;
      n := n + 1;
    ELSIF r.last_until IS NOT NULL AND r.last_until <= kraken_local_day(now()) + 60 THEN
      INSERT INTO lms_assignments (employee_id, course_id, requirement_id, due_on, company_id)
      VALUES (r.employee_id, r.course_id, r.req, r.last_until, r.company_id)
      ON CONFLICT DO NOTHING;
      n := n + 1;
    END IF;
  END LOOP;
  UPDATE lms_assignments a SET state = 'cancelled', updated_at = now()
  WHERE a.state = 'open' AND a.requirement_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM lms_requirements q WHERE q.active AND q.course_id = a.course_id
                    AND a.employee_id IN (SELECT employee_id FROM lms_requirement_targets(q.id)));
  RETURN n;
END $$;
--> statement-breakpoint

/* Abgleich sofort, wenn sich Pflichten, Funktionen oder Mitarbeitende ändern */
CREATE OR REPLACE FUNCTION lms_sync_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM lms_sync();
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER lms_sync AFTER INSERT OR UPDATE OR DELETE ON lms_requirements FOR EACH STATEMENT EXECUTE FUNCTION lms_sync_trigger();
--> statement-breakpoint
CREATE TRIGGER lms_sync AFTER INSERT OR UPDATE OR DELETE ON lms_requirement_departments FOR EACH STATEMENT EXECUTE FUNCTION lms_sync_trigger();
--> statement-breakpoint
CREATE TRIGGER lms_sync AFTER INSERT OR UPDATE OR DELETE ON lms_requirement_functions FOR EACH STATEMENT EXECUTE FUNCTION lms_sync_trigger();
--> statement-breakpoint
CREATE TRIGGER lms_sync AFTER INSERT OR UPDATE OR DELETE ON lms_requirement_employees FOR EACH STATEMENT EXECUTE FUNCTION lms_sync_trigger();
--> statement-breakpoint
CREATE TRIGGER lms_sync AFTER INSERT OR UPDATE OR DELETE ON employee_function_links FOR EACH STATEMENT EXECUTE FUNCTION lms_sync_trigger();
--> statement-breakpoint
CREATE TRIGGER lms_sync AFTER INSERT OR UPDATE OF department_id, active, company_id ON employees FOR EACH STATEMENT EXECUTE FUNCTION lms_sync_trigger();
--> statement-breakpoint

/* täglich: Abgleich (Ablauf der Nachweise), Erinnerung vor Fälligkeit, Meldung bei Überfälligkeit */
CREATE OR REPLACE FUNCTION lms_reminders() RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  r record;
  n int := 0;
  v_users int[];
BEGIN
  PERFORM lms_sync();
  FOR r IN
    SELECT a.id, a.due_on, a.reminded, a.overdue_notified, c.title, c.id AS course, e.user_id, e.company_id,
      e.full_name AS who, coalesce(q.remind_days, 14) AS remind,
      (SELECT m.user_id FROM employees m WHERE m.id = e.manager_id) AS manager
    FROM lms_assignments a JOIN lms_courses c ON c.id = a.course_id JOIN employees e ON e.id = a.employee_id
    LEFT JOIN lms_requirements q ON q.id = a.requirement_id
    WHERE a.state = 'open' AND ((NOT a.reminded AND a.due_on - coalesce(q.remind_days, 14) <= kraken_local_day(now()))
                                OR (NOT a.overdue_notified AND a.due_on < kraken_local_day(now())))
  LOOP
    IF r.due_on < kraken_local_day(now()) AND NOT r.overdue_notified THEN
      v_users := array_remove(ARRAY[r.user_id, r.manager] || kraken_users_with('lms_completion.write', r.company_id), NULL);
      PERFORM kraken_notify(v_users, 'Schulung überfällig: ' || r.title, r.who || ' – fällig war ' || to_char(r.due_on, 'DD.MM.YYYY'),
        '/schulungen', 'lms_overdue', 'lms_assignment', r.id);
      UPDATE lms_assignments SET overdue_notified = true, reminded = true WHERE id = r.id;
    ELSIF NOT r.reminded AND r.user_id IS NOT NULL THEN
      PERFORM kraken_notify(ARRAY[r.user_id], 'Schulung fällig: ' || r.title, 'Bitte bis ' || to_char(r.due_on, 'DD.MM.YYYY') || ' erledigen',
        '/schulungen', 'lms_due', 'lms_assignment', r.id);
      UPDATE lms_assignments SET reminded = true WHERE id = r.id;
    END IF;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON lms_completions FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('lms_completion');
--> statement-breakpoint
CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON lms_assignments FOR EACH ROW EXECUTE FUNCTION kraken_emit_event('lms_assignment');
--> statement-breakpoint

/* Start: häufige Funktionen und zwei Kurse (Pflichten legt der Betrieb selbst fest) */
INSERT INTO employee_functions (name, description) VALUES
  ('Ersthelfer/in', 'Fortbildung alle 2 Jahre (DGUV Vorschrift 1)'),
  ('Brandschutzhelfer/in', 'Ausbildung nach ASR A2.2, Wiederholung empfohlen alle 3–5 Jahre'),
  ('Sicherheitsbeauftragte/r', 'nach § 22 SGB VII'),
  ('Flurförderzeugführer/in (Stapler)', 'Beauftragung nach DGUV Grundsatz 308-001, jährliche Unterweisung'),
  ('Elektrofachkraft', 'nach DGUV Vorschrift 3');
--> statement-breakpoint
INSERT INTO lms_courses (title, kind, topic, description, duration_minutes, validity_months) VALUES
  ('Unterweisung Arbeitsschutz', 'presence', 'Arbeitsschutz', 'Unterweisung nach § 12 ArbSchG und DGUV Vorschrift 1: Gefährdungen am Arbeitsplatz, Schutzmaßnahmen, Verhalten im Notfall.', 60, 12),
  ('Erste-Hilfe-Fortbildung', 'external', 'Arbeitsschutz', 'Fortbildung bei einer ermächtigten Stelle; Bescheinigung hochladen.', 540, 24);
--> statement-breakpoint
-- alle (außer Dienstzugängen) sehen „Meine Schulungen“
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['lms.self']) ORDER BY 1)
  WHERE NOT ('*' = ANY (permissions)) AND name NOT IN ('Prozesse (Node-RED)', 'Zeiterfassung (Terminal)');
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['lms_course.read', 'lms_completion.read', 'lms_assignment.read', 'lms_session.read', 'employee_function.read']) ORDER BY 1)
  WHERE name = 'Prozesse (Node-RED)';
