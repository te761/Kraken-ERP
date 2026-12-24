#!/usr/bin/env bash
# Startet den ganzen Stapel (docker compose) mit Zufallsgeheimnissen und prüft das Zusammenspiel von außen:
#   - /api/health über nginx (Web → API, Datenbank)
#   - GET / liefert 200 und eine Content-Security-Policy; das WebAssembly des Barcode-Scanners kommt komprimiert
#   - Webformulare der Automatisierungen (/api/hooks/…, auch die alte Adresse /prozesse/hook/…) kommen bei der API an
#   - Dokumentenwandlung (Gotenberg): von der API aus nutzbar (Text → PDF), aber vom Web-Container nicht erreichbar, und sie
#     selbst erreicht weder Web noch das Internet (Netz „docconv“, intern)
#   - Sicherung und Wiederherstellung auf einem leeren Server (backup.sh, restore.sh): Anmeldung geht, Daten und Dateien sind da
# Danach wird alles wieder entfernt (auch die Volumes). Aufruf: scripts/smoke.sh
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

ENV_FILE="$(mktemp)"
BACKUPS="$(mktemp -d)"
trap 'docker compose --env-file "$ENV_FILE" down -v --remove-orphans >/dev/null 2>&1 || true; rm -rf "$ENV_FILE" "$BACKUPS"' EXIT
rand() { openssl rand -base64 36 | tr -d '/+=\n' | cut -c1-40; }
cat > "$ENV_FILE" <<ENV
POSTGRES_PASSWORD=$(rand)
JWT_SECRET=$(rand)
SECRET_KEY=$(rand)
ADMIN_PASSWORD=$(rand)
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
# unbekanntes Formular: 404 von der API (die Startseite würde mit 200 antworten)
check "Webformular über nginx" 404 -X POST -d 'name=Smoke' "$BASE/api/hooks/smoke-test"
check "alte Formularadresse /prozesse/hook/" 404 -X POST -d 'name=Smoke' "$BASE/prozesse/hook/smoke-test"
DC=(docker compose --env-file "$ENV_FILE")
WASM=$("${DC[@]}" exec -T web sh -c 'cd /usr/share/nginx/html/assets && ls zxing_reader-*.wasm' 2>/dev/null | head -n 1 || true)
if [ -n "$WASM" ] && curl -s -o /dev/null -D - -H 'Accept-Encoding: gzip' "$BASE/assets/$WASM" | grep -qi '^content-encoding: gzip'; then
  echo "ok   WebAssembly komprimiert ($WASM)"
else
  echo "FEHL WebAssembly des Barcode-Scanners nicht gefunden oder nicht komprimiert"; fail=1
fi
expect_ok() { if "$@" >/dev/null 2>&1; then echo "ok   $WHAT"; else echo "FEHL $WHAT"; fail=1; fi; }
expect_fail() { if "$@" >/dev/null 2>&1; then echo "FEHL $WHAT (erreichbar)"; fail=1; else echo "ok   $WHAT"; fi; }
WHAT="API wandelt über Gotenberg Text in PDF"
expect_ok "${DC[@]}" exec -T api node -e "
  const f = new FormData(); f.append('files', new Blob(['Kraken Smoke-Test']), 'probe.txt');
  fetch('http://gotenberg:3000/forms/libreoffice/convert', { method: 'POST', body: f })
    .then(async (r) => { const b = Buffer.from(await r.arrayBuffer()); process.exit(r.ok && b.subarray(0, 5).toString() === '%PDF-' ? 0 : 1); })
    .catch(() => process.exit(1));"
WHAT="Web-Container erreicht Gotenberg nicht"
expect_fail "${DC[@]}" exec -T web wget -q -T 5 -O /dev/null http://gotenberg:3000/health
if "${DC[@]}" exec -T gotenberg sh -c 'command -v curl' >/dev/null 2>&1; then
  WHAT="Gotenberg erreicht den Web-Container nicht"
  expect_fail "${DC[@]}" exec -T gotenberg curl -s -m 5 -o /dev/null http://web/
  WHAT="Gotenberg erreicht das Internet nicht"
  expect_fail "${DC[@]}" exec -T gotenberg curl -s -m 5 -o /dev/null https://example.com/
else
  echo "Hinweis: im Gotenberg-Abbild fehlt curl – Prüfung von innen übersprungen"
fi

# Sicherung → Server weg (auch das Datenbank-Volume) → leerer neuer Server → Wiederherstellung
export KRAKEN_COMPOSE="docker compose --env-file $ENV_FILE" BACKUP_DIR="$BACKUPS"
PASS=$(sed -n 's/^ADMIN_PASSWORD=//p' "$ENV_FILE")
login() { curl -fsS -H 'content-type: application/json' -d "{\"login\":\"admin@example.com\",\"password\":\"$PASS\"}" "$BASE/api/auth/login" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p'; }
sql() { "${DC[@]}" exec -T db psql -U erp -d erp -XAtqc "$1"; }
WHAT="Kontakt angelegt"
expect_ok curl -fsS -H "authorization: Bearer $(login)" -H 'content-type: application/json' -d '{"name":"Smoke GmbH","isCustomer":true}' "$BASE/api/models/partner"
sql "INSERT INTO attachments (model, record_id, name, mime_type, size, data) SELECT 'partner', id, 'smoke.bin', 'application/octet-stream', 4, '\\x00ff10ab' FROM partners WHERE name = 'Smoke GmbH'"
if scripts/backup.sh; then echo "ok   Sicherung"; else echo "FEHL Sicherung"; fail=1; fi
SAVED=$(find "$BACKUPS" -mindepth 1 -maxdepth 1 -type d | head -n 1)
"${DC[@]}" down -v >/dev/null 2>&1
"${DC[@]}" up -d --wait db >/dev/null 2>&1
if [ -n "$SAVED" ] && scripts/restore.sh "$SAVED" --yes; then echo "ok   Wiederherstellung auf leerem Server"; else echo "FEHL Wiederherstellung"; fail=1; fi
WHAT="Anmeldung nach der Wiederherstellung"
expect_ok test -n "$(login || true)"
WHAT="Kontakt und Datei nach der Wiederherstellung"
expect_ok test "$(sql "SELECT encode(a.data, 'hex') FROM attachments a JOIN partners p ON p.id = a.record_id WHERE p.name = 'Smoke GmbH'" || true)" = 00ff10ab

if [ "$fail" != 0 ]; then docker compose --env-file "$ENV_FILE" logs --tail 80; fi
exit "$fail"
