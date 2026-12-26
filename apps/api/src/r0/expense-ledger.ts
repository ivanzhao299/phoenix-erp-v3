import { ensure } from './core';
import { Doc } from './operations-store';
import { Business, meta } from './trade-store';

export const expenseSources = [
  't.beneficiary',
  't.spend',
  't.disburse',
  't.expenseUndo',
  't.recoverSpend',
  't.cancelSpend',
];
export function paidExpense(t: Business, d: Doc) {
  return t
    .by('disburse', d.id)
    .filter((p) => !t.by('recoverSpend', p.id).length)
    .reduce((sum, p) => sum + BigInt(meta(p).amount), 0n);
}

// Reconstruct each AP and its movements without trusting the totals or the journal's debt pointers.
export function checkExpenses(t: Business, final: Doc[], end: string) {
  const movements = final.filter((d) =>
    ['t.spend', 't.disburse', 't.recoverSpend', 't.cancelSpend'].includes(d.kind),
  );
  const sources = new Map(movements.map((d) => [d.id, d]));
  const undone = new Set<string>();
  const paid = new Map<string, bigint>();
  const billed = new Set<string>();
  for (const d of movements) {
    const v = meta(d);
    const refund = d.kind === 't.recoverSpend',
      cancel = d.kind === 't.cancelSpend';
    const original = d.kind === 't.spend' ? d : sources.get(d.data.ref!);
    ensure(
      original &&
        original.kind === (refund ? 't.disburse' : 't.spend') &&
        (original === d ||
          (original.version === d.data.referenceVersion && original.data.day! <= d.data.day!)),
      '费用原单或版本不符',
    );
    const debt = refund ? sources.get(original.data.ref!) : original;
    ensure(
      debt &&
        debt.kind === 't.spend' &&
        v.module === '32' &&
        d.stage === 'POSTED' &&
        debt.anchor === d.anchor &&
        meta(debt).project === v.project &&
        meta(debt).type === v.type &&
        meta(debt).party === v.party &&
        BigInt(v.amount) > 0n,
      '费用项目或原债项不符',
    );
    if (refund || cancel) {
      ensure(
        !undone.has(original.id) &&
          meta(original).amount === v.amount &&
          meta(original).account === v.account,
        '冲销与原始费用不符',
      );
      undone.add(original.id);
    }
    const money = refund || d.kind === 't.disburse';
    if (money) {
      ensure(v.account && v.av, '费用账户未绑定');
      paid.set(debt.id, (paid.get(debt.id) ?? 0n) + (refund ? -1n : 1n) * BigInt(v.amount));
    } else if (cancel) billed.add(debt.id);
    const entries = t.facts.filter((f) => f.day <= end && f.doc === d.id);
    const f = entries[0];
    ensure(
      entries.length === 1 &&
        f.version === d.version &&
        f.line === 1 &&
        f.day === d.data.day &&
        f.amount === v.amount &&
        f.debt === debt.id &&
        (f.party || '') === v.party &&
        (f.account || '') === (v.account || '') &&
        !f.lot &&
        f.debit === (refund ? 'CASH' : d.kind === 't.spend' ? 'EXPENSE' : 'AP') &&
        f.credit === (cancel ? 'EXPENSE' : d.kind === 't.disburse' ? 'CASH' : 'AP'),
      '费用分录与原债项不符',
    );
  }
  for (const [id, amount] of paid)
    ensure(
      amount >= 0n && amount <= (billed.has(id) ? 0n : BigInt(meta(sources.get(id)!).amount)),
      '费用余额或付款总额异常',
    );
  for (const row of t.facts) {
    if (row.day <= end && (row.credit === 'EXPENSE' || row.debit === 'EXPENSE' || sources.has(row.debt)))
      ensure(sources.has(row.doc), '存在未关联的费用分录');
  }
}
