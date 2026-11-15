ALTER TABLE "qm_processes" ADD COLUMN "bpmn" text;--> statement-breakpoint
ALTER TABLE "qm_processes" ADD COLUMN "bpmn_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "qm_processes" ADD COLUMN "bpmn_updated_by" integer;--> statement-breakpoint
ALTER TABLE "qm_processes" ADD CONSTRAINT "qm_processes_bpmn_updated_by_users_id_fk" FOREIGN KEY ("bpmn_updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;