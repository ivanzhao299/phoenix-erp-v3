import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { auditSql } from './audit-daily-egg-inbound.mjs';
import { LEDGER_SQL, digest } from './chanjet-admission-schema-receipt.mjs';
import { captureRuntime, executionEnv } from './capture-production-runtime.mjs';
import { CONTRACT, MIGRATION_PATHS } from './production-config-guard.mjs';
import { canonicalDigest } from './production-maintenance-receipts.mjs';
import { losslessJsonFacts } from './production-lossless-json.mjs';

const baseline = '4e4212f6fa87836cfe0e246b0423974120286379';
const feature = '7b6ea987efd141beb441e83e0b19e47cb55c17bb';
const appliedSource = 'db24111eb176319f061382859fcd0c9115f3e861';
const firstRecoverySource = '621f0bbbf24fdf1ed0e6e11b31dd20370f4eefcb';
const recoveryApplyRun = '47057670054-1';
const recoveryInspectionRun = '47057476694-1';
const recoveryBeforeLedger = 'a397a80da7572bfec4c06dccdb84d34a095448811d617c91b27a9a1976a7cdb2';
const recoveryInspectionSha = '06ad7d99adc660bdebbed74f6be4ccb8fa580d05b20dc2638be7e820c5c62a8d';
const timestamp = 1796302800000;
const name = 'EggTestCaseCorrection';
export const unit = timestamp + '-' + name;
const migration = 'apps/api/src/database/migrations/' + unit + '.ts';
const migrationBlob = '7d816873aec2c8a3881477deeccf426b83d9d7ab';
const manifest = 'apps/api/src/modules/wms/egg-test-case-manifest.ts';
const manifestBlob = '4c8f5caed57d50667e8dc7362055ef76daa47eb9';
const releaseFiles = [
  '.github/workflows/controlled-pending-migration-apply.yml',
  '.github/workflows/egg-test-case-correction.yml',
  'scripts/ops/egg-test-case-schema-release.mjs',
  'scripts/ops/egg-test-case-schema-release.test.mjs',
  'scripts/ops/egg-source-permissions-inspection-receipt.mjs',
  'scripts/ops/pending-migration-backup-paths.mjs',
].sort();
const sha = /^[a-f0-9]{40}$/;
const hash = /^[a-f0-9]{64}$/;
const hold = reason => { throw new Error('EGG_TEST_CASE_SCHEMA_HOLD=' + reason); };

export function verifySource(target, git) {
  if (!sha.test(target ?? '')) hold('TARGET');
  const [parent, head, ...extra] = git('show', '-s', '--format=%P', target).split(' ');
  if (parent !== feature || !sha.test(head ?? '') || extra.length ||
      git('rev-parse', head + '^{tree}') !== git('rev-parse', target + '^{tree}')) hold('EXACT_MAIN_MERGE');
  const changed = git('diff', '--no-renames', '--name-only', feature, target).split('\n').sort();
  if (canonicalDigest(changed) !== canonicalDigest(releaseFiles)) hold('RELEASE_SCOPE');
  if (git('diff', '--no-renames', '--name-only', baseline, target, '--', ...CONTRACT.criticalFiles)) hold('PROTECTED_SOURCE');
  if (git('diff', '--no-renames', '--name-status', baseline, target, '--', ...MIGRATION_PATHS) !== 'A\t' + migration ||
      git('rev-parse', target + ':' + migration) !== migrationBlob) hold('MIGRATION_SET');
  if (git('rev-parse', target + ':' + manifest) !== manifestBlob) hold('CASE_MANIFEST');
  return { target, baseline, migrations: [{ path: migration, blob: migrationBlob }] };
}

export const recoveryFiles = ['.github/workflows/controlled-pending-migration-apply.yml',
  'scripts/ops/egg-test-case-schema-release.mjs', 'scripts/ops/egg-test-case-schema-release.test.mjs'].sort();
export function verifyRecoverySource(target, git) {
  if (!sha.test(target ?? '')) hold('RECOVERY_TARGET');
  const [parent, head, ...extra] = git('show', '-s', '--format=%P', target).split(' ');
  if (![appliedSource, firstRecoverySource].includes(parent) || !sha.test(head ?? '') || extra.length ||
      git('rev-parse', head + '^{tree}') !== git('rev-parse', target + '^{tree}')) hold('RECOVERY_EXACT_MAIN_MERGE');
  const changed = git('diff', '--no-renames', '--name-only', appliedSource, target).split('\n').sort();
  if (canonicalDigest(changed) !== canonicalDigest(recoveryFiles)) hold('RECOVERY_RELEASE_SCOPE');
  if (parent === firstRecoverySource && canonicalDigest(git('diff', '--no-renames', '--name-only', parent, target).split('\n').sort()) !==
      canonicalDigest(recoveryFiles)) hold('RECOVERY_FOLLOW_UP_SCOPE');
  if (git('diff', '--no-renames', '--name-only', baseline, target, '--', ...CONTRACT.criticalFiles)) hold('PROTECTED_SOURCE');
  if (git('diff', '--no-renames', '--name-status', baseline, target, '--', ...MIGRATION_PATHS) !== 'A\t' + migration ||
      git('rev-parse', target + ':' + migration) !== migrationBlob || git('rev-parse', target + ':' + manifest) !== manifestBlob) hold('MIGRATION_SET');
  return { target, baseline, migrations: [{ path: migration, blob: migrationBlob }], recoveryOf: appliedSource };
}

export function originalLedger(ledger, applied) {
  if (!Array.isArray(ledger?.legacy) || !Array.isArray(ledger?.typeorm)) hold('LEDGER');
  const matches = ledger.typeorm.filter(row => String(row.timestamp) === String(timestamp) || row.name === name + timestamp);
  if (!applied && matches.length === 0) return ledger;
  if (!applied || matches.length !== 1 || String(matches[0].timestamp) !== String(timestamp) || matches[0].name !== name + timestamp) hold('LEDGER_DELTA');
  return { ...ledger, typeorm: ledger.typeorm.filter(row => row !== matches[0]) };
}

const tables = ['wms_egg_test_case_debits'];
const functions = ['wms_egg_test_case_reject_unbound_ledger', 'wms_egg_test_case_accept_receipt',
  'wms_egg_test_case_immutable', 'wms_egg_test_case_ledger_matches', 'wms_egg_test_case_outbound_cancelled',
  'wms_egg_test_case_outbound_immutable', 'wms_egg_test_case_receipt_matches', 'wms_egg_test_case_stock_matches',
  'wms_egg_test_case_verify_debit'];
const caseTriggers = ['aa_wms_egg_test_case_reject_unbound_ledger',
  'wms_egg_test_case_accept_receipt', 'wms_egg_test_case_audit_immutable', 'wms_egg_test_case_debits_immutable',
  'wms_egg_test_case_ledger_immutable', 'wms_egg_test_case_outbound_immutable', 'wms_egg_test_case_verify_debit'];
const baseTriggers = ['vet_check_stock', 'vet_verify_disposition'];
const indexes = ['wms_egg_test_case_debits_pkey', 'wms_egg_test_case_ledger_batch_unique'];
const securitySchemaBefore = '1f94f1d640e332979a519ed5f53a9784a3d480a8c9bfc537cb83c6a560b64025';
const securitySchemaAfter = 'f01ba57ad9202dc87fb8510b74e9eccb81ff9bf7df953faaf647b87d4f5260f7';
const debitTableSchemaAfter = '5f898bb91c63d15d07e3c5254001c34e8a529db79d0cab17b6e7861d5676b16a';
const debitTableSchemaByMajor = {
  16: 'bdfb6004a4105a8710854d6df67471305f824071ac248b99d3147f6b76619dc4',
  18: debitTableSchemaAfter,
};
const sqlList = values => values.map(value => "'" + value + "'").join(',');
export function catalogSql(applied) { return `SELECT jsonb_build_object(
  'primary', NOT pg_is_in_recovery(),
  'serverMajor', current_setting('server_version_num')::integer / 10000,
  'tables', coalesce((SELECT jsonb_agg(relname ORDER BY relname) FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind IN ('r','p') AND relname IN (${sqlList(tables)})), '[]'::jsonb),
  'functions', coalesce((SELECT jsonb_agg(jsonb_build_object('name',p.proname,'definition',pg_get_functiondef(p.oid)) ORDER BY p.proname,pg_get_function_identity_arguments(p.oid)) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname IN (${sqlList(functions)})), '[]'::jsonb),
  'triggers', coalesce((SELECT jsonb_agg(jsonb_build_object('name',t.tgname,'table',c.relname,'enabled',t.tgenabled,
    'constraint',t.tgconstraint<>0,'deferrable',t.tgdeferrable,'initially_deferred',t.tginitdeferred,
    'definition',pg_get_triggerdef(t.oid),'function',p.proname,'function_definition',pg_get_functiondef(p.oid)) ORDER BY t.tgname)
    FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_proc p ON p.oid=t.tgfoid
    WHERE c.relnamespace='public'::regnamespace AND NOT t.tgisinternal AND t.tgname IN (${sqlList([...caseTriggers, ...baseTriggers])})), '[]'::jsonb),
  'indexes', coalesce((SELECT jsonb_agg(jsonb_build_object('name',i.relname,'definition',pg_get_indexdef(i.oid)) ORDER BY i.relname)
    FROM pg_class i WHERE i.relnamespace='public'::regnamespace AND i.relkind='i' AND i.relname IN (${sqlList(indexes)})), '[]'::jsonb),
  'security', jsonb_build_object(
    'triggerDefinitions', COALESCE((SELECT jsonb_agg(jsonb_build_array(c.relname,t.tgname,t.tgenabled,t.tgdeferrable,t.tginitdeferred,pg_get_triggerdef(t.oid,false)) ORDER BY c.relname,t.tgname)
      FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE c.relnamespace='public'::regnamespace AND NOT t.tgisinternal
        AND (starts_with(t.tgname,'wms_egg_test_case_') OR t.tgname IN ('vet_check_stock','vet_verify_disposition','aa_wms_egg_test_case_reject_unbound_ledger'))), '[]'::jsonb),
    'functionDefinitions', COALESCE((SELECT jsonb_agg(jsonb_build_array(p.proname,pg_get_function_identity_arguments(p.oid),pg_get_functiondef(p.oid)) ORDER BY p.proname,pg_get_function_identity_arguments(p.oid))
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND starts_with(p.proname,'wms_egg_test_case_')), '[]'::jsonb),
    'indexDefinitions', COALESCE((SELECT jsonb_agg(jsonb_build_array(c.relname,pg_get_indexdef(c.oid,0,false)) ORDER BY c.relname)
      FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind='i' AND c.relname IN ('wms_egg_test_case_debits_pkey','wms_egg_test_case_ledger_batch_unique')), '[]'::jsonb)
  ),
  'tableDefinition', coalesce((SELECT jsonb_build_object('columns',(SELECT jsonb_agg(jsonb_build_array(a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull,pg_get_expr(d.adbin,d.adrelid)) ORDER BY a.attnum) FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped),
    'constraints',(SELECT jsonb_agg(jsonb_build_array(conname,contype,pg_get_constraintdef(oid)) ORDER BY conname) FROM pg_constraint WHERE conrelid=c.oid))
    FROM pg_class c WHERE c.oid=to_regclass('public.wms_egg_test_case_debits')), 'null'::jsonb),
  'dict', coalesce((SELECT jsonb_agg(jsonb_build_object('dict_type',d.dict_type,'dict_code',d.dict_code,'dict_label_zh',d.dict_label_zh,'dict_label_en',d.dict_label_en,'dict_value',d.dict_value,'sort_no',d.sort_no,'status',d.status) ORDER BY d.dict_code) FROM sys_dict d WHERE d.dict_type='INV_LEDGER_CHANGE_TYPE' AND d.dict_code='TEST_INVENTORY_CORRECTION'), '[]'::jsonb),
  'debits', ${applied ? '(SELECT count(*) FROM wms_egg_test_case_debits)' : 'NULL'}
)::text;`; }

export function validateCatalog(row, applied, expectedSecuritySha256 = applied ? securitySchemaAfter : securitySchemaBefore,
  expectedTableSha256 = applied ? debitTableSchemaByMajor[row?.serverMajor] : canonicalDigest(null)) {
  if (row?.primary !== true) hold('DATABASE_NOT_PRIMARY');
  if (![16,18].includes(row.serverMajor)) hold('DATABASE_VERSION_UNSUPPORTED');
  if (!row.security || !Array.isArray(row.security.triggerDefinitions) || !Array.isArray(row.security.functionDefinitions) ||
      !Array.isArray(row.security.indexDefinitions)) hold('CASE_SCHEMA_SECURITY_DEFINITION');
  if (!hash.test(expectedSecuritySha256) || canonicalDigest(row.security) !== expectedSecuritySha256) hold('CASE_SCHEMA_SECURITY_DEFINITION');
  if (!Array.isArray(row.tables) || !Array.isArray(row.functions) || !row.functions.every(item => typeof item?.name === 'string') ||
      !Array.isArray(row.triggers) || !row.triggers.every(item => typeof item?.name === 'string') ||
      !Array.isArray(row.indexes) || !row.indexes.every(item => typeof item?.name === 'string')) hold('PARTIAL_CASE_SCHEMA');
  const functionNames = (row.functions ?? []).map(item => item.name);
  const expectedFunctionNames = applied ? [...functions].sort() : [];
  if (canonicalDigest(row.tables) !== canonicalDigest(applied ? tables : []) ||
      canonicalDigest(functionNames) !== canonicalDigest(expectedFunctionNames) ||
      canonicalDigest((row.indexes ?? []).map(item => item.name)) !== canonicalDigest(applied ? [...indexes].sort() : [])) hold('PARTIAL_CASE_SCHEMA');
  const expectedTriggerTables = new Map([
    ['vet_check_stock','inv_batches'], ['vet_verify_disposition','inv_batches'],
    ['aa_wms_egg_test_case_reject_unbound_ledger','inv_ledger'], ['wms_egg_test_case_accept_receipt','wms_egg_test_case_debits'],
    ['wms_egg_test_case_audit_immutable','sys_audit_log'], ['wms_egg_test_case_debits_immutable','wms_egg_test_case_debits'],
    ['wms_egg_test_case_ledger_immutable','inv_ledger'], ['wms_egg_test_case_outbound_immutable','wms_outbound'],
    ['wms_egg_test_case_verify_debit','wms_egg_test_case_debits'],
  ]);
  const expectedTriggerNames = applied ? [...baseTriggers, ...caseTriggers].sort() : [...baseTriggers].sort();
  const actualTriggerNames = (row.triggers ?? []).map(item => item.name);
  if (canonicalDigest(actualTriggerNames) !== canonicalDigest(expectedTriggerNames) ||
      (row.triggers ?? []).some(item => item.enabled !== 'O' || expectedTriggerTables.get(item.name) !== item.table || !item.definition || !item.function_definition)) hold('CASE_TRIGGER_ATTACHMENT');
  if (!hash.test(expectedTableSha256) || canonicalDigest(row.tableDefinition) !== expectedTableSha256) hold('CASE_TABLE_DEFINITION');
  if (applied && (!row.tableDefinition || !(row.tableDefinition.columns?.length > 0) || !(row.tableDefinition.constraints?.length > 0))) hold('CASE_TABLE_DEFINITION');
  const expectedDict = applied ? [{ dict_type: 'INV_LEDGER_CHANGE_TYPE', dict_code: 'TEST_INVENTORY_CORRECTION', dict_label_zh: '测试库存专项更正',
    dict_label_en: 'Test inventory correction', dict_value: 'TEST_INVENTORY_CORRECTION', sort_no: 176, status: 'ACTIVE' }] : [];
  if (canonicalDigest(row.dict) !== canonicalDigest(expectedDict)) hold('CASE_DICTIONARY');
  if (row.debits !== (applied ? 0 : null)) hold('CASE_DEBITS_NOT_EMPTY');
}

const batchNos = ['EGG-20261008-00001','EGG-20261008-00002','EGG-20261008-00003','EGG-20261008-00004','EGG-20261008-00005',
  'EGG-20261008-00006','EGG-20261008-00007','EGG-20261008-00008','EGG-20261008-00009','EGG-20261009-00001',
  'EGG-20261026-00001','EGG-20261029-00001','EGG-20261029-00002','EGG-20261104-00001','EGG-20261104-00002',
  'EGG-20261105-00001','EGG-20261105-00002','EGG-20261107-00001','EGG-20261107-00002','EGG-20261110-00001',
  'EGG-20261110-00002','EGG-20261110-00003','EGG-20261110-00004','EGG-20261110-00005','EGG-20261110-00006'];
const expectedBatches = [
  ['EGG-20261008-00001','COMP-LAO-AGRI','LPH_MS_EGG_FARM','2026-10-08',0,0,'AVAILABLE','HOUSE-CSJS-001'],
  ['EGG-20261008-00002','COMP-LAO-AGRI','LPH_MS_EGG_FARM','2026-10-08',0,0,'AVAILABLE','HOUSE-CSJS-001'],
  ['EGG-20261008-00003','COMP-LAO-AGRI','LPH_MS_EGG_FARM','2026-10-08',0,0,'AVAILABLE','HOUSE-CSJS-001'],
  ['EGG-20261008-00004','COMP-LAO-AGRI','LPH_MS_EGG_FARM','2026-10-08',0,0,'AVAILABLE','HOUSE-CSJS-001'],
  ['EGG-20261008-00005','COMP-LAO-AGRI','LPH_MS_EGG_FARM','2026-10-08',5,0,'EXPIRED','HOUSE-CSJS-001'],
  ['EGG-20261008-00006','COMP-LAO-AGRI','LPH_MS_EGG_FARM','2026-10-08',5,0,'EXPIRED','HOUSE-CSJS-001'],
  ['EGG-20261008-00007','COMP-LAO-AGRI','LPH_MS_EGG_FARM','2026-10-08',5,0,'EXPIRED','HOUSE-CSJS-001'],
  ['EGG-20261008-00008','COMP-LAO-AGRI','LPH_MS_EGG_FARM','2026-10-08',5,0,'EXPIRED','HOUSE-CSJS-001'],
  ['EGG-20261008-00009','COMP-LAO-AGRI','LPH_MS_EGG_FARM','2026-10-08',10,0,'EXPIRED','HOUSE-CSJS-001'],
  ['EGG-20261009-00001','COMP-LAO-AGRI','LPH_MS_EGG_FARM','2026-10-09',10,0,'EXPIRED','HOUSE-CSJS-001'],
  ['EGG-20261026-00001','COMP-LAO-AGRI','LPH_MS_EGG_FARM','2026-10-26',200,0,'EXPIRED','HOUSE-CSJS-001'],
  ['EGG-20261029-00001','COMP-LAO-AGRI','LPH_MS_EGG_FARM','2026-10-29',100,0,'EXPIRED','HOUSE-CSJS-001'],
  ['EGG-20261029-00002','COMP-LAO-AGRI','LPH_MS_EGG_FARM','2026-10-29',100,0,'EXPIRED','HOUSE-CSJS-001'],
  ['EGG-20261104-00001','COMP-LAO-XINGCHI','LPH_DP_EGG_FARM','2026-11-04',50,50,'AVAILABLE','HOUSE-HOUSE_DP_06'],
  ['EGG-20261104-00002','COMP-LAO-XINGCHI','LPH_DP_EGG_FARM','2026-11-04',50,50,'AVAILABLE','HOUSE-HOUSE_DP_06'],
  ['EGG-20261105-00001','COMP-LAO-AGRI','LPH_MS_EGG_FARM','2026-11-05',50,50,'AVAILABLE','HOUSE-CSJS-001'],
  ['EGG-20261105-00002','COMP-LAO-AGRI','LPH_MS_EGG_FARM','2026-11-05',0,0,'AVAILABLE','HOUSE-CSJS-001'],
  ['EGG-20261107-00001','COMP-LAO-AGRI','LPH_MS_EGG_FARM','2026-11-07',15,15,'AVAILABLE','HOUSE-CSJS-001'],
  ['EGG-20261107-00002','COMP-LAO-AGRI','LPH_MS_EGG_FARM','2026-11-07',15,15,'AVAILABLE','HOUSE-CSJS-001'],
  ['EGG-20261110-00001','COMP-LAO-AGRI','LPH_MS_EGG_FARM','2026-11-10',10,10,'AVAILABLE','HOUSE-CSJS-001'],
  ['EGG-20261110-00002','COMP-LAO-AGRI','LPH_MS_EGG_FARM','2026-11-10',10,10,'AVAILABLE','HOUSE-CSJS-001'],
  ['EGG-20261110-00003','COMP-LAO-AGRI','LPH_MS_EGG_FARM','2026-11-10',20,20,'AVAILABLE','HOUSE-CSJS-001'],
  ['EGG-20261110-00004','COMP-LAO-AGRI','LPH_MS_EGG_FARM','2026-11-10',30,30,'AVAILABLE','HOUSE-CSJS-001'],
  ['EGG-20261110-00005','COMP-LAO-AGRI','LPH_MS_EGG_FARM','2026-11-10',40,40,'AVAILABLE','HOUSE-CSJS-001'],
  ['EGG-20261110-00006','COMP-LAO-AGRI','LPH_MS_EGG_FARM','2026-11-10',50,50,'AVAILABLE','HOUSE-CSJS-001'],
];
const quotedBatches = sqlList(batchNos);
export function factsSql() { return `SELECT jsonb_build_object(
 'batches',coalesce((SELECT jsonb_agg(to_jsonb(b) ORDER BY b.batch_no) FROM inv_batches b WHERE b.batch_no IN (${quotedBatches})), '[]'::jsonb),
 'ledger',coalesce((SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM inv_ledger l WHERE l.batch_no IN (${quotedBatches}) OR l.ref_no IN ('EGG-UAT-20261203-25','WO-86968808') OR l.change_type='TEST_INVENTORY_CORRECTION'), '[]'::jsonb),
 'outbound',coalesce((SELECT to_jsonb(o) FROM wms_outbound o WHERE o.outbound_no='WO-86968808'), 'null'::jsonb),
 'outbound_items',coalesce((SELECT jsonb_agg(to_jsonb(i) ORDER BY i.id) FROM wms_outbound_items i WHERE i.outbound_no='WO-86968808'), '[]'::jsonb),
 'audit',coalesce((SELECT jsonb_agg(to_jsonb(a) ORDER BY a.log_id) FROM sys_audit_log a WHERE a.entity_id='WO-86968808' AND a.entity_type='WMS_OUTBOUND_EGG_TEST_CASE'), '[]'::jsonb)
)::text;`; }

export function snapshotQueries(applied) {
  return ['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;', 'SET LOCAL search_path=public;',
    "SET LOCAL statement_timeout='30s';", "SET LOCAL lock_timeout='3s';", 'SET LOCAL row_security=off;',
    auditSql, factsSql(), LEDGER_SQL, catalogSql(applied), 'ROLLBACK;'];
}

export function reviewSnapshot({ auditRaw, factsRaw, ledgerRaw, catalogRaw, applied }) {
  const audit = JSON.parse(auditRaw);
  if (audit.duplicate_source_groups !== 0 || audit.daily_duplicate_groups !== 0 || audit.daily_unknown_identity_rows !== 0 ||
      audit.daily_mixed_summary_groups !== 0 || audit.unbalanced_production_batches !== 0 || audit.overposted_grade_groups !== 2 ||
      audit.overposted_grades?.length !== 2 || audit.conclusion !== 'HOLD') hold('LEGACY_AUDIT_SCOPE');
  const auditFacts = losslessJsonFacts(auditRaw, { omitTopLevel: ['checked_at'] });
  const facts = JSON.parse(factsRaw);
  const batchRows = new Map((facts.batches ?? []).map(row => [row.batch_no, row]));
  const exactBatches = Array.isArray(facts.batches) && facts.batches.length === 25 && expectedBatches.every(
    ([batchNo, company, warehouse, eggDate, quantity, available, status, house]) => {
      const row = batchRows.get(batchNo);
      return row && row.company_code === company && row.warehouse_code === warehouse && row.egg_date === eggDate &&
        row.source_type === 'TEMP_PRODUCTION' && row.status === status && Number(row.qty) === quantity &&
        Number(row.qty_available) === available && row.unit === null && (row.collection_batch_ref === house ||
          row.source_profile_snapshot?.[0]?.houseCode === house.replace(/^HOUSE-/, ''));
    });
  if (!exactBatches ||
      canonicalDigest(facts.batches.map(row => row.batch_no).sort()) !== canonicalDigest([...batchNos].sort()) || facts.outbound === null ||
      facts.ledger.some(row => !batchNos.includes(row.batch_no)) || facts.ledger.some(row => row.change_type === 'TEST_INVENTORY_CORRECTION') ||
      facts.outbound.outbound_no !== 'WO-86968808' || facts.outbound.type !== 'SALE' || facts.outbound.company_code !== 'COMP-LAO-AGRI' ||
      facts.outbound.warehouse_code !== 'LPH_MS_EGG_FARM' || facts.outbound.batch_no !== 'EGG-20261008-00001' ||
      Number(facts.outbound.qty) !== 1890000 || facts.outbound.status !== 'PENDING' ||
      facts.outbound_items.length !== 0 || facts.audit.length !== 0 || facts.ledger.some(row => row.ref_no === 'WO-86968808')) hold('CASE_SOURCE_FACTS');
  const catalog = JSON.parse(catalogRaw);
  validateCatalog(catalog, applied);
  return { audit: canonicalDigest(auditFacts), facts: canonicalDigest(losslessJsonFacts(factsRaw)), ledger: JSON.parse(ledgerRaw) };
}

function snapshot(applied) {
  const sql = snapshotQueries(applied).join('\n');
  const lines = execFileSync('docker', ['exec', '-i', '-e', 'PGOPTIONS=-c default_transaction_read_only=on',
    'phoenix-v3-db', 'sh', '-c', 'exec psql -X -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'],
  { input: sql, env: executionEnv(), encoding: 'utf8', timeout: 75000, maxBuffer: 20 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] })
    .trimEnd().split('\n');
  if (lines.length !== 4) hold('SNAPSHOT');
  const [auditRaw, factsRaw, ledgerRaw, catalogRaw] = lines;
  return reviewSnapshot({ auditRaw, factsRaw, ledgerRaw, catalogRaw, applied });
}

function evidence(env, reviewed, applied, recovery = false) {
  const apiImage = recovery ? env.RECOVERY_VET_API_IMAGE : env.VET_API_IMAGE;
  const ci = recovery ? env.RECOVERY_VET_CI_SHA256 : env.VET_CI_SHA256;
  if (!hash.test(ci ?? '') || !/^ghcr\.io\/ivanzhao299\/phoenix-erp-v3\/api@sha256:[a-f0-9]{64}$/.test(apiImage ?? '')) hold('CANDIDATE_IMAGE');
  const runtime = captureRuntime();
  if (env.RUNNING_CHECKOUT !== baseline || !['api', 'web'].every(service => runtime[service]?.revision === baseline)) hold('RUNNING_BASELINE');
  const current = snapshot(applied);
  const before = originalLedger(current.ledger, applied);
  const beforeLedger = digest(JSON.stringify(before));
  const expected = applied ? env.EXPECTED_BEFORE_LEDGER_SHA256 : env.LEDGER_SHA256;
  if (beforeLedger !== expected || (!applied && env.PENDING_CLASSES?.trim() !== unit)) hold('LEDGER_MOVED');
  if (applied && !recovery && (canonicalDigest(before) !== canonicalDigest(JSON.parse(env.BEFORE_LEDGER)) ||
      canonicalDigest(current.ledger) !== canonicalDigest(JSON.parse(env.AFTER_LEDGER)))) hold('AUDIT_LEDGER_MOVED');
  return canonicalDigest({ reviewed, runtime, beforeLedger, audit: current.audit, caseFacts: current.facts, apiImage, ci });
}

export function verifyRecoveryPins(env) {
  if (env.RECOVERY_SOURCE_SHA !== appliedSource || env.RECOVERY_APPLY_RUN !== recoveryApplyRun ||
      env.RECOVERY_INSPECTION_RUN !== recoveryInspectionRun || env.EXPECTED_BEFORE_LEDGER_SHA256 !== recoveryBeforeLedger ||
      env.EXPECTED_VET_INSPECTION_SHA256 !== recoveryInspectionSha) hold('RECOVERY_BINDING');
  return true;
}
export function verifyRecoveryContext(env, git) {
  verifyRecoveryPins(env);
  return { recovery: verifyRecoverySource(env.TARGET_SHA, git), original: verifySource(env.RECOVERY_SOURCE_SHA, git) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const env = process.env;
    const git = (...args) => execFileSync('git', ['--no-replace-objects', '-c', 'safe.directory=' + process.cwd(),
      '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const action = process.argv[2];
    const recoveryContext = action === 'recover' || action === 'source' &&
      [env.RECOVERY_APPLY_RUN, env.RECOVERY_SOURCE_SHA].some(Boolean);
    if (recoveryContext) {
      const context = verifyRecoveryContext(env, git);
      if (action === 'source') console.log(JSON.stringify(context));
      else if (action === 'recover') {
        const proof = evidence(env, context.original, true, true);
        if (proof !== env.EXPECTED_VET_INSPECTION_SHA256) hold('RECOVERY_FACTS_MOVED');
        console.log('EGG_TEST_CASE_SCHEMA_RECOVERY=READ_ONLY_ORIGINAL_INSPECTION_REPRODUCED');
      } else hold('COMMAND');
    } else if (action === 'source') console.log(JSON.stringify(verifySource(env.TARGET_SHA, git)));
    else if (action === 'inspect') console.log(evidence(env, verifySource(env.TARGET_SHA, git), false));
    else if (action === 'after') {
      const reviewed = verifySource(env.TARGET_SHA, git);
      if (evidence(env, reviewed, true) !== env.EXPECTED_VET_INSPECTION_SHA256) hold('FACTS_MOVED');
      console.log('EGG_TEST_CASE_SCHEMA_POST_MIGRATION=EXACT_CASE_FACTS_PRESERVED');
    } else hold('COMMAND');
  } catch (error) {
    console.error(/^EGG_TEST_CASE_SCHEMA_HOLD=[A-Z0-9_]+$/.test(error.message) ? error.message : 'EGG_TEST_CASE_SCHEMA_HOLD=EVIDENCE_UNVERIFIED');
    process.exitCode = 1;
  }
}
