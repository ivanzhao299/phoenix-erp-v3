import { ArReceiptsService } from './ar-receipts.service';
import { flockFxToday } from './flock-ar-fx';

describe('ArReceiptsService', () => {
  function buildService() {
    const qr = {
      connect: jest.fn().mockResolvedValue(undefined),
      startTransaction: jest.fn().mockResolvedValue(undefined),
      commitTransaction: jest.fn().mockResolvedValue(undefined),
      rollbackTransaction: jest.fn().mockResolvedValue(undefined),
      release: jest.fn().mockResolvedValue(undefined),
      query: jest.fn(),
    };
    const ds = {
      query: jest.fn(),
      createQueryRunner: jest.fn(() => qr),
    };
    const cls = {
      get: jest.fn((key: string) => {
        if (key === 'user') return { userId: 'u1' };
        if (key === 'dataScope') return { isGlobal: true, allowedCompanyCodes: [] };
        return undefined;
      }),
    };
    const cashAccSvc = {
      applyBalance: jest.fn().mockResolvedValue(112),
    };
    const cashTxnSvc = {
      writeTransaction: jest.fn().mockResolvedValue({ id: 'txn-1' }),
    };
    const service = new ArReceiptsService(
      ds as never,
      cls as never,
      {} as never,
      cashAccSvc as never,
      cashTxnSvc as never,
    );
    return { service, ds, qr, cashAccSvc, cashTxnSvc };
  }

  it('posts to the saved receipt cash account when confirm dto omits receiveAccountId', async () => {
    const { service, ds, qr, cashAccSvc, cashTxnSvc } = buildService();
    jest.spyOn(service, 'findById').mockResolvedValue({ id: '10' } as never);
    ds.query.mockResolvedValueOnce([{
      id: '10',
      receipt_no: 'RCP-202607-00001',
      company_code: 'COMP-LAO-AGRI',
      status: 'DRAFT',
      amount_original: '12.00',
      currency_code: 'CNY',
      exchange_rate: '1',
      received_account_code: 'CA-AR-001',
      customer_name: '测试客户',
    }]);

    qr.query.mockImplementation((sql: string, params: unknown[]) => {
      if (sql.includes("WHERE id=$2 AND status='DRAFT' RETURNING id")) return Promise.resolve([{ id:params[1] }]);
      if (sql.includes('FROM fin_ar_invoices WHERE id = $1 FOR UPDATE')) {
        return Promise.resolve([{
          id: '20',
          ar_no: 'AR-202607-00001',
          balance_amount_original: '12.00',
          currency_code: 'CNY',
          company_code: 'COMP-LAO-AGRI',
        }]);
      }
      if (sql.includes('SELECT amount_original, received_amount_original, status FROM fin_ar_invoices')) {
        return Promise.resolve([{
          amount_original: '12.00',
          received_amount_original: '12.00',
          status: 'OPEN',
        }]);
      }
      if (sql.includes('FROM fin_cash_accounts WHERE account_code = $1 FOR UPDATE')) {
        expect(params).toEqual(['CA-AR-001']);
        return Promise.resolve([{
          id: '30',
          account_code: 'CA-AR-001',
          account_name: '应收测试账户',
          company_code: 'COMP-LAO-AGRI',
          company_name: '测试公司',
          currency_code: 'CNY',
          current_balance: '100.00',
          status: 'ACTIVE',
        }]);
      }
      return Promise.resolve([]);
    });

    await service.confirm('10', {
      allocations: [{ arInvoiceId: '20', allocatedAmountOriginal: 12 }],
    });

    expect(qr.commitTransaction).toHaveBeenCalledTimes(1);
    expect(qr.rollbackTransaction).not.toHaveBeenCalled();
    expect(cashAccSvc.applyBalance).toHaveBeenCalledWith(qr, '30', 12, 'u1');
    expect(cashTxnSvc.writeTransaction).toHaveBeenCalledWith(expect.objectContaining({
      qr,
      accountCode: 'CA-AR-001',
      direction: 'IN',
      sourceType: 'AR_RECEIPT',
      sourceId: '10',
      sourceNo: 'RCP-202607-00001',
      amount: 12,
      balanceAfter: 112,
      createdBy: 'u1',
    }));
  });

  it('uses production-only quote and period for a switched company FX receipt draft', async () => {
    const { service } = buildService();
    const today = flockFxToday();
    const company = 'COMP-FOOD';
    const quotePurposeParams: unknown[][] = [];
    const periodPurposeParams: unknown[][] = [];
    const sqlCalls: string[] = [];
    const manager = {
      query: jest.fn(async (sql: string, params: unknown[] = []) => {
        sqlCalls.push(sql);
        if (sql.includes("to_regclass('fin_flock_ar_currency_runtime_events')")) return [{ ready: true }];
        if (sql.includes("action='ACTIVATED'")) return [{ switched: true }];
        if (sql.includes('SELECT id FROM fin_flock_ar_fx_quotes')) return [{ id: 'invoice-quote' }];
        if (sql.includes('FROM fin_flock_ar_fx_periods')) {
          periodPurposeParams.push(params);
          return [{ version: 3, state: 'OPEN', source_reference: 'go-live' }];
        }
        if (sql.includes('FROM fin_flock_ar_fx_quotes')) {
          quotePurposeParams.push(params);
          return [{ id: 'quote-production', rate: '0.00030000', rate_date: today, revision: 1,
            source_reference: 'finance-approved' }];
        }
        if (sql.includes('SELECT round($1::numeric*$2::numeric,2)::text AS base')) return [{ base: '6.00' }];
        if (sql.includes('INSERT INTO fin_ar_receipts')) return [{ id: '71', receipt_date: today }];
        return [];
      }),
    };
    const transaction = jest.fn(async (callback: (manager: any) => unknown) => callback(manager));
    (service as any).ds.transaction = transaction;

    await (service as any).createFlockFxDraft({
      companyCode: company, customerCode: 'CUS-1', customerName: 'Customer', currencyCode: 'LAK',
      amountOriginal: 20000, receiptDate: today, receivedAccountCode: 'CA-LAK', bankRef: 'BANK-REF-1',
    }, 'FR-71-idempotency', today, 'CNY', 'finance-user', 2000000n);

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(periodPurposeParams[0]?.[2]).toBe('PRODUCTION');
    expect(quotePurposeParams[0]?.[2]).toBe('PRODUCTION');
    expect(sqlCalls.findIndex(sql => sql.includes('flock-ar-currency-policy:')))
      .toBeLessThan(sqlCalls.findIndex(sql => sql.includes("action='ACTIVATED'")));
  });

  it('continues a quote-pinned LAK receivable without requiring current new-invoice eligibility', async () => {
    const { service, ds } = buildService();
    ds.query.mockResolvedValueOnce([{
      id: '81', ar_no: 'AR-FLOCK-11111111-1111-4111-8111-111111111111', company_code: 'COMP-FOOD', customer_code: 'CUS-1',
      currency_code: 'LAK', base_currency: 'CNY', flock_fx_quote_id: 'invoice-quote', invoice_day: '2026-12-08',
    }]).mockResolvedValueOnce([{ id: 'invoice-quote' }]);
    const createFxDraft = jest.spyOn(service as any, 'createFlockFxDraft').mockResolvedValue({ id: 82 });

    await service.create({
      flockInvoiceId: '81', paymentKey: 'b1b8c289-e1ca-4b46-a3ce-312ac1c59c3e',
      companyCode: 'COMP-FOOD', customerCode: 'CUS-1', customerName: 'Customer', currencyCode: 'LAK',
      amountOriginal: 100, receiptDate: '2026-12-08', receivedAccountCode: 'CA-LAK', bankRef: 'REF-81',
      baseCurrency: 'CNY',
    } as never);

    expect(createFxDraft).toHaveBeenCalledWith(expect.any(Object), expect.stringMatching(/^FR-81-/),
      '2026-12-08', 'CNY', 'u1', 10000n);
  });

  it('rejects a foreign-currency delivery receivable without a pinned quote instead of using manual receipt fields', async () => {
    const { service, ds } = buildService();
    ds.query.mockResolvedValueOnce([{
      id: '91', ar_no: 'AR-FLOCK-22222222-2222-4222-8222-222222222222', company_code: 'COMP-FOOD', customer_code: 'CUS-1',
      currency_code: 'LAK', base_currency: 'CNY', flock_fx_quote_id: null,
    }]);

    await expect(service.create({
      flockInvoiceId: '91', paymentKey: 'b1b8c289-e1ca-4b46-a3ce-312ac1c59c3e',
      companyCode: 'COMP-FOOD', customerCode: 'CUS-1', customerName: 'Customer', currencyCode: 'LAK',
      amountOriginal: 100, receiptDate: '2026-12-08', receivedAccountCode: 'CA-LAK', bankRef: 'REF-91',
      baseCurrency: 'LAK', exchangeRate: 1, amountBase: 100,
    } as never)).rejects.toThrow('外币交付应收缺少原始报价快照');
  });

  it('confirms pinned FX receipts with production-only quote and period after company switch-over', async () => {
    const { service, ds } = buildService();
    jest.spyOn(service, 'findById').mockResolvedValue({ id: '72', status: 'CONFIRMED' } as never);
    const today = flockFxToday();
    const company = 'COMP-FOOD';
    const purposeParams: unknown[][] = [];
    const sqlCalls: string[] = [];
    const manager = {
      query: jest.fn(async (sql: string, params: unknown[] = []) => {
        sqlCalls.push(sql);
        if (sql.includes('FROM fin_ar_receipts WHERE id=$1 AND company_code=$2 FOR UPDATE')) return [{
          id: '72', receipt_no: 'FR-72-idempotency', company_code: company, customer_code: 'CUS-1',
          currency_code: 'LAK', base_currency: 'CNY', amount_original: '20000.00', amount_base: '6.00',
          exchange_rate: '0.00030000', flock_fx_quote_id: 'quote-production', receipt_day: today,
          receipt_method: 'CASH', received_account_code: 'CA-LAK', bank_ref: 'PAY-72', status: 'DRAFT',
        }];
        if (sql.includes('FROM fin_ar_invoices WHERE id=$1 FOR UPDATE')) return [{
          id: '72', ar_no: 'AR-FLOCK-33333333-3333-4333-8333-333333333333', company_code: company,
          customer_code: 'CUS-1', currency_code: 'LAK', base_currency: 'CNY', flock_fx_quote_id: 'invoice-quote',
          invoice_day: today, project_code: null, status: 'OPEN', balance_amount_original: '20000.00',
          balance_amount_base: '6.00',
        }];
        if (sql.includes("to_regclass('fin_flock_ar_currency_runtime_events')")) return [{ ready: true }];
        if (sql.includes("action='ACTIVATED'")) return [{ switched: true }];
        if (sql.includes('SELECT id FROM fin_flock_ar_fx_quotes')) return [{ id: 'invoice-quote' }];
        if (sql.includes('FROM fin_flock_ar_fx_periods')) {
          purposeParams.push(params);
          return [{ version: 3, state: 'OPEN', source_reference: 'go-live' }];
        }
        if (sql.includes('SELECT 1 FROM fin_flock_ar_fx_events')) return [];
        if (sql.includes('FROM fin_flock_ar_fx_quotes')) {
          purposeParams.push(params);
          return [{ id: 'quote-production', rate: '0.00030000', rate_date: today, revision: 1,
            source_reference: 'finance-approved' }];
        }
        if (sql.includes('WITH measured AS')) return [{ cash_base: '6.00', ar_release_base: '6.00', fx_difference: '0.00' }];
        if (sql.includes('FROM fin_cash_accounts WHERE account_code=$1')) return [{
          id: '10', account_code: 'CA-LAK', account_name: 'LAK Cash', company_code: company,
          company_name: 'Food Co', currency_code: 'LAK', current_balance: '0', status: 'ACTIVE',
        }];
        if (sql.includes('FROM fin_ar_receipts r JOIN fin_cash_transactions')) return [];
        if (sql.includes('INSERT INTO fin_ar_receipt_allocations')) return [{ id: '11' }];
        if (sql.includes('status=\'CONFIRMED\'')) return [{ id: '72' }];
        return [];
      }),
    };
    (ds as any).transaction = jest.fn(async (callback: (manager: any) => unknown) => callback(manager));
    const cashTxnSvc = (service as any).cashTxnSvc;
    cashTxnSvc.writeTransaction.mockResolvedValue({ id: 'cash-72' });

    await (service as any).confirmFlockFx('72', {
      allocations: [{ arInvoiceId: '72', allocatedAmountOriginal: 20000 }],
    }, company);

    expect(purposeParams).toHaveLength(2);
    expect(purposeParams.map(params => params[2])).toEqual(['PRODUCTION', 'PRODUCTION']);
    expect(manager.query.mock.calls[0]).toEqual([
      'SELECT pg_advisory_xact_lock(hashtext($1))', [`flock-ar-currency-policy:${company}:LAK`],
    ]);
    expect(sqlCalls[1]).toContain('FOR UPDATE');
  });

  it('confirms an unallocated receipt and posts it to the saved cash account', async () => {
    const { service, ds, qr, cashAccSvc, cashTxnSvc } = buildService();
    jest.spyOn(service, 'findById').mockResolvedValue({ id: '11' } as never);
    ds.query.mockResolvedValueOnce([{
      id: '11',
      receipt_no: 'RCP-202607-00002',
      company_code: 'COMP-LAO-AGRI',
      status: 'DRAFT',
      amount_original: '25.00',
      currency_code: 'CNY',
      exchange_rate: '1',
      received_account_code: 'CA-AR-002',
      customer_name: '测试客户',
    }]);
    qr.query.mockImplementation((sql: string, params: unknown[]) => {
      if (sql.includes("WHERE id=$2 AND status='DRAFT' RETURNING id")) return Promise.resolve([{ id:params[1] }]);
      if (sql.includes('FROM fin_cash_accounts WHERE account_code = $1 FOR UPDATE')) {
        expect(params).toEqual(['CA-AR-002']);
        return Promise.resolve([{
          id: '31',
          account_code: 'CA-AR-002',
          account_name: '普通收款账户',
          company_code: 'COMP-LAO-AGRI',
          company_name: '测试公司',
          currency_code: 'CNY',
          current_balance: '200.00',
          status: 'ACTIVE',
        }]);
      }
      return Promise.resolve([]);
    });
    cashAccSvc.applyBalance.mockResolvedValueOnce(225);

    await service.confirm('11', { allocations: [] });

    expect(qr.commitTransaction).toHaveBeenCalledTimes(1);
    expect(cashAccSvc.applyBalance).toHaveBeenCalledWith(qr, '31', 25, 'u1');
    expect(cashTxnSvc.writeTransaction).toHaveBeenCalledWith(expect.objectContaining({
      accountCode: 'CA-AR-002',
      sourceType: 'AR_RECEIPT',
      sourceId: '11',
      amount: 25,
      balanceAfter: 225,
    }));
  });

  it('denies list access when the CLS data scope has no companies', async () => {
    const { service, ds } = buildService();
    (service as any).cls.get.mockImplementation((key: string) => {
      if (key === 'user') return { userId: 'u1' };
      if (key === 'dataScope') return {
        isGlobal: false,
        scopeLevel: 'COMPANY',
        allowedCompanyCodes: [],
        allowedProjectCodes: [],
      };
      return undefined;
    });

    ds.query.mockResolvedValueOnce([]).mockResolvedValueOnce([{ cnt: '0' }]);
    const result = await service.list({} as never);

    expect(result.total).toBe(0);
    expect(ds.query.mock.calls[0][0]).toContain('1=0');
  });

  it('rejects receipt creation for a company outside the CLS data scope', async () => {
    const { service, ds } = buildService();
    (service as any).cls.get.mockImplementation((key: string) => {
      if (key === 'user') return { userId: 'u1' };
      if (key === 'dataScope') return {
        isGlobal: false,
        scopeLevel: 'COMPANY',
        allowedCompanyCodes: ['COMP-A'],
        allowedProjectCodes: [],
      };
      return undefined;
    });

    await expect(service.create({
      companyCode: 'COMP-B',
      amountOriginal: 10,
      customerName: '测试客户',
      receiptDate: '2026-07-01',
      currencyCode: 'CNY',
    } as never)).rejects.toThrow('无权写入公司 COMP-B');
    expect(ds.query).not.toHaveBeenCalled();
  });
});
