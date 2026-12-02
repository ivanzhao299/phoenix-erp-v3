import { RetireLegacyFarmFeedLedger1796131200000 } from '../../database/migrations/1796131200000-RetireLegacyFarmFeedLedger';
import { DataSource } from 'typeorm';
import { ScopedFarmFeedLedger1795565300000 } from '../../database/migrations/1795565300000-ScopedFarmFeedLedger';
import { FarmFeedCutoverControl1796131000000 } from '../../database/migrations/1796131000000-FarmFeedCutoverControl';
import { changeFeedControl, readFeedControl, requireFeedWrite } from './feed-cutover';
import type { DataScopeContext } from '../org/services/data-scope.service';
import { readFeedDay, writeFeedDay } from './scoped-feed-ledger';

const fixtureUrl = process.env.SCOPED_FEED_FIXTURE_URL;
const suite = fixtureUrl ? describe : describe.skip;

suite('scoped feed day on owned PostgreSQL', () => {
  it('uses posted WMS facts and isolates farm versions and balances', async () => {
    const url = new URL(fixtureUrl!);
    if (url.hostname !== '127.0.0.1' || url.pathname !== '/scoped_feed_fixture') throw new Error('Owned feed fixture required');
    const db = await new DataSource({ type: 'postgres', url: fixtureUrl, installExtensions: false }).initialize();
    const runner = db.createQueryRunner();
    try {
      const owner = await db.query('SELECT owner_key FROM feed_fixture_owner');
      if (!process.env.SCOPED_FEED_FIXTURE_OWNER || owner[0]?.owner_key !== process.env.SCOPED_FEED_FIXTURE_OWNER) throw new Error('Feed fixture ownership mismatch');
      await db.query(`CREATE TABLE brd_farms (farm_code text PRIMARY KEY, farm_name text, company_code text, mapped_site_code text, status text);
        CREATE TABLE wms_warehouses (warehouse_code text PRIMARY KEY, company_code text);
        INSERT INTO wms_warehouses VALUES ('WH-A','CO'),('WH-B','CO'),('OTHER','SECOND');
        CREATE TABLE brd_houses (house_code text PRIMARY KEY, farm_code text);
        CREATE TABLE mst_materials (material_code text PRIMARY KEY, material_name text, material_type text, unit text, status text);
        CREATE TABLE wms_outbound (outbound_no text PRIMARY KEY, warehouse_code text, company_code text, type text,
          status text, date date, destination_type text, destination_house_code text, destination_code text, destination_farm_code text);
        CREATE TABLE inv_ledger (id serial PRIMARY KEY, material_code text, unit text, qty_change numeric, destination_code text,
          batch_no text, ref_no text, warehouse_code text, company_code text, change_type text, business_type text, destination_type text);
        INSERT INTO brd_farms VALUES ('A','A Farm','CO','S-A','ACTIVE'),('B','B Farm','CO','S-B','ACTIVE');
        INSERT INTO brd_houses VALUES ('H-A','A'),('H-B','B');
        INSERT INTO mst_materials VALUES ('F1','Corn','FEED_RAW','kg','ACTIVE');
        INSERT INTO wms_outbound VALUES
          ('O-A','WH-A','CO','FEED_DISTRIBUTION','DONE','2026-11-25','HOUSE','H-A','H-A','A'),
          ('O-B','WH-B','CO','FEED_DISTRIBUTION','DONE','2026-11-25','HOUSE','H-B','H-B','B'),
          ('O-DRAFT','WH-A','CO','FEED_DISTRIBUTION','PENDING','2026-11-25','HOUSE','H-A','H-A','A');
        INSERT INTO inv_ledger(material_code,unit,qty_change,destination_code,batch_no,ref_no,warehouse_code,company_code,change_type,business_type,destination_type) VALUES
          ('F1','kg',-3,'H-A','BA-1','O-A','WH-A','CO','FEED_ISSUE','FEED_DISTRIBUTION','HOUSE'),
          ('F1','kg',-4,'H-A','BA-2','O-A','WH-A','CO','FEED_ISSUE','FEED_DISTRIBUTION','HOUSE'),
          ('F1','kg',-20,'H-B','BB','O-B','WH-B','CO','FEED_ISSUE','FEED_DISTRIBUTION','HOUSE'),
          ('F1','kg',-99,'H-A','BD','O-DRAFT','WH-A','CO','FEED_ISSUE','FEED_DISTRIBUTION','HOUSE');`);
      const migration = new ScopedFarmFeedLedger1795565300000();
      await migration.up(runner);
      await new FarmFeedCutoverControl1796131000000().up(runner);
      await new RetireLegacyFarmFeedLedger1796131200000().up(runner);
      const cmd = (action: string, version: number) => ({ action, version, reason: 'fixture confirmation', receipt: action });
      await expect(db.transaction(tx => requireFeedWrite(tx, '2026-11-24'))).rejects.toThrow('共享控制预置');
      await changeFeedControl(db.manager, { ...cmd('BOOTSTRAP', 0), allowLegacyWrites: true }, 'operator');
      const inFlight = db.createQueryRunner();
      await inFlight.startTransaction();
      try {
        await requireFeedWrite(inFlight.manager, '2026-11-24');
        await expect(db.transaction(async tx => {
          await tx.query("SET LOCAL lock_timeout='50ms'");
          return readFeedControl(tx, 'update');
        })).rejects.toMatchObject({ code: '55P03' });
      } finally {
        await inFlight.rollbackTransaction();
        await inFlight.release();
      }
      await changeFeedControl(db.manager, cmd('FREEZE', 0), 'operator');
      await expect(db.transaction(tx => requireFeedWrite(tx, '2026-11-24'))).rejects.toThrow('尚未开放');
      const [{ tomorrow }] = await db.query("SELECT ((clock_timestamp() AT TIME ZONE 'Asia/Singapore')::date+1)::text AS tomorrow");
      const farms = [{ companyCode: 'CO', farmCode: 'A' }, { companyCode: 'CO', farmCode: 'B' }];
      const sign = { ...cmd('SIGN', 1), date: tomorrow, farms };
      await expect(changeFeedControl(db.manager, sign, 'operator')).resolves.toMatchObject({ state: 'SIGNED', version: 2 });
      await expect(changeFeedControl(db.manager, sign, 'operator')).resolves.toMatchObject({ state: 'SIGNED', version: 2 });
      await expect(changeFeedControl(db.manager, cmd('OPEN', 2), 'operator')).rejects.toThrow('当前状态或业务日');
      // A signed past D in this isolated fixture lets the real database clock open the gate.
      await db.query("UPDATE farm_feed_cutover SET cutover_day='2026-11-24'");
      await changeFeedControl(db.manager, cmd('OPEN', 2), 'operator');
      expect(await readFeedControl(db.manager)).toMatchObject({ state: 'OPEN', cutover_day: '2026-11-24' });
      await expect(db.transaction(tx => requireFeedWrite(tx, '2026-11-24'))).rejects.toThrow('尚未开放');
      const scopeA = { isGlobal: false, allowedBreedingCompanyCodes: [], allowedBreedingSiteCodes: ['S-A'], allowedBreedingFarmCodes: [],
        allowedCompanyCodes: ['CO'], allowedSiteCodes: ['S-A'], allowedWarehouseCodes: ['WH-A'] } as unknown as DataScopeContext;
      const scopeGlobal = { isGlobal: true } as DataScopeContext;
      const warehouse = { isGlobal: false, allowedWarehouseCodes: ['WH-A'] };
      const day = { companyCode: 'CO', farmCode: 'A', date: '2026-11-25', version: 0 };
      const prior = { ...day, farmCode: 'B', date: '2026-11-24' };
      const row = { materialCode: 'F1', unit: 'kg', consumed: 5, counted: 11, note: 'physical' };
      await writeFeedDay(db.manager, scopeGlobal, { ...prior, items: [row] }, 'actor', warehouse);
      await expect(readFeedDay(db.manager, scopeA, { ...day, farmCode: 'B' }, warehouse)).rejects.toThrow('无法访问');
      await db.query("UPDATE brd_houses SET farm_code='B' WHERE house_code='H-A'");
      const view = await readFeedDay(db.manager, scopeA, day, warehouse);
      expect(view.rows[0]).toMatchObject({ opening: null, issued: '7', counted: null });
      expect(view.rows[0].movements).toMatchObject([{ batchNo: 'BA-1', quantity: 3 }, { batchNo: 'BA-2', quantity: 4 }]);
      await expect(readFeedDay(db.manager, scopeA, day, { ...warehouse, allowedWarehouseCodes: ['OTHER'] }))
        .resolves.toMatchObject({ warehouseCoverage: 'NONE', rows: [{ issued: null }] });
      await expect(writeFeedDay(db.manager, scopeA, { ...day, items: [row, { ...row, materialCode: 'MISSING' }] }, 'actor', warehouse))
        .rejects.toThrow('物料或单位');
      expect(await db.query("SELECT * FROM farm_feed_days WHERE farm_code='A'")).toEqual([]);
      const attempts = await Promise.allSettled([
        writeFeedDay(db.manager, scopeA, { ...day, items: [row] }, 'actor-1', warehouse),
        writeFeedDay(db.manager, scopeA, { ...day, items: [row] }, 'actor-2', warehouse),
      ]);
      expect(attempts.map(x => x.status).sort()).toEqual(['fulfilled', 'rejected']);
      await expect(readFeedDay(db.manager, scopeA, day, warehouse)).resolves.toMatchObject({ version: 1, rows: [{ counted: '11.000', issued: '7' }] });
      await expect(writeFeedDay(db.manager, scopeA, { ...day, version: 1, items: [{ ...row, counted: 1 }] }, 'actor', warehouse))
        .rejects.toThrow('更正原因');
      await writeFeedDay(db.manager, scopeA, { ...day, version: 1, items: [{ ...row, counted: 1 }], reason: 'recount' }, 'actor', warehouse);
      expect(await db.query("SELECT version,reason FROM farm_feed_day_audit WHERE farm_code='A' ORDER BY version"))
        .toEqual([{ version: 1, reason: '' }, { version: 2, reason: 'recount' }]);
      await changeFeedControl(db.manager, cmd('PAUSE', 3), 'operator');
      await expect(db.transaction(tx => requireFeedWrite(tx, day.date, farms[0]))).rejects.toThrow('尚未开放');
      expect(await db.query('SELECT count(*)::int AS count FROM inv_ledger')).toEqual([{ count: 4 }]);
      await expect(migration.down(runner)).rejects.toThrow('contains business records');
    } finally {
      await runner.release();
      await db.destroy();
    }
  });

  it('retires legacy test rows and opens only the selected farm on the same business day', async () => {
    const url = new URL(fixtureUrl!);
    if (url.hostname !== '127.0.0.1' || url.pathname !== '/scoped_feed_fixture') throw new Error('Owned feed fixture required');
    const db = await new DataSource({ type: 'postgres', url: fixtureUrl, installExtensions: false }).initialize();
    const runner = db.createQueryRunner();
    try {
      const [owner] = await db.query('SELECT owner_key FROM feed_fixture_owner');
      if (!process.env.SCOPED_FEED_FIXTURE_OWNER || owner?.owner_key !== process.env.SCOPED_FEED_FIXTURE_OWNER) throw new Error('Feed fixture ownership mismatch');
      await runner.startTransaction();
      await runner.query(`CREATE SCHEMA feed_direct_cutover_fixture;
        SET LOCAL search_path=feed_direct_cutover_fixture;
        CREATE TABLE brd_farms (farm_code text PRIMARY KEY, company_code text, status text);
        INSERT INTO brd_farms VALUES ('A','CO','ACTIVE'),('B','CO','ACTIVE');
        CREATE TABLE farm_feed_ledger (ledger_date date, marker text);
        CREATE TABLE farm_feed_days (ledger_date date, company_code text, farm_code text);
        INSERT INTO farm_feed_ledger VALUES
          ((clock_timestamp() AT TIME ZONE 'Asia/Singapore')::date,'test-today'),
          ((clock_timestamp() AT TIME ZONE 'Asia/Singapore')::date+1,'test-future')`);
      await new FarmFeedCutoverControl1796131000000().up(runner);
      const manager = runner.manager;
      const [{ today }] = await manager.query("SELECT (clock_timestamp() AT TIME ZONE 'Asia/Singapore')::date::text AS today");
      const farm = { companyCode: 'CO', farmCode: 'A' };
      const actor = 'cutover-operator';
      const request = (action: string) => ({ action, receipt: action, reason: 'approved legacy test ledger retirement' });
      // The older schema may already contain a writable legacy bootstrap.
      await manager.query("INSERT INTO farm_feed_cutover(id,state,legacy_write_allowed) VALUES(1,'LEGACY',true)");
      await manager.query('ALTER TABLE farm_feed_cutover ADD COLUMN legacy_retired boolean NOT NULL DEFAULT false');
      await new RetireLegacyFarmFeedLedger1796131200000().up(runner);
      expect(await readFeedControl(manager)).toMatchObject({ legacy_retired: false, legacy_write_allowed: true });
      const retire = { ...request('RETIRE_TEST_LEDGER'), date: today, farms: [farm], confirmAllLegacyRowsAreTestData: true };
      await expect(changeFeedControl(manager, { ...retire, version: 0 }, actor)).rejects.toThrow('当前状态');
      await changeFeedControl(manager, { ...request('FREEZE'), version: 0 }, actor);
      const operation = { ...retire, version: 1 };
      await expect(changeFeedControl(manager, { ...operation, confirmAllLegacyRowsAreTestData: false }, actor)).rejects.toThrow('须确认');
      await manager.query("INSERT INTO farm_feed_days VALUES ($1,'CO','A')", [today]);
      await expect(changeFeedControl(manager, operation, actor)).rejects.toThrow('请先核对试点记录');
      await manager.query("UPDATE farm_feed_days SET ledger_date=ledger_date-1");
      const receipt = { state: 'OPEN', date: today, version: 2, receipt: 'RETIRE_TEST_LEDGER', legacyRetired: true };
      await expect(changeFeedControl(manager, operation, actor)).resolves.toEqual(receipt);
      await expect(changeFeedControl(manager, operation, actor)).resolves.toEqual(receipt);
      await expect(changeFeedControl(manager, { ...operation, farms: [{ ...farm, farmCode: 'B' }] }, actor)).rejects.toThrow('此凭据');
      expect(await readFeedControl(manager)).toMatchObject({ legacy_retired: true, legacy_write_allowed: false });
      await expect(requireFeedWrite(manager, today, farm)).resolves.toBeUndefined();
      await expect(requireFeedWrite(manager, today, { ...farm, farmCode: 'B' })).rejects.toThrow('尚未开放');
      await expect(requireFeedWrite(manager, today)).rejects.toThrow('尚未开放');
      await expect(changeFeedControl(manager, { ...request('ABORT'), version: 2 }, actor)).rejects.toThrow('当前状态');
      expect(await manager.query('SELECT marker FROM farm_feed_ledger ORDER BY ledger_date')).toEqual([
        { marker: 'test-today' }, { marker: 'test-future' },
      ]);
      const [audit] = await manager.query("SELECT request,operator FROM farm_feed_cutover_audit WHERE receipt='RETIRE_TEST_LEDGER'");
      expect(audit).toMatchObject({ request: { confirmAllLegacyRowsAreTestData: true, farms: [farm] }, operator: actor });
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
      await db.destroy();
    }
  });
});
