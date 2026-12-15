/* Dubletten-Hinweis (POST /api/search/duplicates, läuft beim Tippen im Formular): „ähnlicher Name“ über einen
   Trigramm-Index statt den Namen jeder Zeile zu vergleichen. Die Abfrage fragt kraken_norm(Spalte) % kraken_norm(Eingabe)
   mit pg_trgm.similarity_threshold = 0.6 – das ist dieselbe Bedingung wie similarity(…) >= 0.6, aber indexfähig. */
CREATE INDEX IF NOT EXISTS partners_name_trgm_idx ON partners USING gin (kraken_norm(name) gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS leads_company_name_trgm_idx ON leads USING gin (kraken_norm(company_name) gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS leads_contact_name_trgm_idx ON leads USING gin (kraken_norm(contact_name) gin_trgm_ops);
--> statement-breakpoint
/* Statistik für die neuen Ausdrücke: ohne sie schätzt der Planer die Treffer zu hoch und liest bei einer reinen
   Namensprüfung doch die ganze Tabelle rückwärts nach id */
ANALYZE partners;
--> statement-breakpoint
ANALYZE leads;
