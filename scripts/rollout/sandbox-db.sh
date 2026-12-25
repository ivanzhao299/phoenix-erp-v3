#!/usr/bin/env bash
# Sourced only by local acceptance commands. Create one private server and never borrow a running instance.
set -euo pipefail
[[ -z ${DOCKER_HOST:-}${DOCKER_CONTEXT:-} && $(docker context inspect --format '{{.Endpoints.docker.Host}}') == unix:///* ]] ||
  { echo 'Only a local Docker socket is permitted.' >&2; exit 1; }
umask 077
root=$(git rev-parse --show-toplevel)
cd "$root"
for f in .env .env.local apps/api/.env apps/api/.env.local apps/web/.env apps/web/.env.local; do
  [[ ! -e "$f" ]] || { echo 'Use a clean checkout without environment files.' >&2; exit 1; }
done
[[ -z ${DB_HOST:-}${DATABASE_URL:-}${PGHOST:-}${PGSERVICE:-}${OFFICIAL_INVENTORY_PG_URL:-} ]] || exit 1
mkdir -p tmp/rollout
scratch=$(mktemp -d "$root/tmp/rollout/$purpose.XXXXXXXX")
echo "Evidence $scratch"
owner=$(node -p 'require("crypto").randomUUID()')
export POSTGRES_PASSWORD
POSTGRES_PASSWORD=$(node -p 'require("crypto").randomBytes(32).toString("hex")')
export instance
pg_opts=()
if [[ $purpose == calendar || $purpose == browser || $purpose == interval || ${mode:-} == full ]]; then pg_opts=(-c track_commit_timestamp=on); fi
image=postgres:18.6-bookworm
if [[ $purpose == stockcheck16 ]]; then image=postgres:16.14-alpine; fi
instance=$(docker run --pull=never --rm -d --label "phoenix.rollout.fixture=$owner" -e POSTGRES_PASSWORD \
  -e POSTGRES_DB=installments_fixture -e POSTGRES_USER=phoenix_v3 --tmpfs /var/lib/postgresql:rw \
  -p 127.0.0.1::5432 "$image" "${pg_opts[@]}")
cleanup_rollout(){
  if declare -F stop_suite >/dev/null; then stop_suite || true; fi
  if [[ $(docker inspect -f '{{index .Config.Labels "phoenix.rollout.fixture"}}' "$instance") == "$owner" ]]; then
    docker stop -t 4 "$instance" >/dev/null
  fi
}
trap cleanup_rollout EXIT
for i in {1..80}; do
  if docker exec "$instance" pg_isready -q -h 127.0.0.1 -U phoenix_v3 -d installments_fixture; then break; fi
  sleep 0.5
done
port=$(docker port "$instance" 5432/tcp)
[[ $port =~ ^127\.0\.0\.1:[0-9]+$ ]]
export PGHOST=127.0.0.1 PGPORT="${port##*:}" PGUSER=phoenix_v3 PGPASSWORD="$POSTGRES_PASSWORD"
export DB_HOST="$PGHOST" DB_PORT="$PGPORT" DB_USER="$PGUSER" DB_PASSWORD="$PGPASSWORD"
unset POSTGRES_PASSWORD
use_fixture(){
  case "$1" in
    installments_fixture|phoenix_erp|api_bootstrap_fixture|upgrade_fixture|restored_fixture) export PGDATABASE="$1" DB_NAME="$1" ;;
    *) exit 1 ;;
  esac
}
use_fixture installments_fixture
# Container client uses a private Unix socket. Host psql, ~/.pgpass and default databases are never used.
cat > "$scratch/psql" <<'CLIENT'
#!/usr/bin/env bash
set -euo pipefail
args=()
file=''
while (( $# )); do
  if [[ "$1" == '-f' ]]; then file=$2; shift 2; else args+=("$1"); shift; fi
done
exec_sql(){ docker exec -i "$instance" psql -X -U phoenix_v3 -d "$PGDATABASE" "${args[@]}"; }
if [[ -n "$file" ]]; then exec_sql < "$file"; else exec_sql; fi
CLIENT
chmod 700 "$scratch/psql"
export PATH="$scratch:$PATH" MIG_MODE=ci MIG_DIR=. NODE_ENV=test
sql(){ psql -qAt -v ON_ERROR_STOP=1 -c "$1"; }
[[ $(sql 'SELECT current_database()') == installments_fixture ]]
