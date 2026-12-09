import 'reflect-metadata';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NextFunction, Request, Response } from 'express';
import { ClsService } from 'nestjs-cls';
import request = require('supertest');
import { DataSource } from 'typeorm';
import { hasPerm } from '../../../auth/permissions.util';
import { MenuGuard, MenuRequirement, REQUIRE_MENU_KEY } from '../../../common/guards/menu.guard';
import { FlockArCurrencyPolicies1796731200000 } from '../../../database/migrations/1796731200000-FlockArCurrencyPolicies';
import { FlockArFxPilot1796475600000 } from '../../../database/migrations/1796475600000-FlockArFxPilot';
import { FlockArCompanyFxControls1796731300000 } from '../../../database/migrations/1796731300000-FlockArCompanyFxControls';
import { FlockArManualFxRanges1796821200000 } from '../../../database/migrations/1796821200000-FlockArManualFxRanges';
import { DataScopeGuard } from '../../org/guards/data-scope.guard';
import { DataScopeService } from '../../org/services/data-scope.service';
import { FlockArCurrencyPoliciesService } from '../services/flock-ar-currency-policies.service';
import { FlockArManualFxService } from '../services/flock-ar-manual-fx.service';
import { FinFlockArManualFxController } from './fin-flock-ar-manual-fx.controller';

const url = process.env.FLOCK_FINANCE_PG_URL;
const suite = url ? describe : describe.skip;
const company = 'COMP-LAO-AGRI';
const secondCompany = 'COMP-MANUAL-FX-OTHER';
const base = '/api/v2/finance/ar/manual-fx';
const permissions = ['MENU_FIN2_AR_LEDGER:V,E', 'MENU_FIN2_AR:V,A,E'];

type FixtureRole = {
  actor: string;
  permissions: string[];
  companyCodes: string[];
  arCompanyCodes?: string[];
  shadow: boolean;
  project: boolean;
};

suite('manual FX validity range HTTP and PostgreSQL acceptance', () => {
  let app: INestApplication;
  let db: DataSource;
  const schema = 'flock_manual_fx_http_' + randomUUID().replace(/-/g, '');
  const contexts = new AsyncLocalStorage<FixtureRole>();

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
        ('${company}','COMPANY','ACTIVE'),('${secondCompany}','COMPANY','ACTIVE');
      INSERT INTO sys_dict VALUES ('SYS_CURRENCY','CNY','ACTIVE'),('SYS_CURRENCY','LAK','ACTIVE');
      CREATE TABLE fin_ar_invoices(id bigserial PRIMARY KEY);
      CREATE TABLE fin_ar_receipts(id bigserial PRIMARY KEY);
      CREATE TABLE fin_ar_receipt_allocations(id bigserial PRIMARY KEY);
      CREATE TABLE fin_cash_transactions(id bigserial PRIMARY KEY);
      CREATE TABLE fin_cash_accounts(id bigserial PRIMARY KEY);
    `);
    const runner = db.createQueryRunner();
    try {
      await new FlockArCurrencyPolicies1796731200000().up(runner);
      await new FlockArFxPilot1796475600000().up(runner);
      await new FlockArCompanyFxControls1796731300000().up(runner);
      await new FlockArManualFxRanges1796821200000().up(runner);
    } finally {
      await runner.release();
    }
    await db.query(`
      INSERT INTO fin_flock_ar_currency_policy_events
        (company_code,currency_code,functional_currency,event_version,event_type,valid_from,
         valid_through_exclusive,approval_reference,request_key,submitted_by,actor)
      VALUES ($1,'LAK','CNY',1,'SUBMITTED','2026-12-01','2027-01-01',
        'POLICY-APPROVAL','policy-2026-12','finance-maker','finance-maker')`, [company]);
    await db.query(`
      INSERT INTO fin_flock_ar_currency_policy_events
        (company_code,currency_code,functional_currency,event_version,event_type,target_version,
         submitted_by,actor)
      VALUES ($1,'LAK','CNY',2,'APPROVED',1,'finance-maker','finance-checker')`, [company]);
    await db.query(`
      INSERT INTO fin_flock_ar_fx_periods
        (company_code,period_month,state,version,source_reference,approved_by,control_purpose,request_key)
      VALUES ($1,'2026-12-01','OPEN',1,'PERIOD-OPEN','finance-checker','PRODUCTION','period-2026-12')`, [company]);

    const role: FixtureRole = {
      actor: 'finance-maker', permissions, companyCodes: [company], shadow: false, project: false,
    };
    const cls = {
      get(key: string) {
        const current = contexts.getStore() ?? role;
        if (key === 'user') return {
          userId: current.actor, permissions: current.permissions, roles: ['ROLE_FINANCE'],
          ...(current.shadow ? { impersonatedBy: { userId: 'fixture-admin' } } : {}),
        };
        if (key === 'dataScope') return {
          isGlobal: false, userId: current.actor, scopeLevel: current.project ? 'PROJECT' : 'COMPANY',
          allowedCompanyCodes: current.companyCodes,
          allowedBreedingCompanyCodes: current.project ? current.companyCodes : [],
          allowedExplicitBreedingCompanyCodes: current.project ? [] : current.companyCodes,
        };
        return undefined;
      },
    };
    const dataScopeService = {
      resolve: async () => {
        const current = contexts.getStore() ?? role;
        const companyCodes = current.arCompanyCodes ?? current.companyCodes;
        return {
          isGlobal: false, userId: current.actor, scopeLevel: current.project ? 'PROJECT' : 'COMPANY',
          allowedCompanyCodes: companyCodes,
          allowedBreedingCompanyCodes: current.project ? companyCodes : [],
          allowedExplicitBreedingCompanyCodes: current.project ? [] : companyCodes,
        };
      },
    };
    const module = await Test.createTestingModule({
      controllers: [FinFlockArManualFxController],
      providers: [
        FlockArManualFxService,
        FlockArCurrencyPoliciesService,
        { provide: ClsService, useValue: cls },
        { provide: DataSource, useValue: db },
        { provide: DataScopeService, useValue: dataScopeService },
      ],
    })
      .overrideGuard(MenuGuard).useValue({
        canActivate(context: ExecutionContext) {
          const menu = Reflect.getMetadata(REQUIRE_MENU_KEY, context.getHandler()) as MenuRequirement;
          return !!menu && hasPerm(contexts.getStore()?.permissions ?? permissions, menu.menu, menu.perm);
        },
      })
      .overrideGuard(DataScopeGuard).useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication();
    app.use((req: Request, _res: Response, next: NextFunction) => {
      const viewerOnly = !!req.header('x-fixture-viewer');
      contexts.run({
        actor: req.header('x-fixture-actor') || 'finance-maker',
        permissions: viewerOnly ? ['MENU_FIN2_AR_LEDGER:V', 'MENU_FIN2_AR:V'] : permissions,
        companyCodes: req.header('x-fixture-other-company') ? [secondCompany] : [company],
        arCompanyCodes: req.header('x-fixture-ar-other-company') ? [secondCompany] : undefined,
        shadow: !!req.header('x-fixture-shadow'),
        project: !!req.header('x-fixture-project'),
      }, next);
    });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    if (db?.isInitialized) {
      await db.query('DROP SCHEMA ' + schema + ' CASCADE');
      await db.destroy();
    }
  });

  it('enforces HTTP permissions and company scope, then approves an inclusive date range independently and idempotently', async () => {
    const api = request(app.getHttpServer());
    const preview = (from: string, through: string) => api.get(base + '/preview')
      .query({ companyCode: company, validFrom: from, validThrough: through });

    await preview('2026-12-15', '2026-12-17').set('x-fixture-viewer', '1').expect(200);
    await api.get(base + '/preview').query({ companyCode: secondCompany, validFrom: '2026-12-15', validThrough: '2026-12-17' }).expect(403);
    await preview('2026-12-15', '2026-12-17').set('x-fixture-ar-other-company', '1').expect(403);
    await api.get(base + '/preview').set('x-fixture-ar-other-company', '1')
      .query({ companyCode: secondCompany, validFrom: '2026-12-15', validThrough: '2026-12-17' }).expect(403);
    await api.get(base + '/preview').query({ companyCode: company, validFrom: '2026-12-31', validThrough: '2027-01-01' }).expect(400);

    const firstPreview = (await preview('2026-12-15', '2026-12-17').expect(200)).body;
    expect(firstPreview.days).toHaveLength(3);
    expect(firstPreview.days).toEqual(expect.arrayContaining([
      expect.objectContaining({ date: '2026-12-15', quote_revision: null, decision_version: null, state: 'AVAILABLE' }),
      expect.objectContaining({ date: '2026-12-16', quote_revision: null, decision_version: null, state: 'AVAILABLE' }),
      expect.objectContaining({ date: '2026-12-17', quote_revision: null, decision_version: null, state: 'AVAILABLE' }),
    ]));
    const expectedDays = firstPreview.days.map((day: { date: string; quote_revision: number | null; decision_version: number | null }) => ({
      date: day.date, quoteRevision: day.quote_revision, decisionVersion: day.decision_version,
    }));
    const submission = {
      companyCode: company, kind: 'PUBLISH', validFrom: '2026-12-15', validThrough: '2026-12-17',
      rate: '0.00030000', sourceReference: 'BANK-STATEMENT-DEC-15', requestKey: 'manual-range-dec-15', expectedDays,
    };
    const submitted = await api.post(base + '/requests').send(submission).expect(201);
    expect(submitted.body).toMatchObject({ status: 'PENDING_APPROVAL', can_decide: false });
    const requestId = submitted.body.id;
    expect(requestId).toBeDefined();
    expect((await api.post(base + '/requests').send(submission).expect(201)).body.id).toBe(requestId);
    await api.post(base + '/requests').send({ ...submission, rate: '0.00031000' }).expect(409);
    const shadowDays = (await preview('2026-12-18', '2026-12-18').expect(200)).body.days;
    await api.post(base + '/requests').set('x-fixture-shadow', '1').send({
      ...submission, requestKey: 'shadow-range', validFrom: '2026-12-18', validThrough: '2026-12-18',
      expectedDays: shadowDays.map((day: { date: string; quote_revision: number | null; decision_version: number | null }) => ({
        date: day.date, quoteRevision: day.quote_revision, decisionVersion: day.decision_version,
      })),
    }).expect(403);

    const decision = {
      companyCode: company, decision: 'APPROVED', sourceReference: 'FX-CHECK-DEC-15', requestKey: 'decision-range-dec-15',
    };
    await api.post(`${base}/requests/${requestId}/decisions`).send(decision).expect(403);
    const approveRequest = () => api.post(`${base}/requests/${requestId}/decisions`)
      .set('x-fixture-actor', 'finance-checker').send(decision).expect(201);
    const [approved, duplicate] = await Promise.all([approveRequest(), approveRequest()]);
    expect(approved.body).toMatchObject({ id: requestId, status: 'APPROVED' });
    expect(duplicate.body).toEqual(approved.body);

    const effective = (await preview('2026-12-15', '2026-12-18').expect(200)).body.days;
    expect(effective).toEqual(expect.arrayContaining([
      expect.objectContaining({ date: '2026-12-15', quote_revision: 1, decision_version: 1, state: 'QUOTE_EXISTS', rate: '0.00030000' }),
      expect.objectContaining({ date: '2026-12-16', quote_revision: 1, decision_version: 1, state: 'QUOTE_EXISTS', rate: '0.00030000' }),
      expect.objectContaining({ date: '2026-12-17', quote_revision: 1, decision_version: 1, state: 'QUOTE_EXISTS', rate: '0.00030000' }),
      expect.objectContaining({ date: '2026-12-18', quote_revision: null, decision_version: null, state: 'AVAILABLE' }),
    ]));
    const requestList = (await api.get(base + '/requests').query({ companyCode: company }).expect(200)).body;
    expect(requestList.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: requestId, kind: 'PUBLISH', valid_from: '2026-12-15', valid_through: '2026-12-17',
        rate: '0.00030000', status: 'APPROVED', can_decide: false,
      }),
    ]));
    expect(await db.query(`SELECT count(*)::int AS count FROM fin_flock_ar_fx_quotes
      WHERE company_code=$1 AND rate_date BETWEEN '2026-12-15' AND '2026-12-17'`, [company]))
      .toEqual([{ count: 3 }]);
    expect(await db.query(`SELECT count(*)::int AS count FROM fin_flock_ar_fx_day_decisions
      WHERE company_code=$1 AND rate_date BETWEEN '2026-12-15' AND '2026-12-17' AND action='APPLY'`, [company]))
      .toEqual([{ count: 3 }]);
  });

  it('preserves prior quote snapshots when stopping one day and rejects approval against stale day versions', async () => {
    const api = request(app.getHttpServer());
    const getPreview = (from: string, through: string) => api.get(base + '/preview')
      .query({ companyCode: company, validFrom: from, validThrough: through });
    const makeSubmission = async (kind: string, from: string, through: string, rate: string | undefined, requestKey: string) => {
      const days = (await getPreview(from, through).expect(200)).body.days;
      return api.post(base + '/requests').send({
        companyCode: company, kind, validFrom: from, validThrough: through, ...(rate ? { rate } : {}),
        sourceReference: `EVIDENCE-${requestKey}`, requestKey,
        expectedDays: days.map((day: { date: string; quote_revision: number | null; decision_version: number | null }) => ({
          date: day.date, quoteRevision: day.quote_revision, decisionVersion: day.decision_version,
        })),
      }).expect(201);
    };
    const decide = (id: string | number, actor: string, requestKey: string) => api.post(`${base}/requests/${id}/decisions`)
      .set('x-fixture-actor', actor).send({
        companyCode: company, decision: 'APPROVED', sourceReference: `CHECK-${requestKey}`, requestKey: `decision-${requestKey}`,
      });

    const stopReq = await makeSubmission('STOP', '2026-12-16', '2026-12-16', undefined, 'stop-dec-16');
    await decide(stopReq.body.id, 'finance-checker', 'stop-dec-16').expect(201);
    const afterStop = (await getPreview('2026-12-15', '2026-12-17').expect(200)).body.days;
    expect(afterStop).toEqual(expect.arrayContaining([
      expect.objectContaining({ date: '2026-12-15', state: 'QUOTE_EXISTS', quote_revision: 1 }),
      expect.objectContaining({ date: '2026-12-16', state: 'STOPPED', quote_revision: null, decision_version: 2 }),
      expect.objectContaining({ date: '2026-12-17', state: 'QUOTE_EXISTS', quote_revision: 1 }),
    ]));
    expect(await db.query(`SELECT count(*)::int AS count FROM fin_flock_ar_fx_quotes
      WHERE company_code=$1 AND rate_date='2026-12-16'`, [company])).toEqual([{ count: 1 }]);
    expect(await db.query(`SELECT action,version FROM fin_flock_ar_fx_day_decisions
      WHERE company_code=$1 AND rate_date='2026-12-16' ORDER BY version`, [company]))
      .toEqual([{ action: 'APPLY', version: 1 }, { action: 'STOP', version: 2 }]);

    const first = await makeSubmission('PUBLISH', '2026-12-20', '2026-12-20', '0.00030000', 'race-one');
    const competing = await makeSubmission('PUBLISH', '2026-12-20', '2026-12-20', '0.00031000', 'race-two');
    await decide(first.body.id, 'finance-checker', 'race-one').expect(201);
    await decide(competing.body.id, 'finance-checker', 'race-two').expect(409);
    const conflictState = (await getPreview('2026-12-20', '2026-12-20').expect(200)).body.days[0];
    expect(conflictState).toMatchObject({ quote_revision: 1, decision_version: 1, rate: '0.00030000' });
  });
});
