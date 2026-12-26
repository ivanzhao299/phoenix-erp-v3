import { actions } from './catalog';
import { ensure, field } from './core';
import { units } from './operations-store';
import { Business, allocation, balance, grams, meta, move, n, total } from './trade-store';
import { withdrawal } from './conversion';

// Entry points pass only their own source kind. Settlement and refund commands are separate.
export async function adjustment(t: Business, buy: boolean) {
  const { x, w } = t,
    { b } = x;
  const proof = field(b.proof, '依据');
  const review =
    b.task === 'approvePurchaseBack' ||
    b.task === 'approveReturn' ||
    b.task === 'rejectAdjustment' ||
    b.task === 'rejectPurchaseBack';
  const role = actions.find((k) => k === (buy ? 'buy' : 'sell'));
  ensure(role, '尚未开放此类冲减', 403);
  t.right(review ? 'treasury' : role);
  const pending = review ? t.visibleCurrent('adjust', 'PENDING') : undefined;
  const task = pending ? meta(pending).task : String(b.task);
  ensure(buy ? task === 'purchaseBack' : ['return', 'discount'].includes(task), '冲减业务来源不匹配', 403);
  if (pending && (b.task === 'rejectAdjustment' || b.task === 'rejectPurchaseBack'))
    return t.reject(pending, proof);
  const kind = buy ? 'receipt' : 'signed';
  const d = pending
    ? x.get(pending.data.ref, 't.' + kind, ['POSTED'], pending.data.referenceVersion)
    : t.visibleCurrent(kind, 'POSTED');
  ensure(d.anchor === w.id && d.company === w.company, '原单仓库不匹配', 403);
  ensure(!t.by('fxDebt', d.id).length, '原单已绑定外币核销');
  // Historical commercial terms come exclusively from the posted source. Current
  // access is mandatory even if a supplier, customer, project or price was retired.
  // A physical movement still requires active inventory master data.
  const historical = (id: string, kind: string) => {
    const r = x.c.index.get(id);
    ensure(r && r.kind === kind && r.company === w.company, '历史引用不属于本公司', 403);
    return r;
  };
  const v = meta(d),
    discount = task === 'discount',
    party = historical(v.party, buy ? 'supplier' : 'customer'),
    lot = t.lot(d.data.lot, false);
  const author = pending ? x.user(pending.author) : x.a;
  if (pending) t.independent(pending, role);
  for (const who of [x.a, author]) {
    if (v.project) x.right(historical(v.project, 'project'), 'read', who);
    x.right(party, 'read', who);
    t.item(lot.sku, 'sku', 'read', who);
    t.location(d.data.location, 'read', undefined, who);
    if (!buy) x.right(historical(v.priceId, 'price'), who === author ? 'sell' : 'read', who);
  }
  ensure(
    !t.by('adjust', d.id).some((r) => r.stage === 'PENDING' && r.id !== pending?.id),
    '原单有待复核冲减',
  );
  const qty = pending ? n(pending) : discount ? 0 : buy ? grams(b.kg) : units(b.qty);
  if (!buy && !discount) ensure(qty % Number(v.pieces) === 0, '仅允许完整包装');
  const done = total(t.by(task, d.id));
  const amount = discount
    ? pending
      ? BigInt(meta(pending).amount)
      : t.amount(b.amount)
    : allocation(BigInt(v.amount), n(d), done, qty);
  const previous = [...t.by('discount', d.id), ...t.by('return', d.id), ...t.by('purchaseBack', d.id)].reduce(
    (s, o) => s + BigInt(meta(o).amount),
    0n,
  );
  ensure(amount > 0n && previous + amount <= BigInt(v.amount), '累计冲减超过原金额');
  const cost = discount ? 0n : buy ? withdrawal(t, lot, qty) : allocation(BigInt(v.cost), n(d), done, qty);
  ensure(!buy || cost === amount, '退货成本存在尾差，须独立复核');
  const data = { ref: d.id, qty, location: d.data.location, lot: lot.id, sku: lot.sku, proof };
  if (!pending) {
    t.location(data.location, 'attachment');
    return t.create(
      'adjust',
      'PENDING',
      {
        ...(v.project ? { project: v.project } : {}),
        ...(v.priceId ? { priceId: v.priceId } : {}),
        task,
        party: party.id,
        amount: String(amount),
        cost: String(cost),
        external: field(b.external, '退单或折让凭据号'),
      },
      { ...data, referenceVersion: d.version, file: await x.file(w) },
    );
  }
  ensure(meta(pending).amount === String(amount) && meta(pending).cost === String(cost), '冲减依据变化');
  ensure(
    !t
      .by('payment')
      .some(
        (p) =>
          ['PENDING', 'APPROVED'].includes(p.stage) &&
          (p.data.ref === d.id || p.data.allocations?.some((r) => r.debt === d.id)),
      ),
    '存在待核销申请',
  );
  const rows = t.facts.filter((f) => f.debt === d.id);
  const open = buy ? -balance(rows, 'AP') : balance(rows, 'AR');
  ensure(open >= 0n, '原债项余额异常');
  const offset = open < amount ? open : amount;
  const info = { ...meta(pending), request: pending.id };
  await x.change(pending, 'POSTED', { reviewer: x.a.id, signProof: proof });
  let o;
  if (discount) o = await t.create(task, 'POSTED', info, data);
  else {
    t.right('post');
    const loc = t.location(data.location, 'post', buy ? '原料' : '成品');
    if (buy) await t.available(lot, loc.id, qty);
    o = await t.move(task, info, data, [
      move(lot.id, loc.id, buy ? -qty : qty, buy ? 'AVAILABLE' : 'QUARANTINE'),
    ]);
  }
  const opts = { party: party.id, lot: lot.id };
  await t.post(o, buy ? 'AP' : 'SALES', buy ? 'STOCK' : 'AR', offset, { ...opts, debt: d.id });
  await t.post(o, buy ? 'DUE_IN' : 'SALES', buy ? 'STOCK' : 'DUE_OUT', amount - offset, opts);
  if (!buy && !discount) await t.post(o, 'STOCK', 'COGS', cost, opts);
  return o;
}
