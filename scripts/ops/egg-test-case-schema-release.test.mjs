import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalDigest } from './production-maintenance-receipts.mjs';
import { originalLedger, snapshotQueries, validateCatalog, verifySource } from './egg-test-case-schema-release.mjs';
import { parseInspectionReceipt } from './egg-source-permissions-inspection-receipt.mjs';

const beforeSecurity = { triggerDefinitions: [], functionDefinitions: [], indexDefinitions: [] };
const afterSecurity = { triggerDefinitions: [['inv_batches','vet_check_stock','O',false,false,'...'],
  ['inv_batches','vet_verify_disposition','O',true,true,'...']], functionDefinitions: [], indexDefinitions: [] };
const empty = { primary: true, tables: [], functions: [], triggers: [
  { name: 'vet_check_stock', table: 'inv_batches', enabled: 'O', definition: '...', function_definition: '...' },
  { name: 'vet_verify_disposition', table: 'inv_batches', enabled: 'O', definition: '...', function_definition: '...' },
], indexes: [], dict: [], debits: null, tableDefinition: null, security: beforeSecurity };
const tables = ['wms_egg_test_case_debits'];
const functions = ['wms_egg_test_case_reject_unbound_ledger', 'wms_egg_test_case_accept_receipt',
  'wms_egg_test_case_immutable', 'wms_egg_test_case_ledger_matches', 'wms_egg_test_case_outbound_cancelled',
  'wms_egg_test_case_outbound_immutable', 'wms_egg_test_case_receipt_matches', 'wms_egg_test_case_stock_matches',
  'wms_egg_test_case_verify_debit'];
const triggers = ['aa_wms_egg_test_case_reject_unbound_ledger', 'vet_check_stock', 'vet_verify_disposition',
  'wms_egg_test_case_accept_receipt', 'wms_egg_test_case_audit_immutable', 'wms_egg_test_case_debits_immutable',
  'wms_egg_test_case_ledger_immutable', 'wms_egg_test_case_outbound_immutable', 'wms_egg_test_case_verify_debit'];
const applied = {
  primary: true, tables, functions: [...functions].sort().map(name => ({ name, definition: '...' })),
  triggers: [...triggers].sort().map(name => ({ name,
    table: name === 'vet_check_stock' || name === 'vet_verify_disposition' ? 'inv_batches' :
      name === 'aa_wms_egg_test_case_reject_unbound_ledger' || name === 'wms_egg_test_case_ledger_immutable' ? 'inv_ledger' :
        name === 'wms_egg_test_case_audit_immutable' ? 'sys_audit_log' :
          name === 'wms_egg_test_case_outbound_immutable' ? 'wms_outbound' : 'wms_egg_test_case_debits',
    enabled: 'O', definition: '...', function_definition: '...' })),
  indexes: [{ name: 'wms_egg_test_case_debits_pkey', definition: '...' }, { name: 'wms_egg_test_case_ledger_batch_unique', definition: '...' }],
  dict: [{ dict_type: 'INV_LEDGER_CHANGE_TYPE', dict_code: 'TEST_INVENTORY_CORRECTION',
    dict_label_zh: '测试库存专项更正', dict_label_en: 'Test inventory correction',
    dict_value: 'TEST_INVENTORY_CORRECTION', sort_no: 176, status: 'ACTIVE' }], debits: 0,
  tableDefinition: { columns: [['batch_no','text',true,null]], constraints: [['batch_no_pkey','p','PRIMARY KEY (batch_no)']] },
  security: afterSecurity,
};

test('schema inspection accepts only the absent baseline or exact empty correction schema', () => {
  validateCatalog(empty, false, canonicalDigest(beforeSecurity));
  const tableSha = canonicalDigest(applied.tableDefinition);
  validateCatalog(applied, true, canonicalDigest(afterSecurity), tableSha);
  const alteredDefinition = structuredClone(applied);
  alteredDefinition.security.triggerDefinitions[0][5] = 'different definition, same trigger identity';
  assert.throws(() => validateCatalog(alteredDefinition, true, canonicalDigest(afterSecurity), tableSha), /CASE_SCHEMA_SECURITY_DEFINITION/);
  const alteredTable = structuredClone(applied);
  alteredTable.tableDefinition.constraints[0][2] = 'CHECK (true)';
  assert.throws(() => validateCatalog(alteredTable, true, canonicalDigest(afterSecurity), tableSha), /CASE_TABLE_DEFINITION/);
  for (const changed of [
    { primary: false }, { tables }, { ...applied, debits: 1 }, { ...applied, functions: functions.slice(1) },
    { ...applied, triggers: triggers.slice(1) }, { ...applied, indexes: ['wms_egg_test_case_debits_pkey'] },
    { ...applied, dict: [] }, { ...applied, dict: [{ ...applied.dict[0], dict_label_zh: 'changed' }] },
  ]) assert.throws(() => validateCatalog(changed, true, canonicalDigest(afterSecurity), tableSha), /EGG_TEST_CASE_SCHEMA_HOLD/);
});

test('baseline query cannot parse a reference to the not-yet-created debit table', () => {
  const before = snapshotQueries(false).join('\n');
  const after = snapshotQueries(true).join('\n');
  assert.doesNotMatch(before, /FROM wms_egg_test_case_debits/);
  assert.match(after, /FROM wms_egg_test_case_debits/);
  assert.match(before, /ORDER BY a\.log_id/);
});

test('the migration ledger may gain only the exact schema migration', () => {
  const before = { legacy: [], typeorm: [{ timestamp: '1', name: 'Baseline1' }] };
  const migration = { timestamp: '1796302800000', name: 'EggTestCaseCorrection1796302800000' };
  assert.deepEqual(originalLedger(before, false), before);
  assert.deepEqual(originalLedger({ ...before, typeorm: [...before.typeorm, migration] }, true), before);
  assert.throws(() => originalLedger({ ...before, typeorm: [...before.typeorm, migration] }, false), /LEDGER_DELTA/);
  assert.throws(() => originalLedger({ ...before, typeorm: [migration, migration] }, true), /LEDGER_DELTA/);
  assert.throws(() => verifySource('main', assert.fail), /EGG_TEST_CASE_SCHEMA_HOLD=TARGET/);
});

test('inspection receipt accepts only the single test-case migration scope', () => {
  const lines = ['LEDGER_SHA256=' + 'a'.repeat(64), 'SCOPED_INSPECTION_SHA256=' + 'b'.repeat(64),
    'PENDING_MIGRATION_FILES=1796302800000-EggTestCaseCorrection', 'VET_BACKUP_VOLUME=VERIFIED', 'INSPECT=COMPLETE'];
  const parse = values => parseInspectionReceipt(values.join('\n'), 'c'.repeat(40), '1-1', 'egg-test-case-1203');
  assert.equal(parse(lines).run, '1-1');
  lines[2] += ' 9999-Other';
  assert.throws(() => parse(lines), /INVALID_PENDING_MIGRATION_FILES/);
});
