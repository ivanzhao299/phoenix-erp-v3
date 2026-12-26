import { checkExpenses } from './expense-ledger';
import { debtBook } from './trade-rules';
import { ensure, Fields } from './core';
import { Doc } from './operations-store';
import { Business, meta } from './trade-store';

// Rebuild balances from business sources and the physical ledger, without using journal legs.
export async function reconcile(t: Business, sources: Doc[], end: string, books: Fields) {
  const final = sources.filter((d) => ['POSTED', 'CLOSED'].includes(d.stage));
  checkExpenses(t, final, end);
  const movements = await t.x.db.query(
    `SELECT l.id,l.qty,v.amount,sum(e.qty)::text AS remaining
 FROM r1_lots l JOIN inv_ledger e ON e.lot=l.id JOIN r1_documents d ON d.id=l.doc
 JOIN r2_values v ON v.lot=l.id WHERE l.company=$1 AND d.stage='POSTED' AND e.inventory<=$2
 GROUP BY l.id,v.amount ORDER BY l.id`,
    [t.w.company, end],
  );
  let stock = 0n;
  const lots: Fields = {};
  for (const row of movements) {
    let value = BigInt(row.amount),
      qty = row.qty;
    for (const d of final.filter((o) => o.data.lot === row.id)) {
      const plus = ['t.restore', 't.return', 't.back'].includes(d.kind);
      if (
        !plus &&
        !['t.issue', 't.ship', 't.transferOut', 't.loss', 't.purchaseBack', 't.pack'].includes(d.kind)
      )
        continue;
      const v = meta(d);
      qty += (plus ? 1 : -1) * d.data.qty!;
      value += (plus ? 1n : -1n) * BigInt(v.cost ?? v.amount);
    }
    ensure(
      qty === Number(row.remaining) && value >= 0n && (qty > 0 || !value),
      '批次数量或价值无法由单据复算',
    );
    lots[row.id] = String(value);
    stock += value;
  }
  const amount = (kind: string, key = 'amount') =>
    final.filter((d) => d.kind === 't.' + kind).reduce((s, d) => s + BigInt(meta(d)[key]), 0n);
  const paid = (book: string) =>
    final
      .filter((d) => d.kind === 't.payment' && meta(d).book === book)
      .reduce((s, d) => s + BigInt(meta(d).amount), 0n);
  const sales = amount('signed') - amount('return') - amount('discount');
  const reverse = (book: string) =>
    final
      .filter((d) => d.kind === 't.reversePayment' && meta(d).book === book)
      .reduce((s, d) => s + BigInt(meta(d).amount), 0n);
  // Cash is reconstructed by account. A debit on the wrong bank must not cancel a matching credit elsewhere.
  const balances = new Map<string, bigint>();
  function add(id: string, delta: bigint) {
    ensure(id, '资金账户缺失');
    balances.set(id, (balances.get(id) ?? 0n) + delta);
  }
  for (const d of final) {
    const v = meta(d);
    if (d.kind === 't.disburse') add(v.account,-BigInt(v.amount));
    if (d.kind === 't.recoverSpend') add(v.account,BigInt(v.amount));
    if (d.kind === 't.open') {
      const opening = BigInt(v.amount);
      add(v.account, opening);
      // Zero openings establish an account but create no journal leg.
      const entries = t.facts.filter((f) => f.day <= end && f.doc === d.id);
      const f = entries[0];
      ensure(
        d.anchor === v.account &&
          (opening === 0n
            ? !entries.length
            : entries.length === 1 &&
              f.version === d.version &&
              f.line === 1 &&
              f.day === d.data.day &&
              f.debt === d.id &&
              f.account === d.anchor &&
              f.amount === v.amount &&
              f.debit === 'CASH' &&
              f.credit === 'OPEN' &&
              !f.party &&
              !f.lot),
        '资金期初分录与原债项不符',
      );
    }
    if (!['t.payment', 't.reversePayment'].includes(d.kind)) continue;
    const reversing = d.kind === 't.reversePayment';
    const outgoing = ['AP', 'DUE_OUT'].includes(v.book);
    const delta = outgoing === reversing ? 1n : -1n;
    add(v.account, delta * BigInt(v.amount));
    // Do not accept a balanced company total if one supplier's payment was posted to another debt.
    const entries = t.facts.filter((f) => f.day <= end && f.doc === d.id && f.version === d.version);
    const lines = d.data.allocations;
    ensure(
      lines?.length &&
        lines.length === entries.length &&
        lines.reduce((s, l) => s + BigInt(l.amount), 0n) === BigInt(v.amount),
      '核销明细不完整',
    );
    for (const [i, line] of lines.entries()) {
      const f = entries[i];
      const source = final.find((r) => r.id === line.debt);
      ensure(
        source &&
          source.version === line.version &&
          source.anchor === d.anchor &&
          meta(source).party === v.party &&
          meta(source).project === line.project &&
          debtBook(source) === v.book &&
          f.line === i + 1 &&
          f.amount === line.amount &&
          f.debt === line.debt &&
          f.party === v.party &&
          f.account === v.account &&
          f.debit === (delta > 0n ? 'CASH' : v.book) &&
          f.credit === (delta > 0n ? v.book : 'CASH'),
        '核销分录与原债项不符',
      );
    }
  }
  for (const f of t.facts.filter((row) => row.day <= end)) {
    if (f.credit === 'CASH') add(f.account, BigInt(f.amount));
    if (f.debit === 'CASH') add(f.account, -BigInt(f.amount));
  }
  ensure(
    [...balances.values()].every((delta) => delta === 0n),
    '逐账户资金差异',
  );
  const expense = amount('spend') - amount('cancelSpend');
  const payments = amount('disburse') - amount('recoverSpend');
  const computed = {
    EXPENSE: expense,
    STOCK: stock,
    FIELD: amount('fieldReceive') - amount('consume') - amount('restore'),
    OPEN: amount('open'),
    CASH:
      amount('open') - payments +
      paid('AR') +
      paid('DUE_IN') -
      paid('AP') -
      paid('DUE_OUT') +
      reverse('AP') -
      reverse('AR') +
      reverse('DUE_OUT') -
      reverse('DUE_IN'),
    SALES: sales,
    COGS: amount('signed', 'cost') - amount('return', 'cost'),
    AP:
      expense - payments + amount('receipt') -
      amount('purchaseBack') -
      paid('AP') +
      paid('DUE_IN') +
      reverse('AP') -
      reverse('DUE_IN'),
    AR: sales - paid('AR') + paid('DUE_OUT') + reverse('AR') - reverse('DUE_OUT'),
    LOSS: amount('loss'),
  };
  for (const [key, expected] of Object.entries(computed))
    ensure(books[key] === String(expected), '经营账与原单复算不符');
  ensure(
    BigInt(books.CASH) + BigInt(books.AR) + BigInt(books.inventory) - BigInt(books.AP) ===
      BigInt(books.OPEN) + BigInt(books.gross) - BigInt(books.LOSS) - expense,
    '经营结果不平',
  );
  return lots;
}
