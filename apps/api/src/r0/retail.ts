import { ensure, field, Fields, Item, normalize } from './core';
import { Business, Lot, balance, move, freshLot, meta, total, n, allocation } from './trade-store';
import { calendar, Doc, units, plus } from './operations-store';
import { accountOf, spendable } from './funds';

export async function outgoingCost(t: Business, l: Lot, qty: number) {
  ensure(l.amount !== null, '成品尚未核价');
  const [left] = await t.x.db.query('SELECT coalesce(sum(qty),0) AS qty FROM inv_batches WHERE lot=$1', [
    l.id,
  ]);
  const remaining = Number(left.qty);
  ensure(qty <= remaining, '实存不足');
  // Distribute the remaining value after all prior sales, returns, losses and transfers.
  const rows = t.facts.filter(
    (f) => f.lot === l.id && ![l.doc].includes(f.doc) && (f.debit === 'STOCK' || f.credit === 'STOCK'),
  );
  const value = BigInt(l.amount) + balance(rows, 'STOCK');
  ensure(value >= 0n, '批次成本异常');
  return allocation(value, remaining, 0, qty);
}
function packs(q: unknown, ratio: string) {
  const count = units(q);
  ensure(count % Number(ratio) === 0, '仅支持整包销售与调拨');
  return count;
}
function own(t: Business, d: Doc, shop: Item) {
  ensure(d.company === shop.company && meta(d).shop === shop.id, '不可跨店操作', 403);
}
function safe(t: Business, l: Lot) {
  const report = t.docs.find((d) => d.id === l.origin.report);
  const flock = t.docs.find((d) => d.id === report?.data.flock);
  return (
    !!report &&
    !!flock &&
    flock.data.safe! <= report.data.start! &&
    !t.by('recall', report.id).length &&
    l.expires > calendar(t.x.c, t.w, t.x.now).inventory
  );
}
async function channel(t: Business, shop: Item, d: Doc, amount: bigint, direction: string) {
  if (!amount) return null;
  const [r] = await t.x.db.query(
    `SELECT c.reference,c.outcome,c.amount,c.currency FROM r3_channel c JOIN r3_merchant m USING(merchant)
 WHERE m.shop=$1 AND c.ticket=$2 AND c.direction=$3`,
    [shop.id, d.id, direction],
  );
  if (!r) return null;
  ensure(r.currency === t.currency && BigInt(r.amount) === amount, '渠道金额或币种不一致，保持待核');
  return r as { reference: string; outcome: string };
}
export function shiftTotals(t: Business, s: Doc) {
  const sum = (kind: string, k: string) =>
    t
      .by(kind)
      .filter((d) => meta(d).shift === s.id)
      .reduce((p, d) => p + BigInt(meta(d)[k]), 0n);
  const cash = sum('retail', 'cash') - sum('retailRefund', 'cash'),
    electronic = sum('retail', 'electronic') - sum('retailRefund', 'electronic');
  return {
    cash: String(cash),
    electronic: String(electronic),
    expected: String(BigInt(meta(s).float) + cash),
  };
}
export async function retail(t: Business) {
  const { x, w } = t,
    { a, b } = x;
  const task = field(b.task, '门店动作'),
    proof = field(b.proof, '凭据');
  const shop = t.item(b.shop, 'shop');
  const s = shop.data;
  ensure(s.warehouse === w.id && b.terminal === s.terminal, '终端或门店仓不匹配', 403);
  const base: Fields = {
    module: '31',
    shop: shop.id,
    terminal: s.terminal,
    localDay: calendar(x.c, w, x.now).inventory,
  };
  const supervisor = [
    'sealShift',
    'authorizeBack',
    'approveShopLoss',
    'approveRestock',
    'returnExcess',
  ].includes(task);
  const role = supervisor ? 'shopLead' : task === 'sendStock' ? 'dispatch' : 'pos';
  t.right(role);
  x.right(shop, role);
  const loc = t.location(s.location, role, '成品');
  if (task === 'restock') {
    const sku = t.item(b.sku, 'sku'),
      pack = t.item(sku.data.pack, 'pack');
    ensure(
      sku.data.use === '包装成品' && t.by('restock').every((d) => meta(d).external !== b.external),
      '只允许未申请的整包成品',
    );
    const qty = packs(b.qty, pack.data.pieces);
    const date = field(b.date, '期望到货日');
    ensure(
      /^20\d\d-\d\d-\d\d$/.test(date) &&
        Number.isFinite(Date.parse(date)) &&
        plus(date, 0) === date &&
        date >= t.day,
      '期望日期无效',
    );
    return t.create(
      'restock',
      'PENDING',
      { ...base, date, external: field(b.external, '申请编号'), supply: s.supply, pieces: pack.data.pieces },
      { sku: sku.id, location: loc.id, qty, proof },
    );
  }
  if (task === 'approveRestock') {
    const d = t.current('restock', 'PENDING');
    own(t, d, shop);
    t.independent(d, 'pos');
    t.item(d.data.sku, 'sku');
    return x.change(d, 'APPROVED', { reviewer: a.id, signProof: proof });
  }
  if (task === 'sendStock') {
    const d = t.current('restock', 'APPROVED');
    own(t, d, shop);
    t.right('shopLead', x.user(d.data.reviewer));
    t.right('pos', x.user(d.author));
    const source = await new Business(x, t.item(s.supply, 'warehouse', 'dispatch')).init();
    source.right('post');
    const l = source.lot(b.lot),
      from = source.location(b.location, 'post', '成品');
    const qty = packs(b.qty, l.origin.ratio),
      sent = total(source.by('restockOut', d.id));
    ensure(
      l.sku === d.data.sku && l.origin.parent && !l.origin.wip && sent + qty <= n(d),
      '超申请或非对应成品',
    );
    await source.available(l, from.id, qty);
    const cost = await outgoingCost(source, l, qty);
    const out = await source.move(
      'restockOut',
      { ...base, dest: w.id, cost: String(cost), external: field(b.external, '发运流水') },
      { lot: l.id, sku: l.sku, location: from.id, target: loc.id, ref: d.id, proof, qty },
      [move(l.id, from.id, -qty)],
    );
    await source.post(out, 'TRANSIT', 'STOCK', cost, { lot: l.id });
    await x.change(d, sent + qty === n(d) ? 'SENT' : 'APPROVED', {
      trade: { ...meta(d), sent: String(sent + qty) },
    });
    return out;
  }
  if (task === 'recordExcess') {
    const d = x.current('t.restockOut', 'CLOSED');
    own(t, d, shop);
    ensure(d.anchor === s.supply && d.data.target === loc.id, '非本店已签清发运');
    t.right('receive');
    t.location(loc.id, 'receive');
    x.independent(a.id, d.author);
    const sku = t.item(d.data.sku, 'sku');
    const pack = t.item(sku.data.pack, 'pack');
    const qty = packs(b.qty, pack.data.pieces);
    ensure(!t.by('shopExcess', d.id).length, '本次发运已登记超收');
    // Goods without title stay in physical custody, outside all saleable lots and valuation.
    return t.create(
      'shopExcess',
      'CUSTODY',
      { ...base, external: normalize(field(b.external, '保管编号')), status: 'QUARANTINE' },
      { qty, location: loc.id, sku: sku.id, ref: d.id, proof, file: await x.file(shop) },
    );
  }
  if (task === 'returnExcess') {
    const d = t.current('shopExcess', 'CUSTODY');
    own(t, d, shop);
    t.independent(d, 'pos');
    t.right('receive', x.user(d.author));
    t.item(d.data.sku, 'sku');
    ensure(d.data.location === loc.id, '保管地点变更');
    const back = await t.create(
      'excessBack',
      'POSTED',
      { ...base, external: normalize(field(b.external, '退回回执')) },
      { qty: n(d), location: loc.id, sku: d.data.sku, ref: d.id, proof, file: await x.file(shop) },
    );
    await x.change(d, 'CLOSED', { reviewer: a.id, signProof: proof, receipt: back.id });
    return back;
  }
  if (task === 'receiveStock') {
    const d = x.current('t.restockOut', 'POSTED');
    own(t, d, shop);
    ensure(d.anchor === s.supply && d.data.target === loc.id, '非本店在途');
    x.independent(a.id, d.author);
    t.right('receive');
    t.location(loc.id, 'receive');
    const l = t.lots.find((row) => row.id === d.data.lot)!;
    const sku = t.item(l.sku, 'sku'),
      qty = packs(b.qty, l.origin.ratio),
      done = total(t.by('restockIn', d.id));
    const value = allocation(BigInt(meta(d).cost), n(d), done, qty),
      lot = freshLot(),
      status = safe(t, l) ? 'AVAILABLE' : 'QUARANTINE';
    const r = await t.move(
      'restockIn',
      { ...base, external: field(b.external, '签收流水'), amount: String(value), status },
      { sku: l.sku, location: loc.id, ref: d.id, lot, qty, proof },
      [move(lot, loc.id, qty, status)],
      {
        sku,
        production: l.production,
        expires: l.expires,
        origin: { ...l.origin, previous: l.id },
        amount: value,
      },
    );
    await t.post(r, 'STOCK', 'TRANSIT', value, { lot });
    if (done + qty === n(d)) {
      await x.change(d, 'CLOSED', { receiver: a.id });
      const req = t.docs.find((o) => o.id === d.data.ref)!;
      if (req.stage === 'SENT' && t.by('restockOut', req.id).every((o) => o.stage === 'CLOSED'))
        await x.change(req, 'CLOSED', { receiver: a.id });
    }
    return r;
  }
  if (task === 'shopLoss' || task === 'approveShopLoss') {
    const req = supervisor ? t.current('shrink', 'PENDING') : null;
    if (req) {
      own(t, req, shop);
      t.independent(req, 'pos');
      t.right('post');
    }
    const l = t.lot(req?.data.lot || b.lot, false),
      qty = req ? n(req) : units(b.qty);
    await t.available(l, loc.id, qty);
    if (!req)
      return t.create('shrink', 'PENDING', base, {
        lot: l.id,
        sku: l.sku,
        location: loc.id,
        qty,
        proof,
        file: await x.file(loc),
      });
    ensure(units(b.qty) === qty, '复点与申请不符');
    const amount = await outgoingCost(t, l, qty);
    await x.change(req, 'APPROVED', { reviewer: a.id, signProof: proof });
    const loss = await t.move(
      'loss',
      { ...base, amount: String(amount) },
      { lot: l.id, sku: l.sku, location: loc.id, qty, proof, ref: req.id },
      [move(l.id, loc.id, -qty)],
    );
    await t.post(loss, 'LOSS', 'STOCK', amount, { lot: l.id });
    return loss;
  }
  const current = t
    .by('shift')
    .find((d) => meta(d).shop === shop.id && ['OPEN', 'COUNTED', 'DIFFERENCE'].includes(d.stage));
  if (task === 'openShift') {
    ensure(!current, '门店已有未结班次');
    for (const id of [s.till, s.clearing]) {
      const r = t.item(id, 'cash');
      ensure(
        r.data.currency === t.currency && t.by('open').some((o) => o.anchor === id && o.stage === 'POSTED'),
        '须先核准本币账户期初',
      );
    }
    const opening = t.amount(b.float, true);
    ensure(opening === spendable(t, s.till), '备用金与现金账不符');
    return t.create(
      'shift',
      'OPEN',
      { ...base, float: String(opening), account: s.till, clearing: s.clearing },
      { proof },
    );
  }
  ensure(current, '请先开班');
  const shift = current;
  if (task === 'sealShift') {
    const d = t.current('shift', 'COUNTED', 'DIFFERENCE');
    ensure(d.id === shift.id, '非当前班次');
    t.independent(d, 'pos');
    const expected = shiftTotals(t, d);
    ensure(
      expected.expected === meta(d).expected &&
        expected.expected === String(t.amount(b.actual, true)) &&
        spendable(t, s.till) === BigInt(expected.expected),
      '复点、资金与应交不符，请先核清',
    );
    return x.change(d, 'SEALED', { reviewer: a.id, signProof: proof });
  }
  ensure(shift.stage === 'OPEN' && (supervisor || shift.author === a.id), '请使用本人的在班终端', 403);
  if (task === 'countShift') {
    ensure(t.current('shift', 'OPEN').id === shift.id, '班次已变');
    ensure(
      !t.by('retailBack').some((o) => meta(o).shop === shop.id && !t.by('retailRefund', o.id).length),
      '尚有未结原路退款',
    );
    ensure(
      !t.docs.some(
        (d) => d.data.trade?.shop === shop.id && ['HELD', 'VERIFY', 'REFUND', 'PENDING'].includes(d.stage),
      ),
      '有待核支付、退货或未决单据',
    );
    const sums = shiftTotals(t, shift),
      actual = t.amount(b.actual, true),
      difference = actual - BigInt(sums.expected);
    return x.change(shift, difference ? 'DIFFERENCE' : 'COUNTED', {
      proof,
      file: difference ? await x.file(loc) : undefined,
      trade: { ...meta(shift), ...sums, actual: String(actual), difference: String(difference) },
    });
  }
  const basis: Fields = { ...base, shift: shift.id };
  if (task === 'ticket') {
    const shelf = t.item(b.shelf, 'shelf', 'pos'),
      l = t.lot(b.lot);
    ensure(
      shelf.data.shop === shop.id &&
        shelf.data.sku === l.sku &&
        l.origin.parent &&
        !l.origin.wip &&
        l.amount !== null,
      '非本店价目或未完成品',
    );
    const qty = packs(b.qty, l.origin.ratio),
      price = t.amount(shelf.data.retailPrice),
      amount = price * BigInt(qty);
    await t.available(l, loc.id, qty);
    const tender = t.amount(b.tender, true),
      electronic = t.amount(b.electronic, true);
    ensure(
      electronic <= amount && tender >= amount - electronic && (tender === 0n || electronic < amount),
      '票面、现金或找零不符',
    );
    if (electronic)
      ensure(
        (await x.db.query('SELECT 1 FROM r3_merchant WHERE shop=$1', [shop.id])).length,
        '未核准电子渠道，仅可现金演练',
      );
    const held = await t.move(
      'ticket',
      {
        ...basis,
        external: normalize(field(b.external, '收银交易号')),
        shelf: shelf.id,
        sv: String(shelf.version),
        amount: String(amount),
        price: String(price),
        tender: String(tender),
        change: String(tender + electronic - amount),
        electronic: String(electronic),
        cash: String(amount - electronic),
      },
      { proof, location: loc.id, lot: l.id, sku: l.sku, qty },
      [move(l.id, loc.id, -qty), move(l.id, loc.id, qty, 'RESERVED')],
    );
    return x.change(held, electronic ? 'VERIFY' : 'HELD', {});
  }
  if (task === 'checkout' || task === 'voidTicket') {
    const d = t.current('ticket', 'VERIFY', 'HELD'),
      v = meta(d);
    own(t, d, shop);
    ensure(d.author === a.id && v.shift === shift.id, '收银身份或班次有误', 403);
    const l = t.lot(d.data.lot, false),
      qty = n(d),
      electronic = BigInt(v.electronic);
    const result = await channel(t, shop, d, electronic, 'PAY');
    if (electronic) ensure(result, '渠道结果待核，请查原票');
    const recalled = t.by('recall', l.origin.report).length > 0;
    if (!recalled) await t.available(l, loc.id, qty, 'RESERVED');
    if (task === 'voidTicket') {
      if (result?.outcome === 'CONFIRMED') {
        t.right('pay');
        t.right('treasury');
        accountOf(t, s.clearing);
        const reversal = await channel(t, shop, d, electronic, 'REFUND');
        ensure(reversal?.outcome === 'CONFIRMED', '已扣款，请等待原路退回确认');
        basis.providerRef = reversal.reference;
        basis.paymentReference = result.reference;
      }
      await x.change(d, 'VOID', { reason: proof });
      if (recalled)
        return t.create('voidTicket', 'POSTED', basis, {
          ref: d.id,
          lot: l.id,
          sku: l.sku,
          location: loc.id,
          qty,
          proof,
        });
      return t.move('voidTicket', basis, { ref: d.id, lot: l.id, sku: l.sku, location: loc.id, qty, proof }, [
        move(l.id, loc.id, -qty, 'RESERVED'),
        move(l.id, loc.id, qty, safe(t, l) ? 'AVAILABLE' : 'QUARANTINE'),
      ]);
    }
    ensure(!recalled && (!result || result.outcome === 'CONFIRMED'), '已召回或渠道失败');
    // The approved shelf version and price were captured when this ticket was reserved.
    ensure(safe(t, l), '安全依据已变化，请冲正原支付');
    const cost = await outgoingCost(t, l, qty);
    const sale = await t.move(
      'retail',
      { ...v, external: d.code, cost: String(cost), ...(result ? { providerRef: result.reference } : {}) },
      { ref: d.id, location: loc.id, sku: l.sku, lot: l.id, qty, proof },
      [move(l.id, loc.id, -qty, 'RESERVED')],
    );
    for (const [account, amount] of [
      [s.till, BigInt(v.cash)],
      [s.clearing, electronic],
    ] as const)
      await t.post(sale, 'CASH', 'SALES', amount, { account, lot: l.id });
    await t.post(sale, 'COGS', 'STOCK', cost, { lot: l.id });
    await x.change(d, 'CLOSED', { ref: sale.id });
    return sale;
  }
  if (task === 'returnTicket') {
    const sale = t.current('retail', 'POSTED');
    own(t, sale, shop);
    const l = t.lot(sale.data.lot, false),
      qty = packs(b.qty, l.origin.ratio);
    const done = total(t.by('retailBack', sale.id));
    ensure(!t.by('shopReturn', sale.id).some((r) => r.stage === 'PENDING'), '已有待审退货');
    const cash = allocation(BigInt(meta(sale).cash), n(sale), done, qty),
      amount = BigInt(meta(sale).price) * BigInt(qty);
    return t.create(
      'shopReturn',
      'PENDING',
      {
        ...basis,
        external: normalize(field(b.external, '退货凭据')),
        cash: String(cash),
        electronic: String(amount - cash),
        amount: String(amount),
        cost: String(allocation(BigInt(meta(sale).cost), n(sale), done, qty)),
      },
      { ref: sale.id, sku: l.sku, location: loc.id, lot: l.id, qty, proof, file: await x.file(loc) },
    );
  }
  if (task === 'authorizeBack') {
    const d = t.current('shopReturn', 'PENDING');
    own(t, d, shop);
    t.independent(d, 'pos');
    t.right('post');
    t.location(loc.id, 'post');
    ensure(meta(d).shift === shift.id, '非本班操作');
    const l = t.lot(d.data.lot, false),
      qty = n(d);
    const back = await t.move(
      'retailBack',
      { ...meta(d), external: d.code },
      { ref: d.data.ref, location: loc.id, lot: l.id, sku: l.sku, qty, proof },
      [move(l.id, loc.id, qty, 'QUARANTINE')],
    );
    await t.post(back, 'SALES', 'DUE_OUT', BigInt(meta(d).amount), { lot: l.id });
    await t.post(back, 'STOCK', 'COGS', BigInt(meta(d).cost), { lot: l.id });
    await x.change(d, 'APPROVED', { reviewer: a.id, signProof: proof });
    return back;
  }
  ensure(task === 'payBack', '未知门店动作', 400);
  const d = t.current('retailBack', 'POSTED'),
    v = meta(d);
  own(t, d, shop);
  ensure(v.shift === shift.id && !t.by('retailRefund', d.id).length, '原班已结或已退款');
  t.right('pay');
  t.right('treasury');
  accountOf(t, s.till);
  accountOf(t, s.clearing);
  const cash = BigInt(v.cash),
    electronic = BigInt(v.electronic),
    result = await channel(t, shop, d, electronic, 'REFUND');
  ensure(!electronic || result?.outcome === 'CONFIRMED', '原路退款待核');
  ensure(cash <= spendable(t, s.till) && electronic <= spendable(t, s.clearing), '账户可退余额不足');
  const r = await t.create(
    'retailRefund',
    'POSTED',
    {
      ...basis,
      amount: v.amount,
      cash: v.cash,
      electronic: v.electronic,
      external: field(b.external, '退款回执'),
      ...(result ? { providerRef: result.reference } : {}),
    },
    { ref: d.id, proof, file: await x.file(loc) },
  );
  await t.post(r, 'DUE_OUT', 'CASH', cash, { account: s.till, debt: d.id });
  await t.post(r, 'DUE_OUT', 'CASH', electronic, { account: s.clearing, debt: d.id });
  return r;
}
