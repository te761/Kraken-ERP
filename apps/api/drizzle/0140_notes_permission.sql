-- Notizen brauchen jetzt Bearbeiten-Recht oder das eigene Recht „notes.write“; der Dienstzugang Node-RED schreibt weiter Notizen
UPDATE roles SET permissions = permissions || ARRAY['notes.write']
WHERE name = 'Prozesse (Node-RED)' AND NOT permissions @> ARRAY['notes.write'];
