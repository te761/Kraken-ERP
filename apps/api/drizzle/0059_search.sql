/* Suche über alles und Dubletten-Hinweis mit PostgreSQL-Bordmitteln:
   pg_trgm (Ähnlichkeit, Tippfehler, GIN-Index auch für LIKE '%…%') und unaccent (Müller = Muller = Mueller).
   Die Indizes je Tabelle legt der Server beim Start aus den Suchfeldern der Modelle an (src/search/search.ts). */
CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS unaccent;
--> statement-breakpoint

/* Vergleichsform: klein, ohne Akzente, ä/ö/ü = ae/oe/ue, ß = ss (auf beiden Seiten gleich angewandt) */
CREATE OR REPLACE FUNCTION kraken_norm(t text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT AS $$
  SELECT replace(replace(replace(lower(public.unaccent('public.unaccent'::regdictionary, t)), 'ae', 'a'), 'oe', 'o'), 'ue', 'u');
$$;
--> statement-breakpoint

/* Telefonnummer zum Vergleichen: nur Ziffern, ohne Landesvorwahl/0, die letzten 9 Stellen */
CREATE OR REPLACE FUNCTION kraken_phone_key(t text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT AS $$
  SELECT CASE WHEN length(d) >= 7 THEN right(d, 9) END
  FROM (SELECT regexp_replace(regexp_replace(regexp_replace(t, '\D', '', 'g'), '^(00)?49', ''), '^0+', '') AS d) x;
$$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS partners_email_norm_idx ON partners (lower(email)) WHERE email IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS partners_phone_key_idx ON partners (kraken_phone_key(phone)) WHERE phone IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS partners_mobile_key_idx ON partners (kraken_phone_key(mobile)) WHERE mobile IS NOT NULL;
--> statement-breakpoint
/* Tippfehler-Schwelle für den Operator <% (gilt für neue Verbindungen; die Menüsuche setzt sie zusätzlich je Abfrage) */
DO $$
BEGIN
  EXECUTE format('ALTER DATABASE %I SET pg_trgm.word_similarity_threshold = 0.55', current_database());
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'Schwelle für Tippfehler nicht gesetzt (keine Rechte) – Standard 0.6 gilt';
END $$;
