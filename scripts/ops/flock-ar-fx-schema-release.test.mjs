import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ledgerBeforeApply, unit, verifyCatalog, verifySource } from './flock-ar-fx-schema-release.mjs';
import { parseInspectionReceipt } from './egg-source-permissions-inspection-receipt.mjs';

const target = 'a'.repeat(40);
const baseline = 'b'.repeat(40);
const head = 'c'.repeat(40);
const path = 'apps/api/src/database/migrations/' + unit + '.ts';
const reviewed = [
  '.github/workflows/controlled-pending-migration-apply.yml',
  path,
  'apps/api/src/modules/finance-v2/entities/fin-ar-invoice.entity.ts',
  'apps/api/src/modules/finance-v2/entities/fin-ar-receipt.entity.ts',
  'apps/api/src/modules/finance-v2/services/flock-delivery-receipts.pg.spec.ts',
  'scripts/ci/typeorm-ledger-rehearsal-inventory.mjs',
  'scripts/ops/egg-source-permissions-inspection-receipt.mjs',
  'scripts/ops/pending-migration-backup-paths.mjs',
  'scripts/ops/flock-ar-fx-schema-release.mjs',
  'scripts/ops/flock-ar-fx-schema-release.test.mjs',
];
const migrationBlob = '43033780b2b8fec687a01b33126fc9a249dbd677';

function gitFixture({ diff = reviewed, blob = migrationBlob, parents = baseline + ' ' + head } = {}) {
  return (command, ...args) => {
    if (command === 'show') return parents;
    if (command === 'merge-base') return '';
    if (command === 'rev-parse') return args[0].endsWith('^{tree}') ? 'tree' : blob;
    if (command === 'diff' && args.length === 4) return diff.join('\n');
    if (command === 'diff' && args.includes('--name-status')) return 'A\t' + path;
    if (command === 'diff' && args.includes('--name-only')) return '';
    throw new Error('Unrecognized fixture git command ' + [command, ...args].join(' '));
  };
}

test('binds the reviewed additive pilot schema to exactly one merged code baseline', () => {
  assert.deepEqual(verifySource(target, gitFixture()), { target, baseline, migration: path, migrationBlob });
  assert.throws(() => verifySource(target, gitFixture({ diff: [...reviewed, 'other'] })), /REVIEWED_BATCH_CHANGED/);
  assert.throws(() => verifySource(target, gitFixture({ blob: '0'.repeat(40) })), /MIGRATION_SET/);
  assert.throws(() => verifySource(target, gitFixture({ parents: baseline })), /EXACT_MAIN_MERGE/);
});

test('requires the exact before and after catalog and ledger delta', () => {
  const before = { typeorm: [{ timestamp: 1796302800000, name: 'EggTestCaseCorrection1796302800000' }], legacy: [] };
  const candidate = { timestamp: 1796475600000, name: 'FlockArFxPilot1796475600000' };
  const after = { ...before, typeorm: [...before.typeorm, candidate] };
  assert.deepEqual(ledgerBeforeApply(before, false), before);
  assert.deepEqual(ledgerBeforeApply(after, true), before);
  assert.throws(() => ledgerBeforeApply(after, false), /LEDGER_DELTA/);
  assert.throws(() => ledgerBeforeApply({ ...before, typeorm: [...after.typeorm, candidate] }, true), /LEDGER_DELTA/);
  const original = { parentIds: 5, fxTables: 0, fxColumns: 0, fxForeignKeys: 0, immutableTriggers: 0, eventIndex: false };
  const applied = { parentIds: 5, fxTables: 3, fxColumns: 2, fxForeignKeys: 9, immutableTriggers: 3, eventIndex: true };
  assert.doesNotThrow(() => verifyCatalog(original, false));
  assert.doesNotThrow(() => verifyCatalog(applied, true));
  assert.throws(() => verifyCatalog({ ...applied, immutableTriggers: 2 }, true), /CATALOG/);
});

test('accepts the issue-scoped inspect receipt and rejects another pending unit', () => {
  const ledgerSha256 = 'd'.repeat(64);
  const scopedInspectionSha256 = 'e'.repeat(64);
  const lines = [
    'PENDING_MIGRATION_FILES=' + unit,
    'LEDGER_SHA256=' + ledgerSha256,
    'SCOPED_INSPECTION_SHA256=' + scopedInspectionSha256,
    'VET_BACKUP_VOLUME=VERIFIED',
    'INSPECT=COMPLETE',
  ].join('\n');
  assert.deepEqual(parseInspectionReceipt(lines, target, '17-1', 'flock-ar-fx-1205'),
    { target, run: '17-1', ledgerSha256, scopedInspectionSha256 });
  assert.throws(() => parseInspectionReceipt(lines.replace(unit, unit + ' AnotherUnit'), target, '17-1', 'flock-ar-fx-1205'));
});

test('uses an inspection-bound physical backup and the final ledger check for the pilot', () => {
  const backups = readFileSync(new URL('./pending-migration-backup-paths.mjs', import.meta.url), 'utf8');
  assert.match(backups, /const physicalScopes=[^\n]+flock-ar-fx-1205/);
  assert.match(backups, /const inspectionScopes=[^\n]+flock-ar-fx-1205/);
  const workflow = readFileSync(new URL('../../.github/workflows/controlled-pending-migration-apply.yml', import.meta.url), 'utf8');
  assert.match(workflow, /flock-ar-fx-1205[^\n]+then\n\s+proof_ledger=/);
  assert.match(workflow, /flock-ar-fx-1205[^\n]+APPLY-FLOCK-AR-FX-20261205/);
});
