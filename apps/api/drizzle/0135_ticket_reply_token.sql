/* Antwort-Kennung je Ticket (Issue #9). Bestehende Tickets bekommen keine (sie werden weiter über die Absenderadresse
   zugeordnet, bis Kraken das erste Mal mit Kennung antwortet); neue Tickets bekommen sie gleich. Erst ohne Standardwert
   anlegen, damit bestehende Zeilen leer bleiben. */
ALTER TABLE "tickets" ADD COLUMN "reply_token" varchar(12);
--> statement-breakpoint
ALTER TABLE "tickets" ALTER COLUMN "reply_token" SET DEFAULT upper(substr(md5(random()::text || clock_timestamp()::text), 1, 6));
