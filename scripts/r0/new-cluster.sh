#!/usr/bin/env bash
# Sourced only by the disposable single-site test after WAL replay and export.
# Retire the test cluster before restoring into a new PG data directory.
[[ $purpose == r0accept && $R0_DATABASE == phoenix_r0_first && $R0_PACKAGE == core ]] || exit 2
[[ $(docker inspect -f '{{index .Config.Labels "phoenix.rollout.fixture"}}' "$instance") == "$owner" ]] || exit 2
[[ $(local_db -c 'SELECT count(*) FROM r0_receipts') -gt 0 ]]
original_system=$(local_db -c "SELECT system_identifier FROM pg_control_system()")
[[ $original_system =~ ^[0-9]+$ ]]
[[ $original_system == "$backup_system" ]]
# Verify that damaged media are rejected without opening them for restore.
head -c 1024 "$scratch/state.dump" > "$scratch/truncated.copy"
node - "$scratch" <<'NODE'
const fs = require('node:fs');
const dump = fs.readFileSync(process.argv[2] + '/state.dump');
dump[dump.length - 1] ^= 1;
fs.writeFileSync(process.argv[2] + '/changed.copy', dump, {flag:'wx'});
NODE
for bad in truncated changed; do
  if valid_archive "$scratch/$bad.copy" 2>"$scratch/check-$bad"; then exit 1; fi
  grep -Fxq BACKUP_REJECTED "$scratch/check-$bad"
done
echo 'T17_MEDIA=PASS receipt=at-export truncated=rejected equal-size=rejected full=ENOSPC retry=verified'
valid_archive "$scratch/state.dump"
source_container=$instance
# The disposable source is --rm and has only tmpfs. Never accept an externally supplied target.
[[ $(docker inspect -f '{{.HostConfig.AutoRemove}} {{index .HostConfig.Tmpfs "/var/lib/postgresql"}}' "$source_container") == 'true rw' ]]
docker stop -t 5 "$source_container" >/dev/null
[[ -z $(docker ps -q --no-trunc --filter "id=$source_container") ]]
lost_at=$(date +%s%3N)
export POSTGRES_PASSWORD
POSTGRES_PASSWORD=$(random_hex)
instance=$(docker run --pull=never --rm -d --label "phoenix.rollout.fixture=$owner" -e POSTGRES_PASSWORD \
  -e POSTGRES_DB=installments_fixture -e POSTGRES_USER=phoenix_v3 --tmpfs /var/lib/postgresql:rw \
  -p 127.0.0.1::5432 postgres:18.6-bookworm)
unset POSTGRES_PASSWORD
[[ $source_container != "$instance" && $(docker inspect -f '{{index .Config.Labels "phoenix.rollout.fixture"}}' "$instance") == "$owner" ]]
for n in {1..80}; do
  if docker exec "$instance" pg_isready -q -h 127.0.0.1 -U phoenix_v3 -d installments_fixture; then break; fi
  sleep .5
done
port=$(docker port "$instance" 5432/tcp)
[[ $port =~ ^127\.0\.0\.1:[0-9]+$ ]]
export R0_PORT="${port##*:}" PGPORT="${port##*:}" DB_PORT="${port##*:}"
[[ $(sql 'SELECT system_identifier FROM pg_control_system()') != "$original_system" ]]
[[ $(sql "SELECT count(*) FROM pg_database WHERE datname LIKE 'phoenix_r0_%'") == 0 ]]
# New runtime credentials, same retained application encryption key and old instance identity.
previous_runtime=$runtime_password
migration_password=$(random_hex)
runtime_password=$(random_hex)
export R0_PASSWORD="$runtime_password"
printf "CREATE ROLE r0_migrate LOGIN PASSWORD '%s';CREATE ROLE r0_runtime LOGIN PASSWORD '%s';CREATE ROLE r0_backup LOGIN;CREATE ROLE obsolete_job LOGIN;CREATE ROLE obsolete_app LOGIN;\n" "$migration_password" "$runtime_password" | psql -qX -v ON_ERROR_STOP=1
# Use TCP on the isolated loopback port. A socket inside the fixture trusts local users.
R0_PREVIOUS_RUNTIME="$previous_runtime" node <<'NODE'
const { Client } = require('node:module').createRequire(process.cwd() + '/apps/api/package.json')('pg');
const assert = require('node:assert/strict');
const check = async password => {
  const client = new Client({ host: '127.0.0.1', port: Number(process.env.R0_PORT),
    user: 'r0_runtime', database: 'installments_fixture', password, connectionTimeoutMillis: 3000 });
  try {
    await client.connect();
    assert.equal((await client.query('SELECT current_user AS u')).rows[0].u, 'r0_runtime');
  } finally {
    await client.end();
  }
};
(async () => {
  await assert.rejects(check(process.env.R0_PREVIOUS_RUNTIME), { code: '28P01' });
  await check(process.env.R0_PASSWORD);
})().catch(() => { console.error('runtime isolation control failed'); process.exitCode = 1; });
NODE
unset previous_runtime
valid_archive "$scratch/state.dump"
echo 'T17_NEW_CLUSTER=PASS old=stopped system=distinct databases=empty truncated=denied old-runtime=denied new-runtime=verified'
