#!/usr/bin/env bash
set -Eeuo pipefail
if [[ ${R0_ISSUE_DRILL:-} == 1 ]];then [[ ${R0_PACKAGE:-} == 37 && ${R0_BROWSER:-0} == 0 ]] || exit 2;fi
if [[ ${R0_CAPACITY:-} == 1 ]];then [[ ${R0_PACKAGE:-} == core && ${R0_BROWSER:-0} == 0 ]] || exit 2;fi
purpose=r0accept
source "$(dirname "${BASH_SOURCE[0]}")/fixture.sh"
source scripts/r0/isolation.sh
sql 'CREATE ROLE obsolete_app LOGIN; CREATE ROLE obsolete_job LOGIN'
for db in phoenix_r0_first phoenix_r0_second; do
  export R0_DATABASE="$db"
  sql "CREATE DATABASE $db OWNER r0_migrate TEMPLATE template0"
  node apps/api/dist/r0/install.js
  node apps/api/dist/r0/install.js | grep -Fx R0_INSTALL=UNCHANGED
  empty_operating_tables
  legacy_isolation
  local_db -c 'SELECT kind,code,state,version,data FROM r0_records ORDER BY code' > "$scratch/$db.dict"
  [[ $(local_db -c 'SELECT count(*) FROM r0_users') == 2 ]]
  [[ $(local_db -c "SELECT count(*) FROM r0_users WHERE status='ACTIVE'") == 0 ]]
  [[ $(local_db -c "SELECT count(*) FROM r0_records WHERE company<>'ROOT'") == 0 ]]
  docker exec "$instance" pg_dump --schema-only -U r0_migrate -d "$db" | sed -E '/^\\(un)?restrict /d' > "$scratch/$db.schema"
done
for kind in dict schema; do
  cmp "$scratch/phoenix_r0_first.$kind" "$scratch/phoenix_r0_second.$kind"
  echo "R0_$kind=$(sha256sum "$scratch/phoenix_r0_first.$kind" | cut -d' ' -f1)"
done
# A valid migration ledger cannot compensate for a missing posting guard.
local_db -c 'ALTER INDEX r35_payout RENAME TO r35_missing_probe'
if node apps/api/dist/r0/install.js >"$scratch/drift-install" 2>&1; then exit 1; fi
local_db -c 'ALTER INDEX r35_missing_probe RENAME TO r35_payout'
node apps/api/dist/r0/install.js | grep -Fx R0_INSTALL=UNCHANGED
echo R35_DRIFT=PASS
# Exercise the actual reversible migration on the disposable, data-free second installation.
node -e 'const {database}=require("./apps/api/dist/r0/core.js"); (async()=>{const ds=await database(true).initialize();try{for(let n=0;n<5;n++)await ds.undoLastMigration({transaction:"all"})}finally{await ds.destroy()}})()'
[[ $(local_db -c "SELECT count(*) FROM r0_migrations") == 1 ]]
if node apps/api/dist/r0/install.js >"$scratch/old-install" 2>&1; then exit 1; fi
node apps/api/dist/r0/install.js --upgrade | grep -Fx R1_UPGRADE=VERIFIED
node apps/api/dist/r0/install.js --upgrade | grep -Fx R1_UPGRADE=VERIFIED
empty_operating_tables
legacy_table_checks
export R0_DATABASE=phoenix_r0_first
[[ $(local_db -c "SELECT count(*) FROM r3_trial WHERE enabled") == 0 ]]
source scripts/r0/trials.sh
case "${R0_PACKAGE:-all}" in
  core) enable_trials "" ;;
  all) enable_trials "31,32,33,34,35,36,37" ;;
  3[1-7]) [[ ${R0_BROWSER:-0} == 0 ]] || exit 2; enable_trials "$R0_PACKAGE" ;;
  *) exit 2 ;;
esac
for statement in 'UPDATE r37_editions SET signature=signature WHERE false' 'UPDATE r34_snapshot SET digest=digest WHERE false' 'DELETE FROM r34_ledger WHERE false' 'UPDATE r3_trial SET enabled=true WHERE false' 'DELETE FROM r3_readings WHERE false' 'UPDATE r3_channel SET outcome=outcome WHERE false' 'INSERT INTO r3_merchant SELECT * FROM r3_merchant WHERE false' 'CREATE TABLE blocked(i int)' 'CREATE TEMP TABLE blocked(i int)' 'DELETE FROM r0_users WHERE false' 'UPDATE r0_events SET verb=verb WHERE false' 'UPDATE r2_journal SET amount=amount WHERE false' 'DELETE FROM r2_values WHERE false' 'UPDATE inv_ledger SET qty=qty WHERE false' 'DELETE FROM r1_steps WHERE false' 'SET ROLE r0_migrate'; do
  if docker exec "$instance" psql -XAt -v VERBOSITY=sqlstate -v ON_ERROR_STOP=1 -U r0_runtime -d "$R0_DATABASE" -c "$statement" 2>"$scratch/denied"; then exit 1;fi
  grep -q 42501 "$scratch/denied"
done
R0_CONFIG_INVITE=$(random_hex)
R0_RENEW_OFFICE=CONFIG R0_RENEW_INVITE="$R0_CONFIG_INVITE" node apps/api/dist/r0/install.js --renew-pending | grep -Fx R0_INSTALL=RENEWED
migration_password="$R0_PASSWORD"
export R0_USER=r0_runtime R0_PASSWORD="$runtime_password"
export R0_PROBE R0_MEMBER_PROBE R0_MEMBER_SID
R0_PROBE=$(random_hex)
R0_MEMBER_PROBE=$(random_hex)
R0_MEMBER_SID=$(node -p 'require("crypto").randomUUID()')
unset DB_PASSWORD PGPASSWORD
source scripts/r0/recovery.sh
if [[ ${R0_PACKAGE:-all} == core && ${R0_CAPACITY:-} != 1 ]]; then
  # Exercise the real entrypoint. Restrict the child to the fresh local fixture, including the bad-target cases.
  fingerprint_boot(){
    local_db -c "SELECT format('SELECT %L,count(*),encode(sha256(convert_to(coalesce(string_agg(h,'''' ORDER BY h),''''),''UTF8'')),''hex'') FROM (SELECT encode(sha256(convert_to(to_jsonb(r)::text,''UTF8'')),''hex'') AS h FROM public.%I r) t;',tablename,tablename) FROM pg_tables WHERE schemaname='public' ORDER BY tablename" | local_db | sha256sum | cut -d' ' -f1
  }
  baseline=$(fingerprint_boot)
  bad_boot(){
    local name=$1; shift
    if timeout 20 env "$@" R0_ORIGIN=http://127.0.0.1:0 R0_HTTP_PORT=0 R0_BIND=local R0_NODE=one node apps/api/dist/r0/main.js >"$scratch/boot-$name" 2>&1; then exit 1; else [[ $? == 1 ]]; fi
    grep -Fq 'R0_BOOT=HOLD Refusal' "$scratch/boot-$name"
    if grep -Eq 'R0_BOUND=|R0_READY' "$scratch/boot-$name"; then exit 1; fi
    [[ $(fingerprint_boot) == "$baseline" ]]
  }
  bad_boot installation R0_INSTANCE="$(node -p 'require("crypto").randomUUID()')"
  bad_boot key R0_KEY="$(random_hex)"
  bad_boot role R0_RUNTIME_ROLE=obsolete_app
  echo "SITE_WRONG_TARGET=PASS installation=denied key=denied role=denied sockets=0 changed=0 tables=$baseline"
fi
if [[ ${R0_CAPACITY:-} != 1 ]];then prepare_follower;fi
export R0_PROOF_DIR="$scratch"
R0_FIXTURE_OWNER="$owner" node scripts/r0/acceptance.mjs
editions=0
if [[ ${R0_ISSUE_DRILL:-} == 1 ]];then
  editions=1
  edition_sql="SELECT e.issue,e.signature,d.data->'trade'->>'period'
    FROM r37_editions e JOIN r1_documents d ON d.id=e.issue JOIN r1_documents s ON s.id=e.seal
    WHERE e.topic='37' AND d.stage='ISSUED' AND s.stage='SEALED' AND d.data->>'digest'=e.signature
    AND e.payload->'closing'->>'CASH'='24000' AND e.payload->'closing'->>'AR'='4000'"
  original_edition=$(local_db -c "$edition_sql")
  IFS='|' read -r R0_EDITION_ID R0_EDITION_DIGEST R0_EDITION_PERIOD <<<"$original_edition"
  [[ $R0_EDITION_ID =~ ^[0-9a-f-]{36}$ && $R0_EDITION_DIGEST =~ ^[0-9a-f]{64}$ && $R0_EDITION_PERIOD =~ ^[0-9]{4}-[0-9]{2}$ ]]
  export R0_EDITION_ID R0_EDITION_DIGEST R0_EDITION_PERIOD
fi
if [[ ${R0_CAPACITY:-} == 1 ]];then echo R2_BENCHMARK_ONLY=PASS;exit;fi
# Set-based disposal is exercised only in the labelled test cluster.
local_db -c "INSERT INTO r0_events(actor,verb,target,trace,outcome,detail,happened) VALUES
 ('fixture','login','retention-test',gen_random_uuid(),'OK','{}',now()-interval '91 days'),
 ('fixture','apply','retention-test',gen_random_uuid(),'OK','{}',now()-interval '360 days'),
 ('fixture','apply','retention-test',gen_random_uuid(),'OK','{}',now()-interval '366 days');
 INSERT INTO r0_records(id,code,kind,company,state,version,data) VALUES(gen_random_uuid(),'RETENTION-FIXTURE','hold','ROOT','ACTIVE',1,'{}'::jsonb || jsonb_build_object('mode','保全'))"
R0_USER=r0_migrate R0_PASSWORD="$migration_password" node apps/api/dist/r0/retention.js --apply | grep -F '"held":true'
[[ $(local_db -c "SELECT count(*) FROM r0_events WHERE target='retention-test'") == 3 ]]
local_db -c "UPDATE r0_records SET data=jsonb_build_object('mode','解除') WHERE code='RETENTION-FIXTURE'"
R0_USER=r0_migrate R0_PASSWORD="$migration_password" node apps/api/dist/r0/retention.js --apply | grep -F '"held":false'
[[ $(local_db -c "SELECT count(*) FROM r0_events WHERE target='retention-test' AND verb='apply'") == 1 ]]
echo R0_RETENTION=PASS
local_db -c 'GRANT USAGE ON SCHEMA public TO r0_backup; GRANT SELECT ON ALL TABLES IN SCHEMA public TO r0_backup; GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO r0_backup'
sql "GRANT CONNECT ON DATABASE $R0_DATABASE TO r0_backup"
if [[ ${R0_PACKAGE:-all} == core ]]; then
  [[ $(docker exec "$instance" psql -XqAt -U r0_backup -d "$R0_DATABASE" -c 'SELECT count(*)>0 FROM r0_receipts') == t ]]
  for statement in 'UPDATE r1_documents SET version=version WHERE false' 'INSERT INTO inv_ledger DEFAULT VALUES' 'CREATE TABLE unexpected_backup_ddl(i int)' 'SET ROLE r0_runtime'; do
    if docker exec "$instance" psql -XqAt -v VERBOSITY=sqlstate -v ON_ERROR_STOP=1 -U r0_backup -d "$R0_DATABASE" -c "$statement" 2>"$scratch/backup-permission"; then exit 1; fi
    grep -q 42501 "$scratch/backup-permission"
  done
  case "${R0_CASE_SOURCE:-controlled}" in
    engineering) node scripts/r0/cost-check.mjs; echo 'SITE_TRACE=NOT_ASSESSED source=engineering' ;;
    controlled) node scripts/r0/scope-trace.mjs ;;
    *) exit 2 ;;
  esac
  echo 'SITE_BACKUP_ROLE=PASS readable=1 write=denied ddl=denied switch=denied runtime-restrictions=verified'
fi
restore_start=$(date +%s%3N)
fence_and_promote
snapshot_tables() {
  local db=$1
  R0_DATABASE="$db" local_db -c "SELECT format('SELECT %L, count(*), md5(coalesce(string_agg(md5(row_to_json(t)::text),'''' ORDER BY md5(row_to_json(t)::text)),'''')) FROM %I t;',tablename,tablename) FROM pg_tables WHERE schemaname='public' ORDER BY tablename" | R0_DATABASE="$db" local_db > "$scratch/$db.check"
}
snapshot_tables phoenix_r0_first
# A revocation after the dump must not regain effect when switching to the restored copy.
revoked_grant=$(local_db -c "SELECT id FROM r0_records WHERE kind='grant' AND state='ACTIVE' AND data->>'effect'='允许' ORDER BY id LIMIT 1")
[[ -n "$revoked_grant" ]]
local_db -c "UPDATE r0_records SET state='FROZEN',version=version+1 WHERE id='$revoked_grant'"
if [[ ${R0_PACKAGE:-all} == core ]]; then source scripts/r0/new-cluster.sh; fi
sql 'CREATE DATABASE phoenix_r0_restore OWNER r0_migrate TEMPLATE template0'
sql 'REVOKE ALL ON DATABASE phoenix_r0_restore FROM PUBLIC'
if [[ ${R0_PACKAGE:-all} == core ]]; then
  if docker exec -i "$instance" pg_restore --no-owner -U r0_migrate --single-transaction --exit-on-error -d phoenix_r0_restore < "$scratch/truncated.copy" >"$scratch/truncated.log" 2>&1; then exit 1; fi
  [[ $(R0_DATABASE=phoenix_r0_restore local_db -c "SELECT count(*) FROM pg_tables WHERE schemaname='public'") == 0 ]]
  R0_DATABASE=phoenix_r0_restore connection_denied r0_runtime
  echo 'T17_DAMAGED_BACKUP=PASS partial-tables=0 runtime=denied'
fi
valid_archive "$scratch/state.dump"
docker exec -i "$instance" pg_restore --no-owner -U r0_migrate --single-transaction --exit-on-error -d phoenix_r0_restore < "$scratch/state.dump"
snapshot_tables phoenix_r0_restore
cmp "$scratch/phoenix_r0_first.check" "$scratch/phoenix_r0_restore.check"
[[ -s "$scratch/phoenix_r0_restore.check" ]]
sequence_snapshot restored > "$scratch/restored.sequences"
cmp "$scratch/promoted.sequences" "$scratch/restored.sequences"
echo "T17_RESTORED_STATE=PASS tables=$(wc -l < "$scratch/phoenix_r0_restore.check") sequences=$(wc -l < "$scratch/restored.sequences") mismatched=0"
[[ $(R0_DATABASE=phoenix_r0_restore local_db -c "SELECT state FROM r0_records WHERE id='$revoked_grant'") == ACTIVE ]]
export R0_DATABASE=phoenix_r0_restore
if R0_USER=r0_migrate R0_PASSWORD="$migration_password" node apps/api/dist/r0/install.js > "$scratch/blocked-replay" 2>&1; then exit 1; fi
export R0_NEXT_INSTANCE
R0_NEXT_INSTANCE=$(node -p 'require("crypto").randomUUID()')
if [[ ${R0_PACKAGE:-all} == core ]]; then failed_recovery_probe; fi
R0_USER=r0_migrate R0_PASSWORD="$migration_password" node apps/api/dist/r0/install.js --recover-copy | grep -Fx R0_INSTALL=RECOVERED
[[ $(local_db -c "SELECT count(*) FROM r3_trial WHERE enabled") == 0 ]]
legacy_isolation
[[ $(local_db -c 'SELECT count(*) FROM r37_editions') == "$editions" ]]
if [[ $editions == 1 ]];then [[ $(local_db -c "$edition_sql") == "$original_edition" ]];fi
echo "R3_RECOVERED_OFF=PASS persisted-editions=$editions"
[[ $(local_db -c "SELECT state FROM r0_records WHERE id='$revoked_grant'") == FROZEN ]]
echo 'R0_POST_BACKUP_REVOKE=PASS'
if [[ ${R0_PACKAGE:-all} == all ]];then
[[ $(local_db -c "SELECT count(*) FROM r34_snapshot") == 4 ]]
[[ $(local_db -c "SELECT count(*) FROM r34_ledger") == 4 ]]
[[ $(local_db -c "SELECT count(*) FROM r1_documents WHERE kind='t.checkLedger' AND stage='ACTIVE'") == 0 ]]
echo 'R34_RESTORE=PASS snapshots=4 ledger=4 active=0'
fi
export R0_INSTANCE="$R0_NEXT_INSTANCE"
[[ $(local_db -c "SELECT count(*) FROM r0_sessions WHERE revoked IS NULL") == 0 ]]
[[ $(local_db -c "SELECT count(*) FROM r0_users WHERE office='MEMBER' AND status='ACTIVE'") == 0 ]]
[[ $(local_db -c "SELECT count(*) FROM r0_requests WHERE stage IN ('PENDING','SCHEDULED')") == 0 ]]
[[ $(local_db -c "SELECT count(*) FROM r0_records WHERE kind='grant' AND state='ACTIVE' AND data->>'effect'='允许'") == 0 ]]
[[ $(local_db -c "SELECT sum(b.qty) FROM inv_batches b JOIN r1_lots l ON b.lot=l.id JOIN r0_records c ON c.id=l.company WHERE c.data->>'registration'='A'" ) == 1280 ]]
[[ $(local_db -c "SELECT count(*) FROM r0_users WHERE office<>'MEMBER' AND (status<>'DISABLED' OR factor IS NOT NULL OR password_hash IS NOT NULL)") == 0 ]]
# Recompute from the restored rows independently of the HTTP projection. Values are minor units.
restored=$(local_db -c "WITH legs AS (
 SELECT debit AS book,amount AS v FROM r2_journal UNION ALL SELECT credit,-amount FROM r2_journal)
 SELECT concat_ws('/',sum(v) FILTER(WHERE book='CASH'),sum(v) FILTER(WHERE book='AR'),
 -sum(v) FILTER(WHERE book='AP'),sum(v) FILTER(WHERE book IN ('STOCK','FIELD','CROP','TRANSIT')),
 -sum(v) FILTER(WHERE book IN ('SALES','COGS'))) FROM legs")
if [[ ${R0_PACKAGE:-all} == core ]];then
  [[ "$restored" == 24000/4000/6000/9853/11853 ]]
  [[ $(local_db -c "SELECT count(*) FROM r1_documents WHERE data->'trade'->>'module' IS NOT NULL") == 0 ]]
  echo "R2_ONLY_RESTORED=$restored"
elif [[ ${R0_PACKAGE:-all} =~ ^3[1-7]$ ]];then
  case "$R0_PACKAGE" in
    31) [[ "$restored" == 24400/4000/6000/9848/12248 ]]
        [[ $(local_db -c "SELECT count(*) FROM r1_documents WHERE kind='t.shift' AND stage='SEALED'") == 1 ]] ;;
    32) [[ "$restored" == 22000/4000/6000/9853/11853 ]]
        [[ $(local_db -c "SELECT sum(amount) FROM r2_journal WHERE debit='EXPENSE' AND credit='AP'") == 2000 ]] ;;
    33) [[ "$restored" == 31000/4000/6000/9853/11853 ]] ;;
    35) [[ "$restored" == 25000/4000/6000/9853/11853 ]]
        [[ $(local_db -c "SELECT sum(amount) FROM r2_journal WHERE credit='CAPITAL'") == 1000 ]] ;;
    34|36|37) if [[ $editions == 1 ]];then [[ "$restored" == 28000/0/6000/9853/11853 ]]
              else [[ "$restored" == 24000/4000/6000/9853/11853 ]];fi ;;
  esac
  case "$R0_PACKAGE" in
    34) [[ $(local_db -c "SELECT count(*),sum(l.amount),sum(l.amount) FILTER (WHERE d.stage='ACTIVE') FROM r34_ledger l JOIN r1_documents d ON d.id=l.approval") == '3|25000|14000' ]] ;;
    36) [[ $(local_db -c 'SELECT sum(samples) FROM r3_hourly') == 2 ]] ;;
    37) [[ $(local_db -c 'SELECT count(*) FROM r37_editions') == "$editions" ]] ;;
  esac
  [[ $(local_db -c "SELECT count(*) FROM r1_documents WHERE data->'trade'->>'module' <> '$R0_PACKAGE'") == 0 ]]
  [[ $(local_db -c "SELECT count(*) FROM r3_trial WHERE module='$R0_PACKAGE' AND NOT enabled") == 1 ]]
  echo "R3_SINGLE_RESTORED=$R0_PACKAGE/$restored"
else
[[ "$restored" == 66400/4000/6000/9814/15014 ]]
[[ $(local_db -c "SELECT sum(CASE WHEN credit='CAPITAL' THEN amount ELSE -amount END) FROM r2_journal WHERE 'CAPITAL' IN(debit,credit)") == 9000 ]]
[[ $(local_db -c "SELECT sum(CASE WHEN debit='CASH' THEN amount ELSE -amount END) FROM r2_journal WHERE 'CASH' IN(debit,credit) AND 'CAPITAL' NOT IN(debit,credit)") == 57400 ]]
echo 'R35_RESTORE=PASS capital=9000 other=57400'
[[ $(local_db -c "SELECT sum(CASE WHEN debit='EXPENSE' THEN amount ELSE -amount END) FROM r2_journal WHERE 'EXPENSE' in(debit,credit)") == 4800 ]]
[[ $(local_db -c "SELECT sum(samples) FROM r3_hourly") == 14 ]]
[[ $(local_db -c "SELECT count(*) FROM r1_documents WHERE kind='t.shift' AND stage='SEALED'") == 2 ]]
echo 'R3_RESTORED=PASS expense=4800 samples=14 shifts=2'
echo "R3_RESTORED_BALANCES=$restored"
fi
export R0_RECOVERY_CASE R0_NEW_CONFIG_INVITE R0_NEW_CONTROL_INVITE
R0_RECOVERY_CASE=$(node -p 'require("crypto").randomUUID()')
R0_NEW_CONFIG_INVITE=$(random_hex)
R0_NEW_CONTROL_INVITE=$(random_hex)
export R0_NEW_CONFIG_LOGIN=afterrestore1 R0_NEW_CONFIG_LABEL=合成核验甲 R0_NEW_CONFIG_ROSTER=afterrestore1 R0_NEW_CONFIG_PROOF=fixture-proof-1
export R0_NEW_CONTROL_LOGIN=afterrestore2 R0_NEW_CONTROL_LABEL=合成核验乙 R0_NEW_CONTROL_ROSTER=afterrestore2 R0_NEW_CONTROL_PROOF=fixture-proof-2
if [[ ${R0_PACKAGE:-all} == core ]]; then
  [[ $(local_db -c "SELECT count(*) FROM r0_users WHERE office<>'MEMBER' AND status='DISABLED' AND factor IS NULL AND password_hash IS NULL AND recovery_hash IS NULL") == 2 ]]
  if R0_NEW_CONTROL_ROSTER="$R0_NEW_CONFIG_ROSTER" R0_USER=r0_migrate R0_PASSWORD="$migration_password" node apps/api/dist/r0/install.js --recover-offices >"$scratch/same-officer" 2>&1; then exit 1; fi
  grep -Fq 'R0_INSTALL=HOLD Refusal' "$scratch/same-officer"
  [[ $(local_db -c "SELECT count(*) FROM r0_events WHERE verb='recover-offices'") == 0 ]]
  [[ $(local_db -c "SELECT count(*) FROM r0_users WHERE office<>'MEMBER' AND status='DISABLED'") == 2 ]]
fi
R0_USER=r0_migrate R0_PASSWORD="$migration_password" node apps/api/dist/r0/install.js --recover-offices | grep -Fx R0_OFFICES=REISSUED
[[ $(local_db -c "SELECT count(*) FROM r0_users WHERE status='INVITED' AND office<>'MEMBER' AND invite_until>now()") == 2 ]]
if R0_USER=r0_migrate R0_PASSWORD="$migration_password" node apps/api/dist/r0/install.js --recover-offices >"$scratch/repeated-offices" 2>&1; then exit 1;fi
R0_FIXTURE_OWNER="$owner" R0_ARCHIVE_HASH="$manifest" R0_ARCHIVE_SYSTEM="$backup_system" node scripts/r0/acceptance.mjs --restore
if [[ $editions == 1 ]];then [[ $(local_db -c "$edition_sql") == "$original_edition" ]];fi
if [[ ${R0_PACKAGE:-all} == core ]]; then
  [[ $(local_db -c "SELECT count(*) FROM r2_journal j JOIN r1_documents d ON d.id=j.doc JOIN r0_files f ON f.id=(d.data->>'file')::uuid WHERE d.kind='t.payment' AND d.data->'trade'->>'external'='after-recovery-01' AND j.debit='CASH' AND j.credit='AR' AND j.amount=1 AND f.owner_id::text=d.data->>'signer'") == 1 ]]
  [[ $(local_db -c "SELECT count(DISTINCT person) FROM r0_users WHERE office<>'MEMBER' AND status='ACTIVE' AND factor IS NOT NULL") == 2 ]]
  [[ $(local_db -c "SELECT count(*),count(DISTINCT trace) FROM r0_events WHERE verb='recover-offices' AND outcome='OK'") == '2|1' ]]
  echo 'SITE_OFFICE_RECOVERY=PASS lost=2 same-person=denied rebound=2 active=2 incident=1 replay=denied'
  echo R2_RECOVERED_JOURNAL=PASS
  verified_at=$(date +%s%3N)
  stop_at=$(cat "$scratch/shutdown.time")
  [[ $stop_at =~ ^[0-9]{13}$ && $stop_at -le $restore_start && $((verified_at-stop_at)) -le 3600000 && $verified_at -ge $lost_at ]]
  echo "T17_API_STOP_TO_VERIFIED_WRITE_MS=$((verified_at-stop_at))"
  echo "T17_STOP_TO_WRITE_MS=$((verified_at-lost_at))"
  echo "T17_FENCE_TO_WRITE_MS=$((verified_at-restore_start))"
fi
elapsed=$(( $(date +%s%3N)-restore_start ))
echo "R2_RESTORE_MS=$elapsed"
[[ $elapsed -ge 0 && $elapsed -le 3600000 ]]
echo 'R0_CLEAN_INSTALL=PASS R0_RESTORE=PASS'
