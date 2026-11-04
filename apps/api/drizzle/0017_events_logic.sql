-- Ereignis-Ausgang für Node-RED und andere Anbindungen.
-- Jede Änderung an einem Geschäftsdatensatz erzeugt in derselben Transaktion ein Ereignis; nach dem Commit
-- weckt pg_notify wartende Abnehmer. Reihenfolge und Vollständigkeit sichert die Transaktions-ID (xid8):
-- ausgeliefert wird nur, was älter ist als die älteste noch laufende Transaktion.

ALTER TABLE "events" ADD CONSTRAINT "events_op_ck" CHECK ("op" IN ('created', 'updated', 'deleted'));
--> statement-breakpoint

CREATE OR REPLACE FUNCTION kraken_emit_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  n jsonb;
  o jsonb;
  ch text[];
  row_data jsonb;
  ev_id bigint;
BEGIN
  IF TG_OP <> 'DELETE' THEN n := to_jsonb(NEW); END IF;
  IF TG_OP <> 'INSERT' THEN o := to_jsonb(OLD); END IF;
  IF TG_OP = 'UPDATE' THEN
    SELECT array_agg(e.key ORDER BY e.key) INTO ch
    FROM jsonb_each(n) e
    WHERE e.value IS DISTINCT FROM o -> e.key AND e.key NOT IN ('updated_at', 'updated_by');
    IF ch IS NULL THEN RETURN NULL; END IF; -- nur Zeitstempel geändert
  END IF;
  -- Geheimes und Großes (Fotos, Unterschriften, Formularinhalte mit Bildern) bleibt draußen: Abnehmer lesen den Datensatz bei Bedarf
  SELECT coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb) INTO row_data
  FROM jsonb_each(coalesce(n, o)) e
  WHERE e.key NOT IN ('password_hash') AND octet_length(e.value::text) <= 2000;

  INSERT INTO events (model, record_id, op, changed, state_from, state_to, data, company_id, user_id)
  VALUES (
    TG_ARGV[0],
    (coalesce(n, o) ->> 'id')::int,
    CASE TG_OP WHEN 'INSERT' THEN 'created' WHEN 'UPDATE' THEN 'updated' ELSE 'deleted' END,
    ch,
    CASE WHEN TG_OP = 'UPDATE' AND 'state' = ANY (ch) THEN o ->> 'state' END,
    CASE WHEN TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND 'state' = ANY (ch)) THEN n ->> 'state' END,
    row_data,
    (coalesce(n, o) ->> 'company_id')::int,
    (coalesce(n ->> 'updated_by', o ->> 'updated_by'))::int
  )
  RETURNING id INTO ev_id;
  PERFORM pg_notify('kraken_events', ev_id::text);
  RETURN NULL;
END $$;
--> statement-breakpoint

-- Geschäftsdatensätze, die Ereignisse auslösen (Tabelle → Modellname)
DO $$
DECLARE
  t record;
BEGIN
  FOR t IN SELECT * FROM (VALUES
    ('partners', 'partner'), ('employees', 'employee'), ('products', 'product'), ('projects', 'project'), ('tasks', 'task'),
    ('assignments', 'assignment'), ('work_reports', 'work_report'), ('form_entries', 'form_entry'),
    ('sale_orders', 'sale_order'), ('measurements', 'measurement'), ('invoices', 'invoice'),
    ('vehicles', 'vehicle'), ('vehicle_maintenances', 'vehicle_maintenance'), ('vehicle_accidents', 'vehicle_accident'),
    ('inspections', 'inspection'), ('findings', 'finding'), ('injuries', 'injury'), ('health_checks', 'health_check')
  ) AS x(tbl, model) LOOP
    EXECUTE format('CREATE TRIGGER kraken_events AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION kraken_emit_event(%L)', t.tbl, t.model);
  END LOOP;
END $$;
