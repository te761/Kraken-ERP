#!/usr/bin/env bash
# Update auf eine neue Version: erst sichern, dann bauen und starten, auf „gesund“ warten.
#
#   scripts/update.sh            baut aus dem aktuellen Stand der Dateien
#   scripts/update.sh --pull     holt vorher die neueste Version mit git pull --ff-only
#
# Datenbank-Migrationen laufen beim Start der API automatisch. Geht etwas schief, schreibt das Skript den Rückweg auf
# (alte Programmversion zurückholen und die Sicherung mit scripts/restore.sh einspielen).
# shellcheck source=lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
[ -z "$DIRECT" ] || die "update.sh arbeitet mit docker compose (KRAKEN_DIRECT_DB nicht setzen)"
prev="$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || true)"

say "1/4 Sicherung …"
before="$(find "$BACKUP_DIR" -maxdepth 1 -mindepth 1 -type d -name '????-??-??_??????*' 2>/dev/null | sort | tail -1 || true)"
# Code 2: gesichert, nur die Kopie an den zweiten Ort fehlt (backup.sh hat gewarnt)
"$ROOT/scripts/backup.sh" || [ $? = 2 ] || die "Sicherung fehlgeschlagen – es wird nichts aktualisiert"
snap="$(find "$BACKUP_DIR" -maxdepth 1 -mindepth 1 -type d -name '????-??-??_??????*' | sort | tail -1)"
[ "$snap" != "$before" ] || die "Keine neue Sicherung entstanden"

if [ "${1:-}" = "--pull" ]; then
  say "2/4 Neueste Version holen …"
  git -C "$ROOT" pull --ff-only || die "git pull nicht möglich (lokale Änderungen?) – nichts wurde verändert"
else
  say "2/4 (ohne git pull)"
fi

rollback_hint() {
  warn "Rückweg:"
  [ -n "$prev" ] && warn "  1. alte Version zurückholen:  git checkout $prev"
  warn "  2. Datenbank zurückspielen:    scripts/restore.sh $snap"
  warn "  3. neu bauen und starten:      docker compose up -d --build"
}
say "3/4 Bauen und starten …"
if ! $DC build || ! $DC up -d; then rollback_hint; die "Bauen oder Starten fehlgeschlagen"; fi

say "4/4 Warten, bis Kraken antwortet …"
if wait_healthy 180; then
  say "Fertig. Version: $(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || say unbekannt). Sicherung davor: $snap"
else
  rollback_hint
  die "Kraken meldet sich nicht als gesund (docker compose logs api)"
fi
