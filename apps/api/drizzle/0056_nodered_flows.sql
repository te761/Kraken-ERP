/* Node-RED-Beispielabläufe: E-Mails zu Datensätzen (Bestellung an Lieferant …), Leads aus Website-Anfragen
   und Verlängerungen, betroffene Einsätze bei Abwesenheiten. Der Dienstzugang bekommt genau diese Rechte dazu. */
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['leave.read', 'leave_type.read', 'mail.send', 'lead.create']) ORDER BY 1),
  description = 'Für den Dienstzugang von Node-RED: liest Geschäftsdaten, Ereignisse und Abwesenheiten (ohne Diagnosen), schreibt Notizen, legt Leads an, versendet E-Mails zu Datensätzen. Weitere Schreibrechte nur gezielt ergänzen.'
  WHERE name = 'Prozesse (Node-RED)';
