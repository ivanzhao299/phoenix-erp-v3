import { DataSource } from 'typeorm';
import { WarehouseDailyCloseCapture1795658600000 } from '../../database/migrations/1795658600000-WarehouseDailyCloseCapture';
import { EggInventoryDaily1796130000000 } from '../../database/migrations/1796130000000-EggInventoryDaily';
import { EggDailyService } from './egg-daily.service';
import { eggDayWindow, laoInventoryDay } from './egg-daily-report';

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
        variety_code text,product_code text,sku_code text,material_code text,egg_date date);
      CREATE TABLE inv_ledger(id bigint generated always as identity,batch_no text,change_type text,qty_change numeric,ref_no text,
        company_code text,warehouse_code text,unit text,log_date date);
      CREATE TABLE wms_stocktake(stocktake_no text);
      CREATE TABLE production_batch_roots(batch_no text,root_batch_no text);
      CREATE TABLE production_batch_raw_roots(batch_no text);
      CREATE TABLE production_batch_qualifications(batch_no text,processing_stage text);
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
    api = new EggDailyService(db, { get: () => ctx } as never);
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
    expect((await api.report('F', today)).data.issues.join(' ')).toContain(
      '无唯一鸡场归属',
    );
    await db.query(
      "UPDATE wms_warehouses SET site_code='S2' WHERE warehouse_code='WX'",
    );
    expect((await api.report('F2', today)).data.total.closing).toBe(17);
    await db.query(
      "UPDATE wms_warehouses SET site_code='S' WHERE warehouse_code='WX'",
    );
    expect((await api.report('F2', today)).data.total.closing).toBe(17);
    expect((await api.report('F', today)).data.total.closing).toBe(240);
  });
  it('迁移 down 仅删除派生报表；up 从原流水重建', async () => {
    const runner = db.createQueryRunner();
    await migration.down(runner);
    await migration.up(runner);
    await runner.release();
    expect((await api.report('F', day)).data.total.closing).toBe(360);
  });
});
