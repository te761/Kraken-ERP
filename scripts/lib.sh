#!/usr/bin/env bash
# Gemeinsame Funktionen für backup.sh, restore.sh und update.sh.
#
# Normalfall: Kraken läuft mit docker compose (Dienste db, api, web, gotenberg), Skripte im Verzeichnis des Projekts ausführen.
# Mit KRAKEN_DIRECT_DB=postgres://benutzer:passwort@host:5432/datenbank arbeiten die Skripte direkt gegen eine Datenbank
# (verwaltete oder externe Datenbank, ohne den db-Container; pg_dump, pg_restore und psql müssen installiert sein).
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
DC=${KRAKEN_COMPOSE:-docker compose}
BACKUP_DIR=${BACKUP_DIR:-$ROOT/backups}
DIRECT=${KRAKEN_DIRECT_DB:-}
DBNAME=erp

say() { printf '%s\n' "$*"; }
warn() { printf 'Achtung: %s\n' "$*" >&2; }
die() { printf 'Fehler: %s\n' "$*" >&2; exit 1; }

if [ -n "$DIRECT" ]; then
  DBNAME="${DIRECT##*/}"; DBNAME="${DBNAME%%\?*}"
  DBBASE="${DIRECT%/*}"
  command -v pg_dump >/dev/null || die "pg_dump nicht gefunden (KRAKEN_DIRECT_DB gesetzt)"
  # Werkzeuge einer neueren Hauptversion als der Server schreiben Befehle, die der Server beim Einspielen nicht kennt
  # (z. B. „SET transaction_timeout“ ab PostgreSQL 17) – dann scheitert die Wiederherstellung. Passende Version verwenden.
  _cv=$(pg_dump --version 2>/dev/null | grep -oE '[0-9]+' | head -1 || true)
  _sv=$(psql "$DIRECT" -XAtqc 'SHOW server_version_num' 2>/dev/null || true)
  _sv=$(( ${_sv:-0} / 10000 ))
  if [ "${_cv:-0}" -gt 0 ] && [ "$_sv" -gt 0 ] && [ "$_cv" -gt "$_sv" ]; then
    warn "pg_dump/pg_restore sind Version $_cv, der Server $_sv – Sicherungen lassen sich so ggf. nicht einspielen. Werkzeuge der Version $_sv verwenden (z. B. PATH=/usr/lib/postgresql/$_sv/bin:\$PATH)."
  fi
fi

# Dump im Custom-Format nach stdout
db_dump() {
  if [ -n "$DIRECT" ]; then pg_dump -Fc --no-owner "$DIRECT"; else $DC exec -T db pg_dump -U erp -Fc --no-owner "$DBNAME"; fi
}
# Liest einen Dump (stdin) einmal ganz, auch die Daten – prüft, dass sich die Datei einspielen lässt.
# Ohne Pipe: „pg_restore --list | grep -q“ bricht pg_restore ab, sobald das Verzeichnis größer als der Pipe-Puffer (64 KB) ist.
db_check() {
  if [ -n "$DIRECT" ]; then pg_restore -f /dev/null; else $DC exec -T db pg_restore -f /dev/null; fi
}
# SQL gegen die Kraken-Datenbank
db_sql() {
  if [ -n "$DIRECT" ]; then psql "$DIRECT" -X -q -v ON_ERROR_STOP=1 "$@"; else $DC exec -T db psql -U erp -d "$DBNAME" -X -q -v ON_ERROR_STOP=1 "$@"; fi
}
# SQL gegen die Wartungsdatenbank (zum Anlegen, Umbenennen, Löschen von Datenbanken)
db_admin() {
  if [ -n "$DIRECT" ]; then psql "$DBBASE/postgres" -X -q -v ON_ERROR_STOP=1 "$@"; else $DC exec -T db psql -U erp -d postgres -X -q -v ON_ERROR_STOP=1 "$@"; fi
}
# Dump (stdin) in eine bestehende, leere Datenbank zurückspielen; bei einem Fehler Abbruch
db_restore_into() {
  if [ -n "$DIRECT" ]; then pg_restore --no-owner --no-acl --exit-on-error -d "$DBBASE/$1"; else $DC exec -T db pg_restore -U erp --no-owner --no-acl --exit-on-error -d "$1"; fi
}

# Eintrag im Betriebsprotokoll (Einstellungen › System); Fehler dabei sind nicht kritisch
log_event() { # art ok größe ort notiz
  db_sql -c "INSERT INTO backup_log (kind, ok, size_bytes, location, note) VALUES ('$1', $2, ${3:-NULL}, '$(printf '%s' "${4:-}" | sed "s/'/''/g")', '$(printf '%s' "${5:-}" | sed "s/'/''/g")')" >/dev/null 2>&1 \
    || warn "Betriebsprotokoll konnte nicht geschrieben werden (Datenbank erreichbar? Migration 0115 schon gelaufen?)"
}

wait_healthy() { # Sekunden
  local i
  [ -n "$DIRECT" ] && return 0
  for ((i = 0; i < ${1:-90}; i += 3)); do
    if $DC exec -T api wget -qO- http://localhost:3000/api/health 2>/dev/null | grep -q '"ok"'; then return 0; fi
    sleep 3
  done
  return 1
}
