CREATE TABLE "installed_packages" (
	"code" varchar(50) PRIMARY KEY NOT NULL,
	"name" varchar(150) NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"installed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"installed_by" integer
);
--> statement-breakpoint
ALTER TABLE "installed_packages" ADD CONSTRAINT "installed_packages_installed_by_users_id_fk" FOREIGN KEY ("installed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
/* Bestehende Installationen: Inhalte, die früher fest eingebaut waren, gelten als installierte Pakete */
INSERT INTO installed_packages (code, name)
SELECT 'aussendienst-basis', 'Außendienst: Grundformulare' WHERE EXISTS (SELECT 1 FROM form_templates WHERE code = 'psa-pruefung')
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO installed_packages (code, name)
SELECT 'energie-netzbau', 'Energie & Netzbau' WHERE EXISTS (SELECT 1 FROM project_templates) AND EXISTS (SELECT 1 FROM form_templates WHERE code = 'hausanschlusskontrolle')
ON CONFLICT DO NOTHING;
--> statement-breakpoint
/* Lesen der neuen Nachschlagetabellen für alle, die Produkte sehen */
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['device_kind.read', 'tax_note.read']) ORDER BY 1)
WHERE 'product.read' = ANY(permissions);
