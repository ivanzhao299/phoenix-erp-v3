import assert from 'node:assert/strict';
import test from 'node:test';
import { parseInspectionReceipt } from './egg-source-permissions-inspection-receipt.mjs';
import { ledgerBeforeApply, snapshotSql, verifyCatalog, verifyPaths, verifySource } from './flock-ar-company-schema-release.mjs';

const target = 'a'.repeat(40);
const stageOneRelease = 'b'.repeat(40);
const predecessor = '42bf0cd3b27ef2a78486c0967f04f4ceb9fdc5f3';
const units = [
  '1796731200000-FlockArCurrencyPolicies',
  '1796731300000-FlockArCompanyFxControls',
  '1796731400000-FlockArRuntimeActivations',
];
const paths = units.map(unit => 'apps/api/src/database/migrations/' + unit + '.ts');
const blobs = ['dea66f7dc5aaaff1ee8eb5d2aea2dc41eea7a429',
  'f47e715b6b07f9b8c7ec4e3cf9aad62096a834bf', 'c583b4dba2676607a9e4c3cb8237e6f7ef460878'];

function fixture(companyRuntime, changes = {}) {
  const sourcePaths = companyRuntime ? paths : paths.slice(0, 1);
  const batchPaths = companyRuntime ? paths.slice(1) : sourcePaths;
  return (command, ...args) => {
    if (command === 'merge-base') return '';
    if (command === 'ls-tree') return (changes.sourcePaths ?? sourcePaths).join('\n');
    if (command === 'rev-parse') return (changes.blobs ?? blobs)[paths.indexOf(args[0].split(':')[1])];
    if (command === 'diff' && args.includes('--name-status')) {
      return (changes.batchPaths ?? batchPaths).map(path => 'A\t' + path).join('\n');
    }
    if (command === 'diff' && args.includes('--name-only')) return changes.critical ?? '';
    assert.fail('Unexpected git operation ' + command);
  };
}

test('separately pins the policy batch and the later runtime batch', () => {
  for (const companyRuntime of [false, true]) {
    const git = fixture(companyRuntime);
    const source = verifySource(target, git);
    const batch = companyRuntime ? units.slice(1) : units.slice(0, 1);
    const batchPaths = companyRuntime ? paths.slice(1) : paths.slice(0, 1);
    const baseline = companyRuntime ? stageOneRelease : predecessor;
    verifyPaths(source, baseline, batchPaths.join(' '), batch.join(' '), git);
    assert.throws(() => verifyPaths(source, baseline, batchPaths.join(' '), batch.join(' ') + ' Other', git), /MIGRATION_SET/);
    assert.throws(() => verifyPaths(source, baseline, batchPaths.join(' '), batch.join(' '),
      fixture(companyRuntime, { critical: 'unexpected config' })), /CONFIG_FLOOR_CHANGED/);
  }
  assert.throws(() => verifySource(target, fixture(true, { sourcePaths: paths.slice(0, 2) })), /SOURCE/);
  assert.throws(() => verifySource(target, fixture(false, { blobs: [blobs[1]] })), /SOURCE/);
});

test('requires exact ledger delta and the already applied policy for runtime', () => {
  const typeorm = units.map(unit => {
    const [timestamp, name] = unit.split('-');
    return { timestamp: Number(timestamp), name: name + timestamp };
  });
  const ledger = { typeorm, legacy: [{ filename: 'baseline.sql' }] };
  const first = verifySource(target, fixture(false));
  const second = verifySource(target, fixture(true));
  const firstApplied = { ...ledger, typeorm: typeorm.slice(0, 1) };
  const empty = { ...ledger, typeorm: [] };
  assert.deepEqual(ledgerBeforeApply(firstApplied, first, true), empty);
  assert.deepEqual(ledgerBeforeApply(ledger, second, true), firstApplied);
  assert.throws(() => ledgerBeforeApply(empty, second, false), /LEDGER_DELTA/);
  assert.throws(() => ledgerBeforeApply(firstApplied, first, false), /LEDGER_DELTA/);
  assert.throws(() => ledgerBeforeApply({ ...ledger, typeorm: [...typeorm, typeorm[1]] }, second, true), /LEDGER_DELTA/);
});

test('requires immutable history guards and catalog appropriate to the exact batch', () => {
  const first = verifySource(target, fixture(false));
  const second = verifySource(target, fixture(true));
  const original = { fxParents: 2, policyTable: false, policyTriggers: 0, policyFunction: false,
    policyIndex: 0, runtimeTable: false, runtimeTriggers: 0, runtimeFunction: false, fxControls: 0, fxIndex: 0 };
  const withPolicy = { ...original, policyTable: true, policyTriggers: 2, policyFunction: true, policyIndex: 3 };
  const withRuntime = { ...withPolicy, runtimeTable: true, runtimeTriggers: 3, runtimeFunction: true, fxControls: 4, fxIndex: 2 };
  verifyCatalog(original, first, false);
  verifyCatalog(withPolicy, first, true);
  verifyCatalog(withPolicy, second, false);
  verifyCatalog(withRuntime, second, true);
  assert.throws(() => verifyCatalog({ ...withPolicy, policyTriggers: 1 }, first, true), /CATALOG/);
  assert.throws(() => verifyCatalog({ ...withRuntime, fxControls: 3 }, second, true), /CATALOG/);
});

test('inspection artifacts only allow the two exact non-overlapping batches', () => {
  const digest = 'b'.repeat(64);
  const receipt = pending => ['LEDGER_SHA256=' + digest, 'SCOPED_INSPECTION_SHA256=' + digest,
    'PENDING_MIGRATION_FILES=' + pending.join(' '), 'VET_BACKUP_VOLUME=VERIFIED', 'INSPECT=COMPLETE'].join('\n');
  for (const batch of [units.slice(0, 1), units.slice(1)]) {
    assert.equal(parseInspectionReceipt(receipt(batch), target, '1-1', 'flock-ar-company-1208').target, target);
  }
  assert.throws(() => parseInspectionReceipt(receipt(units), target, '1-1', 'flock-ar-company-1208'), /PENDING_MIGRATION_FILES/);
});

test('orders FX history by each table primary key inside a read-only transaction', () => {
  const source = verifySource(target, fixture(true));
  const sql = snapshotSql(source, true);
  assert.match(sql, /^BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;/);
  assert.match(sql, /ORDER BY id\),'\[\]'\)::text\s+FROM public\.fin_flock_ar_fx_quotes/);
  assert.match(sql, /ORDER BY company_code,period_month,version\),'\[\]'\)::text\s+FROM public\.fin_flock_ar_fx_periods/);
  assert.match(sql, /ROLLBACK;$/);
});
