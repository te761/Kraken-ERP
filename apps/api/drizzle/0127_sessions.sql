/* Sitzungen beenden (Issue #3): „gültig ab“ je Benutzer und abgemeldete Token bis zu ihrem Ablauf */
ALTER TABLE "users" ADD COLUMN "sessions_valid_from" timestamp with time zone;
--> statement-breakpoint
CREATE TABLE "revoked_tokens" (
	"jti" varchar(40) PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "revoked_tokens_expires_idx" ON "revoked_tokens" ("expires_at");
--> statement-breakpoint
/* Archivieren beendet alle Sitzungen – auch wenn der Benutzer später wieder aktiviert wird (z. B. Abgleich mit dem Verzeichnis) */
CREATE OR REPLACE FUNCTION users_end_sessions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.active AND NOT NEW.active THEN NEW.sessions_valid_from := now(); END IF;
  -- Anmeldung umgestellt (Kraken-Passwort ↔ Verzeichnisdienst): alte Sitzungen gehören zur alten Anmeldung
  IF NEW.auth_provider_id IS DISTINCT FROM OLD.auth_provider_id THEN NEW.sessions_valid_from := now(); END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER users_end_sessions BEFORE UPDATE OF active, auth_provider_id ON users FOR EACH ROW EXECUTE FUNCTION users_end_sessions();
