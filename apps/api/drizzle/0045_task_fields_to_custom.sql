/* Bisher feste Felder an Aufgaben aus der Odoo-Studio-Übernahme werden eigene Felder (custom_fields).
   Nur wo Daten vorhanden sind, werden die Felder angelegt und die Werte übernommen – eine neue Installation bleibt neutral.
   Die Spalten selbst entfallen in der nächsten Migration. */
DO $$
DECLARE
  has_data boolean;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM tasks
    WHERE grid_operator IS NOT NULL OR object_id IS NOT NULL OR connection_commitment_until IS NOT NULL
       OR offer_sent_at IS NOT NULL OR offer_accepted_at IS NOT NULL OR nvp_status IS NOT NULL OR nvp_requested_at IS NOT NULL
  ) INTO has_data;
  IF NOT has_data THEN RETURN; END IF;

  INSERT INTO custom_fields (model, table_name, code, label, type, searchable, in_list, section, sequence, reference, import_key, help) VALUES
    ('task', 'tasks', 'netzbetreiber', 'Netzbetreiber', 'char', true, false, 'Netzanschluss', 10, false, 'x_studio_grid_operator', NULL),
    ('task', 'tasks', 'objekt_id', 'Objekt-ID (EQ_NA)', 'char', true, false, 'Netzanschluss', 20, true, 'x_studio_object_ref', 'Steht sie auf einem Aufmaßblatt, wird es dieser Aufgabe zugeordnet'),
    ('task', 'tasks', 'anschlusszusage_bis', 'Anschlusszusage gültig bis', 'date', false, false, 'Netzanschluss', 30, false, 'x_studio_connection_commitment_until', NULL),
    ('task', 'tasks', 'angebot_an_ag_am', 'Angebot an AG gesendet am', 'date', false, false, 'Netzanschluss', 40, false, 'x_studio_offer_sent_on', NULL),
    ('task', 'tasks', 'angebot_angenommen_am', 'Angebot angenommen am', 'date', false, false, 'Netzanschluss', 50, false, 'x_studio_offer_accepted_on', NULL),
    ('task', 'tasks', 'nvp_gestellt_am', 'NVP gestellt am', 'date', false, false, 'Netzanschluss', 60, false, 'x_studio_nvp_requested_on', NULL),
    ('task', 'tasks', 'nvp_genehmigt', 'NVP genehmigt', 'bool', false, false, 'Netzanschluss', 70, false, 'x_studio_nvp_approved', NULL),
    ('task', 'tasks', 'nvp_abgelehnt', 'NVP abgelehnt', 'bool', false, false, 'Netzanschluss', 80, false, 'x_studio_nvp_rejected', NULL)
  ON CONFLICT (model, code) DO NOTHING;

  UPDATE tasks SET custom = custom || jsonb_strip_nulls(jsonb_build_object(
    'netzbetreiber', grid_operator,
    'objekt_id', object_id,
    'anschlusszusage_bis', connection_commitment_until::text,
    'angebot_an_ag_am', offer_sent_at::text,
    'angebot_angenommen_am', offer_accepted_at::text,
    'nvp_gestellt_am', nvp_requested_at::text,
    'nvp_genehmigt', CASE WHEN nvp_status = 'approved' THEN true END,
    'nvp_abgelehnt', CASE WHEN nvp_status = 'rejected' THEN true END))
  WHERE grid_operator IS NOT NULL OR object_id IS NOT NULL OR connection_commitment_until IS NOT NULL
     OR offer_sent_at IS NOT NULL OR offer_accepted_at IS NOT NULL OR nvp_status IS NOT NULL OR nvp_requested_at IS NOT NULL;
END $$;
