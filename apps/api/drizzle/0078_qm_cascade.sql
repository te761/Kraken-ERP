ALTER TABLE "qm_doc_versions" DROP CONSTRAINT "qm_doc_versions_document_id_qm_documents_id_fk";
--> statement-breakpoint
ALTER TABLE "qm_doc_versions" ADD CONSTRAINT "qm_doc_versions_document_id_qm_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."qm_documents"("id") ON DELETE cascade ON UPDATE no action;