/* Issue #5: Schulungen
   - Reihenfolge von Fragen und Antworten je Durchgang gemischt (lms_attempts.layout: Frage-Id → Reihenfolge der Antworten)
   - Höchstzahl nicht bestandener Durchgänge je Tag und Kurs (lms_courses.max_attempts_per_day; leer = unbegrenzt) */

ALTER TABLE lms_attempts ADD COLUMN layout jsonb;
--> statement-breakpoint
ALTER TABLE lms_courses ADD COLUMN max_attempts_per_day integer DEFAULT 3;
--> statement-breakpoint
ALTER TABLE lms_courses ADD CONSTRAINT lms_courses_max_attempts_ck CHECK (max_attempts_per_day IS NULL OR max_attempts_per_day BETWEEN 1 AND 50);
