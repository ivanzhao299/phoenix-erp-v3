#!/usr/bin/env bash
# Dedicated first-site sample. Never mixed with the 1,280-egg recovery fixture.
set -Eeuo pipefail
purpose=r0accept
source "$(dirname "${BASH_SOURCE[0]}")/fixture.sh"
export R0_DATABASE=phoenix_r0_first R0_PACKAGE=core R0_BROWSER=1
sql 'CREATE DATABASE phoenix_r0_first OWNER r0_migrate TEMPLATE template0'
node apps/api/dist/r0/install.js
[[ $(local_db -c 'SELECT count(*) FROM r3_trial') == 0 ]]
export R0_USER=r0_runtime R0_PASSWORD="$runtime_password" R0_FIXTURE_OWNER="$owner"
R0_PROBE=$(random_hex)
export R0_PROBE
unset DB_PASSWORD PGPASSWORD R0_CAPACITY
node scripts/r0/acceptance.mjs --first-site
[[ $(local_db -c "SELECT count(*) FROM r1_documents WHERE kind='report' AND stage='CONFIRMED' AND data->>'shift' IN ('早班','晚班')") == 2 ]]
[[ $(local_db -c "SELECT count(*) FROM r1_documents WHERE kind='handover' AND stage='POSTED'") == 2 ]]
[[ $(local_db -c 'SELECT count(*) FROM inv_ledger') == 3 ]]
[[ $(local_db -c "SELECT sum(qty) FROM inv_batches WHERE status='QUARANTINE'") == 300 ]]
[[ $(local_db -c 'SELECT count(*) FROM r2_journal') == 0 ]]
echo 'SITE_SHIFT_LEDGER=PASS original-reports=2 handovers=2 positive=3 quarantine=300 journal=0'
