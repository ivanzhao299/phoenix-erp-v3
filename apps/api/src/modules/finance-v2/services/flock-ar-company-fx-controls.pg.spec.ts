import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { ClsService } from 'nestjs-cls';
import { DataSource } from 'typeorm';
import { FlockArCurrencyPolicies1796731200000 } from '../../../database/migrations/1796731200000-FlockArCurrencyPolicies';
import { FlockArFxPilot1796475600000 } from '../../../database/migrations/1796475600000-FlockArFxPilot';
import { FlockArCompanyFxControls1796731300000 } from '../../../database/migrations/1796731300000-FlockArCompanyFxControls';
import { FlockArManualFxRanges1796821200000 } from '../../../database/migrations/1796821200000-FlockArManualFxRanges';
import { FlockArCompanyFxControlsService } from './flock-ar-company-fx-controls.service';
import { findFlockFxQuote } from './flock-ar-fx';

const url = process.env.FLOCK_FINANCE_PG_URL;
const suite = url ? describe : describe.skip;
let company = 'COMP-FX-CONTROL-QUOTE';
const secondCompany = 'COMP-FX-CONTROL-OTHER';
const fixtureCompanies = [company, 'COMP-FX-CONTROL-LEGACY', 'COMP-FX-CONTROL-BALANCE', 'COMP-FX-CONTROL-REFUND', 'COMP-FX-CONTROL-SCOPE', 'COMP-FX-CONTROL-LOCK', 'COMP-FX-CONTROL-CNY', 'COMP-FX-CONTROL-MANUAL'];
const permissions = ['MENU_FIN2_AR:A', 'MENU_FIN2_AR_LEDGER:E,V'];

suite('company daily FX and period controls PostgreSQL service', () => {
  let db: DataSource;
  let service: FlockArCompanyFxControlsService;
  const schema = 'flock_company_fx_' + randomUUID().replace(/-/g, '');
  const identity: { actor: string; companyCodes: string[]; shadow: boolean; project: boolean } = {
    actor: 'finance-approver', companyCodes: [company], shadow: false, project: false,
  };

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (parsed.hostname !== '127.0.0.1' || parsed.pathname !== '/phoenix_flock_followup_finance') {
      throw new Error('Owned loopback finance fixture required');
    }
    db = await new DataSource({
      type: 'postgres', url, synchronize: false, migrationsRun: false, installExtensions: false,
      extra: { options: '-c search_path=' + schema },
    }).initialize();
    await db.query('CREATE SCHEMA ' + schema);
    await db.query(`
      CREATE TABLE sys_organizations(org_code text PRIMARY KEY,org_type text,status text);
      CREATE TABLE sys_dict(dict_type text,dict_code text,status text);
      INSERT INTO sys_organizations VALUES
        ${fixtureCompanies.map(code => `('${code}','COMPANY','ACTIVE')`).join(',')},
        ('${secondCompany}','COMPANY','ACTIVE');
      INSERT INTO sys_dict VALUES ('SYS_CURRENCY','CNY','ACTIVE'),('SYS_CURRENCY','LAK','ACTIVE');
      CREATE TABLE fin_ar_invoices(
        id bigserial PRIMARY KEY,ar_no text NOT NULL,company_code text NOT NULL,currency_code text NOT NULL,
        base_currency text NOT NULL,status text NOT NULL,invoice_date date NOT NULL DEFAULT '2026-12-01',
        balance_amount_original numeric(18,2) NOT NULL);
      CREATE TABLE fin_ar_receipts(
        id bigserial PRIMARY KEY,company_code text NOT NULL,currency_code text NOT NULL,status text NOT NULL,receipt_no text NOT NULL);
      CREATE TABLE fin_ar_receipt_allocations(
        id bigserial PRIMARY KEY,receipt_id bigint NOT NULL REFERENCES fin_ar_receipts(id),
        ar_invoice_id bigint NOT NULL REFERENCES fin_ar_invoices(id));
      CREATE TABLE fin_cash_transactions(
        id bigserial PRIMARY KEY,source_type text NOT NULL,source_id bigint NOT NULL,source_no text NOT NULL,
        account_id bigint NOT NULL,company_code text NOT NULL,currency_code text NOT NULL,direction text NOT NULL);
      CREATE TABLE fin_cash_accounts(id bigserial PRIMARY KEY,status text NOT NULL,company_code text NOT NULL,currency_code text NOT NULL);
    `);
    const runner = db.createQueryRunner();
    try {
      await new FlockArCurrencyPolicies1796731200000().up(runner);
      await new FlockArFxPilot1796475600000().up(runner);
      await new FlockArCompanyFxControls1796731300000().up(runner);
    } finally {
      await runner.release();
    }
    const cls = {
      get(key: string) {
        if (key === 'user') return {
          userId: identity.actor,
          permissions,
          ...(identity.shadow ? { impersonatedBy: { userId: 'admin' } } : {}),
        };
        if (key === 'dataScope') return {
          isGlobal: false,
          scopeLevel: identity.project ? 'PROJECT' : 'COMPANY',
          allowedCompanyCodes: identity.companyCodes,
          allowedBreedingCompanyCodes: identity.project ? identity.companyCodes : [],
          allowedExplicitBreedingCompanyCodes: identity.project ? [] : identity.companyCodes,
        };
        return undefined;
      },
    };
    service = new FlockArCompanyFxControlsService(db, cls as unknown as ClsService);
  });

  afterAll(async () => {
    if (db?.isInitialized) {
      await db.query('DROP SCHEMA ' + schema + ' CASCADE');
      await db.destroy();
    }
  });

  beforeEach(() => {
    jest.restoreAllMocks();
    jest.spyOn(service as unknown as { laoToday: () => string }, 'laoToday').mockReturnValue('2026-12-31');
    identity.actor = 'finance-approver';
    identity.companyCodes = [company];
    identity.shadow = false;
    identity.project = false;
  });

  async function approveLakPolicy(from = '2026-12-01', through = '2027-01-01') {
    await db.query(`INSERT INTO fin_flock_ar_currency_policy_events
      (company_code,currency_code,functional_currency,event_version,event_type,valid_from,
       valid_through_exclusive,approval_reference,request_key,submitted_by,actor)
      VALUES($1,'LAK','CNY',1,'SUBMITTED',$2::date,$3::date,'POLICY-EVIDENCE','policy-request','finance-submitter','finance-submitter')`,
    [company, from, through]);
    await db.query(`INSERT INTO fin_flock_ar_currency_policy_events
      (company_code,currency_code,functional_currency,event_version,event_type,target_version,
       submitted_by,actor)
      VALUES($1,'LAK','CNY',2,'APPROVED',1,'finance-submitter','finance-approver')`, [company]);
  }

  it('opens company-local month using an append-only production version and approves direct LAK-to-CNY quote idempotently', async () => {
    company = 'COMP-FX-CONTROL-QUOTE';
    identity.companyCodes = [company];
    await approveLakPolicy();
    const opened = await service.openPeriod({
      companyCode: company, periodMonth: '2026-12-01', sourceReference: 'PERIOD-APPROVAL-2026-12',
      requestKey: 'period-2026-12', expectedVersion: 0,
    });
    expect(opened).toMatchObject({ state: 'OPEN', version: 1, control_purpose: 'PRODUCTION' });
    const input = {
      companyCode: company, rateDate: '2026-12-08', rate: '0.00029500',
      sourceReference: 'BANK-STATEMENT-DEC08', requestKey: 'quote-2026-12-08', expectedRevision: 0,
    };
    const quote = await service.approveQuote(input);
    expect(quote).toMatchObject({ rate: '0.00029500', revision: 1, control_purpose: 'PRODUCTION' });
    expect(await service.approveQuote(input)).toMatchObject({ id: quote.id, revision: 1 });
    expect(await service.approveQuote({ ...input, sourceReference: ' BANK-STATEMENT-DEC08 ', requestKey: ' quote-2026-12-08 ' }))
      .toMatchObject({ id: quote.id, revision: 1 });
    await db.query(`INSERT INTO fin_flock_ar_fx_quotes
      (company_code,rate_date,rate,revision,source_reference,approved_by,control_purpose)
      VALUES($1,'2026-12-08',0.000299,2,'TEST-ONLY','fixture','TEST')`, [company]);
    const latestProduction = await service.read({ companyCode: company, rateDate: '2026-12-08' });
    expect(latestProduction.quote).toMatchObject({ id: quote.id, revision: 1, control_purpose: 'PRODUCTION' });
    expect(latestProduction.latest_quote_snapshot).toMatchObject({ revision: 2, control_purpose: 'TEST' });
    await expect(service.approveQuote({ ...input, requestKey: 'quote-stale', expectedRevision: 0 }))
      .rejects.toThrow('报价版本已变化');
    const snapshot = await service.read({ companyCode: company, rateDate: '2026-12-08' });
    expect(snapshot).toMatchObject({
      functional_currency: 'CNY', finance_time_zone: 'Asia/Vientiane',
      currency_eligible_for_new_business: true,
      period: { control_purpose: 'PRODUCTION', state: 'OPEN' },
      quote: { control_purpose: 'PRODUCTION', rate: '0.00029500' },
    });
  });

  it('replaces a legacy OPEN period without rewriting its version; a CLOSED month cannot be reopened', async () => {
    company = 'COMP-FX-CONTROL-LEGACY';
    identity.companyCodes = [company];
    await db.query(`INSERT INTO fin_flock_ar_currency_policy_events
      (company_code,currency_code,functional_currency,event_version,event_type,valid_from,
       valid_through_exclusive,approval_reference,request_key,target_version,submitted_by,actor)
      VALUES($1,'LAK','CNY',1,'SUBMITTED','2026-12-01','2027-01-01','POLICY-EVIDENCE','legacy-policy',NULL,'finance-submitter','finance-submitter'),
        ($1,'LAK','CNY',2,'APPROVED',NULL,NULL,'','',1,'finance-submitter','finance-approver')`, [company]);
    await db.query(`INSERT INTO fin_flock_ar_fx_periods
      (company_code,period_month,state,version,source_reference,approved_by)
      VALUES($1,'2026-12-01','OPEN',1,'LEGACY-REF','legacy-user')`, [company]);
    const [legacyQuote] = await db.query(`INSERT INTO fin_flock_ar_fx_quotes
      (company_code,rate_date,rate,revision,source_reference,approved_by)
      VALUES($1,'2026-12-08',0.000295,1,'LEGACY-QUOTE-REF','legacy-user') RETURNING id::text`, [company]);
    const opened = await service.openPeriod({
      companyCode: company, periodMonth: '2026-12-01', sourceReference: 'PRODUCTION-REF',
      requestKey: 'production-period', expectedVersion: 1,
    });
    expect(opened).toMatchObject({ state: 'OPEN', version: 2, control_purpose: 'PRODUCTION' });
    expect(await db.query(`SELECT version,control_purpose FROM fin_flock_ar_fx_periods
      WHERE company_code=$1 ORDER BY version`, [company])).toEqual([
      { version: 1, control_purpose: 'LEGACY_UNVERIFIED' },
      { version: 2, control_purpose: 'PRODUCTION' },
    ]);
    const legacyRead = await service.read({ companyCode: company, rateDate: '2026-12-08' });
    expect(legacyRead.quote).toBeNull();
    expect(legacyRead.latest_quote_snapshot).toMatchObject({ id: legacyQuote.id, control_purpose: 'LEGACY_UNVERIFIED' });
    const productionQuote = await service.approveQuote({
      companyCode: company, rateDate: '2026-12-08', rate: '0.00029600',
      sourceReference: 'PRODUCTION-QUOTE-REF', requestKey: 'production-quote', expectedRevision: 1,
    });
    expect(productionQuote).toMatchObject({ revision: 2, control_purpose: 'PRODUCTION' });
    expect(await db.query(`SELECT id::text,revision,control_purpose FROM fin_flock_ar_fx_quotes
      WHERE company_code=$1 ORDER BY revision`, [company])).toEqual([
      { id: legacyQuote.id, revision: 1, control_purpose: 'LEGACY_UNVERIFIED' },
      { id: productionQuote.id, revision: 2, control_purpose: 'PRODUCTION' },
    ]);
    await db.query(`INSERT INTO fin_flock_ar_fx_periods
      (company_code,period_month,state,version,source_reference,approved_by,control_purpose,request_key)
      VALUES($1,'2027-01-01','CLOSED',1,'CLOSE-REF','finance-approver','PRODUCTION','closed-period')`, [company]);
    await expect(service.openPeriod({
      companyCode: company, periodMonth: '2027-01-01', sourceReference: 'REOPEN',
      requestKey: 'attempt-reopen', expectedVersion: 1,
    })).rejects.toThrow('不能重新开放');
  });

  it('allows an exact existing open LAK receivable to continue after eligibility suspension, but rejects unrelated history', async () => {
    company = 'COMP-FX-CONTROL-BALANCE';
    identity.companyCodes = [company];
    await approveLakPolicy();
    await service.openPeriod({
      companyCode: company, periodMonth: '2026-12-01', sourceReference: 'PERIOD-REF',
      requestKey: 'continuation-period', expectedVersion: 0,
    });
    const [invoice] = await db.query(`INSERT INTO fin_ar_invoices
      (ar_no,company_code,currency_code,base_currency,status,balance_amount_original)
      VALUES('AR-FLOCK-EXISTING-1',$1,'LAK','CNY','OPEN',20000) RETURNING id::text`, [company]);
    await db.query(`INSERT INTO fin_flock_ar_currency_policy_events
      (company_code,currency_code,functional_currency,event_version,event_type,target_version,
       effective_date,submitted_by,actor,decision_reference)
      VALUES($1,'LAK','CNY',3,'SUSPENDED',1,'2026-12-09','finance-submitter','finance-approver','SUSPEND')`, [company]);
    const quote = await service.approveQuote({
      companyCode: company, rateDate: '2026-12-10', rate: '0.00030000',
      sourceReference: 'BANK-STATEMENT-DEC10', requestKey: 'continuation-quote', expectedRevision: 0,
      continuationInvoiceId: String(invoice.id),
    });
    expect(quote).toMatchObject({ revision: 1, control_purpose: 'PRODUCTION', continuation: { proof: 'OPEN_BALANCE' } });
    await expect(service.approveQuote({
      companyCode: company, rateDate: '2026-12-11', rate: '0.00030000',
      sourceReference: 'UNRELATED', requestKey: 'no-continuation', expectedRevision: 0,
    })).rejects.toThrow('没有有效的 LAK 公司币种资格');
  });

  it('requires an exact confirmed, unreversed receipt reference when an existing invoice has no open balance', async () => {
    company = 'COMP-FX-CONTROL-REFUND';
    identity.companyCodes = [company];
    await approveLakPolicy();
    await service.openPeriod({
      companyCode: company, periodMonth: '2026-12-01', sourceReference: 'PERIOD-REF',
      requestKey: 'receipt-period', expectedVersion: 0,
    });
    const [invoice] = await db.query(`INSERT INTO fin_ar_invoices
      (ar_no,company_code,currency_code,base_currency,status,balance_amount_original)
      VALUES('AR-FLOCK-PAID-1',$1,'LAK','CNY','RECEIVED',0) RETURNING id::text`, [company]);
    const [receipt] = await db.query(`INSERT INTO fin_ar_receipts
      (company_code,currency_code,status,receipt_no) VALUES($1,'LAK','CONFIRMED','RCPT-REAL-REF') RETURNING id::text`, [company]);
    const [allocation] = await db.query(`INSERT INTO fin_ar_receipt_allocations(receipt_id,ar_invoice_id)
      VALUES($1,$2) RETURNING id::text`, [receipt.id, invoice.id]);
    const [account] = await db.query(`INSERT INTO fin_cash_accounts(status,company_code,currency_code)
      VALUES('ACTIVE',$1,'LAK') RETURNING id::text`, [company]);
    const [cash] = await db.query(`INSERT INTO fin_cash_transactions
      (source_type,source_id,source_no,account_id,company_code,currency_code,direction)
      VALUES('AR_RECEIPT',$1,'RCPT-REAL-REF',$2,$3,'LAK','IN') RETURNING id::text`, [receipt.id, account.id, company]);
    const [sourceQuote] = await db.query(`INSERT INTO fin_flock_ar_fx_quotes
      (company_code,rate_date,rate,revision,source_reference,approved_by)
      VALUES($1,'2026-12-08',0.000295,1,'SOURCE-QUOTE','finance-approver') RETURNING id::text`, [company]);
    await db.query(`INSERT INTO fin_flock_ar_fx_events
      (receipt_id,direction,invoice_id,allocation_id,cash_transaction_id,receipt_quote_id,payment_reference,
       account_id,posting_date,period_version,cash_base,ar_release_base,fx_difference,actor)
      VALUES($1,'IN',$2,$3,$4,$5,'PAYMENT-REF-001',$6,'2026-12-08',1,5.90,5.90,0,'finance-approver')`,
    [receipt.id, invoice.id, allocation.id, cash.id, sourceQuote.id, account.id]);
    await db.query(`INSERT INTO fin_flock_ar_currency_policy_events
      (company_code,currency_code,functional_currency,event_version,event_type,target_version,
       effective_date,submitted_by,actor,decision_reference)
      VALUES($1,'LAK','CNY',3,'SUSPENDED',1,'2026-12-09','finance-submitter','finance-approver','SUSPEND')`, [company]);
    const quote = await service.approveQuote({
      companyCode: company, rateDate: '2026-12-10', rate: '0.00030000',
      sourceReference: 'REFUND-QUOTE-REF', requestKey: 'refund-quote', expectedRevision: 0,
      continuationInvoiceId: String(invoice.id), continuationReceiptId: String(receipt.id),
    });
    expect(quote).toMatchObject({
      continuation: {
        receiptId: String(receipt.id), receiptNo: 'RCPT-REAL-REF',
        paymentReference: 'PAYMENT-REF-001', proof: 'CONFIRMED_UNREVERSED_RECEIPT',
      },
    });
    expect(await db.query('SELECT status FROM fin_cash_accounts WHERE id=$1', [account.id])).toEqual([{ status: 'ACTIVE' }]);
    await expect(service.approveQuote({
      companyCode: company, rateDate: '2026-12-11', rate: '0.00030000',
      sourceReference: 'WRONG-RECEIPT', requestKey: 'wrong-refund-quote', expectedRevision: 0,
      continuationInvoiceId: String(invoice.id), continuationReceiptId: '999999',
    })).rejects.toThrow('已确认原收款');
  });

  it('rechecks company-scoped grant, permissions and shadow mode for writes', async () => {
    company = 'COMP-FX-CONTROL-SCOPE';
    identity.companyCodes = [company];
    identity.shadow = true;
    await expect(service.openPeriod({
      companyCode: company, periodMonth: '2026-12-01', sourceReference: 'PERIOD',
      requestKey: 'shadow-period', expectedVersion: 0,
    })).rejects.toThrow('财务本人');
    identity.shadow = false;
    identity.companyCodes = [secondCompany];
    await expect(service.openPeriod({
      companyCode: company, periodMonth: '2026-12-01', sourceReference: 'SCOPE',
      requestKey: 'scope-period', expectedVersion: 0,
    })).rejects.toThrow('无权办理');
    identity.companyCodes = [company];
    identity.project = true;
    await expect(service.openPeriod({
      companyCode: company, periodMonth: '2026-12-01', sourceReference: 'PROJECT',
      requestKey: 'project-period', expectedVersion: 0,
    })).rejects.toThrow('无权办理');
    identity.project = false;
  });

  it('takes CNY policy, LAK policy, then shared month locks when opening a period', async () => {
    company = 'COMP-FX-CONTROL-LOCK';
    identity.companyCodes = [company];
    await approveLakPolicy();
    const policyHolder = db.createQueryRunner();
    await policyHolder.connect();
    await policyHolder.startTransaction();
    await policyHolder.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`flock-ar-currency-policy:${company}:CNY`]);
    const pending = service.openPeriod({
      companyCode: company, periodMonth: '2026-12-01', sourceReference: 'LOCK-ORDER-PERIOD',
      requestKey: 'lock-order-period', expectedVersion: 0,
    }).then(value => ({ value }), error => ({ error }));
    const deadline = Date.now() + 1500;
    let isWaiting = false;
    while (Date.now() < deadline) {
      const [row] = await db.query(`SELECT count(*)::int AS waiting
        FROM pg_locks WHERE locktype='advisory' AND NOT granted`);
      if (Number(row.waiting) > 0) {
        isWaiting = true;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const policyProbe = db.createQueryRunner();
    const periodProbe = db.createQueryRunner();
    try {
      if (!isWaiting) throw new Error('period-open did not wait on the held policy lock');
      await policyProbe.connect();
      await policyProbe.startTransaction();
      await policyProbe.query("SET LOCAL lock_timeout='300ms'");
      await policyProbe.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`flock-ar-currency-policy:${company}:LAK`]);
      await policyProbe.commitTransaction();
      await periodProbe.connect();
      await periodProbe.startTransaction();
      await periodProbe.query("SET LOCAL lock_timeout='300ms'");
      await periodProbe.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`flock-ar-fx-period:${company}:2026-12-01`]);
      await periodProbe.commitTransaction();
    } finally {
      if (periodProbe.isTransactionActive) await periodProbe.rollbackTransaction();
      if (policyProbe.isTransactionActive) await policyProbe.rollbackTransaction();
      await periodProbe.release();
      await policyProbe.release();
      await policyHolder.commitTransaction();
      await policyHolder.release();
    }
    const result = await pending;
    if ('error' in result) throw result.error;
    expect(result.value).toMatchObject({ state: 'OPEN', control_purpose: 'PRODUCTION' });
  });

  it('opens a period with CNY-only month eligibility while still requiring LAK eligibility for LAK quotes', async () => {
    company = 'COMP-FX-CONTROL-CNY';
    identity.companyCodes = [company];
    await db.query(`INSERT INTO fin_flock_ar_currency_policy_events
      (company_code,currency_code,functional_currency,event_version,event_type,valid_from,
       valid_through_exclusive,approval_reference,request_key,submitted_by,actor)
      VALUES($1,'CNY','CNY',1,'SUBMITTED','2026-12-16','2027-01-01','CNY-POLICY','cny-request','finance-submitter','finance-submitter')`, [company]);
    await db.query(`INSERT INTO fin_flock_ar_currency_policy_events
      (company_code,currency_code,functional_currency,event_version,event_type,target_version,
       submitted_by,actor)
      VALUES($1,'CNY','CNY',2,'APPROVED',1,'finance-submitter','finance-approver')`, [company]);
    const preOpen = await service.read({ companyCode: company, rateDate: '2026-12-08' });
    expect(preOpen).toMatchObject({
      currency_eligible_for_new_business: false,
      period_policy_currencies: ['CNY'],
      can_open_production_period: true,
    });
    const opened = await service.openPeriod({
      companyCode: company, periodMonth: '2026-12-01', sourceReference: 'CNY-MONTH-APPROVAL',
      requestKey: 'cny-period', expectedVersion: 0,
    });
    expect(opened).toMatchObject({ state: 'OPEN', control_purpose: 'PRODUCTION' });
    await expect(service.approveQuote({
      companyCode: company, rateDate: '2026-12-16', rate: '0.00030000',
      sourceReference: 'CNY-ONLY', requestKey: 'cny-only-quote', expectedRevision: 0,
    })).rejects.toThrow('没有有效的 LAK 公司币种资格');
  });

  it('rejects future Lao business dates for production quote approval', async () => {
    company = 'COMP-FX-CONTROL-CNY';
    identity.companyCodes = [company];
    await expect(service.approveQuote({
      companyCode: company, rateDate: '2027-01-01', rate: '0.00030000',
      sourceReference: 'FUTURE-DAY', requestKey: 'future-day-quote', expectedRevision: 0,
    })).rejects.toThrow('不能批准未来老挝业务日');
  });

  it('adopts the daily decision and prevents stopped quotes or a superseded test quote from becoming usable', async () => {
    const runner = db.createQueryRunner();
    try {
      await new FlockArManualFxRanges1796821200000().up(runner);
    } finally {
      await runner.release();
    }
    company = 'COMP-FX-CONTROL-MANUAL';
    identity.companyCodes = [company];
    const date = '2026-12-08';
    await approveLakPolicy();
    await service.openPeriod({
      companyCode: company, periodMonth: '2026-12-01', sourceReference: 'PERIOD',
      requestKey: 'manual-period', expectedVersion: 0,
    });
    const quote = (day: string, revision: number, reference: string, rate = '0.00030000') => db.query(`
      INSERT INTO fin_flock_ar_fx_quotes(company_code,rate_date,rate,revision,source_reference,approved_by,control_purpose)
      VALUES($1,$2,$3,$4,$5,'finance-approver','PRODUCTION') RETURNING id::text`, [company, day, rate, revision, reference]);
    const [original] = await quote(date, 1, 'INITIAL');
    await quote('2026-12-07', 1, 'UNTESTED-PREVIOUS-VERSION');
    await quote('2026-12-07', 2, ' issue-677-synthetic-2026-12-05 ');
    expect(await findFlockFxQuote(db.manager, company, '2026-12-07', true)).toBeUndefined();
    expect(await findFlockFxQuote(db.manager, company, date, true)).toMatchObject({ id: original.id });

    const approve = async (kind: 'REPLACE' | 'STOP', rate: string | null) => {
      const [request] = await db.query(`INSERT INTO fin_flock_ar_fx_range_events
        (company_code,event_type,request_kind,valid_from,valid_through_exclusive,rate,source_reference,actor,request_key,expected_days)
        VALUES($1,'SUBMITTED',$2,$3::date,$3::date+1,$4,$2,'finance-maker',$2,'[]') RETURNING id::text`,
      [company, kind, date, rate]);
      await expect(db.query(`INSERT INTO fin_flock_ar_fx_range_events
        (company_code,event_type,source_reference,actor,request_key,target_request_id)
        VALUES($1,'APPROVED','APPROVAL','finance-maker',$2,$3)`, [company, kind + '-self', request.id]))
        .rejects.toThrow('INDEPENDENT_REVIEW');
      const [approval] = await db.query(`INSERT INTO fin_flock_ar_fx_range_events
        (company_code,event_type,source_reference,actor,request_key,target_request_id)
        VALUES($1,'APPROVED','APPROVAL','finance-approver',$2,$3) RETURNING id::text`,
      [company, kind + '-approved', request.id]);
      return approval.id;
    };
    const replacement = await approve('REPLACE', '0.00031000');
    const [current] = await quote(date, 2, 'REPLACE', '0.00031000');
    await db.query(`INSERT INTO fin_flock_ar_fx_day_decisions
      (company_code,rate_date,version,approval_event_id,action,quote_id) VALUES ($1,$2,1,$3,'APPLY',$4)`,
    [company, date, replacement, current.id]);
    expect(await findFlockFxQuote(db.manager, company, date, true)).toMatchObject({ id: current.id });

    const stop = await approve('STOP', null);
    await db.query(`INSERT INTO fin_flock_ar_fx_day_decisions
      (company_code,rate_date,version,approval_event_id,action) VALUES ($1,$2,2,$3,'STOP')`,
    [company, date, stop]);
    expect(await findFlockFxQuote(db.manager, company, date, true)).toBeUndefined();
    expect(await service.read({ companyCode: company, rateDate: date }))
      .toMatchObject({ quote: null, quote_state: 'STOPPED', can_approve_quote: false });
    await expect(service.approveQuote({ companyCode: company, rateDate: date, rate: '0.00032000',
      sourceReference: 'BYPASS', requestKey: 'manual-bypass', expectedRevision: 2 })).rejects.toThrow('受区间管理');
    expect(await db.query('SELECT rate::text FROM fin_flock_ar_fx_quotes WHERE id=$1', [original.id]))
      .toEqual([{ rate: '0.00030000' }]);
    await expect(db.query('TRUNCATE fin_flock_ar_fx_day_decisions')).rejects.toThrow('RANGE_IMMUTABLE');
  });
});
