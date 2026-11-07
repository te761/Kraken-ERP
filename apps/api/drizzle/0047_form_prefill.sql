/* Vorbelegen von Formularfeldern war fest im Code (Feldkürzel strasse, ort, belegnummer, eqNa).
   Jetzt sagt jedes Formularfeld selbst, woraus es vorbelegt wird (prefill); bestehende Vorlagen bekommen das hier. */
UPDATE form_templates t SET schema = jsonb_set(t.schema, '{sections}', (
  SELECT jsonb_agg(jsonb_set(sec, '{fields}', (
    SELECT coalesce(jsonb_agg(
      CASE
        WHEN f ? 'prefill' THEN f
        WHEN f ->> 'key' = 'strasse' THEN f || '{"prefill": "siteStreet"}'
        WHEN f ->> 'key' = 'ort' THEN f || '{"prefill": "siteZip siteCity"}'
        WHEN f ->> 'key' = 'belegnummer' THEN f || '{"prefill": "voucherNumber"}'
        WHEN f ->> 'key' = 'eqNa' AND EXISTS (SELECT 1 FROM custom_fields WHERE model = 'task' AND code = 'objekt_id') THEN f || '{"prefill": "x_objekt_id"}'
        ELSE f
      END ORDER BY fo), '[]'::jsonb)
    FROM jsonb_array_elements(sec -> 'fields') WITH ORDINALITY x(f, fo))) ORDER BY so)
  FROM jsonb_array_elements(t.schema -> 'sections') WITH ORDINALITY y(sec, so)))
WHERE t.schema::text ~ '"key": "(strasse|ort|belegnummer|eqNa)"';
