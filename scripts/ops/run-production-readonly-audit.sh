#!/usr/bin/env bash
set -euo pipefail

# Diagnose even pre-log failures without printing commands, environment or credentials.
audit_stage=INPUT_VALIDATION
audit_finish() {
  local rc="$1"
  if [ "$rc" -ne 0 ]; then
    printf 'FAIL AUDIT_STAGE=%s exit=%s\n' "$audit_stage" "$rc" >&2
  fi
  return "$rc"
}
trap 'audit_finish "$?"' EXIT
echo 'AUDIT_STAGE=INPUT_VALIDATION'

audit_root='scripts/ops/readonly-audits'
bundle_dir="${AUDIT_BUNDLE_DIR:-.}"
sql_path="${ASSERTION_SQL_PATH:-}"
http_path="${HTTP_ASSERTIONS_PATH:-}"
# workflow_dispatch may replace an explicit empty input with its default.
# Only this exact sentinel disables HTTP; every other value retains validation.
if [ "$http_path" = NONE ]; then http_path=''; fi

validate_path() {
  local value="$1" suffix="$2"
  [ -z "$value" ] && return 0
  case "$value" in
    "$audit_root"/*"$suffix") ;;
    *) echo "FAIL invalid audit path: $value" >&2; return 2 ;;
  esac
  [ -f "$bundle_dir/$value" ] || { echo "FAIL audit file not found: $value" >&2; return 2; }
  case "$value" in *'..'*) echo "FAIL parent traversal is forbidden" >&2; return 2;; esac
}

validate_path "$sql_path" '.sql'
validate_path "$http_path" '.http.json'
# Defense in depth: readonly bundles may never contain schema or business writes.
if [ -n "$sql_path" ]; then
  if perl -0pe "s/'(?:''|[^'])*'//g" "$bundle_dir/$sql_path" | grep -Eiq '(^|[^[:alnum:]_])(INSERT|UPDATE|DELETE|MERGE|TRUNCATE|CREATE|ALTER|DROP|GRANT|REVOKE|VACUUM|ANALYZE)([[:space:]]|;|$)'; then
    echo 'FAIL readonly SQL contains forbidden DDL/DML' >&2; exit 2
  fi
fi
if [ -n "$http_path" ]; then
  HTTP_VALIDATE_PATH="$bundle_dir/$http_path" node -e "const f=require(require('node:path').resolve(process.env.HTTP_VALIDATE_PATH));if(!Array.isArray(f))throw Error('HTTP manifest must be an array');for(const x of f){if(!['GET','HEAD'].includes(x.method||'GET'))throw Error('Only GET/HEAD are allowed');if(!x.name||(!x.path&&!x.pathSql))throw Error('Each HTTP assertion needs name and path/pathSql')}"
fi
[ "${1:-}" = '--validate' ] && { echo 'PASS audit inputs validated'; exit 0; }

audit_stage=RUN_ID
run_id="${AUDIT_RUN_ID:?AUDIT_RUN_ID is required}"
case "$run_id" in *[!0-9]*) echo 'FAIL invalid run id' >&2; exit 2;; esac
out_dir="/tmp/phoenix-production-readonly-audit-$run_id"
audit_stage=EVIDENCE_DIRECTORY
install -d -m 700 "$out_dir"
log="$out_dir/audit.log"
result_json="$out_dir/result.json"
write_result() {
  local rc="$?" status=FAIL
  [ "$rc" -eq 0 ] && status=PASS
  printf '{"schema":"phoenix.readonly-audit/v1","run_id":%s,"status":"%s","business_writes":0,"log":"%s"}\n' "$run_id" "$status" "$log" > "$result_json"
  audit_finish "$rc"
}
trap write_result EXIT
exec > >(tee "$log") 2>&1

audit_stage=CHECKOUT_REVISION
checkout_revision="$(git rev-parse HEAD)"
if [ -n "${AUDIT_BUNDLE_REVISION:-}" ]; then
  test "$checkout_revision" = "$AUDIT_BUNDLE_REVISION" || { echo "FAIL revision mismatch checkout=$checkout_revision expected=$AUDIT_BUNDLE_REVISION" >&2; exit 3; }
fi
# SQL-only audits must not parse docker-compose.yml: compose requires JWT_SECRET even
# though neither PostgreSQL nor the read-only SQL path needs the API container.
if [ -n "$http_path" ]; then
  test "$checkout_revision" = "${EXPECTED_DEPLOY_SHA:?exact deployed SHA required}"
  api_revision="$(docker inspect -f '{{ index .Config.Labels "org.opencontainers.image.revision" }}' phoenix-v3-api)"
  web_revision="$(docker inspect -f '{{ index .Config.Labels "org.opencontainers.image.revision" }}' phoenix-v3-web)"
  test "$checkout_revision" = "$api_revision"
  test "$checkout_revision" = "$web_revision"
  echo "PASS REVISION checkout=$checkout_revision api=$api_revision web=$web_revision"
else
  echo "PASS REVISION checkout=$checkout_revision api/web=not-required(sql-only)"
fi

audit_stage=READONLY_DATABASE_SETUP
# Dedicated readonly runners must never inherit ordinary DB/libpq credentials.
if [ "${READONLY_DB_REQUIRED:-0}" = 1 ] && [ -n "$sql_path" ]; then
  missing=()
  for key in READONLY_DB_HOST READONLY_DB_PORT READONLY_DB_USER READONLY_DB_NAME READONLY_DB_PASSWORD; do
    [ -n "${!key:-}" ] || missing+=("$key")
  done
  if [ "${#missing[@]}" -gt 0 ]; then
    echo "FAIL READONLY_DB_* missing: ${missing[*]}" >&2
    exit 2
  fi
  export PGHOST="$READONLY_DB_HOST" PGPORT="$READONLY_DB_PORT" PGUSER="$READONLY_DB_USER"
  export PGDATABASE="$READONLY_DB_NAME" PGPASSWORD="$READONLY_DB_PASSWORD"
  unset PGSERVICE PGSERVICEFILE
fi

# PGHOST has priority: SQL-only hosted runners do not need Docker/compose.
readonly_db_container="${READONLY_DB_CONTAINER:-}"
if [ -n "$sql_path" ] && [ -z "${PGHOST:-}" ]; then
  if [ -z "$readonly_db_container" ] && [ -f docker-compose.yml -o -f compose.yml ]; then
    readonly_db_container="$(docker compose ps -q db 2>/dev/null || true)"
  fi
  if [ -z "$readonly_db_container" ]; then
    echo 'FAIL SQL audit requires PGHOST or a discovered readonly database container' >&2
    exit 2
  fi
fi
psql_ro() {
  # Never interpret an operator-provided shell string.  READONLY_PSQL_COMMAND is
  # intentionally rejected; use the explicit libpq environment variables instead.
  if [ -n "${READONLY_PSQL_COMMAND:-}" ]; then
    echo 'FAIL READONLY_PSQL_COMMAND is unsupported; use PGHOST/PGPORT/PGUSER/PGDATABASE/PGPASSWORD' >&2
    return 2
  fi
  if [ -n "${PGHOST:-}" ]; then
    command -v psql >/dev/null || { echo 'FAIL psql executable not found' >&2; return 2; }
    PGOPTIONS='-c default_transaction_read_only=on' \
      psql -X -v ON_ERROR_STOP=1 -P pager=off
    return
  fi
  [ -n "$readonly_db_container" ] || { echo 'FAIL readonly database container is missing' >&2; return 2; }
  # Validate the id/name before passing it as one docker exec argument.
  docker inspect --format '{{.Id}}' "$readonly_db_container" >/dev/null 2>&1 || {
    echo 'FAIL readonly database container was not found' >&2; return 2;
  }
  # Match the sanctioned container pattern (deploy.yml / ci-smoke.yml / packaging audits):
  # authenticate as the container's POSTGRES_USER instead of the exec user (os root), which
  # otherwise yields `FATAL: role "root" does not exist` on the production db container.
  docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' "$readonly_db_container" \
    sh -c 'exec psql -X -v ON_ERROR_STOP=1 -P pager=off -U "$POSTGRES_USER" -d "${POSTGRES_DB:-$POSTGRES_USER}"'
}

if [ -n "$sql_path" ]; then
  audit_stage=READONLY_SQL
  { printf '%s\n' 'BEGIN TRANSACTION READ ONLY;' "SET LOCAL statement_timeout='30s';" "SET LOCAL lock_timeout='5s';" "SELECT current_setting('default_transaction_read_only') = 'on' AND current_setting('transaction_read_only') = 'on' AS readonly_ok \\gset" '\if :readonly_ok' "\\echo PASS READONLY_SESSION_AND_TRANSACTION=on" '\else' '\quit 3' '\endif'; cat "$bundle_dir/$sql_path"; printf '%s\n' 'ROLLBACK;'; } | psql_ro
  echo "PASS SQL file=$sql_path"
fi

if [ -n "$http_path" ]; then
  audit_stage=HTTP_ASSERTIONS
  HTTP_MANIFEST_B64="$(base64 -w0 "$bundle_dir/$http_path")" docker exec -i \
    -e HTTP_MANIFEST_B64 -e PHOENIX_CI_TOKEN_EXPIRES_IN=20m \
    -e PGOPTIONS='-c default_transaction_read_only=on' phoenix-v3-api node - <<'NODE'
const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('./dist/app.module');
const { AuthService } = require('./dist/auth/auth.service');
const { DataScopeService } = require('./dist/modules/org/services/data-scope.service');
const { DataSource } = require('typeorm');
const jwt = require('jsonwebtoken');

const assertions = JSON.parse(Buffer.from(process.env.HTTP_MANIFEST_B64, 'base64').toString('utf8'));
const getPath = (body, path) => path ? path.split('.').reduce((v, k) => v == null ? undefined : v[k], body) : body;
(async () => {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: false });
  try {
    const auth = app.get(AuthService);
    const scopes = app.get(DataScopeService);
    const ds = app.get(DataSource);
    const readonlyRows = async (sql, values = []) => ds.transaction(async manager => {
      await manager.query('SET TRANSACTION READ ONLY');
      await manager.query("SET LOCAL statement_timeout='10s'");
      return manager.query(sql, values);
    });
    const scalar = async (sql) => {
      const rows = await readonlyRows(sql);
      return rows.length ? String(Object.values(rows[0])[0] ?? '') : '';
    };
    const tokens = new Map();
    for (const a of assertions) {
      const method = a.method || 'GET';
      if (!['GET','HEAD'].includes(method)) throw new Error(`${a.name}: forbidden method ${method}`);
      const username = a.usernameSql ? await scalar(a.usernameSql) : (a.username || 'admin');
      if (!username) { console.log(`SKIP ${a.name} reason=no-auth-sample`); continue; }
      const actorEvidence = a.redactEvidence ? 'redacted' : username;
      if (!tokens.has(username)) {
        let longSession;
        try { longSession = await auth.login(username, '', '127.0.0.1', { bypassPassword: true }); }
        catch (error) {
          if (a.redactEvidence) throw new Error(`${a.name}: selected audit account could not authenticate`);
          throw error;
        }
        const payload = jwt.decode(longSession.token);
        delete payload.iat;
        delete payload.exp;
        tokens.set(username, jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: '20m' }));
      }
      const tokenPayload = jwt.decode(tokens.get(username));
      const tokenPermissions = Array.isArray(tokenPayload?.permissions) ? tokenPayload.permissions : [];
      const hasTokenPermission = (required) => {
        const separator = required.lastIndexOf(':');
        if (separator < 1) return tokenPermissions.includes(required);
        const menu = required.slice(0, separator);
        const action = required.slice(separator + 1);
        return tokenPermissions.some(entry => {
          if (entry === '*') return true;
          const entrySeparator = entry.lastIndexOf(':');
          if (entrySeparator < 1 || entry.slice(0, entrySeparator) !== menu) return false;
          return entry.slice(entrySeparator + 1).split(',').includes(action);
        });
      };
      for (const permission of (a.requiredTokenPermissions || [])) {
        if (!hasTokenPermission(permission)) throw new Error(`${a.name}: token missing permission ${permission}`);
      }
      for (const permission of (a.forbiddenTokenPermissions || [])) {
        if (hasTokenPermission(permission)) throw new Error(`${a.name}: token unexpectedly has permission ${permission}`);
      }
      if (a.scopeMenu) {
        const payload = jwt.decode(tokens.get(username));
        const scope = await scopes.resolve(String(payload.userId), payload.roles || [], a.scopeMenu, payload.perms_version);
        console.log(`SCOPE name=${a.name} username=${actorEvidence} isGlobal=${Boolean(scope.isGlobal)} companies=${(scope.allowedCompanyCodes || []).length}`);
      }
      let path = a.pathSql ? await scalar(a.pathSql) : a.path;
      if (a.scopeForeignOrder) {
        const payload = jwt.decode(tokens.get(username));
        const scope = await scopes.resolve(String(payload.userId), payload.roles || [], 'MENU_SALES2_ORDER', payload.perms_version);
        if (scope.isGlobal) { console.log(`SKIP ${a.name} reason=no-restricted-auth-sample`); continue; }
        const rows = await ds.query('SELECT id FROM sal_sales_orders WHERE NOT (company_code=ANY($1::text[])) ORDER BY id DESC LIMIT 1', [[...scope.allowedCompanyCodes]]);
        path = rows.length ? `/api/v2/sales/orders/${rows[0].id}/process-log` : '';
      }
      if (!path) { console.log(`NO_SAMPLE name=${a.name} reason=no-data-sample`); continue; }
      if (a.packagingMode && (a.packagingMode !== 'test' || !path.startsWith('/api/packaging/terminal/'))) throw new Error('Invalid packaging readonly test mode assertion');
      const origin = a.origin === 'web' ? 'http://web:3000' : 'http://127.0.0.1:3100';
      const response = await fetch(`${origin}${path}`, {
        method,
        redirect: a.expectedLocation ? 'manual' : 'follow',
        headers: {
          ...(a.packagingMode === 'test' ? { 'x-packaging-mode': 'test' } : {}),
          Authorization: `Bearer ${tokens.get(username)}`,
          Cookie: `phoenix_access_token=${tokens.get(username)}`,
        },
      });
      const text = await response.text();
      const expected = Array.isArray(a.expectedStatus) ? a.expectedStatus : [a.expectedStatus ?? 200];
      if (!expected.includes(response.status)) throw new Error(`${a.name}: status=${response.status} expected=${expected.join('/')}`);
      if (a.expectedLocation && response.headers.get('location') !== a.expectedLocation) {
        throw new Error(`${a.name}: location=${response.headers.get('location')} expected=${a.expectedLocation}`);
      }
      let body = null;
      if (a.requiredArrays?.length || a.requiredFields?.length || a.requiredArrayItems?.length || a.requiredWarnings?.length || a.reportDataLength || a.minDataLength != null || a.rowPath || a.requiredNonEmptyFields?.length || a.requiredEveryFields || a.inventoryParityPath || a.sqlRowMatch || a.eggDailyRelease) {
        body = JSON.parse(text);
        body = body?.data ?? body;
        for (const p of (a.requiredArrays || [])) if (!Array.isArray(getPath(body, p))) throw new Error(`${a.name}: ${p} is not an array`);
        for (const p of (a.requiredFields || [])) if (getPath(body, p) === undefined) throw new Error(`${a.name}: missing field ${p}`);
      }
      for (const rule of (a.requiredArrayItems || [])) {
        const rows = getPath(body, rule.path);
        if (!Array.isArray(rows)) throw new Error(`${a.name}: ${rule.path} is not an array`);
        const matches = rule.where ? rows.filter(row => Object.entries(rule.where).every(([k,v]) => getPath(row, k) === v)) : rows;
        if ((rule.minMatches ?? 1) > matches.length) throw new Error(`${a.name}: ${rule.path} matching rows=${matches.length} expected>=${rule.minMatches ?? 1}`);
        for (const [index, row] of matches.entries()) {
          for (const field of (rule.fields || [])) if (!(field in row)) throw new Error(`${a.name}: ${rule.path}[${index}] missing field ${field}`);
          for (const field of (rule.nonEmptyFields || [])) if (!String(getPath(row, field) ?? '').trim()) throw new Error(`${a.name}: ${rule.path}[${index}] empty field ${field}`);
        }
      }
      for (const warning of (a.requiredWarnings || [])) {
        if (!Array.isArray(body?.warnings) || !body.warnings.includes(warning)) throw new Error(`${a.name}: warning ${warning} not found`);
      }
      const dataRows = a.rowPath ? getPath(body, a.rowPath) : (Array.isArray(body) ? body : (Array.isArray(body?.items) ? body.items : null));
      if (a.minDataLength != null && (!dataRows || dataRows.length < a.minDataLength)) {
        if (a.allowNoData && Array.isArray(dataRows) && dataRows.length === 0) {
          console.log(`NO_SAMPLE name=${a.name} reason=no-data-sample`);
          continue;
        }
        throw new Error(`${a.name}: data.length=${dataRows?.length ?? 'not-array'} expected>=${a.minDataLength}`);
      }
      if (a.requiredNonEmptyFields?.length) {
        if (!Array.isArray(dataRows) || dataRows.length === 0) throw new Error(`${a.name}: no rows available for non-empty field assertions`);
        for (const field of a.requiredNonEmptyFields) {
          const present = dataRows.some(row => String(getPath(row, field) ?? '').trim().length > 0);
          if (!present) throw new Error(`${a.name}: no row has non-empty field ${field}`);
        }
      }
      if (a.requiredEveryFields) {
        if (!Array.isArray(dataRows)) throw new Error(`${a.name}: rows are not an array`);
        for (const [field, expectedValue] of Object.entries(a.requiredEveryFields)) {
          const mismatch = dataRows.find(row => getPath(row, field) !== expectedValue);
          if (mismatch) throw new Error(`${a.name}: row ${field}=${String(getPath(mismatch, field))} expected=${String(expectedValue)}`);
        }
      }
      if (a.inventoryParityPath) {
        const listResponse = await fetch(`${origin}${a.inventoryParityPath}`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${tokens.get(username)}`, Cookie: `phoenix_access_token=${tokens.get(username)}` },
        });
        if (listResponse.status !== 200) throw new Error(`${a.name}: parity list status=${listResponse.status}`);
        const listBody = await listResponse.json();
        if (!Array.isArray(listBody)) throw new Error(`${a.name}: parity list is not an array`);
        const listQty = listBody.reduce((sum, row) => sum + Number(row.qty_available || 0), 0);
        if (Number(body.activeBatches) !== listBody.length) throw new Error(`${a.name}: activeBatches=${body.activeBatches} list.length=${listBody.length}`);
        if (Math.abs(Number(body.totalAvailable) - listQty) > 0.0001) throw new Error(`${a.name}: totalAvailable=${body.totalAvailable} listQty=${listQty}`);
        console.log(`PASS INVENTORY_PARITY name=${a.name} activeBatches=${body.activeBatches} totalAvailable=${body.totalAvailable} list.length=${listBody.length} listQty=${listQty}`);
      }
      if (a.eggDailyRelease) {
        const request = new URL(path, origin);
        const farmCode = request.searchParams.get('farmCode');
        const date = request.searchParams.get('date');
        const asOf = body?.asOf;
        const dateTime = new Date(asOf);
        if (request.pathname !== '/api/inventory/egg-daily' || !a.redactEvidence ||
            !farmCode || date !== body?.date || !Number.isFinite(+dateTime) ||
            dateTime.toISOString() !== asOf || !/^[a-f0-9]{64}$/.test(body?.version || '') ||
            !/^[a-f0-9]{64}$/.test(body?.attribution?.version || '')) {
          throw new Error(`${a.name}: invalid report snapshot`);
        }
        const bounds = await readonlyRows(
          "SELECT $1::timestamptz >= t - interval '24 hours' AND $1::timestamptz <= t AS valid FROM (SELECT ($2::date::text || 'T20:00:00+07:00')::timestamptz AS t) cutoff",
          [asOf, date],
        );
        if (!bounds[0]?.valid) throw new Error(`${a.name}: report outside Lao business day`);
        const [totals] = await readonlyRows(a.eggDailyRelease.totalsSql, [asOf]);
        for (const metric of ['opening', 'closing']) {
          const actual = body?.total?.[metric];
          const expected = totals?.[metric];
          if (expected == null || !Number.isSafeInteger(Number(expected)) ||
              !Number.isSafeInteger(actual) || actual !== Number(expected)) {
            throw new Error(`${a.name}: ${metric} differs from captured inventory`);
          }
        }
        const excluded = new Set(a.eggDailyRelease.excludedTestBatches);
        if (excluded.size !== 19) throw new Error(`${a.name}: invalid excluded test cohort`);
        async function readEvidencePage(endpoint, parameters, offset) {
          const query = new URLSearchParams({ farmCode, date, offset: String(offset), ...parameters });
          const result = await fetch(`${origin}/api/inventory/egg-daily/${endpoint}?${query}`, {
            headers: { Authorization: `Bearer ${tokens.get(username)}`, Cookie: `phoenix_access_token=${tokens.get(username)}` },
          });
          if (result.status !== 200) throw new Error(`${a.name}: ${endpoint} status=${result.status}`);
          return (await result.json()).data;
        }
        for (const scope of ['farm', 'company']) {
          const count = body.attribution[`${scope}Count`];
          if (!Number.isSafeInteger(count) || count < 0 || count > 5000) {
            throw new Error(`${a.name}: invalid ${scope} attribution count`);
          }
          for (let offset = 0; offset === 0 || offset < count; offset += 50) {
            const page = await readEvidencePage('attribution', { asOf, version: body.attribution.version, scope }, offset);
            if (page?.count !== count || page.offset !== offset || !Array.isArray(page.rows) ||
                page.rows.length !== Math.min(50, count - offset) || page.rows.some(row => excluded.has(row.batch))) {
              throw new Error(`${a.name}: ${scope} attribution evidence mismatch`);
            }
          }
        }
        let closing = 0;
        if (!Array.isArray(body.columns) || body.columns.length === 0 || body.columns.length > 100) {
          throw new Error(`${a.name}: invalid classification columns`);
        }
        for (const column of body.columns) {
          let gradeClosing = 0;
          let offset = 0;
          for (;;) {
            const page = await readEvidencePage('details', { version: body.version, key: column.key, metric: 'closing' }, offset);
            if (!Number.isSafeInteger(page?.count) || page.count < 0 || page.count > 5000 || page.offset !== offset ||
                !Array.isArray(page.rows) || page.rows.length !== Math.min(50, page.count - offset) ||
                page.rows.some(row => excluded.has(row.batch) || !Number.isSafeInteger(row.quantity))) {
              throw new Error(`${a.name}: closing detail evidence mismatch`);
            }
            gradeClosing += page.rows.reduce((sum, row) => sum + row.quantity, 0);
            offset += page.rows.length;
            if (offset >= page.count) break;
          }
          if (gradeClosing !== column.closing) throw new Error(`${a.name}: classification detail differs from summary`);
          closing += gradeClosing;
        }
        if (closing !== body.total.closing) throw new Error(`${a.name}: closing details differ from summary`);
        console.log(`PASS EGG_DAILY_RELEASE_MATCH name=${a.name} inventory_opening_closing=true detail_parity=true test_cohort_excluded=true farm_pending=${body.attribution.farmCount} company_pending=${body.attribution.companyCount}`);
      }
      if (a.sqlRowMatch) {
        const expectedRows = await readonlyRows(a.sqlRowMatch.sql);
        if (expectedRows.length === 0) throw new Error(`${a.name}: SQL comparison returned no row`);
        const candidates = getPath(body, a.sqlRowMatch.responsePath);
        if (!Array.isArray(candidates)) throw new Error(`${a.name}: ${a.sqlRowMatch.responsePath} is not an array`);
        const expectedRow = expectedRows[0];
        const matcherKey = a.sqlRowMatch.matcherKey;
        const actualRow = a.sqlRowMatch.responseIndex == null
          ? candidates.find(row => String(getPath(row, matcherKey)) === String(expectedRow[matcherKey]))
          : candidates[a.sqlRowMatch.responseIndex];
        if (!actualRow) throw new Error(`${a.name}: no response row matches ${matcherKey}=${expectedRow[matcherKey]}`);
        for (const field of (a.sqlRowMatch.exactFields || [])) {
          if (String(getPath(actualRow, field) ?? '') !== String(expectedRow[field] ?? '')) {
            throw new Error(`${a.name}: ${field}=${getPath(actualRow, field)} SQL=${expectedRow[field]}`);
          }
        }
        for (const field of (a.sqlRowMatch.numericFields || [])) {
          if (Math.abs(Number(getPath(actualRow, field)) - Number(expectedRow[field])) > 0.0001) {
            if (a.redactEvidence) throw new Error(`${a.name}: ${field} differs from SQL`);
            throw new Error(`${a.name}: ${field}=${getPath(actualRow, field)} SQL=${expectedRow[field]}`);
          }
        }
        console.log(`PASS SQL_ROW_MATCH name=${a.name} ${matcherKey}=${expectedRow[matcherKey]}`);
      }
      console.log(`PASS HTTP name=${a.name} username=${actorEvidence} method=${method} status=${response.status}${a.requiredArrays?.length ? ` arrays=${a.requiredArrays.join(',')}` : ''}${a.reportDataLength ? ` data.length=${dataRows?.length ?? 'not-array'}` : ''}${a.requiredNonEmptyFields?.length ? ` nonempty=${a.requiredNonEmptyFields.join(',')}` : ''}`);
    }
  } finally { await app.close(); }
})().catch(e => { console.error(`FAIL HTTP ${e.message}`); process.exit(1); });
NODE
fi

audit_stage=LOG_COUNTER
# Keep log text in memory only; a failed Docker read is not an empty healthy log.
log_text="$(docker logs --since 60m phoenix-v3-api 2>&1)"
error_count="$(printf '%s\n' "$log_text" | awk 'tolower($0) ~ /(error|exception).*(sales.order|lifecycle|process-log)/ { n++ } END { print n+0 }')"
unset log_text
echo "LIFECYCLE_PROCESS_LOG_ERROR_WINDOW_60M=$error_count"
test "$error_count" = 0
if [ "$http_path" = 'scripts/ops/readonly-audits/packaging-grading-governance-postdeploy-20260910.http.json' ]; then
  grading_error_count="$({ docker logs --since 60m phoenix-v3-api 2>&1 | grep -Ei '(ERROR|exception).*(grading/pending|packaging.*grading|grading.*packaging)' || true; } | wc -l | tr -d ' ')"
  echo "PACKAGING_GRADING_ERROR_WINDOW_60M=$grading_error_count"
  test "$grading_error_count" = 0
fi
if [ "$http_path" = 'scripts/ops/readonly-audits/company-customer-lookup.http.json' ]; then
  lookup_error_count="$({ docker logs --since 60m phoenix-v3-api 2>&1 | grep -Ei '(ERROR|exception).*(/api/lookup/(companies|customers)|lookup.*(companies|customers))' || true; } | wc -l | tr -d ' ')"
  echo "LOOKUP_COMPANY_CUSTOMER_ERROR_WINDOW_60M=$lookup_error_count"
  test "$lookup_error_count" = 0
fi
if [ "$http_path" = 'scripts/ops/readonly-audits/localized-sales-inventory-names.http.json' ]; then
  localized_name_error_count="$({ docker logs --since 60m phoenix-v3-api 2>&1 | grep -Ei '(ERROR|exception).*(inventory/batches|sales/(activity|returns|analytics))' || true; } | wc -l | tr -d ' ')"
  echo "LOCALIZED_NAME_ERROR_WINDOW_60M=$localized_name_error_count"
  test "$localized_name_error_count" = 0
fi
if [ "$http_path" = 'scripts/ops/readonly-audits/inventory-eight-page-display.http.json' ]; then
  inventory_display_error_count="$({ docker logs --since 60m phoenix-v3-api 2>&1 | grep -Ei '(ERROR|exception).*(inventory/batches|crud/(wms_(inbound|outbound|transfer|stocktake)|inv_ledger|wms_warehouses))' || true; } | wc -l | tr -d ' ')"
  echo "INVENTORY_DISPLAY_ERROR_WINDOW_60M=$inventory_display_error_count"
  test "$inventory_display_error_count" = 0
fi
if [ "$http_path" = 'scripts/ops/readonly-audits/egg-inventory-batch-visibility-20260908.http.json' ]; then
  egg_inventory_error_count="$({ docker logs --since 60m phoenix-v3-api 2>&1 | grep -Ei '(ERROR|exception).*(sales/inventory/(batches|stats)|EggInventoryService)' || true; } | wc -l | tr -d ' ')"
  echo "EGG_INVENTORY_ERROR_WINDOW_60M=$egg_inventory_error_count"
  test "$egg_inventory_error_count" = 0
fi
if [ "$http_path" = 'scripts/ops/readonly-audits/egg-inventory-loss-analysis-20260908.http.json' ]; then
  egg_loss_error_count="$({ docker logs --since 60m phoenix-v3-api 2>&1 | grep -Ei '(ERROR|exception).*(sales/inventory/loss-analysis|EggInventoryService)' || true; } | wc -l | tr -d ' ')"
  echo "EGG_INVENTORY_LOSS_ERROR_WINDOW_60M=$egg_loss_error_count"
  test "$egg_loss_error_count" = 0
fi
if [ "$http_path" = 'scripts/ops/readonly-audits/production-procurement-localized-names.http.json' ]; then
  localized_production_procurement_error_count="$({ docker logs --since 60m phoenix-v3-api 2>&1 | grep -Ei '(ERROR|exception).*(analytics/production|farm/egg/ledger|procurement/orders|supplier-performance)' || true; } | wc -l | tr -d ' ')"
  echo "PRODUCTION_PROCUREMENT_LOCALIZED_NAME_ERROR_WINDOW_60M=$localized_production_procurement_error_count"
  test "$localized_production_procurement_error_count" = 0
fi
if [ "$http_path" = 'scripts/ops/readonly-audits/three-page-display-defects.http.json' ]; then
  three_page_error_count="$({ docker logs --since 60m phoenix-v3-api 2>&1 | grep -Ei '(ERROR|exception).*(procurement/requests|store-sales/inventory)' || true; } | wc -l | tr -d ' ')"
  echo "THREE_PAGE_DISPLAY_ERROR_WINDOW_60M=$three_page_error_count"
  test "$three_page_error_count" = 0
fi
if [ "$http_path" = 'scripts/ops/readonly-audits/procurement-project-cash-account-defects-postdeploy.http.json' ]; then
  project_cash_error_count="$({ docker logs --since 60m phoenix-v3-api 2>&1 | grep -Ei '(ERROR|exception).*(master-data/runtime/project|lookup/cash-accounts|finance.*(receipt|transfer|shareholder))' || true; } | wc -l | tr -d ' ')"
  echo "PROJECT_CASH_DEFECT_ERROR_WINDOW_60M=$project_cash_error_count"
  test "$project_cash_error_count" = 0
fi
if [ "$sql_path" = 'scripts/ops/readonly-audits/credit-evaluation-so-20260903-00005.sql' ]; then
  credit_log_matches="$({ docker logs --timestamps phoenix-v3-api 2>&1 | grep -E -B 30 -A 30 'SO-20260903-00005|信用评估失败|QueryFailedError|客户 .* 不存在' || true; })"
  credit_log_line_count="$(printf '%s' "$credit_log_matches" | awk 'NF { count++ } END { print count + 0 }')"
  echo "CREDIT_EVALUATION_RETAINED_LOG_LINES=$credit_log_line_count"
  if [ "$credit_log_line_count" -gt 0 ]; then
    printf '%s\n' "$credit_log_matches"
  else
    echo 'NO_RETAINED_CREDIT_EVALUATION_LOG_EVIDENCE (container log window may have rotated)'
  fi
fi
echo 'PASS PRODUCTION_BUSINESS_WRITES=0'
audit_stage=ARTIFACT
artifact_path="${AUDIT_ARTIFACT_PATH:-$bundle_dir/readonly-audit-artifact-$run_id.tgz}"
mkdir -p "$(dirname "$artifact_path")"
tar -czf "$artifact_path" -C "$out_dir" audit.log
[ -s "$artifact_path" ] || { echo 'FAIL artifact is empty' >&2; exit 1; }
echo "PASS ARTIFACT path=$artifact_path sha256=$(sha256sum "$artifact_path" | awk '{print $1}')"
