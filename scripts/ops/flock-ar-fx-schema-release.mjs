import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { captureRuntime, executionEnv } from './capture-production-runtime.mjs';
import { digest, LEDGER_SQL } from './chanjet-admission-schema-receipt.mjs';
import { CONTRACT, MIGRATION_PATHS } from './production-config-guard.mjs';
import { canonicalDigest } from './production-maintenance-receipts.mjs';

const timestamp = 1796475600000;
const name = 'FlockArFxPilot';
export const unit = timestamp + '-' + name;
const migration = 'apps/api/src/database/migrations/' + unit + '.ts';
const migrationBlob = '43033780b2b8fec687a01b33126fc9a249dbd677';
const compatibilityCommit = 'ad7b43bc129a3d8bdd31d62f0232d207c04d2e65';
const sha = /^[a-f0-9]{40}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const hold = reason => { throw Error('FLOCK_AR_FX_SCHEMA_HOLD=' + reason); };

export function verifySource(target, git) {
  if (!sha.test(target ?? '')) hold('TARGET');
  const [baseline, head, ...extra] = git('show', '-s', '--format=%P', target).split(' ');
  if (!sha.test(baseline ?? '') || !sha.test(head ?? '') || extra.length
    || git('rev-parse', head + '^{tree}') !== git('rev-parse', target + '^{tree}')) hold('EXACT_MAIN_MERGE');
  git('merge-base', '--is-ancestor', compatibilityCommit, baseline);
  const reviewed = [
    '.github/workflows/controlled-pending-migration-apply.yml',
    migration,
    'apps/api/src/modules/finance-v2/entities/fin-ar-invoice.entity.ts',
    'apps/api/src/modules/finance-v2/entities/fin-ar-receipt.entity.ts',
    'apps/api/src/modules/finance-v2/services/flock-delivery-receipts.pg.spec.ts',
    'scripts/ci/typeorm-ledger-rehearsal-inventory.mjs',
    'scripts/ops/egg-source-permissions-inspection-receipt.mjs',
    'scripts/ops/pending-migration-backup-paths.mjs',
    'scripts/ops/flock-ar-fx-schema-release.mjs',
    'scripts/ops/flock-ar-fx-schema-release.test.mjs',
  ];
  const changed = git('diff', '--no-renames', '--name-only', baseline, target).split('\n');
  if (changed.length !== reviewed.length || changed.some(file => !reviewed.includes(file))) hold('REVIEWED_BATCH_CHANGED');
  if (git('diff', '--no-renames', '--name-status', baseline, target, '--', ...MIGRATION_PATHS) !== 'A\t' + migration
    || git('rev-parse', target + ':' + migration) !== migrationBlob) hold('MIGRATION_SET');
  if (git('diff', '--no-renames', '--name-only', baseline, target, '--', ...CONTRACT.criticalFiles)) hold('CONFIG_FLOOR_CHANGED');
  return { target, baseline, migration, migrationBlob };
}

export function ledgerBeforeApply(ledger, applied) {
  if (!Array.isArray(ledger?.typeorm) || !Array.isArray(ledger.legacy)) hold('LEDGER');
  const candidate = row => String(row.timestamp) === String(timestamp) || row.name === name + timestamp;
  const matches = ledger.typeorm.filter(candidate);
  if (!applied && matches.length === 0) return ledger;
  if (!applied || matches.length !== 1 || String(matches[0].timestamp) !== String(timestamp)
    || matches[0].name !== name + timestamp) hold('LEDGER_DELTA');
  return { ...ledger, typeorm: ledger.typeorm.filter(row => !candidate(row)) };
}

const catalogSql = `SELECT jsonb_build_object(
  'parentIds', (SELECT count(*) FROM pg_attribute a JOIN pg_class t ON a.attrelid=t.oid
    WHERE t.oid IN (to_regclass('public.fin_ar_invoices'),to_regclass('public.fin_ar_receipts'),
      to_regclass('public.fin_ar_receipt_allocations'),to_regclass('public.fin_cash_accounts'),to_regclass('public.fin_cash_transactions'))
      AND t.relkind='r' AND a.attname='id' AND a.atttypid='bigint'::regtype AND a.attnotnull AND NOT a.attisdropped),
  'fxTables', (SELECT count(*) FROM pg_class WHERE oid IN (to_regclass('public.fin_flock_ar_fx_quotes'),
    to_regclass('public.fin_flock_ar_fx_periods'),to_regclass('public.fin_flock_ar_fx_events')) AND relkind='r'),
  'fxColumns', (SELECT count(*) FROM pg_attribute WHERE attrelid IN
    (to_regclass('public.fin_ar_invoices'),to_regclass('public.fin_ar_receipts')) AND attname='flock_fx_quote_id'
    AND atttypid='bigint'::regtype AND NOT attnotnull AND NOT attisdropped),
  'fxForeignKeys', (SELECT count(*) FROM pg_constraint WHERE contype='f' AND (conrelid=to_regclass('public.fin_flock_ar_fx_events')
    OR (conrelid IN (to_regclass('public.fin_ar_invoices'),to_regclass('public.fin_ar_receipts'))
      AND confrelid=to_regclass('public.fin_flock_ar_fx_quotes')))),
  'immutableTriggers', (SELECT count(*) FROM pg_trigger WHERE tgrelid IN (to_regclass('public.fin_flock_ar_fx_quotes'),
    to_regclass('public.fin_flock_ar_fx_periods'),to_regclass('public.fin_flock_ar_fx_events')) AND NOT tgisinternal
    AND tgfoid=to_regprocedure('public.protect_flock_ar_fx_fact()') AND tgenabled='O' AND tgtype=27),
  'eventIndex', (SELECT EXISTS(SELECT 1 FROM pg_index WHERE
    indexrelid=to_regclass('public.fin_flock_ar_fx_events_invoice_date_idx') AND indisvalid))
)::text;`;

export function verifyCatalog(catalog, applied) {
  const expected = { parentIds: 5, fxTables: applied ? 3 : 0, fxColumns: applied ? 2 : 0,
    fxForeignKeys: applied ? 9 : 0, immutableTriggers: applied ? 3 : 0, eventIndex: applied };
  if (canonicalDigest(catalog) !== canonicalDigest(expected)) hold('CATALOG');
}

function snapshot(applied) {
  const sql = ['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;', 'SET LOCAL search_path=public;',
    "SET LOCAL statement_timeout='30s';", "SET LOCAL lock_timeout='3s';", LEDGER_SQL, catalogSql,
    ...(applied ? [`SELECT NOT EXISTS (SELECT 1 FROM public.fin_flock_ar_fx_quotes)
       AND NOT EXISTS (SELECT 1 FROM public.fin_flock_ar_fx_periods)
       AND NOT EXISTS (SELECT 1 FROM public.fin_flock_ar_fx_events);`] : []), 'ROLLBACK;'].join('\n');
  const rows = execFileSync('docker', ['exec', '-i', '-e', 'PGOPTIONS=-c default_transaction_read_only=on',
    'phoenix-v3-db', 'sh', '-c', 'exec psql -X -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'],
  { input: sql, env: executionEnv(), encoding: 'utf8', timeout: 75000, maxBuffer: 20 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'] }).trimEnd().split('\n');
  if (rows.length !== (applied ? 3 : 2) || (applied && rows[2] !== 't')) hold('SNAPSHOT');
  return { ledger: JSON.parse(rows[0]), catalog: JSON.parse(rows[1]) };
}

function evidence(env, reviewed, applied) {
  if (!digestPattern.test(env.VET_CI_SHA256 ?? '')
    || !/^ghcr\.io\/ivanzhao299\/phoenix-erp-v3\/api@sha256:[a-f0-9]{64}$/.test(env.VET_API_IMAGE ?? '')) hold('CANDIDATE_IMAGE');
  const runtime = captureRuntime();
  if (env.RUNNING_CHECKOUT !== reviewed.baseline
    || !['api','web'].every(service => runtime[service]?.revision === reviewed.baseline)) hold('RUNNING_BASELINE');
  const { ledger, catalog } = snapshot(applied);
  verifyCatalog(catalog, applied);
  const before = ledgerBeforeApply(ledger, applied);
  const beforeLedger = digest(JSON.stringify(before));
  if (!applied && (env.PENDING_CLASSES?.trim() !== unit || env.LEDGER_SHA256 !== beforeLedger)) hold('PENDING_SET');
  if (applied && (env.EXPECTED_BEFORE_LEDGER_SHA256 !== beforeLedger
    || canonicalDigest(ledger) !== canonicalDigest(JSON.parse(env.AFTER_LEDGER))
    || canonicalDigest(before) !== canonicalDigest(JSON.parse(env.BEFORE_LEDGER)))) hold('LEDGER_MOVED');
  return canonicalDigest({ reviewed, runtime, beforeLedger, apiImage: env.VET_API_IMAGE, ci: env.VET_CI_SHA256 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const git = (...args) => execFileSync('git', ['--no-replace-objects', '-c', 'safe.directory=' + process.cwd(),
      '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', timeout: 15000, stdio: ['ignore','pipe','pipe'] }).trim();
    const reviewed = verifySource(process.env.TARGET_SHA, git);
    const command = process.argv[2];
    if (command === 'source') console.log(JSON.stringify(reviewed));
    else if (command === 'inspect') console.log(evidence(process.env, reviewed, false));
    else if (command === 'after') {
      if (evidence(process.env, reviewed, true) !== process.env.EXPECTED_VET_INSPECTION_SHA256) hold('INSPECTION_MOVED');
      console.log('FLOCK_AR_FX_SCHEMA=EXACT_LEDGER_AND_EMPTY_PILOT_VERIFIED');
    } else hold('COMMAND');
  } catch (error) {
    console.error(/^FLOCK_AR_FX_SCHEMA_HOLD=[A-Z0-9_]+$/.test(error.message)
      ? error.message : 'FLOCK_AR_FX_SCHEMA_HOLD=EVIDENCE_UNVERIFIED');
    process.exitCode = 1;
  }
}
