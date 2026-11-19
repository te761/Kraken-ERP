-- Regelmäßige Aufgaben: Stand je Aufgabe in der Datenbank statt im Speicher (#23)
CREATE TABLE IF NOT EXISTS "job_runs" (
  "job" varchar(60) PRIMARY KEY,
  "last_day" date,
  "ok_at" timestamptz,
  "failed_at" timestamptz,
  "error" text
);
--> statement-breakpoint
-- Automatisch beenden: an Tagen ohne Sollzeit (Wochenende, Feiertag, kein Wochenpensum) keine 8 Stunden annehmen,
-- sondern 1 Minute – der Tag steht ohnehin als „automatisch beendet“ zur Prüfung.
CREATE OR REPLACE FUNCTION attendance_auto_close() RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  r record;
  n int := 0;
  mins int;
BEGIN
  FOR r IN
    SELECT a.id, a.check_in, a.employee_id, c.attendance_auto_close_hours AS hours,
           coalesce((SELECT target_minutes FROM attendance_days d WHERE d.employee_id = a.employee_id AND d.day = kraken_local_day(a.check_in)), 0) AS target
    FROM attendances a JOIN employees e ON e.id = a.employee_id
    JOIN companies c ON c.id = coalesce(e.company_id, (SELECT min(id) FROM companies))
    WHERE a.active AND a.check_out IS NULL AND a.check_in < now() - make_interval(hours => c.attendance_auto_close_hours)
  LOOP
    IF r.target > 0 THEN
      mins := least(r.hours * 60, r.target + kraken_required_break(r.target + 45));
    ELSE
      mins := 1;
    END IF;
    UPDATE attendances SET check_out = r.check_in + make_interval(mins => mins), auto_closed = true, check_out_source = 'auto', updated_at = now()
    WHERE id = r.id;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
