/* SCORM-Abschluss nicht allein auf Meldung des Browsers (Issue #2): Mindestdauer je Kurs (vom Server gemessen) und Nachweis,
   dass Kraken den Kursinhalt für den Durchgang ausgeliefert hat */
ALTER TABLE "lms_courses" ADD COLUMN "min_minutes" integer;
--> statement-breakpoint
ALTER TABLE lms_courses ADD CONSTRAINT lms_courses_min_minutes_ck CHECK (min_minutes IS NULL OR min_minutes BETWEEN 1 AND 1440);
--> statement-breakpoint
ALTER TABLE "lms_attempts" ADD COLUMN "content_served_at" timestamp with time zone;
