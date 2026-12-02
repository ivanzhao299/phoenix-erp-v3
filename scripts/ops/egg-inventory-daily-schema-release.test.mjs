import assert from 'node:assert/strict';
import test from 'node:test';
import { originalLedger, validateCatalog, verifySource } from './egg-inventory-daily-schema-release.mjs';
import { parseInspectionReceipt } from './egg-source-permissions-inspection-receipt.mjs';

const ready = { tracking: 'on', pending: false, primary: true, capture: true, tables: [], triggers: [] };
test('inspection requires active commit tracking and a clean target schema', () => {
  validateCatalog(ready, false);
  for (const changed of [{ tracking: 'off' }, { pending: true }, { primary: false }, { capture: false },
    { tables: ['egg_daily_events'] }, { triggers: ['egg_daily_committed'] }]) {
    assert.throws(() => validateCatalog({ ...ready, ...changed }, false), /EGG_DAILY_SCHEMA_HOLD/);
  }
});
test('the only allowed ledger addition is the exact new egg daily migration', () => {
  const before = { legacy: [], typeorm: [{ timestamp: '1', name: 'Baseline1' }] };
  const applied = { timestamp: '1796130000000', name: 'EggInventoryDaily1796130000000' };
  const after = { ...before, typeorm: [...before.typeorm, applied] };
  assert.deepEqual(originalLedger(after, true), before);
  assert.throws(() => originalLedger(after, false), /LEDGER_DELTA/);
  assert.throws(() => originalLedger({ ...after, typeorm: [applied, applied] }, true), /LEDGER_DELTA/);
  assert.throws(() => verifySource('main', assert.fail), /TARGET/);
});
test('receipt parser refuses an inspection that contains any other pending migration', () => {
  const lines = ['LEDGER_SHA256=' + 'a'.repeat(64), 'SCOPED_INSPECTION_SHA256=' + 'b'.repeat(64),
    'PENDING_MIGRATION_FILES=1796130000000-EggInventoryDaily', 'VET_BACKUP_VOLUME=VERIFIED', 'INSPECT=COMPLETE'];
  const parse = values => parseInspectionReceipt(values.join('\n'), 'c'.repeat(40), '1-1', 'egg-inventory-daily-1202');
  assert.equal(parse(lines).run, '1-1');
  lines[2] += ' 9999-Other';
  assert.throws(() => parse(lines), /INVALID_PENDING_MIGRATION_FILES/);
});
