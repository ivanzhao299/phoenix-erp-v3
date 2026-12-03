import { ConflictException, ForbiddenException } from '@nestjs/common';
import { EntityManager } from 'typeorm';

/** Fixed one-time cleanup target. Keep this independent from request input. */
export const EGG_TEST_CASE_OUTBOUND = Object.freeze({
  outboundNo: 'WO-86968808',
  batchNo: 'EGG-20261008-00001',
  warehouseCode: 'LPH_MS_EGG_FARM',
  type: 'SALE',
  originalStatus: 'PENDING',
  originalQty: '1890000.000',
  auditAction: 'EGG_TEST_CASE_OUTBOUND_CANCELLED',
  auditEntityType: 'WMS_OUTBOUND_EGG_TEST_CASE',
});

// Bind the audit/idempotency key to the controlled GitHub Actions run ID.
const actionRefPattern = /^https:\/\/github\.com\/ivanzhao299\/phoenix-erp-v3\/actions\/runs\/[1-9]\d*$/;

/**
 * Cancel the reviewed UAT-only standalone sale outbound while preserving its row.
 * Caller must supply the EntityManager from the fixed-case run transaction. The
 * function locks and rechecks the exact order, stock references, finance references,
 * and controlled runner identity before performing a status-only compare-and-set.
 */
export async function cancelEggTestCaseOutbound(
  manager: EntityManager,
  actorUsername: string,
  actionRef: string,
): Promise<void> {
  if (!manager.queryRunner?.isTransactionActive) {
    throw new ConflictException('EGG_TEST_OUTBOUND_TRANSACTION_REQUIRED');
  }
  const principal = actorUsername.trim();
  if (!/^github:[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(principal)) {
    throw new ForbiddenException('EGG_TEST_OUTBOUND_CONTROLLED_ACTOR_REQUIRED');
  }
  if (!actionRefPattern.test(actionRef)) {
    throw new ForbiddenException('EGG_TEST_OUTBOUND_ACTION_REF_INVALID');
  }

  const orders = await manager.query(
    `SELECT o.*
       FROM wms_outbound o
      WHERE o.outbound_no=$1
      FOR UPDATE`,
    [EGG_TEST_CASE_OUTBOUND.outboundNo],
  );
  if (orders.length !== 1) throw new ConflictException('EGG_TEST_OUTBOUND_NOT_FOUND_OR_DUPLICATED');

  const order = orders[0];
  const json = (value: unknown): Record<string, unknown> => {
    if (typeof value === 'string') {
      try { return JSON.parse(value) as Record<string, unknown>; } catch { return {}; }
    }
    return value && typeof value === 'object' ? value as Record<string, unknown> : {};
  };
  const before = json(order);

  const auditRows = await manager.query(
    `SELECT user_id::text AS user_id, user_name, user_agent, action, entity_type, entity_id,
            before_value, after_value
       FROM sys_audit_log
      WHERE action=$1 AND entity_type=$2 AND entity_id=$3
      ORDER BY created_at DESC, user_id DESC`,
    [EGG_TEST_CASE_OUTBOUND.auditAction, EGG_TEST_CASE_OUTBOUND.auditEntityType,
      EGG_TEST_CASE_OUTBOUND.outboundNo],
  );
  if (String(before.status ?? '').toUpperCase() === 'CANCELLED') {
    if (auditRows.length === 1 && matchesRecordedCancellation(auditRows[0])) return;
    throw new ConflictException('EGG_TEST_OUTBOUND_CANCELLED_WITHOUT_MATCHING_AUDIT');
  }
  if (auditRows.length) throw new ConflictException('EGG_TEST_OUTBOUND_CANCEL_AUDIT_ALREADY_EXISTS');

  assertExactTestOutbound(before);

  const [items] = await manager.query(
    `SELECT count(*)::int AS count FROM wms_outbound_items WHERE outbound_no=$1`,
    [EGG_TEST_CASE_OUTBOUND.outboundNo],
  );
  const [ledger] = await manager.query(
    `SELECT count(*)::int AS count FROM inv_ledger WHERE ref_no=$1`,
    [EGG_TEST_CASE_OUTBOUND.outboundNo],
  );
  if (Number(items?.count) !== 0 || Number(ledger?.count) !== 0) {
    throw new ConflictException('EGG_TEST_OUTBOUND_HAS_POSTED_INVENTORY');
  }

  const [referenceCounts] = await manager.query(
    `WITH refs AS (
       SELECT DISTINCT value AS ref
         FROM jsonb_each_text(to_jsonb($1::jsonb)) AS fields(key, value)
        WHERE key = ANY(ARRAY['id','order_no','ref_no','source_order_id','source_order_no',
          'external_document_id','external_document_no']) AND NULLIF(BTRIM(value),'') IS NOT NULL
     )
     SELECT
       (SELECT count(*)::int FROM inv_ledger l JOIN refs r ON l.ref_no=r.ref) AS inventory_refs,
       (SELECT count(*)::int FROM chanjet_voucher_drafts d
          WHERE position(to_jsonb($1::jsonb)->>'outbound_no' IN to_jsonb(d)::text)>0
             OR EXISTS(SELECT 1 FROM refs r WHERE length(r.ref)>=5 AND position(r.ref IN to_jsonb(d)::text)>0)) AS voucher_refs,
       (SELECT count(*)::int FROM chanjet_writeback_outbox o
          WHERE position(to_jsonb($1::jsonb)->>'outbound_no' IN to_jsonb(o)::text)>0
             OR EXISTS(SELECT 1 FROM refs r WHERE length(r.ref)>=5 AND position(r.ref IN to_jsonb(o)::text)>0)) AS outbox_refs`,
    [JSON.stringify(before)],
  );
  if (Number(referenceCounts?.inventory_refs) !== 0
    || Number(referenceCounts?.voucher_refs) !== 0
    || Number(referenceCounts?.outbox_refs) !== 0) {
    throw new ConflictException('EGG_TEST_OUTBOUND_HAS_DOWNSTREAM_OR_FINANCIAL_REFERENCE');
  }

  const changed = await manager.query(
    `WITH changed AS (
     UPDATE wms_outbound
        SET status='CANCELLED', updated_at=clock_timestamp()
      WHERE id=$1 AND outbound_no=$2 AND status='PENDING'
        AND type='SALE' AND company_code='COMP-LAO-AGRI' AND warehouse_code='LPH_MS_EGG_FARM'
        AND batch_no='EGG-20261008-00001' AND qty=1890000
      RETURNING *
     ) SELECT * FROM changed`,
    [before.id, EGG_TEST_CASE_OUTBOUND.outboundNo],
  );
  if (changed.length !== 1) throw new ConflictException('EGG_TEST_OUTBOUND_CANCEL_RACE');

  const after = json(changed[0]);
  if (after.status !== 'CANCELLED') throw new ConflictException('EGG_TEST_OUTBOUND_CANCEL_CAS_FAILED');

  await manager.query(
    `INSERT INTO sys_audit_log
       (user_id,user_name,user_agent,action,entity_type,entity_id,before_value,after_value,created_at)
     VALUES($1,$2,'github-actions',$3,$4,$5,$6::jsonb,$7::jsonb,clock_timestamp())`,
    [0, principal, EGG_TEST_CASE_OUTBOUND.auditAction,
      EGG_TEST_CASE_OUTBOUND.auditEntityType, EGG_TEST_CASE_OUTBOUND.outboundNo,
      JSON.stringify({ actionRef, status: before.status, type: before.type,
        batchNo: before.batch_no, companyCode: before.company_code,
        warehouseCode: before.warehouse_code, qty: before.qty }),
      JSON.stringify({ actionRef, status: after.status, type: after.type,
        batchNo: after.batch_no, companyCode: after.company_code,
        warehouseCode: after.warehouse_code, qty: after.qty })],
  );
}

function assertExactTestOutbound(row: Record<string, unknown>): void {
  const exact = String(row.outbound_no) === EGG_TEST_CASE_OUTBOUND.outboundNo
    && String(row.status).toUpperCase() === EGG_TEST_CASE_OUTBOUND.originalStatus
    && String(row.type).toUpperCase() === EGG_TEST_CASE_OUTBOUND.type
    && String(row.company_code) === 'COMP-LAO-AGRI'
    && String(row.batch_no) === EGG_TEST_CASE_OUTBOUND.batchNo
    && String(row.warehouse_code) === EGG_TEST_CASE_OUTBOUND.warehouseCode
    && Number(row.qty) === 1890000
    && String(row.source_system ?? 'ERP') === 'ERP'
    && String(row.sync_status ?? 'ERP_ONLY') === 'ERP_ONLY';
  const hasUnexpectedExternalRef = ['order_no', 'ref_no', 'destination_customer_code',
    'source_order_id','source_order_no','external_document_id','external_document_no']
    .some(key => row[key] != null && String(row[key]).trim() !== '');
  if (!exact || hasUnexpectedExternalRef) throw new ConflictException('EGG_TEST_OUTBOUND_IDENTITY_CHANGED');
}

function matchesRecordedCancellation(row: Record<string, unknown>): boolean {
  const before = parseJson(row.before_value);
  const after = parseJson(row.after_value);
  return row.action === EGG_TEST_CASE_OUTBOUND.auditAction
    && row.entity_type === EGG_TEST_CASE_OUTBOUND.auditEntityType
    && row.entity_id === EGG_TEST_CASE_OUTBOUND.outboundNo
    && String(row.user_id) === '0'
    && /^github:[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(String(row.user_name ?? ''))
    && row.user_agent === 'github-actions'
    && typeof before.actionRef === 'string' && actionRefPattern.test(before.actionRef)
    && before.status === 'PENDING'
    && before.type === 'SALE'
    && before.batchNo === EGG_TEST_CASE_OUTBOUND.batchNo
    && before.companyCode === 'COMP-LAO-AGRI'
    && before.warehouseCode === EGG_TEST_CASE_OUTBOUND.warehouseCode
    && Number(before.qty) === Number(EGG_TEST_CASE_OUTBOUND.originalQty)
    && after.actionRef === before.actionRef
    && after.status === 'CANCELLED';
}

function parseJson(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try { return JSON.parse(value) as Record<string, unknown>; } catch { return {}; }
  }
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}
