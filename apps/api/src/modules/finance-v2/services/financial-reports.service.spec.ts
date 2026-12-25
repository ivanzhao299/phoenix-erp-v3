import { FinancialReportsService } from './financial-reports.service';

describe('FinancialReportsService Chanjet daily authority', () => {
  it('uses RECEIVED, never the obsolete COLLECTED value, for AR outstanding balances', async () => {
    const subject: any = Object.create(FinancialReportsService.prototype);
    subject.scope = jest.fn().mockReturnValue({ all: true, codes: [] });
    subject.buildScopeFilter = jest.fn().mockReturnValue({ filter: '', params: [] });
    subject.getChanjetDailyDocumentAggregate = jest.fn().mockResolvedValue({ available: false });
    subject.getChanjetArLedgerAggregate = jest.fn().mockResolvedValue({ available: false });
    subject.ds = { query: jest.fn().mockResolvedValue([]) };
    subject.logger = { warn: jest.fn() };

    await subject.getOverview({});

    const sql = subject.ds.query.mock.calls.map(([statement]: [string]) => statement).join('\n');
    expect(sql).toContain("status NOT IN ('RECEIVED','CANCELLED')");
    expect(sql).not.toContain('COLLECTED');
  });

  it('uses the exact business-date and EFFECTIVE contract for daily totals', async () => {
    const subject: any = Object.create(FinancialReportsService.prototype);
    subject.ds = {
      query: jest.fn().mockResolvedValue([{
        source_rows: '5',
        invalid_contract_rows: '0',
        effective_rows: '2',
        value: '205.50',
      }]),
    };
    subject.logger = { warn: jest.fn() };

    const result = await subject.getChanjetDailyDocumentAggregate(
      true,
      [],
      'AR_RECEIPT',
      '2026-07-20',
    );

    expect(result).toMatchObject({
      available: true,
      value: 205.5,
      rows: 2,
      sourceRows: 5,
      invalidContractRows: 0,
      latestPeriod: '2026-07-20',
    });
    expect(subject.ds.query).toHaveBeenCalledWith(
      expect.stringContaining("voucher_status = 'EFFECTIVE'"),
      ['AR_RECEIPT', '2026-07-20'],
    );
    const sql = subject.ds.query.mock.calls[0][0];
    expect(sql).toContain("raw_data->>'bizDate'");
    expect(sql).toContain("raw_data->>'voucherStatusEnum'");
    expect(sql).toContain("raw_data->>'totalAmount'");
    expect(sql).toContain("voucher_status = 'EFFECTIVE' AND document_amount IS NULL");
  });

  it('fails closed when any latest row violates the daily field contract', async () => {
    const subject: any = Object.create(FinancialReportsService.prototype);
    subject.ds = {
      query: jest.fn().mockResolvedValue([{
        source_rows: '5',
        invalid_contract_rows: '1',
        effective_rows: '2',
        value: '205.50',
      }]),
    };
    subject.logger = { warn: jest.fn() };

    const result = await subject.getChanjetDailyDocumentAggregate(
      false,
      ['COMP-LAO-AGRI'],
      'AP_PAYMENT',
      '2026-07-20',
    );

    expect(result).toMatchObject({ available: false, invalidContractRows: 1 });
    expect(subject.ds.query.mock.calls[0][1]).toEqual([
      ['COMP-LAO-AGRI'],
      'AP_PAYMENT',
      '2026-07-20',
    ]);
  });

  it('does not query Chanjet rows for an empty DataScope', async () => {
    const subject: any = Object.create(FinancialReportsService.prototype);
    subject.ds = { query: jest.fn() };

    const result = await subject.getChanjetDailyDocumentAggregate(
      false,
      [],
      'AR_RECEIPT',
      '2026-07-20',
    );

    expect(result.available).toBe(false);
    expect(subject.ds.query).not.toHaveBeenCalled();
  });
});


describe.each(['getApAging', 'getArAging'] as const)('%s company drill-down', method => {
  const fixture = () => {
    const query = jest.fn().mockResolvedValue([]);
    const service = new FinancialReportsService({ query } as unknown as ConstructorParameters<typeof FinancialReportsService>[0],
      {} as ConstructorParameters<typeof FinancialReportsService>[1]);
    return { query, run: service[method].bind(service) };
  };
  const reader = { dataScope: { scopeAll: false, companyCodes: ['A', 'B'] } };

  it('retains the report scope without a filter and narrows it on request', async () => {
    const { query, run } = fixture();
    await run(reader); await run(reader, 'B');
    expect(query).toHaveBeenNthCalledWith(1, expect.stringContaining('company_code = ANY($1)'), [['A', 'B']]);
    expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining('company_code = ANY($1)'), [['B']]);
  });

  it('rejects absent grants and foreign companies before running the query', async () => {
    const { query, run } = fixture();
    for (const u of [reader, {}, { dataScope: { companyCodes: [] } }]) {
      await expect(run(u, 'C')).rejects.toMatchObject({ status: 403 });
    }
    expect(query).not.toHaveBeenCalled();
  });

  it('does not broaden a malformed filter, including for global readers', async () => {
    const { query, run } = fixture();
    const global = { dataScope: { scopeAll: true } };
    for (const value of ['', ' A', ' ', ['A','B'], null]) {
      await expect(run(global, value as string)).rejects.toMatchObject({ status: 400 });
    }
    expect(query).not.toHaveBeenCalled();
    await run(global); await run(global, 'C');
    expect(query).toHaveBeenNthCalledWith(1, expect.not.stringContaining('company_code = ANY'), []);
    expect(query).toHaveBeenNthCalledWith(2, expect.stringContaining('company_code = ANY($1)'), [['C']]);
  });
});
