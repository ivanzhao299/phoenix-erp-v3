import assert from 'node:assert/strict';
import test from 'node:test';
import { ledgerBeforeApply, unit, verifyFacts, verifySource } from './dongpeng-test-baseline-schema-release.mjs';

const migration = 'apps/api/src/database/migrations/' + unit + '.ts';
const baseline = 'fc38156d53563bd9fabda01f202d9f78ecb6c9f3';
const serving = 'f3257015b4eb114440daa0d731341bd080e22ba0';
const target = 'f'.repeat(40);
const files = [
  '.github/workflows/controlled-pending-migration-apply.yml', '.github/workflows/dongpeng-test-baseline-cleanup.yml',
  'apps/api/src/scripts/dongpeng-test-baseline-cleanup.ts', 'docs/ops/dongpeng-test-baseline-cleanup-20261207.md',
  'scripts/ops/dongpeng-test-baseline-cleanup-host.sh', 'scripts/ops/dongpeng-test-baseline-schema-release.mjs',
  'scripts/ops/dongpeng-test-baseline-schema-release.test.mjs', 'scripts/ops/egg-source-permissions-inspection-receipt.mjs',
  'scripts/ops/pending-migration-backup-paths.mjs',
];

function candidate(unexpectedMigration = false) {
  return (verb, ...args) => {
    if (verb === 'show') return baseline + ' ' + 'a'.repeat(40);
    if (verb === 'rev-parse') {
      if (args[0].endsWith('^{tree}')) return 'b'.repeat(40);
      if (args[0].endsWith('.ts')) return 'bab887f94f55a8b1f9fc78c75ab54238a893fd77';
      return '84438aaba97224bc26573fdb088e0a4cddfe4cb8';
    }
    if (verb === 'diff' && args.includes('--name-status')) {
      return 'A\t' + migration + (unexpectedMigration ? '\nA\textra-migration.ts' : '');
    }
    if (verb === 'diff' && args.includes(baseline)) return files.join('\n');
    if (verb === 'diff') return '';
    assert.fail(`Unexpected git invocation: ${verb}`);
  };
}

test('source binds the recovery PR to one unchanged migration and its reviewed audit', () => {
  assert.equal(verifySource(target, candidate()).servingRevision, serving);
  assert.throws(() => verifySource(target, candidate(true)), /REVIEWED_MIGRATION_OR_AUDIT/);
});

test('ledger must contain exactly one newly applied exact migration', () => {
  const before = { legacy: [], typeorm: [{ timestamp: '1796475600000', name: 'FlockArFxPilot1796475600000' }] };
  const added = { timestamp: '1796644800000', name: 'DongpengTestBaselineInventory1796644800000' };
  assert.deepEqual(ledgerBeforeApply(before, false), before);
  assert.deepEqual(ledgerBeforeApply({ ...before, typeorm: [...before.typeorm, added] }, true), before);
  assert.throws(() => ledgerBeforeApply({ ...before, typeorm: [added, added] }, true), /LEDGER_DELTA/);
});

test('empty or referenced batch evidence cannot authorize the Dongpeng schema', () => {
  assert.throws(() => verifyFacts({ case: 'DONGPENG-TEST-BASELINE-20261207' }), /DOWNSTREAM_OR_BATCH_SET/);
  assert.throws(() => verifyFacts({ case: 'DONGPENG-TEST-BASELINE-20261207',
    inventory: Array(16).fill({}), missingBatchNos: [], downstream: { sales: 1 } }), /DOWNSTREAM_OR_BATCH_SET/);
});
