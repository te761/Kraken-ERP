/* Wächter über die regelmäßigen Aufgaben: seit wann eine Aufgabe laufen müsste (Neustart, Modul eingeschaltet), wann zuletzt gemeldet */
ALTER TABLE "job_runs" ADD COLUMN "expected_since" timestamptz;
--> statement-breakpoint
ALTER TABLE "job_runs" ADD COLUMN "notified_at" timestamptz;
