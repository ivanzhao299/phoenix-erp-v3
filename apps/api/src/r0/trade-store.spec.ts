import { outgoingCost, Business, Lot } from './trade-store';
import { reversalLines, outstanding, spendable, bankRef, needsMark } from './trade-rules';
import { Doc } from './operations-store';
import { allocation, fixed, grams, statement, Fact } from './trade-store';

describe('经营子账精度与分批核销', () => {
  it('不允许超额、负数、空值、浮点输入及超精度', () => {
    for (const invalid of ['-1', '0', '1e2', '0.001', 'NaN', '', 0.1, undefined]) {
      expect(() => fixed(invalid, 2)).toThrow();
    }
    expect(() => allocation(1n, 7, 5, 3)).toThrow();
    expect(() => grams('1.0011')).toThrow();
    expect(grams('0.001')).toBe(1);
    expect(fixed('999999999999.999999', 6)).toBe(999999999999999999n);
    expect(fixed('0', 0, true)).toBe(0n);
  });
  it('零小数与极小金额分批核销，逆向沿用原分段，最终无尾差', () => {
    for (const value of [0n, 1n, 5n, 100n, 99999999999999999999n]) {
      for (const qty of [1, 2, 3, 98, 1000]) {
        const parts = Array.from({ length: qty }, (_, i) => allocation(value, qty, i, 1));
        expect(parts.reduce((sum, v) => sum + v, 0n)).toBe(value);
        expect(parts.reverse().reduce((sum, v) => sum - v, value)).toBe(0n);
      }
    }
    expect(allocation(240n, 98, 0, 60)).toBe(147n);
    expect(allocation(240n, 98, 60, 38)).toBe(93n);
  });
  it('资产、负债和经营结果复算守恒，退款不混入负应收', () => {
    const facts = [
      ['CASH', 'OPEN', '20000'],
      ['STOCK', 'AP', '10000'],
      ['AP', 'CASH', '4000'],
      ['AR', 'SALES', '12000'],
      ['COGS', 'STOCK', '147'],
      ['CASH', 'AR', '8000'],
      ['SALES', 'AR', '4000'],
      ['SALES', 'DUE_OUT', '2000'],
      ['STOCK', 'COGS', '74'],
    ].map(([debit, credit, amount]) => ({ debit, credit, amount }) as Fact);
    const s = statement(facts);
    expect([s.AR, s.DUE_OUT, s.CASH]).toEqual(['0', '2000', '24000']);
    expect(BigInt(s.CASH) + BigInt(s.inventory) - BigInt(s.AP) - BigInt(s.DUE_OUT)).toBe(
      BigInt(s.OPEN) + BigInt(s.gross),
    );
  });
});

describe('共用交易边界', () => {
  it('原批次交接与成本凭证不同，期初价值仅取一次', async () => {
    const lot = { id: 'eggs', doc: 'receive', valuationDoc: 'cost', amount: '240' } as Lot;
    const t = {
      x: { db: { query: async () => [{ qty: '98' }] } },
      facts: [{ doc: 'cost', lot: 'eggs', debit: 'STOCK', credit: 'CROP', amount: '240' }],
    } as unknown as Business;
    expect(await outgoingCost(t, lot, 60)).toBe(147n);
  });
  it('冲销保持来源维度，拒绝缺行，收付按债项及账户核算', () => {
    const row = {
      doc: 'pay',
      version: 2,
      line: 1,
      debit: 'AP',
      credit: 'CASH',
      amount: '40',
      account: 'A',
      party: 'S',
      debt: 'p',
    } as Fact;
    expect(reversalLines([row], 'pay', 2)[0]).toMatchObject({
      debit: 'CASH',
      credit: 'AP',
      amount: '40',
      account: 'A',
      party: 'S',
      debt: 'p',
    });
    expect(() => reversalLines([{ ...row, line: 2 }], 'pay', 2)).toThrow();
    const t = {
      facts: [
        row,
        { debit: 'STOCK', credit: 'AP', amount: '100', debt: 'p' },
        { debit: 'CASH', credit: 'OPEN', amount: '75', account: 'A' },
      ],
      docs: [
        {
          id: 'reservation',
          kind: 't.payment',
          stage: 'APPROVED',
          data: { trade: { account: 'A', out: '1', amount: '15', external: 'AB123' } },
        },
      ],
      by: () => [],
      x: { b: { external: 'ab123' } },
    } as unknown as Business;
    expect(spendable(t, 'A')).toBe(20n);
    expect(outstanding(t, { kind: 't.receipt', id: 'p' } as Doc)).toBe(60n);
    expect(() => bankRef(t)).toThrow(/已使用/);
  });
  it('外币未结清债项须先重估', () => {
    const debt = {
      id: 'debt',
      stage: 'POSTED',
      data: { day: '2026-10-02', trade: { foreign: '1', amount: '7' } },
    };
    const t = {
      docs: [],
      by: (k: string) => (k === 'fxDebt' ? [debt] : []),
      x: { c: { items: [] } },
    } as unknown as Business;
    expect(needsMark(t, '2026-10')).toEqual([debt]);
    expect(needsMark(t, '2026-09')).toEqual([]);
  });
});
