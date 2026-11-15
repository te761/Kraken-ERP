CREATE TABLE "qm_process_snapshots" (
	"version_id" integer PRIMARY KEY NOT NULL,
	"process_id" integer NOT NULL,
	"data" jsonb NOT NULL,
	"bpmn" text,
	"fingerprint" varchar(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "qm_processes" ADD COLUMN "document_id" integer;--> statement-breakpoint
ALTER TABLE "qm_process_snapshots" ADD CONSTRAINT "qm_process_snapshots_version_id_qm_doc_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."qm_doc_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_process_snapshots" ADD CONSTRAINT "qm_process_snapshots_process_id_qm_processes_id_fk" FOREIGN KEY ("process_id") REFERENCES "public"."qm_processes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qm_processes" ADD CONSTRAINT "qm_processes_document_id_qm_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."qm_documents"("id") ON DELETE no action ON UPDATE no action;