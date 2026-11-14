ALTER TABLE projects ADD CONSTRAINT projects_geo_ck CHECK ((lat IS NULL) = (lng IS NULL) AND (lat IS NULL OR (lat BETWEEN -90 AND 90 AND lng BETWEEN -180 AND 180)) AND (geo_state IS NULL OR geo_state IN ('ok', 'manual', 'failed')));
--> statement-breakpoint
ALTER TABLE work_orders ADD CONSTRAINT work_orders_geo_ck CHECK ((lat IS NULL) = (lng IS NULL) AND (lat IS NULL OR (lat BETWEEN -90 AND 90 AND lng BETWEEN -180 AND 180)) AND (geo_state IS NULL OR geo_state IN ('ok', 'manual', 'failed')));
--> statement-breakpoint

-- Koordinaten und Adresse gehören zusammen: von Hand eingetragene Koordinaten gelten als „manual“,
-- ändert sich die Adresse, werden die Koordinaten verworfen und beim nächsten Abgleich neu berechnet
CREATE OR REPLACE FUNCTION geo_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.lat IS NOT NULL AND NEW.geo_state IS NULL THEN NEW.geo_state := 'manual'; END IF;
  ELSIF NEW.lat IS NOT NULL AND (NEW.lat, NEW.lng) IS DISTINCT FROM (OLD.lat, OLD.lng) AND NEW.geo_state IS NOT DISTINCT FROM OLD.geo_state THEN
    NEW.geo_state := 'manual';
  ELSIF (NEW.street, NEW.zip, NEW.city) IS DISTINCT FROM (OLD.street, OLD.zip, OLD.city) AND (NEW.lat, NEW.lng, NEW.geo_state) IS NOT DISTINCT FROM (OLD.lat, OLD.lng, OLD.geo_state) THEN
    NEW.lat := NULL;
    NEW.lng := NULL;
    NEW.geo_state := NULL;
  END IF;
  IF NEW.lat IS NULL AND NEW.geo_state IN ('ok', 'manual') THEN NEW.geo_state := NULL; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER geo_guard BEFORE INSERT OR UPDATE ON projects FOR EACH ROW EXECUTE FUNCTION geo_guard();
--> statement-breakpoint
CREATE TRIGGER geo_guard BEFORE INSERT OR UPDATE ON work_orders FOR EACH ROW EXECUTE FUNCTION geo_guard();
