/* Zwei-Faktor-Anmeldung (TOTP, RFC 6238): nach dem Passwort ein Code aus einer Authenticator-App.
   Gilt für Anmeldungen mit Kraken-Passwort und Verzeichnisdienst (LDAP/Active Directory); bei Microsoft & Co. (OIDC) regelt
   der Anbieter den zweiten Faktor. Geheimnisse verschlüsselt (SECRET_KEY, wie Client-Secrets), Wiederherstellungscodes nur als
   SHA-256 (60 Bit Zufall je Code). Pflicht je Rolle: „Zwei-Faktor verlangen“ – eingerichtet wird bei der nächsten Anmeldung. */
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "totp_secret_enc" text;
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "totp_enabled_at" timestamp with time zone;
--> statement-breakpoint
-- neues Gerät in Einrichtung (gilt erst nach dem ersten richtigen Code; ein eingerichtetes bleibt bis dahin gültig)
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "totp_pending_enc" text;
--> statement-breakpoint
-- zuletzt angenommener Zeitschritt: derselbe Code gilt nur einmal
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "totp_last_step" bigint;
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "totp_recovery" text[];
--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_totp_ck" CHECK ((totp_enabled_at IS NULL) = (totp_secret_enc IS NULL));
--> statement-breakpoint
ALTER TABLE "roles" ADD COLUMN IF NOT EXISTS "require_two_factor" boolean NOT NULL DEFAULT false;
--> statement-breakpoint

/* Zwei-Faktor ändert nichts an Rechten und Sitzungen: kein neuer Stand für den Zwischenspeicher der Anmeldung (Migration 0152) –
   sonst verwürfe jede Anmeldung mit Code (totp_last_step) die Zwischenspeicher aller API-Prozesse. */
DROP TRIGGER IF EXISTS auth_bump_update ON "users";
--> statement-breakpoint
CREATE TRIGGER auth_bump_update AFTER UPDATE ON "users" FOR EACH ROW
  WHEN ((to_jsonb(OLD) - 'last_login_at' - 'updated_at' - 'totp_secret_enc' - 'totp_enabled_at' - 'totp_pending_enc' - 'totp_last_step' - 'totp_recovery')
        IS DISTINCT FROM
        (to_jsonb(NEW) - 'last_login_at' - 'updated_at' - 'totp_secret_enc' - 'totp_enabled_at' - 'totp_pending_enc' - 'totp_last_step' - 'totp_recovery'))
  EXECUTE FUNCTION kraken_auth_bump();
