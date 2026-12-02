import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { auditSql } from './audit-daily-egg-inbound.mjs';
import { LEDGER_SQL, digest } from './chanjet-admission-schema-receipt.mjs';
import { captureRuntime, executionEnv } from './capture-production-runtime.mjs';
import { CONTRACT, MIGRATION_PATHS } from './production-config-guard.mjs';
import { canonicalDigest } from './production-maintenance-receipts.mjs';
import { confirmedDailyRowsSql, reviewConfirmedLegacyFacts, verifyConfirmedModernSchemaSources } from './production-modern-schema-confirmed-scope.mjs';

const baseline = 'a60df1e345d2c0bb7e69cee7b5b675c642dc3a50';
const feature = '23a394f6922a5de3e6ed3da1de49c3bb1fb3c04d';
const timestamp = 1796130000000;
const name = 'EggInventoryDaily';
export const unit = timestamp + '-' + name;
const migration = 'apps/api/src/database/migrations/' + unit + '.ts';
const migrationBlob = '3b2d87222668d5f38ffec2c72ddf8a8c914859ad';
const releaseFiles = [
  '.github/workflows/controlled-pending-migration-apply.yml',
  'scripts/ops/egg-inventory-daily-schema-release.mjs',
  'scripts/ops/egg-inventory-daily-schema-release.test.mjs',
  'scripts/ops/egg-source-permissions-inspection-receipt.mjs',
  'scripts/ops/pending-migration-backup-paths.mjs',
].sort();
const sha = /^[a-f0-9]{40}$/;
const hash = /^[a-f0-9]{64}$/;
const hold = reason => { throw new Error('EGG_DAILY_SCHEMA_HOLD=' + reason); };

export function verifySource(target, git) {
  if (!sha.test(target ?? '')) hold('TARGET');
  const [parent, head, ...extra] = git('show', '-s', '--format=%P', target).split(' ');
  if (parent !== feature || !sha.test(head ?? '') || extra.length ||
      git('rev-parse', head + '^{tree}') !== git('rev-parse', target + '^{tree}')) hold('EXACT_MAIN_MERGE');
  const changed = git('diff', '--no-renames', '--name-only', feature, target).split('\n').sort();
  if (canonicalDigest(changed) !== canonicalDigest(releaseFiles)) hold('RELEASE_SCOPE');
  if (git('diff', '--no-renames', '--name-only', baseline, target, '--', ...CONTRACT.criticalFiles)) hold('PROTECTED_SOURCE');
  if (git('diff', '--no-renames', '--name-status', baseline, target, '--', ...MIGRATION_PATHS) !== 'A\t' + migration ||
      git('rev-parse', target + ':' + migration) !== migrationBlob) hold('MIGRATION_SET');
  return { target, baseline, migrations: [{ path: migration, blob: migrationBlob }] };
}

export function originalLedger(ledger, applied) {
  if (!Array.isArray(ledger?.legacy) || !Array.isArray(ledger?.typeorm)) hold('LEDGER');
  const matches = ledger.typeorm.filter(row => String(row.timestamp) === String(timestamp) || row.name === name + timestamp);
  if (!applied && matches.length === 0) return ledger;
  if (!applied || matches.length !== 1 || String(matches[0].timestamp) !== String(timestamp) || matches[0].name !== name + timestamp) {
    hold('LEDGER_DELTA');
  }
  return { ...ledger, typeorm: ledger.typeorm.filter(row => row !== matches[0]) };
}

const reportTables = ['egg_daily_batches', 'egg_daily_commits', 'egg_daily_epoch', 'egg_daily_events', 'egg_daily_house_history', 'egg_daily_sealed'];
const reportTriggers = ['egg_daily_approval_changed', 'egg_daily_committed', 'egg_daily_house_changed',
  'egg_daily_profile_changed', 'egg_daily_scope_resolved', 'egg_daily_warehouse_resolved'];
const sqlList = values => values.map(value => "'" + value + "'").join(',');
const catalogSql = `SELECT jsonb_build_object(
    'tracking', current_setting('track_commit_timestamp'),
    'pending', (SELECT pending_restart FROM pg_settings WHERE name='track_commit_timestamp'),
    'primary', NOT pg_is_in_recovery(),
    'capture', to_regclass('public.wms_close_capture') IS NOT NULL AND to_regclass('public.wms_close_capture_epoch') IS NOT NULL,
    'tables', coalesce((SELECT jsonb_agg(relname ORDER BY relname) FROM pg_class WHERE relnamespace='public'::regnamespace
      AND relkind='r' AND relname IN (${sqlList(reportTables)})), '[]'::jsonb),
    'triggers', coalesce((SELECT jsonb_agg(tgname ORDER BY tgname) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
      WHERE c.relnamespace='public'::regnamespace AND t.tgenabled='O' AND t.tgname IN (${sqlList(reportTriggers)})), '[]'::jsonb)
  )::text;`;

export function validateCatalog(row, applied) {
  if (row?.tracking !== 'on' || row.pending !== false || row.primary !== true || row.capture !== true) hold('DATABASE_SETTINGS');
  if (canonicalDigest(row.tables) !== canonicalDigest(applied ? reportTables : []) ||
      canonicalDigest(row.triggers) !== canonicalDigest(applied ? reportTriggers : [])) hold('PARTIAL_REPORT_SCHEMA');
}

function snapshot(applied) {
  const sql = ['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;', 'SET LOCAL search_path=public;',
    "SET LOCAL statement_timeout='30s';", "SET LOCAL lock_timeout='3s';", 'SET LOCAL row_security=off;',
    auditSql, confirmedDailyRowsSql + ';', LEDGER_SQL, catalogSql, 'ROLLBACK;'].join('\n');
  const lines = execFileSync('docker', ['exec', '-i', '-e', 'PGOPTIONS=-c default_transaction_read_only=on',
    'phoenix-v3-db', 'sh', '-c', 'exec psql -X -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'],
  { input: sql, env: executionEnv(), encoding: 'utf8', timeout: 75000, maxBuffer: 20 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] })
    .trimEnd().split('\n');
  if (lines.length !== 4) hold('SNAPSHOT');
  const [originalAudit, dailyRowsRaw, ledger, catalog] = lines;
  validateCatalog(JSON.parse(catalog), applied);
  const facts = reviewConfirmedLegacyFacts({ originalAudit, dailyRowsRaw });
  return { audit: facts.stableExactAuditSha256, daily: facts.dailyRowsSha256, ledger: JSON.parse(ledger) };
}

function evidence(env, reviewed, applied) {
  if (!hash.test(env.VET_CI_SHA256 ?? '') ||
      !/^ghcr\.io\/ivanzhao299\/phoenix-erp-v3\/api@sha256:[a-f0-9]{64}$/.test(env.VET_API_IMAGE ?? '')) hold('CANDIDATE_IMAGE');
  const runtime = captureRuntime();
  if (env.RUNNING_CHECKOUT !== baseline || !['api', 'web'].every(service => runtime[service]?.revision === baseline)) hold('RUNNING_BASELINE');
  const { audit, daily, ledger } = snapshot(applied);
  const before = originalLedger(ledger, applied);
  const beforeLedger = digest(JSON.stringify(before));
  const expected = applied ? env.EXPECTED_BEFORE_LEDGER_SHA256 : env.LEDGER_SHA256;
  if (beforeLedger !== expected || (!applied && env.PENDING_CLASSES?.trim() !== unit)) hold('LEDGER_MOVED');
  if (applied && (canonicalDigest(before) !== canonicalDigest(JSON.parse(env.BEFORE_LEDGER)) ||
      canonicalDigest(ledger) !== canonicalDigest(JSON.parse(env.AFTER_LEDGER)))) hold('AUDIT_LEDGER_MOVED');
  return canonicalDigest({ reviewed, runtime, beforeLedger, audit, daily, apiImage: env.VET_API_IMAGE, ci: env.VET_CI_SHA256,
    directive: verifyConfirmedModernSchemaSources(CONTRACT.repository, undefined, reviewed.target) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const env = process.env;
    const git = (...args) => execFileSync('git', ['--no-replace-objects', '-c', 'safe.directory=' + process.cwd(),
      '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const reviewed = verifySource(env.TARGET_SHA, git);
    const action = process.argv[2];
    if (action === 'source') console.log(JSON.stringify(reviewed));
    else if (action === 'inspect') console.log(evidence(env, reviewed, false));
    else if (action === 'after') {
      if (evidence(env, reviewed, true) !== env.EXPECTED_VET_INSPECTION_SHA256) hold('LEGACY_FACTS_MOVED');
      console.log('EGG_DAILY_POST_MIGRATION=EXACT_LEDGER_AND_HISTORICAL_FACTS_PRESERVED');
    } else hold('COMMAND');
  } catch (error) {
    console.error(/^EGG_DAILY_SCHEMA_HOLD=[A-Z0-9_]+$/.test(error.message) ? error.message : 'EGG_DAILY_SCHEMA_HOLD=EVIDENCE_UNVERIFIED');
    process.exitCode = 1;
  }
}
