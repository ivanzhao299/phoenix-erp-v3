import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { captureRuntime, executionEnv } from './capture-production-runtime.mjs';
import { digest, LEDGER_SQL } from './chanjet-admission-schema-receipt.mjs';
import { CONTRACT, MIGRATION_PATHS } from './production-config-guard.mjs';
import { canonicalDigest } from './production-maintenance-receipts.mjs';

const timestamp = 1796644800000;
const migrationName = 'DongpengTestBaselineInventory';
export const unit = `${timestamp}-${migrationName}`;
const migration = `apps/api/src/database/migrations/${unit}.ts`;
const migrationBlob = 'bab887f94f55a8b1f9fc78c75ab54238a893fd77';
const auditPath = 'scripts/ops/readonly-audits/dongpeng-test-baseline-cleanup.sql';
const auditBlob = '84438aaba97224bc26573fdb088e0a4cddfe4cb8';
const releasedBaseline = 'fc38156d53563bd9fabda01f202d9f78ecb6c9f3';
const servingRevision = 'f3257015b4eb114440daa0d731341bd080e22ba0';
const shaPattern = /^[a-f0-9]{40}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const caseReference = 'DONGPENG-TEST-BASELINE-20261207';
const hold = reason => { throw Error('DONGPENG_SCHEMA_HOLD=' + reason); };

export function verifySource(target, git) {
  if (!shaPattern.test(target ?? '')) hold('TARGET');
  const [baseline, head, ...extra] = git('show', '-s', '--format=%P', target).split(' ');
  if (baseline !== releasedBaseline || !shaPattern.test(head ?? '') || extra.length
    || git('rev-parse', head + '^{tree}') !== git('rev-parse', target + '^{tree}')) hold('EXACT_MAIN_MERGE');
  const reviewed = [
    '.github/workflows/controlled-pending-migration-apply.yml',
    '.github/workflows/dongpeng-test-baseline-cleanup.yml',
    'apps/api/src/scripts/dongpeng-test-baseline-cleanup.ts',
    'docs/ops/dongpeng-test-baseline-cleanup-20261207.md',
    'scripts/ops/dongpeng-test-baseline-cleanup-host.sh',
    'scripts/ops/dongpeng-test-baseline-schema-release.mjs',
    'scripts/ops/dongpeng-test-baseline-schema-release.test.mjs',
    'scripts/ops/egg-source-permissions-inspection-receipt.mjs',
    'scripts/ops/pending-migration-backup-paths.mjs',
  ];
  const changed = git('diff', '--no-renames', '--name-only', baseline, target).split('\n');
  if (changed.length !== reviewed.length || changed.some(file => !reviewed.includes(file))) hold('REVIEWED_BATCH_CHANGED');
  if (git('diff', '--no-renames', '--name-status', servingRevision, target, '--', ...MIGRATION_PATHS) !== 'A\t' + migration
    || git('rev-parse', target + ':' + migration) !== migrationBlob
    || git('rev-parse', target + ':' + auditPath) !== auditBlob) hold('REVIEWED_MIGRATION_OR_AUDIT');
  if (git('diff', '--no-renames', '--name-only', servingRevision, target, '--', ...CONTRACT.criticalFiles)) hold('CONFIG_FLOOR_CHANGED');
  return { target, baseline, servingRevision, migration, migrationBlob, auditPath, auditBlob };
}

export function ledgerBeforeApply(ledger, applied) {
  if (!Array.isArray(ledger?.typeorm) || !Array.isArray(ledger.legacy)) hold('LEDGER');
  const name = migrationName + timestamp;
  const candidate = row => String(row.timestamp) === String(timestamp) || row.name === name;
  const matches = ledger.typeorm.filter(candidate);
  if (!applied && matches.length === 0) return ledger;
  if (!applied || matches.length !== 1 || String(matches[0].timestamp) !== String(timestamp) || matches[0].name !== name) {
    hold('LEDGER_DELTA');
  }
  return { ...ledger, typeorm: ledger.typeorm.filter(row => !candidate(row)) };
}

export function verifyFacts(facts) {
  if (facts?.case !== caseReference || !Array.isArray(facts.inventory) || facts.inventory.length !== 16
    || !Array.isArray(facts.missingBatchNos) || facts.missingBatchNos.length !== 0
    || !facts.downstream || Object.keys(facts.downstream).length !== 27
    || Object.values(facts.downstream).some(value => value !== 0)) hold('DOWNSTREAM_OR_BATCH_SET');
  const changes = ['1c0cd3f0-1b62-4865-a1f2-d5df859d3963', '4d94605c-947f-460a-b156-80b87dac4bf9'];
  const expectedProfiles = [
    ['01', 'EGG_PINK', '2026-11-10', null],
    ['02', 'EGG_RED', '2026-11-10', '2026-11-27'],
    ['02', 'EGG_PINK', '2026-11-28', '2026-11-30', changes[0]],
    ['02', 'EGG_RED', '2026-12-01', null, changes[1]],
    ['03', 'EGG_PINK', '2026-11-10', null],
    ['04', 'EGG_RED', '2026-11-10', null],
    ['05', 'EGG_PINK', '2026-11-10', null],
  ].map(([n, variety, from, through, change]) => ({
    house: 'HOUSE_DP_' + n, from, through, variety, state: 'ACTIVE',
    code: change ? 'ESP-CHANGE-' + change : `ESP-COMP-LAO-XINGCHI-HOUSE_DP_${n}-2026-11-10`,
  }));
  if (canonicalDigest(facts.profiles) !== canonicalDigest(expectedProfiles)) hold('PROFILE_SET');
  const sourceNos = ['DAILY-2026-11-16-HOUSE_DP_01-79bda0f5', 'DAILY-2026-11-16-HOUSE_DP_02-76bd9c3c'];
  const amounts = [10, 10, 20, 30, 40, 50, 10, 10, 30, 30, 30, 30, 30, 30, 30, 30];
  for (const [i, batch] of facts.inventory.entries()) {
    const group = i < 8 ? 0 : 1;
    const original = batch.ledger?.[0];
    if (batch.batch_no !== `EGG-20261116-${String(i + 9).padStart(5, '0')}` || batch.matches_scope !== true
      || batch.source_no !== sourceNos[group] || batch.unit !== '枚' || batch.unit_cost !== 0
      || batch.qty !== amounts[i] || batch.qty_available !== (i % 8 < 6 ? amounts[i] : 0)
      || batch.ledger?.length !== 1 || original.id !== i + [612, 615][group]
      || original.kind !== 'TEMP_PRODUCTION_INBOUND' || original.ref !== batch.source_no
      || original.quantity !== batch.qty || original.unit !== null || original.cost !== null) hold('ORIGINAL_BATCH_OR_LEDGER');
  }
  if (!Array.isArray(facts.daily) || facts.daily.length !== 2 || facts.daily.some((row, i) =>
    row.id !== 103 + i || row.house !== `HOUSE_DP_0${i + 1}` || row.flock !== row.house
    || row.day !== '2026-11-16' || row.eggs !== 160 + 20 * i || row.occupancy !== null
    || row.farm !== 'FARM-DP' || row.company !== (i === 0 ? 'COMP-LAO-XINGCHI' : null)
    || row.site !== (i === 0 ? 'SITE-DONGPENG-LAYER' : null))) hold('DAILY_SET');
  if (!Array.isArray(facts.v2) || facts.v2.length !== 2 || facts.v2.some((row, i) =>
    row.id !== changes[i]
    || row.state !== 'APPROVED' || row.reason !== '测试' || row.event_count !== 2)) hold('V2_TEST_SET');
  const { profiles, inventory, daily, downstream, v2 } = facts;
  return canonicalDigest({ profiles, inventory, daily, downstream, v2 });
}

const catalogSql = `SELECT jsonb_build_object(
  'caseTable', to_regclass('public.wms_dongpeng_test_baseline_debits') IS NOT NULL,
  'caseTriggers', (SELECT count(*) FROM pg_trigger
    WHERE tgname IN ('aa_wms_dongpeng_test_baseline_reject_unbound_ledger',
      'wms_dongpeng_test_baseline_verify_debit','wms_dongpeng_test_baseline_debits_immutable',
      'wms_dongpeng_test_baseline_ledger_immutable') AND NOT tgisinternal AND tgenabled='O'),
  'previousGuards', (SELECT count(*) FROM pg_trigger WHERE tgname IN
    ('aa_wms_egg_test_case_reject_unbound_ledger','vet_check_stock','vet_verify_disposition')
    AND NOT tgisinternal AND tgenabled='O')
)::text;`;

function snapshot(audit, applied) {
  const sql = ['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;', 'SET LOCAL search_path=public;',
    "SET LOCAL statement_timeout='30s';", "SET LOCAL lock_timeout='3s';", LEDGER_SQL, catalogSql, audit,
    ...(applied ? ['SELECT NOT EXISTS (SELECT 1 FROM public.wms_dongpeng_test_baseline_debits);'] : []),
    'ROLLBACK;'].join('\n');
  const rows = execFileSync('docker', ['exec', '-i', '-e', 'PGOPTIONS=-c default_transaction_read_only=on',
    'phoenix-v3-db', 'sh', '-c', 'exec psql -X -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'],
  { input: sql, env: executionEnv(), encoding: 'utf8', timeout: 75000, maxBuffer: 20 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'] }).trimEnd().split('\n');
  if (rows.length !== (applied ? 4 : 3) || (applied && rows[3] !== 't')) hold('SNAPSHOT');
  return { ledger: JSON.parse(rows[0]), catalog: JSON.parse(rows[1]), facts: JSON.parse(rows[2]) };
}

function evidence(env, reviewed, applied, git) {
  if (!digestPattern.test(env.VET_CI_SHA256 ?? '')
    || !/^ghcr\.io\/ivanzhao299\/phoenix-erp-v3\/api@sha256:[a-f0-9]{64}$/.test(env.VET_API_IMAGE ?? '')) hold('CANDIDATE_IMAGE');
  const runtime = captureRuntime();
  if (![releasedBaseline, servingRevision].includes(env.RUNNING_CHECKOUT)
    || !['api','web'].every(service => runtime[service]?.revision === servingRevision)) hold('RUNNING_BASELINE');
  const { ledger, catalog, facts } = snapshot(git('show', reviewed.target + ':' + auditPath), applied);
  if (catalog.caseTable !== applied || catalog.caseTriggers !== (applied ? 4 : 0) || catalog.previousGuards !== 3) hold('CATALOG');
  const before = ledgerBeforeApply(ledger, applied);
  const beforeLedger = digest(JSON.stringify(before));
  if (!applied && (env.PENDING_CLASSES?.trim() !== unit || env.LEDGER_SHA256 !== beforeLedger)) hold('PENDING_SET');
  if (applied && (env.EXPECTED_BEFORE_LEDGER_SHA256 !== beforeLedger
    || canonicalDigest(ledger) !== canonicalDigest(JSON.parse(env.AFTER_LEDGER))
    || canonicalDigest(before) !== canonicalDigest(JSON.parse(env.BEFORE_LEDGER)))) hold('LEDGER_MOVED');
  return canonicalDigest({ reviewed, runtime, beforeLedger, caseFacts: verifyFacts(facts),
    apiImage: env.VET_API_IMAGE, ci: env.VET_CI_SHA256 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const git = (...args) => execFileSync('git', ['--no-replace-objects', '-c', 'safe.directory=' + process.cwd(),
      '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', timeout: 15000, stdio: ['ignore','pipe','pipe'] }).trim();
    const reviewed = verifySource(process.env.TARGET_SHA, git);
    const command = process.argv[2];
    if (command === 'source') console.log(JSON.stringify(reviewed));
    else if (command === 'inspect') console.log(evidence(process.env, reviewed, false, git));
    else if (command === 'after') {
      if (evidence(process.env, reviewed, true, git) !== process.env.EXPECTED_VET_INSPECTION_SHA256) hold('INSPECTION_MOVED');
      console.log('DONGPENG_SCHEMA=EXACT_LEDGER_AND_EMPTY_CASE_TABLE_VERIFIED');
    } else hold('COMMAND');
  } catch (error) {
    console.error(/^DONGPENG_SCHEMA_HOLD=[A-Z0-9_]+$/.test(error.message) ? error.message : 'DONGPENG_SCHEMA_HOLD=EVIDENCE_UNVERIFIED');
    process.exitCode = 1;
  }
}
