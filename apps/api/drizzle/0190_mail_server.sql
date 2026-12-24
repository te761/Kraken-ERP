/* Mailserver nicht erreichbar: seit wann, zuletzt mit welchem Fehler, wann den Administratoren gemeldet (eine Zeile) */
CREATE TABLE "mail_server" (
  "id" integer PRIMARY KEY DEFAULT 1 CHECK ("id" = 1),
  "down_since" timestamptz,
  "last_error" varchar(500),
  "notified_at" timestamptz
);
--> statement-breakpoint
INSERT INTO "mail_server" ("id") VALUES (1);
