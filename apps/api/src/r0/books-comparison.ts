// Pure read model. Inputs are normalized records from trusted readers, never a client-supplied approval.
import { createHash } from 'node:crypto';
import { ensure, field } from './records';
export type BookScope = Readonly<{
  company: string;
  book: string;
  period: string;
  cutoff: string;
  currency: string;
  digits: number;
}>;
type SourceLine = {
  id: string;
  customer: string;
  label: string;
  amount: string;
  subject?: string;
  department?: string;
};
type Page = BookScope & {
  page: number;
  pages: number;
  version: string;
  cursor: string;
  next: string;
  rows: SourceLine[];
};
export type Batch = { version: string; count: number; total: string; pages: Page[] };
type Line = Readonly<{
  id: string;
  customer: string;
  label: string;
  subject: string;
  department: string;
  minor: string;
}>;
export type Snapshot = Readonly<{
  scope: BookScope;
  version: string;
  digest: string;
  content: string;
  rows: readonly Line[];
  total: string;
}>;
type Mapping = { company: string; book: string; stable: string; customer: string; revision: string };
type Balance = { customer: string; minor: string };
type Column = { scope: BookScope; revision: string; balances: Balance[] };
type ReadScope = { company: string; book: string; complete: boolean; customers: ReadonlySet<string> };

const key = (s: BookScope) => JSON.stringify([s.company, s.book, s.period, s.cutoff, s.currency, s.digits]);
const checksum = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function bookScope(s: BookScope) {
  validate(s);
  return scopeData(s);
}
function validate(s: BookScope) {
  sourceId(s.company);
  sourceId(s.book);
  ensure(
    /^20\d\d-(0[1-9]|1[0-2])$/.test(s.period) &&
      /^20\d\d-\d\d-\d\d$/.test(s.cutoff) &&
      s.cutoff.slice(0, 7) === s.period &&
      Number.isFinite(Date.parse(s.cutoff)) &&
      new Date(s.cutoff).toISOString().slice(0, 10) === s.cutoff,
    '期间或截止日无效',
  );
  ensure(/^[A-Z]{3}$/.test(s.currency) && [0, 2, 3].includes(s.digits), '核对币种或精度无效');
}
function minor(raw: string, digits: number) {
  ensure(
    typeof raw === 'string' && /^-?(0|[1-9]\d{0,27})(\.\d{1,3})?$/.test(raw),
    '期末余额必须为十进制字符串',
  );
  const [whole, frac = ''] = raw.split('.');
  ensure(frac.length <= digits, '期末余额精度不符');
  const result = BigInt(whole + frac.padEnd(digits, '0'));
  ensure(result > -(10n ** 28n) && result < 10n ** 28n, '余额溢出');
  return result;
}
function sourceId(raw: unknown) {
  const id = field(raw, '稳定标识');
  ensure(raw === id, '标识含首尾空白');
  return id;
}
const optional = (raw: unknown) => (raw === undefined || raw === null || raw === '' ? '' : sourceId(raw));
const lineKey = (r: Line) => JSON.stringify([r.id, r.subject, r.department]);
const digest = (s: BookScope, rows: readonly Line[]) =>
  checksum([key(s), rows.map((r) => [r.id, r.customer, r.label, r.subject, r.department, r.minor])]);

// Reader versions are positive, strictly ordered decimal source revisions, independent of poll time.
// Content deduplication must not discard the latest observed revision or its sealed control total.
function revision(version: string) {
  ensure(typeof version === 'string' && /^[1-9]\d{0,27}$/.test(version), '须提供可排序的来源版本');
  return BigInt(version);
}
function scopeData({ company, book, period, cutoff, currency, digits }: BookScope) {
  return Object.freeze({ company, book, period, cutoff, currency, digits });
}
export function intact(snapshot: Snapshot) {
  revision(snapshot.version);
  return (
    snapshot.content === digest(snapshot.scope, snapshot.rows) &&
    snapshot.digest === checksum([snapshot.version, snapshot.content, snapshot.total])
  );
}

export function collectSnapshot(scope: BookScope, batch: Batch): Snapshot {
  validate(scope);
  const version = sourceId(batch.version);
  revision(version);
  ensure(
    Array.isArray(batch.pages) &&
      batch.pages.length > 0 &&
      batch.pages.length <= 100 &&
      Number.isSafeInteger(batch.count) &&
      batch.count >= 0 &&
      batch.count <= 10000,
    '来源批次不完整',
  );
  const ids = new Set<string>(),
    cursors = new Set<string>(),
    rows: Line[] = [];
  let total = 0n,
    expected = '';
  for (const [i, p] of batch.pages.entries()) {
    ensure(
      p &&
        key(p) === key(scope) &&
        p.version === version &&
        p.page === i + 1 &&
        p.pages === batch.pages.length &&
        Array.isArray(p.rows) &&
        p.cursor === expected &&
        !cursors.has(p.cursor),
      '缺页、游标循环或来源口径变化',
    );
    cursors.add(p.cursor);
    if (i + 1 === p.pages) ensure(p.next === '', '末页未结束');
    else expected = sourceId(p.next);
    for (const v of p.rows) {
      ensure(v && rows.length < batch.count, '超出控制行数');
      const amount = minor(v.amount, scope.digits);
      const row = Object.freeze({
        id: sourceId(v.id),
        customer: sourceId(v.customer),
        label: field(v.label, '原名'),
        subject: optional(v.subject),
        department: optional(v.department),
        minor: String(amount),
      });
      const k = lineKey(row);
      ensure(!ids.has(k), '来源行重复');
      ids.add(k);
      total += amount;
      rows.push(row);
    }
  }
  ensure(rows.length === batch.count && total === minor(batch.total, scope.digits), '行数或控制合计不符');
  rows.sort((a, b) => (lineKey(a) < lineKey(b) ? -1 : 1));
  const content = digest(scope, rows);
  return Object.freeze({
    scope: scopeData(scope),
    version,
    content,
    digest: checksum([version, content, String(total)]),
    rows: Object.freeze(rows),
    total: String(total),
  });
}

// A failed run never exposes an incomplete prefix. The caller records failures separately.
export function refreshSnapshot(scope: BookScope, batch: Batch, previous?: Snapshot) {
  validate(scope);
  if (previous)
    ensure(key(previous.scope) === key(scope) && intact(previous), '上次快照与当前口径或摘要不符');
  try {
    const next = collectSnapshot(scope, batch);
    ensure(!previous || revision(next.version) >= revision(previous.version), '来源版本倒退');
    ensure(
      !previous || previous.version !== next.version || previous.digest === next.digest,
      '相同版本内容冲突',
    );
    const duplicate = previous?.content === next.content;
    return { snapshot: next, stale: false, duplicate };
  } catch (error) {
    if (!previous) throw error;
    return { snapshot: previous, stale: true, duplicate: false };
  }
}

// Caller resolves the single approved ledger edition and effective one-to-one mappings as of cutoff.
// No invoice join, payment, network operation or posting is performed here.
export function compareBooks(
  access: ReadScope,
  erp: Column,
  ledger: Column | undefined,
  latest: ReturnType<typeof refreshSnapshot>,
  mappings: readonly Mapping[],
) {
  const { snapshot, stale } = latest;
  ensure(snapshot && access.complete, '必须拥有完整核对范围', 403);
  const scope = snapshot.scope;
  validate(scope);
  ensure(intact(snapshot), '快照摘要不符');
  const inScope = (s: BookScope) => s.company === access.company && s.book === access.book;
  ensure(inScope(scope) && inScope(erp.scope) && (!ledger || inScope(ledger.scope)), '账套超出授权', 403);
  const allowed = (id: string) => ensure(access.customers.has(id), '客户范围不完整', 403);
  const column = (col: Column) => {
    validate(col.scope);
    sourceId(col.revision);
    const map = new Map<string, bigint>();
    for (const r of col.balances) {
      allowed(sourceId(r.customer));
      ensure(!map.has(r.customer), '客户余额重复');
      map.set(r.customer, minor(r.minor, 0));
    }
    return map;
  };
  const a = column(erp),
    b = ledger ? column(ledger) : new Map<string, bigint>(),
    c = new Map<string, bigint>();
  const links = new Map<string, Mapping>(),
    targets = new Set<string>();
  for (const m of mappings) {
    ensure(m.company === access.company && m.book === access.book, '映射超出授权', 403);
    allowed(sourceId(m.customer));
    sourceId(m.revision);
    ensure(!links.has(sourceId(m.stable)) && !targets.has(m.customer), '映射不是一对一');
    links.set(m.stable, m);
    targets.add(m.customer);
  }
  let pending = 0;
  for (const row of snapshot.rows) {
    const link = links.get(row.customer);
    if (!link) {
      pending++;
      continue;
    }
    c.set(link.customer, (c.get(link.customer) ?? 0n) + BigInt(row.minor));
  }
  const aligned = key(scope) === key(erp.scope) && (!ledger || key(scope) === key(ledger.scope));
  const ids = new Set([...a.keys(), ...b.keys(), ...c.keys()]);
  const rows = [...ids].sort().map((customer) => {
    const A = a.get(customer),
      B = b.get(customer),
      C = c.get(customer);
    const reason = !aligned
      ? '币种、期间或截止日不一致'
      : stale
        ? '来源过期'
        : pending
          ? '待映射'
          : A === undefined || B === undefined || C === undefined
            ? '缺少来源'
            : '';
    const diff = (x?: bigint, y?: bigint) =>
      reason || x === undefined || y === undefined ? null : String(x - y);
    return {
      customer,
      A: A?.toString() ?? null,
      B: B?.toString() ?? null,
      C: C?.toString() ?? null,
      reason,
      diffAB: diff(A, B),
      diffBC: diff(B, C),
    };
  });
  return {
    rows,
    pending,
    stale,
    scope: scopeData(scope),
    erpScope: scopeData(erp.scope),
    ledgerScope: ledger && scopeData(ledger.scope),
    erpRevision: erp.revision,
    ledgerRevision: ledger?.revision,
    sourceVersion: snapshot.version,
    digest: snapshot.digest,
    mappingRevisions: [...links.values()].map((m) => m.revision).sort(),
  };
}
