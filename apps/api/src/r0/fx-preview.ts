import { ensure } from './core';
import { fixed } from './trade-store';
import { lockAmount, quoteTime, settle, type Quote } from './fx-rates';

type VisibleRate = Quote & { code: string; stage: string; precision: string; unitId: string };

// Use the server's freshly authorized rates. A stale screen must be refreshed
// before any newly approved price can be substituted for a displayed one.
export function previewRates(
  rows: VisibleRate[], company: string, currency: string, digits: number,
  unit: { id: string; data: Record<string, string> }, input: Record<string, unknown>,
) {
  const fromDigits = Number(unit.data.digits);
  const raw = fixed(input.principal, fromDigits);
  const part = fixed(input.firstAmount, fromDigits);
  ensure(part < raw, '首次收付须小于原币总额');
  const active = rows.filter((r) => r.stage === 'ACTIVE' && r.unitId === unit.id);
  const at = [input.initialAt, input.firstAt, input.markAt, input.lastAt].map(quoteTime);
  ensure(at[0] <= at[1] && at[1] < at[2] && at[2] < at[3], '请按交易、首次收付、期末和尾款时刻依次试算');
  const prices = input.prices;
  ensure(Array.isArray(prices) && prices.length === 4, '请核对报价版本');
  const stages = ['交易', '收付', '期末', '收付'].map((use, i) => {
    const expected = prices[i];
    ensure(expected && typeof expected === 'object', '缺少已核准的直接报价');
    const result = lockAmount(active,
      { company, currency, fromCurrency: unit.data.currency, use }, at[i],
      [raw, part, raw - part, raw - part][i], fromDigits, digits, expected);
    const row = active.find((r) => r.id === result.id);
    ensure(row && row.precision === String(fromDigits), '原币精度与核准报价不符');
    return { ...result, code: row.code };
  });
  const [initial, first, end, last] = stages;
  function amounts(side: 'AR' | 'AP') {
    const a = settle(side, raw, initial.local, 0n, part, first.local);
    const mark = (end.local - a.carrying) * (side === 'AR' ? 1n : -1n);
    const b = settle(side, raw, initial.local, part, a.remaining, last.local);
    return { first: String(a.gain), mark: String(mark), reverse: String(-mark), last: String(b.gain),
      realized: String(a.gain + b.gain), remaining: String(b.remaining), carrying: String(b.carrying) };
  }
  return {
    currency, digits, fromDigits, foreign: unit.data.currency,
    stages: stages.map((s) => ({ ...s, raw: String(s.raw), local: String(s.local) })),
    paid: String(first.local + last.local), receivable: amounts('AR'), payable: amounts('AP'),
  };
}
