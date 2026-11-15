-- Node-RED darf Aufträge im Projekt lesen (Vorlage „Auftrag nicht erledigt“)
UPDATE roles SET permissions = permissions || ARRAY['work_order.read']
WHERE name = 'Prozesse (Node-RED)' AND NOT permissions @> ARRAY['work_order.read'];
