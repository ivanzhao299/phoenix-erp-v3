import {
  buildEggDay,
  EggDayFact,
  eggDayWindow,
  laoInventoryDay,
} from './egg-daily-report';

const day = '2026-11-30';
const fact = (override: Partial<EggDayFact>): EggDayFact => ({
  grade: 'GRADE_1',
  shell: 'RED',
  unit: '枚',
  batch: 'b',
  warehouse: 'w',
  eggDate: day,
  opening: '0',
  physical: '0',
  transaction: 'tx',
  at: '2026-11-30T06:00:00Z',
  movements: [],
  ...override,
});
describe('鸡蛋日报业务口径', () => {
  it('按万象 20:00 半开区间归日，跨月、跨年和非法日期', () => {
    expect(laoInventoryDay(new Date('2026-12-31T12:59:59.999Z'))).toBe(
      '2026-12-31',
    );
    expect(laoInventoryDay(new Date('2026-12-31T13:00:00Z'))).toBe(
      '2027-01-01',
    );
    expect(eggDayWindow('2026-12-01')?.start.toISOString()).toBe(
      '2026-11-30T13:00:00.000Z',
    );
    expect(eggDayWindow('2026-02-30')).toBeNull();
  });
  it.each([
    [
      [540, 540, 540, 1080, 0, 0, 180, 3240, 720],
      [10440, 103500, 107100, 5580, 180, 0, 0, 2520, 1620],
      [3600, 103680, 107640, 6480, 0, 0, 180, 4860, 1980],
      6840,
      9360,
      52,
    ],
    [
      [
        360, 180, 32010, 5580, 31590, 2520, 4920, 60660, 26100, 91800, 6840,
        59760, 0, 0,
      ],
      [
        2070, 900, 19080, 3960, 44190, 4500, 27840, 18180, 12060, 20880, 2340,
        6120, 1170, 1800,
      ],
      [
        0, 0, 34920, 5580, 37440, 2520, 3600, 27360, 18000, 54000, 0, 53280,
        900, 1620,
      ],
      322320,
      248190,
      1378.83,
    ],
  ] as const)(
    '逐列重算现场样表并折提',
    (before, receipts, dispatches, opening, closing, lifts) => {
      const facts = before.map((v, i) =>
        fact({
          batch: 'B' + i,
          grade: 'test' + i,
          opening: String(v),
          physical: String(receipts[i] - dispatches[i]),
          movements: [
            { type: 'TEMP_PRODUCTION_INBOUND', qty: receipts[i], ref: 'P' },
            { type: 'FIFO_OUT', qty: -dispatches[i], ref: 'S' },
          ],
        }),
      );
      const r = buildEggDay(day, [], facts);
      expect(r.total).toMatchObject({ opening, closing, lifts });
      expect(r.issues).toEqual([]);
    },
  );
  it('场内调拨只展示抵消额；仅可见一端时保留对外收发', () => {
    const from = fact({
      opening: '100',
      physical: '-60',
      movements: [{ type: 'TRANSFER_OUT', qty: -60, ref: 'T' }],
    });
    const to = fact({
      batch: 'target',
      warehouse: 'other',
      physical: '60',
      movements: [{ type: 'TRANSFER_IN', qty: 60, ref: 'T' }],
    });
    expect(buildEggDay(day, [], [from, to]).total).toMatchObject({
      opening: 100,
      internal: 60,
      otherIn: 0,
      out: 0,
      closing: 100,
    });
    expect(buildEggDay(day, [], [from]).total).toMatchObject({
      out: 60,
      internal: 0,
      closing: 40,
    });
  });
  it('缺蛋日、非枚批次和未知业务类型给出核算提示', () => {
    const result = buildEggDay(
      day,
      [],
      [
        fact({ unit: '箱', opening: '5' }),
        fact({
          eggDate: null,
          physical: '3',
          movements: [{ type: 'NEW_TYPE', qty: 3, ref: 'X' }],
        }),
      ],
    );
    expect(result.total).toMatchObject({
      age: null,
      closing: 3,
      adjustment: 3,
    });
    expect(result.issues).toHaveLength(3);
  });
  it('次日冲销单独计入调整，保留原日生产入库和脏蛋单列', () => {
    const report = buildEggDay(
      day,
      [],
      [
        fact({
          grade: 'DIRTY',
          opening: '200',
          physical: '-20',
          movements: [
            { type: 'TEMP_PRODUCTION_REVERSAL', qty: -20, ref: 'REV-1' },
          ],
        }),
      ],
    );
    expect(report.total).toMatchObject({
      opening: 200,
      production: 0,
      out: 0,
      adjustment: -20,
      closing: 180,
      lifts: 1,
    });
    expect(report.columns.find((c) => c.grade === 'DIRTY')).toMatchObject({
      shell: 'ALL',
      closing: 180,
    });
    expect(report.issues).toEqual([]);
  });
  it('测试库存专项更正计入更正调整并保留原始流水数量', () => {
    const report = buildEggDay(day, [], [fact({
      opening: '20',
      physical: '-20',
      movements: [{ type: 'TEST_INVENTORY_CORRECTION', qty: -20, ref: 'TEST-CLEANUP' }],
    })]);
    expect(report.total).toMatchObject({
      opening: 20,
      production: 0,
      otherIn: 0,
      out: 0,
      adjustment: -20,
      closing: 0,
    });
    expect(report.issues).toEqual([]);
  });
});
