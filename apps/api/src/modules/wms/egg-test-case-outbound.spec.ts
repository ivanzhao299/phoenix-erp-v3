import { ConflictException, ForbiddenException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { cancelEggTestCaseOutbound } from './egg-test-case-outbound';

type Query = (sql: string, params?: unknown[]) => Promise<unknown[]>;

function manager(query: Query, active = true): EntityManager {
  return { query, queryRunner: { isTransactionActive: active } } as unknown as EntityManager;
}

function currentOrder(overrides: Record<string, unknown> = {}) {
  return {
    id: '44', outbound_no: 'WO-86968808', status: 'PENDING', type: 'SALE',
    batch_no: 'EGG-20261008-00001', company_code: 'COMP-LAO-AGRI', warehouse_code: 'LPH_MS_EGG_FARM',
    qty: '1890000.000', source_system: 'ERP', sync_status: 'ERP_ONLY',
    source_order_id: null, source_order_no: null, external_document_id: null,
    external_document_no: null, ...overrides,
  };
}

function baselineQuery(order = currentOrder(), auditRows: unknown[] = []) {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const query: Query = async (sql, params) => {
    calls.push({ sql, params });
    if (/FROM wms_outbound/.test(sql) && /FOR UPDATE/.test(sql)) return order ? [order] : [];
    if (/FROM sys_audit_log/.test(sql)) return auditRows;
    if (/FROM wms_outbound_items/.test(sql)) return [{ count: 0 }];
    if (/FROM inv_ledger WHERE ref_no/.test(sql)) return [{ count: 0 }];
    if (/chanjet_writeback_outbox/.test(sql)) return [{ inventory_refs: 0, voucher_refs: 0, outbox_refs: 0 }];
    if (/UPDATE wms_outbound/.test(sql)) return [{ ...order, status: 'CANCELLED' }];
    if (/INSERT INTO sys_audit_log/.test(sql)) return [];
    throw new Error(`Unexpected query: ${sql}`);
  };
  return { query, calls };
}

const ref = 'https://github.com/ivanzhao299/phoenix-erp-v3/actions/runs/47043021069';

describe('cancelEggTestCaseOutbound', () => {
  it('keeps the original row and writes an actor-bound audit entry in the transaction', async () => {
    const fake = baselineQuery();
    await cancelEggTestCaseOutbound(manager(fake.query), 'github:codex-cleanup', ref);
    expect(fake.calls.some(call => /UPDATE wms_outbound/.test(call.sql))).toBe(true);
    expect(fake.calls.some(call => /DELETE FROM wms_outbound/.test(call.sql))).toBe(false);
    const audit = fake.calls.find(call => /INSERT INTO sys_audit_log/.test(call.sql));
    expect(audit?.sql).toContain('user_agent');
    expect(audit?.params?.slice(0, 5)).toEqual([0, 'github:codex-cleanup', 'EGG_TEST_CASE_OUTBOUND_CANCELLED', 'WMS_OUTBOUND_EGG_TEST_CASE', 'WO-86968808']);
  });

  it('rejects use outside an active transaction', async () => {
    await expect(cancelEggTestCaseOutbound(manager(async () => [], false), 'github:codex-cleanup', ref))
      .rejects.toThrow(ConflictException);
  });

  it('rejects an invalid action reference before database access', async () => {
    const fake = baselineQuery();
    await expect(cancelEggTestCaseOutbound(manager(fake.query), 'github:codex-cleanup', 'free-form'))
      .rejects.toThrow(ForbiddenException);
    expect(fake.calls).toHaveLength(0);
  });

  it('rejects a caller that is not the controlled GitHub principal', async () => {
    let first = true;
    const query: Query = async sql => {
      if (first && /FROM sys_user/.test(sql)) { first = false; return []; }
      throw new Error('actor validation should stop before other queries');
    };
    await expect(cancelEggTestCaseOutbound(manager(query), 'maintainer', ref))
      .rejects.toThrow(ForbiddenException);
  });

  it('rejects a changed outbound identity', async () => {
    const fake = baselineQuery(currentOrder({ qty: '900' }));
    await expect(cancelEggTestCaseOutbound(manager(fake.query), 'github:codex-cleanup', ref))
      .rejects.toThrow('EGG_TEST_OUTBOUND_IDENTITY_CHANGED');
  });

  it('rejects a changed batch, status or external document source', async () => {
    for (const order of [
      currentOrder({ batch_no: 'OTHER' }),
      currentOrder({ company_code: 'OTHER' }),
      currentOrder({ status: 'DONE' }),
      currentOrder({ external_document_no: 'EXT-1' }),
      currentOrder({ order_no: 'SO-1' }),
      currentOrder({ ref_no: 'REF-1' }),
      currentOrder({ destination_customer_code: 'CUST-1' }),
    ]) {
      const fake = baselineQuery(order);
      await expect(cancelEggTestCaseOutbound(manager(fake.query), 'github:codex-cleanup', ref))
        .rejects.toThrow('EGG_TEST_OUTBOUND_IDENTITY_CHANGED');
    }
  });

  it('rejects a row with items or posted ledger movements', async () => {
    const items = baselineQuery();
    items.query = async (sql, params) => {
      items.calls.push({ sql, params });
        if (/FROM wms_outbound/.test(sql) && /FOR UPDATE/.test(sql)) return [currentOrder()];
      if (/FROM sys_audit_log/.test(sql)) return [];
      if (/FROM wms_outbound_items/.test(sql)) return [{ count: 1 }];
      return [];
    };
    await expect(cancelEggTestCaseOutbound(manager(items.query), 'github:codex-cleanup', ref))
      .rejects.toThrow('EGG_TEST_OUTBOUND_HAS_POSTED_INVENTORY');
  });

  it('rejects an alternate inventory, voucher or writeback reference', async () => {
    const fake = baselineQuery();
    fake.query = async (sql, params) => {
      fake.calls.push({ sql, params });
        if (/FROM wms_outbound/.test(sql) && /FOR UPDATE/.test(sql)) return [currentOrder()];
      if (/FROM sys_audit_log/.test(sql)) return [];
      if (/FROM wms_outbound_items/.test(sql)) return [{ count: 0 }];
      if (/FROM inv_ledger WHERE ref_no/.test(sql)) return [{ count: 0 }];
      if (/chanjet_writeback_outbox/.test(sql)) return [{ inventory_refs: 0, voucher_refs: 1, outbox_refs: 0 }];
      return [];
    };
    await expect(cancelEggTestCaseOutbound(manager(fake.query), 'github:codex-cleanup', ref))
      .rejects.toThrow('EGG_TEST_OUTBOUND_HAS_DOWNSTREAM_OR_FINANCIAL_REFERENCE');
  });

  it('stops on a compare-and-set race', async () => {
    const fake = baselineQuery();
    fake.query = async (sql, params) => {
      fake.calls.push({ sql, params });
        if (/FROM wms_outbound/.test(sql) && /FOR UPDATE/.test(sql)) return [currentOrder()];
      if (/FROM sys_audit_log/.test(sql)) return [];
      if (/FROM wms_outbound_items/.test(sql) || /FROM inv_ledger WHERE ref_no/.test(sql)) return [{ count: 0 }];
      if (/chanjet_writeback_outbox/.test(sql)) return [{ inventory_refs: 0, voucher_refs: 0, outbox_refs: 0 }];
      if (/UPDATE wms_outbound/.test(sql)) return [];
      throw new Error(`Unexpected query: ${sql}`);
    };
    await expect(cancelEggTestCaseOutbound(manager(fake.query), 'github:codex-cleanup', ref))
      .rejects.toThrow('EGG_TEST_OUTBOUND_CANCEL_RACE');
  });

  it('treats a replay as idempotent only when its exact audit record matches', async () => {
    const audit = [{ user_id: '0', user_name: 'github:codex-cleanup', user_agent: 'github-actions', action: 'EGG_TEST_CASE_OUTBOUND_CANCELLED',
      entity_type: 'WMS_OUTBOUND_EGG_TEST_CASE', entity_id: 'WO-86968808',
      before_value: { actionRef: ref, status: 'PENDING', type: 'SALE', batchNo: 'EGG-20261008-00001', companyCode: 'COMP-LAO-AGRI', warehouseCode: 'LPH_MS_EGG_FARM', qty: '1890000.000' },
      after_value: { actionRef: ref, status: 'CANCELLED', type: 'SALE', batchNo: 'EGG-20261008-00001', companyCode: 'COMP-LAO-AGRI', warehouseCode: 'LPH_MS_EGG_FARM', qty: '1890000.000' } }];
    const fake = baselineQuery(currentOrder({ status: 'CANCELLED' }), audit);
    await expect(cancelEggTestCaseOutbound(manager(fake.query), 'github:another-run', 'https://github.com/ivanzhao299/phoenix-erp-v3/actions/runs/47043099999')).resolves.toBeUndefined();
    expect(fake.calls.some(call => /UPDATE wms_outbound/.test(call.sql))).toBe(false);

    const mismatch = baselineQuery(currentOrder({ status: 'CANCELLED' }), [{ ...audit[0], user_id: '8' }]);
    await expect(cancelEggTestCaseOutbound(manager(mismatch.query), 'github:another-run', 'https://github.com/ivanzhao299/phoenix-erp-v3/actions/runs/47043099999'))
      .rejects.toThrow('EGG_TEST_OUTBOUND_CANCELLED_WITHOUT_MATCHING_AUDIT');
  });
});
