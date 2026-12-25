# Sourced only by acceptance.sh. Standby lives on a second private Unix socket
# in the same disposable container. This tests WAL, not independent-site survival.
follower=/var/lib/postgresql/r0-standby
standby(){ docker exec "$instance" psql -h /var/run/postgresql -p 5544 -U phoenix_v3 -d phoenix_r0_first -XqAt -v ON_ERROR_STOP=1 -c "$1"; }
follower_ctl(){ docker exec --user postgres "$instance" pg_ctl -D "$follower" -w -t 40 "$@"; }
prepare_follower(){
  [[ $purpose == r0accept && $R0_DATABASE == phoenix_r0_first && $(docker inspect --format '{{index .Config.Labels "phoenix.rollout.fixture"}}' "$instance") == "$owner" ]]
  [[ $(local_db -c 'SELECT count(*) FROM r0_receipts') == 0 ]]
  docker exec --user postgres "$instance" pg_basebackup -h /var/run/postgresql -U phoenix_v3 -p 5432 --checkpoint=fast -D "$follower" -R -X stream
  follower_ctl start -l "$follower/standby.log" -o "-p 5544 -c listen_addresses='' -c unix_socket_directories=/var/run/postgresql"
  [[ $(standby "SELECT pg_is_in_recovery() AND current_setting('listen_addresses')=''") == t ]]
  echo R0_WAL_BASE=PASS
}
# Sequence WAL can be ahead of the old primary. Compare against the promoted
# database that actually supplied the archive, including an unused first value.
sequence_snapshot() {
  local target=$1 generate query
  generate="SELECT string_agg(format(
    'SELECT %L AS name,last_value,is_called,%L AS definition FROM public.%I',
    sequencename, (to_jsonb(s)-ARRAY['last_value','sequenceowner'])::text, sequencename),
    ' UNION ALL ' ORDER BY sequencename) FROM pg_sequences s WHERE schemaname='public'"
  if [[ $target == promoted ]]; then
    query=$(standby "$generate")
  elif [[ $target == restored ]]; then
    query=$(R0_DATABASE=phoenix_r0_restore local_db -c "$generate")
  else
    return 2
  fi
  [[ -n "$query" ]]
  query="SELECT * FROM ($query) AS states ORDER BY name"
  if [[ $target == promoted ]]; then
    standby "$query"
  else
    R0_DATABASE=phoenix_r0_restore local_db -c "$query"
  fi
}
valid_archive(){
  node scripts/r0/backup-review.mjs verify "$1" "$scratch/backup.receipt" "$manifest" "$backup_system"
}
fence_and_promote(){
  # The two API processes have exited. Block any new runtime connections to the source.
  local_db -c 'REVOKE CONNECT ON DATABASE phoenix_r0_first FROM r0_runtime'
  local_db -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=current_database() AND usename='r0_runtime'" >/dev/null
  if docker exec "$instance" psql -U r0_runtime -d phoenix_r0_first -XqAt -c 'SELECT 1' > "$scratch/fenced" 2>&1;then exit 1;fi
  grep -q 'permission denied for database' "$scratch/fenced"
  [[ $(local_db -c "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND backend_type='client backend'") == 0 ]]
  local cut ok
  cut=$(local_db -c 'SELECT pg_current_wal_flush_lsn()')
  [[ $cut =~ ^[0-9A-F]+/[0-9A-F]+$ ]]
  for n in {1..60};do
    ok=$(standby "SELECT pg_is_in_recovery() AND pg_last_wal_replay_lsn()>='$cut'::pg_lsn")
    if [[ $ok == t ]];then break;fi
    sleep .5
  done
  [[ $ok == t ]]
  follower_ctl promote
  [[ $(standby "SELECT NOT pg_is_in_recovery() AND NOT has_database_privilege('r0_runtime',current_database(),'CONNECT')") == t ]]
  # Compare complete financial, inventory, evidence and authorization ledgers before export.
  local metrics
  metrics="SELECT concat_ws('/',(SELECT count(*) FROM r0_receipts),(SELECT count(*) FROM inv_ledger),
    (SELECT count(*) FROM r2_journal),(SELECT count(*) FROM r0_files),
    (SELECT count(*) FROM r0_records WHERE state='FROZEN'))"
  local counts
  counts=$(standby "$metrics")
  [[ $counts == "$(local_db -c "$metrics")" && $counts =~ ^[1-9][0-9]*(/[1-9][0-9]*){4}$ ]]
  # Check row contents on the promoted cluster before serialising the archive.
  # A matching row count alone cannot detect edits of existing amounts or rights.
  local table_sql before after tables
  table_sql=$(local_db -c "SELECT string_agg(format(
    'SELECT %L AS source,count(*) AS total,encode(sha256(convert_to(coalesce(string_agg(h,'''' ORDER BY h),''''),''UTF8'')),''hex'') AS digest
     FROM (SELECT encode(sha256(convert_to(to_jsonb(t)::text,''UTF8'')),''hex'') AS h FROM public.%I t) q',
    tablename,tablename),' UNION ALL ' ORDER BY tablename) FROM pg_tables WHERE schemaname='public'")
  [[ -n $table_sql ]]
  table_sql="SELECT * FROM ($table_sql) s ORDER BY source"
  before=$(local_db -c "$table_sql")
  after=$(standby "$table_sql")
  tables=$(printf '%s\n' "$before" | wc -l)
  [[ $tables -ge 22 && $before == "$after" ]]
  echo "T17_PROMOTED_ROWS=PASS public-tables=$tables mismatched=0"
  sequence_snapshot promoted > "$scratch/promoted.sequences"
  grep -q '^r0_code|' "$scratch/promoted.sequences"
  grep -q '^r1_no|' "$scratch/promoted.sequences"
  local dump=(docker exec "$instance" pg_dump -h /var/run/postgresql -p 5544 -U r0_backup -d "$R0_DATABASE" --no-owner -Fc)
  if [[ ${R0_PACKAGE:-all} == core ]]; then
    if "${dump[@]}" 2>/dev/null | LC_ALL=C cat 2>"$scratch/storage-failure" > /dev/full; then exit 1; fi
    grep -q 'No space left on device' "$scratch/storage-failure"
    [[ ! -e $scratch/backup.receipt ]]
  fi
  backup_system=$(standby 'SELECT system_identifier FROM pg_control_system()')
  if [[ ${R0_PACKAGE:-all} == core ]]; then
    local prior
    "${dump[@]}" > "$scratch/earlier.dump"
    docker exec -i "$instance" pg_restore --list < "$scratch/earlier.dump" >/dev/null
    prior=$(node scripts/r0/backup-review.mjs seal "$scratch/earlier.dump" "$scratch/earlier.receipt" "$backup_system" "$cut")
  fi
  "${dump[@]}" > "$scratch/state.dump"
  docker exec -i "$instance" pg_restore --list < "$scratch/state.dump" >/dev/null
  manifest=$(node scripts/r0/backup-review.mjs seal "$scratch/state.dump" "$scratch/backup.receipt" "$backup_system" "$cut")
  readonly manifest backup_system
  [[ $manifest =~ ^[a-f0-9]{64}$ ]]
  valid_archive "$scratch/state.dump"
  if [[ ${R0_PACKAGE:-all} == core ]]; then
    # Change only the synthetic control record on the disposable promoted copy.
    local mode
    for mode in 保全 解除; do
      standby "UPDATE r0_records SET data=jsonb_build_object('mode','$mode') WHERE code='RETENTION-FIXTURE'"
      R0_FIXTURE_OWNER="$owner" node scripts/r0/rotation-drill.mjs "$scratch" "$backup_system" "$prior" "$manifest" "$mode"
    done
  fi
  follower_ctl stop -m fast
  echo "R0_WAL_PROMOTE=PASS fenced=1 confirmed-gap=0 receipts/stock/journal/files/frozen=$counts"
}
