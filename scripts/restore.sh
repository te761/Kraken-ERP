#!/usr/bin/env bash
# Wiederherstellung aus einer Sicherung von backup.sh.
#
#   scripts/restore.sh backups/2026-11-15_023000        fragt zur Sicherheit nach
#   scripts/restore.sh backups/… --yes                  ohne Rückfrage
#   scripts/restore.sh backups/… --skip-backup          den jetzigen Stand nicht noch einmal sichern (z. B. weil er beschädigt ist;
#                                                       die alte Datenbank bleibt auch dann liegen)
#
# Ablauf (die laufende Datenbank bleibt bei einem Fehler unberührt):
#  1. Prüfsummen prüfen, 2. aktuellen Stand vorsichtshalber noch einmal sichern, 3. Dienste anhalten,
#  4. Sicherung in eine NEUE Datenbank einspielen, 5. alte und neue Datenbank tauschen (die alte bleibt als <name>_old_<zeit>),
#  6. Dienste starten und auf „gesund“ warten. Automatisierungen stehen in der Datenbank und kommen mit ihr zurück.
# Die Datei env.backup (JWT_SECRET, SECRET_KEY …) wird NICHT automatisch eingespielt – bei einem neuen Server als .env übernehmen.
# shellcheck source=lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
src="${1:-}"
[ -n "$src" ] && [ -d "$src" ] || die "Aufruf: scripts/restore.sh <Sicherungsordner> [--yes]"
src="$(cd "$src" && pwd)"
yes=0
skip=0
for a in "${@:2}"; do
  case "$a" in
    --yes) yes=1 ;;
    --skip-backup) skip=1 ;;
    *) die "Unbekannte Angabe: $a" ;;
  esac
done
[ -f "$src/db.dump" ] || die "$src/db.dump fehlt"
( cd "$src" && sha256sum -c --quiet SHA256SUMS ) || die "Prüfsummen stimmen nicht – die Sicherung ist beschädigt"
say "Sicherung: $(basename "$src")"
[ -f "$src/INFO.txt" ] && sed 's/^/  /' "$src/INFO.txt"
if [ "$yes" != 1 ]; then
  say "ACHTUNG: Die aktuelle Datenbank wird durch diese Sicherung ersetzt. Alles seit der Sicherung geht verloren ($([ "$skip" = 1 ] && echo "die bisherige Datenbank bleibt daneben liegen" || echo "es wird vorher noch eine Sicherung des jetzigen Stands angelegt"))."
  read -r -p "Zum Fortfahren „ja“ eingeben: " answer
  [ "$answer" = "ja" ] || die "Abgebrochen"
fi

if [ "$skip" = 1 ]; then
  say "1/5 (ohne Sicherung des jetzigen Stands)"
else
  say "1/5 Sicherung des jetzigen Stands …"
  # Code 2: gesichert, nur die Kopie an den zweiten Ort fehlt
  "$ROOT/scripts/backup.sh" || [ $? = 2 ] || die "Sicherung des jetzigen Stands fehlgeschlagen – nichts wurde verändert. Ist die jetzige Datenbank beschädigt: noch einmal mit --skip-backup"
fi

stop_services=0
if [ -z "$DIRECT" ]; then say "2/5 Dienste anhalten …"; $DC stop api web >/dev/null; stop_services=1; fi
restart() { [ "$stop_services" = 1 ] && $DC up -d >/dev/null || true; }

ts="$(date +%Y%m%d%H%M%S)"
tmp="${DBNAME}_restore_$ts"
old="${DBNAME}_old_$ts"
say "3/5 Sicherung in neue Datenbank einspielen …"
db_admin -c "CREATE DATABASE \"$tmp\""
if ! db_restore_into "$tmp" < "$src/db.dump"; then
  db_admin -c "DROP DATABASE IF EXISTS \"$tmp\"" || true
  restart
  die "Einspielen fehlgeschlagen – die bisherige Datenbank ist unverändert"
fi

say "4/5 Datenbanken tauschen …"
# erst neue Verbindungen sperren: Eine laufende API verbindet sich sonst sofort wieder, und das Umbenennen scheitert
swap() {
  db_admin -c "ALTER DATABASE \"$DBNAME\" ALLOW_CONNECTIONS false" &&
    db_admin -c "SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE datname = '$DBNAME' AND pid <> pg_backend_pid()" >/dev/null &&
    db_admin -c "BEGIN; ALTER DATABASE \"$DBNAME\" RENAME TO \"$old\"; ALTER DATABASE \"$tmp\" RENAME TO \"$DBNAME\"; COMMIT"
}
if ! swap; then
  db_admin -c "ALTER DATABASE \"$DBNAME\" ALLOW_CONNECTIONS true" || true
  db_admin -c "DROP DATABASE IF EXISTS \"$tmp\"" || true
  restart
  die "Tauschen fehlgeschlagen – die bisherige Datenbank ist unverändert"
fi
db_admin -c "ALTER DATABASE \"$old\" ALLOW_CONNECTIONS true" || true

say "5/5 Dienste starten …"
restart
if wait_healthy 120; then
  log_event restore true "" "$src" "Wiederhergestellt; alte Datenbank: $old"
  if [ -n "$DIRECT" ]; then
    say "Fertig. Jetzt die API neu starten – sie arbeitet sonst mit Einstellungen des vorigen Stands weiter."
  else
    say "Fertig. Kraken läuft mit dem Stand der Sicherung."
  fi
else
  warn "Kraken meldet sich nicht als gesund – Protokoll ansehen: docker compose logs api"
  code=1
fi
say "Die bisherige Datenbank liegt noch als \"$old\" (belegt Platz). Wenn alles stimmt, löschen mit:"
say "  scripts/drop-old-db.sh $old"
exit "${code:-0}"
