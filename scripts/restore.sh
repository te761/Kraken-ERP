#!/usr/bin/env bash
# Wiederherstellung aus einer Sicherung von backup.sh.
#
#   scripts/restore.sh backups/2026-11-15_023000        fragt zur Sicherheit nach
#   scripts/restore.sh backups/… --yes                  ohne Rückfrage
#
# Ablauf (die laufende Datenbank bleibt bei einem Fehler unberührt):
#  1. Prüfsummen prüfen, 2. aktuellen Stand vorsichtshalber noch einmal sichern, 3. Dienste anhalten,
#  4. Sicherung in eine NEUE Datenbank einspielen, 5. alte und neue Datenbank tauschen (die alte bleibt als <name>_old_<zeit>),
#  6. Node-RED-Abläufe zurückspielen, 7. Dienste starten und auf „gesund“ warten.
# Die Datei env.backup (JWT_SECRET, SECRET_KEY …) wird NICHT automatisch eingespielt – bei einem neuen Server als .env übernehmen.
# shellcheck source=lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
src="${1:-}"
[ -n "$src" ] && [ -d "$src" ] || die "Aufruf: scripts/restore.sh <Sicherungsordner> [--yes]"
src="$(cd "$src" && pwd)"
yes=0
[ "${2:-}" = "--yes" ] && yes=1
[ -f "$src/db.dump" ] || die "$src/db.dump fehlt"
( cd "$src" && sha256sum -c --quiet SHA256SUMS ) || die "Prüfsummen stimmen nicht – die Sicherung ist beschädigt"
say "Sicherung: $(basename "$src")"
[ -f "$src/INFO.txt" ] && sed 's/^/  /' "$src/INFO.txt"
if [ "$yes" != 1 ]; then
  say "ACHTUNG: Die aktuelle Datenbank wird durch diese Sicherung ersetzt. Alles seit der Sicherung geht verloren (es wird vorher noch eine Sicherung des jetzigen Stands angelegt)."
  read -r -p "Zum Fortfahren „ja“ eingeben: " answer
  [ "$answer" = "ja" ] || die "Abgebrochen"
fi

say "1/6 Sicherung des jetzigen Stands …"
"$ROOT/scripts/backup.sh" || die "Sicherung des jetzigen Stands fehlgeschlagen – nichts wurde verändert"

stop_services=0
if [ -z "$DIRECT" ]; then say "2/6 Dienste anhalten …"; $DC stop api web nodered >/dev/null; stop_services=1; fi
restart() { [ "$stop_services" = 1 ] && $DC up -d >/dev/null || true; }

ts="$(date +%Y%m%d%H%M%S)"
tmp="${DBNAME}_restore_$ts"
old="${DBNAME}_old_$ts"
say "3/6 Sicherung in neue Datenbank einspielen …"
db_admin -c "CREATE DATABASE \"$tmp\""
if ! db_restore_into "$tmp" < "$src/db.dump"; then
  db_admin -c "DROP DATABASE IF EXISTS \"$tmp\"" || true
  restart
  die "Einspielen fehlgeschlagen – die bisherige Datenbank ist unverändert"
fi

say "4/6 Datenbanken tauschen …"
db_admin -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$DBNAME' AND pid <> pg_backend_pid()" >/dev/null
db_admin -c "ALTER DATABASE \"$DBNAME\" RENAME TO \"$old\"" -c "ALTER DATABASE \"$tmp\" RENAME TO \"$DBNAME\""

say "5/6 Node-RED-Abläufe …"
if [ -f "$src/nodered.tgz" ] && have_nodered; then
  $DC exec -T nodered sh -c 'find /data -mindepth 1 -maxdepth 1 -exec rm -rf {} +; tar -C /data -xzf -' < "$src/nodered.tgz"
else
  say "  übersprungen"
fi

say "6/6 Dienste starten …"
restart
if wait_healthy 120; then
  log_event restore true "" "$src" "Wiederhergestellt; alte Datenbank: $old"
  say "Fertig. Kraken läuft mit dem Stand der Sicherung."
else
  warn "Kraken meldet sich nicht als gesund – Protokoll ansehen: docker compose logs api"
fi
say "Die bisherige Datenbank liegt noch als \"$old\" (belegt Platz). Wenn alles stimmt, löschen mit:"
say "  scripts/drop-old-db.sh $old"
