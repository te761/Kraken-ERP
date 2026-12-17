-- Kalender-Abos (ICS): eine geheime Adresse je Abo, die Outlook, Google oder das Handy regelmäßig abrufen.
-- „personal“ = eigene Termine (Einsätze, Abwesenheiten, Fristen …, Auswahl in sources),
-- „view“ = ein Kalender der Oberfläche (Modell mit Filtern), immer mit den aktuellen Rechten des Benutzers.
-- Gespeichert: SHA-256 der Adresse zum Nachschlagen und die Adresse verschlüsselt, damit der Besitzer sie wieder kopieren kann.
CREATE TABLE calendar_feeds (
  id serial PRIMARY KEY,
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name varchar(100) NOT NULL,
  kind varchar(10) NOT NULL CHECK (kind IN ('personal', 'view')),
  model varchar(50),
  filters jsonb NOT NULL DEFAULT '{}'::jsonb,
  sources text[] NOT NULL DEFAULT '{}',
  details boolean NOT NULL DEFAULT true,
  token_hash varchar(64) NOT NULL UNIQUE,
  token_enc text NOT NULL,
  prefix varchar(12) NOT NULL,
  last_used_at timestamptz,
  last_client varchar(100),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by integer,
  CONSTRAINT calendar_feeds_model_chk CHECK ((kind = 'view') = (model IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX calendar_feeds_user_idx ON calendar_feeds (user_id);
--> statement-breakpoint

-- Schalter je Unternehmen (Hauptunternehmen des Benutzers): Termine liegen beim Abo auch beim Anbieter des Kalenders
ALTER TABLE companies ADD COLUMN calendar_feeds boolean NOT NULL DEFAULT true;
--> statement-breakpoint

-- Anonymisierter Benutzer (Datenschutz): Abos weg
CREATE OR REPLACE FUNCTION calendar_feeds_drop_anonymized() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM calendar_feeds WHERE user_id = NEW.id;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER calendar_feeds_drop_anonymized AFTER UPDATE OF anonymized_at ON users
  FOR EACH ROW WHEN (NEW.anonymized_at IS NOT NULL AND OLD.anonymized_at IS NULL)
  EXECUTE FUNCTION calendar_feeds_drop_anonymized();
