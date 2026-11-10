ALTER TABLE "tasks" ADD COLUMN "form_template_id" integer;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_form_template_id_form_templates_id_fk" FOREIGN KEY ("form_template_id") REFERENCES "public"."form_templates"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
/* bestehende Aufgaben aus Vorlagenschritten: vorgesehenes Formular übernehmen */
UPDATE tasks t SET form_template_id = s.form_template_id
FROM project_template_steps s WHERE t.template_step_id = s.id AND s.form_template_id IS NOT NULL AND t.form_template_id IS NULL;
