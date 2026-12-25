#!/usr/bin/env bash
# Synthetic identities only. Both the database and enrollment files are disposable.
set -Eeuo pipefail
purpose=r0preview
source "$(dirname "${BASH_SOURCE[0]}")/fixture.sh"
[[ -s apps/web/r0/out/index.html ]]
export R0_DATABASE=phoenix_r0_preview
sql "CREATE DATABASE $R0_DATABASE OWNER r0_migrate TEMPLATE template0"
node apps/api/dist/r0/install.js
source scripts/r0/trials.sh
enable_trials "${R0_PREVIEW_MODULES:-}"
stop_suite(){
  if [[ -n ${child:-} ]]; then kill "$child" 2>/dev/null || true; wait "$child" 2>/dev/null || true; fi
  for id in setup01 check02; do
    if [[ -f "$scratch/$id.invite" ]]; then : > "$scratch/$id.invite"; fi
  done
}
printf '%s\n' "$R0_CONFIG_INVITE" > "$scratch/setup01.invite"
printf '%s\n' "$R0_CONTROL_INVITE" > "$scratch/check02.invite"
unset DB_PASSWORD PGPASSWORD R0_CONFIG_INVITE R0_CONTROL_INVITE
export R0_USER=r0_runtime R0_PASSWORD="$runtime_password" R0_NODE=preview R0_BIND=local
unset R0_HTTP_PORT
export R0_ORIGIN=http://127.0.0.1:0
node apps/api/dist/r0/main.js > "$scratch/server.log" &
child=$!
for i in {1..100}; do
  kill -0 "$child"
  R0_ORIGIN=$(sed -n 's/^R0_BOUND=//p' "$scratch/server.log")
  if [[ $R0_ORIGIN =~ ^http://127[.]0[.]0[.]1:[0-9]+$ ]] && curl -fsS --noproxy '*' "$R0_ORIGIN/api/r0/ready" >/dev/null 2>&1; then
    printf 'R0_PREVIEW=%s\n仅本机临时库，退出即销毁。两份测试邀请分别保存在上方临时目录的 setup01.invite 和 check02.invite，30 分钟有效。\n' "$R0_ORIGIN"
    wait "$child"
    exit
  fi
  sleep .15
done
exit 1
