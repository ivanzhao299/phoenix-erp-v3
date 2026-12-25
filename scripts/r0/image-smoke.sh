#!/usr/bin/env bash
# Isolated local runtime, private network, no published API ports or inherited production credentials.
set -Eeuo pipefail
[[ $# == 1 && $1 =~ ^sha256:[a-f0-9]{64}$ ]]
artifact=$1
shift
purpose=r0accept
source "$(dirname "${BASH_SOURCE[0]}")/fixture.sh"
export R0_DATABASE=phoenix_r0_smoke
sql "CREATE DATABASE $R0_DATABASE OWNER r0_migrate TEMPLATE template0"
# A host may have exhausted Docker's default address pools. No host routes or published ports.
for attempt in {1..6}; do
  subnet="10.$((128 + RANDOM % 120)).$((RANDOM % 254)).0/28"
  if net=$(docker network create --internal --subnet "$subnet" --label "phoenix.rollout.fixture=$owner" "pilot-$owner" 2>"$scratch/network-error");then break;fi
  grep -qi overlap "$scratch/network-error" || { cat "$scratch/network-error" >&2; exit 1; }
done
[[ -n $net ]]
stop_suite(){
  if [[ -n ${app:-} ]] && [[ $(docker inspect -f '{{index .Config.Labels "phoenix.rollout.fixture"}}' "$app" 2>/dev/null) == "$owner" ]];then
    docker stop -t 3 "$app" >/dev/null
  fi
  if [[ $(docker network inspect -f '{{index .Labels "phoenix.rollout.fixture"}}' "$net" 2>/dev/null) == "$owner" ]];then
    docker network disconnect "$net" "$instance"
    docker network rm "$net" >/dev/null
  fi
}
docker network connect --alias r0-db "$net" "$instance"
args=(--rm --network "$net" --label "phoenix.rollout.fixture=$owner" --cap-drop ALL --read-only --security-opt no-new-privileges --env R0_DATABASE --env R0_KEY --env R0_USER --env R0_PASSWORD --env R0_RUNTIME_ROLE --env R0_INSTANCE --env R0_HOST=r0-db --env R0_PORT=5432)
docker run "${args[@]}" --env R0_VERIFICATION --env R0_CONFIG_LOGIN --env R0_CONFIG_LABEL --env R0_CONFIG_ROSTER --env R0_CONFIG_INVITE --env R0_CONTROL_LOGIN --env R0_CONTROL_LABEL --env R0_CONTROL_ROSTER --env R0_CONTROL_INVITE "$artifact" /usr/local/bin/node dist/r0/install.js
export R0_USER=r0_runtime R0_PASSWORD="$runtime_password"
app=$(docker run -d "${args[@]}" --env R0_ORIGIN=https://pilot.invalid "$artifact")
probe(){
  for i in {1..45}; do
    if docker exec "$app" /usr/local/bin/node -e '
     (async()=>{const get=(path,method="GET")=>fetch("http://127.0.0.1:3100"+path,{method});
       if(process.getuid()===0||!(await get("/api/r0/ready")).ok||!(await get("/")).ok||
          (await get("/api/wms","POST")).status!==404)process.exit(1);
     })().catch(()=>process.exit(1));' 2>/dev/null;then return 0;fi
    sleep 1
  done
  echo PILOT_CONTAINER=HOLD >&2
  exit 1
}
# Freeze the URL count as well as the row count so an empty/truncated list cannot pass.
python3 - "$scratch/urls" <<'PY'
import csv,pathlib,sys,re,os,hashlib
if os.environ.get('R0_CASE_SOURCE')=='engineering':
    # Extract literal routes from the application. Also cover both first-site branches.
    source=pathlib.Path('apps/web/src/components/layout/Sidebar.tsx').read_text()
    paths=set(re.findall(r'\bpath:\s*"(/[\w/-]+)"',source))
    switches=re.findall(r'\bpath:\s*firstSite\s*\?\s*"(/[\w/-]+)"\s*:\s*"(/[\w/-]+)"',source)
    assert len(switches)==1
    paths.add(switches[0][1])
    assert len(paths)==152 and hashlib.sha256('\n'.join(sorted(paths)).encode()).hexdigest()=='bd029905427a34bd6f4d06a74239a574616af232c631e67e6bc78ed57c48d2fb'
    paths.add(switches[0][0])
    assert len(paths)==153
else:
    with open('docs/sdlc-20261224/menus.csv', encoding='utf-8-sig') as f: rows=list(csv.DictReader(f))
    paths={row['原路径'] for row in rows}
    assert len(rows)==158 and len(paths)==152
assert all(re.fullmatch('/[a-zA-Z0-9_/-]+',p) and '//' not in p for p in paths)
paths.update(['/api/auth/login','/api/crud/sys_user','/api/crud/inv_batches','/api/wms','/api/v2/finance','/api/chanjet/sync-ar','/api/production','/api/shareholders','/uploads/'])
pathlib.Path(sys.argv[1]).write_text('\n'.join(sorted(paths)))
PY
legacy_paths(){
  {
    cat scripts/r0/legacy-writes.mjs
    echo 'console.log("T38_TERMINALS=PASS denied="+await rejectTerminals("http://127.0.0.1:3100"));'
    echo 'console.log("T38_WRITES=PASS denied="+await rejectLegacy("http://127.0.0.1:3100"));'
  } | docker exec -i "$app" /usr/local/bin/node --input-type=module
  docker exec -i "$app" /usr/local/bin/node -e '
    const urls=require("fs").readFileSync(0,"utf8").trim().split("\n");
    const assert=require("assert/strict");
    (async()=>{
      assert(urls.length>=152);
      for(const method of ["GET","POST"]){
        for(const path of urls){
          const res=await fetch("http://127.0.0.1:3100"+path,{method,redirect:"manual",signal:AbortSignal.timeout(3000),headers:{cookie:"legacy=expired-synthetic-session",origin:"https://pilot.invalid"}});
          await res.arrayBuffer();assert.equal(res.status,404,method+" "+path);
        }
      }
      console.log("R1_LEGACY=PASS minimum-unique=152 paths="+urls.length+" verbs=2");
    })().catch(e=>{console.error(e.message);process.exit(1);})' < "$scratch/urls"
  [[ $(local_db -c 'SELECT (SELECT count(*) FROM inv_ledger)+(SELECT count(*) FROM r2_journal)+(SELECT count(*) FROM r1_documents)+(SELECT count(*) FROM r0_receipts)') == 0 ]]
}
probe
legacy_paths
docker restart -t 5 "$app" >/dev/null
probe
legacy_paths
echo PILOT_CONTAINER=PASS restart=PASS legacy=DENIED
