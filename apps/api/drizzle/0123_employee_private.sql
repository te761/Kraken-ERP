/* Mitarbeiter-Privatdaten (Issue #26): Anschrift, Geburtsdatum, Notizen, Ausweisnummer, Entlohnung, Urlaubsanspruch,
   Resturlaub und Überstunden-Saldo sieht und ändert nur, wer das Recht „employee.private“ hat (die eigene Zeile sieht jede
   Person selbst). Bestehende Rollen, die Mitarbeiter bearbeiten dürfen, bekommen es, damit sich dort nichts ändert. */
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['employee.private']) ORDER BY 1)
WHERE active AND NOT ('*' = ANY (permissions)) AND ('employee.write' = ANY (permissions) OR 'payroll_master_export.create' = ANY (permissions))
  AND NOT ('employee.private' = ANY (permissions));
