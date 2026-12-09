import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { captureRuntime, executionEnv } from './capture-production-runtime.mjs';
import { digest, LEDGER_SQL } from './chanjet-admission-schema-receipt.mjs';
import { CONTRACT, MIGRATION_PATHS } from './production-config-guard.mjs';
import { canonicalDigest } from './production-maintenance-receipts.mjs';

// Deliberately a separate scope from flock-ar-company-1208. Replace the blob
// pin only after the migration source is final and reviewed.
export const timestamp = 1796821200000;
export const name = 'FlockArManualFxRanges';
export const unit = timestamp + '-' + name;
export const migration = 'apps/api/src/database/migrations/' + unit + '.ts';
export const migrationBlob = '99f77233b177aff4d9239203e747d8dccccad560';
const sha = /^[a-f0-9]{40}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const hold = reason => { throw Error('FLOCK_AR_MANUAL_FX_HOLD=' + reason); };

export function verifySource(target, git) {
  if (!sha.test(target ?? '')) hold('TARGET');
  const tree = git('ls-tree', '-r', '--name-only', target, '--', migration).split('\n');
  if (tree.length !== 1 || tree[0] !== migration || git('rev-parse', target + ':' + migration) !== migrationBlob) hold('MIGRATION_SOURCE');
  const content = git('show', target + ':' + migration);
  for (const object of ['fin_flock_ar_fx_range_events','fin_flock_ar_fx_day_decisions','fin_flock_ar_fx_production_daily_quotes']) {
    if (!content.includes(object)) hold('MIGRATION_OBJECTS');
  }
  return { target, migration, migrationBlob, unit };
}

export function verifyPaths(source, baseline, paths, pending, git) {
  if (!sha.test(baseline ?? '')) hold('BASELINE');
  git('merge-base', '--is-ancestor', baseline, source.target);
  if (paths?.trim() !== source.migration || pending?.trim() !== source.unit
    || git('diff', '--no-renames', '--name-status', baseline, source.target, '--', ...MIGRATION_PATHS) !== 'A\t' + source.migration) hold('MIGRATION_SET');
  if (git('diff', '--no-renames', '--name-only', baseline, source.target, '--', ...CONTRACT.criticalFiles)) hold('CONFIG_FLOOR_CHANGED');
}

export function ledgerBeforeApply(ledger, applied) {
  if (!Array.isArray(ledger?.typeorm) || !Array.isArray(ledger.legacy)) hold('LEDGER');
  const matches = ledger.typeorm.filter(row => String(row.timestamp) === String(timestamp) || row.name === name + timestamp);
  if (!applied && matches.length === 0) return ledger;
  if (!applied || matches.length !== 1 || String(matches[0].timestamp) !== String(timestamp)
    || matches[0].name !== name + timestamp) hold('LEDGER_DELTA');
  return { ...ledger, typeorm: ledger.typeorm.filter(row => String(row.timestamp) !== String(timestamp) && row.name !== name + timestamp) };
}

const catalogSql = `SELECT jsonb_build_object(
  'legacyFxTables', (SELECT count(*) FROM pg_class WHERE relkind='r' AND oid IN
    (to_regclass('public.fin_flock_ar_fx_quotes'),to_regclass('public.fin_flock_ar_fx_periods'),to_regclass('public.fin_flock_ar_fx_events'))),
  'policyRuntimeTables', (SELECT count(*) FROM pg_class WHERE relkind='r' AND oid IN
    (to_regclass('public.fin_flock_ar_currency_policy_events'),to_regclass('public.fin_flock_ar_currency_runtime_events'))),
  'rangeTables', (SELECT count(*) FROM pg_class WHERE relkind='r' AND oid IN
    (to_regclass('public.fin_flock_ar_fx_range_events'),to_regclass('public.fin_flock_ar_fx_day_decisions'))),
  'productionView', (SELECT count(*) FROM pg_class WHERE relkind='v'
    AND oid=to_regclass('public.fin_flock_ar_fx_production_daily_quotes')),
  'guardFunctions', (SELECT count(*) FROM pg_proc WHERE oid IN
    (to_regprocedure('public.validate_flock_ar_fx_range_event()'),to_regprocedure('public.validate_flock_ar_fx_day_decision()'),
     to_regprocedure('public.protect_flock_ar_fx_range_history()'))),
  'guardTriggers', (SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgenabled='O'
    AND tgrelid IN (to_regclass('public.fin_flock_ar_fx_range_events'),to_regclass('public.fin_flock_ar_fx_day_decisions'))
    AND (tgname,tgtype) IN (('validate_flock_ar_fx_range_event',7),('protect_flock_ar_fx_range_events',27),
      ('protect_flock_ar_fx_range_events_truncate',34),('validate_flock_ar_fx_day_decision',7),
      ('protect_flock_ar_fx_day_decisions',27),('protect_flock_ar_fx_day_decisions_truncate',34))),
  'guardIndexes', (SELECT count(*) FROM pg_index WHERE indisvalid AND indisunique AND indexrelid IN
    (to_regclass('public.uq_flock_ar_fx_range_terminal'),
     to_regclass('public.fin_flock_ar_fx_day_decisions_pkey'),to_regclass('public.uq_flock_ar_fx_quotes_company_id'))),
  'rangeKeyUnique', (SELECT count(*) FROM pg_constraint WHERE contype='u'
    AND conrelid=to_regclass('public.fin_flock_ar_fx_range_events')
    AND pg_get_constraintdef(oid)='UNIQUE (company_code, request_key)')
)::text;`;

const historicalSnapshots = [
  `SELECT COALESCE(jsonb_agg(to_jsonb(q) ORDER BY id),'[]')::text FROM public.fin_flock_ar_fx_quotes q;`,
  `SELECT COALESCE(jsonb_agg(to_jsonb(p) ORDER BY company_code,period_month,version),'[]')::text FROM public.fin_flock_ar_fx_periods p;`,
  `SELECT COALESCE(jsonb_agg(to_jsonb(e) ORDER BY receipt_id,direction),'[]')::text FROM public.fin_flock_ar_fx_events e;`,
  `SELECT COALESCE(jsonb_agg(to_jsonb(p) ORDER BY company_code,currency_code,event_version),'[]')::text FROM public.fin_flock_ar_currency_policy_events p;`,
  `SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY company_code,currency_code,event_version),'[]')::text FROM public.fin_flock_ar_currency_runtime_events r;`,
];

export function snapshotSql(applied) {
  const emptyNewHistory = applied ? [`SELECT NOT EXISTS (SELECT 1 FROM public.fin_flock_ar_fx_range_events)
    AND NOT EXISTS (SELECT 1 FROM public.fin_flock_ar_fx_day_decisions);`] : [];
  const legacyViewSnapshot = `WITH legacy_latest AS (SELECT DISTINCT ON (q.company_code,q.rate_date) q.*
      FROM public.fin_flock_ar_fx_quotes q WHERE q.control_purpose='PRODUCTION'
        ${applied ? `AND NOT EXISTS (SELECT 1 FROM public.fin_flock_ar_fx_day_decisions d
          WHERE d.company_code=q.company_code AND d.rate_date=q.rate_date)` : ''}
      ORDER BY q.company_code,q.rate_date,q.revision DESC)
     SELECT COALESCE(jsonb_agg(to_jsonb(legacy_latest)||jsonb_build_object('approval_event_id',NULL,'decision_version',NULL)
       ORDER BY company_code,rate_date,revision),'[]')::text FROM legacy_latest
     WHERE upper(regexp_replace(btrim(source_reference), '[[:space:]]+', '', 'g')) <> 'ISSUE-677-SYNTHETIC-2026-12-05';`;
  const viewSnapshot = applied ? [`SELECT COALESCE(jsonb_agg(to_jsonb(v) ORDER BY company_code,rate_date,revision),'[]')::text
    FROM public.fin_flock_ar_fx_production_daily_quotes v;`, legacyViewSnapshot] : [legacyViewSnapshot];
  return ['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;', 'SET LOCAL search_path=public;',
    "SET LOCAL statement_timeout='30s';", "SET LOCAL lock_timeout='3s';", LEDGER_SQL, catalogSql,
    ...historicalSnapshots, ...emptyNewHistory, ...viewSnapshot, 'ROLLBACK;'].join('\n');
}

export function verifyCatalog(catalog, applied) {
  const expected = { legacyFxTables: 3, policyRuntimeTables: 2, rangeTables: applied ? 2 : 0, productionView: applied ? 1 : 0,
    guardFunctions: applied ? 3 : 0, guardTriggers: applied ? 6 : 0, guardIndexes: applied ? 3 : 0,
    rangeKeyUnique: applied ? 1 : 0 };
  if (canonicalDigest(catalog) !== canonicalDigest(expected)) hold('CATALOG');
}

export function verifySnapshotRows(rows, applied) {
  const expectedLength = applied ? 10 : 8; // ledger, catalog, five immutable-history snapshots, and legacy-view expectation
  if (rows.length !== expectedLength || (applied && rows[7] !== 't')) hold('SNAPSHOT');
  const history = digest(rows.slice(2, 7).join('\n'));
  if (applied && rows[8] !== rows[9]) hold('PRODUCTION_VIEW_MISMATCH');
  return { ledger: JSON.parse(rows[0]), catalog: JSON.parse(rows[1]), history,
    view: digest(applied ? rows[9] : rows[7]) };
}

function snapshot(applied) {
  const output = execFileSync('docker', ['exec', '-i', '-e', 'PGOPTIONS=-c default_transaction_read_only=on',
    'phoenix-v3-db', 'sh', '-c', 'exec psql -X -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'],
  { input: snapshotSql(applied), env: executionEnv(), encoding: 'utf8', timeout: 75000, maxBuffer: 20 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'] }).trimEnd().split('\n');
  return verifySnapshotRows(output, applied);
}

function evidence(env, source, applied) {
  if (!digestPattern.test(env.VET_CI_SHA256 ?? '')
    || !/^ghcr\.io\/ivanzhao299\/phoenix-erp-v3\/api@sha256:[a-f0-9]{64}$/.test(env.VET_API_IMAGE ?? '')) hold('CANDIDATE_IMAGE');
  const runtime = captureRuntime();
  if (!sha.test(env.RUNNING_CHECKOUT ?? '')
    || !['api','web'].every(service => runtime[service]?.revision === env.RUNNING_CHECKOUT)) hold('RUNNING_BASELINE');
  const before = snapshot(applied);
  verifyCatalog(before.catalog, applied);
  const expectedBefore = ledgerBeforeApply(before.ledger, applied);
  const beforeLedger = digest(JSON.stringify(expectedBefore));
  if (!applied && (env.PENDING_CLASSES?.trim() !== source.unit || env.LEDGER_SHA256 !== beforeLedger)) hold('PENDING_SET');
  if (applied && (env.EXPECTED_BEFORE_LEDGER_SHA256 !== beforeLedger
    || canonicalDigest(before.ledger) !== canonicalDigest(JSON.parse(env.AFTER_LEDGER))
    || canonicalDigest(expectedBefore) !== canonicalDigest(JSON.parse(env.BEFORE_LEDGER)))) hold('LEDGER_MOVED');
  return canonicalDigest({ source, runtime, beforeLedger, historicalFxAndActivationState: before.history,
    effectiveView: before.view, image: env.VET_API_IMAGE, ci: env.VET_CI_SHA256 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const git = (...args) => execFileSync('git', ['--no-replace-objects', '-c', 'safe.directory=' + process.cwd(),
      '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', timeout: 15000, stdio: ['ignore','pipe','pipe'] }).trim();
    const env = process.env;
    const source = verifySource(env.TARGET_SHA, git);
    const command = process.argv[2];
    if (command === 'source') console.log(JSON.stringify(source));
    else if (command === 'paths') verifyPaths(source, env.RUNNING_API_REV, env.MIGRATION_PATHS, env.PENDING_CLASSES, git);
    else if (command === 'inspect') console.log(evidence(env, source, false));
    else if (command === 'after') {
      if (evidence(env, source, true) !== env.EXPECTED_VET_INSPECTION_SHA256) hold('INSPECTION_MOVED');
      console.log('FLOCK_AR_MANUAL_FX_SCHEMA=EXACT_LEDGER_HISTORY_PRESERVED_NO_AUTOMATIC_ENABLEMENT');
    } else hold('COMMAND');
  } catch (error) {
    console.error(/^FLOCK_AR_MANUAL_FX_HOLD=[A-Z0-9_]+$/.test(error.message)
      ? error.message : 'FLOCK_AR_MANUAL_FX_HOLD=EVIDENCE_UNVERIFIED');
    process.exitCode = 1;
  }
}
