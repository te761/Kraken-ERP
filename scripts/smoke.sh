#!/usr/bin/env bash
# Startet den ganzen Stapel (docker compose) mit Zufallsgeheimnissen und prüft das Zusammenspiel von außen:
#   - /api/health über nginx (Web → API, Datenbank)
#   - GET / liefert 200 und eine Content-Security-Policy
#   - Prozess-Editor /prozesse/ aus einem privaten Netz erreichbar, mit X-Forwarded-For einer öffentlichen Adresse 403
# Danach wird alles wieder entfernt (auch die Volumes). Aufruf: scripts/smoke.sh
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

ENV_FILE="$(mktemp)"
trap 'docker compose --env-file "$ENV_FILE" down -v --remove-orphans >/dev/null 2>&1 || true; rm -f "$ENV_FILE"' EXIT
rand() { openssl rand -base64 36 | tr -d '/+=\n' | cut -c1-40; }
cat > "$ENV_FILE" <<ENV
POSTGRES_PASSWORD=$(rand)
JWT_SECRET=$(rand)
SECRET_KEY=$(rand)
ADMIN_PASSWORD=$(rand)
NODERED_CREDENTIAL_SECRET=$(rand)
WEB_PORT=18080
INBOX_SMTP_PUBLISH=12525
ENV

docker compose --env-file "$ENV_FILE" up -d --build
BASE=http://127.0.0.1:18080
echo "Warte auf die API …"
for i in $(seq 1 90); do
  if curl -fsS "$BASE/api/health" >/dev/null 2>&1; then break; fi
  if [ "$i" = 90 ]; then docker compose --env-file "$ENV_FILE" logs --tail 80; echo "API antwortet nicht"; exit 1; fi
  sleep 2
done

fail=0
check() { # Beschreibung, erwarteter Status, curl-Argumente …
  local what=$1 want=$2; shift 2
  local got
  got=$(curl -s -o /dev/null -w '%{http_code}' "$@")
  if [ "$got" = "$want" ]; then echo "ok   $what ($got)"; else echo "FEHL $what: erwartet $want, bekommen $got"; fail=1; fi
}
check "API über nginx" 200 "$BASE/api/health"
check "Startseite" 200 "$BASE/"
if curl -sI "$BASE/" | grep -qi '^content-security-policy:'; then echo "ok   Content-Security-Policy gesetzt"; else echo "FEHL Content-Security-Policy fehlt"; fail=1; fi
check "Prozess-Editor aus privatem Netz" 200 "$BASE/prozesse/"
check "Prozess-Editor von öffentlicher Adresse" 403 -H 'X-Forwarded-For: 203.0.113.9' "$BASE/prozesse/"
if [ "$fail" != 0 ]; then docker compose --env-file "$ENV_FILE" logs --tail 80; fi
exit "$fail"
