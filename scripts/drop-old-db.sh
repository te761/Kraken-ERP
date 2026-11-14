#!/usr/bin/env bash
# Löscht eine bei restore.sh übrig gebliebene alte Datenbank (Name wie ausgegeben, z. B. erp_old_20261115023000).
# shellcheck source=lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
name="${1:-}"
[[ "$name" =~ ^${DBNAME}_old_[0-9]{14}$ ]] || die "Aufruf: scripts/drop-old-db.sh ${DBNAME}_old_<Zeit> (nur Datenbanken, die restore.sh angelegt hat)"
db_admin -c "DROP DATABASE \"$name\""
say "Gelöscht: $name"
