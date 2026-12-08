import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { captureRuntime, executionEnv } from './capture-production-runtime.mjs';
import { digest, LEDGER_SQL } from './chanjet-admission-schema-receipt.mjs';
import { CONTRACT, MIGRATION_PATHS } from './production-config-guard.mjs';
import { canonicalDigest } from './production-maintenance-receipts.mjs';

const policyMerge = '494d7cd26718309d8d81f054c787002ef2dfc396';
const policyBaseline = '42bf0cd3b27ef2a78486c0967f04f4ceb9fdc5f3';
const migrationDirectory = 'apps/api/src/database/migrations/';
const migrations = [
  ['1796731200000', 'FlockArCurrencyPolicies', 'dea66f7dc5aaaff1ee8eb5d2aea2dc41eea7a429'],
  ['1796731300000', 'FlockArCompanyFxControls', 'f47e715b6b07f9b8c7ec4e3cf9aad62096a834bf'],
  ['1796731400000', 'FlockArRuntimeActivations', 'c583b4dba2676607a9e4c3cb8237e6f7ef460878'],
].map(([timestamp, name, blob]) => ({
  timestamp, name, blob, unit: timestamp + '-' + name,
  path: migrationDirectory + timestamp + '-' + name + '.ts',
}));
const sha = /^[a-f0-9]{40}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const hold = reason => { throw Error('FLOCK_AR_COMPANY_SCHEMA_HOLD=' + reason); };

export function verifySource(target, git) {
  if (!sha.test(target ?? '') || target === policyMerge) hold('TARGET');
  git('merge-base', '--is-ancestor', policyMerge, target);
  const tree = git('ls-tree', '-r', '--name-only', target, '--', ...migrations.map(unit => unit.path)).split('\n');
  const companyRuntime = tree.includes(migrations[1].path) || tree.includes(migrations[2].path);
  const reviewed = companyRuntime ? migrations : migrations.slice(0, 1);
  if (tree.join('\n') !== reviewed.map(unit => unit.path).join('\n')
    || reviewed.some(unit => git('rev-parse', target + ':' + unit.path) !== unit.blob)) hold('SOURCE');
  return { target, companyRuntime, pending: companyRuntime ? reviewed.slice(1) : reviewed };
}

export function verifyPaths(source, baseline, paths, pending, git) {
  if (!sha.test(baseline ?? '') || (!source.companyRuntime && baseline !== policyBaseline)) {
    hold('BASELINE');
  }
  if (source.companyRuntime) git('merge-base', '--is-ancestor', policyMerge, baseline);
  git('merge-base', '--is-ancestor', baseline, source.target);
  const expected = source.pending;
  if (paths?.trim() !== expected.map(unit => unit.path).join(' ')
    || pending?.trim() !== expected.map(unit => unit.unit).join(' ')
    || git('diff', '--no-renames', '--name-status', baseline, source.target, '--', ...MIGRATION_PATHS)
      !== expected.map(unit => 'A\t' + unit.path).join('\n')) hold('MIGRATION_SET');
  if (git('diff', '--no-renames', '--name-only', baseline, source.target, '--', ...CONTRACT.criticalFiles)) {
    hold('CONFIG_FLOOR_CHANGED');
  }
}

export function ledgerBeforeApply(ledger, source, applied) {
  if (!Array.isArray(ledger?.typeorm) || !Array.isArray(ledger.legacy)) hold('LEDGER');
  const units = source.companyRuntime ? migrations : source.pending;
  const matchesUnit = (row, unit) => String(row.timestamp) === unit.timestamp || row.name === unit.name + unit.timestamp;
  for (const unit of units) {
    const matches = ledger.typeorm.filter(row => matchesUnit(row, unit));
    const expected = applied || !source.pending.includes(unit);
    if ((!expected && matches.length !== 0) || (expected && (matches.length !== 1
      || String(matches[0].timestamp) !== unit.timestamp || matches[0].name !== unit.name + unit.timestamp))) {
      hold('LEDGER_DELTA');
    }
  }
  return { ...ledger, typeorm: ledger.typeorm.filter(row => !source.pending.some(unit => matchesUnit(row, unit))) };
}

const catalogSql = `SELECT jsonb_build_object(
  'fxParents', (SELECT count(*) FROM pg_class WHERE relkind='r' AND oid IN
    (to_regclass('public.fin_flock_ar_fx_quotes'),to_regclass('public.fin_flock_ar_fx_periods'))),
  'policyTable', to_regclass('public.fin_flock_ar_currency_policy_events') IS NOT NULL,
  'policyTriggers', (SELECT count(*) FROM pg_trigger
    WHERE tgrelid=to_regclass('public.fin_flock_ar_currency_policy_events') AND NOT tgisinternal AND tgenabled='O'
      AND tgfoid=to_regprocedure('public.protect_flock_ar_currency_policy_event()')
      AND (tgname,tgtype) IN (('protect_flock_ar_currency_policy_event',27),('protect_flock_ar_currency_policy_truncate',34))),
  'policyFunction', to_regprocedure('public.protect_flock_ar_currency_policy_event()') IS NOT NULL,
  'policyIndex', (SELECT count(*) FROM pg_index WHERE indisvalid AND indisunique AND indexrelid IN
    (to_regclass('public.uq_flock_ar_currency_policy_terminal_decision'),to_regclass('public.uq_flock_ar_currency_policy_suspension'),
      to_regclass('public.uq_flock_ar_currency_policy_request_key'))),
  'runtimeTable', to_regclass('public.fin_flock_ar_currency_runtime_events') IS NOT NULL,
  'runtimeTriggers', (SELECT count(*) FROM pg_trigger
    WHERE tgrelid=to_regclass('public.fin_flock_ar_currency_runtime_events') AND NOT tgisinternal AND tgenabled='O'
      AND tgfoid IN (to_regprocedure('public.protect_flock_ar_currency_policy_event()'),
        to_regprocedure('public.require_flock_ar_runtime_approved_policy()'))
      AND (tgname,tgtype) IN (('require_flock_ar_runtime_approved_policy',7),('protect_flock_ar_runtime_history',27),
        ('protect_flock_ar_runtime_history_from_truncate',34))),
  'runtimeFunction', to_regprocedure('public.require_flock_ar_runtime_approved_policy()') IS NOT NULL,
  'fxControls', (SELECT count(*) FROM pg_attribute WHERE NOT attisdropped AND attnotnull AND atttypid='text'::regtype
    AND attrelid IN (to_regclass('public.fin_flock_ar_fx_quotes'),to_regclass('public.fin_flock_ar_fx_periods'))
    AND attname IN ('control_purpose','request_key')),
  'fxIndex', (SELECT count(*) FROM pg_index WHERE indisvalid AND indisunique AND indexrelid IN
    (to_regclass('public.uq_flock_ar_fx_quote_request_key'),to_regclass('public.uq_flock_ar_fx_period_request_key')))
)::text;`;

export function verifyCatalog(catalog, source, applied) {
  const policy = source.companyRuntime || applied;
  const runtime = source.companyRuntime && applied;
  const expected = { fxParents: 2, policyTable: policy, policyTriggers: policy ? 2 : 0, policyFunction: policy,
    policyIndex: policy ? 3 : 0, runtimeFunction: runtime, runtimeTable: runtime, runtimeTriggers: runtime ? 3 : 0, fxControls: runtime ? 4 : 0, fxIndex: runtime ? 2 : 0 };
  if (canonicalDigest(catalog) !== canonicalDigest(expected)) hold('CATALOG');
}

export function snapshotSql(source, applied) {
  const history = [
    `SELECT COALESCE(jsonb_agg(to_jsonb(f)-'control_purpose'-'request_key' ORDER BY id),'[]')::text
      FROM public.fin_flock_ar_fx_quotes f;`,
    `SELECT COALESCE(jsonb_agg(to_jsonb(f)-'control_purpose'-'request_key' ORDER BY company_code,period_month,version),'[]')::text
      FROM public.fin_flock_ar_fx_periods f;`,
  ];
  const newTablesEmpty = !applied ? [] : source.companyRuntime ? [
    `SELECT NOT EXISTS (SELECT 1 FROM public.fin_flock_ar_currency_runtime_events)
      AND NOT EXISTS (SELECT 1 FROM public.fin_flock_ar_fx_quotes WHERE control_purpose<>'LEGACY_UNVERIFIED' OR request_key<>'')
      AND NOT EXISTS (SELECT 1 FROM public.fin_flock_ar_fx_periods WHERE control_purpose<>'LEGACY_UNVERIFIED' OR request_key<>'');`,
  ] : ['SELECT NOT EXISTS (SELECT 1 FROM public.fin_flock_ar_currency_policy_events);'];
  return ['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;', 'SET LOCAL search_path=public;',
    "SET LOCAL statement_timeout='30s';", "SET LOCAL lock_timeout='3s';", LEDGER_SQL, catalogSql,
    ...history, ...newTablesEmpty, 'ROLLBACK;'].join('\n');
}

function snapshot(source, applied) {
  const rows = execFileSync('docker', ['exec', '-i', '-e', 'PGOPTIONS=-c default_transaction_read_only=on',
    'phoenix-v3-db', 'sh', '-c', 'exec psql -X -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'],
  { input: snapshotSql(source, applied), env: executionEnv(), encoding: 'utf8', timeout: 75000, maxBuffer: 20 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'] }).trimEnd().split('\n');
  if (rows.length !== (applied ? 5 : 4) || (applied && rows[4] !== 't')) hold('SNAPSHOT');
  return { ledger: JSON.parse(rows[0]), catalog: JSON.parse(rows[1]), history: digest(rows.slice(2, 4).join('\n')) };
}

function evidence(env, source, applied) {
  if (!digestPattern.test(env.VET_CI_SHA256 ?? '')
    || !/^ghcr\.io\/ivanzhao299\/phoenix-erp-v3\/api@sha256:[a-f0-9]{64}$/.test(env.VET_API_IMAGE ?? '')) hold('CANDIDATE_IMAGE');
  const runtime = captureRuntime();
  if (!sha.test(env.RUNNING_CHECKOUT ?? '')
    || !['api','web'].every(service => runtime[service]?.revision === env.RUNNING_CHECKOUT)) hold('RUNNING_BASELINE');
  const { ledger, catalog, history } = snapshot(source, applied);
  verifyCatalog(catalog, source, applied);
  const before = ledgerBeforeApply(ledger, source, applied);
  const beforeLedger = digest(JSON.stringify(before));
  if (!applied && (env.PENDING_CLASSES?.trim() !== source.pending.map(unit => unit.unit).join(' ')
    || env.LEDGER_SHA256 !== beforeLedger)) hold('PENDING_SET');
  if (applied && (env.EXPECTED_BEFORE_LEDGER_SHA256 !== beforeLedger
    || canonicalDigest(ledger) !== canonicalDigest(JSON.parse(env.AFTER_LEDGER))
    || canonicalDigest(before) !== canonicalDigest(JSON.parse(env.BEFORE_LEDGER)))) hold('LEDGER_MOVED');
  return canonicalDigest({ source, runtime, beforeLedger, history, image: env.VET_API_IMAGE, ci: env.VET_CI_SHA256 });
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
      console.log('FLOCK_AR_COMPANY_SCHEMA=EXACT_LEDGER_AND_UNCHANGED_FX_HISTORY');
    } else hold('COMMAND');
  } catch (error) {
    console.error(/^FLOCK_AR_COMPANY_SCHEMA_HOLD=[A-Z0-9_]+$/.test(error.message)
      ? error.message : 'FLOCK_AR_COMPANY_SCHEMA_HOLD=EVIDENCE_UNVERIFIED');
    process.exitCode = 1;
  }
}
