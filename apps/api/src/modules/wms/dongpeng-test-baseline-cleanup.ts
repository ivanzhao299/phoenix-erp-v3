import type { EntityManager } from 'typeorm';
import { sourceDigest } from '../product-master/services/egg-source-change-policy';
import { recordCutover } from '../product-master/services/egg-source-cutover-ledger';
import {
  applyDongpengProfiles, assertDongpengProfiles, readDongpengProfiles,
} from '../product-master/services/dongpeng-test-baseline-profiles';
import { assertEggTestCaseReferencesClear, lockEggTestCaseReferences } from './egg-test-case-references';
import { INV_LEDGER_CHANGE_TYPE } from './inv-ledger-change-types';
import { writeInvLedger } from './inventory-ledger.writer';

export const DONGPENG_TEST_BASELINE_CASE = 'DONGPENG-TEST-BASELINE-20261207';
const requestId = '288da453-35a0-42d8-8a0f-202612070001';
const company = 'COMP-LAO-XINGCHI';
const warehouse = 'LPH_DP_EGG_FARM';
const eggDate = '2026-11-16';
const houseCodes = [1, 2, 3, 4, 5].map(n => `HOUSE_DP_0${n}`);
const reportIds = ['103', '104'];
const sample = [
  [10, 10], [10, 10], [20, 20], [30, 30], [40, 40], [50, 50], [10, 0], [10, 0],
  [30, 30], [30, 30], [30, 30], [30, 30], [30, 30], [30, 30], [30, 0], [30, 0],
] as const;
const targets = sample.map(([qty, available], index) => ({
  batchNo: `EGG-20261116-${String(9 + index).padStart(5, '0')}`,
  house: houseCodes[index < 8 ? 0 : 1],
  originalLedgerId: String(index < 8 ? 612 + index : 615 + index),
  sourceNo: index < 8 ? 'DAILY-2026-11-16-HOUSE_DP_01-79bda0f5' : 'DAILY-2026-11-16-HOUSE_DP_02-76bd9c3c',
  status: index % 8 === 6 ? 'QUARANTINE' : index % 8 === 7 ? 'DAMAGED' : 'AVAILABLE',
  qty,
  available,
}));
const batchNos = targets.map(target => target.batchNo);
const testChangeIds = ['1c0cd3f0-1b62-4865-a1f2-d5df859d3963', '4d94605c-947f-460a-b156-80b87dac4bf9'];
const correction = INV_LEDGER_CHANGE_TYPE.TEST_INVENTORY_CORRECTION;

type DailyFact = Record<string, unknown> & { id: string; house_code: string };
type BatchFact = {
  batch_no: string; company_code: string; warehouse_code: string; collection_batch_ref: string; egg_date: string;
  source_type: string; source_no: string; material_code: string | null; unit_cost: string | null;
  sku_code: string; grade_code_std: string; quality_grade: string; unit: string | null;
  location_code: string; status: string; qty: string; qty_available: string;
  source_profile_code: string; source_profile_snapshot: unknown;
};
type LedgerFact = {
  id: string; batch_no: string; change_type: string; business_type: string | null; qty_change: string;
  ref_no: string; company_code: string; warehouse_code: string; sku_code: string; cost_change: string | null;
  operator: string; note: string | null; unit: string | null;
};
type CleanupReceipt = {
  caseReference: string; actionRef: string; snapshotSha256: string; backupSha256: string;
  dailyRows: DailyFact[]; inventory: Array<{batchNo: string; originalLedgerId: string; qty: string; available: string}>;
  beforeProfileSnapshot: Awaited<ReturnType<typeof readDongpengProfiles>>;
  originalLedgerSha256: string; frozenControlsSha256: string;
};

function ensure(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(`DONGPENG_BASELINE_${reason}`);
}

async function readFacts(m: EntityManager) {
  const profiles = await readDongpengProfiles(m);
  const dailyRows: DailyFact[] = await m.query(`SELECT to_jsonb(d) AS archive, id::text, house_code, company_code, farm_code,
    site_code, log_date::text, flock_no, shift, eggs_produced, occupancy_id
    FROM brd_daily_logs d WHERE id=ANY($1::bigint[]) OR house_code=ANY($2::text[]) ORDER BY id`, [reportIds, houseCodes]);
  const batches: BatchFact[] = await m.query(`SELECT batch_no, company_code, warehouse_code, collection_batch_ref,
    egg_date::text, source_type, source_no, material_code, unit_cost::text, sku_code, grade_code_std, quality_grade, unit,
    location_code, status, qty::text, qty_available::text, source_profile_code, source_profile_snapshot
    FROM inv_batches WHERE batch_no=ANY($1::text[]) ORDER BY batch_no`, [batchNos]);
  const ledger: LedgerFact[] = await m.query(`SELECT id::text, btrim(batch_no) AS batch_no, change_type, business_type,
    qty_change::text, ref_no, company_code, warehouse_code, sku_code, cost_change::text, operator, note, unit
    FROM inv_ledger WHERE btrim(batch_no)=ANY($1::text[]) ORDER BY id`, [batchNos]);
  const [state] = await m.query(`SELECT
    (SELECT to_jsonb(w) FROM md_egg_source_write_control w WHERE w.id=1) AS write_control,
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY company_code,house_code) FROM md_egg_source_house_rollouts r) AS rollouts,
    (SELECT jsonb_agg(to_jsonb(g) ORDER BY to_jsonb(g)) FROM md_egg_source_organization_grants g) AS organization_grants,
    (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.id) FROM md_egg_source_changes c WHERE c.contract_version=1) AS v1`);
  const [prior]: Array<{actor_id: string; receipt: CleanupReceipt}> =
    await m.query('SELECT actor_id, receipt FROM md_egg_source_cutover_records WHERE request_id=$1', [requestId]);
  const archiveMarks: Array<{change_id: string; archived: boolean; batch_id: string}> = await m.query(`SELECT DISTINCT ON (change_id)
    change_id, archived, batch_id FROM md_egg_source_archive_marks WHERE change_id=ANY($1::uuid[])
    ORDER BY change_id, seq DESC`, [testChangeIds]);
  return { profiles, dailyRows, batches, ledger, state, prior, archiveMarks };
}

async function assertReferencesClear(m: EntityManager) {
  await assertEggTestCaseReferencesClear(m, { batchNos, correctionReference: DONGPENG_TEST_BASELINE_CASE });
  const reasons: Array<{reason: string}> = await m.query(`
    SELECT 'DAILY_VET_REVIEW' AS reason FROM brd_egg_vet_reviews WHERE daily_log_id=ANY($1::bigint[])
    UNION ALL SELECT 'DAILY_FLOCK_LINK' FROM inv_flock_source_links WHERE daily_log_id=ANY($1::bigint[])
    UNION ALL SELECT 'DAILY_TEMP_ORIGIN' FROM brd_egg_temp_origins WHERE batch_no=ANY($7::text[])
    UNION ALL SELECT 'DAILY_SOURCE_RECEIPT' FROM brd_egg_source_receipts WHERE daily_log_id=ANY($1::bigint[])
    UNION ALL SELECT 'DAILY_RAW_RECEIPT' FROM production_raw_receipt_segments WHERE daily_log_id=ANY($1::bigint[])
    UNION ALL SELECT 'FORMAL_RANGE' FROM production_cutover_scopes WHERE company_code=$2 AND house_code=ANY($3::text[])
      AND state <> 'DRAFT'
    UNION ALL SELECT 'POSTED_HANDOVER' FROM production_physical_handovers WHERE company_code=$2 AND house_code=ANY($3::text[])
      AND production_date >= $4::date AND state='CONFIRMED'
    UNION ALL SELECT 'PRODUCTION_INBOUND' FROM production_inbound_documents WHERE company_code=$2 AND house_code=ANY($3::text[])
      AND production_date >= $4::date AND state IN ('READY','APPROVED','POSTED')
    UNION ALL SELECT 'RAW_COLLECTION' FROM production_raw_receipts WHERE company_code=$2 AND house_code=ANY($3::text[])
      AND production_date >= $4::date AND state IN ('READY','APPROVED','POSTED')
    UNION ALL SELECT 'TEST_PROFILE_STOCK' FROM inv_batches b
      WHERE b.source_profile_code=ANY($5::text[]) OR b.source_profile_snapshot @> ANY($6::jsonb[])
    LIMIT 1`, [reportIds, company, houseCodes, '2026-11-10',
    testChangeIds.map(id => `ESP-CHANGE-${id}`),
    testChangeIds.map(id => JSON.stringify([{profileCode: `ESP-CHANGE-${id}`}])), batchNos]);
  ensure(!reasons.length, `REFERENCE:${reasons[0]?.reason}`);
}

async function inspect(m: EntityManager) {
  const { profiles, dailyRows, batches, ledger, state, prior, archiveMarks } = await readFacts(m);
  const completed = Boolean(prior);
  assertDongpengProfiles(profiles, completed);
  ensure(batches.length === targets.length, 'BATCH_COUNT');
  ensure(Boolean(state?.write_control), 'CONTROL_STATE');
  const frozenControlsSha256 = sourceDigest(state);
  const originalLedger = ledger.filter(row => row.change_type === INV_LEDGER_CHANGE_TYPE.TEMP_PRODUCTION_INBOUND);
  const originalLedgerSha256 = sourceDigest(originalLedger);
  ensure(originalLedger.length === targets.length && ledger.length === targets.length * (completed ? 2 : 1), 'LEDGER_COUNT');
  const inventory = targets.map((target, index) => {
    const batch = batches[index];
    const original = originalLedger.filter(row => row.batch_no === target.batchNo);
    ensure(batch.batch_no === target.batchNo && batch.company_code === company && batch.warehouse_code === warehouse
      && batch.collection_batch_ref === `HOUSE-${target.house}` && batch.egg_date === eggDate
      && batch.source_type === 'TEMP_PRODUCTION' && batch.material_code === null && batch.unit === '枚'
      && batch.status === target.status && batch.source_no === target.sourceNo
      && batch.source_profile_code === `ESP-${company}-${target.house}-2026-11-10`
      && /^SKU-[PR]-(?:[0-5]|BROKEN|DIRTY)-LOOSE$/.test(batch.sku_code)
      && batch.sku_code[4] === (target.house === houseCodes[0] ? 'P' : 'R')
      && Number(batch.qty) === (completed ? 0 : target.qty) && Number(batch.qty_available) === (completed ? 0 : target.available)
      && (batch.unit_cost === null || Number(batch.unit_cost) === 0), 'BATCH_IDENTITY');
    ensure(original.length === 1 && original[0].id === target.originalLedgerId
      && original[0].company_code === company && original[0].warehouse_code === warehouse
      && original[0].ref_no === batch.source_no && Boolean(batch.source_no) && original[0].sku_code === batch.sku_code
      && Number(original[0].qty_change) === target.qty && original[0].cost_change === null && original[0].unit === null, 'ORIGINAL_LEDGER');
    if (prior) {
      const row = ledger.find(item => item.batch_no === batch.batch_no && item.change_type === correction);
      ensure(row && row.business_type === correction && row.ref_no === DONGPENG_TEST_BASELINE_CASE
        && row.company_code === company && row.warehouse_code === warehouse && row.sku_code === batch.sku_code
        && Number(row.qty_change) === -target.qty && row.cost_change === null
        && row.operator === prior.actor_id && row.note === prior.receipt.actionRef, 'CORRECTION_LEDGER');
    }
    return {batchNo: batch.batch_no, originalLedgerId: original[0].id, qty: String(target.qty), available: String(target.available)};
  });
  if (prior) {
    ensure(dailyRows.length === 0 && archiveMarks.length === testChangeIds.length
      && archiveMarks.every(row => row.archived && row.batch_id === requestId), 'ARCHIVE_STATE');
    ensure(prior.receipt.caseReference === DONGPENG_TEST_BASELINE_CASE
      && prior.receipt.dailyRows?.length === reportIds.length
      && sourceDigest(prior.receipt.inventory) === sourceDigest(inventory)
      && prior.receipt.originalLedgerSha256 === originalLedgerSha256, 'RECEIPT_MISMATCH');
  } else {
    ensure(archiveMarks.length === 0 && dailyRows.length === reportIds.length && dailyRows.every((row, index) =>
      row.id === reportIds[index] && row.house_code === houseCodes[index] && row.flock_no === row.house_code
      && row.company_code === (index === 0 ? company : null)
      && row.farm_code === 'FARM-DP' && row.site_code === (index === 0 ? 'SITE-DONGPENG-LAYER' : null)
      && row.log_date === eggDate && row.occupancy_id === null && Number(row.eggs_produced) === 160 + 20 * index),
    'DAILY_IDENTITY');
  }
  await assertReferencesClear(m);
  const snapshotSha256 = sourceDigest({ case: DONGPENG_TEST_BASELINE_CASE, profiles, dailyRows, batches, ledger, state });
  return { completed, snapshotSha256, profiles, dailyRows, batches, inventory, originalLedgerSha256, frozenControlsSha256 };
}

function summarize(state: Awaited<ReturnType<typeof inspect>>) {
  return { caseReference: DONGPENG_TEST_BASELINE_CASE, completed: state.completed,
    snapshotSha256: state.snapshotSha256, batchCount: state.inventory.length, reportCount: reportIds.length,
    originalLedgerSha256: state.originalLedgerSha256, correctionQuantity: 420 };
}

export async function inspectDongpengTestBaseline(m: EntityManager) { return summarize(await inspect(m)); }

export async function applyDongpengTestBaseline(m: EntityManager, actor: string, actionRef: string,
  expectedSnapshot: string, backupSha256: string) {
  ensure(m.queryRunner?.isTransactionActive, 'TRANSACTION_REQUIRED');
  ensure(/^github:[A-Za-z0-9-]{1,39}$/.test(actor)
    && /^https:\/\/github\.com\/ivanzhao299\/phoenix-erp-v3\/actions\/runs\/[1-9]\d*$/.test(actionRef)
    && /^[a-f0-9]{64}$/.test(expectedSnapshot) && /^[a-f0-9]{64}$/.test(backupSha256), 'ACTOR_OR_EVIDENCE');
  const [packaging] = await m.query("SELECT pg_try_advisory_xact_lock(hashtextextended('packaging-chain:false',0)) AS locked");
  ensure(packaging?.locked, 'PACKAGING_BUSY');
  for (const house of houseCodes) {
    const [held] = await m.query(`SELECT
      pg_try_advisory_xact_lock(hashtext('phoenix:daily-house'),hashtext($1)) AS daily,
      pg_try_advisory_xact_lock(hashtext('phoenix:egg-source-profile'),hashtext($2)) AS policy`,
    [house, `${company}:${house}`]);
    ensure(held?.daily && held?.policy, 'HOUSE_BUSY');
  }
  await lockEggTestCaseReferences(m, [
    'brd_egg_vet_reviews', 'brd_egg_source_receipts', 'production_cutover_scopes',
    'production_physical_handovers', 'production_inbound_documents', 'production_raw_receipts',
    'production_raw_receipt_segments', 'md_egg_source_changes', 'md_egg_source_profiles',
    'md_egg_source_archive_marks', 'md_egg_source_cutover_records', 'md_egg_source_write_control',
    'md_egg_source_house_rollouts', 'md_egg_source_organization_grants', 'wms_dongpeng_test_baseline_debits',
  ]);
  const before = await inspect(m);
  ensure(before.snapshotSha256 === expectedSnapshot, 'STALE_SNAPSHOT');
  if (before.completed) return summarize(before);
  const receipt = {
    caseReference: DONGPENG_TEST_BASELINE_CASE, actorUsername: actor, actionRef, snapshotSha256: expectedSnapshot, backupSha256,
    dailyRows: before.dailyRows.map(row => row.archive), inventory: before.inventory, beforeProfileSnapshot: before.profiles,
    originalLedgerSha256: before.originalLedgerSha256, frozenControlsSha256: before.frozenControlsSha256,
  };
  await recordCutover(m, requestId, 'ARCHIVE', actor, { expectedSnapshot, backupSha256, actionRef }, receipt);
  const [clock] = await m.query("SELECT (clock_timestamp() AT TIME ZONE 'Asia/Vientiane')::date::text AS day");
  for (const [index, item] of before.inventory.entries()) {
    const batch = before.batches[index];
    await m.query(`INSERT INTO wms_dongpeng_test_baseline_debits
      (batch_no, original_ledger_id, prior_qty, prior_available, prior_unit, actor_username, action_ref, cutover_request_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [item.batchNo, item.originalLedgerId, item.qty, item.available, batch.unit, actor, actionRef, requestId]);
    await writeInvLedger(m, { batchNo: item.batchNo, changeType: correction, businessType: correction,
      qtyChange: -Number(item.qty), operator: actor, refNo: DONGPENG_TEST_BASELINE_CASE, note: actionRef,
      companyCode: company, warehouseCode: warehouse, locationCode: batch.location_code, skuCode: batch.sku_code,
      qualityGrade: batch.quality_grade, unit: batch.unit, costChange: null, logDate: clock.day });
    const changed = await m.query(`WITH changed AS (
      UPDATE inv_batches SET qty=0,qty_available=0,updated_at=clock_timestamp()
      WHERE batch_no=$1 AND qty=$2::numeric AND qty_available=$3::numeric RETURNING batch_no
    ) SELECT batch_no FROM changed`, [item.batchNo, item.qty, item.available]);
    ensure(changed.length === 1, 'BATCH_CHANGED_DURING_APPLY');
  }
  const moved = await m.query(`WITH moved AS (
    DELETE FROM brd_daily_logs WHERE id=ANY($1::bigint[]) RETURNING id
  ) SELECT id FROM moved`, [reportIds]);
  ensure(moved.length === reportIds.length, 'DAILY_CHANGED_DURING_APPLY');
  await applyDongpengProfiles(m);
  await m.query(`INSERT INTO md_egg_source_archive_marks(change_id,batch_id,archived)
    SELECT id,$2,true FROM unnest($1::uuid[]) id`, [testChangeIds, requestId]);
  await m.query('SET CONSTRAINTS ALL IMMEDIATE');
  const after = await inspect(m);
  ensure(after.completed && after.frozenControlsSha256 === before.frozenControlsSha256, 'POSTCONDITION');
  return summarize(after);
}
