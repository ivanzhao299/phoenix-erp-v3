import { validateEggTestCaseBatch } from './egg-test-case-correction';
import { EGG_TEST_CASE, EGG_TEST_CASE_LEGACY_LEDGER } from './egg-test-case-manifest';

type CaseBatch = Parameters<typeof validateEggTestCaseBatch>[1];
type Ledger = Parameters<typeof validateEggTestCaseBatch>[2][number];

const target = (suffix: string) => EGG_TEST_CASE.batches.find(row => row.batchNo.endsWith(suffix))!;

const batch = (row: ReturnType<typeof target>, source: string | null): CaseBatch => ({
  batch_no: row.batchNo, company_code: row.companyCode, warehouse_code: row.warehouseCode,
  egg_date: row.eggDate, house: 'HOUSE-' + row.houseCode, profile_house: null,
  source_type: 'TEMP_PRODUCTION', source_no: source, status: row.status,
  qty: String(row.quantity), qty_available: String(row.available), unit: null, unit_cost: null,
  material_code: null, sku_code: null, quality_grade: null, location_code: null, store_code: null,
  expire_date: null, writable: true, no_recognized_flock: true,
});

const entry = (row: CaseBatch, props: Partial<Ledger>): Ledger => ({
  id: '1', batch_no: row.batch_no, company_code: row.company_code, warehouse_code: row.warehouse_code,
  change_type: 'TEMP_PRODUCTION_INBOUND', qty_change: '100', business_type: null, cost_change: null,
  ref_no: row.source_no ?? 'legacy-receipt', operator: 'fixture', fact_digest: 'fixture', ...props,
});

const outsideWarehouse = (row: CaseBatch, changeType: string) =>
  EGG_TEST_CASE_LEGACY_LEDGER[row.batch_no]!.outsideWarehouse!.map(([id, fact_digest]) => entry(row, {
    id, fact_digest, change_type: changeType, warehouse_code: 'legacy-other-warehouse', qty_change: '-5',
  }));

describe('egg test case historical ledger reconciliation', () => {
  it('verifies a zero balance with the exact original and reversal when the legacy source is missing', () => {
    const row = target('20261008-00001');
    const snapshot = batch(row, null);
    const { inbound, reversal } = EGG_TEST_CASE_LEGACY_LEDGER[row.batchNo]!.withoutSource!;
    const receipt = entry(snapshot, { id: inbound[0], fact_digest: inbound[1] });
    const reverse = entry(snapshot, {
      id: reversal[0], fact_digest: reversal[1], change_type: 'TEMP_PRODUCTION_REVERSAL', qty_change: '-100',
    });
    const history = [receipt, ...outsideWarehouse(snapshot, 'FARM_IN'), reverse];

    expect(validateEggTestCaseBatch(row, { ...snapshot, writable: false }, history)).toBe(0);
    expect(() => validateEggTestCaseBatch(row, { ...snapshot, qty: '1' }, history)).toThrow('EGG_TEST_CASE_BATCH_IDENTITY');
    expect(() => validateEggTestCaseBatch(row, snapshot, [
      ...history.slice(0, -1), { ...reverse, fact_digest: 'changed' },
    ])).toThrow('EGG_TEST_CASE_LEGACY_REVERSAL');
  });

  it('reconciles physical stock separately from the exact historical expiry entry', () => {
    const row = target('20261008-00005');
    const snapshot = batch(row, 'temporary-intake');
    const receipt = entry(snapshot, { id: '11', qty_change: '5' });
    const [expiry] = outsideWarehouse(snapshot, 'EXPIRE_WRITEOFF');

    expect(validateEggTestCaseBatch(row, snapshot, [receipt, expiry])).toBe(5000);
    expect(() => validateEggTestCaseBatch(row, snapshot, [receipt])).toThrow('EGG_TEST_CASE_LEGACY_LEDGER_SCOPE');
    expect(() => validateEggTestCaseBatch(row, snapshot, [receipt, { ...expiry, fact_digest: 'changed' }]))
      .toThrow('EGG_TEST_CASE_LEGACY_LEDGER_SCOPE');
    expect(() => validateEggTestCaseBatch(row, snapshot, [receipt, { ...expiry, warehouse_code: snapshot.warehouse_code }]))
      .toThrow('EGG_TEST_CASE_LEGACY_LEDGER_SCOPE');
    expect(() => validateEggTestCaseBatch(row, { ...snapshot, no_recognized_flock: false }, [receipt, expiry]))
      .toThrow('EGG_TEST_CASE_STOCK_ADMISSION');
  });
});
