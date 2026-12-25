#!/usr/bin/env bash
# R0 only. Never accepts a database target or installs into an existing system.
set -Eeuo pipefail
trap 'echo "R0_HOLD=line_$LINENO" >&2' ERR
[[ $# == 0 && -z ${DB_HOST:-}${DATABASE_URL:-}${PGHOST:-}${PGSERVICE:-}${PGDATABASE:-}${PGPORT:-}${PGUSER:-}${PGOPTIONS:-}${PGSERVICEFILE:-}${DB_NAME:-}${DB_PORT:-}${DB_USER:-}${DB_PASSWORD:-}${PGPASSWORD:-}${PGPASSFILE:-}${NODE_OPTIONS:-} ]] ||
  { echo 'R0_HOLD=external_database_or_override' >&2; exit 1; }
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
[[ $(pwd -P) == "$(git rev-parse --show-toplevel)" ]]
revision=$(git rev-parse HEAD)
[[ ${R0_EXPECTED_SHA:-$revision} == "$revision" && -z ${DOTENV_CONFIG_PATH:-}${DOTENV_CONFIG_OVERRIDE:-}${PGHOSTADDR:-} ]] ||
  { echo 'R0_HOLD=revision_or_environment' >&2; exit 1; }
check_input(){
  [[ $(git rev-parse HEAD) == "$revision" && -z $(git status --porcelain --untracked-files=all -- apps/api package.json pnpm-lock.yaml pnpm-workspace.yaml scripts/db-migrate.sh scripts/bridge-schema-migrations-to-typeorm.sh scripts/rollout/sandbox-db.sh) ]] ||
    { echo 'R0_HOLD=changed_inputs' >&2; exit 1; }
}
check_input
for f in .env .env.local apps/api/.env apps/api/.env.local; do [[ ! -e $f ]]; done
# Nest deletes stale dist before compilation. Use only this checkout's toolchain.
pnpm build:api >/dev/null
check_input
[[ -f apps/api/dist/database/data-source.js && -x apps/api/node_modules/.bin/typeorm ]] ||
  { echo 'R0_HOLD=build_api_first' >&2; exit 1; }
purpose=r0
# Provisions a private PG18 tmpfs instance, random loopback port and an owned EXIT trap.
source scripts/rollout/sandbox-db.sh
[[ $MIG_MODE == ci && $DB_HOST == 127.0.0.1 && $DB_PORT == "${port##*:}" ]]
[[ $(sql 'SHOW server_version_num') == 18???? ]]
echo "revision=$revision postgres=$(sql 'SHOW server_version')"
sql "CREATE ROLE r0_migrate LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
     CREATE ROLE r0_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
     CREATE ROLE r0_backup LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT"
# Set a random ephemeral login password without embedding it in SQL files or process arguments.
migration_password=$(node -p "require('node:crypto').randomUUID()")
printf "ALTER ROLE r0_migrate PASSWORD '%s';\n" "$migration_password" | psql -X -q -v ON_ERROR_STOP=1
sql 'CREATE DATABASE phoenix_erp TEMPLATE template0'
use_fixture phoenix_erp
[[ $(sql "SELECT count(*) FROM pg_tables WHERE schemaname='public'") == 0 ]]
# Quarantine all frozen DML, including legacy users, in the builder only.
(cd apps/api; bash ../../scripts/db-migrate.sh) > "$scratch/chain.log" 2>&1 ||
  { echo 'R0_HOLD=builder_chain_failed' >&2; exit 1; }
migrations=$(find apps/api/src/database/migrations -maxdepth 1 -name '[0-9]*.ts' | wc -l)
baseline=$(find apps/api/migrations -maxdepth 1 -name '2026*.sql' | wc -l)
[[ $(sql 'SELECT count(*) FROM schema_migrations') == "$baseline" ]]
[[ $(sql 'SELECT count(*) FROM migrations') == "$((migrations+baseline))" ]]
echo "builder tables=$(sql "SELECT count(*) FROM pg_tables WHERE schemaname='public'") baseline=$baseline typeorm=$migrations excluded_users=$(sql 'SELECT count(*) FROM sys_user')"
find apps/api/migrations -maxdepth 1 -name '2026*.sql' -printf '%f\n' | LC_ALL=C sort > "$scratch/expected-sql"
sql 'SELECT filename FROM schema_migrations' | LC_ALL=C sort | cmp - "$scratch/expected-sql"
sql 'SELECT id, timestamp, name FROM migrations ORDER BY id' > "$scratch/ledger"
catalog(){
  sql "SELECT table_name,column_name,ordinal_position,udt_name,is_nullable FROM information_schema.columns WHERE table_schema='public' ORDER BY 1,3;
       SELECT c.relname,k.conname,k.contype FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid WHERE c.relnamespace='public'::regnamespace ORDER BY 1,2"
}
catalog > "$scratch/builder.catalog"
# No CI bootstrap fixture is allowed in the installable shape.
missing=$(sql "SELECT string_agg(t,',' ORDER BY t) FROM unnest(ARRAY['sys_settings','sys_cron_heartbeat','brd_farms','brd_houses','brd_flocks','brd_vaccinations','brd_immune_plans','brd_withdrawal_alerts','pkg_audit_logs','pkg_label_print_logs','pkg_qc_inspections','wms_zones','wms_inbound_items','qa_inspections','qa_non_conformance']) t WHERE to_regclass('public.'||t) IS NULL")
echo "missing_runtime_tables=${missing:-none}"
# Missing legacy relations are tracked individually. A new gap blocks the
# rehearsal. A repaired relation does not authorize the old writer.
IFS=, read -ra gaps <<< "$missing"
for object in "${gaps[@]}"; do
  case "$object" in
    sys_settings) task=T05 ;;
    sys_cron_heartbeat) task=T17 ;;
    wms_zones) task=T08 ;;
    brd_immune_plans|brd_withdrawal_alerts) task=T11/T21 ;;
    pkg_label_print_logs) task=T23 ;;
    pkg_qc_inspections) task=T15 ;;
    qa_inspections|qa_non_conformance) task=T09/T15 ;;
    *) echo 'R0_HOLD=unexpected_legacy_gap' >&2; exit 1 ;;
  esac
  echo "T38_LEGACY_OBJECT=HOLD name=$object task=$task"
done
dump(){ docker exec "$instance" pg_dump -U "$1" -d "$PGDATABASE" --no-owner --no-acl "${@:2}"; }
as_role(){ docker exec -i "$instance" psql -X -qAt -v ON_ERROR_STOP=1 -U "$1" -d "$PGDATABASE" "${@:2}"; }
dump phoenix_v3 --schema-only > "$scratch/structure.sql"
dump phoenix_v3 --data-only -t public.schema_migrations -t public.migrations > "$scratch/history.sql"
# Only reference codes approved for the rehearsal. Omit identities, timestamps and arbitrary config JSON.
columns='dict_code,dict_type,name,dict_label_zh,dict_label_lo,dict_label_en,dict_value,sort_no,status'
sql "COPY (SELECT $columns FROM sys_dict WHERE dict_type IN ('INV_STOCK_STATUS','SYS_CURRENCY') AND status='ACTIVE' ORDER BY dict_type,dict_code) TO STDOUT" > "$scratch/dict.copy"
echo "reference_rows=$(wc -l < "$scratch/dict.copy")"
make_target(){
  use_fixture installments_fixture
  sql "CREATE DATABASE $1 OWNER r0_migrate TEMPLATE template0"
  use_fixture "$1"
  [[ $(sql "SELECT count(*) FROM pg_tables WHERE schemaname='public'") == 0 ]]
  sql "REVOKE ALL ON DATABASE $1 FROM PUBLIC; GRANT CONNECT ON DATABASE $1 TO r0_runtime, r0_backup"
}
restrict_roles(){
  as_role r0_migrate <<'SQL'
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC;
SELECT format('REVOKE EXECUTE ON ROUTINE %s FROM PUBLIC', oid::regprocedure)
 FROM pg_proc WHERE pronamespace='public'::regnamespace AND proowner=current_user::regrole
\gexec
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO r0_backup;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO r0_backup;
GRANT SELECT ON sys_dict TO r0_runtime;
SQL
}
verify(){
  # Check all ordinary business tables, including tables added after this check was written.
  local count
  count=$(as_role r0_backup <<'SQL'
SELECT format('SELECT %L WHERE EXISTS (SELECT FROM public.%I)',tablename,tablename)
  FROM pg_tables WHERE schemaname='public' AND tablename NOT IN ('migrations','schema_migrations','sys_dict')
\gexec
SQL
)
  [[ -z $count ]] || { echo 'R0_HOLD=unexpected_data' >&2; return 1; }
  [[ $(as_role r0_runtime -c 'SELECT current_user') == r0_runtime ]]
  [[ $(as_role r0_runtime -c "SELECT count(*) FROM sys_dict WHERE dict_type='SYS_CURRENCY'") -gt 0 ]]
  [[ $(as_role r0_runtime -c "SELECT string_agg(dict_code,',' ORDER BY dict_code) FROM sys_dict WHERE dict_type='INV_STOCK_STATUS'") == AVAILABLE,DAMAGED,FROZEN,QUARANTINE,RESERVED ]]
  [[ $(as_role r0_runtime -c "SELECT count(*) FROM pg_proc WHERE pronamespace='public'::regnamespace AND prosecdef AND has_function_privilege(oid,'EXECUTE')") == 0 ]]
  local stmt
  for stmt in 'CREATE TABLE public.no_write(id int)' 'CREATE TEMP TABLE no_temp(id int)' 'SELECT 1 FROM sys_user LIMIT 0' 'UPDATE sys_dict SET status=status WHERE false' 'SET ROLE r0_migrate'; do
    if as_role r0_runtime -v VERBOSITY=sqlstate -c "$stmt" 2>"$scratch/denied"; then return 1; fi
    grep -q '42501' "$scratch/denied"
  done
  if as_role r0_backup -v VERBOSITY=sqlstate -c 'DELETE FROM sys_user WHERE false' 2>"$scratch/denied"; then return 1; fi
  grep -q '42501' "$scratch/denied"
  [[ $(sql 'SELECT count(*) FROM migrations') == "$((migrations+baseline))" ]]
  [[ $(sql 'SELECT count(*) FROM schema_migrations') == "$baseline" ]]
  sql 'SELECT filename FROM schema_migrations' | LC_ALL=C sort | cmp - "$scratch/expected-sql"
  sql 'SELECT id, timestamp, name FROM migrations ORDER BY id' | cmp - "$scratch/ledger"
  catalog | cmp - "$scratch/builder.catalog"
  dump r0_backup --schema-only | sed -E '/^\\(un)?restrict /d' > "$scratch/$PGDATABASE.schema"
  as_role r0_runtime -c "COPY (SELECT $columns FROM sys_dict ORDER BY dict_type,dict_code) TO STDOUT" > "$scratch/$PGDATABASE.dict"
  cmp -s "$scratch/dict.copy" "$scratch/$PGDATABASE.dict"
  echo "$PGDATABASE business_rows=0 runtime_denials=5 backup_denials=1 schema=$(sha256sum "$scratch/$PGDATABASE.schema" | cut -d' ' -f1) dict=$(sha256sum "$scratch/$PGDATABASE.dict" | cut -d' ' -f1)"
}
for db in api_bootstrap_fixture upgrade_fixture; do
  make_target "$db"
  as_role r0_migrate -1 -f - < "$scratch/structure.sql" > "$scratch/$db.install"
  as_role r0_migrate -1 -f - < "$scratch/history.sql" >> "$scratch/$db.install"
  as_role r0_migrate -c "COPY sys_dict ($columns) FROM STDIN" < "$scratch/dict.copy"
  restrict_roles
  # Schema replay must be a no-op for the fully populated TypeORM ledger.
  (cd apps/api; DB_USER=r0_migrate DB_PASSWORD="$migration_password" ./node_modules/.bin/typeorm -d dist/database/data-source.js migration:run) > "$scratch/$db.replay" 2>&1
  grep -q "No migrations are pending" "$scratch/$db.replay"
  verify
done
cmp -s "$scratch/api_bootstrap_fixture.schema" "$scratch/upgrade_fixture.schema"
dump r0_backup > "$scratch/backup.sql"
make_target restored_fixture
as_role r0_migrate -1 -f - < "$scratch/backup.sql" > "$scratch/restore.log"
restrict_roles
verify
cmp -s "$scratch/upgrade_fixture.schema" "$scratch/restored_fixture.schema"
check_input
echo 'R0_EMPTY_REHEARSAL=PASS'
echo 'R0_APPLICATION_BOOTSTRAP=HOLD simulation only, canonical seeds and application probes required'
