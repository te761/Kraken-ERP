/* Druckvorlagen: Briefbogen (Logo, Farben, Schrift, Kopf, Fuß) für alle Schreiben und Aufbau von Angebot, Auftragsbestätigung,
   Rechnung und Bestellung (Spalten, Angaben, Bausteine). Je Unternehmen eine aktive Vorlage, dazu eine für alle übrigen.
   Gebuchte Rechnungen sind als PDF archiviert und ändern sich durch eine neue Vorlage nicht. */

CREATE TABLE print_layouts (
  id serial PRIMARY KEY,
  name varchar(200) NOT NULL,
  company_id integer REFERENCES companies(id),
  spec jsonb NOT NULL DEFAULT '{}',
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT print_layouts_spec_ck CHECK (jsonb_typeof(spec) = 'object')
);
--> statement-breakpoint
CREATE UNIQUE INDEX print_layouts_company_uq ON print_layouts (coalesce(company_id, 0)) WHERE active;
--> statement-breakpoint
CREATE INDEX print_layouts_company_idx ON print_layouts (company_id);
--> statement-breakpoint

/* Logos getrennt von der Vorlage (sonst stünde das Bild bei jeder Änderung im Verlauf); gleiche Bilder nur einmal */
CREATE TABLE print_logos (
  id serial PRIMARY KEY,
  sha256 varchar(64) NOT NULL UNIQUE,
  mime_type varchar(20) NOT NULL,
  data bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  CONSTRAINT print_logos_mime_ck CHECK (mime_type IN ('image/png', 'image/jpeg')),
  CONSTRAINT print_logos_size_ck CHECK (octet_length(data) <= 2000000)
);
