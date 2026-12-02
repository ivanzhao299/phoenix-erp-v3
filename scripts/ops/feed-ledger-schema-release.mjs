import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { digest, LEDGER_SQL } from './chanjet-admission-schema-receipt.mjs';
import { captureRuntime, executionEnv } from './capture-production-runtime.mjs';
import { CONTRACT, MIGRATION_PATHS } from './production-config-guard.mjs';
import { canonicalDigest, HASH, SHA } from './production-maintenance-receipts.mjs';

const runtimeSha = '7df90894c2abb3327505726478258cc89b1a8182';
const mainParent = 'f141ffb83ecdff398ed758a8e565265138f6c90c';
const protectedBlobs = {
  'apps/api/src/modules/generic-crud/generic-crud.service.ts': 'b6b35f8f683e021c2449b797c1bc44eb48b8a507',
  'docker-compose.yml': '775411ec040a2ddbf950bf51e4f6c9625eac9607',
};
export const units = [
  [1796131000000, 'FarmFeedCutoverControl', '0b99b88340586896daf6504ae1c485bf99d0677f'],
  [1796131100000, 'FeedOutboundSnapshots', 'a02a280c359080c36fe2b38fe4a6d7333e93e187'],
  [1796131200000, 'RetireLegacyFarmFeedLedger', '17ca7eeb2c1d08480c5a72242796d489d6d6a30e'],
].map(([timestamp, name, blob]) => ({
  timestamp, name: name + timestamp, file: timestamp + '-' + name, blob,
  path: 'apps/api/src/database/migrations/' + timestamp + '-' + name + '.ts',
}));
const feedTables = ['farm_feed_cutover', 'farm_feed_cutover_audit', 'farm_feed_day_audit'];
// PostgreSQL 18 catalog from replaying the three pinned migrations in order.
const feedSchemaSha256 = '8a2fac79e1c63d21cc9958cb0203c43540042649bed5492f127ed8dc3ae5bd38';
const hold = reason => { throw new Error('FEED_SCHEMA_HOLD=' + reason); };

export function verifySource(target, git) {
  if (!SHA.test(target ?? '')) hold('TARGET');
  const [parent, head, ...extra] = git('show', '-s', '--format=%P', target).split(' ');
  if (parent !== mainParent || !SHA.test(head ?? '') || extra.length ||
      git('rev-parse', head + '^{tree}') !== git('rev-parse', target + '^{tree}')) hold('EXACT_MAIN_MERGE');
  git('merge-base', '--is-ancestor', runtimeSha, target);
  if (git('diff', '--no-renames', '--name-only', runtimeSha, target, '--', ...CONTRACT.criticalFiles) !==
      Object.keys(protectedBlobs).join('\n') ||
      Object.entries(protectedBlobs).some(([file, blob]) => git('rev-parse', target + ':' + file) !== blob)) hold('PROTECTED_SOURCE');
  if (git('diff', '--no-renames', '--name-status', runtimeSha, target, '--', ...MIGRATION_PATHS) !==
      units.map(unit => 'A\t' + unit.path).join('\n') ||
      units.some(unit => git('rev-parse', target + ':' + unit.path) !== unit.blob)) hold('MIGRATION_SET');
  return { target, baseline: runtimeSha, migrations: units };
}

export function originalLedger(ledger, applied) {
  if (!Array.isArray(ledger?.legacy) || !Array.isArray(ledger?.typeorm)) hold('LEDGER');
  const matches = new Set();
  for (const unit of units) {
    const entries = ledger.typeorm.filter(row => String(row.timestamp) === String(unit.timestamp) || row.name === unit.name);
    if (!applied && entries.length === 0) continue;
    if (!applied || entries.length !== 1 || String(entries[0].timestamp) !== String(unit.timestamp) ||
        entries[0].name !== unit.name) hold('LEDGER_DELTA');
    matches.add(entries[0]);
  }
  return { ...ledger, typeorm: ledger.typeorm.filter(row => !matches.has(row)) };
}

const wmsTypes = {
  'wms_outbound.destination_farm_code': 'text',
  'wms_outbound.feed_request': 'jsonb',
  'wms_outbound.feed_cancellation': 'jsonb',
  'wms_outbound_items.feed_material_code': 'text',
  'wms_outbound_items.feed_unit': 'text',
};
const quantities = ['wms_outbound_items.qty', 'wms_outbound_items.actual_qty'];
const integerDigits = { smallint: 5, integer: 11, bigint: 19 };
const numericShape = /^numeric\((\d{1,4}),(-?\d{1,4})\)$/;
function expandedQuantity(type) {
  if (type === 'numeric') return type;
  const shape = numericShape.exec(type ?? '');
  if (shape && Number(shape[2]) >= 3) return type;
  const width = shape ? Number(shape[1]) - Number(shape[2]) + 3 : integerDigits[type] + 3;
  if (!Number.isInteger(width)) hold('QUANTITY_TYPE');
  return width <= 1000 ? 'numeric(' + width + ',3)' : 'numeric';
}

export function validateCatalog(row, applied) {
  if (row?.primary !== true || row.wms !== true || !row.columns || !row.markers ||
      canonicalDigest(row.feedTables) !== canonicalDigest(applied ? feedTables : [])) hold('CATALOG');
  for (const [key, type] of Object.entries(wmsTypes)) {
    if (row.columns[key] !== (applied ? type : undefined)) hold('WMS_PARTIAL_SCHEMA');
  }
  const store = row.columns['wms_outbound.store_code'];
  if ((applied || store !== undefined) && !/^(text|character varying(?:\(\d+\))?)$/.test(store ?? '')) hold('STORE_CODE_TYPE');
  if (row.retiredConstraint !== applied || row.retiredColumn !== applied) hold('RETIREMENT_CONSTRAINT');
  if (applied && canonicalDigest(row.feedSchema) !== feedSchemaSha256) hold('FEED_SCHEMA_SHAPE');
  if (!Array.isArray(row.markers) || row.markers.length !== quantities.length ||
      (!applied && row.markers.some(marker => marker !== null))) hold('QUANTITY_MARKERS');
  return quantities.map((key, index) => {
    const current = row.columns[key];
    const marker = row.markers[index];
    const prior = applied && marker !== null ? marker : current;
    const expected = expandedQuantity(prior);
    if (applied && (current !== expected || (marker !== null && prior === current))) hold('QUANTITY_EXPANSION');
    return prior;
  });
}

const sqlList = values => values.map(value => "'" + value + "'").join(',');
export const catalogSql = `SELECT jsonb_build_object(
  'primary', NOT pg_is_in_recovery(),
  'wmsItemBytes', pg_total_relation_size(to_regclass('public.wms_outbound_items')),
  'wms', (SELECT count(*) = 2 FROM pg_class WHERE relnamespace='public'::regnamespace
    AND relkind IN ('r','p') AND relname IN ('wms_outbound', 'wms_outbound_items')),
  'feedTables', coalesce((SELECT jsonb_agg(relname ORDER BY relname) FROM pg_class
    WHERE relnamespace='public'::regnamespace AND relname IN (${sqlList(feedTables)})), '[]'::jsonb),
  'feedSchema', jsonb_build_array(
    (SELECT jsonb_agg(jsonb_build_array(c.relname,a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull)
      ORDER BY c.relname,a.attname) FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
      WHERE c.relnamespace='public'::regnamespace AND c.relname IN (${sqlList(feedTables)}) AND a.attnum>0 AND NOT a.attisdropped),
    (SELECT jsonb_agg(jsonb_build_array(c.relname,p.contype,pg_get_constraintdef(p.oid))
      ORDER BY c.relname,p.contype,pg_get_constraintdef(p.oid)) FROM pg_constraint p JOIN pg_class c ON c.oid=p.conrelid
      WHERE c.relnamespace='public'::regnamespace AND c.relname IN (${sqlList(feedTables)}) AND p.convalidated AND p.contype IN ('c','p'))),
  'columns', coalesce((SELECT jsonb_object_agg(c.relname || '.' || a.attname, format_type(a.atttypid,a.atttypmod))
    FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid WHERE c.relnamespace='public'::regnamespace
      AND a.attnum>0 AND NOT a.attisdropped AND c.relname || '.' || a.attname IN
      (${sqlList([...Object.keys(wmsTypes), ...quantities, 'wms_outbound.store_code'])})), '{}'::jsonb),
  'markers', jsonb_build_array(
    (SELECT col_description(attrelid,attnum) FROM pg_attribute WHERE attrelid=to_regclass('public.wms_outbound_items') AND attname='feed_material_code' AND NOT attisdropped),
    (SELECT col_description(attrelid,attnum) FROM pg_attribute WHERE attrelid=to_regclass('public.wms_outbound_items') AND attname='feed_unit' AND NOT attisdropped)),
  'retiredColumn', EXISTS (SELECT 1 FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE a.attrelid=to_regclass('public.farm_feed_cutover') AND a.attname='legacy_retired'
      AND a.atttypid='boolean'::regtype AND a.attnotnull AND NOT a.attisdropped AND pg_get_expr(d.adbin,d.adrelid)='false'),
  'retiredConstraint', EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.farm_feed_cutover')
    AND conname='ck_farm_feed_legacy_retired' AND convalidated AND contype='c')
)::text;`;

function snapshot(applied) {
  const checks = applied ? 'SELECT NOT EXISTS (SELECT 1 FROM farm_feed_cutover) AND NOT EXISTS (SELECT 1 FROM farm_feed_cutover_audit) AND NOT EXISTS (SELECT 1 FROM farm_feed_day_audit);' : '';
  const sql = ['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;', 'SET LOCAL search_path=public;', LEDGER_SQL, catalogSql, checks, 'ROLLBACK;'].join('\n');
  const lines = execFileSync('docker', ['exec', '-i', '-e',
    'PGOPTIONS=-c default_transaction_read_only=on -c statement_timeout=15000 -c lock_timeout=1000',
    'phoenix-v3-db', 'sh', '-c', 'exec psql -X -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'],
  { input: sql, env: executionEnv(), encoding: 'utf8', timeout: 30000, stdio: ['pipe', 'pipe', 'pipe'] }).trimEnd().split('\n');
  if (lines.length !== (applied ? 3 : 2) || (applied && lines[2] !== 't')) hold('SNAPSHOT');
  const catalog = JSON.parse(lines[1]);
  if (!applied) console.error('FEED_SCHEMA_WMS_OUTBOUND_ITEMS_BYTES=' + catalog.wmsItemBytes);
  return { ledger: JSON.parse(lines[0]), quantities: validateCatalog(catalog, applied) };
}

function evidence(env, reviewed, applied, recovering = false) {
  if (!HASH.test(env.VET_CI_SHA256 ?? '') ||
      !/^ghcr\.io\/ivanzhao299\/phoenix-erp-v3\/api@sha256:[a-f0-9]{64}$/.test(env.VET_API_IMAGE ?? '')) hold('CANDIDATE_IMAGE');
  const runtime = captureRuntime();
  if (env.RUNNING_CHECKOUT !== runtimeSha || !['api', 'web'].every(service => runtime[service]?.revision === runtimeSha)) hold('RUNNING_BASELINE');
  const { ledger, quantities: priorQuantities } = snapshot(applied);
  const before = originalLedger(ledger, applied);
  const beforeLedger = digest(JSON.stringify(before));
  const expected = applied ? env.EXPECTED_BEFORE_LEDGER_SHA256 : env.LEDGER_SHA256;
  if (beforeLedger !== expected) hold('LEDGER_MOVED');
  if (applied && (canonicalDigest(ledger) !== canonicalDigest(JSON.parse(env.AFTER_LEDGER)) ||
      (!recovering && canonicalDigest(before) !== canonicalDigest(JSON.parse(env.BEFORE_LEDGER))))) hold('AUDIT_LEDGER_MOVED');
  return canonicalDigest({ reviewed, runtime, beforeLedger, priorQuantities, apiImage: env.VET_API_IMAGE, ci: env.VET_CI_SHA256 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const env = process.env;
    const git = (...args) => execFileSync('git', ['--no-replace-objects', '-c', 'safe.directory=' + process.cwd(),
      '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const reviewed = verifySource(env.TARGET_SHA, git);
    const action = process.argv[2];
    if (action === 'source') console.log(JSON.stringify(reviewed));
    else if (action === 'inspect') console.log(evidence(env, reviewed, false));
    else if (action === 'after' || action === 'recover') {
      if (evidence(env, reviewed, true, action === 'recover') !== env.EXPECTED_VET_INSPECTION_SHA256) hold('INSPECTION_MOVED');
      console.log('FEED_SCHEMA_POST_MIGRATION=EXACT_LEDGER_AND_CATALOG');
    } else hold('COMMAND');
  } catch (error) {
    console.error(/^FEED_SCHEMA_HOLD=[A-Z0-9_]+$/.test(error.message) ? error.message : 'FEED_SCHEMA_HOLD=EVIDENCE_UNVERIFIED');
    process.exitCode = 1;
  }
}
