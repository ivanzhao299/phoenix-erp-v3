import { createHash } from 'node:crypto';
import type { EntityManager } from 'typeorm';
import { laoInventoryDay } from './egg-daily-report';
import { EGG_TEST_CASE, EGG_TEST_CASE_LEGACY_LEDGER } from './egg-test-case-manifest';
import { cancelEggTestCaseOutbound, EGG_TEST_CASE_OUTBOUND } from './egg-test-case-outbound';
import { assertEggTestCaseReferencesClear, lockEggTestCaseReferences } from './egg-test-case-references';
import { writeInvLedger } from './inventory-ledger.writer';
import { INV_LEDGER_CHANGE_TYPE } from './inv-ledger-change-types';

const correction = INV_LEDGER_CHANGE_TYPE.TEST_INVENTORY_CORRECTION;
const batchNos = EGG_TEST_CASE.batches.map(batch => batch.batchNo);

type Target = typeof EGG_TEST_CASE.batches[number];
type Batch = {
  batch_no: string;
  company_code: string;
  warehouse_code: string;
  egg_date: string;
  house: string | null;
  profile_house: string | null;
  source_type: string;
  source_no: string | null;
  status: string;
  qty: string;
  qty_available: string;
  unit: string | null;
  unit_cost: string | null;
  material_code: string | null;
  sku_code: string | null;
  quality_grade: string | null;
  location_code: string | null;
  store_code: string | null;
  expire_date: string | null;
  writable: boolean;
  no_recognized_flock: boolean;
};
type Ledger = {
  id: string;
  change_type: string;
  business_type: string | null;
  qty_change: string;
  cost_change: string | null;
  batch_no: string;
  company_code: string;
  warehouse_code: string;
  ref_no: string;
  operator: string;
  fact_digest: string;
};
type Debit = {
  batch_no: string; prior_qty: string; prior_available: string;
  actor_username: string; action_ref: string;
};

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const exactQuantity = (raw: string | null) => {
  if (raw === null || !/^-?\d+(?:\.\d{1,3})?$/.test(raw)) throw new Error('EGG_TEST_CASE_INVALID_QUANTITY');
  const milli = Number(raw) * 1000;
  if (!Number.isSafeInteger(Math.round(milli))) throw new Error('EGG_TEST_CASE_INVALID_QUANTITY');
  return Math.round(milli);
};

export function validateEggTestCaseBatch(target: Target, batch: Batch, original: Ledger[]) {
  const house = `HOUSE-${target.houseCode}`;
  const reviewed = EGG_TEST_CASE_LEGACY_LEDGER[target.batchNo];
  const withoutSource = reviewed?.withoutSource;
  const zeroBalance = exactQuantity(batch.qty) === 0 && exactQuantity(batch.qty_available) === 0;
  if (batch.company_code !== target.companyCode || batch.warehouse_code !== target.warehouseCode ||
    batch.egg_date !== target.eggDate || batch.status !== target.status || batch.source_type !== 'TEMP_PRODUCTION' ||
    (withoutSource ? batch.source_no !== null || !zeroBalance : !batch.source_no) ||
    batch.unit !== null || batch.material_code !== null ||
    (batch.house !== house && batch.profile_house !== target.houseCode) ||
    (batch.house !== null && batch.house !== house) ||
    (batch.profile_house !== null && batch.profile_house !== target.houseCode) ||
    (batch.unit_cost !== null && Number(batch.unit_cost) !== 0)) {
    throw new Error(`EGG_TEST_CASE_BATCH_IDENTITY:${target.batchNo}`);
  }
  // Old aliases and scheduler expiry entries stay in the full history digest.
  // Only the reviewed rows with different warehouse/company codes are excluded from physical reconciliation.
  const inWarehouse = (row: Ledger) => row.company_code === batch.company_code && row.warehouse_code === batch.warehouse_code;
  const outsideWarehouse = original.filter(row => !inWarehouse(row));
  const expectedOutside = reviewed?.outsideWarehouse ?? [];
  if (outsideWarehouse.length !== expectedOutside.length || expectedOutside.some(([id, fact]) =>
    !outsideWarehouse.some(row => row.id === id && row.fact_digest === fact))) {
    throw new Error(`EGG_TEST_CASE_LEGACY_LEDGER_SCOPE:${target.batchNo}`);
  }
  const stockLedger = original.filter(inWarehouse);
  const receipts = stockLedger.filter(row => row.change_type === 'TEMP_PRODUCTION_INBOUND');
  const [receipt] = receipts;
  if (receipts.length !== 1 || !receipt ||
    (withoutSource ? receipt.id !== withoutSource.inbound[0] || receipt.fact_digest !== withoutSource.inbound[1]
      : receipt.ref_no !== batch.source_no || receipt.id !== String(target.inboundLedgerId)) ||
    exactQuantity(receipt.qty_change) <= 0 ||
    stockLedger.some(row => (row.cost_change !== null && Number(row.cost_change) !== 0) ||
      (row.change_type !== 'TEMP_PRODUCTION_INBOUND' &&
        (row.change_type !== 'TEMP_PRODUCTION_REVERSAL' || exactQuantity(row.qty_change) >= 0)))) {
    throw new Error(`EGG_TEST_CASE_ORIGINAL_LEDGER:${target.batchNo}`);
  }
  const net = stockLedger.reduce((sum, row) => sum + exactQuantity(row.qty_change), 0);
  if (withoutSource && (stockLedger.length !== 2 || net !== 0 || !stockLedger.some(row =>
    row.change_type === 'TEMP_PRODUCTION_REVERSAL' &&
    row.id === withoutSource.reversal[0] && row.fact_digest === withoutSource.reversal[1]))) {
    throw new Error(`EGG_TEST_CASE_LEGACY_REVERSAL:${target.batchNo}`);
  }
  if (!(zeroBalance && net === 0) && (!batch.writable || !batch.no_recognized_flock)) {
    throw new Error(`EGG_TEST_CASE_STOCK_ADMISSION:${target.batchNo}`);
  }
  return net;
}

async function inspectCase(manager: EntityManager, lock: boolean) {
  // The writable predicate takes production locks. A read-only preview checks admission;
  // the transaction checks actual writability before accepting the preview's snapshot.
  const eligibilityPredicate = lock ? 'official_inventory_writable' : 'official_inventory_allows';
  const [order] = await manager.query(
    `SELECT status, md5(to_jsonb(o)::text) AS fact_digest FROM wms_outbound o
      WHERE outbound_no=$1${lock ? ' FOR UPDATE' : ''}`, [EGG_TEST_CASE.outboundNo],
  ) as Array<{ status: string; fact_digest: string }>;
  if (!order || !['PENDING', 'CANCELLED'].includes(order.status)) throw new Error('EGG_TEST_CASE_OUTBOUND_STATE');
  const batches = await manager.query(
    `SELECT b.batch_no,b.company_code,b.warehouse_code,b.egg_date::text,b.collection_batch_ref AS house,
      b.source_profile_snapshot->0->>'houseCode' AS profile_house,b.source_type,b.source_no,b.status,
      b.qty::text,b.qty_available::text,b.unit,b.unit_cost::text,b.material_code,b.sku_code,
      b.quality_grade,b.location_code,b.store_code,b.expire_date::text,
      ${eligibilityPredicate}(b.batch_no,b.company_code,b.warehouse_code,b.product_code,b.sku_code,b.material_code) AS writable,
      vet_egg_batch_held(b.batch_no) AND NOT EXISTS (
        SELECT 1 FROM vet_egg_batch_sources(b.batch_no) s WHERE s.flock_no IS NOT NULL
      ) AS no_recognized_flock
      FROM inv_batches b WHERE b.batch_no=ANY($1) ORDER BY b.batch_no${lock ? ' FOR UPDATE OF b' : ''}`, [batchNos],
  ) as Batch[];
  if (batches.length !== batchNos.length) throw new Error('EGG_TEST_CASE_BATCH_COUNT');
  const ledger = await manager.query(
    `SELECT l.id::text,l.change_type,l.business_type,l.qty_change::text,l.cost_change::text,
      l.batch_no,l.company_code,l.warehouse_code,l.ref_no,l.operator,md5(to_jsonb(l)::text) AS fact_digest
      FROM inv_ledger l WHERE btrim(l.batch_no)=ANY($1) OR l.ref_no=$2 ORDER BY l.id`, [batchNos, EGG_TEST_CASE.reference],
  ) as Ledger[];
  if (ledger.some(row => !batchNos.some(batchNo => batchNo === row.batch_no))) throw new Error('EGG_TEST_CASE_LEDGER_SCOPE');
  const debits = await manager.query(
    'SELECT batch_no,prior_qty::text,prior_available::text,actor_username,action_ref FROM wms_egg_test_case_debits ORDER BY batch_no',
  ) as Debit[];
  await assertEggTestCaseReferencesClear(manager);
  const completed = order.status === 'CANCELLED';
  const cancellation = await manager.query(
    `SELECT user_name,after_value->>'actionRef' AS action_ref,md5(to_jsonb(a)::text) AS fact_digest
      FROM sys_audit_log a
      WHERE entity_id=$1 AND action=$2 AND entity_type=$3
        AND user_id=0 AND user_agent='github-actions'
        AND before_value->>'status'='PENDING' AND after_value->>'status'='CANCELLED'
        AND before_value->>'actionRef'=after_value->>'actionRef'
        AND (before_value-'status')=(after_value-'status')
        AND before_value->>'type'='SALE' AND before_value->>'batchNo'=$4 AND before_value->>'warehouseCode'=$5
        AND before_value->>'companyCode'='COMP-LAO-AGRI'
        AND before_value->>'qty' IN ('1890000', '1890000.000')`,
    [EGG_TEST_CASE.outboundNo, EGG_TEST_CASE_OUTBOUND.auditAction, EGG_TEST_CASE_OUTBOUND.auditEntityType,
      EGG_TEST_CASE_OUTBOUND.batchNo, EGG_TEST_CASE_OUTBOUND.warehouseCode],
  ) as Array<{ user_name: string; action_ref: string; fact_digest: string }>;
  if (cancellation.length !== (completed ? 1 : 0)) throw new Error('EGG_TEST_CASE_CANCELLATION_RECEIPT');
  const targets = EGG_TEST_CASE.batches.map(target => {
    const batch = batches.find(row => row.batch_no === target.batchNo)!;
    const rows = ledger.filter(row => row.batch_no === target.batchNo);
    const original = rows.filter(row => row.change_type !== correction);
    const acknowledgement = debits.find(row => row.batch_no === target.batchNo);
    const corrections = rows.filter(row => row.change_type === correction);
    const net = validateEggTestCaseBatch(target, batch, original);
    const quantity = exactQuantity(batch.qty);
    const available = exactQuantity(batch.qty_available);
    if (net < 0 || net > target.quantity * 1000 ||
      (!completed && (quantity !== net || available !== (batch.status === 'AVAILABLE' ? quantity : 0))) ||
      (completed && (quantity !== 0 || available !== 0)) ||
      original.some(row => row.ref_no === EGG_TEST_CASE.reference)) {
      throw new Error(`EGG_TEST_CASE_REMAINING_QUANTITY:${target.batchNo}`);
    }
    const postingRequired = completed && net > 0;
    if (postingRequired) {
      const [entry] = corrections;
      if (!acknowledgement || corrections.length !== 1 || !entry ||
        entry.ref_no !== EGG_TEST_CASE.reference || entry.business_type !== correction ||
        entry.operator !== acknowledgement.actor_username || exactQuantity(entry.qty_change) !== -net ||
        exactQuantity(acknowledgement.prior_qty) !== net || entry.cost_change !== null ||
        acknowledgement.action_ref !== cancellation[0].action_ref ||
        acknowledgement.actor_username !== cancellation[0].user_name ||
        exactQuantity(acknowledgement.prior_available) !== (batch.status === 'AVAILABLE' ? net : 0) ||
        entry.company_code !== batch.company_code || entry.warehouse_code !== batch.warehouse_code) {
        throw new Error(`EGG_TEST_CASE_POSTING_RECEIPT:${target.batchNo}`);
      }
    } else if (acknowledgement || corrections.length) {
      throw new Error(`EGG_TEST_CASE_UNEXPECTED_POSTING:${target.batchNo}`);
    }
    return { batch, quantity, net, original: original.map(row => [row.id, row.fact_digest]) };
  });
  const originalLedgerSha256 = digest(targets.map(target => target.original));
  const snapshotSha256 = digest({ order, cancellation, originalLedgerSha256, batches, debits, ledger });
  const summary = EGG_TEST_CASE.batches.reduce<Record<string, { batches: number; quantity: number; skipped: number }>>((totals, target) => {
    const row = targets.find(found => found.batch.batch_no === target.batchNo)!;
    const total = totals[target.warehouseCode] ??= { batches: 0, quantity: 0, skipped: 0 };
    total.batches += 1;
    total.quantity += row.net / 1000;
    if (row.net === 0) total.skipped += 1;
    return totals;
  }, {});
  return { targets, snapshotSha256, originalLedgerSha256, completed, summary };
}

export async function inspectEggTestCase(manager: EntityManager) {
  const { targets: _targets, ...proof } = await inspectCase(manager, false);
  return proof;
}

export async function applyEggTestCase(manager: EntityManager, actor: string, actionRef: string, expectedSnapshot: string) {
  if (!manager.queryRunner?.isTransactionActive) throw new Error('EGG_TEST_CASE_TRANSACTION_REQUIRED');
  await lockEggTestCaseReferences(manager);
  const before = await inspectCase(manager, true);
  if (before.snapshotSha256 !== expectedSnapshot) throw new Error('EGG_TEST_CASE_STALE_SNAPSHOT');
  if (!before.completed) {
    await cancelEggTestCaseOutbound(manager, actor, actionRef);
    for (const { batch, quantity } of before.targets) {
      if (quantity === 0) continue;
      await manager.query(`INSERT INTO wms_egg_test_case_debits
        (batch_no,company_code,warehouse_code,outbound_no,prior_qty,prior_available,actor_username,action_ref)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [batch.batch_no, batch.company_code, batch.warehouse_code, EGG_TEST_CASE.outboundNo, batch.qty, batch.qty_available, actor, actionRef]);
      await writeInvLedger(manager, {
        batchNo: batch.batch_no, changeType: correction, businessType: correction, qtyChange: -quantity / 1000,
        operator: actor, refNo: EGG_TEST_CASE.reference, note: EGG_TEST_CASE.authorization,
        warehouseCode: batch.warehouse_code, companyCode: batch.company_code, unit: batch.unit,
        skuCode: batch.sku_code, qualityGrade: batch.quality_grade, batchExpireDate: batch.expire_date,
        storeCode: batch.store_code === batch.company_code ? null : batch.store_code,
        locationCode: batch.location_code, costChange: null,
        logDate: laoInventoryDay(new Date()),
      });
      const changed = await manager.query(`WITH changed AS (
        UPDATE inv_batches SET qty=0,qty_available=0,updated_at=clock_timestamp()
        WHERE batch_no=$1 AND qty=$2::numeric AND qty_available=$3::numeric RETURNING batch_no
      ) SELECT batch_no FROM changed`, [batch.batch_no, batch.qty, batch.qty_available]) as Array<{ batch_no: string }>;
      if (changed.length !== 1) throw new Error(`EGG_TEST_CASE_BATCH_CHANGED:${batch.batch_no}`);
    }
  }
  await manager.query('SET CONSTRAINTS ALL IMMEDIATE');
  const after = await inspectEggTestCase(manager);
  if (!after.completed || after.originalLedgerSha256 !== before.originalLedgerSha256) {
    throw new Error('EGG_TEST_CASE_VERIFY_FAILED');
  }
  return { ...after, applied: !before.completed };
}
