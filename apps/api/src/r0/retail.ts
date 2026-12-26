import { ensure, field, Fields, Item, normalize } from './core';
import { Business, Lot, move, meta, n, outgoingCost } from './trade-store';
import { calendar, Doc, units, plus, Operations, operationVisible } from './operations-store';
import { accountOf } from './reverse-settlement';
import { spendable } from './trade-rules';
import { installed, trialEnabled } from './trial-registry';

export async function retailBoard(x: Operations) {
  ensure(await installed(x.db), '门店未安装', 403);
  const w = x.item(x.b.warehouse, 'warehouse');
  const shop = x.item(x.b.shop, 'shop', w.company);
  ensure(shop.data.warehouse === w.id, '门店与仓库不匹配', 403);
  x.right(shop, 'read');
  x.right(w, 'read');
  const enabled = await trialEnabled(x.db, '31');
  const docs = x.docs.filter(d => d.anchor === w.id && d.company === w.company && d.data.trade?.module === '31' &&
    meta(d).shop === shop.id && operationVisible(x.c, x.a, d, x.docs));
  ensure(enabled || docs.length, '门店未启用', 403);
  return { enabled, docs: docs.map(d => ({
    id: d.id, code: d.code, stage: d.stage, version: d.version, kind: d.kind,
    amount: meta(d).amount, change: meta(d).change, qty: d.data.qty,
  })) };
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
    report?.kind === 'report' && report.stage === 'CONFIRMED' &&
    flock?.kind === 'flock' && ['ACTIVE', 'CLEAN', 'CLOSED'].includes(flock.stage) &&
    !!flock.data.file &&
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
export async function retail(ops: Operations) {
  ensure(await trialEnabled(ops.db, '31'), '门店未启用', 403);
  const t = await new Business(ops, ops.item(ops.b.warehouse, 'warehouse')).init();
  t.requireOpen();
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
  const supervisor = ['sealShift', 'approveRestock'].includes(task);
  const role = supervisor ? 'shopLead' : 'pos';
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
    x.right(shop, 'pos', x.user(d.author));
    t.item(d.data.sku, 'sku');
    return x.change(d, 'APPROVED', { reviewer: a.id, signProof: proof });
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
    x.right(shop, 'pos', x.user(d.author));
    ensure(d.stage === 'COUNTED' && meta(d).difference === '0' && meta(d).actual === meta(d).expected,
      '首点存在盘差，请先独立核清');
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
    ensure(safe(t, l), '商品不符合销售条件');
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
    const external = normalize(field(b.external, '收银交易号'));
    ensure(!t.docs.some(r => r.kind === 't.ticket' && meta(r).shop === shop.id && meta(r).external === external),
      '本店收银交易号已登记');
    const held = await t.move(
      'ticket',
      {
        ...basis,
        external,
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
    t.item(s.till, 'cash');
    t.item(s.clearing, 'cash');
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
    const shelf = t.item(v.shelf, 'shelf', 'pos');
    ensure(shelf.data.shop === shop.id && shelf.data.sku === l.sku &&
      String(shelf.version) === v.sv && t.amount(shelf.data.retailPrice) === BigInt(v.price),
      '价目已变化，请作废原票后重开');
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
  ensure(false, '未开放的门店动作', 400);
}
