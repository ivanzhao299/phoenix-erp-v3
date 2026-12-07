#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

fail() {
  printf 'DONGPENG_BASELINE_HOST=HOLD_%s\n' "$1"
  exit 2
}

[[ "${OPERATION:-}" =~ ^(schema-inspect|schema-apply|inspect|apply|verify)$ ]] || fail OPERATION
[[ "${TARGET_SHA:-}" =~ ^[a-f0-9]{40}$ ]] || fail TARGET_SHA
[[ "${EXPECTED_MAIN_SHA:-}" == "$TARGET_SHA" ]] || fail MAIN_BINDING
[[ "${CASE_CONFIRMATION:-}" == DONGPENG-TEST-BASELINE-20261207 ]] || fail CASE_CONFIRMATION
[[ "${CASE_ACTOR:-}" =~ ^github:[A-Za-z0-9-]{1,39}$ ]] || fail CASE_ACTOR
[[ "${CASE_ACTION_REF:-}" =~ ^https://github\.com/ivanzhao299/phoenix-erp-v3/actions/runs/[1-9][0-9]*$ ]] || fail CASE_ACTION_REF
[[ "${GITHUB_RUN_ID:-}" =~ ^[1-9][0-9]*$ && "${GITHUB_RUN_ATTEMPT:-}" =~ ^[1-9][0-9]*$ ]] || fail RUN_ID
[[ "$CASE_ACTION_REF" == "https://github.com/ivanzhao299/phoenix-erp-v3/actions/runs/$GITHUB_RUN_ID" ]] || fail RUN_BINDING
if [[ "$OPERATION" == apply || "$OPERATION" == schema-apply ]]; then
  [[ "${APPROVED_SNAPSHOT:-}" =~ ^[a-f0-9]{64}$ ]] || fail SNAPSHOT_BINDING
else
  [ -z "${APPROVED_SNAPSHOT:-}" ] || fail UNEXPECTED_SNAPSHOT
fi

case "$DEPLOY_REPO_ROOT" in /data/phoenix-erp) ;; *) fail REPOSITORY_PATH ;; esac
cd "$DEPLOY_REPO_ROOT"
eval "$(printf '%s' "$PRODUCTION_CONTROL_BOOTSTRAP_B64" | base64 -d)"

git_safe() {
  command git -c safe.directory="$DEPLOY_REPO_ROOT" -c core.hooksPath=/dev/null "$@"
}
git_safe fetch --no-tags origin main >/dev/null
test "$(git_safe rev-parse HEAD)" = "$TARGET_SHA" || fail CHECKED_OUT_REVISION
test "$(git_safe rev-parse FETCH_HEAD)" = "$TARGET_SHA" || fail REMOTE_MAIN_REVISION
test -z "$(git_safe status --porcelain --untracked-files=all)" || fail DIRTY_MAIN
node scripts/ops/production-config-guard.mjs --target "$TARGET_SHA" >/dev/null || fail CONFIG_GUARD

api=phoenix-v3-api
db=phoenix-v3-db
test "$(docker inspect "$api" --format '{{.State.Running}}')" = true || fail API_NOT_RUNNING
test "$(docker inspect "$db" --format '{{.State.Running}}')" = true || fail DATABASE_NOT_RUNNING
api_image="$(docker inspect "$api" --format '{{.Image}}')"
api_revision="$(docker image inspect "$api_image" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}')"
test "$api_revision" = "$TARGET_SHA" || fail DEPLOYED_API_REVISION
docker exec -u phoenix "$api" test -f /app/dist/scripts/dongpeng-test-baseline-cleanup.js || fail CASE_RUNNER_NOT_DEPLOYED
docker exec "$db" pg_isready -h 127.0.0.1 -U "$(docker exec "$db" sh -c 'printf %s "$POSTGRES_USER"')" -d "$(docker exec "$db" sh -c 'printf %s "$POSTGRES_DB"')" >/dev/null || fail DATABASE_HEALTH

run_case() {
  local action="$1"
  local snapshot='' backup=''
  if [[ "$action" == apply || "$action" == schema-apply ]]; then
    snapshot="$APPROVED_SNAPSHOT"
    backup="$backup_sha256"
  fi
  docker exec -u phoenix \
    -e "DONGPENG_BASELINE_ACTOR=$CASE_ACTOR" \
    -e "DONGPENG_BASELINE_ACTION_REF=$CASE_ACTION_REF" \
    -e "DONGPENG_BASELINE_EXPECTED_SNAPSHOT=$snapshot" \
    -e "DONGPENG_BASELINE_BACKUP_SHA256=$backup" \
    --workdir /app "$api" node dist/scripts/dongpeng-test-baseline-cleanup.js "$action"
}

if [[ "$OPERATION" == apply || "$OPERATION" == schema-apply ]]; then
  BACKUP_PARENT=/data/backups/opt/phoenix-erp-backups
  BACKUP_RUN="${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
  BACKUP_DIR="$BACKUP_PARENT/dongpeng-test-baseline-cleanup-$BACKUP_RUN"
  BACKUP_FILE="$BACKUP_DIR/phoenix_erp_pre_${TARGET_SHA:0:12}.dump"

  node --input-type=module - "$BACKUP_PARENT" <<'JS' >/dev/null || fail BACKUP_PARENT
import { physicalPins } from './scripts/ops/vet-1124-backup-volume.mjs';
physicalPins(process.argv[2]);
JS
  backup_parent_before="$(node --input-type=module - "$BACKUP_PARENT" <<'JS'
import { physicalPins } from './scripts/ops/vet-1124-backup-volume.mjs';
console.log(JSON.stringify(physicalPins(process.argv[2])));
JS
)" || fail BACKUP_PARENT
  mkdir -m 700 "$BACKUP_DIR" || fail BACKUP_RUN_EXISTS
  chmod 700 "$BACKUP_DIR"
  backup_directory_after="$(node --input-type=module - "$BACKUP_DIR" <<'JS'
import { physicalPins } from './scripts/ops/vet-1124-backup-volume.mjs';
console.log(JSON.stringify(physicalPins(process.argv[2])));
JS
)" || fail BACKUP_DIRECTORY
  node --input-type=module - "$backup_parent_before" "$backup_directory_after" <<'JS' >/dev/null || fail BACKUP_DIRECTORY_CHANGED
const parent=JSON.parse(process.argv[2]),child=JSON.parse(process.argv[3]);
if (parent.chain.length+1!==child.chain.length ||
  parent.chain.some((pin,index)=>JSON.stringify(pin)!==JSON.stringify(child.chain[index]))) process.exit(1);
JS
  available_kb="$(df -Pk "$BACKUP_DIR" | awk 'NR==2 {print $4}')"
  [[ "$available_kb" =~ ^[0-9]+$ && "$available_kb" -ge 2097152 ]] || fail BACKUP_SPACE

  set -C
  docker exec -i "$db" sh -c \
    'exec pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom --compress=6 --no-owner --no-privileges' \
    > "$BACKUP_FILE"
  set +C
  chmod 600 "$BACKUP_FILE"
  test -s "$BACKUP_FILE" || fail BACKUP_EMPTY
  docker exec -i "$db" pg_restore --list < "$BACKUP_FILE" > "$BACKUP_DIR/archive-toc.txt"
  chmod 600 "$BACKUP_DIR/archive-toc.txt"
  toc_entries="$(awk '!/^;/ && NF { n++ } END { print n+0 }' "$BACKUP_DIR/archive-toc.txt")"
  [[ "$toc_entries" =~ ^[1-9][0-9]*$ ]] || fail BACKUP_TOC
  docker exec -i "$db" pg_restore --exit-on-error --no-owner --no-privileges --file=/dev/null \
    < "$BACKUP_FILE" 2> "$BACKUP_DIR/archive-parse.log"
  chmod 600 "$BACKUP_DIR/archive-parse.log"
  (cd "$BACKUP_DIR" && sha256sum "$(basename "$BACKUP_FILE")" > "$(basename "$BACKUP_FILE").sha256" \
    && sha256sum --check --status "$(basename "$BACKUP_FILE").sha256") || fail BACKUP_CHECKSUM
  chmod 600 "$BACKUP_FILE.sha256"
  backup_sha256="$(awk 'NR==1 {print $1}' "$BACKUP_FILE.sha256")"
  [[ "$backup_sha256" =~ ^[a-f0-9]{64}$ ]] || fail BACKUP_CHECKSUM
  set -C
  printf '{"schema":"phoenix.egg-test-case-backup/v1","run_id":"%s","target_sha":"%s","approved_snapshot_sha256":"%s","case":"DONGPENG-TEST-BASELINE-20261207","actor":"%s","action_ref":"%s","archive":"%s","archive_sha256":"%s","toc_entries":%s,"full_parse_verified":true,"created_at":"%s"}\n' \
    "$BACKUP_RUN" "$TARGET_SHA" "$APPROVED_SNAPSHOT" "$CASE_ACTOR" "$CASE_ACTION_REF" "$BACKUP_FILE" \
    "$backup_sha256" "$toc_entries" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$BACKUP_DIR/backup-receipt.json"
  set +C
  chmod 600 "$BACKUP_DIR/backup-receipt.json"
  node --input-type=module - "$BACKUP_DIR" <<'JS' >/dev/null || fail BACKUP_DIRECTORY_CHANGED
import { physicalPins } from './scripts/ops/vet-1124-backup-volume.mjs';
physicalPins(process.argv[2]);
JS
  printf 'DONGPENG_BASELINE_BACKUP=VERIFIED_CUSTOM_ARCHIVE_FULL_PARSE\n'
fi

case "$OPERATION" in
  schema-inspect|inspect)
    run_case "$OPERATION"
    ;;
  schema-apply)
    run_case schema-apply
    run_case schema-inspect
    ;;
  apply)
    run_case apply
    run_case verify
    ;;
  verify)
    run_case verify
    ;;
esac
