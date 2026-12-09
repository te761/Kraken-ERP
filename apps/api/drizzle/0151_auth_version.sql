/* Anmeldung ohne vier Abfragen je Anfrage (Audit P3)

   Bisher las jede Anfrage Benutzer, gesperrte Sitzungen, Unternehmen und Rollen neu aus der Datenbank. Die API hält das jetzt
   im Speicher und fragt je Anfrage nur noch diesen Zähler ab: Jede Änderung, die Anmeldung oder Rechte betrifft, erhöht ihn
   in derselben Transaktion – abmelden, Passwort ändern, archivieren, Rollen und Unternehmen zuordnen, API-Schlüssel sperren
   wirken damit weiterhin bei der nächsten Anfrage, auch mit mehreren API-Prozessen.
   Ausgenommen sind reine Zeitstempel (letzte Anmeldung, Schlüssel zuletzt benutzt), die sonst bei jeder Anmeldung alles verwerfen. */

CREATE TABLE "auth_version" (
  "id" integer PRIMARY KEY DEFAULT 1 CHECK ("id" = 1),
  "v" bigint NOT NULL DEFAULT 1
);
--> statement-breakpoint
INSERT INTO "auth_version" ("id", "v") VALUES (1, 1);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION kraken_auth_bump() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE auth_version SET v = v + 1 WHERE id = 1;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER auth_bump AFTER INSERT OR DELETE OR TRUNCATE ON "users" FOR EACH STATEMENT EXECUTE FUNCTION kraken_auth_bump();
--> statement-breakpoint
CREATE TRIGGER auth_bump_update AFTER UPDATE ON "users" FOR EACH ROW
  WHEN ((to_jsonb(OLD) - 'last_login_at' - 'updated_at') IS DISTINCT FROM (to_jsonb(NEW) - 'last_login_at' - 'updated_at'))
  EXECUTE FUNCTION kraken_auth_bump();
--> statement-breakpoint
CREATE TRIGGER auth_bump AFTER INSERT OR DELETE OR TRUNCATE ON "api_keys" FOR EACH STATEMENT EXECUTE FUNCTION kraken_auth_bump();
--> statement-breakpoint
CREATE TRIGGER auth_bump_update AFTER UPDATE ON "api_keys" FOR EACH ROW
  WHEN ((to_jsonb(OLD) - 'last_used_at' - 'updated_at') IS DISTINCT FROM (to_jsonb(NEW) - 'last_used_at' - 'updated_at'))
  EXECUTE FUNCTION kraken_auth_bump();
--> statement-breakpoint
CREATE TRIGGER auth_bump AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "roles" FOR EACH STATEMENT EXECUTE FUNCTION kraken_auth_bump();
--> statement-breakpoint
CREATE TRIGGER auth_bump AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "user_roles" FOR EACH STATEMENT EXECUTE FUNCTION kraken_auth_bump();
--> statement-breakpoint
CREATE TRIGGER auth_bump AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON "user_companies" FOR EACH STATEMENT EXECUTE FUNCTION kraken_auth_bump();
--> statement-breakpoint
-- nur neue Sperren zählen; das Aufräumen abgelaufener Einträge ändert nichts an der Gültigkeit
CREATE TRIGGER auth_bump AFTER INSERT ON "revoked_tokens" FOR EACH STATEMENT EXECUTE FUNCTION kraken_auth_bump();
