#!/usr/bin/env bash
# Führt alle automatischen Tests aus (API, Import, Betrieb, Node-RED, E-Rechnungsprüfung).
# Voraussetzung: PostgreSQL 16 mit leerer Datenbank erp_test (wird bei jedem Lauf zurückgesetzt).
#   TEST_DATABASE_URL  Standard: postgres://erp:erp@localhost:5432/erp_test
# Aufruf: scripts/test.sh            (alles)
#         scripts/test.sh api        (nur test/api.test.mjs)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export TEST_DATABASE_URL="${TEST_DATABASE_URL:-postgres://erp:erp@localhost:5432/erp_test}"
export EINVOICE_CHECK="${EINVOICE_CHECK:-1}"

# Node-RED-Test braucht die Pakete des Prozess-Editors (npm install statt npm ci, siehe apps/nodered/Dockerfile)
if [ ! -d "$ROOT/apps/nodered/node_modules/node-red" ]; then
  (cd "$ROOT/apps/nodered" && npm install --no-audit --no-fund)
fi

# E-Rechnungsprüfung: Python-Pakete (der erste Lauf klont die Prüfregeln)
if ! python3 -c 'import saxonche, lxml, pypdf' 2>/dev/null; then
  pip install --quiet saxonche lxml pypdf || pip install --quiet --break-system-packages saxonche lxml pypdf
fi

cd "$ROOT/apps/api"
[ -d node_modules ] || npm ci --no-audit --no-fund
npm run build

if [ "${1:-}" = "api" ]; then
  exec node --test --test-concurrency=1 test/api.test.mjs
fi
exec node --test --test-concurrency=1 test/*.test.mjs
