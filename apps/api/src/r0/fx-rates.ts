import { ensure } from './core';
import { instant } from './operations-store';

export const purposes = ['交易', '收付', '期末', '集团'] as const;
export type Direction = { company: string; fromCurrency: string; currency: string; use: string };
export type Quote = Direction & { id: string; version: number; from: string; until: string; rate: string };
const pow = (n: number) => 10n ** BigInt(n);
function precision(n: number) {
  ensure([0, 2, 3].includes(n), '金额精度须为 0、2 或 3 位');
}
export function convertMinor(raw: bigint, fromDigits: number, toDigits: number, rate: string) {
  precision(fromDigits);
  precision(toDigits);
  ensure(
    typeof rate === 'string' && /^(0|[1-9]\d{0,9})(\.\d{1,10})?$/.test(rate),
    '汇率应为正十进制且最多十位小数',
    400,
  );
  const [whole, part = ''] = rate.split('.');
  const numerator = BigInt(whole + part);
  ensure(numerator > 0n && raw >= 0n && raw < pow(28), '汇率或原额无效');
  const denominator = pow(fromDigits + part.length);
  const local = (2n * raw * numerator * pow(toDigits) + denominator) / (2n * denominator);
  ensure(local < pow(28), '本币金额溢出');
  return local;
}

// Reject calendar overflow (e.g. February 30) before Date.parse can roll it forward.
export function quoteTime(value: unknown) {
  const normalized = instant(value);
  ensure(
    typeof value === 'string' &&
      /^20\d{2}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/.test(
        value,
      ) &&
      new Date(value.slice(0, 10) + 'T00:00:00Z').toISOString().slice(0, 10) === value.slice(0, 10),
    '报价时间无效',
  );
  return normalized;
}
function same(a: Direction, b: Direction) {
  return (
    a.company === b.company &&
    a.currency === b.currency &&
    a.fromCurrency === b.fromCurrency &&
    a.use === b.use
  );
}
function direction(d: Direction) {
  ensure(
    d.company && d.fromCurrency && d.currency && purposes.some((p) => p === d.use),
    '报价方向或用途无效',
  );
}
export function validateQuote(q: Quote, approved: readonly Quote[]) {
  direction(q);
  ensure(
    q.fromCurrency !== q.currency && q.id && Number.isSafeInteger(q.version) && q.version > 0,
    '须报外币及有效版本',
  );
  convertMinor(1n, 0, 0, q.rate);
  const start = quoteTime(q.from),
    end = quoteTime(q.until);
  ensure(start < end, '报价区间无效');
  ensure(
    !approved.some((p) => same(q, p) && start < quoteTime(p.until) && end > quoteTime(p.from)),
    '同方向同用途报价区间重叠',
  );
}

// Callers supply only independently approved quotes, scoped to the authorized business event.
export function direct(approved: readonly Quote[], d: Direction, at: string) {
  direction(d);
  const time = quoteTime(at);
  if (d.currency === d.fromCurrency) return { id: 'PAR', version: 1, rate: '1' };
  const rows = approved.filter((q) => same(q, d) && quoteTime(q.from) <= time && time < quoteTime(q.until));
  ensure(rows.length === 1, '缺少唯一直接报价');
  validateQuote(rows[0], []);
  const { id, version, rate } = rows[0];
  return { id, version, rate };
}

export function lockAmount(
  approved: readonly Quote[],
  d: Direction,
  at: string,
  raw: bigint,
  fromDigits: number,
  digits: number,
  confirmed?: { id: string; version: number; rate: string },
) {
  const price = direct(approved, d, at);
  ensure(
    !confirmed ||
      (price.id === confirmed.id && price.version === confirmed.version && price.rate === confirmed.rate),
    '汇率版本或报价已变，须重新确认',
  );
  const local = convertMinor(raw, fromDigits, digits, price.rate);
  return { ...d, ...price, raw, local, fromDigits, digits, at: quoteTime(at) };
}

// Allocate cumulative carrying value, so the final settlement absorbs rounding residue.
export function settle(
  side: 'AR' | 'AP',
  raw: bigint,
  book: bigint,
  paid: bigint,
  part: bigint,
  local: bigint,
) {
  ensure(
    raw > 0n && book >= 0n && paid >= 0n && part > 0n && paid + part <= raw && local >= 0n,
    '超出原币未结额',
  );
  const cumulative = (amount: bigint) => (2n * book * amount + raw) / (2n * raw);
  const released = cumulative(paid + part) - cumulative(paid);
  const gain = (local - released) * (side === 'AR' ? 1n : -1n);
  return { released, gain, remaining: raw - paid - part, carrying: book - cumulative(paid + part) };
}
