-- Leistungen aus Formularen: angekreuzte oder gezählte Felder, die an ein Produkt gekoppelt sind, fließen ins Aufmaß.

ALTER TABLE "measurement_lines" ADD CONSTRAINT "measurement_lines_form_ck" CHECK (("form_entry_id" IS NULL) = ("form_field_key" IS NULL));
--> statement-breakpoint
CREATE INDEX "measurement_lines_form_entry_idx" ON "measurement_lines" ("form_entry_id") WHERE "form_entry_id" IS NOT NULL;
--> statement-breakpoint

-- Leistungen eines Formulars. Die Zuordnung zum Produkt kommt aus der aktuellen Vorlage (so greift eine
-- nachträglich ergänzte Zuordnung auch für schon abgeschlossene Formulare), Felder, die es dort nicht mehr gibt,
-- aus der Version, mit der das Formular ausgefüllt wurde. Häkchen = Menge 1, Zahl = eingetragene Menge.
CREATE OR REPLACE FUNCTION form_entry_services(p_entry integer)
RETURNS TABLE (field_key text, label text, product_code text, quantity numeric, voucher text, sort integer)
LANGUAGE sql STABLE AS $$
  WITH e AS (
    SELECT fe.data, t.schema AS cur, v.schema AS ver
    FROM form_entries fe
    JOIN form_templates t ON t.id = fe.template_id
    LEFT JOIN form_template_versions v ON v.template_id = fe.template_id AND v.version = fe.template_version
    WHERE fe.id = p_entry
  ),
  fields AS (
    SELECT DISTINCT ON (q.f ->> 'key') q.f ->> 'key' AS k, q.f, q.sort
    FROM e CROSS JOIN LATERAL (
      SELECT c.f, c.n::integer AS sort, 1 AS prio FROM jsonb_path_query(e.cur, '$.sections[*].fields[*]') WITH ORDINALITY AS c(f, n)
      UNION ALL
      SELECT o.f, 100000 + o.n::integer, 2 FROM jsonb_path_query(coalesce(e.ver, '{}'::jsonb), '$.sections[*].fields[*]') WITH ORDINALITY AS o(f, n)
    ) q
    ORDER BY q.f ->> 'key', q.prio
  ),
  vn AS (
    SELECT nullif(btrim(e.data ->> fields.k), '') AS v
    FROM e, fields
    WHERE fields.f @? '$.voucher ? (@ == true)'
    ORDER BY fields.sort
    LIMIT 1
  )
  SELECT fields.k,
         fields.f ->> 'label',
         btrim(fields.f ->> 'productCode'),
         CASE WHEN fields.f ->> 'type' = 'bool' THEN 1::numeric ELSE (e.data ->> fields.k)::numeric END,
         (SELECT v FROM vn),
         fields.sort
  FROM e, fields
  WHERE nullif(btrim(fields.f ->> 'productCode'), '') IS NOT NULL
    AND CASE fields.f ->> 'type'
          WHEN 'bool' THEN e.data -> fields.k = 'true'::jsonb
          WHEN 'number' THEN coalesce(e.data -> fields.k @? '$ ? (@.type() == "number" && @ > 0)', false)
          WHEN 'int' THEN coalesce(e.data -> fields.k @? '$ ? (@.type() == "number" && @ > 0)', false)
          ELSE false
        END
  ORDER BY fields.sort
$$;
--> statement-breakpoint

-- Bestehende Startvorlage „Gas-Netzanschluss-Beleg“: Positionsnummern als Leistungen koppeln, Belegnummer markieren.
-- Nur fehlende Angaben werden ergänzt; eigene Änderungen an der Vorlage bleiben erhalten.
UPDATE form_templates t
SET schema = jsonb_set(t.schema, '{sections}', (
  SELECT coalesce(jsonb_agg(
    jsonb_set(sec, '{fields}', (
      SELECT coalesce(jsonb_agg(
        CASE
          WHEN fld ->> 'type' = 'bool' AND fld ->> 'key' ~ '^p[0-9]{8}$' AND NOT fld ? 'productCode'
            THEN fld || jsonb_build_object('productCode', substr(fld ->> 'key', 2))
          WHEN fld ->> 'type' = 'text' AND fld ->> 'key' = 'belegnummer' AND NOT fld ? 'voucher'
            THEN fld || '{"voucher": true}'::jsonb
          ELSE fld
        END ORDER BY fo), '[]'::jsonb)
      FROM jsonb_array_elements(sec -> 'fields') WITH ORDINALITY AS x(fld, fo)
    )) ORDER BY so), '[]'::jsonb)
  FROM jsonb_array_elements(t.schema -> 'sections') WITH ORDINALITY AS y(sec, so)
))
WHERE t.code = 'netzbetreiber-beleg';
