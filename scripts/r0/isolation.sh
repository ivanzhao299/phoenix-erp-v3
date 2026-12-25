# Sourced only from the labelled disposable acceptance fixture.
[[ $purpose == r0accept && $(docker inspect --format '{{index .Config.Labels "phoenix.rollout.fixture"}}' "$instance") == "$owner" ]] || exit 2

empty_operating_tables() {
  local table query=''
  for table in r0_sessions r0_requests r0_receipts r0_files r0_numbers r0_exports r1_documents r1_steps r1_lots inv_ledger inv_batches r1_runs r2_values r2_journal r3_trial r3_channel r3_merchant r3_lease r3_readings r34_ledger r34_snapshot r37_editions; do
    query+=" OR EXISTS (SELECT FROM $table)"
  done
  [[ $(local_db -c "SELECT false $query") == f ]]
  [[ $(local_db -c 'SELECT count(*) FROM r0_migrations') == 6 ]]
  echo "SITE_EMPTY=PASS db=$R0_DATABASE objects=22 migrations=6"
}

connection_denied() {
  local role=$1
  [[ $role == r0_runtime || $role == obsolete_job || $role == obsolete_app ]]
  if docker exec "$instance" psql -XqAt -v ON_ERROR_STOP=1 -U "$role" -d "$R0_DATABASE" -c 'SELECT 1' >"$scratch/blocked-connection" 2>&1; then
    echo "Unexpected database access for $role" >&2
    exit 1
  fi
  grep -Fq 'permission denied for database' "$scratch/blocked-connection"
  [[ $(local_db -c "SELECT NOT has_database_privilege('$role',current_database(),'CONNECT')") == t ]]
}

legacy_isolation() {
  local role statement
  for role in obsolete_job obsolete_app; do
    connection_denied "$role"
    # SELECT via another test database proves this is a real login, not a missing role.
    [[ $(docker exec "$instance" psql -XqAt -U "$role" -d postgres -c 'SELECT current_user') == "$role" ]]
  done
  # A CONNECT denial can hide stale grants that become effective after a later change.
  # Check the effective ACLs as well, including inherited grants and column-only rights.
  local audit
  audit=$(local_db -c "
    WITH legacy AS (SELECT oid,rolname,rolsuper,rolcreaterole,rolcreatedb,rolreplication,rolbypassrls
       FROM pg_roles WHERE rolname IN ('obsolete_app','obsolete_job')),
    seq AS MATERIALIZED (SELECT oid FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='S'),
    objects AS MATERIALIZED (SELECT oid FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind IN ('r','v','m','p','f'))
    SELECT (SELECT count(*) FROM legacy)=2 AND (SELECT count(*) FROM objects)>=22
      AND has_table_privilege('r0_runtime','public.inv_ledger','SELECT')
      AND NOT EXISTS (SELECT FROM legacy l WHERE rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls
        OR has_database_privilege(l.oid,current_database(),'CONNECT,CREATE,TEMPORARY')
        OR has_schema_privilege(l.oid,'public','USAGE,CREATE')
        OR EXISTS (SELECT FROM pg_roles p WHERE p.oid<>l.oid AND pg_has_role(l.oid,p.oid,'MEMBER'))
        OR EXISTS (SELECT FROM objects o WHERE has_table_privilege(l.oid,o.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
          OR has_any_column_privilege(l.oid,o.oid,'SELECT,INSERT,UPDATE,REFERENCES'))
        OR EXISTS (SELECT FROM seq s WHERE has_sequence_privilege(l.oid,s.oid,'SELECT,UPDATE,USAGE')))")
  [[ $audit == t ]] || { echo 'T38 inherited or residual privilege check failed' >&2; return 1; }
  echo "T38_ACL=PASS db=$R0_DATABASE legacy=2 runtime-control=1 tables+columns+sequences+memberships=0"
  echo "T38_DB_FENCE=PASS db=$R0_DATABASE roles=2"
}

legacy_table_checks() {
  [[ "$R0_DATABASE" == phoenix_r0_second ]]
  local probe
  if [[ ${R0_PACKAGE:-all} == core ]]; then
    probe=$(random_hex)
    printf "ALTER ROLE obsolete_app PASSWORD '%s';ALTER ROLE obsolete_job PASSWORD '%s';\n" "$probe" "$probe" | psql -qX -v ON_ERROR_STOP=1
    LEGACY_TEST_PASSWORD="$probe" R0_FIXTURE_OWNER="$owner" node scripts/r0/legacy-scheduler.mjs fenced
  fi
  sql 'GRANT CONNECT ON DATABASE phoenix_r0_second TO obsolete_job'
  local_db -c 'GRANT USAGE ON SCHEMA public TO obsolete_job'
  [[ $(local_db -c "SELECT has_schema_privilege('obsolete_job','public','USAGE')") == t ]]
  for statement in 'SELECT * FROM public.r0_users LIMIT 0' 'INSERT INTO public.inv_ledger(qty) SELECT 1 WHERE false' 'UPDATE public.r1_documents SET stage=stage WHERE false' 'INSERT INTO public.r2_journal(amount) SELECT 1 WHERE false' 'SET ROLE r0_runtime'; do
    if docker exec "$instance" psql -XqAt -v VERBOSITY=sqlstate -v ON_ERROR_STOP=1 -U obsolete_job -d "$R0_DATABASE" -c "$statement" 2>"$scratch/obsolete-job"; then exit 1;fi
    grep -q 42501 "$scratch/obsolete-job"
  done
  if [[ ${R0_PACKAGE:-all} == core ]]; then
    LEGACY_TEST_PASSWORD="$probe" R0_FIXTURE_OWNER="$owner" node scripts/r0/legacy-scheduler.mjs limited
    empty_operating_tables
  fi
  local_db -c 'REVOKE USAGE ON SCHEMA public FROM obsolete_job'
  sql 'REVOKE CONNECT ON DATABASE phoenix_r0_second FROM obsolete_job'
  if [[ ${R0_PACKAGE:-all} == core ]]; then
    LEGACY_TEST_PASSWORD="$probe" R0_FIXTURE_OWNER="$owner" node scripts/r0/legacy-scheduler.mjs fenced
    sql 'ALTER ROLE obsolete_job PASSWORD NULL; ALTER ROLE obsolete_app PASSWORD NULL'
  fi
  # Inject a dormant grant without CONNECT. The audit must detect it independently.
  sql 'GRANT TEMPORARY ON DATABASE phoenix_r0_second TO obsolete_job'
  if legacy_isolation >"$scratch/acl-negative" 2>&1; then echo 'Unexpected legacy TEMP grant' >&2; exit 1; fi
  grep -Fxq 'T38 inherited or residual privilege check failed' "$scratch/acl-negative"
  sql 'REVOKE TEMPORARY ON DATABASE phoenix_r0_second FROM obsolete_job'
  legacy_isolation
  echo 'T38_TEMP_GRANT=PASS injected=detected revoked=verified'
  echo 'T38_UNREGISTERED=PASS database=second denied=5'
}

recovery_rows() {
  local_db -c "SELECT format('SELECT %L,count(*),encode(sha256(convert_to(coalesce(string_agg(h,'''' ORDER BY h),''''),''UTF8'')),''hex'') FROM (SELECT encode(sha256(convert_to(to_jsonb(t)::text,''UTF8'')),''hex'') h FROM public.%I t) r;',tablename,tablename) FROM pg_tables WHERE schemaname='public' ORDER BY tablename" | local_db | sha256sum | cut -d' ' -f1
}

failed_recovery_probe() {
  [[ "$R0_DATABASE" == phoenix_r0_restore ]]
  connection_denied r0_runtime
  local_db -c 'ALTER INDEX r35_payout RENAME TO r35_fault_probe'
  local prior_rows current_rows
  prior_rows=$(recovery_rows)
  [[ $prior_rows =~ ^[0-9a-f]{64}$ ]]
  if R0_USER=r0_migrate R0_PASSWORD="$migration_password" node apps/api/dist/r0/install.js --recover-copy >"$scratch/failed-takeover" 2>&1; then
    echo 'Invalid schema accepted' >&2
    exit 1
  fi
  [[ $(local_db -c 'SELECT database_name FROM r0_installation') == phoenix_r0_first ]]
  [[ $(local_db -c "SELECT count(*) FROM r0_events WHERE verb='recover-copy'") == 0 ]]
  [[ $(local_db -c "SELECT count(*) FROM r0_users WHERE status='ACTIVE'") -gt 0 ]]
  connection_denied r0_runtime
  current_rows=$(recovery_rows)
  [[ "$prior_rows" == "$current_rows" ]]
  echo 'T17_REJECTED_ROWS=PASS public=all sha256=unchanged'
  local_db -c 'ALTER INDEX r35_fault_probe RENAME TO r35_payout'
  echo 'T17_TAKEOVER_ROLLBACK=PASS marker=original events=0 runtime=disconnected'
}
