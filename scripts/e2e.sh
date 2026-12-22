#!/usr/bin/env bash
# Browser-Tests: baut API und Oberfläche, füllt eine eigene Datenbank mit den Demodaten und klickt die wichtigsten Wege durch.
# Voraussetzung: PostgreSQL 16 mit der Datenbank erp_e2e (wird bei jedem Lauf GELEERT), Chromium (npx playwright install chromium).
#   E2E_DATABASE_URL  Standard: postgres://erp:erp@localhost:5432/erp_e2e
# Aufruf: scripts/e2e.sh             (alles)
#         scripts/e2e.sh rechnung    (nur passende Dateien; weitere Angaben gehen an „playwright test“)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
for app in api web; do
  cd "$ROOT/apps/$app"
  [ -d node_modules ] || npm ci --no-audit --no-fund
done

(cd "$ROOT/apps/api" && npm run build)
cd "$ROOT/apps/web"
npm run build
npx tsc --noEmit -p e2e
exec npx playwright test "$@"
