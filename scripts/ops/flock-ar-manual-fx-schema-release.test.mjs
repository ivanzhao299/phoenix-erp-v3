import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { migration, migrationBlob, unit, verifySource, verifyPaths, ledgerBeforeApply, snapshotSql, verifyCatalog, verifySnapshotRows } from './flock-ar-manual-fx-schema-release.mjs';

test('pins the single manual FX range migration source', () => {
  assert.equal(unit, '1796821200000-FlockArManualFxRanges');
  assert.equal(migration, 'apps/api/src/database/migrations/1796821200000-FlockArManualFxRanges.ts');
  assert.match(migrationBlob, /^[a-f0-9]{40}$/);
});

test('source and pending-set verification bind only the reviewed migration blob', () => {
  const target = 'a'.repeat(40), baseline = 'b'.repeat(40);
  const content = 'CREATE TABLE fin_flock_ar_fx_range_events; CREATE TABLE fin_flock_ar_fx_day_decisions; CREATE VIEW fin_flock_ar_fx_production_daily_quotes;';
  const git = (...args) => {
    if (args[0] === 'ls-tree') return migration;
    if (args[0] === 'rev-parse') return migrationBlob;
    if (args[0] === 'show') return content;
    if (args[0] === 'merge-base') return '';
    if (args[0] === 'diff' && args[1] === '--no-renames' && args[2] === '--name-status') return `A\t${migration}`;
    if (args[0] === 'diff') return '';
    throw new Error('unexpected git command');
  };
  const source = verifySource(target, git);
  verifyPaths(source, baseline, `${migration} `, ` ${unit} `, git);
  assert.throws(() => verifyPaths(source, baseline, `${migration} other.ts`, unit, git), /FLOCK_AR_MANUAL_FX_HOLD=MIGRATION_SET/);
  assert.throws(() => verifySource(target, (...args) => args[0] === 'ls-tree' ? migration : '0'.repeat(40)), /FLOCK_AR_MANUAL_FX_HOLD=MIGRATION_SOURCE/);
});

test('only permits an absent migration before apply and one exact ledger row after apply', () => {
  const before = { typeorm: [{ timestamp: '100', name: 'Unrelated100' }], legacy: [] };
  assert.deepEqual(ledgerBeforeApply(before, false), before);
  assert.throws(() => ledgerBeforeApply({ ...before, typeorm: [...before.typeorm,
    { timestamp: String(unit.slice(0, 13)), name: 'FlockArManualFxRanges1796821200000' }] }, false), /FLOCK_AR_MANUAL_FX_HOLD=LEDGER_DELTA/);
  const after = { typeorm: [...before.typeorm, { timestamp: '1796821200000', name: 'FlockArManualFxRanges1796821200000' }], legacy: [] };
  assert.deepEqual(ledgerBeforeApply(after, true), before);
  assert.throws(() => ledgerBeforeApply({ ...after, typeorm: [...after.typeorm, after.typeorm[1]] }, true), /FLOCK_AR_MANUAL_FX_HOLD=LEDGER_DELTA/);
});

test('read-only snapshot retains old history, rejects any new range events and compares effective view with legacy result', () => {
  assert.match(snapshotSql(false), /BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY/);
  assert.match(snapshotSql(true), /NOT EXISTS \(SELECT 1 FROM public\.fin_flock_ar_fx_range_events\)/);
  assert.match(snapshotSql(true), /fin_flock_ar_fx_production_daily_quotes/);
  assert.match(snapshotSql(true), /legacy_latest/);
  verifyCatalog({ legacyFxTables: 3, policyRuntimeTables: 2, rangeTables: 0, productionView: 0, guardFunctions: 0, guardTriggers: 0, guardIndexes: 0, rangeKeyUnique: 0 }, false);
  verifyCatalog({ legacyFxTables: 3, policyRuntimeTables: 2, rangeTables: 2, productionView: 1, guardFunctions: 3, guardTriggers: 6, guardIndexes: 3, rangeKeyUnique: 1 }, true);
  assert.throws(() => verifyCatalog({ legacyFxTables: 3, policyRuntimeTables: 2, rangeTables: 2, productionView: 0, guardFunctions: 3, guardTriggers: 6, guardIndexes: 3, rangeKeyUnique: 1 }, true), /FLOCK_AR_MANUAL_FX_HOLD=CATALOG/);
  const rows = ['{}','{"legacyFxTables":3}','[]','[]','[]','[]','[]','t','[{"rate_date":"2026-12-08"}]','[{"rate_date":"2026-12-08"}]'];
  assert.equal(verifySnapshotRows(rows, true).view.length, 64);
  assert.throws(() => verifySnapshotRows([...rows.slice(0,9),'[]'], true), /FLOCK_AR_MANUAL_FX_HOLD=PRODUCTION_VIEW_MISMATCH/);
  assert.throws(() => verifySnapshotRows([...rows.slice(0,7),'f',...rows.slice(8)], true), /FLOCK_AR_MANUAL_FX_HOLD=SNAPSHOT/);
});

test('release wiring is isolated from the ordinary path and uses physical backup and inspection receipts', () => {
  const workflow = fs.readFileSync(new URL('../../.github/workflows/controlled-pending-migration-apply.yml', import.meta.url), 'utf8');
  const backups = fs.readFileSync(new URL('./pending-migration-backup-paths.mjs', import.meta.url), 'utf8');
  const receipts = fs.readFileSync(new URL('./egg-source-permissions-inspection-receipt.mjs', import.meta.url), 'utf8');
  const inventory = fs.readFileSync(new URL('../ci/typeorm-ledger-rehearsal-inventory.mjs', import.meta.url), 'utf8');
  assert.match(workflow, /flock-ar-manual-fx-1209/);
  assert.match(workflow, /APPLY-FLOCK-AR-MANUAL-FX-20261209/);
  assert.match(workflow, /flock-ar-manual-fx-schema-release\.mjs/);
  assert.match(backups, /const physicalScopes=\[[^\n]*'flock-ar-manual-fx-1209'/);
  assert.match(backups, /const inspectionScopes=\[[^\n]*'flock-ar-manual-fx-1209'/);
  assert.match(receipts, /'flock-ar-manual-fx-1209': \/\^1796821200000-FlockArManualFxRanges\$/);
  assert.match(inventory, /FlockArManualFxRanges1796821200000/);
  assert.match(workflow, /\|\| \[ "\$AUDIT_SCOPE" = flock-ar-manual-fx-1209 \]/);
});
