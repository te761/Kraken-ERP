-- Erinnerung: Gibt es seit 48 Stunden keine erfolgreiche Datensicherung, bekommen die Administratoren einmal am Tag eine Meldung.
-- Eine neue Installation hat 3 Tage Schonfrist.
CREATE OR REPLACE FUNCTION backup_remind() RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  last_ok timestamptz;
  first_user timestamptz;
  admins int[];
BEGIN
  SELECT max(at) INTO last_ok FROM backup_log WHERE kind = 'backup' AND ok;
  SELECT min(created_at) INTO first_user FROM users;
  IF last_ok IS NULL AND coalesce(first_user, now()) > now() - interval '3 days' THEN RETURN 0; END IF;
  IF last_ok IS NOT NULL AND last_ok > now() - interval '48 hours' THEN RETURN 0; END IF;
  IF EXISTS (SELECT 1 FROM backup_log WHERE kind = 'reminder' AND at > now() - interval '24 hours') THEN RETURN 0; END IF;
  admins := kraken_users_with('*', NULL);
  IF coalesce(array_length(admins, 1), 0) = 0 THEN RETURN 0; END IF;
  PERFORM kraken_notify(admins, 'Keine aktuelle Datensicherung',
    CASE WHEN last_ok IS NULL THEN 'Es wurde noch keine Sicherung gemeldet. Bitte scripts/backup.sh täglich einplanen (cron).'
         ELSE 'Die letzte erfolgreiche Sicherung ist vom ' || to_char(last_ok AT TIME ZONE 'Europe/Berlin', 'DD.MM.YYYY HH24:MI') || '. Bitte prüfen, ob scripts/backup.sh noch läuft.' END,
    '/einstellungen/system', 'system.backup', NULL, NULL);
  INSERT INTO backup_log (kind, ok, note) VALUES ('reminder', true, 'Erinnerung an die Administratoren');
  RETURN 1;
END $$;
