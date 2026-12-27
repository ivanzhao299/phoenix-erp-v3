import { ensure } from './core';
import { dates } from './calendar';
import { monthEnd } from './trade-rules';
import { fixed } from './trade-store';
import { lockAmount, quoteTime, settle, type Quote } from './fx-rates';

type VisibleRate = Quote & { code: string; stage: string; precision: string; unitId: string };

// The company calendar controls the cut, independently of the quotation's
// source timezone. Locate the first instant outside this month, including DST.
export function previewBoundary(zone: string, period: unknown) {
  ensure(typeof period === 'string', '请选择重估期间', 400);
  const end = monthEnd(period);
  let lo = Date.parse(end) - 86400000;
  let hi = lo + 4 * 86400000;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (dates(zone, '00:00', new Date(mid)).inventory <= end) lo = mid;
    else hi = mid;
  }
  const markAt = new Date(lo).toISOString();
  const reverseAt = new Date(hi).toISOString();
  const nextPeriod = dates(zone, '00:00', new Date(hi)).period;
  ensure(dates(zone, '00:00', new Date(lo)).period === period && nextPeriod > period, '无法确定公司期末');
  return { period, zone, markAt, reverseAt, nextPeriod };
}

// Use the server's freshly authorized rates. A stale screen must be refreshed
// before any newly approved price can be substituted for a displayed one.
export function previewRates(
  rows: VisibleRate[], company: string, currency: string, digits: number, zone: string,
  unit: { id: string; data: Record<string, string> }, input: Record<string, unknown>,
) {
  const fromDigits = Number(unit.data.digits);
  const raw = fixed(input.principal, fromDigits);
  const part = fixed(input.firstAmount, fromDigits);
  ensure(part < raw, '首次收付须小于原币总额');
  const active = rows.filter((r) => r.stage === 'ACTIVE' && r.unitId === unit.id);
  const boundary = previewBoundary(zone, input.period);
  ensure(input.markAt === boundary.markAt, '期末时点已变化，请按公司期间重新试算');
  const at = [input.initialAt, input.firstAt, boundary.markAt, input.lastAt].map(quoteTime);
  ensure(at[0] <= at[1] && at[1] < at[2], '请按交易、首次收付、期末时刻依次试算');
  const periodOf = (time: string) => dates(zone, '00:00', new Date(time)).period;
  ensure(periodOf(at[0]) === boundary.period, '单次重估试算仅支持所选期间内的交易');
  ensure(periodOf(at[3]) === boundary.nextPeriod, '单次重估试算的尾款必须发生在次期');
  const prices = input.prices;
  ensure(Array.isArray(prices) && prices.length === 4, '请核对报价版本');
  const extra = input.installments === undefined ? [] : input.installments;
  ensure(Array.isArray(extra) && extra.length <= 30, '中间收付最多三十笔', 400);
  let prev = at[1];
  let left = raw - part;
  let unmarked = left;
  const others = extra.map(row => {
    ensure(row && typeof row === 'object' && !Array.isArray(row), '分次收付行无效', 400);
    const time = quoteTime(row.at);
    ensure(prev < time && time < at[3] && time !== at[2], '中间收付须逐次递增，且不可占用期末重估时刻');
    const value = fixed(row.amount, fromDigits);
    ensure(value < left, '中间收付应保留正数尾款');
    left -= value;
    if (time < at[2]) unmarked -= value;
    prev = time;
    return { time, value, price: row.price };
  });
  function apply(use: string, time: string, value: bigint, expected: unknown) {
    ensure(expected && typeof expected === 'object' && !Array.isArray(expected), '缺少已核准的直接报价');
    const result = lockAmount(active,
      { company, currency, fromCurrency: unit.data.currency, use }, time,
      value, fromDigits, digits, expected as Pick<Quote, 'id' | 'version' | 'rate'>);
    const row = active.find((r) => r.id === result.id);
    ensure(row && row.precision === String(fromDigits), '原币精度与核准报价不符');
    return { ...result, code: row.code };
  }
  const initial = apply('交易', at[0], raw, prices[0]);
  const first = apply('收付', at[1], part, prices[1]);
  const end = apply('期末', at[2], unmarked, prices[2]);
  const last = apply('收付', at[3], left, prices[3]);
  const middle = others.map(r => apply('收付', r.time, r.value, r.price));
  const stages = [initial, first, ...middle.filter(r => r.at < end.at), end,
    ...middle.filter(r => r.at > end.at), last];
  // Always release against the original carrying amount. Reverse the entire
  // mark before the next period's first settlement, including at midnight.
  let paidRaw = 0n, paid = 0n, carrying = initial.local, realized = 0n, mark = 0n;
  const movements = stages.map((s, i) => {
    let gain = 0n, released = 0n;
    if (s === end) mark = s.local - carrying;
    else if (i > 0) {
      const line = settle('AR', raw, initial.local, paidRaw, s.raw, s.local);
      paidRaw += s.raw;
      paid += s.local;
      realized += line.gain;
      carrying = line.carrying;
      gain = line.gain;
      released = line.released;
    }
    return { ...s, raw: String(s.raw), local: String(s.local), remaining: String(raw - paidRaw),
      carrying: String(carrying), released: String(released), gain: String(gain), payableGain: String(-gain) };
  });
  ensure(paidRaw === raw && !carrying && paid - initial.local === realized, '分次收付账面尾差未清');
  function amounts(sign: bigint) {
    return { first: String(BigInt(movements[1].gain) * sign), mark: String(mark * sign),
      reverse: String(-mark * sign), last: String(BigInt(movements[movements.length - 1].gain) * sign),
      realized: String(realized * sign), remaining: String(raw - paidRaw), carrying: String(carrying) };
  }
  return {
    boundary, currency, digits, fromDigits, foreign: unit.data.currency,
    stages: movements, paid: String(paid), receivable: amounts(1n), payable: amounts(-1n),
  };
}
