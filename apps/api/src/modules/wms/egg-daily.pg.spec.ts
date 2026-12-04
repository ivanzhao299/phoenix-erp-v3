import { DataSource } from 'typeorm';
import { createHash } from 'crypto';
import { WarehouseDailyCloseCapture1795658600000 } from '../../database/migrations/1795658600000-WarehouseDailyCloseCapture';
import { EggInventoryDaily1796130000000 } from '../../database/migrations/1796130000000-EggInventoryDaily';
import { EggDailyService } from './egg-daily.service';
import { eggDayWindow, laoInventoryDay } from './egg-daily-report';
import { EGG_TEST_CASE } from './egg-test-case-manifest';

const run = process.env.EGG_DAILY_PG_PORT ? describe : describe.skip;
run('鸡场日报 · 隔离 PostgreSQL', () => {
  let db: DataSource;
  const ctx = {
    isGlobal: true,
    allowedCompanyCodes: ['C'],
    allowedWarehouseCodes: ['W'],
    allowedBreedingFarmCodes: ['F'],
  };
  let api: EggDailyService;
  const previous = new Date(Date.now() - 3 * 86400000);
  const day = laoInventoryDay(previous);
  const { start, end } = eggDayWindow(day)!;
  const migration = new EggInventoryDaily1796130000000();
  async function post(batch: string, qty: number, type: string, wh = 'W') {
    await db.transaction(async (m) => {
      await m.query('UPDATE inv_batches SET qty=qty+$2 WHERE batch_no=$1', [
        batch,
        qty,
      ]);
      await m.query(
        "INSERT INTO inv_ledger(batch_no,qty_change,change_type,ref_no,company_code,warehouse_code,unit) VALUES($1,$2,$3,$4,'C',$5,'枚')",
        [
          batch,
          qty,
          type,
          type === 'TEMP_PRODUCTION_INBOUND' ? 'RECEIPT' : type,
          wh,
        ],
      );
    });
  }
  async function addAttributionBatch(
    batch: string,
    warehouse: string,
    events: Array<{ kind: string; qty: number; at: Date }>,
  ) {
    await db.query(
      "INSERT INTO inv_batches(batch_no,company_code,warehouse_code,unit,qty,source_type,grade_code_std,variety_code,product_code,egg_date) VALUES($1,'C',$2,'枚',0,'TEMP_PRODUCTION','GRADE_1','EGG_RED','P',$3)",
      [batch, warehouse, day],
    );
    await db.query(
      "INSERT INTO egg_daily_batches(batch_no,company_code,warehouse_code,farm_code,grade,shell,egg_date,unit,receipt_house,production_ref) VALUES($1,'C',$2,NULL,'GRADE_1','RED',$3,'枚',NULL,'TEST')",
      [batch, warehouse, day],
    );
    for (const [index, event] of events.entries()) {
      await db.query(
        "INSERT INTO egg_daily_events(batch_no,recorded_at,transaction_ref,kind,movement,quantity,reference,company_code,warehouse_code,farm_code,unit) VALUES($1,$2,$3,$4,'TEST',$5,'TEST','C',$6,NULL,'枚')",
        [batch, event.at, `${batch}-${index}`, event.kind, event.qty, warehouse],
      );
    }
  }
  beforeAll(async () => {
    db = await new DataSource({
      type: 'postgres',
      host: '127.0.0.1',
      port: Number(process.env.EGG_DAILY_PG_PORT),
      username: 'postgres',
      database: 'egg_daily_fixture',
    }).initialize();
    const [{ version }] = await db.query(
      "SELECT current_setting('server_version_num') AS version",
    );
    expect(Number(version)).toBeGreaterThanOrEqual(180000);
    // Use a fresh schema for each run; the connection never targets application data.
    const schema = 'egg_reports_' + process.pid;
    await db.query('CREATE SCHEMA ' + schema);
    await db.destroy();
    db = await new DataSource({
      type: 'postgres',
      host: '127.0.0.1',
      port: Number(process.env.EGG_DAILY_PG_PORT),
      username: 'postgres',
      database: 'egg_daily_fixture',
      extra: { options: '-c search_path=' + schema },
    }).initialize();
    await db.query(`
      CREATE TABLE wms_warehouses(company_code text,warehouse_code text primary key,site_code text,domain text,type text);
      CREATE TABLE brd_farms(farm_code text primary key,company_code text,mapped_site_code text,farm_name text,status text);
      CREATE TABLE brd_houses(house_code text primary key,farm_code text,status text);
      CREATE TABLE production_cutover_scopes(company_code text,warehouse_code text,house_code text,state text,first_production_date date);
      CREATE TABLE inv_batches(batch_no text primary key,company_code text,warehouse_code text,unit text,qty numeric,
        source_type text,source_no text,collection_batch_ref text,source_profile_snapshot jsonb,grade_code_std text,quality_grade text,
        variety_code text,product_code text,sku_code text,material_code text,egg_date date,qty_available numeric DEFAULT 0);
      CREATE TABLE inv_ledger(id bigint generated always as identity (START WITH 1000),batch_no text,change_type text,qty_change numeric,ref_no text,
        company_code text,warehouse_code text,unit text,log_date date);
      CREATE TABLE wms_egg_test_case_debits(batch_no text PRIMARY KEY, company_code text, warehouse_code text, recorded_at timestamptz);
      CREATE TABLE wms_stocktake(stocktake_no text);
      CREATE TABLE production_batch_roots(batch_no text,root_batch_no text);
      CREATE TABLE production_batch_raw_roots(batch_no text);
      CREATE TABLE production_batch_qualifications(batch_no text,processing_stage text);
      CREATE TABLE IF NOT EXISTS production_conversion_return_receipts(batch_no text,source_batch_no text);
      CREATE TABLE wms_transfer_items(target_batch_no text,damaged_batch_no text,source_batch_no text);
      CREATE TABLE wms_defect_dispositions(target_batch_no text,batch_no text);
      CREATE TABLE store_sale_allocations(id bigint,batch_no text,sale_id bigint,returned_qty numeric);
      CREATE TABLE sal_store_sales(id bigint,sale_no text);
      CREATE TABLE sal_return_items(id bigint,return_order_id bigint,sales_order_item_id bigint);
      CREATE TABLE sal_return_orders(id bigint,return_no text);
      CREATE TABLE sal_order_item_batch_allocations(batch_no text,sales_order_item_id bigint,outbound_qty numeric);
      CREATE TABLE product_skus(sku_code text,product_code text,variety_code text);
      CREATE TABLE mst_products(product_code text,variety_code text);
      CREATE TABLE md_egg_source_profiles(profile_code text,company_code text,farm_code text,house_code text,status text,
        effective_date date,expire_date date,product_mode text,variety_code text);
      CREATE TABLE md_egg_source_changes(new_profile_code text,company_code text,house_code text,state text,approval jsonb);
      CREATE FUNCTION official_inventory_allows(text,text,text,text,text,text) RETURNS boolean LANGUAGE sql AS 'SELECT true';
      INSERT INTO brd_farms VALUES('F','C','S','场一','ACTIVE'),('F2','C','S2','场二','ACTIVE');
      INSERT INTO brd_houses VALUES('H','F','ACTIVE'),('H2','F2','ACTIVE');
      INSERT INTO wms_warehouses VALUES('C','W','S','OPERATIONAL','EGG_FARM'),('C','W2','S2','OPERATIONAL','EGG_FARM');
      INSERT INTO md_egg_source_profiles VALUES('ESP-CHANGE-1','C','F','H','ACTIVE','2020-01-01',NULL,'VARIANT','EGG_RED');
      INSERT INTO md_egg_source_changes VALUES('ESP-CHANGE-1','C','H','APPROVED','{"snapshot":{"items":[{"gradeCode":"GRADE_1"},{"gradeCode":"GRADE_2"},{"gradeCode":"GRADE_2"}]}}');
      INSERT INTO mst_products VALUES('P','EGG_RED');
    `);
    const runner = db.createQueryRunner();
    await new WarehouseDailyCloseCapture1795658600000().up(runner);
    await db.query('UPDATE wms_close_capture_epoch SET initialized_at=$1', [
      new Date(+start - 86400000),
    ]);
    for (const [batch, type, g] of [
      ['egg', 'TEMP_PRODUCTION', 'GRADE_1'],
      ['pack', 'PACKAGING', 'GRADE_0'],
      ['med', 'PURCHASE', 'GRADE_3'],
    ]) {
      await db.query(
        "INSERT INTO inv_batches(batch_no,company_code,warehouse_code,unit,qty,source_type,source_no,grade_code_std,variety_code,product_code,egg_date) VALUES($1,'C','W','枚',0,$2,'RECEIPT',$3,'EGG_RED','P',$4)",
        [batch, type, g, day],
      );
    }
    await db.query(
      "UPDATE inv_batches SET collection_batch_ref='HOUSE-H' WHERE batch_no='egg'",
    );
    await post('egg', 360, 'TEMP_PRODUCTION_INBOUND');
    await post('egg', -90, 'FIFO_OUT');
    await post('pack', 999, 'PACKAGING_INBOUND');
    await post('med', 99, 'PURCHASE_INBOUND');
    // Deterministic test clock for the pre-install capture data; exact 20:00 goes to the following report.
    await db.query(
      `UPDATE wms_close_capture e SET recorded_at=CASE
      WHEN EXISTS(SELECT 1 FROM wms_close_capture x WHERE x.source_xid=e.source_xid AND x.movement_type='FIFO_OUT') THEN $1::timestamptz
      ELSE $2::timestamptz END`,
      [end, start],
    );
    await migration.up(runner);
    await runner.release();
    // Simulate a full covered day for the sealing test; installation on a real system uses the actual DB clock.
    await db.query('UPDATE egg_daily_epoch SET installed_at=started_at');
    api = new EggDailyService(db, { get: () => ctx } as never, { runScheduled: jest.fn() } as never);
  }, 30000);
  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
  });
  it('自动归日、动态零档、办理后的实物、排除包装/其他物料、历史封存', async () => {
    const { data } = await api.report('F', day);
    expect(data.total).toMatchObject({
      opening: 0,
      production: 360,
      out: 0,
      closing: 360,
      lifts: 2,
      age: 1,
    });
    expect(
      data.columns.find((c: { grade: string }) => c.grade === 'GRADE_2'),
    ).toMatchObject({ closing: 0, enabled: true });
    expect(data.columns).toHaveLength(4);
    const tomorrow = laoInventoryDay(new Date(+end + 1000));
    expect((await api.report('F', tomorrow)).data.total).toMatchObject({
      opening: 360,
      production: 0,
      out: 90,
      closing: 270,
      lifts: 1.5,
      age: 2,
    });
    const details = await api.details(
      'F',
      day,
      data.version,
      'GRADE_1/RED',
      'production',
    );
    expect(details.data.rows).toHaveLength(1);
    expect(details.data.rows[0]).toMatchObject({
      batch: 'egg',
      quantity: 360,
      ref: 'RECEIPT',
    });
    await db.query("UPDATE md_egg_source_changes SET approval='{}'");
    expect((await api.report('F', day)).data).toEqual(data);
  });
  it('新过账的延迟触发器与业务同事务；回滚及预留不增加实物量', async () => {
    await post('egg', -30, 'FIFO_OUT');
    await db.query(
      "INSERT INTO inv_ledger(batch_no,qty_change,change_type,ref_no,company_code,warehouse_code,unit) VALUES('egg',-80,'RESERVED','R','C','W','枚')",
    );
    await expect(
      db.transaction(async (m) => {
        await m.query("UPDATE inv_batches SET qty=0 WHERE batch_no='egg'");
        throw Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    const { data } = await api.report('F', laoInventoryDay(new Date()));
    expect(data.total).toMatchObject({ opening: 270, closing: 240, out: 30 });
    expect(data.issues).toContain(
      '1 个鸡舍缺少唯一有效的批准分级，保留已入库的实际分类',
    );
  });
  it('同源调拨可追溯，衍生出的其他商品不混入鲜蛋库存', async () => {
    await db.transaction(async (m) => {
      await m.query(
        "INSERT INTO inv_batches(batch_no,company_code,warehouse_code,unit,qty,source_type,grade_code_std,variety_code,product_code,egg_date) VALUES('transfer','C','W2','枚',12,'TRANSFER','GRADE_1','EGG_RED','P',$1),('processed','C','W2','枚',22,'TRANSFER','GRADE_1','EGG_RED','OTHER',$1)",
        [day],
      );
      await m.query(
        "INSERT INTO wms_transfer_items(target_batch_no,source_batch_no) VALUES('transfer','egg'),('processed','egg')",
      );
      await m.query(
        "INSERT INTO inv_ledger(batch_no,qty_change,change_type,ref_no,company_code,warehouse_code,unit) VALUES('transfer',12,'TRANSFER_IN','TT','C','W2','枚'),('processed',22,'TRANSFER_IN','TT2','C','W2','枚')",
      );
    });
    const { data } = await api.report('F2', laoInventoryDay(new Date()));
    expect(data.total).toMatchObject({
      production: 0,
      otherIn: 12,
      closing: 12,
    });
    expect(
      await db.query(
        "SELECT batch_no FROM egg_daily_batches WHERE batch_no='processed'",
      ),
    ).toHaveLength(0);
  });
  it('没有鸡场或仓权限时不能从 options、汇总及明细读取场内数据', async () => {
    ctx.isGlobal = false;
    expect((await api.options()).data.farms.map((f) => f.code)).toEqual(['F']);
    await expect(api.report('F2', day)).rejects.toThrow('无该鸡场');
    await expect(
      api.details('F2', day, 'old', 'GRADE_1/RED', 'closing'),
    ).rejects.toThrow('无该鸡场');
    await expect(
      api.details('F', day, 'old', 'GRADE_1/RED', 'closing'),
    ).rejects.toThrow('日报数据已更新');
    ctx.allowedWarehouseCodes = [];
    await expect(api.report('F', day)).rejects.toThrow('无该鸡场');
    ctx.isGlobal = true;
    ctx.allowedWarehouseCodes = ['W'];
  });
  it('只有部分仓权限且没有切换档案时，按该仓的生产入库鸡舍展示启用的零库存档', async () => {
    await db.query(
      "INSERT INTO wms_warehouses VALUES('C','W3','S','OPERATIONAL','EGG_FARM')",
    );
    ctx.isGlobal = false;
    try {
      const data = (await api.report('F', day)).data;
      expect(data.scope).toBe('授权仓小计');
      expect(data.columns).toContainEqual(
        expect.objectContaining({
          grade: 'GRADE_2',
          enabled: true,
          closing: 0,
        }),
      );
    } finally {
      ctx.isGlobal = true;
    }
  });
  it('无归属时提示小计，补齐仓主数据后自动计回并冻结首次确定的归属', async () => {
    await db.query(
      "INSERT INTO wms_warehouses VALUES('C','WX',NULL,'OPERATIONAL','EGG_FARM')",
    );
    await db.query(
      "INSERT INTO inv_batches(batch_no,company_code,warehouse_code,unit,qty,source_type,source_no,grade_code_std,variety_code,product_code,egg_date) VALUES('orphan','C','WX','枚',0,'TEMP_PRODUCTION','RECEIPT','GRADE_1','EGG_RED','P',$1)",
      [day],
    );
    await post('orphan', 5, 'TEMP_PRODUCTION_INBOUND', 'WX');
    const today = laoInventoryDay(new Date());
    expect((await api.report('F', today)).data.attribution.companyCount).toBeGreaterThan(0);
    await db.query(
      "UPDATE wms_warehouses SET site_code='S2' WHERE warehouse_code='WX'",
    );
    expect((await api.report('F2', today)).data.total.closing).toBe(17);
    expect((await api.report('F2', today)).data.attribution).toMatchObject({
      farmCount: 0,
      companyCount: 0,
    });
    await db.query(
      "UPDATE wms_warehouses SET site_code='S' WHERE warehouse_code='WX'",
    );
    expect((await api.report('F2', today)).data.total.closing).toBe(17);
    expect((await api.report('F', today)).data.total.closing).toBe(240);
  });
  it('数据库提交时间覆盖事务内提前取时，并为同一过账的实物和流水保留相同时间', async () => {
    const today = (await api.options()).data.today;
    const { start: cutoff } = eggDayWindow(today)!;
    const before = new Date(+cutoff - 1000);
    const runner = db.createQueryRunner();
    await runner.startTransaction();
    let id: string;
    let commit: Date;
    try {
      [{ id }] = await runner.query('SELECT pg_current_xact_id()::text AS id');
      await runner.query(
        "UPDATE inv_batches SET qty=qty-1 WHERE batch_no='egg'",
      );
      await runner.query(
        "INSERT INTO inv_ledger(batch_no,qty_change,change_type,ref_no,company_code,warehouse_code,unit) VALUES('egg',-1,'FIFO_OUT','BOUNDARY','C','W','枚')",
      );
      await runner.query('SET CONSTRAINTS egg_daily_committed IMMEDIATE');
      await runner.query(
        'UPDATE egg_daily_events SET recorded_at=$1 WHERE commit_ref=$2::xid8',
        [before, id],
      );
      expect(
        await db.query(
          'SELECT 1 FROM egg_daily_events WHERE commit_ref=$1::xid8',
          [id],
        ),
      ).toHaveLength(0);
      await runner.commitTransaction();
      [{ commit }] = await db.query(
        'SELECT pg_xact_commit_timestamp($1::xid8::xid) AS commit',
        [id],
      );
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
    const { data } = await api.report('F', today);
    const details = await api.details(
      'F',
      today,
      data.version,
      'GRADE_1/RED',
      'out',
    );
    expect(details.data.rows).toContainEqual(
      expect.objectContaining({ ref: 'BOUNDARY', quantity: 1 }),
    );
    expect(
      (
        await db.query(
          'SELECT committed_at FROM egg_daily_commits WHERE transaction_ref=$1::xid8',
          [id],
        )
      )[0].committed_at,
    ).toEqual(commit);
    expect(commit.getTime()).toBeGreaterThan(+cutoff);
  });
  it('未匹配的站点可通过实际入库鸡舍归属，已知证据冲突则不计入任一鸡场', async () => {
    await db.query(
      "INSERT INTO wms_warehouses VALUES('C','WF','LEGACY','OPERATIONAL','EGG_FARM'),('C','WC','S2','OPERATIONAL','EGG_FARM')",
    );
    for (const [batch, warehouse] of [
      ['fallback', 'WF'],
      ['conflict', 'WC'],
    ]) {
      await db.query(
        "INSERT INTO inv_batches(batch_no,company_code,warehouse_code,unit,qty,source_type,source_no,collection_batch_ref,grade_code_std,variety_code,product_code,egg_date) VALUES($1,'C',$2,'枚',0,'TEMP_PRODUCTION','RECEIPT','HOUSE-H','GRADE_1','EGG_RED','P',$3)",
        [batch, warehouse, day],
      );
      await post(batch, 1, 'TEMP_PRODUCTION_INBOUND', warehouse);
    }
    expect(
      await db.query(
        "SELECT batch_no,warehouse_code,farm_code FROM egg_daily_events WHERE kind='PHYSICAL' AND batch_no IN ('fallback','conflict') ORDER BY batch_no",
      ),
    ).toEqual([
      { batch_no: 'conflict', warehouse_code: 'WC', farm_code: null },
      { batch_no: 'fallback', warehouse_code: 'WF', farm_code: 'F' },
    ]);
  });
  it('来源档案改绑到另一鸡舍后，原鸡舍不再沿用旧分级', async () => {
    await db.query('UPDATE md_egg_source_changes SET approval=$1::jsonb', [
      JSON.stringify({ snapshot: { items: [{ gradeCode: 'GRADE_4' }] } }),
    ]);
    const today = (await api.options()).data.today;
    expect((await api.report('F', today)).data.columns).toContainEqual(
      expect.objectContaining({ grade: 'GRADE_4', enabled: true }),
    );
    await db.query(
      "UPDATE md_egg_source_profiles SET house_code='H2',farm_code='F2'; UPDATE md_egg_source_changes SET house_code='H2'",
    );
    expect(
      (await api.report('F', today)).data.columns.map(
        (c: { grade: string }) => c.grade,
      ),
    ).not.toContain('GRADE_4');
    expect((await api.report('F2', today)).data.columns).toContainEqual(
      expect.objectContaining({ grade: 'GRADE_4', enabled: true }),
    );
  });
  it('转换退回沿真实凭据接回批次，独立预留凭据不触发未归属实物异常', async () => {
    const today = (await api.options()).data.today;
    const before = (await api.report('F2', today)).data.total.closing;
    await db.transaction(async (m) => {
      await m.query(
        "INSERT INTO inv_batches(batch_no,company_code,warehouse_code,unit,qty,source_type,grade_code_std,variety_code,product_code,egg_date) VALUES('conv-ret','C','W2','枚',7,'RETURN','GRADE_1','EGG_RED','P',$1)",
        [day],
      );
      await m.query(
        "INSERT INTO production_conversion_return_receipts(batch_no,source_batch_no) VALUES('conv-ret','egg')",
      );
      await m.query(
        "INSERT INTO inv_ledger(batch_no,qty_change,change_type,ref_no,company_code,warehouse_code,unit) VALUES('conv-ret',7,'SALE_RETURN','CV1','C','W2','枚')",
      );
    });
    expect((await api.report('F2', today)).data.total.closing).toBe(before + 7);
    await db.query(
      "INSERT INTO wms_warehouses VALUES('C','WR',NULL,'OPERATIONAL','EGG_FARM')",
    );
    await db.query(
      "INSERT INTO inv_ledger(batch_no,qty_change,change_type,ref_no,company_code,warehouse_code,unit) VALUES('egg',-8,'RESERVED','RP','C','WR','枚')",
    );
    ctx.allowedWarehouseCodes = ['W', 'WR'];
    ctx.isGlobal = false;
    try {
      expect(
        (await api.report('F', today)).data.issues.join(' '),
      ).not.toContain('无唯一鸡场归属');
    } finally {
      ctx.isGlobal = true;
      ctx.allowedWarehouseCodes = ['W'];
    }
  });
  it('仓库主数据改绑后，库存流水延续原保管归属直至实际移转', async () => {
    const today = (await api.options()).data.today;
    const before = (await api.report('F2', today)).data.total.closing;
    await post('orphan', -5, 'FIFO_OUT', 'WX');
    const after = (await api.report('F2', today)).data.total.closing;
    expect(after).toBe(before - 5);
    expect(
      await db.query(
        "SELECT DISTINCT farm_code FROM egg_daily_events WHERE batch_no='orphan' ORDER BY farm_code",
      ),
    ).toEqual([{ farm_code: 'F2' }]);
  });
  it('归属诊断按 BASE + PHYSICAL 净余量和当日活动识别，忽略单独 LEDGER', async () => {
    const today = (await api.options()).data.today;
    const { start: dayStart } = eggDayWindow(today)!;
    const beforeDay = new Date(+dayStart - 86400000);
    await db.query(
      "INSERT INTO wms_warehouses VALUES('C','UX','NO-SITE','OPERATIONAL','EGG_FARM')",
    );
    await addAttributionBatch('attr-base-only', 'UX', [
      { kind: 'BASE', qty: 11, at: beforeDay },
    ]);
    await addAttributionBatch('attr-cross-day-offset', 'UX', [
      { kind: 'BASE', qty: 13, at: beforeDay },
      { kind: 'PHYSICAL', qty: -13, at: new Date(+dayStart - 1000) },
    ]);
    await addAttributionBatch('attr-same-day-zero', 'UX', [
      { kind: 'PHYSICAL', qty: 9, at: new Date(+dayStart + 1000) },
      { kind: 'PHYSICAL', qty: -9, at: new Date(+dayStart + 2000) },
    ]);
    await addAttributionBatch('attr-ledger-only', 'UX', [
      { kind: 'LEDGER', qty: 4, at: new Date(+dayStart + 3000) },
    ]);

    const { data: report } = await api.report('F', today);
    expect(report.attribution).toEqual(
      expect.objectContaining({
        farmCount: expect.any(Number),
        companyCount: expect.any(Number),
        version: expect.any(String),
      }),
    );
    const result = await api.attributionDetail(
      'F', today, report.asOf, report.attribution.version, 'company', '0',
    );
    expect(result.data.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ batch: 'attr-base-only', balance: '11' }),
        expect.objectContaining({ batch: 'attr-same-day-zero', balance: '0', activity: true }),
      ]),
    );
    expect(result.data.rows.map((row: { batch: string }) => row.batch)).not.toContain(
      'attr-cross-day-offset',
    );
    expect(result.data.rows.map((row: { batch: string }) => row.batch)).not.toContain(
      'attr-ledger-only',
    );
    expect(result.data.rows.map((row: { batch: string }) => row.batch)).not.toContain(
      'egg',
    );
  });
  it('归属诊断分开鸡场相关仓与公司其余可见仓，并对权限和版本做隔离', async () => {
    const today = (await api.options()).data.today;
    await db.query(
      "INSERT INTO wms_warehouses VALUES('C','UX2','NO-SITE-2','OPERATIONAL','EGG_FARM')",
    );
    await addAttributionBatch('attr-company-only', 'UX2', [
      { kind: 'BASE', qty: 6, at: new Date(+start - 86400000) },
    ]);
    const { data: report } = await api.report('F', today);
    const company = await api.attributionDetail(
      'F', today, report.asOf, report.attribution.version, 'company', '0',
    );
    expect(company.data.rows.map((row: { batch: string }) => row.batch)).toContain(
      'attr-company-only',
    );
    ctx.allowedWarehouseCodes = [];
    const globalEmptyScope = (await api.report('F', today)).data;
    const globalRows = await api.attributionDetail(
      'F', today, globalEmptyScope.asOf, globalEmptyScope.attribution.version, 'company', '0',
    );
    expect(globalRows.data.rows.map((row: { batch: string }) => row.batch)).toContain(
      'attr-company-only',
    );
    ctx.allowedWarehouseCodes = ['W'];

    await db.query(
      "INSERT INTO wms_warehouses VALUES('C','UX3','NO-SITE-3','OPERATIONAL','EGG_FARM')",
    );
    for (const [batch, house] of [['attr-ambiguous-f', 'H'], ['attr-ambiguous-f2', 'H2']]) {
      await db.query(
        "INSERT INTO inv_batches(batch_no,company_code,warehouse_code,unit,qty,source_type,source_no,collection_batch_ref,grade_code_std,variety_code,product_code,egg_date) VALUES($1,'C','UX3','枚',0,'TEMP_PRODUCTION','TEST','HOUSE-'||$2,'GRADE_1','EGG_RED','P',$3)",
        [batch, house, day],
      );
      await db.query(
        "INSERT INTO inv_ledger(batch_no,qty_change,change_type,ref_no,company_code,warehouse_code,unit) VALUES($1,1,'TEMP_PRODUCTION_INBOUND','TEST','C','UX3','枚')",
        [batch],
      );
    }
    await addAttributionBatch('attr-ambiguous-row', 'UX3', [
      { kind: 'BASE', qty: 3, at: new Date(+start - 86400000) },
    ]);
    const withAmbiguous = (await api.report('F', today)).data;
    const farmRows = await api.attributionDetail(
      'F', today, withAmbiguous.asOf, withAmbiguous.attribution.version, 'farm', '0',
    );
    expect(farmRows.data.rows).toContainEqual(
      expect.objectContaining({
        batch: 'attr-ambiguous-row',
        reason: 'CONFLICTING_CANDIDATES',
        candidateCount: 2,
      }),
    );

    ctx.isGlobal = false;
    ctx.allowedWarehouseCodes = ['W'];
    try {
      const scopedReport = (await api.report('F', today)).data;
      const scopedCompany = await api.attributionDetail(
        'F', today, scopedReport.asOf, scopedReport.attribution.version, 'company', '0',
      );
      expect(scopedCompany.data.rows.map((row: { batch: string }) => row.batch)).not.toContain(
        'attr-company-only',
      );
      await expect(
        api.attributionDetail('F2', today, scopedReport.asOf, scopedReport.attribution.version, 'company', '0'),
      ).rejects.toThrow('无该鸡场');
    } finally {
      ctx.isGlobal = true;
      ctx.allowedWarehouseCodes = ['W'];
    }
    await expect(
      api.attributionDetail('F', today, report.asOf, '0'.repeat(64), 'company', '0'),
    ).rejects.toThrow('日报数据已更新');
    await expect(
      api.attributionDetail('F', today, new Date(+new Date(report.asOf) - 1000).toISOString(), report.attribution.version, 'company', '0'),
    ).rejects.toThrow('日报数据已更新');
  });
  it('读取旧封存日报时保留原数值并动态附加当前归属诊断', async () => {
    const window = eggDayWindow(day)!;
    const base = (await api.report('F', day)).data;
    const farms = await (api as unknown as {
      farms: (manager: DataSource['manager']) => Promise<Array<{
        code: string; company: string; warehouses: string[]; complete: boolean;
      }>>;
    }).farms(db.manager);
    const farm = farms.find((item) => item.code === 'F')!;
    const scopeKey = createHash('sha256')
      .update(JSON.stringify([farm.company, farm.complete, farm.warehouses]))
      .digest('hex');
    const oldSaved = {
      ...base,
      total: { ...base.total, closing: 777 },
      attribution: undefined,
      issues: (base.issues ?? []).filter((issue: string) => !issue.includes('尚无唯一鸡场归属')),
    };
    await db.query(
      'INSERT INTO egg_daily_sealed(farm_code,business_date,scope_key,report) VALUES($1,$2,$3,$4::jsonb) ON CONFLICT(farm_code,business_date,scope_key) DO UPDATE SET report=EXCLUDED.report',
      ['F', day, scopeKey, JSON.stringify(oldSaved)],
    );
    await db.query(
      "INSERT INTO wms_warehouses VALUES('C','U-SEALED','NO-SEALED-SITE','OPERATIONAL','EGG_FARM')",
    );
    await addAttributionBatch('attr-after-seal', 'U-SEALED', [
      { kind: 'BASE', qty: 8, at: new Date(+window.start - 1000) },
    ]);
    await db.query(
      "UPDATE inv_batches SET collection_batch_ref='HOUSE-H' WHERE batch_no='attr-after-seal'",
    );
    await db.query(
      "INSERT INTO inv_ledger(batch_no,qty_change,change_type,ref_no,company_code,warehouse_code,unit) VALUES('attr-after-seal',1,'TEMP_PRODUCTION_INBOUND','TEST','C','U-SEALED','枚')",
    );
    const reread = (await api.report('F', day)).data;
    expect(reread.total.closing).toBe(777);
    expect(reread.attribution.farmCount).toBeGreaterThan(0);
    expect(reread.issues).toEqual(oldSaved.issues);
  });
  it('待核明细只读取得尚未缓存的提交时间，避免把当日实物变动算入期初', async () => {
    const today = (await api.options()).data.today;
    const window = eggDayWindow(today)!;
    await db.query(
      "INSERT INTO wms_warehouses VALUES('C','U-COMMIT','NO-COMMIT-SITE','OPERATIONAL','EGG_FARM')",
    );
    await addAttributionBatch('attr-uncached-commit', 'U-COMMIT', []);
    const transaction = await db.transaction(async (m) => {
      const [{ ref }] = await m.query('SELECT pg_current_xact_id()::text AS ref');
      await m.query('INSERT INTO egg_daily_commits(transaction_ref) VALUES($1::xid8)', [ref]);
      await m.query(
        `INSERT INTO egg_daily_events(batch_no,recorded_at,transaction_ref,kind,movement,quantity,reference,
          company_code,warehouse_code,farm_code,unit,commit_ref)
         VALUES('attr-uncached-commit',$1,$2::text,'PHYSICAL','',4,'','C','U-COMMIT',NULL,'枚',$2::text::xid8)`,
        [new Date(+window.start - 1000), ref],
      );
      return ref;
    });
    const report = (await api.report('F', today)).data;
    await db.query('UPDATE egg_daily_commits SET committed_at=NULL WHERE transaction_ref=$1::xid8', [transaction]);
    const detail = await api.attributionDetail(
      'F', today, report.asOf, report.attribution.version, 'company', '0',
    );
    expect(detail.data.rows).toContainEqual(expect.objectContaining({
      batch: 'attr-uncached-commit', opening: '0', change: '4', activity: true,
    }));
    const [stored] = await db.query('SELECT committed_at FROM egg_daily_commits WHERE transaction_ref=$1::xid8', [transaction]);
    expect(stored.committed_at).toBeNull();
  });
  it('迁移 down 仅删除派生报表；up 从原流水重建', async () => {
    const runner = db.createQueryRunner();
    await migration.down(runner);
    await migration.up(runner);
    await runner.release();
    expect((await api.report('F', day)).data.total.closing).toBe(360);
  });
  it('仅从 12 月 4 日日报起移除已归零的 19 笔归属证据，保留库存流水、其他冲突和已封存数据', async () => {
    const farm = 'LPH_MENGSAI';
    const company = 'COMP-LAO-AGRI';
    const warehouse = 'LPH_MS_EGG_FARM';
    const affected = '2026-12-04';
    const edge = eggDayWindow(affected)!.start;
    const previousDate = '2026-12-03';
    const before = new Date(+edge - 5 * 60000);
    const sources = EGG_TEST_CASE.batches.filter((batch) =>
      batch.companyCode === company && batch.warehouseCode === warehouse && batch.inboundLedgerId !== null);
    expect(sources).toHaveLength(19);
    await db.query(`
      INSERT INTO brd_farms VALUES('LPH_MENGSAI','COMP-LAO-AGRI','SITE-MS','孟赛','ACTIVE'),
        ('FARM-CS','COMP-LAO-AGRI','SITE-CS','测试场','ACTIVE');
      INSERT INTO brd_houses VALUES('CSJS-001','FARM-CS','ACTIVE');
      INSERT INTO wms_warehouses VALUES('COMP-LAO-AGRI','LPH_MS_EGG_FARM','SITE-MS','OPERATIONAL','EGG_FARM');
    `);
    await db.transaction(async (m) => {
      for (const batch of sources) {
        const ref = `IN-${batch.batchNo}`;
        await m.query(
          `INSERT INTO inv_batches(batch_no,company_code,warehouse_code,unit,qty,source_type,source_no,collection_batch_ref,grade_code_std,variety_code,product_code,egg_date)
           VALUES($1,$2,$3,'枚',0,'TEMP_PRODUCTION',$4,'HOUSE-CSJS-001','GRADE_1','EGG_RED','P',$5)`,
          [batch.batchNo, company, warehouse, ref, batch.eggDate],
        );
        await m.query(
          `INSERT INTO inv_ledger(id,batch_no,change_type,qty_change,ref_no,company_code,warehouse_code,unit)
           OVERRIDING SYSTEM VALUE VALUES($1,$2,'TEMP_PRODUCTION_INBOUND',5,$3,$4,$5,'枚')`,
          [batch.inboundLedgerId, batch.batchNo, ref, company, warehouse],
        );
        if (batch.quantity > 0) {
          await m.query('INSERT INTO wms_egg_test_case_debits VALUES($1,$2,$3,$4)', [batch.batchNo, company, warehouse, before]);
        }
      }
    });
    const tested = sources[0].batchNo;
    await db.query(
      `INSERT INTO egg_daily_batches(batch_no,company_code,warehouse_code,farm_code,grade,shell,egg_date,unit,production_ref)
       VALUES('legitimate-ms',$2,$3,NULL,'GRADE_1','RED','2026-12-03','枚','CURRENT'),
         ($1,$2,$3,NULL,'GRADE_1','RED','2026-12-03','枚','LEGACY') ON CONFLICT DO NOTHING`,
      [tested, company, warehouse],
    );
    await db.query(
      `INSERT INTO egg_daily_events(batch_no,recorded_at,transaction_ref,kind,movement,quantity,reference,company_code,warehouse_code,farm_code,unit)
       VALUES('legitimate-ms',$2,'LEGITIMATE','BASE','',13,'',$3,$4,NULL,'枚'),
         ($1,$2,'OLD-IN','PHYSICAL','',5,'',$3,$4,NULL,'枚'),($1,$2,'OLD-OUT','PHYSICAL','',-5,'',$3,$4,NULL,'枚')`,
      [tested, before, company, warehouse],
    );
    const batchNos = sources.map((batch) => batch.batchNo);
    const captureRows = () => db.query(
      'SELECT * FROM egg_daily_events WHERE batch_no=ANY($1::text[]) ORDER BY id',
      [batchNos],
    );
    const ledgerRows = () => db.query(
      'SELECT * FROM inv_ledger WHERE batch_no=ANY($1::text[]) ORDER BY id',
      [batchNos],
    );
    const captured = await captureRows();
    const ledger = await ledgerRows();
    expect(ledger).toHaveLength(19);
    const beforeReport = (await api.report(farm, previousDate)).data;
    expect(beforeReport.attribution.farmCount).toBe(2);
    let result = (await api.report(farm, affected)).data;
    expect(result.attribution).toMatchObject({ farmCount: 0, companyCount: 0 });
    expect(result.total).toMatchObject({ opening: 13, closing: 13 });
    expect((await api.details(farm, affected, result.version, 'GRADE_1/RED', 'closing')).data.rows)
      .toEqual([expect.objectContaining({ batch: 'legitimate-ms', quantity: 13 })]);
    expect(await db.query('SELECT farm_code FROM egg_daily_farm_warehouses WHERE warehouse_code=$1', [warehouse])).toEqual([]);

    const previousScope = { ...ctx };
    Object.assign(ctx, { isGlobal: false, allowedCompanyCodes: [company], allowedWarehouseCodes: [warehouse], allowedBreedingFarmCodes: [farm] });
    try {
      expect((await api.options()).data.farms.map((item) => item.code)).toEqual([farm]);
      expect((await api.report(farm, affected)).data.total.closing).toBe(13);
      await expect(api.report('FARM-CS', affected)).rejects.toThrow('无该鸡场');
      ctx.allowedBreedingFarmCodes = ['FARM-CS'];
      expect((await api.options()).data.farms).toEqual([]);
      await expect(api.report(farm, affected)).rejects.toThrow('无该鸡场');
    } finally {
      Object.assign(ctx, previousScope);
    }

    const priorScope = createHash('sha256').update(JSON.stringify([company, true, []])).digest('hex');
    const [{ now }] = await db.query('SELECT clock_timestamp() AS now');
    const closedWindow = {
      start: edge,
      end: new Date(Math.min(+eggDayWindow(affected)!.end, +now - 1000)),
    };
    const sealed = { ...result, closed: true, total: { ...result.total, closing: 7 }, attribution: undefined };
    await db.query('INSERT INTO egg_daily_sealed VALUES($1,$2,$3,$4::jsonb)', [farm, affected, priorScope, JSON.stringify(sealed)]);
    const closed = await (api as unknown as {
      readWithCustody: (code: string, date: string, window: typeof closedWindow) => Promise<{ data: { total: { closing: number } } }>;
    }).readWithCustody(farm, affected, closedWindow);
    expect(closed.data.total.closing).toBe(7);
    await db.query('DELETE FROM egg_daily_sealed WHERE farm_code=$1 AND business_date=$2 AND scope_key=$3', [farm, affected, priorScope]);

    // An unexpected nonzero availability makes the entire correction fail closed.
    await db.query('UPDATE inv_batches SET qty_available=1 WHERE batch_no=$1', [tested]);
    expect((await api.report(farm, affected)).data.attribution.farmCount).toBe(1);
    await db.query('UPDATE inv_batches SET qty_available=0 WHERE batch_no=$1', [tested]);
    // Another independent candidate is still surfaced, even after the approved evidence is removed.
    await db.query(
      "INSERT INTO production_cutover_scopes VALUES($1,$2,'CSJS-001','ACTIVE','2026-12-04')",
      [company, warehouse],
    );
    result = (await api.report(farm, affected)).data;
    const pending = await api.attributionDetail(farm, affected, result.asOf, result.attribution.version, 'farm');
    expect(pending.data.rows).toEqual([expect.objectContaining({ batch: 'legitimate-ms', candidateCount: 2 })]);
    expect(await captureRows()).toEqual(captured);
    expect(await ledgerRows()).toEqual(ledger);
  });
});
