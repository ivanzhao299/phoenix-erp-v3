import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { originalLedger, units, validateCatalog, verifySource } from './feed-ledger-schema-release.mjs';
import { parseInspectionReceipt } from './egg-source-permissions-inspection-receipt.mjs';

const target = 'a'.repeat(40);
const head = 'b'.repeat(40);
const parent = 'f141ffb83ecdff398ed758a8e565265138f6c90c';
const tree = 'c'.repeat(40);
const protectedFiles = 'apps/api/src/modules/generic-crud/generic-crud.service.ts\ndocker-compose.yml';
const feedSchema = [
  [
    ["farm_feed_cutover", "cutover_day", "date", false],
    ["farm_feed_cutover", "farms", "jsonb", true],
    ["farm_feed_cutover", "id", "smallint", true],
    ["farm_feed_cutover", "legacy_retired", "boolean", true],
    ["farm_feed_cutover", "legacy_write_allowed", "boolean", true],
    ["farm_feed_cutover", "state", "text", true],
    ["farm_feed_cutover", "version", "integer", true],
    ["farm_feed_cutover_audit", "created_at", "timestamp with time zone", true],
    ["farm_feed_cutover_audit", "operator", "text", true],
    ["farm_feed_cutover_audit", "receipt", "text", true],
    ["farm_feed_cutover_audit", "request", "jsonb", true],
    ["farm_feed_cutover_audit", "response", "jsonb", true],
    ["farm_feed_day_audit", "after_items", "jsonb", true],
    ["farm_feed_day_audit", "before_items", "jsonb", true],
    ["farm_feed_day_audit", "company_code", "text", true],
    ["farm_feed_day_audit", "created_at", "timestamp with time zone", true],
    ["farm_feed_day_audit", "farm_code", "text", true],
    ["farm_feed_day_audit", "ledger_date", "date", true],
    ["farm_feed_day_audit", "operator", "text", true],
    ["farm_feed_day_audit", "reason", "text", true],
    ["farm_feed_day_audit", "version", "integer", true],
  ],
  [
    ["farm_feed_cutover", "c", "CHECK ((((cutover_day IS NULL) AND ((state = 'LEGACY'::text) OR (state = 'FROZEN'::text))) OR ((cutover_day IS NOT NULL) AND (state <> 'LEGACY'::text) AND (state <> 'FROZEN'::text))))"],
    ["farm_feed_cutover", "c", "CHECK (((NOT legacy_retired) OR ((NOT legacy_write_allowed) AND (cutover_day IS NOT NULL))))"],
    ["farm_feed_cutover", "c", "CHECK ((id = 1))"],
    ["farm_feed_cutover", "c", "CHECK ((jsonb_typeof(farms) = 'array'::text))"],
    ["farm_feed_cutover", "c", "CHECK ((state = ANY (ARRAY['LEGACY'::text, 'FROZEN'::text, 'SIGNED'::text, 'OPEN'::text, 'PAUSED'::text])))"],
    ["farm_feed_cutover", "c", "CHECK ((version >= 0))"],
    ["farm_feed_cutover", "p", "PRIMARY KEY (id)"],
    ["farm_feed_cutover_audit", "p", "PRIMARY KEY (receipt)"],
    ["farm_feed_day_audit", "p", "PRIMARY KEY (company_code, farm_code, ledger_date, version)"],
  ],
];
const feedFiles = units.map(unit => 'A\t' + unit.path).join('\n');

function source(...args) {
  if (args[0] === 'show') return parent + ' ' + head;
  if (args[0] === 'merge-base') return '';
  if (args.includes('--name-only')) return protectedFiles;
  if (args.includes('--name-status')) return feedFiles;
  if (args[1].endsWith('^{tree}')) return tree;
  const file = args[1].split(':')[1];
  if (file === 'docker-compose.yml') return '775411ec040a2ddbf950bf51e4f6c9625eac9607';
  if (file === 'apps/api/src/modules/generic-crud/generic-crud.service.ts') return 'b6b35f8f683e021c2449b797c1bc44eb48b8a507';
  return units.find(unit => unit.path === file).blob;
}

test('binds exact merged tree, changed migration names and approved source blobs', () => {
  assert.equal(verifySource(target, source).migrations.length, 3);
  assert.throws(() => verifySource(target, (...args) => args[0] === 'show' ? head : source(...args)), /EXACT_MAIN_MERGE/);
  assert.throws(() => verifySource(target, (...args) => args.includes('--name-status') ?
    feedFiles + '\nA\tapps/api/migrations/extra.sql' : source(...args)), /MIGRATION_SET/);
  assert.throws(() => verifySource(target, (...args) => args[1] === target + ':' + units[1].path ? tree : source(...args)), /MIGRATION_SET/);
  assert.throws(() => verifySource(target, (...args) => args[1] === target + ':docker-compose.yml' ? tree : source(...args)), /PROTECTED_SOURCE/);
});

test('requires exact TypeORM receipt additions and preserves prior rows', () => {
  const initial = { legacy: [{ filename: 'baseline.sql' }], typeorm: [{ timestamp: 1, name: 'Prior1' }] };
  const additions = units.map(({ name, timestamp }) => ({ name, timestamp }));
  const final = { ...initial, typeorm: [...initial.typeorm, ...additions] };
  assert.deepEqual(originalLedger(final, true), initial);
  assert.throws(() => originalLedger(final, false), /LEDGER_DELTA/);
  assert.throws(() => originalLedger({ ...final, typeorm: final.typeorm.slice(0, -1) }, true), /LEDGER_DELTA/);
  assert.throws(() => originalLedger({ ...final, typeorm: [...final.typeorm, additions[0]] }, true), /LEDGER_DELTA/);
});

test('verifies an empty pre-state and the exact widening on the post-state', () => {
  const before = { primary: true, wms: true, feedTables: [], retiredColumn: false, retiredConstraint: false,
    columns: { 'wms_outbound_items.qty': 'numeric(18,2)', 'wms_outbound_items.actual_qty': 'integer' }, markers: [null, null] };
  const prior = validateCatalog(before, false);
  const after = {
    ...before, feedTables: ['farm_feed_cutover', 'farm_feed_cutover_audit', 'farm_feed_day_audit'],
    retiredColumn: true, retiredConstraint: true, markers: prior, feedSchema,
    columns: {
      'wms_outbound.store_code': 'character varying(64)', 'wms_outbound.destination_farm_code': 'text',
      'wms_outbound.feed_request': 'jsonb', 'wms_outbound.feed_cancellation': 'jsonb', 'wms_outbound_items.feed_material_code': 'text',
      'wms_outbound_items.feed_unit': 'text', 'wms_outbound_items.qty': 'numeric(19,3)', 'wms_outbound_items.actual_qty': 'numeric(14,3)',
    },
  };
  assert.deepEqual(validateCatalog(after, true), prior);
  assert.throws(() => validateCatalog({ ...after, retiredConstraint: false }, true), /RETIREMENT_CONSTRAINT/);
  assert.throws(() => validateCatalog({ ...after, feedSchema: [feedSchema[0].slice(1), feedSchema[1]] }, true), /FEED_SCHEMA_SHAPE/);
  assert.throws(() => validateCatalog({ ...before, markers: [null, 'integer'] }, false), /QUANTITY_MARKERS/);
  assert.throws(() => validateCatalog({ ...after, markers: [null, null], columns: { ...after.columns, ...before.columns } }, true), /QUANTITY_EXPANSION/);
  assert.throws(() => validateCatalog({ ...before, columns: { ...before.columns, 'wms_outbound.feed_request': 'jsonb' } }, false), /PARTIAL_SCHEMA/);
});

test('the protected workflow receipt accepts exactly the three pending units', () => {
  const digest = 'a'.repeat(64);
  const pending = units.map(unit => unit.file).join(' ');
  const lines = ['LEDGER_SHA256=' + digest, 'SCOPED_INSPECTION_SHA256=' + digest,
    'PENDING_MIGRATION_FILES=' + pending, 'VET_BACKUP_VOLUME=VERIFIED', 'INSPECT=COMPLETE'];
  const read = stdout => parseInspectionReceipt(stdout, target, '123-1', 'feed-ledger-1202');
  assert.deepEqual(read(lines.join('\n')), { target, run: '123-1', ledgerSha256: digest, scopedInspectionSha256: digest });
  assert.throws(() => read(lines.join('\n').replace(pending, pending + ' Extra')), /PENDING_MIGRATION_FILES/);
  assert.throws(() => read([...lines, lines[1]].join('\n')), /SCOPED_INSPECTION_SHA256/);
});


test('requires the official image, inspection artifact and backup path for this scope', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/controlled-pending-migration-apply.yml', import.meta.url), 'utf8');
  for (const step of ['Match the official API digest to every reviewed migration',
    'Validate the reviewed scoped inspection artifact', 'Write validated inspection receipt', 'Retain validated inspection receipt']) {
    const definition = workflow.split('      - name: ' + step + '\n')[1].split('\n      - name: ')[0];
    assert.match(definition, /if:.*audit_scope == 'feed-ledger-1202'/);
  }
  assert.match(workflow, /feed-ledger-1202\) SCOPED_REVIEW_HELPER=feed-ledger-schema-release\.mjs/);
  assert.match(workflow, /HOLD_FEED_LEDGER_MIGRATION_SET/);
  assert.match(workflow, /REQUIRE_BACKUP_RECEIPT=1[^\n]+pending-migration-backup-paths\.mjs/);
  const backups = readFileSync(new URL('./pending-migration-backup-paths.mjs', import.meta.url), 'utf8');
  assert.match(backups, /const physicalScopes=\[[^\n]*'feed-ledger-1202'/);
  assert.match(backups, /const inspectionScopes=\[[^\n]*'feed-ledger-1202'/);
});
