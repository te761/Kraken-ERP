/* Nachweise ändern die Fälligkeiten sofort (z. B. nachgetragene Bescheinigung, die bald abläuft) */
CREATE TRIGGER lms_sync AFTER INSERT OR UPDATE OF completed_on, valid_until, verified, employee_id, course_id OR DELETE ON lms_completions FOR EACH STATEMENT EXECUTE FUNCTION lms_sync_trigger();
--> statement-breakpoint
SELECT lms_sync();
