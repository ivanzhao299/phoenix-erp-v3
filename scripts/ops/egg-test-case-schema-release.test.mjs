import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalDigest } from './production-maintenance-receipts.mjs';
import { originalLedger, recoveryFiles, snapshotQueries, validateCatalog, verifyRecoveryPins, verifyRecoverySource, verifySource } from './egg-test-case-schema-release.mjs';
import { parseInspectionReceipt } from './egg-source-permissions-inspection-receipt.mjs';

const beforeSecurity = { triggerDefinitions: [], functionDefinitions: [], indexDefinitions: [] };
const afterSecurity = { triggerDefinitions: [['inv_batches','vet_check_stock','O',false,false,'...'],
  ['inv_batches','vet_verify_disposition','O',true,true,'...']], functionDefinitions: [], indexDefinitions: [] };
const empty = { primary: true, serverMajor: 18, tables: [], functions: [], triggers: [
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
  primary: true, serverMajor: 18, tables, functions: [...functions].sort().map(name => ({ name, definition: '...' })),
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

test('recovery source is an exact follow-up to the original applied main source', () => {
  const env = { TARGET_SHA: 'a'.repeat(40), RECOVERY_SOURCE_SHA: 'db24111eb176319f061382859fcd0c9115f3e861',
    RECOVERY_APPLY_RUN: '47057670054-1', RECOVERY_INSPECTION_RUN: '47057476694-1',
    EXPECTED_BEFORE_LEDGER_SHA256: 'a397a80da7572bfec4c06dccdb84d34a095448811d617c91b27a9a1976a7cdb2',
    EXPECTED_VET_INSPECTION_SHA256: '06ad7d99adc660bdebbed74f6be4ccb8fa580d05b20dc2638be7e820c5c62a8d' };
  assert.equal(verifyRecoveryPins(env), true);
  assert.throws(() => verifyRecoveryPins({ ...env, RECOVERY_APPLY_RUN: '1-1' }), /RECOVERY_BINDING/);
  const target = 'a'.repeat(40), head = 'b'.repeat(40), tree = 'tree';
  const allowed = recoveryFiles;
  const git = (parent, ...args) => {
    if (args[0] === 'show' && args[3] === target) return parent + ' ' + head;
    if (args[0] === 'rev-parse' && args[1] === head + '^{tree}') return tree;
    if (args[0] === 'rev-parse' && args[1] === target + '^{tree}') return tree;
    if (args[0] === 'diff' && args[1] === '--no-renames' && args[2] === '--name-only' &&
        [env.RECOVERY_SOURCE_SHA, parent].includes(args[3])) return allowed.join('\n');
    if (args[0] === 'diff' && args[1] === '--no-renames' && args[2] === '--name-only') return '';
    if (args[0] === 'diff' && args[1] === '--no-renames' && args[2] === '--name-status') return 'A\tapps/api/src/database/migrations/1796302800000-EggTestCaseCorrection.ts';
    if (args[0] === 'rev-parse' && args[1] === target + ':apps/api/src/database/migrations/1796302800000-EggTestCaseCorrection.ts') return '7d816873aec2c8a3881477deeccf426b83d9d7ab';
    if (args[0] === 'rev-parse' && args[1] === target + ':apps/api/src/modules/wms/egg-test-case-manifest.ts') return '4c8f5caed57d50667e8dc7362055ef76daa47eb9';
    assert.fail('Unexpected git query: ' + args.join(' '));
  };
  for (const parent of [env.RECOVERY_SOURCE_SHA, '621f0bbbf24fdf1ed0e6e11b31dd20370f4eefcb']) {
    assert.equal(verifyRecoverySource(target, git.bind(null, parent)).recoveryOf, env.RECOVERY_SOURCE_SHA);
  }
  assert.throws(() => verifyRecoverySource(target, git.bind(null, 'c'.repeat(40))), /RECOVERY_EXACT_MAIN_MERGE/);
});

test('the hosted recovery shell exports old OCI proof without reassigning its readonly source', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/controlled-pending-migration-apply.yml', import.meta.url), 'utf8');
  const step = workflow.split('      - name: Verify original egg test case candidate for receipt recovery\n')[1]
    .split('      - name: ')[0].split('        run: |\n')[1].trimEnd().split('\n').map(line => line.slice(10)).join('\n');
  const directory = mkdtempSync(join(tmpdir(), 'egg-case-recovery-shell-'));
  try {
    const gitHubEnv = join(directory, 'github-env');
    const candidate = { target: 'db24111eb176319f061382859fcd0c9115f3e861', images: {
      api: 'ghcr.io/ivanzhao299/phoenix-erp-v3/api@sha256:' + 'a'.repeat(64),
    } };
    const standIns = `
      node() {
        if [ "$1" = scripts/ops/vet-1124-ci.mjs ]; then
          test "$TARGET_SHA" = "$CANDIDATE_SHA" || return 2
          case "$2" in
            hosted-log-reader) printf '%s\\n' "$CANDIDATE_JSON" ;;
            inventory) test "$VET_IMAGE_ID" = sha256:local-image ;;
            *) return 3 ;;
          esac
          return
        fi
        command node "$@"
      }
      docker() {
        case "$1" in
          login|pull) return 0 ;;
          image) if [[ "$5" == *revision* ]]; then printf '%s\\n' "$CANDIDATE_SHA"; else printf '%s\\n' sha256:local-image; fi ;;
          *) return 4 ;;
        esac
      }
    `;
    const result = spawnSync('bash', ['-c', standIns + '\n' + step], {
      cwd: new URL('../../', import.meta.url), encoding: 'utf8',
      env: { PATH: process.env.PATH, GH_TOKEN: 'local-test', GITHUB_ACTOR: 'local-test', GITHUB_ENV: gitHubEnv,
        CANDIDATE_SHA: candidate.target, CANDIDATE_JSON: JSON.stringify(candidate) },
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.deepEqual(readFileSync(gitHubEnv, 'utf8').trimEnd().split('\n'), [
      'RECOVERY_VET_API_IMAGE=' + candidate.images.api,
      'RECOVERY_VET_CI_SHA256=' + canonicalDigest(candidate),
      'RECOVERY_SOURCE_SHA=' + candidate.target,
    ]);
  } finally {
    rmSync(directory, { recursive: true });
  }
});

test('inspection receipt accepts only the single test-case migration scope', () => {
  const lines = ['LEDGER_SHA256=' + 'a'.repeat(64), 'SCOPED_INSPECTION_SHA256=' + 'b'.repeat(64),
    'PENDING_MIGRATION_FILES=1796302800000-EggTestCaseCorrection', 'VET_BACKUP_VOLUME=VERIFIED', 'INSPECT=COMPLETE'];
  const parse = values => parseInspectionReceipt(values.join('\n'), 'c'.repeat(40), '1-1', 'egg-test-case-1203');
  assert.equal(parse(lines).run, '1-1');
  lines[2] += ' 9999-Other';
  assert.throws(() => parse(lines), /INVALID_PENDING_MIGRATION_FILES/);
});
