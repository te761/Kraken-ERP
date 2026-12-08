/* Issue #7 (Datenbankteil)

   Zyklen in Hierarchien: Abteilungen, Produktkategorien, Kontakte, Vorgesetzte und Unteraufgaben verhinderten nur
   „sich selbst als Eltern“, nicht A → B → A. Organigramm und Baumansichten liefen dann endlos. Ein gemeinsamer
   Auslöser prüft jetzt die ganze Kette nach oben.

   Karte: standardmäßig aus (Adressen gehen sonst an den Adressdienst, Kacheln kommen von OpenStreetMap). Betriebe,
   die schon Adressen berechnet haben, behalten sie eingeschaltet. */

CREATE OR REPLACE FUNCTION kraken_no_cycle() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  col text := TG_ARGV[0];
  what text := TG_ARGV[1];
  hint text := TG_ARGV[2];
  parent int;
  hit boolean;
BEGIN
  EXECUTE format('SELECT ($1).%I', col) INTO parent USING NEW;
  IF parent IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' THEN
    EXECUTE format('SELECT ($1).%I IS NOT DISTINCT FROM ($2).%I', col, col) INTO hit USING NEW, OLD;
    IF hit THEN RETURN NEW; END IF;
  END IF;
  IF parent = NEW.id THEN
    RAISE EXCEPTION '% kann nicht sich selbst untergeordnet sein', what USING ERRCODE = 'KR400', HINT = hint;
  END IF;
  EXECUTE format(
    'WITH RECURSIVE up(id, depth) AS (SELECT $1, 1 UNION ALL SELECT t.%I, up.depth + 1 FROM %I t JOIN up ON t.id = up.id
       WHERE t.%I IS NOT NULL AND up.depth < 1000) SELECT EXISTS (SELECT 1 FROM up WHERE id = $2)',
    col, TG_TABLE_NAME, col) INTO hit USING parent, NEW.id;
  IF hit THEN
    RAISE EXCEPTION '% kann nicht unter einem eigenen untergeordneten Eintrag hängen (Kreis)', what USING ERRCODE = 'KR400', HINT = hint;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER kraken_no_cycle BEFORE INSERT OR UPDATE OF parent_id ON departments
  FOR EACH ROW EXECUTE FUNCTION kraken_no_cycle('parent_id', 'Eine Abteilung', 'parentId');
--> statement-breakpoint
CREATE TRIGGER kraken_no_cycle BEFORE INSERT OR UPDATE OF parent_id ON product_categories
  FOR EACH ROW EXECUTE FUNCTION kraken_no_cycle('parent_id', 'Eine Kategorie', 'parentId');
--> statement-breakpoint
CREATE TRIGGER kraken_no_cycle BEFORE INSERT OR UPDATE OF parent_id ON partners
  FOR EACH ROW EXECUTE FUNCTION kraken_no_cycle('parent_id', 'Ein Kontakt', 'parentId');
--> statement-breakpoint
CREATE TRIGGER kraken_no_cycle BEFORE INSERT OR UPDATE OF manager_id ON employees
  FOR EACH ROW EXECUTE FUNCTION kraken_no_cycle('manager_id', 'Ein Mitarbeiter', 'managerId');
--> statement-breakpoint
CREATE TRIGGER kraken_no_cycle BEFORE INSERT OR UPDATE OF parent_id ON tasks
  FOR EACH ROW EXECUTE FUNCTION kraken_no_cycle('parent_id', 'Eine Aufgabe', 'parentId');
--> statement-breakpoint

INSERT INTO modules (code, active)
SELECT 'map', false WHERE NOT EXISTS (SELECT 1 FROM geocode_cache)
ON CONFLICT (code) DO NOTHING;
