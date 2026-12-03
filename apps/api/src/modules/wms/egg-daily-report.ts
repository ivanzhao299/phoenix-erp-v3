import { INV_LEDGER_CHANGE_TYPE } from './inv-ledger-change-types';
export interface EggDayColumn {
  grade: string;
  shell: string;
}
export interface EggDayFact extends EggDayColumn {
  batch: string;
  warehouse: string;
  eggDate: string | null;
  unit: string;
  opening: string;
  physical: string;
  transaction: string;
  at: string;
  movements: Movement[];
}
interface Movement {
  type: string;
  qty: number;
  ref: string;
}
type Metric =
  | 'opening'
  | 'production'
  | 'otherIn'
  | 'out'
  | 'adjustment'
  | 'internal'
  | 'closing'
  | 'lifts'
  | 'age';
type Detail = {
  batch: string;
  warehouse: string;
  quantity: number;
  eggDate: string | null;
  ref?: string;
  at?: string;
  type?: string;
};
type Column = ReturnType<typeof makeColumn>;

const DAY = 86400000;
export function laoInventoryDay(now: Date) {
  // UTC+7, with the business date advancing at local 20:00.
  return new Date(now.getTime() + 11 * 3600000).toISOString().slice(0, 10);
}
export function eggDayWindow(day: string) {
  if (
    typeof day !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
    day < '0001-01-02'
  )
    return null;
  const end = new Date(day + 'T20:00:00+07:00');
  if (!Number.isFinite(end.getTime()) || end.toISOString().slice(0, 10) !== day)
    return null;
  return { start: new Date(end.getTime() - DAY), end };
}
const ignored = new Set([
  'RESERVED',
  'RELEASED',
  'RECEIVE_OVER',
  'RECEIVE_SHORT',
  'EXPIRE_WRITEOFF',
  'FARM_IN',
  'FARM_REVERSED',
]);
const knownMovements = new Set<string>([
  ...Object.values(INV_LEDGER_CHANGE_TYPE),
  'DEFECT_PROCESSING',
  'DEFECT_CLEANING_RECHECK',
  'DEFECT_WASTE',
  'DEFECT_RETURN_TO_SOURCE',
]);
const adjustments = new Set([
  'STOCKTAKE_UP',
  'STOCKTAKE_DOWN',
  'TEMP_PRODUCTION_REVERSAL',
  'PRODUCTION_INBOUND_REVERSAL',
  'TEST_INVENTORY_CORRECTION',
  'LOSS',
  'ADJUST',
  'SCRAP',
  'EGG_REVERSED',
  'DAMAGE_WRITEOFF',
]);
function makeColumn(grade: string, shell: string, enabled: boolean) {
  const details: Partial<Record<Metric, Detail[]>> = {};
  return {
    key: grade + '/' + shell,
    grade,
    shell,
    enabled,
    opening: 0,
    production: 0,
    otherIn: 0,
    out: 0,
    adjustment: 0,
    internal: 0,
    closing: 0,
    lifts: 0,
    age: 0 as number | null,
    details,
  };
}
function add(
  c: Column,
  metric: Exclude<Metric, 'age' | 'lifts'>,
  detail: Detail,
) {
  if (!detail.quantity) return;
  c[metric] += detail.quantity;
  (c.details[metric] ??= []).push(detail);
}
function category(grade: string, shell: string) {
  return grade === 'DIRTY' || grade === 'BROKEN' ? 'ALL' : shell;
}
export function buildEggDay(
  day: string,
  config: EggDayColumn[],
  facts: EggDayFact[],
) {
  const cols = new Map<string, Column>();
  const issues = new Set<string>();
  const get = (grade: string, shell: string, enabled = false) => {
    const key = grade + '/' + category(grade, shell);
    const c =
      cols.get(key) ?? makeColumn(grade, category(grade, shell), enabled);
    cols.set(key, c);
    return c;
  };
  config.forEach((x) => get(x.grade, x.shell, true));
  get('DIRTY', 'ALL', true);
  get('BROKEN', 'ALL', true);
  const balances = new Map<string, { c: Column; d: Detail }>();
  const transfers = new Map<
    string,
    { in: Detail[]; out: Detail[]; c: Column }
  >();
  for (const row of facts) {
    const physical = Number(row.physical),
      opening = Number(row.opening);
    if (
      row.unit !== '枚' ||
      ![physical, opening, ...row.movements.map((x) => Number(x.qty))].every(
        Number.isSafeInteger,
      )
    ) {
      issues.add('存在无法折成整数枚的批次');
      continue;
    }
    const meaningful = row.movements.filter(
      (x) => !ignored.has(x.type) && x.qty !== 0,
    );
    if (!physical && !opening && !meaningful.length) continue;
    const c = get(row.grade, row.shell);
    if (c.grade === 'UNKNOWN' || c.shell === 'UNKNOWN')
      issues.add('存在分类待核的库存');
    const d = {
      batch: row.batch,
      warehouse: row.warehouse,
      eggDate: row.eggDate,
      quantity: opening,
    };
    add(c, 'opening', d);
    const balanceKey = JSON.stringify([row.warehouse, row.batch]);
    const b = balances.get(balanceKey) ?? { c, d: { ...d, quantity: 0 } };
    b.d.quantity += opening + physical;
    balances.set(balanceKey, b);
    let recorded = 0;
    // A damage receipt can be an audit mirror of a separate physical movement.
    const regular = meaningful.filter((m) => m.type !== 'DAMAGE_WRITEOFF');
    const regularQty = regular.reduce((n, m) => n + Number(m.qty), 0);
    const movements = regularQty === physical ? regular : meaningful;
    for (const m of movements) {
      const q = Number(m.qty),
        detail = { ...d, quantity: q, at: row.at, ref: m.ref, type: m.type };
      recorded += q;
      if (
        m.ref &&
        [
          'TRANSFER_IN',
          'TRANSFER_OUT',
          'DEFECT_TRANSFER_IN',
          'DEFECT_TRANSFER_OUT',
          'CONVERSION_IN',
          'CONVERSION_OUT',
          'TRANSFER_DAMAGE_INBOUND',
        ].includes(m.type)
      ) {
        const key = JSON.stringify([
          m.type.startsWith('CONVERSION') ? 'conversion' : 'transfer',
          m.ref,
          c.key,
        ]);
        const group = transfers.get(key) ?? { in: [], out: [], c };
        (q > 0 ? group.in : group.out).push({
          ...detail,
          quantity: Math.abs(q),
        });
        transfers.set(key, group);
      } else if (adjustments.has(m.type)) add(c, 'adjustment', detail);
      else if (m.type === 'TEMP_PRODUCTION_INBOUND' && q > 0)
        add(c, 'production', detail);
      else if (!knownMovements.has(m.type)) {
        issues.add('存在未识别的库存流水，已单列为调整');
        add(c, 'adjustment', detail);
      } else
        add(c, q > 0 ? 'otherIn' : 'out', { ...detail, quantity: Math.abs(q) });
    }
    if (recorded !== physical) {
      issues.add('实物与流水不一致，差额已单列');
      add(c, 'adjustment', {
        ...d,
        quantity: physical - recorded,
        at: row.at,
        type: '未匹配实物差额',
      });
    }
  }
  for (const group of transfers.values()) {
    const matched = Math.min(
      group.in.reduce((n, d) => n + d.quantity, 0),
      group.out.reduce((n, d) => n + d.quantity, 0),
    );
    for (const [metric, list] of [
      ['otherIn', group.in],
      ['out', group.out],
    ] as const) {
      let left = matched;
      for (const d of list) {
        const offset = Math.min(left, d.quantity);
        left -= offset;
        if (metric === 'otherIn' && offset)
          add(group.c, 'internal', { ...d, quantity: offset });
        add(group.c, metric, { ...d, quantity: d.quantity - offset });
      }
    }
  }
  for (const { c, d } of balances.values()) {
    add(c, 'closing', d);
    if (d.quantity < 0) issues.add('存在负数批次余额');
    if (d.quantity <= 0) continue;
    const age = d.eggDate
      ? 1 + (Date.parse(day) - Date.parse(d.eggDate)) / DAY
      : NaN;
    if (!Number.isInteger(age) || age < 1) {
      c.age = null;
      issues.add('正余额批次蛋日缺失或晚于报表日');
    } else if (c.age !== null) c.age = Math.max(c.age, age);
  }
  const columns = [...cols.values()].sort((a, b) => {
    const rank = (g: string) =>
      g === 'DIRTY'
        ? 100
        : g === 'BROKEN'
          ? 101
          : /^GRADE_\d+$/.test(g)
            ? Number(g.slice(6))
            : 99;
    return rank(a.grade) - rank(b.grade) || a.key.localeCompare(b.key);
  });
  const total = makeColumn('TOTAL', 'ALL', false);
  for (const c of columns) {
    for (const k of [
      'opening',
      'production',
      'otherIn',
      'out',
      'adjustment',
      'internal',
      'closing',
    ] as const)
      total[k] += c[k];
    c.lifts = Math.round((c.closing * 100) / 180) / 100;
    total.age =
      c.age === null || total.age === null ? null : Math.max(total.age, c.age);
  }
  total.lifts = Math.round((total.closing * 100) / 180) / 100;
  return { columns, total, issues: [...issues] };
}
