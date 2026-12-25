import { ensure, Fields } from './core';
import { Doc } from './operations-store';
import { Business, meta } from './trade-store';

// Rebuild balances from business sources and the physical ledger, without using journal legs.
export async function reconcile(t: Business, sources: Doc[], end: string, books: Fields) {
  const final = sources.filter((d) => ['POSTED', 'CLOSED'].includes(d.stage));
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
      const plus = ['t.restore', 't.return', 't.back', 't.retailBack'].includes(d.kind);
      if (
        !plus &&
        ![
          't.issue',
          't.ship',
          't.transferOut',
          't.loss',
          't.purchaseBack',
          't.pack',
          't.restockOut',
          't.retail',
        ].includes(d.kind)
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
  const purchases = amount('spend') - amount('disburse');
  const transfer = amount('sendMoney') - amount('receiveMoney') - amount('refundMoney');
  const store = amount('retail') - amount('retailBack');
  // Cash is reconstructed by account. A debit on the wrong bank must not cancel a matching credit elsewhere.
  const balances = new Map<string, bigint>();
  function add(id: string, delta: bigint) {
    ensure(id, '资金账户缺失');
    balances.set(id, (balances.get(id) ?? 0n) + delta);
  }
  let fxCash = 0n,
    fxOpen = 0n,
    fxAr = 0n,
    fxAp = 0n,
    gain = 0n,
    revaluation = 0n;
  for (const d of final) {
    const v = meta(d);
    if (d.kind === 't.capDeposit' || d.kind === 't.capPayout')
      add(v.account, (d.kind === 't.capDeposit' ? 1n : -1n) * BigInt(v.amount));
    if (d.kind === 't.fxOpen') {
      const q = BigInt(v.amount);
      fxOpen += q;
      fxCash += q;
      add(v.wallet, q);
    }
    if (['t.fxPayment', 't.fxUndo'].includes(d.kind)) {
      const direction = d.kind === 't.fxPayment' ? 1n : -1n;
      const delta = direction * BigInt(v.amount) * (v.book === 'AR' ? 1n : -1n) + BigInt(v.walletGain);
      fxCash += delta;
      add(v.wallet, delta);
      gain += BigInt(v.gain) + BigInt(v.walletGain);
      if (v.book === 'AR') fxAr -= direction * BigInt(v.principal);
      else fxAp -= direction * BigInt(v.principal);
    }
    if (['t.fxMark', 't.fxRoll'].includes(d.kind)) {
      const delta = BigInt(v.delta);
      if (v.book === 'AR') fxAr += delta;
      else if (v.book === 'AP') fxAp += delta;
      else {
        add(v.wallet, delta);
        fxCash += delta;
      }
      revaluation += v.book === 'AP' ? -delta : delta;
    }
    if (['t.open', 't.receiveMoney', 't.refundMoney', 't.recoverSpend'].includes(d.kind))
      add(v.account, BigInt(v.amount));
    if (['t.disburse', 't.sendMoney'].includes(d.kind)) add(v.account, -BigInt(v.amount));
    if (d.kind === 't.payment') add(v.account, (v.out === '1' ? -1n : 1n) * BigInt(v.amount));
    if (d.kind === 't.reversePayment')
      add(v.account, (['AP', 'DUE_OUT'].includes(v.book) ? 1n : -1n) * BigInt(v.amount));
    if (['t.retail', 't.retailRefund'].includes(d.kind)) {
      const shift = t.docs.find((r) => r.kind === 't.shift' && r.id === v.shift);
      ensure(shift, '缺失原班次');
      const sign = d.kind === 't.retail' ? 1n : -1n;
      add(meta(shift).account, BigInt(v.cash) * sign);
      add(meta(shift).clearing, BigInt(v.electronic) * sign);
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
  const computed = {
    STOCK: stock,
    FIELD: amount('fieldReceive') - amount('consume') - amount('restore'),
    FX: gain,
    REVAL: revaluation,
    OPEN: amount('open') + fxOpen,
    CAPITAL: amount('capDeposit') - amount('capPayout'),
    CASH:
      fxCash +
      amount('capDeposit') -
      amount('capPayout') +
      amount('open') +
      paid('AR') +
      paid('DUE_IN') -
      paid('AP') -
      paid('DUE_OUT') +
      reverse('AP') -
      reverse('AR') +
      reverse('DUE_OUT') -
      reverse('DUE_IN') -
      amount('disburse') +
      amount('recoverSpend') -
      transfer +
      amount('retail') -
      amount('retailRefund'),
    SALES: sales + store,
    CASH_TRANSIT: transfer,
    EXPENSE: amount('spend') - amount('recoverSpend'),
    COGS:
      amount('signed', 'cost') -
      amount('return', 'cost') +
      amount('retail', 'cost') -
      amount('retailBack', 'cost'),
    AP:
      fxAp +
      amount('receipt') -
      amount('purchaseBack') -
      paid('AP') +
      paid('DUE_IN') +
      reverse('AP') -
      reverse('DUE_IN') +
      purchases,
    AR: fxAr + sales - paid('AR') + paid('DUE_OUT') + reverse('AR') - reverse('DUE_OUT'),
    LOSS: amount('loss'),
  };
  for (const [key, expected] of Object.entries(computed))
    ensure(books[key] === String(expected), '经营账与原单复算不符');
  ensure(
    BigInt(books.CASH) +
      BigInt(books.CASH_TRANSIT) +
      BigInt(books.AR) +
      BigInt(books.inventory) -
      BigInt(books.AP) ===
      BigInt(books.OPEN) +
        BigInt(books.CAPITAL) +
        BigInt(books.gross) +
        gain +
        revaluation -
        BigInt(books.LOSS) -
        BigInt(books.EXPENSE),
    '经营结果不平',
  );
  return lots;
}
