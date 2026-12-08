import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { flockArCompanyPolicies, readFlockArCompanyEligibility, resolveFlockArCompanyEligibility } from './flock-ar-company-policy';

const url = process.env.FLOCK_FINANCE_PG_URL;
const suite = url ? describe : describe.skip;

suite('flock AR company runtime eligibility on isolated PostgreSQL', () => {
  let db: DataSource;
  const schema = `flock_policy_${process.pid}_${randomUUID().slice(0, 8)}`;
  const legacy = [{ companyCode: 'CA', functionalCurrency: 'CNY', from: '2026-01-01', through: '2027-12-31',
    directSale: true, enabled: true, approvalReference: 'legacy fixture', transactionCurrencies: ['CNY'] }] as const;

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (parsed.hostname !== '127.0.0.1' || parsed.pathname !== '/phoenix_flock_followup_finance') {
      throw Error('Owned loopback finance fixture required');
    }
    db = await new DataSource({ type: 'postgres', url, synchronize: false, migrationsRun: false,
      installExtensions: false, extra: { options: `-c search_path=${schema}` } }).initialize();
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`CREATE TABLE sys_organizations(org_code text,org_type text,status text);
      CREATE TABLE sys_dict(dict_type text,dict_code text,status text);
      INSERT INTO sys_organizations VALUES ('CA','COMPANY','ACTIVE');
      INSERT INTO sys_dict VALUES ('SYS_CURRENCY','CNY','ACTIVE'),('SYS_CURRENCY','LAK','ACTIVE');
      CREATE TABLE fin_flock_ar_currency_runtime_events(
        company_code text NOT NULL,currency_code text NOT NULL,event_version integer NOT NULL,
        action text NOT NULL CHECK(action IN ('ACTIVATED','HOLD')),effective_from date NOT NULL,
        policy_approval_version integer,source_reference text NOT NULL,
        PRIMARY KEY(company_code,currency_code,event_version));
      CREATE TABLE fin_flock_ar_currency_policy_events(
        company_code text NOT NULL,currency_code text NOT NULL,event_version integer NOT NULL,
        event_type text NOT NULL,valid_from date,valid_through_exclusive date,target_version integer,
        effective_date date,PRIMARY KEY(company_code,currency_code,event_version));`);
  });

  afterAll(async () => {
    if (db?.isInitialized) {
      await db.query(`DROP SCHEMA ${schema} CASCADE`);
      await db.destroy();
    }
  });

  beforeEach(async () => {
    await db.query('DELETE FROM fin_flock_ar_currency_runtime_events; DELETE FROM fin_flock_ar_currency_policy_events');
  });

  async function submitAndApprove(requestVersion = 1, approvalVersion = requestVersion + 1,
    from = '2026-12-01', through = '2027-01-01') {
    await db.query(`INSERT INTO fin_flock_ar_currency_policy_events
      (company_code,currency_code,event_version,event_type,valid_from,valid_through_exclusive)
      VALUES ('CA','LAK',$1,'SUBMITTED',$2::date,$3::date)`, [requestVersion, from, through]);
    await db.query(`INSERT INTO fin_flock_ar_currency_policy_events
      (company_code,currency_code,event_version,event_type,target_version)
      VALUES ('CA','LAK',$1,'APPROVED',$2)`, [approvalVersion, requestVersion]);
    return approvalVersion;
  }

  it('keeps legacy decisions until an explicit effective runtime activation exists', async () => {
    const noApproval = await resolveFlockArCompanyEligibility(db.manager, legacy, 'CA', '2026-12-08', 'LAK', 'finance', '2026-12-08');
    expect(noApproval.reason).toBe('CURRENCY_MISMATCH');
    const approvalVersion = await submitAndApprove();
    const approvedOnly = await resolveFlockArCompanyEligibility(db.manager, legacy, 'CA', '2026-12-08', 'LAK', 'finance', '2026-12-08');
    expect(approvedOnly.reason).toBe('CURRENCY_MISMATCH');

    await db.query(`INSERT INTO fin_flock_ar_currency_runtime_events VALUES
      ('CA','LAK',1,'ACTIVATED','2026-12-08',$1,'release fixture')`, [approvalVersion]);
    await expect(resolveFlockArCompanyEligibility(db.manager, legacy, 'CA', '2026-12-08', 'LAK', 'finance', '2026-12-08'))
      .resolves.toMatchObject({ reason: null, baseCurrency: 'CNY', allowedCurrencyCodes: ['LAK'] });
  });

  it('keeps legacy behavior when the configured activation is still in the future', async () => {
    const approvalVersion = await submitAndApprove(1, 2, '2026-12-10', '2027-01-01');
    await db.query(`INSERT INTO fin_flock_ar_currency_runtime_events VALUES
      ('CA','LAK',1,'ACTIVATED','2026-12-10',$1,'future release fixture')`, [approvalVersion]);
    await expect(resolveFlockArCompanyEligibility(db.manager, legacy, 'CA', '2026-12-10', 'LAK', 'finance', '2026-12-08'))
      .resolves.toMatchObject({ reason: 'CURRENCY_MISMATCH' });
  });

  it('blocks pre-rollout business dates and honors a future effective HOLD', async () => {
    const approvalVersion = await submitAndApprove();
    await db.query(`INSERT INTO fin_flock_ar_currency_runtime_events VALUES
      ('CA','LAK',1,'ACTIVATED','2026-12-08',$1,'release fixture'),
      ('CA','LAK',2,'HOLD','2026-12-12',NULL,'hold fixture')`, [approvalVersion]);
    await expect(resolveFlockArCompanyEligibility(db.manager, legacy, 'CA', '2026-12-07', 'LAK', 'finance', '2026-12-11'))
      .resolves.toMatchObject({ reason: 'ROLLOUT_DATE_NOT_ELIGIBLE' });
    await expect(resolveFlockArCompanyEligibility(db.manager, legacy, 'CA', '2026-12-11', 'LAK', 'finance', '2026-12-11'))
      .resolves.toMatchObject({ reason: null });
    await expect(resolveFlockArCompanyEligibility(db.manager, legacy, 'CA', '2026-12-13', 'LAK', 'finance', '2026-12-11'))
      .resolves.toMatchObject({ reason: 'ROLLOUT_HELD' });
    await expect(resolveFlockArCompanyEligibility(db.manager, legacy, 'CA', '2026-12-09', 'LAK', 'finance', '2026-12-12'))
      .resolves.toMatchObject({ reason: 'ROLLOUT_HELD' });
  });

  it('requires a valid approved policy on the requested business date and honors its effective suspension', async () => {
    const approvalVersion = await submitAndApprove(1, 2, '2026-12-08', '2026-12-20');
    await db.query(`INSERT INTO fin_flock_ar_currency_policy_events
      (company_code,currency_code,event_version,event_type,target_version,effective_date)
      VALUES ('CA','LAK',3,'SUSPENDED',1,'2026-12-15')`);
    await db.query(`INSERT INTO fin_flock_ar_currency_runtime_events VALUES
      ('CA','LAK',1,'ACTIVATED','2026-12-08',$1,'release fixture')`, [approvalVersion]);
    await expect(resolveFlockArCompanyEligibility(db.manager, legacy, 'CA', '2026-12-07', 'LAK', 'finance', '2026-12-10'))
      .resolves.toMatchObject({ reason: 'ROLLOUT_DATE_NOT_ELIGIBLE' });
    await expect(resolveFlockArCompanyEligibility(db.manager, legacy, 'CA', '2026-12-10', 'LAK', 'finance', '2026-12-10'))
      .resolves.toMatchObject({ reason: null });
    await expect(resolveFlockArCompanyEligibility(db.manager, legacy, 'CA', '2026-12-15', 'LAK', 'finance', '2026-12-15'))
      .resolves.toMatchObject({ reason: 'POLICY_MISSING' });
    await expect(resolveFlockArCompanyEligibility(db.manager, legacy, 'CA', '2026-12-10', 'LAK', 'finance', '2026-12-15'))
      .resolves.toMatchObject({ reason: 'POLICY_MISSING' });
    await expect(resolveFlockArCompanyEligibility(db.manager, legacy, 'CA', '2026-12-20', 'LAK', 'finance', '2026-12-20'))
      .resolves.toMatchObject({ reason: 'POLICY_MISSING' });
  });

  it('does not alter the legacy resolver entry point or infer a farm finance scope', async () => {
    const legacyResult = await resolveFlockArCompanyEligibility(db.manager, legacy, 'CA', '2026-12-08', 'LAK', 'finance', '2026-12-08');
    const oldResult = await readFlockArCompanyEligibility(db.manager, legacy, 'CA', '2026-12-08', 'LAK', 'finance');
    expect(legacyResult).toEqual(oldResult);
    // Company code is the only ownership input; authorization remains with the caller/service layer.
    expect(flockArCompanyPolicies).not.toBeNull();
  });
});
