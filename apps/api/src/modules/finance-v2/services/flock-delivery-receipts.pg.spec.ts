import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { DataSource } from 'typeorm';
import type { ClsService } from 'nestjs-cls';
import { Test } from '@nestjs/testing';
import { ExecutionContext, ValidationPipe } from '@nestjs/common';
import request = require('supertest');
import { ArInvoicesService } from './ar-invoices.service';
import { ArReceiptsService } from './ar-receipts.service';
import * as companyPolicy from './flock-ar-company-policy';
import { flockMoneyNumber } from './flock-ar-receipts';
import { CashAccountsService } from './cash-accounts.service';
import { CashTransactionsService } from './cash-transactions.service';
import { RestoreFinanceSourceTypeChecks1787304000000 } from '../../../database/migrations/1787304000000-RestoreFinanceSourceTypeChecks';
import { FlockArFxPilot1796475600000 } from '../../../database/migrations/1796475600000-FlockArFxPilot';
import { FlockArCurrencyPolicies1796731200000 } from '../../../database/migrations/1796731200000-FlockArCurrencyPolicies';
import { FlockArCompanyFxControls1796731300000 } from '../../../database/migrations/1796731300000-FlockArCompanyFxControls';
import { FlockArRuntimeActivations1796731400000 } from '../../../database/migrations/1796731400000-FlockArRuntimeActivations';
import { FinArController } from '../controllers/fin-ar.controller';
import { FinFlockArCompanyFxController } from '../controllers/fin-flock-ar-company-fx.controller';
import { FlockArCurrencyPoliciesService } from './flock-ar-currency-policies.service';
import { FlockArRuntimeRolloutService } from './flock-ar-runtime-rollout.service';
import { FlockArCloseReconciliationService } from './flock-ar-close-reconciliation.service';
import { FlockArCompanyFxControlsService } from './flock-ar-company-fx-controls.service';
import { MenuGuard, REQUIRE_MENU_KEY } from '../../../common/guards/menu.guard';
import { DataScopeGuard } from '../../org/guards/data-scope.guard';

const url=process.env.FLOCK_FINANCE_PG_URL;
const suite=url?describe:describe.skip;
const delivery='31ab214d-4192-4804-8bad-66d54eb18b09';

suite('flock delivery finance on isolated PostgreSQL',()=>{
  let db:DataSource;
  const schema='flock_finance_' + process.pid + '_' + randomUUID().slice(0,8);
  let invoices:ArInvoicesService;
  let receipts:ArReceiptsService;
  let companies=['CA'];
  let scopeLevel='COMPANY';
  let ledgerEditor = true;
  let shadow = false;
  let accounts:CashAccountsService;
  let transactions:CashTransactionsService;
  beforeAll(async()=>{
    const parsed=new URL(url!);
    if (parsed.hostname!=='127.0.0.1' || parsed.pathname!=='/phoenix_flock_followup_finance') throw Error('Owned loopback finance fixture required');
    db=await new DataSource({type:'postgres',url,synchronize:false,migrationsRun:false,installExtensions:false,extra:{options:'-c search_path=' + schema}}).initialize();
    await db.query('CREATE SCHEMA ' + schema);
    await db.query(readFileSync(resolve(__dirname,'../../../../ddl/22_finance_v2_tables.sql'),'utf8'));
    const migration=db.createQueryRunner();
    try { await new RestoreFinanceSourceTypeChecks1787304000000().up(migration); } finally { await migration.release(); }
    await db.query(`CREATE TABLE brd_flock_documents(id text PRIMARY KEY,company_code text,kind text,status text,business_date date);
      CREATE TABLE brd_flock_sales_settlements(document_id text PRIMARY KEY,company_code text,customer_code text,currency_code text,amount numeric(18,2),receipt_reference text,held_id text,quantity integer,unit_price numeric(18,6));
      CREATE TABLE sal_customers(customer_no text,company_code text,customer_name text,status text DEFAULT 'ACTIVE');
      CREATE TABLE sys_organizations(org_code text,org_type text,status text);
      CREATE TABLE sys_dict(dict_type text,dict_code text,status text);
      INSERT INTO sys_organizations VALUES('CA','COMPANY','ACTIVE'),
        ('COMP-LAO-AGRI','COMPANY','ACTIVE'),('COMP-LAO-XINGCHI','COMPANY','ACTIVE'),('CB','COMPANY','ACTIVE');
      INSERT INTO sys_dict VALUES('SYS_CURRENCY','LAK','ACTIVE'),('SYS_CURRENCY','CNY','ACTIVE');
      INSERT INTO sal_customers(customer_no,company_code,customer_name) VALUES
        ('K','CA','Fixture customer'),
        ('PILOT-COMP-LAO-AGRI','COMP-LAO-AGRI','Fixture customer'),
        ('PILOT-COMP-LAO-XINGCHI','COMP-LAO-XINGCHI','Fixture customer'),
        ('PILOT-CB','CB','Fixture customer');
      INSERT INTO brd_flock_documents VALUES('${delivery}','CA','SELL_HELD','POSTED','2026-11-16');
      INSERT INTO brd_flock_sales_settlements(document_id,company_code,customer_code,currency_code,amount,receipt_reference) VALUES('${delivery}','CA','K','LAK',100.00,'SIGNED-FLOCK-1');
      INSERT INTO fin_cash_accounts(account_code,account_name,company_code,currency_code) VALUES
        ('CA-LAK','Local fixture','CA','LAK'),('CA-CNY','Wrong currency','CA','CNY'),('OTHER-LAK','Fixture other','CA','LAK')`);
    const cls={get:(key:string)=>key==='user'?{userId:'1', ...(shadow ? { impersonatedBy: { userId: '2' } } : {}),
      permissions:['MENU_FIN2_AR:V,E,A', ...(ledgerEditor ? ['MENU_FIN2_AR_LEDGER:E'] : [])]}:
      {allowedCompanyCodes:companies,scopeLevel,isGlobal:false}} as unknown as ClsService;
    invoices=new ArInvoicesService(db,cls);
    accounts=new CashAccountsService({findOne:async({where}:{where:{id:string}})=>{
      const [account]=await db.query(`SELECT id,account_code AS "accountCode",account_name AS "accountName",
        company_code AS "companyCode",currency_code AS "currencyCode",status FROM fin_cash_accounts WHERE id=$1`,[where.id]);
      return account;
    }} as never,db,cls);
    transactions=new CashTransactionsService({} as never,db);
    receipts=new ArReceiptsService(db,cls,invoices,accounts,transactions);
  });
  afterAll(async()=>{ if (db?.isInitialized) { await db.query('DROP SCHEMA ' + schema + ' CASCADE'); await db.destroy(); } });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    shadow = false;
  });

  it('links one receivable, recognizes two cash-backed receipts and restores cash and AR upon one controlled reversal',async()=>{
    jest.replaceProperty(companyPolicy, 'flockArCompanyPolicies', null);
    const before=await db.query('SELECT * FROM brd_flock_sales_settlements');
    expect((await invoices.flockSettlement(delivery)).collection_status).toBe('PENDING_FINANCE');
    const [invoice,replay]=await Promise.all([invoices.flockSettlement(delivery,true),invoices.flockSettlement(delivery,true)]);
    expect(invoice.invoice_id).toBe(replay.invoice_id);
    expect(invoice.received_amount).toBe('0.00');
    await expect(invoices.update(invoice.invoice_id,{amountOriginal:90})).rejects.toThrow('禁止直接修改');

    const receipt=(amount:number,account='CA-LAK',customerCode='K',paymentKey=randomUUID())=>receipts.create({companyCode:'CA',customerCode,
      customerName:'Fixture customer',amountOriginal:amount,receiptDate:'2026-11-18',currencyCode:'LAK',
      baseCurrency:'LAK',exchangeRate:1,receivedAccountCode:account,flockInvoiceId:invoice.invoice_id,paymentKey});
    const confirm=(id:number,amount:number)=>receipts.confirm(String(id),{allocations:[{arInvoiceId:invoice.invoice_id,allocatedAmountOriginal:amount}]});
    await expect(confirm((await receipt(25.5,'CA-CNY')).id,25.5)).rejects.toThrow('同币种');
    await expect(receipt(25.5,'CA-LAK','OTHER')).rejects.toThrow('不一致');
    const paymentKey=randomUUID();
    const partial=await receipt(25.5,'CA-LAK','K',paymentKey);
    await expect(receipts.confirm(String(partial.id),{
      receiveAccountId:'3',allocations:[{arInvoiceId:invoice.invoice_id,allocatedAmountOriginal:25.5}],
    })).rejects.toThrow('原资金账户');
    await confirm(partial.id,25.5);
    expect((await receipt(25.5,'CA-LAK','K',paymentKey)).id).toBe(partial.id);
    await confirm(partial.id,25.5);
    await expect(receipt(25.6,'CA-LAK','K',paymentKey)).rejects.toThrow('其他内容');
    expect(await invoices.flockSettlement(delivery)).toMatchObject({collection_status:'PARTIAL',received_amount:'25.50',outstanding_amount:'74.50'});
    const final=await receipt(74.5);
    await confirm(final.id,74.5);
    expect(await invoices.flockSettlement(delivery)).toMatchObject({collection_status:'RECEIVED',received_amount:'100.00',outstanding_amount:'0.00'});
    expect((await receipts.reverseFlockReceipt(String(partial.id),'Fixture reversal')).reversed).toBe(true);
    expect((await receipts.reverseFlockReceipt(String(partial.id),'Fixture same result')).reversed).toBe(true);
    expect(await invoices.flockSettlement(delivery)).toMatchObject({collection_status:'PARTIAL',received_amount:'74.50',outstanding_amount:'25.50'});
    expect(await db.query('SELECT direction,amount FROM fin_cash_transactions ORDER BY id')).toEqual([
      {direction:'IN',amount:'25.50'},{direction:'IN',amount:'74.50'},{direction:'OUT',amount:'25.50'}]);
    expect(await db.query('SELECT current_balance FROM fin_cash_accounts WHERE account_code=$1',['CA-LAK'])).toEqual([{current_balance:'74.50'}]);
    expect(await db.query('SELECT * FROM brd_flock_sales_settlements')).toEqual(before);
    expect((await invoices.findById(invoice.invoice_id)).allocations).toHaveLength(2);
    const txns=await db.query('SELECT id FROM fin_cash_transactions ORDER BY id');
    for (const txn of txns) await expect(accounts.reassignTransaction(txn.id,'3',{dataScope:{scopeAll:true}})).rejects.toThrow('禁止改挂');
    expect(()=>flockMoneyNumber(9007199254740991n)).toThrow();
    scopeLevel='PROJECT';
    expect((await invoices.list({})).items).toEqual([]);
    expect((await receipts.list({})).items).toEqual([]);
    expect((await transactions.list({},['CA'],false)).items).toEqual([]);
    expect((await transactions.list({},['CA'],true)).items).toHaveLength(3);
    await expect(invoices.findById(invoice.invoice_id)).rejects.toThrow('公司级');
    await expect(receipts.findById(String(final.id))).rejects.toThrow('公司级');
    scopeLevel='COMPANY';
    companies=['CB'];
    await expect(invoices.flockSettlement(delivery,true)).rejects.toThrow('不可见');
    await expect(receipts.reverseFlockReceipt(String(final.id),'Other scope')).rejects.toThrow('无权');
  });
  it('keeps exact original and base amounts through large receipts, account rebuild and reversal',async()=>{
    jest.replaceProperty(companyPolicy, 'flockArCompanyPolicies', null);
    companies=['CA'];scopeLevel='COMPANY';
    const id=randomUUID();
    await db.query("INSERT INTO brd_flock_documents VALUES($1,'CA','SELL_HELD','POSTED','2026-11-16')",[id]);
    await db.query("INSERT INTO brd_flock_sales_settlements(document_id,company_code,customer_code,currency_code,amount,receipt_reference) VALUES($1,'CA','K','LAK',35184372088832.23,'SIGNED-FLOCK-PRECISION')",[id]);
    const invoice=await invoices.flockSettlement(id,true);
    const receipt=await receipts.create({companyCode:'CA',customerCode:'K',customerName:'Fixture customer',
      amountOriginal:35184372088832.02,receiptDate:'2026-11-18',currencyCode:'LAK',baseCurrency:'LAK',
      receivedAccountCode:'OTHER-LAK',flockInvoiceId:invoice.invoice_id,paymentKey:randomUUID()});
    expect(receipt.amount_base).toBe('35184372088832.02');
    await receipts.confirm(String(receipt.id),{allocations:[{arInvoiceId:invoice.invoice_id,allocatedAmountOriginal:35184372088832.02}]});
    expect(await db.query('SELECT allocated_amount_original,allocated_amount_base FROM fin_ar_receipt_allocations WHERE receipt_id=$1',[receipt.id]))
      .toEqual([{allocated_amount_original:'35184372088832.02',allocated_amount_base:'35184372088832.02'}]);
    expect((await invoices.flockSettlement(id)).outstanding_amount).toBe('0.21');
    await receipts.reverseFlockReceipt(String(receipt.id),'Precision fixture reversal');
    expect((await invoices.flockSettlement(id)).outstanding_amount).toBe('35184372088832.23');

    const [account]=await db.query(`WITH inserted AS (INSERT INTO fin_cash_accounts(account_code,account_name,company_code,currency_code,opening_balance,current_balance)
      VALUES('LARGE-LAK','Precision fixture','CA','LAK',70368744177664.02,70368744177664.02) RETURNING id) SELECT id FROM inserted`);
    const small=await receipts.create({companyCode:'CA',customerCode:'K',customerName:'Fixture customer',
      amountOriginal:0.21,receiptDate:'2026-11-19',currencyCode:'LAK',baseCurrency:'LAK',
      receivedAccountCode:'LARGE-LAK',flockInvoiceId:invoice.invoice_id,paymentKey:randomUUID()});
    await receipts.confirm(String(small.id),{allocations:[{arInvoiceId:invoice.invoice_id,allocatedAmountOriginal:0.21}]});
    await accounts.recalcBalance(account.id,{dataScope:{scopeAll:true}});
    expect(await db.query('SELECT current_balance FROM fin_cash_accounts WHERE id=$1',[account.id])).toEqual([{current_balance:'70368744177664.23'}]);
    expect(await db.query('SELECT balance_after FROM fin_cash_transactions WHERE account_id=$1',[account.id])).toEqual([{balance_after:'70368744177664.23'}]);
  });

  it('reads signed facts, gates both POST paths in the pilot phase and preserves a linked receivable', async () => {
    jest.replaceProperty(companyPolicy, 'flockArCompanyPolicies', null);
    companies = ['CA'];
    scopeLevel = 'COMPANY';

    const id = randomUUID();
    const mismatch = randomUUID();
    for (const [doc, currency] of [[id, 'LAK'], [mismatch, 'USD']]) {
      await db.query("INSERT INTO brd_flock_documents VALUES($1,'CA','SELL_HELD','POSTED','2026-11-16')", [doc]);
      await db.query(`INSERT INTO brd_flock_sales_settlements
        VALUES($1,'CA','K',$2,3000,'SIGNED-SHARED','held-665',300,10)`, [doc, currency]);
    }
    const count = async () => (await db.query('SELECT count(*)::int AS n FROM fin_ar_invoices'))[0].n;
    const before = await count();
    expect(await invoices.flockSettlement(' ' + id.toUpperCase() + ' ')).toMatchObject({
      document_id: id, creation_status: 'OUT_OF_SCOPE', reason_code: 'READ_ONLY_PHASE', business_date: '2026-11-16',
      quantity: 300, unit_price: '10.000000', held_id: 'held-665', receipt_reference: 'SIGNED-SHARED',
    });
    await expect(invoices.flockSettlement(id, true, true)).rejects.toMatchObject({ status: 409 });
    expect(await count()).toBe(before);
    const activation = jest.replaceProperty(companyPolicy, 'flockArCompanyPolicies', [{
      companyCode: 'CA', functionalCurrency: 'LAK', from: '2026-11-01', through: '2026-11-30',
      directSale: true, enabled: true, approvalReference: 'synthetic-fixture',
    }]);
    try {
      expect(await invoices.flockSettlement(id)).toMatchObject({ creation_status: 'READY' });
      expect(await invoices.flockSettlement(mismatch)).toMatchObject({ reason_code: 'CURRENCY_MISMATCH' });
      await expect(invoices.flockSettlement(mismatch, true)).rejects.toMatchObject({ status: 409 });
      expect(await count()).toBe(before);
      const [first, retry] = await Promise.all([
        invoices.flockSettlement(id, true, true), invoices.flockSettlement(id, true),
      ]);
      expect(first.invoice_id).toBe(retry.invoice_id);
      expect(await count()).toBe(before + 1);
      activation.replaceValue([]);
      expect(await invoices.flockSettlement(id, true, true)).toMatchObject({
        creation_status: 'EXISTING', invoice_id: first.invoice_id,
      });
      await db.query('UPDATE fin_ar_invoices SET status=$1 WHERE id=$2', ['CANCELLED', first.invoice_id]);
      expect(await invoices.flockSettlement(id)).toMatchObject({
        creation_status: 'REVIEW_REQUIRED', reason_code: 'AR_IDENTITY_CONFLICT',
      });
      await expect(invoices.flockSettlement(id, true)).rejects.toMatchObject({ status: 409 });
    } finally {
      activation.restore();
    }
  });

  it.each([
    ['COMP-LAO-AGRI', 'COMP-LAO-XINGCHI'],
    ['COMP-LAO-XINGCHI', 'COMP-LAO-AGRI'],
  ])('applies the approved %s trial to new and legacy entries', async (company, otherPilotCompany) => {
    companies = [company, 'CB'];
    scopeLevel = 'COMPANY';
    const makeDelivery = async (owner: string, date: string, currency: string) => {
      const id = randomUUID();
      await db.query("INSERT INTO brd_flock_documents VALUES($1,$2,'SELL_HELD','POSTED',$3)", [id, owner, date]);
      await db.query("INSERT INTO brd_flock_sales_settlements VALUES($1,$2,$4,$3,3000,$1,'held-pilot',300,10)",
        [id, owner, currency, `PILOT-${owner}`]);
      return id;
    };
    const firstDay = await makeDelivery(company, '2026-12-04', 'CNY');
    const lastDay = await makeDelivery(company, '2027-12-31', 'CNY');
    const dayBefore = await makeDelivery(company, '2026-12-03', 'CNY');
    const dayAfter = await makeDelivery(company, '2028-01-01', 'CNY');
    const foreign = await makeDelivery('CB', '2026-12-04', 'CNY');
    const unauthorized = await makeDelivery(otherPilotCompany, '2026-12-04', 'CNY');
    const wrongCurrency = await makeDelivery(company, '2026-12-04', 'LAK');

    await expect(invoices.flockSettlement(unauthorized)).rejects.toMatchObject({ status: 404 });
    for (const workbench of [true, false]) {
      await expect(invoices.flockSettlement(unauthorized, true, workbench)).rejects.toMatchObject({ status: 404 });
    }
    for (const eligible of [firstDay, lastDay]) {
      expect(await invoices.flockSettlement(eligible)).toMatchObject({ creation_status: 'READY' });
    }
    for (const [id, reason] of [
      [dayBefore, 'POLICY_MISSING'], [dayAfter, 'POLICY_MISSING'],
      [foreign, 'POLICY_MISSING'], [wrongCurrency, 'CURRENCY_MISMATCH'],
    ]) {
      expect(await invoices.flockSettlement(id)).toMatchObject({ creation_status: 'OUT_OF_SCOPE', reason_code: reason });
      for (const workbench of [true, false]) {
        await expect(invoices.flockSettlement(id, true, workbench)).rejects.toMatchObject({ status: 409 });
      }
    }

    const [created, retry] = await Promise.all([
      invoices.flockSettlement(firstDay, true, true), invoices.flockSettlement(firstDay, true),
    ]);
    expect(created.invoice_id).toBe(retry.invoice_id);
    expect(await db.query(`SELECT company_code,currency_code,base_currency,amount_original,amount_base
      FROM fin_ar_invoices WHERE source_no=$1`, [firstDay])).toEqual([{
      company_code: company, currency_code: 'CNY', base_currency: 'CNY', amount_original: '3000.00', amount_base: '3000.00',
    }]);

    const endOfPilot = await invoices.flockSettlement(lastDay, true);
    expect(endOfPilot).toMatchObject({ creation_status: 'EXISTING', document_id: lastDay });
    expect(endOfPilot.invoice_id).not.toBe(created.invoice_id);

    jest.replaceProperty(companyPolicy, 'flockArCompanyPolicies', []);
    expect(await invoices.flockSettlement(firstDay, true)).toMatchObject({
      creation_status: 'EXISTING', invoice_id: created.invoice_id,
    });

    const accountCode = `PILOT-CNY-${company}`;
    await db.query(`INSERT INTO fin_cash_accounts (account_code,account_name,company_code,currency_code)
      VALUES ($1,'Isolated pilot account',$2,'CNY')`, [accountCode, company]);
    const receipt = await receipts.create({
      companyCode: company, customerCode: `PILOT-${company}`, customerName: 'Fixture customer',
      amountOriginal: 1000, receiptDate: '2026-12-04', currencyCode: 'CNY', baseCurrency: 'CNY',
      exchangeRate: 1, receivedAccountCode: accountCode, flockInvoiceId: created.invoice_id, paymentKey: randomUUID(),
    });
    await receipts.confirm(String(receipt.id), {
      allocations: [{ arInvoiceId: created.invoice_id, allocatedAmountOriginal: 1000 }],
    });
    expect(await invoices.flockSettlement(firstDay)).toMatchObject({
      collection_status: 'PARTIAL', received_amount: '1000.00', outstanding_amount: '2000.00',
    });
    expect(await db.query(`SELECT company_code,currency_code,amount,direction,balance_after
      FROM fin_cash_transactions WHERE source_type='AR_RECEIPT' AND source_id=$1`, [receipt.id])).toEqual([{
      company_code: company, currency_code: 'CNY', amount: '1000.00', direction: 'IN', balance_after: '1000.00',
    }]);
    expect(await db.query('SELECT current_balance FROM fin_cash_accounts WHERE account_code=$1', [accountCode]))
      .toEqual([{ current_balance: '1000.00' }]);
  });

  it('posts, partially settles, and reverses the pilot LAK receivable through HTTP and PostgreSQL', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick','setImmediate','clearImmediate','setTimeout','clearTimeout',
      'setInterval','clearInterval','performance','hrtime','queueMicrotask'] });
    jest.setSystemTime(new Date('2026-12-08T11:00:00+07:00'));
    const migration = db.createQueryRunner();
    try {
      await new FlockArFxPilot1796475600000().up(migration);
    } finally {
      await migration.release();
    }
    const company = 'COMP-LAO-AGRI';
    const customer = 'PILOT-COMP-LAO-AGRI';
    companies = [company];
    scopeLevel = 'COMPANY';
    const id = randomUUID();
    const readinessId = randomUUID();
    const legacyId = randomUUID();
    const testOnlyId = randomUUID();
    const outOfRangeId = randomUUID();
    await db.query("INSERT INTO brd_flock_documents VALUES($1,$2,'SELL_HELD','POSTED','2026-12-04')", [id, company]);
    await db.query("INSERT INTO brd_flock_sales_settlements VALUES($1,$2,$3,'LAK',500000,'TEST-SIGNED','held',500,1000)", [id, company, customer]);
    await db.query("INSERT INTO brd_flock_documents VALUES($1,$2,'SELL_HELD','POSTED','2026-12-08')", [readinessId, company]);
    await db.query("INSERT INTO brd_flock_sales_settlements VALUES($1,$2,$3,'LAK',20000,'151515','held',200,100)", [readinessId, company, customer]);
    await db.query("INSERT INTO brd_flock_documents VALUES($1,$2,'SELL_HELD','POSTED','2026-12-05')", [legacyId, company]);
    await db.query("INSERT INTO brd_flock_sales_settlements VALUES($1,$2,$3,'LAK',500000,'legacy-cs','held',500,1000)", [legacyId, company, customer]);
    await db.query("INSERT INTO brd_flock_documents VALUES($1,$2,'SELL_HELD','POSTED','2026-12-05')", [testOnlyId, company]);
    await db.query("INSERT INTO brd_flock_sales_settlements VALUES($1,$2,$3,'LAK',20000,'test-only-cs','held',200,100)", [testOnlyId, company, customer]);
    await db.query("INSERT INTO brd_flock_documents VALUES($1,$2,'SELL_HELD','POSTED','2026-12-07')", [outOfRangeId, company]);
    await db.query("INSERT INTO brd_flock_sales_settlements VALUES($1,$2,$3,'LAK',20000,'range-cs','held',200,100)", [outOfRangeId, company, customer]);
    await db.query(`INSERT INTO fin_cash_accounts(account_code,account_name,company_code,currency_code) VALUES
      ('MONG-LAK-TEST','Fixture LAK', $1,'LAK'),('MONG-CNY-TEST','Fixture CNY', $1,'CNY')`, [company]);

    const mod = await Test.createTestingModule({
      controllers: [FinArController],
      providers: [{ provide: ArInvoicesService, useValue: invoices }, { provide: ArReceiptsService, useValue: receipts }],
    }).overrideGuard(MenuGuard).useValue({ canActivate: (context: ExecutionContext) => {
      // The fixture supplies permissions, while the HTTP route still declares its actual operation type.
      const menu = Reflect.getMetadata(REQUIRE_MENU_KEY, context.getHandler());
      return context.switchToHttp().getRequest().headers['x-test-operation'] ===
        (menu?.menu === 'MENU_FIN2_AR_LEDGER' && menu?.perm === 'E' ? 'M' : menu?.perm);
    } }).overrideGuard(DataScopeGuard).useValue({ canActivate: () => true }).compile();
    const app = mod.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    const api = request(app.getHttpServer());
    const base = '/api/v2/finance/ar';
    const original = base + '/flock-settlements/' + id;
    const readiness = base + '/flock-settlements/' + readinessId;
    const controls = (date = '2026-12-08') => api.get(base + '/flock-fx/controls?date=' + date).set('x-test-operation','M');
    const get = (path: string) => api.get(path).set('x-test-operation','V');
    const post = (path: string, role: 'E' | 'A' | 'M' = 'E') => api.post(base + path).set('x-test-operation',role);
    const testReference = 'ISSUE-677-SYNTHETIC-2026-12-05';
    // Isolated scenario quotes exercise the accounting paths independently of the production test-only approval route.
    const quote = (date: string, rate: string, revision: number) => db.query(`INSERT INTO fin_flock_ar_fx_quotes
      (company_code,rate_date,rate,revision,source_reference,approved_by) VALUES($1,$2,$3,$4,'isolated scenario','fixture')`,
    [company, date, rate, revision]);
    const period = (state: string, version: number) => ({
      month: '2026-12', state, expectedVersion: version, sourceReference: testReference,
    });
    const dailyQuote = { rateDate: '2026-12-08', rate: '0.00041', expectedRevision: 0,
      sourceReference: 'MONG-QUOTE-EVIDENCE-2026-12-08' };
    const [legacyQuote] = await db.query(`INSERT INTO fin_flock_ar_fx_quotes
      (company_code,rate_date,rate,revision,source_reference,approved_by) VALUES($1,'2026-12-05','0.00035783',1,$2,'legacy-fixture') RETURNING id`,
      [company, testReference]);
    const [legacyInvoice] = await db.query(`INSERT INTO fin_ar_invoices
      (ar_no,source_type,source_no,company_code,customer_code,customer_name,invoice_date,currency_code,base_currency,
       amount_original,exchange_rate,amount_base,balance_amount_original,balance_amount_base,status,collection_status,
       created_by,updated_by,flock_fx_quote_id)
      VALUES($1,'MANUAL',$2,$3,$4,'Fixture customer','2026-12-05','LAK','CNY',500000,0.00035783,178.92,
       500000,178.92,'OPEN','UNRECEIVED','legacy-fixture','legacy-fixture',$5) RETURNING id`,
      ['AR-FLOCK-' + legacyId, legacyId, company, customer, legacyQuote.id]);
    const [legacyAccount] = await db.query(`INSERT INTO fin_cash_accounts
      (account_code,account_name,company_code,currency_code,opening_balance,current_balance)
      VALUES('MONG-LEGACY-LAK','Legacy fixture account',$1,'LAK',500000,500000) RETURNING id`, [company]);
    const [legacyReceipt] = await db.query(`INSERT INTO fin_ar_receipts
      (receipt_no,company_code,customer_code,customer_name,receipt_date,currency_code,amount_original,exchange_rate,
       amount_base,base_currency,receipt_method,received_account_code,bank_ref,status,created_by,updated_by,flock_fx_quote_id)
      VALUES('FR-LEGACY-SYNTHETIC',$1,$2,'Fixture customer','2026-12-05','LAK',500000,0.00035783,178.92,'CNY',
       'BANK_TRANSFER','MONG-LEGACY-LAK','LEGACY-BANK-REF','CONFIRMED','legacy-fixture','legacy-fixture',$3) RETURNING id`,
      [company, customer, legacyQuote.id]);
    const [legacyTransaction] = await db.query(`INSERT INTO fin_cash_transactions
      (txn_no,account_id,account_code,account_name,company_code,direction,source_type,source_id,source_no,currency_code,
       amount,balance_after,txn_date,remark,created_by)
      VALUES('TX-LEGACY-SYNTHETIC',$1,'MONG-LEGACY-LAK','Legacy fixture account',$2,'IN','AR_RECEIPT',$3,
       'FR-LEGACY-SYNTHETIC','LAK',500000,500000,'2026-12-05','legacy fixture','legacy-fixture') RETURNING id`,
      [legacyAccount.id, company, legacyReceipt.id]);
    const [legacyAllocation] = await db.query(`INSERT INTO fin_ar_receipt_allocations
      (receipt_id,receipt_no,ar_invoice_id,ar_no,allocated_amount_original,allocated_amount_base,currency_code)
      VALUES($1,'FR-LEGACY-SYNTHETIC',$2,$3,500000,178.92,'LAK') RETURNING id`,
      [legacyReceipt.id, legacyInvoice.id, 'AR-FLOCK-' + legacyId]);
    await db.query(`UPDATE fin_ar_invoices SET received_amount_original=500000,received_amount_base=178.92,
      balance_amount_original=0,balance_amount_base=0,status='RECEIVED',collection_status='RECEIVED' WHERE id=$1`,
      [legacyInvoice.id]);
    await db.query(`INSERT INTO fin_flock_ar_fx_events
      (receipt_id,direction,invoice_id,allocation_id,cash_transaction_id,receipt_quote_id,payment_reference,account_id,
       posting_date,period_version,cash_base,ar_release_base,fx_difference,actor)
      VALUES($1,'IN',$2,$3,$4,$5,'LEGACY-BANK-REF',$6,'2026-12-05',1,178.92,178.92,0,'legacy-fixture')`,
      [legacyReceipt.id, legacyInvoice.id, legacyAllocation.id, legacyTransaction.id, legacyQuote.id, legacyAccount.id]);
    try {
      expect((await get(original).expect(200)).body).toMatchObject({ reason_code: 'FX_PERIOD_NOT_CONFIGURED', currency_code: 'LAK' });
      expect((await get(readiness).expect(200)).body).toMatchObject({ reason_code: 'FX_PERIOD_NOT_CONFIGURED', business_date: '2026-12-08' });
      expect((await get(base + '/flock-settlements/' + legacyId).expect(200)).body).toMatchObject({
        creation_status: 'EXISTING', invoice_id: String(legacyInvoice.id), exchange_rate: '0.00035783',
        amount_base: '178.92', rate_date: '2026-12-05', quote_revision: 1,
        collection_status: 'RECEIVED', received_amount: '500000.00', outstanding_amount: '0.00',
      });
      expect((await get(base + '/invoices/' + legacyInvoice.id).expect(200)).body).toMatchObject({
        id: String(legacyInvoice.id), flock_fx_quote_id: String(legacyQuote.id), exchange_rate: '0.00035783',
        received_amount_original: '500000.00', balance_amount_original: '0.00',
      });
      expect((await controls().expect(200)).body).toMatchObject({
        quote: null, period: null, rate_date: '2026-12-08', can_approve_quote: false,
      });
      await post('/flock-fx/periods','A').send(period('OPEN',0)).expect(403);
      shadow = true;
      expect((await controls().expect(200)).body).toMatchObject({ quote: null, period: null, can_manage: false,
        rate_date: '2026-12-08', can_approve_quote: false });
      await post('/flock-fx/periods','M').send(period('OPEN',0)).expect(403);
      await post('/flock-fx/quotes','M').send(dailyQuote).expect(403);
      expect((await controls().expect(200)).body).toMatchObject({ quote: null, period: null, can_manage: false,
        rate_date: '2026-12-08', can_approve_quote: false });
      shadow = false;
      ledgerEditor = false;
      await post('/flock-fx/periods','M').send(period('OPEN',0)).expect(403);
      ledgerEditor = true;
      await post('/flock-fx/periods','M').send({ ...period('OPEN',0), sourceReference: 'UNVERIFIED' }).expect(409);
      await post('/flock-fx/periods','M').send({ ...period('OPEN',0), month: '2027-01' }).expect(409);
      await post('/flock-fx/quotes','M').send(dailyQuote).expect(409);
      await post('/flock-fx/periods','M').send(period('OPEN',0)).expect(201);
      expect((await get(original).expect(200)).body.reason_code).toBe('FX_QUOTE_MISSING');
      expect((await get(base + '/flock-settlements/' + testOnlyId).expect(200)).body)
        .toMatchObject({ creation_status: 'OUT_OF_SCOPE', reason_code: 'FX_QUOTE_TEST_ONLY' });
      await post('/flock-settlements/' + testOnlyId + '?quoteRevision=1').send({}).expect(409);
      expect(await db.query('SELECT id FROM fin_ar_invoices WHERE source_no=$1', [testOnlyId])).toEqual([]);
      expect((await controls('2026-12-05').expect(200)).body.quote)
        .toMatchObject({ rate: '0.00035783', revision: 1, source_reference: testReference });
      await post('/flock-fx/quotes','M').send({ rateDate: '2026-12-05', rate: '0.00035783', expectedRevision: 1,
        sourceReference: 'MONG-QUOTE-EVIDENCE-2026-12-05' }).expect(201);
      expect((await get(base + '/flock-settlements/' + testOnlyId).expect(200)).body)
        .toMatchObject({ creation_status: 'READY', reason_code: null, exchange_rate: '0.00035783',
          amount_base: '7.16', quote_revision: 2 });
      expect((await get(base + '/flock-settlements/' + legacyId).expect(200)).body)
        .toMatchObject({ creation_status: 'EXISTING', invoice_id: String(legacyInvoice.id), quote_revision: 1,
          exchange_rate: '0.00035783', amount_base: '178.92', collection_status: 'RECEIVED',
          received_amount: '500000.00', outstanding_amount: '0.00' });
      expect((await controls().expect(200)).body).toMatchObject({ can_manage: true, rate_date: '2026-12-08',
        can_approve_quote: true, period: { state: 'OPEN', version: 1 }, quote: null });
      expect((await controls('2026-12-31').expect(200)).body).toMatchObject({
        rate_date: '2026-12-31', can_approve_quote: false,
      });
      companies = ['CB'];
      await post('/flock-fx/quotes','M').send(dailyQuote).expect(403);
      companies = [company];
      await post('/flock-fx/quotes','M').send({ ...dailyQuote, rateDate: '2027-01-01' }).expect(409);
      await post('/flock-fx/quotes','M').send({ ...dailyQuote, rateDate: '2027-02-01' }).expect(409);
      await post('/flock-fx/quotes','M').send({ ...dailyQuote, rateDate: '2026-12-31' }).expect(409);
      await post('/flock-fx/quotes','M').send({ ...dailyQuote, sourceReference: testReference }).expect(409);
      const concurrentQuotes = await Promise.all([
        post('/flock-fx/quotes','M').send(dailyQuote), post('/flock-fx/quotes','M').send(dailyQuote),
      ]);
      expect(concurrentQuotes.map(result => result.status)).toEqual([201,201]);
      expect(concurrentQuotes[0].body.id).toBe(concurrentQuotes[1].body.id);
      expect(await db.query(`SELECT count(*)::int AS count FROM fin_flock_ar_fx_quotes
        WHERE company_code=$1 AND rate_date='2026-12-08'`, [company])).toEqual([{ count: 1 }]);
      const approved = concurrentQuotes.find(result => result.status === 201)!.body;
      expect(approved).toMatchObject({ rate_date: '2026-12-08', rate: '0.00041000', revision: 1,
        source_reference: dailyQuote.sourceReference });
      await post('/flock-fx/quotes','M').send({ ...dailyQuote, expectedRevision: 1 }).expect(201);
      await post('/flock-fx/quotes','M').send({ ...dailyQuote, rate: '0.000358', expectedRevision: 0,
        sourceReference: 'STALE-QUOTE-RETRY' }).expect(409);
      const versionedDate = { ...dailyQuote, rateDate: '2026-12-06', rate: '0.000358', sourceReference: 'MONG-QUOTE-EVIDENCE-2026-12-06' };
      await post('/flock-fx/quotes','M').send(versionedDate).expect(201);
      await post('/flock-fx/quotes','M').send(versionedDate).expect(201);
      await post('/flock-fx/quotes','M').send({ ...versionedDate, rate: '0.000359', expectedRevision: 1,
        sourceReference: 'MONG-QUOTE-EVIDENCE-2026-12-06-R2' }).expect(201);
      expect(await db.query(`SELECT revision,rate::text FROM fin_flock_ar_fx_quotes
        WHERE company_code=$1 AND rate_date='2026-12-06' ORDER BY revision`, [company]))
        .toEqual([{ revision: 1, rate: '0.00035800' }, { revision: 2, rate: '0.00035900' }]);
      expect((await controls().expect(200)).body).toMatchObject({ can_approve_quote: true,
        quote: { rate: '0.00041000', revision: 1 } });
      const outOfRangeQuote = { ...dailyQuote, rateDate: '2026-12-07', rate: '9999999999',
        sourceReference: 'MONG-QUOTE-EVIDENCE-2026-12-07-OUT-OF-RANGE' };
      await post('/flock-fx/quotes','M').send(outOfRangeQuote).expect(201);
      expect((await get(base + '/flock-settlements/' + outOfRangeId).expect(200)).body)
        .toMatchObject({ creation_status: 'OUT_OF_SCOPE', reason_code: 'FX_AMOUNT_OUT_OF_RANGE' });
      await post('/flock-settlements/' + outOfRangeId + '?quoteRevision=1').send({}).expect(409);
      expect(await db.query('SELECT id FROM fin_ar_invoices WHERE source_no=$1', [outOfRangeId])).toEqual([]);
      jest.setSystemTime(new Date('2026-12-07T16:59:00Z'));
      expect((await get(readiness).expect(200)).body.reason_code).toBe('FX_DELIVERY_DATE_IN_FUTURE');
      jest.setSystemTime(new Date('2026-12-07T17:00:00Z'));
      shadow = true;
      const preview = (await get(readiness).expect(200)).body;
      expect(preview).toMatchObject({ document_id: readinessId, receipt_reference: '151515', settlement_amount: '20000.00',
        currency_code: 'LAK', base_currency: 'CNY', exchange_rate: '0.00041000', amount_base: '8.20',
        creation_status: 'READY', collection_status: 'PENDING_FINANCE', quote_revision: 1, reason_code: null });
      expect(preview).not.toHaveProperty('invoice_id');
      expect(await db.query('SELECT id FROM fin_ar_invoices WHERE source_no=$1', [readinessId])).toEqual([]);
      shadow = false;
      jest.setSystemTime(new Date('2026-12-10T11:00:00+07:00'));
      await quote('2026-12-04', '0.00035783', 1);
      await post('/flock-settlements/' + id).send({}).expect(409);
      const ready = (await get(original).expect(200)).body;
      expect(ready).toMatchObject({ creation_status: 'READY', base_currency: 'CNY', quote_revision: 1 });
      const issued = (await post('/flock-settlements/' + id + '?quoteRevision=1').send({}).expect(201)).body;
      expect(issued).toMatchObject({ settlement_amount: '500000.00', currency_code: 'LAK', base_currency: 'CNY', amount_base: '178.92' });
      const ar = issued.invoice_id;
      const draftBody = (amount: number, account: string, reference: string, key = randomUUID()) => ({
        flockInvoiceId: ar, paymentKey: key, companyCode: company, customerCode: customer, customerName: 'Fixture customer',
        currencyCode: 'LAK', amountOriginal: amount, receiptDate: '2026-12-05', receivedAccountCode: account, bankRef: reference,
      });
      const confirm = (receiptId: number, amount: number, role: 'E' | 'A' = 'A') =>
        post('/receipts/' + receiptId + '/confirm',role).send({ allocations: [{ arInvoiceId: ar, allocatedAmountOriginal: amount }] });
      await post('/receipts').send({ ...draftBody(100001, 'MONG-LAK-TEST', 'unquoted'), receiptDate: '2026-12-09' }).expect(409);
      await quote('2026-12-05', '0.00036129', 3);
      const wrong = (await post('/receipts').send(draftBody(100001, 'MONG-CNY-TEST', 'wrong')).expect(201)).body;
      await confirm(wrong.id,100001).expect(400);
      await post('/receipts/' + wrong.id + '/cancel').send({}).expect(201);
      const firstBody = draftBody(100001, 'MONG-LAK-TEST', 'payment-1');
      const first = (await post('/receipts').send(firstBody).expect(201)).body;
      expect(first.amount_base).toBe('36.13');
      await confirm(first.id,100001,'E').expect(403);
      const attempts = await Promise.all([confirm(first.id,100001).expect(201),confirm(first.id,100001).expect(201)]);
      expect(attempts[0].body.fxEvents).toEqual([expect.objectContaining({ cash_base: '36.13', ar_release_base: '35.78', fx_difference: '0.35' })]);
      await post('/receipts').send({ ...firstBody, amountOriginal: 100002 }).expect(409);
      const stale = (await post('/receipts').send(draftBody(399999, 'MONG-LAK-TEST', 'payment-2')).expect(201)).body;
      await quote('2026-12-05', '0.00034567', 4);
      await confirm(stale.id,399999).expect(409);
      await post('/receipts/' + stale.id + '/cancel').send({}).expect(201);
      await quote('2026-12-06', '0.00034567', 3);
      const second = (await post('/receipts').send({
        ...draftBody(399999, 'MONG-LAK-TEST', 'payment-2'), receiptDate: '2026-12-06',
      }).expect(201)).body;
      expect((await confirm(second.id,399999).expect(201)).body.fxEvents).toEqual([
        expect.objectContaining({ cash_base: '138.27', ar_release_base: '143.14', fx_difference: '-4.87' }),
      ]);
      expect((await get(original).expect(200)).body.outstanding_amount).toBe('0.00');
      const refund = { reason: 'Fixture refund', refundReference: 'refund-1', refundDate: '2026-12-06' };
      await post('/receipts/' + first.id + '/reverse-flock','A').send({ reason: refund.reason }).expect(400);
      await post('/receipts/' + first.id + '/reverse-flock','A').send({ ...refund, refundDate: '2026-12-05' }).expect(409);
      await post('/receipts/' + first.id + '/reverse-flock','A').send(refund).expect(201);
      await post('/receipts/' + first.id + '/reverse-flock','A').send(refund).expect(201);
      await post('/receipts/' + first.id + '/reverse-flock','A').send({ ...refund, refundReference: 'changed' }).expect(409);
      expect((await get(original).expect(200)).body).toMatchObject({ invoice_id: ar, outstanding_amount: '100001.00', collection_status: 'PARTIAL' });
      expect((await get(base + '/invoices/' + ar).expect(200)).body).toMatchObject({ id: ar, balance_amount_base: '35.78' });
      expect((await get(base + '/invoices').expect(200)).body.items).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: ar, balance_amount_original: '100001.00' }),
      ]));
      expect(await db.query("SELECT current_balance FROM fin_cash_accounts WHERE account_code='MONG-LAK-TEST'"))
        .toEqual([{ current_balance: '399999.00' }]);
      expect(await db.query(`SELECT cash_base,ar_release_base,fx_difference,refund_cash_base,refund_cash_delta FROM fin_flock_ar_fx_events
        WHERE receipt_id=$1 AND direction='OUT'`, [first.id]))
        .toEqual([{ cash_base: '-36.13', ar_release_base: '-35.78', fx_difference: '-0.35',
          refund_cash_base: '-34.57', refund_cash_delta: '1.56' }]);
      await post('/flock-fx/periods','M').send(period('CLOSED',1)).expect(409);
      await quote('2026-12-06', '0.00036000', 4);
      const third = (await post('/receipts').send({
        ...draftBody(100001, 'MONG-LAK-TEST', 'payment-3'), receiptDate: '2026-12-06',
      }).expect(201)).body;
      expect((await confirm(third.id,100001).expect(201)).body.fxEvents).toEqual([
        expect.objectContaining({ cash_base: '36.00', ar_release_base: '35.78', fx_difference: '0.22' }),
      ]);
      expect((await get(base + '/invoices/' + ar).expect(200)).body).toMatchObject({ balance_amount_base: '0.00' });
      await post('/flock-fx/periods','M').send(period('CLOSED',1)).expect(201);
      expect((await controls().expect(200)).body.period).toMatchObject({ state: 'CLOSED', version: 2 });
      expect((await get(readiness).expect(200)).body.reason_code).toBe('FX_PERIOD_NOT_OPEN');
      await post('/receipts').send(draftBody(100001, 'MONG-LAK-TEST', 'closed')).expect(409);
      await post('/receipts/' + second.id + '/reverse-flock','A').send({ ...refund, refundReference: 'refund-closed' }).expect(409);

      // Ordinary AR is multi-currency at the company level, while each receipt and
      // allocation must stay in the invoice's original currency.
      const makeInvoice = async (currencyCode: 'CNY' | 'LAK', amountOriginal = 100,
        owner = company, customerCode = customer) =>
        (await post('/invoices').send({ companyCode: owner, customerCode, customerName: 'Fixture customer',
          currencyCode, amountOriginal, exchangeRate: currencyCode === 'LAK' ? 0.00035783 : 1,
          amountBase: currencyCode === 'LAK' ? 0.04 : amountOriginal, baseCurrency: 'CNY',
          invoiceDate: '2026-12-05' }).expect(201)).body;
      const cnyInvoice = await makeInvoice('CNY');
      const lakInvoice = await makeInvoice('LAK');
      const legacyCnyInvoice = await makeInvoice('CNY', 20);
      await db.query('UPDATE fin_ar_invoices SET customer_code=NULL WHERE id=$1', [legacyCnyInvoice.id]);
      const wrongCustomerInvoice = await makeInvoice('CNY', 100, company, 'WRONG-CUSTOMER');
      companies = [company, 'CB'];
      const wrongCompanyInvoice = await makeInvoice('CNY', 100, 'CB');
      companies = [company];
      const [cnyAccount] = await db.query("SELECT id FROM fin_cash_accounts WHERE account_code='MONG-CNY-TEST'");
      const makeOrdinaryReceipt = async (currencyCode: 'CNY' | 'LAK', amountOriginal: number,
        accountCode: string, reference: string) => (await post('/receipts').send({
          companyCode: company, customerCode: customer, customerName: 'Fixture customer',
          receiptDate: '2026-12-07', currencyCode, amountOriginal, baseCurrency: 'CNY',
          exchangeRate: currencyCode === 'LAK' ? 0.00035783 : 1,
          amountBase: currencyCode === 'LAK' ? Math.round(amountOriginal * 0.00035783 * 100) / 100 : amountOriginal,
          receivedAccountCode: accountCode, bankRef: reference,
        }).expect(201)).body;
      const confirmOrdinary = (receiptId: number, allocations: Array<{ arInvoiceId: number; allocatedAmountOriginal: number }>,
        receiveAccountId?: string) => post('/receipts/' + receiptId + '/confirm', 'A').send({
        allocations: allocations.map(allocation => ({ ...allocation, arInvoiceId: String(allocation.arInvoiceId) })),
        receiveAccountId,
      });
      const beforeSummary = (await get(base + '/summary').expect(200)).body;
      const initialCash = await db.query("SELECT account_code,current_balance FROM fin_cash_accounts WHERE account_code IN ('MONG-CNY-TEST','MONG-LAK-TEST') ORDER BY account_code");
      const initialTransactions = Number((await db.query("SELECT count(*)::int AS n FROM fin_cash_transactions WHERE source_type='AR_RECEIPT'"))[0].n);
      const initialAllocations = Number((await db.query('SELECT count(*)::int AS n FROM fin_ar_receipt_allocations'))[0].n);
      const invoiceState = async (id: string) => db.query('SELECT received_amount_original,balance_amount_original,status FROM fin_ar_invoices WHERE id=$1',[id]);
      const cnyBeforeReject = await invoiceState(cnyInvoice.id);
      const lakBeforeReject = await invoiceState(lakInvoice.id);
      const wrongCustomerBeforeReject = await invoiceState(wrongCustomerInvoice.id);
      const wrongCompanyBeforeReject = await invoiceState(wrongCompanyInvoice.id);

      const lakToCny = await makeOrdinaryReceipt('LAK', 1000, 'MONG-LAK-TEST', 'ordinary-lak-to-cny');
      await confirmOrdinary(lakToCny.id, [{ arInvoiceId: cnyInvoice.id, allocatedAmountOriginal: 10 }]).expect(400);
      const cnyToLak = await makeOrdinaryReceipt('CNY', 10, 'MONG-CNY-TEST', 'ordinary-cny-to-lak');
      await confirmOrdinary(cnyToLak.id, [{ arInvoiceId: lakInvoice.id, allocatedAmountOriginal: 10 }]).expect(400);
      const wrongCustomer = await makeOrdinaryReceipt('CNY', 10, 'MONG-CNY-TEST', 'ordinary-wrong-customer');
      await confirmOrdinary(wrongCustomer.id, [{ arInvoiceId: wrongCustomerInvoice.id, allocatedAmountOriginal: 10 }]).expect(400);
      companies = [company, 'CB'];
      const wrongCompany = await makeOrdinaryReceipt('CNY', 10, 'MONG-CNY-TEST', 'ordinary-wrong-company');
      await confirmOrdinary(wrongCompany.id, [{ arInvoiceId: wrongCompanyInvoice.id, allocatedAmountOriginal: 10 }]).expect(400);
      companies = [company];
      const accountCodeMismatch = await makeOrdinaryReceipt('LAK', 1000, 'MONG-CNY-TEST', 'ordinary-wrong-account-code');
      await confirmOrdinary(accountCodeMismatch.id, [], undefined).expect(400);
      const accountCompanyMismatch = await makeOrdinaryReceipt('LAK', 1000, 'OTHER-LAK', 'ordinary-wrong-account-company');
      await confirmOrdinary(accountCompanyMismatch.id, [], undefined).expect(403);
      const accountIdMismatch = await makeOrdinaryReceipt('LAK', 1000, 'MONG-LAK-TEST', 'ordinary-wrong-account-id');
      await confirmOrdinary(accountIdMismatch.id, [], String(cnyAccount.id)).expect(400);
      const mixed = await makeOrdinaryReceipt('CNY', 120, 'MONG-CNY-TEST', 'ordinary-mixed-allocation');
      await confirmOrdinary(mixed.id, [
        { arInvoiceId: cnyInvoice.id, allocatedAmountOriginal: 10 },
        { arInvoiceId: lakInvoice.id, allocatedAmountOriginal: 10 },
      ]).expect(400);
      const overAllocated = await makeOrdinaryReceipt('CNY', 120, 'MONG-CNY-TEST', 'ordinary-cumulative-overage');
      await confirmOrdinary(overAllocated.id, [
        { arInvoiceId: cnyInvoice.id, allocatedAmountOriginal: 60 },
        { arInvoiceId: cnyInvoice.id, allocatedAmountOriginal: 50 },
      ]).expect(400);
      const invalidPrecision = await makeOrdinaryReceipt('CNY', 10, 'MONG-CNY-TEST', 'ordinary-invalid-precision');
      await confirmOrdinary(invalidPrecision.id, [{ arInvoiceId: cnyInvoice.id, allocatedAmountOriginal: 1.005 }]).expect(400);
      for (const receipt of [lakToCny, cnyToLak, wrongCustomer, wrongCompany, accountCodeMismatch, accountCompanyMismatch, accountIdMismatch, mixed, overAllocated, invalidPrecision]) {
        expect((await get(base + '/receipts/' + receipt.id).expect(200)).body.status).toBe('DRAFT');
        expect(await db.query('SELECT id FROM fin_ar_receipt_allocations WHERE receipt_id=$1',[receipt.id])).toEqual([]);
        expect(await db.query("SELECT id FROM fin_cash_transactions WHERE source_type='AR_RECEIPT' AND source_id=$1",[receipt.id])).toEqual([]);
      }
      expect(await invoiceState(cnyInvoice.id)).toEqual(cnyBeforeReject);
      expect(await invoiceState(lakInvoice.id)).toEqual(lakBeforeReject);
      expect(await invoiceState(wrongCustomerInvoice.id)).toEqual(wrongCustomerBeforeReject);
      expect(await invoiceState(wrongCompanyInvoice.id)).toEqual(wrongCompanyBeforeReject);
      expect(await db.query("SELECT account_code,current_balance FROM fin_cash_accounts WHERE account_code IN ('MONG-CNY-TEST','MONG-LAK-TEST') ORDER BY account_code")).toEqual(initialCash);
      expect(Number((await db.query("SELECT count(*)::int AS n FROM fin_cash_transactions WHERE source_type='AR_RECEIPT'"))[0].n)).toBe(initialTransactions);
      expect(Number((await db.query('SELECT count(*)::int AS n FROM fin_ar_receipt_allocations'))[0].n)).toBe(initialAllocations);

      const successful = await makeOrdinaryReceipt('CNY', 10, 'MONG-CNY-TEST', 'ordinary-same-currency');
      await confirmOrdinary(successful.id, [{ arInvoiceId: cnyInvoice.id, allocatedAmountOriginal: 0.01 },
        { arInvoiceId: cnyInvoice.id, allocatedAmountOriginal: 9.99 }]).expect(201);
      const legacyCnyReceipt = await makeOrdinaryReceipt('CNY', 5, 'MONG-CNY-TEST', 'ordinary-legacy-cny-customer');
      await confirmOrdinary(legacyCnyReceipt.id, [{ arInvoiceId: legacyCnyInvoice.id, allocatedAmountOriginal: 5 }]).expect(201);
      const lakSuccess = await makeOrdinaryReceipt('LAK', 1000, 'MONG-LAK-TEST', 'ordinary-same-currency-lak');
      await confirmOrdinary(lakSuccess.id, [{ arInvoiceId: lakInvoice.id, allocatedAmountOriginal: 20 }]).expect(201);
      const beforeUnallocatedSummary = (await get(base + '/summary').expect(200)).body;
      const unallocated = await makeOrdinaryReceipt('LAK', 1000, 'MONG-LAK-TEST', 'ordinary-unallocated');
      await confirmOrdinary(unallocated.id, []).expect(201);
      const afterSummary = (await get(base + '/summary').expect(200)).body;
      const currencyRow = (summary: any, code: string) => summary.byCurrency.find((row: any) => row.currency_code === code);
      expect(currencyRow(afterSummary, 'CNY')).toMatchObject({
        amount: currencyRow(beforeSummary, 'CNY').amount,
        balance: (Number(currencyRow(beforeSummary, 'CNY').balance) - 15).toFixed(2),
        count: currencyRow(beforeSummary, 'CNY').count,
        received: (Number(currencyRow(beforeSummary, 'CNY').received ?? 0) + 15).toFixed(2),
      });
      expect(currencyRow(afterSummary, 'LAK')).toMatchObject({
        amount: currencyRow(beforeSummary, 'LAK').amount,
        balance: (Number(currencyRow(beforeSummary, 'LAK').balance) - 20).toFixed(2),
        count: currencyRow(beforeSummary, 'LAK').count,
        received: (Number(currencyRow(beforeSummary, 'LAK').received ?? 0) + 20).toFixed(2),
      });
      expect(afterSummary.byCurrency).toEqual(beforeUnallocatedSummary.byCurrency);
      expect(afterSummary.byStatus.reduce((sum: number, row: { count: string }) => sum + Number(row.count), 0))
        .toBe(afterSummary.total_invoices);
      expect((await get(base + '/receipts/' + unallocated.id).expect(200)).body.status).toBe('CONFIRMED');
      expect(await db.query('SELECT id FROM fin_ar_receipt_allocations WHERE receipt_id=$1',[unallocated.id])).toEqual([]);
      expect((await get(base + '/invoices/' + cnyInvoice.id).expect(200)).body).toMatchObject({
        received_amount_original: '10.00', balance_amount_original: '90.00', status: 'PARTIALLY_RECEIVED',
      });
      expect((await get(base + '/invoices/' + legacyCnyInvoice.id).expect(200)).body).toMatchObject({
        received_amount_original: '5.00', balance_amount_original: '15.00', status: 'PARTIALLY_RECEIVED',
      });
    } finally {
      ledgerEditor = true;
      await app.close();
    }
  }, 20000);

  it('requires real production-day controls and keeps managed company currencies and receipt events isolated', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick','setImmediate','clearImmediate','setTimeout','clearTimeout',
      'setInterval','clearInterval','performance','hrtime','queueMicrotask'] });
    jest.setSystemTime(new Date('2026-12-10T11:00:00+07:00'));
    const company = 'COMP-LAO-RUNTIME-FIXTURE';
    const customer = 'PILOT-COMP-LAO-RUNTIME-FIXTURE';
    const day = '2026-12-10';
    companies = [company];
    scopeLevel = 'COMPANY';
    await db.query("INSERT INTO sys_organizations VALUES($1,'COMPANY','ACTIVE')", [company]);
    await db.query("INSERT INTO sal_customers(customer_no,company_code,customer_name) VALUES($1,$2,'Fixture customer')", [customer, company]);
    const migration = db.createQueryRunner();
    try {
      if (!await migration.hasTable('fin_flock_ar_fx_quotes')) await new FlockArFxPilot1796475600000().up(migration);
      await new FlockArCurrencyPolicies1796731200000().up(migration);
      await new FlockArCompanyFxControls1796731300000().up(migration);
      await new FlockArRuntimeActivations1796731400000().up(migration);
    } finally {
      await migration.release();
    }
    const rolloutAuth = {
      get: () => ({ userId: 'verified-local-release-operator', permissions: ['MENU_FIN2_AR:A', 'MENU_FIN2_AR_LEDGER:E'] }),
    } as unknown as ClsService;
    const policyScope = {
      assertCompanyScope: async (code: string) => {
        if (code !== company) throw new Error('fixture company only');
      },
    } as FlockArCurrencyPoliciesService;
    const rollout = new FlockArRuntimeRolloutService(db, rolloutAuth, policyScope);
    await db.query(`INSERT INTO fin_flock_ar_currency_policy_events
      (company_code,currency_code,event_type,event_version,valid_from,valid_through_exclusive,
       approval_reference,request_key,submitted_by,actor)
      VALUES($1,'CNY','SUBMITTED',1,$2,'2027-01-01','LOCAL-CNY','LOCAL-CNY','101','101'),
            ($1,'LAK','SUBMITTED',1,$2,'2027-01-01','LOCAL-LAK','LOCAL-LAK','101','101')`, [company, day]);
    await db.query(`INSERT INTO fin_flock_ar_currency_policy_events
      (company_code,currency_code,event_type,event_version,target_version,submitted_by,actor)
      VALUES ($1,'CNY','APPROVED',2,1,'101','102'), ($1,'LAK','APPROVED',2,1,'101','102')`, [company]);
    await db.query(`INSERT INTO fin_flock_ar_fx_periods(company_code,period_month,state,version,source_reference,approved_by,control_purpose)
      VALUES($1,'2026-12-01','OPEN',1,'LOCAL-PERIOD','102','PRODUCTION')`, [company]);
    await db.query(`INSERT INTO fin_cash_accounts(account_code,account_name,company_code,currency_code)
      VALUES('XINGCHI-CNY-RUNTIME','Fixture CNY',$1,'CNY'),('XINGCHI-LAK-RUNTIME','Fixture LAK',$1,'LAK')`, [company]);
    const launch = (currencyCode: 'CNY' | 'LAK') => rollout.act({ companyCode: company, currencyCode, action: 'ACTIVATED',
      sourceReference: 'LOCAL-RELEASE', expectedFinanceDate: day, expectedVersion: 0 });
    const lakId = randomUUID();
    const cnyId = randomUUID();
    await db.query(`INSERT INTO brd_flock_documents VALUES ($1,$3,'SELL_HELD','POSTED',$4),($2,$3,'SELL_HELD','POSTED',$4)`,
      [lakId, cnyId, company, day]);
    await db.query(`INSERT INTO brd_flock_sales_settlements
      VALUES ($1,$3,$4,'LAK',20000,'LOCAL-NEW-LAK','held',200,100),($2,$3,$4,'CNY',15,'LOCAL-NEW-CNY','held',5,3)`,
      [lakId, cnyId, company, customer]);
    expect(await invoices.flockSettlement(lakId)).toMatchObject({ reason_code: 'POLICY_MISSING' });
    await expect(launch('LAK')).rejects.toThrow('尚有公司币种启用条件未满足');
    await db.query(`INSERT INTO fin_flock_ar_fx_quotes
      (company_code,rate_date,rate,revision,source_reference,approved_by,control_purpose)
      VALUES ($1,$2,.00029500,1,'LOCAL-TEST','102','TEST'), ($1,$2,.00041000,2,'LOCAL-PRODUCTION','102','PRODUCTION')`,
    [company, day]);
    const releaseModule = await Test.createTestingModule({
      controllers: [FinFlockArCompanyFxController],
      providers: [
        { provide: FlockArRuntimeRolloutService, useValue: rollout },
        { provide: FlockArCurrencyPoliciesService, useValue: policyScope },
        { provide: FlockArCompanyFxControlsService, useValue: new FlockArCompanyFxControlsService(db, rolloutAuth) },
        { provide: FlockArCloseReconciliationService, useValue: new FlockArCloseReconciliationService(db, rolloutAuth) },
      ],
    }).overrideGuard(MenuGuard).useValue({ canActivate: () => true })
      .overrideGuard(DataScopeGuard).useValue({ canActivate: () => true }).compile();
    const releaseApp = releaseModule.createNestApplication();
    releaseApp.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await releaseApp.init();
    try {
      const api = request(releaseApp.getHttpServer());
      const endpoint = '/api/v2/finance/ar/company-flock-fx';
      const payload = { companyCode: company, currencyCode: 'LAK', action: 'ACTIVATED',
        sourceReference: 'LOCAL-RELEASE', expectedFinanceDate: day, expectedVersion: 0 };
      await api.post(endpoint + '/runtime-events').send({ ...payload, expectedFinanceDate: '2026-12-09' }).expect(409);
      expect((await api.post(endpoint + '/runtime-events').send(payload).expect(201)).body)
        .toMatchObject({ event_version: 1, action: 'ACTIVATED' });
      await api.post(endpoint + '/runtime-events').send(payload).expect(201);
      await api.post(endpoint + '/runtime-events').send({ ...payload, currencyCode: 'CNY' }).expect(201);
      expect((await api.get(endpoint + '/runtime').query({ companyCode: company, currencyCode: 'LAK' }).expect(200)).body)
        .toMatchObject({ ready: true, current_version: 1, finance_date: day, event: { action: 'ACTIVATED' } });
    } finally {
      await releaseApp.close();
    }
    const lak = await invoices.flockSettlement(lakId, true, true, '2');
    const cny = await invoices.flockSettlement(cnyId, true, true);
    expect(lak).toMatchObject({ creation_status: 'EXISTING', currency_code: 'LAK', amount_base: '8.20',
      company_currency_rollout: true, quote_revision: 2 });
    expect(cny).toMatchObject({ creation_status: 'EXISTING', currency_code: 'CNY', settlement_amount: '15.00' });
    const payment = await receipts.create({
      flockInvoiceId: lak.invoice_id, paymentKey: randomUUID(), companyCode: company, customerCode: customer,
      customerName: 'Fixture customer', currencyCode: 'LAK', amountOriginal: 20000,
      receiptDate: day, receivedAccountCode: 'XINGCHI-LAK-RUNTIME', bankRef: 'LOCAL-RUNTIME-RECEIPT',
    });
    await rollout.act({ companyCode: company, currencyCode: 'LAK', action: 'HOLD',
      sourceReference: 'LOCAL-HOLD', expectedFinanceDate: day, expectedVersion: 1 });
    const policyHolder = db.createQueryRunner();
    const probe = db.createQueryRunner();
    await policyHolder.connect();
    await probe.connect();
    await policyHolder.startTransaction();
    const [holder] = await policyHolder.query('SELECT pg_backend_pid() AS pid');
    await policyHolder.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`flock-ar-currency-policy:${company}:LAK`]);
    const confirmation = receipts.confirm(payment.id.toString(), {
      allocations: [{ arInvoiceId: lak.invoice_id, allocatedAmountOriginal: 20000 }],
    });
    try {
      let waitingForPolicy = false;
      for (let attempt = 0; attempt < 40; attempt++) {
        const [waiter] = await db.query(`SELECT EXISTS (
          SELECT 1 FROM pg_locks held JOIN pg_locks waiting USING (locktype,classid,objid,objsubid)
          WHERE held.pid=$1 AND held.locktype='advisory' AND held.granted AND NOT waiting.granted
        ) AS waiting`, [holder.pid]);
        if (waiter.waiting) {
          waitingForPolicy = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(waitingForPolicy).toBe(true);
      await probe.startTransaction();
      await probe.query('SELECT id FROM fin_ar_receipts WHERE id=$1 FOR UPDATE NOWAIT', [payment.id]);
      await probe.query('SELECT id FROM fin_ar_invoices WHERE id=$1 FOR UPDATE NOWAIT', [lak.invoice_id]);
    } finally {
      if (probe.isTransactionActive) await probe.rollbackTransaction();
      await probe.release();
      await policyHolder.rollbackTransaction();
      await policyHolder.release();
      await confirmation;
    }
    expect(await invoices.flockSettlement(lakId)).toMatchObject({
      collection_status: 'RECEIVED', received_amount: '20000.00', outstanding_amount: '0.00',
    });
    await receipts.reverseFlockReceipt(payment.id.toString(), 'Local refund', 'LOCAL-RUNTIME-REFUND', day);
    expect(await invoices.flockSettlement(lakId)).toMatchObject({
      collection_status: 'UNRECEIVED', received_amount: '0.00', outstanding_amount: '20000.00',
    });
    await db.query('CREATE TABLE fin_ar_ledger(company_code text, period_date date)');
    await db.query('INSERT INTO fin_ar_ledger VALUES($1,$2)', [company, '2026-12-31']);
    const close = new FlockArCloseReconciliationService(db, {
      get: () => ({ isGlobal: false, allowedCompanyCodes: [company] }),
    } as unknown as ClsService);
    expect(await close.preflight(company, '2026-12')).toMatchObject({
      readiness: 'BLOCKED',
      counts: { receiptRecordCount: 1, receiptsWithInboundCashEvidenceCount: 1,
        cashTransactionCount: 2, flockFxEventCount: 2, arLedgerSnapshotCount: 1 },
      integrity: { flockFxEventsWithBrokenLinkCount: 0 },
    });
  }, 20000);
});
