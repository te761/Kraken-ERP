ALTER TABLE "measurement_lines" ADD COLUMN "form_entry_id" integer;--> statement-breakpoint
ALTER TABLE "measurement_lines" ADD COLUMN "form_field_key" varchar(60);--> statement-breakpoint
ALTER TABLE "measurement_lines" ADD CONSTRAINT "measurement_lines_form_entry_id_form_entries_id_fk" FOREIGN KEY ("form_entry_id") REFERENCES "public"."form_entries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "measurement_lines_form_uq" ON "measurement_lines" USING btree ("form_entry_id","form_field_key");