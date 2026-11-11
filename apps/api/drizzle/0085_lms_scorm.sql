CREATE TABLE "lms_scorm_files" (
	"package_id" integer NOT NULL,
	"path" varchar(500) NOT NULL,
	"mime_type" varchar(120) NOT NULL,
	"data" "bytea" NOT NULL,
	CONSTRAINT "lms_scorm_files_package_id_path_pk" PRIMARY KEY("package_id","path")
);
--> statement-breakpoint
CREATE TABLE "lms_scorm_packages" (
	"id" serial PRIMARY KEY NOT NULL,
	"course_id" integer NOT NULL,
	"version" varchar(4) NOT NULL,
	"title" varchar(300) NOT NULL,
	"file_name" varchar(300) NOT NULL,
	"scos" jsonb NOT NULL,
	"file_count" integer NOT NULL,
	"size" integer NOT NULL,
	"sha256" varchar(64) NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" integer
);
--> statement-breakpoint
ALTER TABLE "lms_attempts" ADD COLUMN "scorm_package_id" integer;--> statement-breakpoint
ALTER TABLE "lms_scorm_files" ADD CONSTRAINT "lms_scorm_files_package_id_lms_scorm_packages_id_fk" FOREIGN KEY ("package_id") REFERENCES "public"."lms_scorm_packages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_scorm_packages" ADD CONSTRAINT "lms_scorm_packages_course_id_lms_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "public"."lms_courses"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lms_attempts" ADD CONSTRAINT "lms_attempts_scorm_package_id_lms_scorm_packages_id_fk" FOREIGN KEY ("scorm_package_id") REFERENCES "public"."lms_scorm_packages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE lms_scorm_packages ADD CONSTRAINT lms_scorm_packages_version_chk CHECK (version IN ('1.2', '2004'));
--> statement-breakpoint
ALTER TABLE lms_attempts DROP CONSTRAINT lms_attempts_state_chk;
--> statement-breakpoint
ALTER TABLE lms_attempts ADD CONSTRAINT lms_attempts_state_chk CHECK (state IN ('running', 'passed', 'failed', 'replaced'));
--> statement-breakpoint
CREATE INDEX lms_scorm_packages_course_idx ON lms_scorm_packages (course_id) WHERE active;
--> statement-breakpoint
/* Neues Paket gilt ab sofort: ältere ausschalten, laufende Durchgänge mit dem alten Paket enden (Nachweise bleiben) */
CREATE OR REPLACE FUNCTION lms_scorm_package_new() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE lms_scorm_packages SET active = false, updated_at = now() WHERE course_id = NEW.course_id AND id <> NEW.id AND active;
  UPDATE lms_attempts SET state = 'replaced', finished_at = now()
    WHERE course_id = NEW.course_id AND state = 'running' AND scorm_package_id IS DISTINCT FROM NEW.id;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER lms_scorm_package_new AFTER INSERT ON lms_scorm_packages FOR EACH ROW EXECUTE FUNCTION lms_scorm_package_new();
--> statement-breakpoint
/* Dateien eines Pakets ändern sich nicht (neues Paket hochladen) */
CREATE OR REPLACE FUNCTION lms_scorm_files_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Dateien eines SCORM-Pakets lassen sich nicht ändern – bitte ein neues Paket hochladen' USING ERRCODE = 'KR409';
END $$;
--> statement-breakpoint
CREATE TRIGGER lms_scorm_files_guard BEFORE UPDATE ON lms_scorm_files FOR EACH ROW EXECUTE FUNCTION lms_scorm_files_guard();
--> statement-breakpoint
/* je Person und Kurs höchstens ein laufender Durchgang */
UPDATE lms_attempts a SET state = 'replaced', finished_at = now()
  WHERE state = 'running' AND EXISTS (SELECT 1 FROM lms_attempts b WHERE b.employee_id = a.employee_id AND b.course_id = a.course_id AND b.state = 'running' AND b.id > a.id);
--> statement-breakpoint
CREATE UNIQUE INDEX lms_attempts_running_uq ON lms_attempts (employee_id, course_id) WHERE state = 'running';
