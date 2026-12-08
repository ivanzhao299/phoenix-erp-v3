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
import { DataScopeGuard } from '../../org/guards/data-scope.guard';
import { DataScopeService } from '../../org/services/data-scope.service';
import { FlockArCurrencyPoliciesService } from '../services/flock-ar-currency-policies.service';
import { FinFlockArCurrencyPolicyController } from './fin-flock-ar-currency-policy.controller';

const url = process.env.FLOCK_FINANCE_PG_URL;
const suite = url ? describe : describe.skip;
const company = 'COMP-LAO-AGRI';
const secondCompany = 'COMP-POLICY-FIXTURE';
const base = '/api/v2/finance/ar/flock-policies';
const permissions = ['MENU_FIN2_AR_LEDGER:V,E', 'MENU_FIN2_AR:E,A'];

type FixtureRole = {
  actor: string;
  permissions: string[];
  scopeLevel: 'COMPANY' | 'PROJECT';
  explicit: boolean;
  shadow: boolean;
  ledgerOnly: boolean;
};

suite('company currency policy HTTP and PostgreSQL handoff', () => {
  let app: INestApplication;
  let db: DataSource;
  const schema = 'flock_currency_policy_' + randomUUID().replace(/-/g, '');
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
      CREATE TABLE sys_organizations(org_code text PRIMARY KEY, org_type text, status text);
      CREATE TABLE sys_dict(dict_type text, dict_code text, status text);
      INSERT INTO sys_organizations VALUES
        ('COMP-LAO-AGRI','COMPANY','ACTIVE'), ('COMP-POLICY-FIXTURE','COMPANY','ACTIVE');
      INSERT INTO sys_dict VALUES ('SYS_CURRENCY','CNY','ACTIVE'), ('SYS_CURRENCY','LAK','ACTIVE');
    `);
    const migration = db.createQueryRunner();
    try {
      await new FlockArCurrencyPolicies1796731200000().up(migration);
    } finally {
      await migration.release();
    }

    const cls = {
      get(key: string) {
        const role = contexts.getStore();
        if (!role) return undefined;
        if (key === 'user') {
          return {
            userId: role.actor, permissions: role.permissions,
            roles: ['ROLE_FINANCE'],
            ...(role.shadow ? { impersonatedBy: { userId: '1000' } } : {}),
          };
        }
        if (key === 'dataScope') {
          return {
            isGlobal: false, userId: role.actor, scopeLevel: role.scopeLevel,
            allowedCompanyCodes: [company], allowedBreedingCompanyCodes: role.explicit ? [company] : [],
            allowedExplicitBreedingCompanyCodes: role.explicit ? [company] : [],
          };
        }
      },
    };
    const module = await Test.createTestingModule({
      controllers: [FinFlockArCurrencyPolicyController],
      providers: [
        FlockArCurrencyPoliciesService,
        { provide: ClsService, useValue: cls },
        { provide: DataSource, useValue: db },
        { provide: DataScopeService, useValue: { resolve: () => {
          const ledger = cls.get('dataScope');
          return contexts.getStore()?.ledgerOnly
            ? { ...ledger, allowedCompanyCodes: [secondCompany],
              allowedBreedingCompanyCodes: [secondCompany], allowedExplicitBreedingCompanyCodes: [secondCompany] }
            : ledger;
        } } },
      ],
    })
      .overrideGuard(MenuGuard).useValue({
        canActivate(context: ExecutionContext) {
          const menu = Reflect.getMetadata(REQUIRE_MENU_KEY, context.getHandler()) as MenuRequirement;
          return !!menu && hasPerm(contexts.getStore()?.permissions, menu.menu, menu.perm);
        },
      })
      .overrideGuard(DataScopeGuard).useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication();
    app.use((req: Request, _res: Response, next: NextFunction) => {
      contexts.run({
        actor: req.header('x-fixture-actor') || '101',
        permissions: req.header('x-fixture-viewer') ? [permissions[0].replace('V,E', 'V')] : permissions,
        scopeLevel: req.header('x-fixture-project') ? 'PROJECT' : 'COMPANY',
        explicit: !req.header('x-fixture-projected-company'),
        shadow: !!req.header('x-fixture-shadow'),
        ledgerOnly: !!req.header('x-fixture-ledger-only'),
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

  it('records one immutable decision through HTTP and blocks same-person, shadow and company bypasses', async () => {
    const api = request(app.getHttpServer());
    const submission = {
      companyCode: company, currencyCode: 'LAK', validFrom: '2090-01-01',
      validThroughExclusive: '2090-02-01', approvalReference: 'LOCAL-POLICY-EVIDENCE',
      requestKey: 'period-fixture', expectedVersion: 0,
    };
    const decision = { companyCode: company, currencyCode: 'LAK', expectedVersion: 1 };
    await api.post(base + '/requests').set('x-fixture-viewer', '1').send(submission).expect(403);
    await api.post(base + '/requests').set('x-fixture-shadow', '1').send(submission).expect(403);
    await api.post(base + '/requests').set('x-fixture-project', '1').send(submission).expect(403);
    await api.post(base + '/requests').set('x-fixture-projected-company', '1').send(submission).expect(403);
    await api.post(base + '/requests').set('x-fixture-ledger-only', '1').send(submission).expect(403);
    await api.post(base + '/requests').send({ ...submission, companyCode: secondCompany }).expect(403);
    await api.post(base + '/requests').send({ ...submission, currencyCode: 'USD' }).expect(400);
    await api.get(base + '/preview').query({ companyCode: company, businessDate: '2090-01-02' }).expect(400);
    await api.post(base + '/requests').send(submission).expect(201);
    await api.post(base + '/requests').send(submission).expect(201);
    const preview = () => api.get(base + '/preview').query({ companyCode: company, currencyCode: 'LAK', businessDate: '2090-01-02' });
    expect((await preview().expect(200)).body).toMatchObject({ status: 'PENDING_APPROVAL', runtime: 'LEGACY' });
    await api.post(base + '/requests/1/approve').send(decision).expect(403);
    const decisions = await Promise.all([
      api.post(base + '/requests/1/approve').set('x-fixture-actor', '102').send(decision),
      api.post(base + '/requests/1/reject').set('x-fixture-actor', '103').send({ ...decision, decisionReference: 'LOCAL-REJECT' }),
    ]);
    expect(decisions.map(response => response.status).sort()).toEqual([201, 409]);
    const events = await db.query(`SELECT event_version, event_type, target_version
      FROM fin_flock_ar_currency_policy_events ORDER BY event_version`);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ event_version: 1, event_type: 'SUBMITTED' });
    expect(events[1]).toMatchObject({ event_version: 2, target_version: 1 });
    expect(['APPROVED', 'REJECTED']).toContain(events[1].event_type);
    expect((await preview().expect(200)).body).toMatchObject({
      runtime: 'LEGACY',
      comparison: events[1].event_type === 'APPROVED' ? 'DIFFERENT' : 'MATCH',
    });
    await expect(db.query("UPDATE fin_flock_ar_currency_policy_events SET actor='OTHER'")).rejects.toThrow('IMMUTABLE');
  });

  it('keeps adjacent validity windows and applies a scheduled pause at the Lao business date', async () => {
    const api = request(app.getHttpServer());
    const scope = { companyCode: company, currencyCode: 'CNY' };
    const make = (start: string, end: string, expectedVersion: number) => api.post(base + '/requests').send({
      ...scope, validFrom: start, validThroughExclusive: end, expectedVersion,
      approvalReference: 'LOCAL-WINDOW-EVIDENCE', requestKey: `local-${start}`,
    });
    const approve = (requestVersion: number, expectedVersion: number) =>
      api.post(`${base}/requests/${requestVersion}/approve`).set('x-fixture-actor', '102').send({ ...scope, expectedVersion });
    const preview = (businessDate: string) => api.get(base + '/preview').query({ ...scope, businessDate });

    await make('2090-01-01', '2090-02-01', 0).expect(201);
    await approve(1, 1).expect(201);
    await make('2090-02-01', '2090-03-01', 2).expect(201);
    await approve(3, 3).expect(201);
    expect((await preview('2090-01-15').expect(200)).body).toMatchObject({
      status: 'APPROVED', policy: { approval_version: 2 },
    });
    expect((await preview('2090-02-01').expect(200)).body).toMatchObject({
      status: 'APPROVED', policy: { approval_version: 4 },
    });
    await api.post(base + '/approvals/2/suspend').set('x-fixture-actor', '102').send({
      ...scope, expectedVersion: 4, effectiveDate: '2090-01-20', decisionReference: 'LOCAL-SUSPENSION',
    }).expect(201);
    expect((await preview('2090-01-19').expect(200)).body).toMatchObject({ status: 'APPROVED', runtime: 'LEGACY' });
    expect((await preview('2090-01-20').expect(200)).body).toMatchObject({ status: 'NOT_ENABLED', runtime: 'LEGACY' });
    expect((await preview('2090-02-01').expect(200)).body).toMatchObject({
      status: 'APPROVED', policy: { approval_version: 4 },
    });
  });
});
