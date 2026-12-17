/* Projektzeit: gestempelte Zeit auf ein Projekt buchen (App: beim Kommen wählen, unterwegs wechseln).
   Eine Regel für Lohnexport je Kostenstelle und Nachkalkulation (attendance_project_minutes):
   auf ein Projekt gebuchte Zeit zählt dort, ohne Projekt gestempelte Zeit wird wie bisher auf die Einsätze des Tages
   verteilt. Wer nie ein Projekt wählt (z. B. nur am Kiosk stempelt), rechnet genau wie vorher. */
ALTER TABLE "attendances" ADD COLUMN IF NOT EXISTS "project_id" integer REFERENCES "projects"("id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "attendances_project_idx" ON "attendances" ("project_id") WHERE project_id IS NOT NULL;
--> statement-breakpoint

/* Nur auf Projekte, die noch laufen können: nicht archiviert, nicht storniert (abgeschlossene bleiben für Nachträge offen).
   Geprüft nur, wenn sich das Projekt ändert – Zeitkorrekturen an alten Buchungen gehen weiter. */
CREATE OR REPLACE FUNCTION attendance_project_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  pr projects;
BEGIN
  IF NEW.project_id IS NULL OR (TG_OP = 'UPDATE' AND NEW.project_id IS NOT DISTINCT FROM OLD.project_id) THEN
    RETURN NEW;
  END IF;
  SELECT * INTO pr FROM projects WHERE id = NEW.project_id;
  IF NOT FOUND OR NOT pr.active OR pr.state = 'cancelled' THEN
    RAISE EXCEPTION 'Auf dieses Projekt lässt sich keine Zeit buchen (archiviert oder storniert)' USING ERRCODE = 'KR400', HINT = 'projectId';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS attendance_project_check ON attendances;
--> statement-breakpoint
CREATE TRIGGER attendance_project_check BEFORE INSERT OR UPDATE OF project_id ON attendances FOR EACH ROW EXECUTE FUNCTION attendance_project_check();
--> statement-breakpoint

/* Kommen/Gehen wie bisher (0030), beim Kommen optional mit Projekt. Kiosk und Terminal rufen weiter ohne Projekt auf. */
DROP FUNCTION IF EXISTS attendance_toggle(int, timestamptz, text, text, int);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION attendance_toggle(p_emp int, p_at timestamptz, p_source text, p_device text, p_user int, p_project int DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  emp employees;
  open_row attendances;
  last_evt timestamptz;
  action text;
  today_min int;
  proj int := NULL;
  d date := kraken_local_day(p_at);
BEGIN
  SELECT * INTO emp FROM employees WHERE id = p_emp FOR UPDATE; -- Stempel eines Mitarbeiters nacheinander
  IF NOT FOUND OR NOT emp.active THEN
    RAISE EXCEPTION 'Mitarbeiter nicht gefunden oder archiviert' USING ERRCODE = 'KR400';
  END IF;
  SELECT max(greatest(check_in, coalesce(check_out, check_in))) INTO last_evt FROM attendances WHERE employee_id = p_emp AND active;
  IF last_evt IS NOT NULL AND p_at < last_evt THEN
    RAISE EXCEPTION 'Die Buchung liegt vor der letzten Buchung (%)', to_char(last_evt AT TIME ZONE 'Europe/Berlin', 'DD.MM. HH24:MI') USING ERRCODE = 'KR409';
  END IF;
  IF last_evt IS NOT NULL AND p_at - last_evt < interval '60 seconds' THEN
    RETURN jsonb_build_object('status', 'ignored', 'employeeId', emp.id, 'name', emp.full_name, 'at', p_at);
  END IF;
  SELECT * INTO open_row FROM attendances WHERE employee_id = p_emp AND active AND check_out IS NULL;
  IF FOUND THEN
    UPDATE attendances SET check_out = p_at, check_out_source = p_source, updated_by = p_user, updated_at = now() WHERE id = open_row.id;
    action := 'out';
  ELSE
    INSERT INTO attendances (employee_id, check_in, source, device, project_id, created_by, updated_by)
    VALUES (p_emp, p_at, p_source, p_device, p_project, p_user, p_user);
    action := 'in';
    proj := p_project;
  END IF;
  SELECT coalesce(sum(CASE WHEN check_out IS NULL THEN round(extract(epoch FROM p_at - check_in) / 60) ELSE minutes END), 0)::int INTO today_min
  FROM attendances WHERE employee_id = p_emp AND active AND kraken_local_day(check_in) = d;
  SELECT * INTO emp FROM employees WHERE id = p_emp;
  RETURN jsonb_build_object(
    'status', action, 'employeeId', emp.id, 'name', emp.full_name, 'firstName', emp.first_name, 'at', p_at, 'projectId', proj,
    'todayMinutes', today_min, 'todayNetMinutes', today_min - greatest(0, kraken_required_break(today_min) - coalesce((SELECT break_minutes FROM attendance_days WHERE employee_id = p_emp AND day = d), 0)),
    'balanceMinutes', emp.overtime_minutes);
END $$;
--> statement-breakpoint

/* Projekt wechseln, während man angemeldet ist: laufenden Abschnitt beenden und im selben Augenblick einen neuen mit
   dem neuen Projekt beginnen (keine Lücke, also keine Pause). In der ersten Minute eines Abschnitts wird nur dessen
   Projekt geändert – kein Abschnitt von Sekunden. */
CREATE OR REPLACE FUNCTION attendance_switch_project(p_emp int, p_at timestamptz, p_project int, p_source text, p_device text, p_user int)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  emp employees;
  open_row attendances;
  action text;
BEGIN
  SELECT * INTO emp FROM employees WHERE id = p_emp FOR UPDATE;
  IF NOT FOUND OR NOT emp.active THEN
    RAISE EXCEPTION 'Mitarbeiter nicht gefunden oder archiviert' USING ERRCODE = 'KR400';
  END IF;
  SELECT * INTO open_row FROM attendances WHERE employee_id = p_emp AND active AND check_out IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Nicht angemeldet – zuerst „Kommen“ buchen' USING ERRCODE = 'KR400';
  END IF;
  IF p_at < open_row.check_in THEN
    RAISE EXCEPTION 'Der Wechsel liegt vor dem Kommen (%)', to_char(open_row.check_in AT TIME ZONE 'Europe/Berlin', 'DD.MM. HH24:MI') USING ERRCODE = 'KR409';
  END IF;
  IF open_row.project_id IS NOT DISTINCT FROM p_project THEN
    action := 'same';
  ELSIF p_at - open_row.check_in < interval '60 seconds' THEN
    UPDATE attendances SET project_id = p_project, updated_by = p_user, updated_at = now() WHERE id = open_row.id;
    action := 'switched';
  ELSE
    UPDATE attendances SET check_out = p_at, check_out_source = p_source, updated_by = p_user, updated_at = now() WHERE id = open_row.id;
    INSERT INTO attendances (employee_id, check_in, source, device, project_id, created_by, updated_by)
    VALUES (p_emp, p_at, p_source, p_device, p_project, p_user, p_user);
    action := 'switched';
  END IF;
  RETURN jsonb_build_object('status', action, 'employeeId', emp.id, 'name', emp.full_name, 'at', p_at, 'projectId', p_project);
END $$;
--> statement-breakpoint

/* Arbeitszeit (netto, nach ArbZG-Pause) je Tag und Projekt.
   - Anteil je gebuchtem Projekt = Arbeitszeit × Minuten der Abschnitte auf dem Projekt / alle abgeschlossenen Minuten des Tages
   - der Anteil ohne Projekt verteilt sich auf die Einsätze des Tages nach deren Dauer (wie bisher im Lohnexport)
   - ohne Einsatz: Projekt NULL (keine Kostenstelle)
   booked = true für gebuchte Zeit, false für nach Einsatzplan verteilte. */
CREATE OR REPLACE FUNCTION attendance_project_minutes(p_emp int, p_from date, p_to date)
RETURNS TABLE (day date, project_id int, minutes numeric, booked boolean) LANGUAGE sql STABLE AS $$
  WITH d AS (
    SELECT ad.day, ad.net_minutes FROM attendance_days ad
    WHERE ad.employee_id = p_emp AND ad.day BETWEEN p_from AND p_to AND ad.net_minutes > 0
  ), iv AS (
    SELECT kraken_local_day(a.check_in) AS day, a.project_id, sum(a.minutes)::numeric AS m
    FROM attendances a
    WHERE a.employee_id = p_emp AND a.active AND a.check_out IS NOT NULL AND a.minutes > 0
      AND a.check_in >= (p_from::timestamp AT TIME ZONE 'Europe/Berlin') AND a.check_in < ((p_to + 1)::timestamp AT TIME ZONE 'Europe/Berlin')
    GROUP BY 1, 2
  ), share AS (
    SELECT d.day, iv.project_id, d.net_minutes * iv.m / t.m AS m
    FROM d JOIN iv USING (day) JOIN (SELECT day, sum(m) AS m FROM iv GROUP BY day) t USING (day)
    WHERE t.m > 0
  ), free AS (
    SELECT d.day,
           CASE WHEN EXISTS (SELECT 1 FROM share s WHERE s.day = d.day)
                THEN coalesce((SELECT sum(s.m) FROM share s WHERE s.day = d.day AND s.project_id IS NULL), 0)
                ELSE d.net_minutes END AS m
    FROM d
  ), w AS (
    SELECT f.day, f.m, a.project_id,
           greatest(0, extract(epoch FROM least(a."end" AT TIME ZONE 'Europe/Berlin', f.day::timestamp + interval '1 day')
                                      - greatest(a.start AT TIME ZONE 'Europe/Berlin', f.day::timestamp))) AS secs
    FROM free f JOIN assignments a ON a.employee_id = p_emp AND a.active
       AND (a.start AT TIME ZONE 'Europe/Berlin') < f.day::timestamp + interval '1 day' AND (a."end" AT TIME ZONE 'Europe/Berlin') > f.day::timestamp
    WHERE f.m > 0
  ), tot AS (
    SELECT day, sum(secs) AS s FROM w GROUP BY day
  )
  SELECT s.day, s.project_id, s.m, true FROM share s WHERE s.project_id IS NOT NULL
  UNION ALL
  SELECT w.day, w.project_id, w.m * w.secs / tot.s, false FROM w JOIN tot USING (day) WHERE tot.s > 0 AND w.secs > 0
  UNION ALL
  SELECT f.day, NULL, f.m, false FROM free f WHERE f.m > 0 AND NOT EXISTS (SELECT 1 FROM tot WHERE tot.day = f.day AND tot.s > 0)
$$;
--> statement-breakpoint

/* Lohnexport je Kostenstelle (0104) jetzt auf derselben Grundlage */
CREATE OR REPLACE FUNCTION payroll_cost_center_minutes(p_emp int, p_from date, p_to date)
RETURNS TABLE (cost_center text, minutes numeric) LANGUAGE sql STABLE AS $$
  SELECT p.cost_center, sum(x.minutes)
  FROM attendance_project_minutes(p_emp, p_from, p_to) x
  LEFT JOIN projects p ON p.id = x.project_id
  GROUP BY 1
  ORDER BY 1 NULLS LAST
$$;
