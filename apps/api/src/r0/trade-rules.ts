import { ensure, field, normalize } from './core';
import { Doc, plus } from './operations-store';
import { Book, Business, balance, meta, Fact } from './trade-store';

// Shared read-side rules only. Purchasing, selling, settlement and foreign-exchange
// commands are registered separately when their own prerequisites are installed.
export function debtBook(d: Doc): Book {
  switch (d.kind) {
    case 't.receipt':
      return 'AP';
    case 't.signed':
      return 'AR';
    case 't.purchaseBack':
      return 'DUE_IN';
    case 't.discount':
    case 't.return':
      return 'DUE_OUT';
    default:
      throw new Error('Unsupported allocation');
  }
}
export function outstanding(t: Business, d: Doc) {
  const book = debtBook(d);
  return (
    balance(
      t.facts.filter((r) => r.debt === d.id),
      book,
    ) * (['AP', 'DUE_OUT'].includes(book) ? -1n : 1n)
  );
}
export function spendable(t: Business, account: string, except?: string) {
  const balanceNow = balance(
    t.facts.filter((f) => f.account === account),
    'CASH',
  );
  const held = t.docs.filter(
    (d) =>
      d.id !== except &&
      ((d.kind === 't.capReturn' && ['PENDING', 'APPROVED', 'UNKNOWN'].includes(d.stage)) ||
        (d.stage === 'APPROVED' && ['t.payment', 't.wire'].includes(d.kind))) &&
      meta(d).account === account &&
      meta(d).out === '1',
  );
  return balanceNow - held.reduce((s, d) => s + BigInt(meta(d).amount), 0n);
}
export function bankRef(t: Business) {
  const ref = normalize(field(t.x.b.external, '外部回执'));
  ensure(!t.by('capReturn').some((d) => meta(d).attempt === ref), '该参考号已关联退资尝试');
  ensure(
    !t.docs.some(
      (d) =>
        [
          't.payment',
          't.disburse',
          't.sendMoney',
          't.receiveMoney',
          't.refundMoney',
          't.reversePayment',
          't.fxPayment',
          't.fxUndo',
          't.capDeposit',
          't.capPayout',
          't.recoverSpend',
          't.retailRefund',
          't.tillOut',
          't.tillIn',
        ].includes(d.kind) &&
        meta(d).external &&
        normalize(meta(d).external) === ref,
    ),
    '资金回执已使用',
  );
  return ref;
}
export const monthEnd = (period: string) => {
  ensure(/^20\d\d-(0[1-9]|1[0-2])$/.test(period), '期间须为年月', 400);
  return plus(new Date(Date.UTC(+period.slice(0, 4), +period.slice(5), 1)).toISOString().slice(0, 10), -1);
};
export const originalLeft = (t: Business, d: Doc, until = t.day) => {
  const paid = t.docs.filter(
    (o) =>
      ['t.fxPayment', 't.fxUndo'].includes(o.kind) &&
      o.stage === 'POSTED' &&
      meta(o).binding === d.id &&
      o.data.day! <= until,
  );
  const net = (key: string) =>
    paid.reduce((s, o) => s + BigInt(meta(o)[key]) * (o.kind === 't.fxUndo' ? -1n : 1n), 0n);
  return {
    foreign: BigInt(meta(d).foreign) - net('foreign'),
    local: BigInt(meta(d).amount) - net('principal'),
  };
};
export function walletBalance(t: Business, wallet: string, until = t.day) {
  const operations = t.docs.filter(
    (d) => d.stage === 'POSTED' && d.data.day! <= until && d.data.trade?.wallet === wallet,
  );
  return {
    foreign: operations.reduce((s, d) => s + BigInt(meta(d).walletUnits || '0'), 0n),
    local: balance(
      t.facts.filter((f) => f.account === wallet && f.day <= until),
      'CASH',
    ),
  };
}
export function needsMark(t: Business, period: string) {
  const day = monthEnd(period);
  const debts = t
    .by('fxDebt')
    .filter((d) => d.stage === 'POSTED' && d.data.day! <= day && originalLeft(t, d, day).foreign > 0n);
  const wallets = t.x.c.items.filter(
    (i) =>
      i.kind === 'fxWallet' &&
      i.company === t.w.company &&
      (walletBalance(t, i.id, day).foreign !== 0n || walletBalance(t, i.id, day).local !== 0n),
  );
  return [...debts, ...wallets].filter(
    (d) =>
      !t
        .by('fxMark')
        .some((o) => o.stage === 'POSTED' && meta(o).period === period && meta(o).subject === d.id),
  );
}

// Preserve every original dimension when reversing a posted voucher. No recomputation at current rates.
export function reversalLines(rows: Fact[], doc: string, version: number) {
  const source = rows.filter((r) => r.doc === doc && r.version === version).sort((a, b) => a.line - b.line);
  ensure(
    source.length &&
      source.every((r, i) => r.line === i + 1 && r.debit !== r.credit && BigInt(r.amount) > 0n),
    '原始凭证分录不完整',
  );
  return source.map(({ debit, credit, amount, account, debt, party, lot }) => ({
    debit: credit,
    credit: debit,
    amount,
    debt,
    party,
    lot,
    account,
  }));
}
