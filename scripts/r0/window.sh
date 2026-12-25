#!/usr/bin/env bash
# Start a labelled, private, durable *test* environment. Never opens a host port.
set -Eeuo pipefail
umask 077
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
[[ -z ${DOCKER_HOST:-}${DOCKER_CONTEXT:-} && $(docker context inspect --format '{{.Endpoints.docker.Host}}') == unix:///* ]] || exit 2
if [[ ${1:-} == status && $# == 2 && $2 =~ ^[a-f0-9]{16}$ ]]; then
  name="r0-window-$2"
  for component in db app;do
    [[ $(docker inspect -f '{{index .Config.Labels "phoenix.window"}}' "$name-$component") == "$2" ]]
    docker inspect -f '{{.Name}} {{.State.Status}} {{.Image}} {{.State.StartedAt}}' "$name-$component"
  done
  docker logs "$name-app" 2>&1 | grep -E '^(\{"at"|R[13]_[A-Z_]+$)' || true
  read_db(){ docker exec -i "$name-db" psql -Xq -v ON_ERROR_STOP=1 -U postgres -d phoenix_r0_window --single-transaction -c "SET TRANSACTION READ ONLY" -f -; }
  read_db < scripts/r0/inventory-days.sql
  read_db <<'SQL'
SELECT clock_timestamp() AT TIME ZONE 'Asia/Vientiane' AS local_time,
 (SELECT count(*) FROM r3_trial WHERE enabled) AS enabled,
 (SELECT count(*) FROM r1_documents WHERE kind='opening' AND stage='POSTED') AS opened,
 (SELECT count(*) FROM r1_documents WHERE kind='handover' AND stage='POSTED') AS posted,
 (SELECT sum(qty) FROM inv_batches) AS stock,
 (SELECT sum(qty) FROM inv_ledger) AS ledger,
 (SELECT count(*) FROM inv_ledger e WHERE NOT EXISTS(SELECT 1 FROM r0_receipts r WHERE r.uid=e.actor AND r.idem=e.intent)) AS missing_receipts;
SQL
  exit
fi
[[ $# == 2 && $1 == start && $2 =~ ^sha256:[a-f0-9]{64}$ ]] || exit 2
[[ -z ${R0_DATABASE:-}${R0_HOST:-}${R0_KEY:-}${R0_USER:-}${R0_PASSWORD:-}${PGHOST:-}${PGPASSWORD:-}${NODE_OPTIONS:-} ]] || exit 2
artifact=$2
[[ $(docker image inspect --format '{{.Id}} {{.Config.User}}' "$artifact") == "$artifact 65532:65532" ]]
# Every installed runtime script and UI asset must match the tested local build.
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
  --mount "type=bind,src=$PWD/apps/api/dist,dst=/candidate/dist,readonly" \
  --mount "type=bind,src=$PWD/apps/web/r0/out,dst=/candidate/ui,readonly" "$artifact" /usr/local/bin/node -e '
const fs=require("fs"),assert=require("assert");
for(const [a,b] of [["dist","/candidate/dist"],["../web/r0/out","/candidate/ui"]]){
 const files=fs.readdirSync(a,{recursive:true}).filter(p=>fs.statSync(a+"/"+p).isFile());
 assert(files.length>3);
 for(const f of files)assert(fs.readFileSync(a+"/"+f).equals(fs.readFileSync(b+"/"+f)));
}
assert(!fs.existsSync("dist/main.js"));'
tag=$(node -p "require('crypto').randomBytes(8).toString('hex')")
name="r0-window-$tag"
label="phoenix.window=$tag"
dir="$PWD/tmp/r0/$name"
mkdir "$dir"
cp scripts/r0/window.mjs "$dir/observer.mjs"
chmod 444 "$dir/observer.mjs"
printf 'WINDOW=%s\nIMAGE=%s\n' "$tag" "$artifact" | tee "$dir/manifest"
git rev-parse HEAD >> "$dir/manifest"
sha256sum scripts/r0/{window.sh,window.mjs,inventory-days.sql} >> "$dir/manifest"
for attempt in {1..6};do
  subnet="10.$((128 + RANDOM % 120)).$((RANDOM % 254)).0/28"
  if net=$(docker network create --internal --subnet "$subnet" --label "$label" "$name" 2>"$dir/network-error");then break;fi
  grep -qi overlap "$dir/network-error" || exit 1
done
[[ -n $net && $(docker network inspect -f '{{.Internal}}' "$net") == true ]]
for v in data evidence; do
  ! docker volume inspect "$name-$v" >/dev/null 2>&1 || exit 2
  docker volume create --label "$label" "$name-$v" >/dev/null
done
pg=$(docker image inspect -f '{{.Id}}' postgres:18.6-bookworm)
docker run --rm --network none -v "$name-evidence:/evidence" "$pg" chown 65532:65532 /evidence
random_hex(){ node -p "require('crypto').randomBytes(32).toString('hex')"; }
export POSTGRES_PASSWORD
POSTGRES_PASSWORD=$(random_hex)
docker run -d --name "$name-db" --label "$label" --restart unless-stopped --network "$net" --network-alias r0-db \
  --memory 768m --pids-limit 200 --env POSTGRES_PASSWORD -v "$name-data:/var/lib/postgresql" "$pg" >/dev/null
unset POSTGRES_PASSWORD
for i in {1..60};do
  if docker exec "$name-db" pg_isready -h 127.0.0.1 -U postgres -q;then break;fi
  sleep 1
done
export R0_PASSWORD R0_KEY R0_INSTANCE R0_CONFIG_INVITE R0_CONTROL_INVITE R0_USER=r0_migrate
R0_INSTANCE=$(node -p "require('crypto').randomUUID()")
R0_PASSWORD=$(random_hex)
runtime_password=$(random_hex)
R0_KEY=$(random_hex)
R0_CONFIG_INVITE=$(random_hex)
R0_CONTROL_INVITE=$(random_hex)
printf "CREATE ROLE r0_migrate LOGIN PASSWORD '%s';CREATE ROLE r0_runtime LOGIN PASSWORD '%s'; CREATE DATABASE phoenix_r0_window OWNER r0_migrate TEMPLATE template0;\n" "$R0_PASSWORD" "$runtime_password" | docker exec -i "$name-db" psql -Xq -v ON_ERROR_STOP=1 -U postgres >/dev/null 2>&1
args=(--network "$net" --label "$label" --read-only --security-opt no-new-privileges --cap-drop ALL --pids-limit 100 --memory 768m --env R0_DATABASE=phoenix_r0_window --env R0_RUNTIME_ROLE=r0_runtime --env R0_PORT=5432 --env R0_HOST=r0-db --env R0_KEY --env R0_USER --env R0_PASSWORD --env R0_INSTANCE --env R0_CONFIG_INVITE --env R0_CONTROL_INVITE)
docker run --rm "${args[@]}" --env R0_CONFIG_LOGIN=setup01 --env R0_CONFIG_LABEL=配置人 --env R0_CONFIG_ROSTER=fixture-101 --env R0_VERIFICATION=isolated-uat \
  --env R0_CONTROL_LOGIN=check02 --env R0_CONTROL_LABEL=复核人 --env R0_CONTROL_ROSTER=fixture-102 "$artifact" /usr/local/bin/node dist/r0/install.js
R0_USER=r0_runtime R0_PASSWORD="$runtime_password"
docker run -d --name "$name-app" --restart on-failure:3 "${args[@]}" -v "$name-evidence:/evidence" \
  --mount "type=bind,src=$dir/observer.mjs,dst=/srv/apps/api/window.mjs,readonly" --env R0_ORIGIN=http://127.0.0.1:3100 "$artifact" /usr/local/bin/node window.mjs >/dev/null
for i in {1..80};do
  if docker logs "$name-app" 2>&1 | grep -q '"event":"CUSTODY_SETTLED"';then bash scripts/r0/window.sh status "$tag";exit;fi
  if docker logs "$name-app" 2>&1 | grep -q '"event":"HOLD"';then break;fi
  sleep 1
done
bash scripts/r0/window.sh status "$tag"
exit 1
