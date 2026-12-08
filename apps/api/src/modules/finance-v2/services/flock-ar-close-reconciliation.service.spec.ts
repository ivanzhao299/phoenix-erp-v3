import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { ClsService } from 'nestjs-cls';
import type { DataSource } from 'typeorm';
import { FlockArCloseReconciliationService } from './flock-ar-close-reconciliation.service';

describe('FlockArCloseReconciliationService', () => {
  const scope = { dataScope: { isGlobal: false, allowedCompanyCodes: ['COMP-LAO-AGRI'] } };

  function fixture() {
    const manager = {
      query: jest.fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ invoiceCount: 2 }])
        .mockResolvedValueOnce([{
          receiptRecordCount: 4,
          receiptsWithInboundCashEvidenceCount: 3,
          receiptRecordsWithoutInboundCashEvidenceCount: 1,
          allocationCount: 3,
          arReceiptCashTransactionCount: 3,
          postedReceiptsMissingAllocationCount: 0,
          postedReceiptAllocationMismatchCount: 0,
          postedReceiptAllocationBrokenLinkCount: 0,
          postedReceiptCashTransactionOutsideMonthCount: 0,
          postedReceiptCashTransactionMismatchCount: 0,
          flockFxReceiptsMissingEventCount: 0,
        }])
        .mockResolvedValueOnce([{
          cashTransactionCount: 4,
          arReceiptCashTransactionCount: 3,
          orphanArReceiptCashTransactionCount: 0,
        }])
        .mockResolvedValueOnce([{ flockFxEventCount: 2, flockFxEventsWithBrokenLinkCount: 0 }])
        .mockResolvedValueOnce([{ arLedgerSnapshotCount: 5 }]),
    };
    type TestManager = typeof manager;
    const dataSource = {
      transaction: jest.fn(async (_isolation: string, callback: (tx: TestManager) => unknown) => callback(manager)),
    };
    const cls = { get: jest.fn((key: string) => scope[key as keyof typeof scope]) };
    return {
      service: new FlockArCloseReconciliationService(dataSource as unknown as DataSource, cls as unknown as ClsService),
      dataSource,
      manager,
      cls,
    };
  }

  it('returns a read-only evidence preflight with Vientiane month bounds and explicit close blockers', async () => {
    const { service, dataSource, manager } = fixture();

    const result = await service.preflight('COMP-LAO-AGRI', '2026-12');

    expect(result).toMatchObject({
      companyCode: 'COMP-LAO-AGRI',
      periodMonth: '2026-12',
      timeZone: 'Asia/Vientiane',
      baseCurrency: 'CNY',
      periodBounds: {
        startsAt: '2026-12-01T00:00:00+07:00',
        endsAtExclusive: '2027-01-01T00:00:00+07:00',
      },
      counts: {
        invoiceCount: 2,
        receiptRecordCount: 4,
        receiptsWithInboundCashEvidenceCount: 3,
        receiptRecordsWithoutInboundCashEvidenceCount: 1,
        allocationCount: 3,
        cashTransactionCount: 4,
        arReceiptCashTransactionCount: 3,
        flockFxEventCount: 2,
        arLedgerSnapshotCount: 5,
      },
      integrity: {
        postedReceiptsMissingAllocationCount: 0,
        postedReceiptAllocationMismatchCount: 0,
        postedReceiptAllocationBrokenLinkCount: 0,
        postedReceiptCashTransactionOutsideMonthCount: 0,
        postedReceiptCashTransactionMismatchCount: 0,
        flockFxReceiptsMissingEventCount: 0,
        flockFxEventsWithBrokenLinkCount: 0,
        orphanArReceiptCashTransactionCount: 0,
      },
      readiness: 'BLOCKED',
      blockers: [
        'AR_CLOSE_SNAPSHOT_NOT_VERIFIED',
        'CASH_CLOSE_NOT_RECONCILED',
        'GL_VOUCHER_LINKAGE_UNAVAILABLE',
      ],
    });

    expect(dataSource.transaction).toHaveBeenCalledWith('REPEATABLE READ', expect.any(Function));
    expect(manager.query).toHaveBeenCalledTimes(6);
    expect(manager.query).toHaveBeenNthCalledWith(1, 'SET TRANSACTION READ ONLY');
    const sql = manager.query.mock.calls.map(([query]) => query).join('\n');
    expect(sql).toContain('AT TIME ZONE $4');
    for (const [statement, params] of manager.query.mock.calls.slice(1)) {
      if (statement.includes('AT TIME ZONE $4')) expect(params[3]).toBe('Asia/Vientiane');
      else expect(params).toEqual(['COMP-LAO-AGRI', '2026-12-01', '2027-01-01']);
    }
    expect(sql).not.toMatch(/current_balance|balance_after|balance_amount_base/);
    expect(manager.query.mock.calls.slice(1).every(([query]) => /^\s*(SELECT|WITH)\b/i.test(query))).toBe(true);
  });

  it('fails closed when the caller lacks the requested company scope', async () => {
    const { service, dataSource, cls } = fixture();
    cls.get.mockReturnValue({ isGlobal: false, allowedCompanyCodes: ['COMP-LAO-XINGCHI'] } as never);

    await expect(service.preflight('COMP-LAO-AGRI', '2026-12')).rejects.toBeInstanceOf(ForbiddenException);
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('rejects malformed periods before querying', async () => {
    const { service, dataSource } = fixture();

    await expect(service.preflight('COMP-LAO-AGRI', '2026-13')).rejects.toBeInstanceOf(BadRequestException);
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });
});
