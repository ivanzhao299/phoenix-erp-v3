import { DataSource } from 'typeorm';
import { EggInventoryDaily1796130000000 } from '../../database/migrations/1796130000000-EggInventoryDaily';
import { WarehouseDailyCloseCapture1795658600000 } from '../../database/migrations/1795658600000-WarehouseDailyCloseCapture';
import { OrgOwnershipService } from '../org/services/org-ownership.service';
import { SkuAvailabilityService } from '../product-master/services/sku-availability.service';
import { EggInventoryService } from '../sales-v2/services/egg-inventory.service';
import { installProductionInboundFixture } from '../sales-v2/services/production-inbound.pg-fixture';
import { ProductionInboundService } from '../sales-v2/services/production-inbound.service';
import { laoInventoryDay } from './egg-daily-report';
import { EggDailyService } from './egg-daily.service';

const run = process.env.EGG_DAILY_POSTING_PORT ? describe : describe.skip;
run('日产蛋生产入库 → 库存日报', () => {
  let db: DataSource;
  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
  });
  it('成功过账才有日报库存，同一单据重试不新增库存', async () => {
    db = await new DataSource({
      type: 'postgres',
      host: '127.0.0.1',
      port: Number(process.env.EGG_DAILY_POSTING_PORT),
      username: 'postgres',
      database: 'egg_daily_posting_fixture',
      installExtensions: false,
    }).initialize();
    // Fixture installation requires an empty, disposable database.
    expect(
      (
        await db.query("SELECT to_regclass('public.inv_batches') AS existing")
      )[0].existing,
    ).toBeNull();
    await installProductionInboundFixture(db, [
      'GRADE_0',
      'GRADE_1',
      'GRADE_2',
      'GRADE_3',
      'GRADE_4',
      'GRADE_5',
      'DIRTY',
      'BROKEN',
    ]);
    // The production inbound fixture intentionally omits the later sales, transfer and report columns.
    await db.query(`
      ALTER TABLE brd_farms ADD COLUMN IF NOT EXISTS farm_name text;
      UPDATE brd_farms SET farm_name=farm_code;
      ALTER TABLE production_batch_qualifications ADD COLUMN IF NOT EXISTS processing_stage text;
      CREATE TABLE IF NOT EXISTS production_batch_raw_roots(batch_no text);
      CREATE TABLE IF NOT EXISTS wms_stocktake(stocktake_no text);
      CREATE TABLE IF NOT EXISTS production_conversion_return_receipts(batch_no text,source_batch_no text);
      CREATE TABLE IF NOT EXISTS wms_transfer_items(target_batch_no text,damaged_batch_no text,source_batch_no text);
      CREATE TABLE IF NOT EXISTS wms_defect_dispositions(target_batch_no text,batch_no text);
      CREATE TABLE IF NOT EXISTS store_sale_allocations(id bigint,batch_no text,sale_id bigint,returned_qty numeric);
      CREATE TABLE IF NOT EXISTS sal_store_sales(id bigint,sale_no text);
      CREATE TABLE IF NOT EXISTS sal_return_items(id bigint,return_order_id bigint,sales_order_item_id bigint);
      CREATE TABLE IF NOT EXISTS sal_return_orders(id bigint,return_no text);
      CREATE TABLE IF NOT EXISTS sal_order_item_batch_allocations(batch_no text,sales_order_item_id bigint,outbound_qty numeric);
      CREATE TABLE IF NOT EXISTS md_egg_source_changes(new_profile_code text,company_code text,house_code text,state text,approval jsonb);
      CREATE TABLE wms_egg_test_case_debits(batch_no text PRIMARY KEY, company_code text, warehouse_code text, recorded_at timestamptz);
    `);
    const runner = db.createQueryRunner();
    try {
      await new WarehouseDailyCloseCapture1795658600000().up(runner);
      await runner.startTransaction();
      await new EggInventoryDaily1796130000000().up(runner);
      await runner.commitTransaction();
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
    const cls = {
      get: (key: string) =>
        key === 'dataScope' ? { isGlobal: true } : { username: 'fixture' },
    };
    const api = new EggDailyService(db, cls as never, { runScheduled: jest.fn() } as never);
    const inbound = new ProductionInboundService(
      db,
      cls as never,
      new EggInventoryService(db, cls as never),
      { resolveMode: async () => 'TEMP_PRODUCTION_INBOUND' } as never,
      new OrgOwnershipService(db.manager),
      new SkuAvailabilityService(db),
    );
    const day = laoInventoryDay(new Date());
    const report = async () => (await api.report('FARM-A', day)).data;
    expect((await report()).total.closing).toBe(0);
    const receipt = {
      houseCode: 'HOUSE-A',
      warehouseCode: 'WH-A',
      locationCode: 'LOC-A',
      eggDate: '2026-10-17',
      items: [
        { grade: 'GRADE_1', qty: 11 },
        { grade: 'GRADE_1', qty: 22 },
      ],
    };
    const first = await inbound.recordProductionInbound(receipt);
    expect(first.totalInbound).toBe(33);
    expect((await inbound.recordProductionInbound(receipt)).idempotent).toBe(
      true,
    );
    const result = await report();
    expect(result.total).toMatchObject({
      opening: 0,
      production: 33,
      closing: 33,
    });
    expect(result.columns).toContainEqual(
      expect.objectContaining({ grade: 'GRADE_1', shell: 'RED', closing: 33 }),
    );
    const details = await api.details(
      'FARM-A',
      day,
      result.version,
      'GRADE_1/RED',
      'production',
    );
    expect(details.data.rows).toEqual([
      expect.objectContaining({
        batch: first.batches[0].batchNo,
        quantity: 33,
      }),
    ]);
    expect((await api.report('FARM-B', day)).data.total.closing).toBe(0);
  }, 45000);
});
