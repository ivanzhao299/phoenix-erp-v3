import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { DataSource } from 'typeorm';
import request = require('supertest');
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { AddressInfo } from 'node:net';
import { EggSourceProfiles1794400001000 } from '../../database/migrations/1794400001000-EggSourceProfiles';
import { FarmEggService, EggLedgerEntry } from './farm-egg.service';
import { FarmEggController } from './farm-egg.controller';
import { MenuGuard } from '../../common/guards/menu.guard';
import { DataScopeGuard } from '../org/guards/data-scope.guard';
import { OrgOwnershipService } from '../org/services/org-ownership.service';
import { EggInventoryService } from '../sales-v2/services/egg-inventory.service';
import { ProductionInboundService } from '../sales-v2/services/production-inbound.service';
import { SkuAvailabilityService } from '../product-master/services/sku-availability.service';
import { InventorySourceController } from '../sales-v2/controllers/inventory-source.controller';
import { InventorySourceModeService } from '../sales-v2/services/inventory-source-mode.service';

// Opt-in isolated fixture only: never read .env, DATABASE_URL or application DB_*.
// docker run --name issue400-pg18 -e POSTGRES_USER=issue400 -e POSTGRES_PASSWORD=issue400-local-fixture -e POSTGRES_DB=issue400 -p 127.0.0.1:15450:5432 postgres:18-alpine
const fixtureUrl = process.env.ISSUE400_PG_URL;
const describePg = process.env.ISSUE400_PG_PORT || fixtureUrl ? describe : describe.skip;
const grades = ['GRADE_0', 'GRADE_1', 'GRADE_2', 'GRADE_3', 'GRADE_4', 'GRADE_5', 'DIRTY', 'BROKEN'];
type ApiLedgerRow = Omit<EggLedgerEntry, 'qty_change'> & { qty_change: string };
const names = ['0号蛋', '1号蛋', '2号蛋', '3号蛋', '4号蛋', '5号蛋', '脏蛋', '破损蛋'];

describePg('Issue 400 isolated PostgreSQL HTTP inventory chain', () => {
  let ds: DataSource;
  let app: INestApplication;
  let scope: { isGlobal: boolean; allowedCompanyCodes: string[]; allowedWarehouseCodes: string[] };
  const cls = { get: (key: string) => key === 'dataScope' ? scope : { username: 'issue400-fixture' } };

  beforeAll(async () => {
    if (process.env.NODE_ENV !== 'test') throw new Error('Farm egg fixture requires NODE_ENV=test');
    if (fixtureUrl) {
      // Explicit owned-test alternative only; never inherit application DB env.
      const url = new URL(fixtureUrl);
      if (url.hostname !== '127.0.0.1' || url.port !== '54329' || url.pathname !== '/issue400'
          || !process.env.ISSUE400_FIXTURE_OWNER) throw new Error('Owned issue400 loopback fixture required');
      ds = new DataSource({ type: 'postgres', url: fixtureUrl, entities: [], synchronize: false, migrationsRun: false,
        installExtensions: false, extra: { options: '-c search_path=issue400' } });
      await ds.initialize();
      const [owner] = await ds.query('SELECT owner_key FROM public.issue400_fixture_owner');
      if (owner?.owner_key !== process.env.ISSUE400_FIXTURE_OWNER) throw new Error('Issue 400 fixture ownership mismatch');
    } else {
      const port = Number(process.env.ISSUE400_PG_PORT);
      if (port !== 15450) throw new Error('Issue 400 fixture accepts only its dedicated localhost port 15450');
      ds = new DataSource({ type: 'postgres', host: '127.0.0.1', port, username: 'issue400',
        password: 'issue400-local-fixture', database: 'issue400', entities: [], synchronize: false,
        extra: { options: '-c search_path=issue400' } });
      await ds.initialize();
    }
    const [version] = await ds.query('SHOW server_version_num');
    if (Math.floor(Number(version.server_version_num) / 10000) !== 18) throw new Error('PostgreSQL 18 fixture required');
    await ds.query('CREATE SCHEMA IF NOT EXISTS issue400');
    await ds.query(`
      -- The existing TEMP writer also checks original packaging facts before claiming the day.
      CREATE TABLE IF NOT EXISTS pkg_packing_records(code text,grading_code text,grading_codes_json jsonb);
      CREATE TABLE IF NOT EXISTS pkg_grading_records(id bigint,code text);
      CREATE TABLE IF NOT EXISTS pkg_grading_source_links(grading_id bigint,source_batch_id bigint);
      CREATE TABLE IF NOT EXISTS pkg_source_batches(id bigint,house_code text);
      CREATE TABLE IF NOT EXISTS brd_egg_day_routes(company_code text,house_code text,production_date date,entry_mode text,
        PRIMARY KEY(company_code,house_code,production_date));
      CREATE TABLE IF NOT EXISTS product_grades (grade_code text PRIMARY KEY, grade_name text, grade_name_en text, grade_name_lo text, status text, sort_order int);
      CREATE TABLE IF NOT EXISTS product_skus (sku_code text PRIMARY KEY, product_code text, grade_code text, spec_code text, status text);
      ALTER TABLE product_skus ADD COLUMN IF NOT EXISTS variety_code text, ADD COLUMN IF NOT EXISTS effective_date date, ADD COLUMN IF NOT EXISTS expire_date date;
      ALTER TABLE product_grades ADD COLUMN IF NOT EXISTS is_saleable boolean DEFAULT true, ADD COLUMN IF NOT EXISTS is_storable boolean DEFAULT true;
      ALTER TABLE product_grades ADD COLUMN IF NOT EXISTS stock_managed boolean, ADD COLUMN IF NOT EXISTS sale_enabled boolean, ADD COLUMN IF NOT EXISTS default_stock_status varchar(16); -- AddGradeInventoryPolicy 末态
      CREATE TABLE IF NOT EXISTS mst_products (product_code text PRIMARY KEY,status text,unit text,unit_zh text,variety_code text);
      CREATE TABLE IF NOT EXISTS packaging_specs (spec_code text PRIMARY KEY,status text,base_unit text,display_unit text,qty_per_unit numeric);
      CREATE TABLE IF NOT EXISTS brd_flocks (flock_no text PRIMARY KEY,house_code text,farm_code text,breed_code text,status text,
        placement_date date,start_date date,elimination_date date);
      CREATE TABLE IF NOT EXISTS sys_dict (dict_type text,dict_code text,status text,PRIMARY KEY(dict_type,dict_code));
      CREATE TABLE IF NOT EXISTS md_product_varieties (variety_code text PRIMARY KEY,status text,effective_date date,expire_date date);
      CREATE TABLE IF NOT EXISTS md_variety_breeds (breed_code text,variety_code text,status text,PRIMARY KEY(breed_code,variety_code));
      CREATE TABLE IF NOT EXISTS md_sku_org_scope (sku_code text,scope_type text,scope_code text,status text,sale_enabled boolean,stock_enabled boolean,
        effective_date date,expire_date date,PRIMARY KEY(sku_code,scope_type,scope_code));
      CREATE TABLE IF NOT EXISTS sys_organizations (org_code text PRIMARY KEY, company_code text, org_type text, status text);
      CREATE TABLE IF NOT EXISTS brd_farms (farm_code text PRIMARY KEY, company_code text, mapped_site_code text, status text);
      CREATE TABLE IF NOT EXISTS brd_houses (house_code text PRIMARY KEY, house_name text, farm_code text, status text);
      CREATE TABLE IF NOT EXISTS wms_warehouses (warehouse_code text PRIMARY KEY, company_code text, site_code text, status text, type text, domain text);
      CREATE TABLE IF NOT EXISTS wms_locations (location_code text PRIMARY KEY, warehouse_code text, status text);
      CREATE TABLE IF NOT EXISTS inv_batches (id serial PRIMARY KEY, batch_no text UNIQUE, product_code text, company_code text, warehouse_code text, location_code text,
        egg_date date, inbound_date date, expire_date date, quality_grade text, packaging_spec text, source_type text, source_no text,
        qty numeric, qty_available numeric, status text, sku_code text, grade_code_std text, spec_code text, packaging_batch_ref text, collection_batch_ref text,
        created_at timestamptz, updated_at timestamptz);
      CREATE TABLE IF NOT EXISTS inv_ledger (id serial PRIMARY KEY, batch_no text, change_type text, qty_change numeric, operator text, store_code text,
        ref_no text, note text, batch_expire_date date, quality_grade text, company_code text, sku_code text, log_date date, warehouse_code text, location_code text,
        house_code text, customer_no text, created_at timestamptz DEFAULT now());
      -- inv-opt：跟随迁移末态（issue532 AddInventoryClass + 批次 4 InvEggCostingColumns）
      ALTER TABLE inv_ledger ADD COLUMN IF NOT EXISTS cost_change numeric(18,6);
      ALTER TABLE inv_batches ADD COLUMN IF NOT EXISTS variety_code text, ADD COLUMN IF NOT EXISTS unit text,
        ADD COLUMN IF NOT EXISTS base_quantity_version integer,
        ADD COLUMN IF NOT EXISTS inventory_class text NOT NULL DEFAULT 'STANDARD',
        ADD COLUMN IF NOT EXISTS unit_cost numeric(18,6) NOT NULL DEFAULT 0;
    `);
    const sourceRunner = ds.createQueryRunner();
    await sourceRunner.connect();
    try {
      if (!(await sourceRunner.hasTable('md_egg_source_profiles'))) await new EggSourceProfiles1794400001000().up(sourceRunner);
    } finally { await sourceRunner.release(); }
    await ds.query(`
      TRUNCATE brd_egg_day_routes, md_egg_source_profiles, inv_ledger, inv_batches, product_skus, product_grades, sys_organizations, brd_farms, brd_houses, wms_warehouses, wms_locations,
        mst_products,packaging_specs,brd_flocks,sys_dict,md_product_varieties,md_variety_breeds,md_sku_org_scope RESTART IDENTITY;
      INSERT INTO mst_products VALUES ('PRD-EGG-RAW','ACTIVE','枚','枚',NULL),('PRD-FEED-1','ACTIVE','kg','kg',NULL);
      INSERT INTO packaging_specs VALUES ('LOOSE','ACTIVE','枚','枚',1);
      INSERT INTO sys_dict VALUES ('BRD_BREED','HY_LINE_BROWN','ACTIVE');
      INSERT INTO md_product_varieties VALUES ('EGG_RED','ACTIVE','2026-01-01',NULL);
      INSERT INTO md_variety_breeds VALUES ('HY_LINE_BROWN','EGG_RED','ACTIVE');
    `);
    for (const [i, grade] of grades.entries()) {
      await ds.query('INSERT INTO product_grades VALUES ($1,$2,$3,$4,$5,$6)', [grade, names[i], `Grade ${grade}`, `ໄຂ່ ${grade}`, 'ACTIVE', i]);
      await ds.query('INSERT INTO product_skus (sku_code,product_code,grade_code,spec_code,status,variety_code) VALUES ($1,$2,$3,$4,$5,$6)',
        [`SKU-${grade}`, 'PRD-EGG-RAW', grade, 'LOOSE', 'ACTIVE', null]);
      for (const company of ['COMP-A', 'COMP-B']) {
        await ds.query("INSERT INTO md_sku_org_scope (sku_code,scope_type,scope_code,status,sale_enabled,stock_enabled) VALUES ($1,'COMPANY',$2,'ACTIVE',true,true)",
          [`SKU-${grade}`, company]);
      }
    }
    for (const company of ['A', 'B']) {
      await ds.query("INSERT INTO sys_organizations VALUES ($1,$1,'COMPANY','ACTIVE')", [`COMP-${company}`]);
      await ds.query("INSERT INTO brd_farms VALUES ($1,$2,$3,'ACTIVE')", [`FARM-${company}`, `COMP-${company}`, `SITE-${company}`]);
      await ds.query("INSERT INTO brd_houses VALUES ($1,$2,$3,'ACTIVE')", [`HOUSE-${company}`, `House ${company}`, `FARM-${company}`]);
      await ds.query("INSERT INTO wms_warehouses VALUES ($1,$2,$3,'ACTIVE','EGG_FARM','OPERATIONAL')", [`WH-${company}`, `COMP-${company}`, `SITE-${company}`]);
      await ds.query("INSERT INTO wms_locations VALUES ($1,$2,'ACTIVE')", [`LOC-${company}`, `WH-${company}`]);
      await ds.query(`INSERT INTO md_egg_source_profiles (profile_code,company_code,farm_code,site_code,house_code,product_mode,variety_code,effective_date)
        VALUES ($1,$2,$3,$4,$5,'STANDARD',NULL,'2026-01-01')`, [`SOURCE-${company}`,`COMP-${company}`,`FARM-${company}`,`SITE-${company}`,`HOUSE-${company}`]);
    }
    await ds.query("INSERT INTO brd_houses VALUES ('HOUSE-A2','House A2','FARM-A','ACTIVE')");
    await ds.query(`INSERT INTO md_egg_source_profiles (profile_code,company_code,farm_code,site_code,house_code,product_mode,variety_code,effective_date)
      VALUES ('SOURCE-A2','COMP-A','FARM-A','SITE-A','HOUSE-A2','STANDARD',NULL,'2026-01-01')`);
    await ds.query(`INSERT INTO brd_flocks (flock_no,house_code,farm_code,breed_code,status,placement_date,start_date)
      VALUES ('FLOCK-A','HOUSE-A','FARM-A','HY_LINE_BROWN','LAYING','2026-01-01','2026-01-01'),
        ('FLOCK-A2','HOUSE-A2','FARM-A','HY_LINE_BROWN','PEAK','2026-01-01','2026-01-01'),
        ('FLOCK-B','HOUSE-B','FARM-B','HY_LINE_BROWN','DECLINING','2026-01-01','2026-01-01')`);
    const eggInv = new EggInventoryService(ds, cls as never);
    const modeSvc = { resolveMode: async () => 'TEMP_PRODUCTION_INBOUND' };
    const inbound = new ProductionInboundService(ds, cls as never, eggInv, modeSvc as never, new OrgOwnershipService(ds.manager), new SkuAvailabilityService(ds));
    const module = await Test.createTestingModule({ controllers: [FarmEggController, InventorySourceController], providers: [
      { provide: FarmEggService, useValue: new FarmEggService(ds, cls as never) },
      { provide: ProductionInboundService, useValue: inbound },
      { provide: InventorySourceModeService, useValue: modeSvc },
    ] }).overrideGuard(AuthGuard('jwt')).useValue({ canActivate: () => true })
      .overrideGuard(MenuGuard).useValue({ canActivate: () => true })
      .overrideGuard(DataScopeGuard).useValue({ canActivate: () => true }).compile();
    // HTTP routes/controllers/services/SQL are real; identity and mode are fixture adapters.
    app = module.createNestApplication();
    await app.listen(0, '127.0.0.1');
  });

  beforeEach(() => { scope = { isGlobal: true, allowedCompanyCodes: [], allowedWarehouseCodes: [] }; });
  afterAll(async () => { await app?.close(); if (ds?.isInitialized) await ds.destroy(); });

  const inbound = (date: string, house = 'HOUSE-A') => request(app.getHttpServer()).post('/api/v2/inventory/production-inbound')
    .send({ eggDate: date, houseCode: house, items: grades.map((grade, i) => ({ grade, qty: (i + 1) * 11 })) });
  const ledger = (date: string) => request(app.getHttpServer()).get('/api/farm/egg/ledger').query({ start: date, end: date });

  it('writes all eight grades and quantities to real batches and event rows and reads their names', async () => {
    const saved = await inbound('2026-10-10').expect(201);
    expect(saved.body.totalInbound).toBe(396);
    const rows = await ds.query<Array<{ grade_code_std: string; quality_grade: string; qty: string; event_grade: string; qty_change: string }>>('SELECT b.grade_code_std, b.quality_grade, b.qty, l.quality_grade AS event_grade, l.qty_change FROM inv_batches b JOIN inv_ledger l USING(batch_no) ORDER BY b.id');
    expect(rows).toHaveLength(8);
    const sources = await ds.query('SELECT variety_code,source_profile_code,source_profile_snapshot FROM inv_batches ORDER BY id');
    expect(sources).toHaveLength(8);
    for (const source of sources) expect(source).toMatchObject({variety_code:null,source_profile_code:'SOURCE-A',source_profile_snapshot:[{profileCode:'SOURCE-A',houseCode:'HOUSE-A',productMode:'STANDARD',varietyCode:null,effectiveDate:'2026-01-01'}]});
    rows.forEach((row, i) => expect(row).toMatchObject({ grade_code_std: grades[i], quality_grade: grades[i], qty: String((i + 1) * 11), event_grade: grades[i], qty_change: String((i + 1) * 11) }));
    const result = await ledger('2026-10-10').expect(200);
    expect(result.body.data).toHaveLength(8);
    for (const [i, grade] of grades.entries()) {
      const row = result.body.data.find((r: ApiLedgerRow) => r.grade === grade);
      expect(row).toMatchObject({ grade_name: names[i], grade_name_en: `Grade ${grade}`, grade_name_lo: `ໄຂ່ ${grade}`, qty_change: String((i + 1) * 11) });
      expect(row.created_at).toMatch(/Z$/);
    }
  });

  it('never replaces eight historical event grades with the current batch grade', async () => {
    await inbound('2026-10-11').expect(201);
    // Model the disputed boundary explicitly; this is fixture data, not a production repair.
    await ds.query("UPDATE inv_batches SET grade_code_std = 'BROKEN', quality_grade = 'BROKEN' WHERE egg_date = '2026-10-11'");
    const result = await ledger('2026-10-11').expect(200);
    expect(result.body.data.map((r: ApiLedgerRow) => r.grade).sort()).toEqual([...grades].sort());
    expect(result.body.data.reduce((sum: number, r: ApiLedgerRow) => sum + Number(r.qty_change), 0)).toBe(396);
  });

  it('keeps dates, houses, sources and company boundaries without widening the product-family filter', async () => {
    await inbound('2026-10-12', 'HOUSE-A2').expect(201);
    await inbound('2026-10-12', 'HOUSE-B').expect(201);
    const eggInv = new EggInventoryService(ds, cls as never);
    await eggInv.createProductionBatch({ companyCode: 'COMP-A', eggDate: '2026-10-12', productCode: 'PRD-EGG-RAW', skuCode: 'SKU-GRADE_1', varietyCode: null,sourceProfileCode:'SOURCE-A',houseCode:'HOUSE-A',
      warehouseCode:'WH-A',locationCode:'LOC-A',qualityGrade: 'GRADE_1', qty: 7, sourceType: 'PACKAGING', ledgerChangeType: 'PACKAGING_INBOUND' });
    scope = { isGlobal: false, allowedCompanyCodes: ['COMP-A'], allowedWarehouseCodes: ['WH-A'] };
    const result = await ledger('2026-10-12').expect(200);
    expect(result.body.data).toHaveLength(9); // 8 档 daily + 1 packaging
    const daily = result.body.data.filter((r: ApiLedgerRow) => r.change_type === 'TEMP_PRODUCTION_INBOUND');
    expect(daily.every((r: ApiLedgerRow) => r.house_code === 'HOUSE-A2' && r.house_name === 'House A2' && r.log_date === '2026-10-12')).toBe(true);
    expect(result.body.data.find((r: ApiLedgerRow) => r.change_type === 'PACKAGING_INBOUND')).toMatchObject({ grade: 'GRADE_1', qty_change: '7' });
    await request(app.getHttpServer()).post('/api/v2/inventory/production-inbound').send({ eggDate: '2026-10-13', houseCode: 'HOUSE-B', items: [{ grade: 'GRADE_1', qty: 1 }] }).expect(403);
    scope = { isGlobal: false, allowedCompanyCodes: [], allowedWarehouseCodes: [] };
    expect((await ledger('2026-10-12').expect(200)).body.data).toEqual([]);
    scope = { isGlobal: true, allowedCompanyCodes: [], allowedWarehouseCodes: [] };
    expect((await ledger('2026-10-12').expect(200)).body.data).toHaveLength(17); // 两批 8 档 daily + packaging
    expect((await ledger('2026-10-13').expect(200)).body.data).toEqual([]);
  });

  it('falls back for null, blank, unknown and retired event aliases without leaking a house code or name', async () => {
    await inbound('2026-10-14').expect(201);
    await ds.query("INSERT INTO product_grades VALUES ('L','旧一号蛋',NULL,NULL,'DEPRECATED',100)");
    const events = await ds.query("SELECT id FROM inv_ledger WHERE log_date='2026-10-14' ORDER BY id");
    for (const [i, value] of [null, '', 'legacy-one', 'L'].entries()) {
      await ds.query('UPDATE inv_ledger SET quality_grade=$1 WHERE id=$2', [value, events[i].id]);
    }
    await ds.query("UPDATE inv_batches SET collection_batch_ref='HOUSE-HOUSE-B' WHERE egg_date='2026-10-14'");
    await ds.query("UPDATE inv_ledger SET log_date=NULL, change_type='RESERVED', created_at='2026-10-16 12:00:00+00' WHERE id=$1", [events[0].id]);
    const eggInv = new EggInventoryService(ds, cls as never);
    await expect(eggInv.createProductionBatch({ companyCode: 'COMP-A', eggDate: '2026-10-14', productCode: 'PRD-FEED-1', qualityGrade: 'GRADE_1', qty: 8 }))
      .rejects.toThrow('公司已启用来源档案');
    expect((await ds.query("SELECT count(*) AS n FROM inv_batches WHERE product_code='PRD-FEED-1'"))[0].n).toBe('0');
    // Preserve the original non-egg historical fact for family-filter coverage;
    // do not manufacture a new untraced posting through an enabled company.
    await ds.query(`INSERT INTO inv_batches
      (batch_no,product_code,company_code,warehouse_code,location_code,egg_date,inbound_date,expire_date,quality_grade,
       source_type,qty,qty_available,status,unit,base_quantity_version,created_at,updated_at)
      VALUES ('LEGACY-FEED-1','PRD-FEED-1','COMP-A','WH-A','LOC-A','2026-10-14','2026-10-14','2026-11-13','GRADE_1',
        'PRODUCTION',8,8,'AVAILABLE','kg',1,now(),now());
      INSERT INTO inv_ledger (batch_no,change_type,qty_change,operator,store_code,ref_no,company_code,quality_grade,
        batch_expire_date,log_date,warehouse_code,location_code)
      VALUES ('LEGACY-FEED-1','INBOUND',8,'issue400-fixture','COMP-A','LEGACY-FEED-1','COMP-A','GRADE_1',
        '2026-11-13','2026-10-14','WH-A','LOC-A')`);
    const result = await ledger('2026-10-14').expect(200);
    expect(result.body.data).toHaveLength(8);
    expect(result.body.data.map((r: ApiLedgerRow) => r.grade).sort()).toEqual([...grades].sort());
    expect(result.body.data.every((r: ApiLedgerRow) => r.house_name === null && r.house_code === null)).toBe(true);
    // Preserve the existing event-date display for later non-inbound movements.
    expect(result.body.data.find((r: ApiLedgerRow) => r.id === events[0].id)).toMatchObject({ change_type: 'RESERVED', log_date: '2026-10-16' });
    expect(result.body.data.filter((r: ApiLedgerRow) => r.id !== events[0].id).every((r: ApiLedgerRow) => r.log_date === '2026-10-14')).toBe(true);
    // Lookup joins may read historical inactive grades; only retired aliases yield to a standard batch code.
    await ds.query("UPDATE product_grades SET status='INACTIVE' WHERE grade_code='BROKEN'");
    expect((await ledger('2026-10-11').expect(200)).body.data.find((r: ApiLedgerRow) => r.grade === 'BROKEN')).toBeDefined();
  });

  it('keeps biological traceability independent and rejects missing profile or company stock veto without creating inventory', async () => {
    const send = () => request(app.getHttpServer()).post('/api/v2/inventory/production-inbound')
      .send({ eggDate: '2026-10-18', houseCode: 'HOUSE-A2', items: [{ grade: 'GRADE_1', qty: 1 }] });
    await ds.query("UPDATE brd_flocks SET breed_code=NULL WHERE flock_no='FLOCK-A2'");
    try {
      const availability = new SkuAvailabilityService(ds);
      await expect(availability.resolveSourceProfile({companyCode:'COMP-A',houseCode:'HOUSE-A2',eggDate:'2026-10-18'})).resolves.toMatchObject({productMode:'STANDARD',varietyCode:null});
      await expect(availability.resolveVarietiesByHouse({companyCode:'COMP-A',houseCode:'HOUSE-A2',eggDate:'2026-10-18'})).rejects.toThrow('不确定');
    } finally { await ds.query("UPDATE brd_flocks SET breed_code='HY_LINE_BROWN' WHERE flock_no='FLOCK-A2'"); }
    await ds.query("UPDATE md_egg_source_profiles SET status='INACTIVE' WHERE profile_code='SOURCE-A2'");
    try { await send().expect(400); }
    finally { await ds.query("UPDATE md_egg_source_profiles SET status='ACTIVE' WHERE profile_code='SOURCE-A2'"); }
    await ds.query("UPDATE md_sku_org_scope SET stock_enabled=false WHERE sku_code='SKU-GRADE_1' AND scope_code='COMP-A'");
    try { await send().expect(400); }
    finally { await ds.query("UPDATE md_sku_org_scope SET stock_enabled=true WHERE sku_code='SKU-GRADE_1' AND scope_code='COMP-A'"); }
    const core = new EggInventoryService(ds,cls as never);
    const fresh = {companyCode:'COMP-A',warehouseCode:'WH-A',locationCode:'LOC-A',eggDate:'2026-10-18',
      productCode:'PRD-EGG-RAW',skuCode:'SKU-GRADE_1',varietyCode:null,sourceProfileCode:'SOURCE-A',houseCode:'HOUSE-A',qty:1};
    await expect(core.createProductionBatch({...fresh,warehouseCode:'WH-B'})).rejects.toThrow('真实 ACTIVE 仓库');
    await expect(core.createProductionBatch({...fresh,locationCode:'LOC-B'})).rejects.toThrow('库位必须属于指定仓库');
    scope = {isGlobal:false,allowedCompanyCodes:['COMP-A'],allowedWarehouseCodes:['WH-A']};
    try {
      await expect(core.createProductionBatch({...fresh,companyCode:'COMP-B',warehouseCode:'WH-B',locationCode:'LOC-B',
        sourceProfileCode:'SOURCE-B',houseCode:'HOUSE-B'})).rejects.toMatchObject({status:403});
    } finally { scope = {isGlobal:true,allowedCompanyCodes:[],allowedWarehouseCodes:[]}; }
    expect((await ds.query("SELECT count(*) AS n FROM inv_batches WHERE egg_date='2026-10-18'"))[0].n).toBe('0');
    expect((await ds.query("SELECT count(*) AS n FROM inv_ledger WHERE log_date='2026-10-18'"))[0].n).toBe('0');
  });

  it('renders the actual ledger page from real HTTP/PG responses in all three languages', async () => {
    const address = app.getHttpServer().address() as AddressInfo;
    const web = resolve(process.cwd(), '../web');
    const result = await promisify(execFile)(process.execPath, [resolve(web, 'node_modules/vitest/vitest.mjs'), 'run', 'src/__tests__/daily-inbound-ledger.live.dom.test.tsx', '--maxWorkers=1'], {
      cwd: web, env: { ...process.env, NODE_ENV: 'test', ISSUE400_API_URL: `http://127.0.0.1:${address.port}` }, timeout: 60000,
    });
    expect(result.stdout).toContain('4 passed');
  }, 70000);
});
