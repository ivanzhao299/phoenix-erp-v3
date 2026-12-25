#!/usr/bin/env bash
# Local disposable cluster only. Never accepts an existing database.
set -Eeuo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
[[ $# == 0 && -z ${R0_HOST:-}${R0_DATABASE:-}${R0_USER:-}${R0_PORT:-}${R0_PASSWORD:-}${PGPORT:-}${PGDATABASE:-}${PGUSER:-}${PGPASSWORD:-}${NODE_OPTIONS:-} ]] || exit 2
[[ $purpose == r0accept || $purpose == r0preview ]]
source scripts/rollout/sandbox-db.sh
# Browser crash profiles and temporary downloads must not compete for a small
# host /tmp. Use the fixture's private directory unless the caller supplied one.
if [[ $purpose == r0accept && -z ${TMPDIR:-} ]]; then
  mkdir -m 700 "$scratch/browser-tmp"
  export TMPDIR="$scratch/browser-tmp"
fi
[[ $(docker inspect --format '{{index .Config.Labels "phoenix.rollout.fixture"}}' "$instance") == "$owner" ]]
[[ "$DB_HOST:$DB_PORT" == "$port" && $(sql 'SHOW server_version_num') == 18???? ]]
[[ -f apps/api/dist/r0/main.js && -f apps/api/dist/r0/install.js ]]
export R0_HOST=127.0.0.1 R0_PORT="$DB_PORT" R0_RUNTIME_ROLE=r0_runtime R0_USER=r0_migrate
random_hex(){ node -p "require('crypto').randomBytes(32).toString('hex')"; }
export R0_PASSWORD R0_KEY R0_INSTANCE R0_CONFIG_INVITE R0_CONTROL_INVITE
R0_PASSWORD=$(random_hex)
runtime_password=$(random_hex)
R0_KEY=$(random_hex)
R0_INSTANCE=$(node -p 'require("crypto").randomUUID()')
R0_CONFIG_INVITE=$(random_hex)
R0_CONTROL_INVITE=$(random_hex)
export R0_CONFIG_LOGIN=setup01 R0_CONFIG_LABEL=配置人 R0_CONFIG_ROSTER=fixture-101
export R0_CONTROL_LOGIN=check02 R0_CONTROL_LABEL=复核人 R0_CONTROL_ROSTER=fixture-102 R0_VERIFICATION=isolated-uat
printf "CREATE ROLE r0_migrate LOGIN PASSWORD '%s';CREATE ROLE r0_runtime LOGIN PASSWORD '%s';CREATE ROLE r0_backup LOGIN;\n" "$R0_PASSWORD" "$runtime_password" | psql -qX -v ON_ERROR_STOP=1
local_db(){ docker exec -i "$instance" psql -qXAt -v ON_ERROR_STOP=1 -U phoenix_v3 -d "$R0_DATABASE" "$@"; }
