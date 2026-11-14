#!/usr/bin/env bash
# Datensicherung: Datenbank (pg_dump, komprimiert), Node-RED-Abläufe und .env (die Schlüssel!) in einem Ordner je Sicherung.
#
#   scripts/backup.sh                 legt backups/JJJJ-MM-TT_HHMMSS/ an
#
# Einstellungen (Umgebung): BACKUP_DIR (Standard ./backups), BACKUP_KEEP_DAYS (14), BACKUP_KEEP_MIN (3, so viele bleiben immer),
# BACKUP_AFTER_CMD (Befehl, der mit dem Sicherungsordner als Argument läuft – z. B. rsync/rclone auf einen zweiten Ort).
# Täglich einplanen, z. B. crontab: 30 2 * * * cd /opt/kraken && scripts/backup.sh >> backups/backup.log 2>&1
# Exit 0 = alles ok, 1 = Sicherung fehlgeschlagen, 2 = gesichert, aber der Befehl BACKUP_AFTER_CMD ist fehlgeschlagen.
# shellcheck source=lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
umask 077
KEEP_DAYS=${BACKUP_KEEP_DAYS:-14}
KEEP_MIN=${BACKUP_KEEP_MIN:-3}
stamp="$(date +%F_%H%M%S)"
mkdir -p "$BACKUP_DIR"
dir="$BACKUP_DIR/$stamp"
# zwei Sicherungen in derselben Sekunde (z. B. vor einer Wiederherstellung) dürfen sich nie überschreiben
n=1
until mkdir "$dir" 2>/dev/null; do n=$((n + 1)); dir="$BACKUP_DIR/$stamp-$n"; done
stamp="$(basename "$dir")"

fail() {
  local code=$?
  warn "Sicherung fehlgeschlagen (Schritt: ${step:-unbekannt}, Code $code) – unvollständiger Ordner wird entfernt"
  rm -rf "$dir"
  log_event backup false "" "$dir" "fehlgeschlagen: ${step:-unbekannt}"
  exit 1
}
trap fail ERR
die() { warn "$*"; false; }

step="Datenbank"
db_dump > "$dir/db.dump.part"
[ -s "$dir/db.dump.part" ] || die "Dump ist leer"
db_list < "$dir/db.dump.part" | grep -q . || die "Dump nicht lesbar"
mv "$dir/db.dump.part" "$dir/db.dump"

step="Node-RED"
if have_nodered; then
  $DC exec -T nodered tar -C /data -czf - . > "$dir/nodered.tgz.part"
  tar -tzf "$dir/nodered.tgz.part" >/dev/null
  mv "$dir/nodered.tgz.part" "$dir/nodered.tgz"
else
  say "Node-RED übersprungen (kein Container oder KRAKEN_SKIP_NODERED=1)"
fi

step="Schlüssel (.env)"
if [ -f "$ROOT/.env" ]; then cp "$ROOT/.env" "$dir/env.backup"; else warn ".env nicht gefunden – die Schlüssel (JWT_SECRET, SECRET_KEY, NODERED_CREDENTIAL_SECRET) müssen separat gesichert sein"; fi

step="Prüfsummen"
{
  say "Sicherung: $stamp"
  say "Stand: $(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || say unbekannt)"
  say "Datenbank: $DBNAME"
} > "$dir/INFO.txt"
( cd "$dir" && sha256sum -- * > SHA256SUMS )

size=$(du -sb "$dir" | cut -f1)
trap - ERR
log_event backup true "$size" "$dir" "Datenbank$([ -f "$dir/nodered.tgz" ] && echo ', Node-RED')$([ -f "$dir/env.backup" ] && echo ', Schlüssel')"
say "Sicherung fertig: $dir ($((size / 1024 / 1024)) MB)"

# Aufbewahrung: ältere als KEEP_DAYS entfernen, die neuesten KEEP_MIN bleiben immer
cutoff="$(date -d "-$KEEP_DAYS days" +%F)"
i=0
for d in $(find "$BACKUP_DIR" -maxdepth 1 -mindepth 1 -type d -name '????-??-??_??????*' | sort -r); do
  i=$((i + 1))
  name="$(basename "$d")"
  if [ "$i" -gt "$KEEP_MIN" ] && [[ "${name:0:10}" < "$cutoff" ]]; then
    rm -rf "$d"
    say "Alte Sicherung entfernt: $name"
  fi
done

if [ -n "${BACKUP_AFTER_CMD:-}" ]; then
  if ! $BACKUP_AFTER_CMD "$dir"; then
    warn "BACKUP_AFTER_CMD ist fehlgeschlagen – die Sicherung liegt nur hier: $dir"
    log_event backup false "" "$dir" "Kopie an zweiten Ort fehlgeschlagen"
    exit 2
  fi
fi
