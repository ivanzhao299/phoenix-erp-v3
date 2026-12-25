import { ensure, field } from './core';
import { Doc, plus, units } from './operations-store';
import { allocation, balance, Business, meta, move, n, total } from './trade-store';
import { outgoingCost } from './retail';
import { withdrawal } from './conversion';

function commitment(t: Business, d: Doc) {
  const shipped = t.by('ship', d.id),
    signed = t.by('signed').filter((s) => shipped.some((o) => o.id === s.data.ref));
  return n(d) - total(signed);
}
function credit(t: Business, party: string, increment: bigint) {
  const c = t.item(party, 'customer');
  const due = balance(
    t.facts.filter((f) => f.party === party),
    'AR',
  );
  const promised = t
    .by('sale')
    .filter((d) => d.stage === 'APPROVED' && meta(d).party === party)
    .reduce((p, d) => p + BigInt(commitment(t, d)) * BigInt(meta(d).price), 0n);
  ensure(
    c.data.currency === t.currency &&
      +c.data.term <= 3650 &&
      due + promised + increment <= t.amount(c.data.credit, true),
    '授信待复核或结算条件不满足',
  );
}
function packQty(v: unknown, pieces: string, zero = false) {
  const q = units(v, zero);
  ensure(q % Number(pieces) === 0, '仅允许完整包装');
  return q;
}
export async function fulfilment(t: Business) {
  const { x, w } = t,
    { b, a } = x,
    proof = field(b.proof, '依据');
  if (b.task === 'sale') {
    t.right('sell');
    const price = t.item(b.priceId, 'price'),
      party = t.item(price.data.customer, 'customer'),
      sku = t.item(price.data.sku, 'sku');
    const pack = t.item(sku.data.pack, 'pack');
    ensure(sku.data.use === '包装成品', '仅可销售成品');
    const qty = packQty(b.qty, pack.data.pieces),
      unit = t.amount(price.data.unitPrice),
      amount = unit * BigInt(qty);
    credit(t, party.id, amount);
    return t.create(
      'sale',
      'PENDING',
      {
        party: party.id,
        pv: String(party.version),
        priceId: price.id,
        priceVersion: String(price.version),
        price: String(unit),
        amount: String(amount),
        pieces: pack.data.pieces,
        external: field(b.external, '客户订单号'),
      },
      { sku: sku.id, qty, proof },
    );
  }
  if (['approveSale', 'reserve', 'cancel', 'load', 'ship'].includes(String(b.task))) {
    const loading = b.task === 'load',
      shipping = b.task === 'ship',
      cancelling = b.task === 'cancel';
    const load = shipping ? t.current('load', 'PENDING') : null;
    const res =
      loading || cancelling
        ? t.current('reserve', 'POSTED')
        : load
          ? x.get(load.data.ref, 't.reserve', ['POSTED'])
          : null;
    const sale = res
      ? x.get(res.data.ref, 't.sale', ['APPROVED'])
      : t.current('sale', b.task === 'approveSale' ? 'PENDING' : 'APPROVED');
    const v = meta(sale);
    const role = b.task === 'approveSale' ? 'confirm' : shipping ? 'deliver' : 'post';
    t.right(role);
    if (!cancelling) {
      const p = t.item(v.priceId, 'price'),
        party = t.item(v.party, 'customer');
      ensure(v.priceVersion === String(p.version) && v.pv === String(party.version), '价目或客户版本已变化');
      credit(t, party.id, b.task === 'approveSale' ? BigInt(v.amount) : 0n);
    }
    if (b.task === 'approveSale') {
      t.right('sell');
      t.independent(sale, 'sell');
      return x.change(sale, 'APPROVED', { reviewer: a.id, signProof: proof });
    }
    const l = t.lot(res?.data.lot || b.lot, !cancelling),
      loc = t.location(res?.data.location || b.location, role, '成品');
    ensure(
      l.sku === sale.data.sku &&
        l.amount !== null &&
        l.origin.parent &&
        !l.origin.wip &&
        Number(l.origin.ratio) === Number(v.pieces),
      '须为有成本的匹配包装批',
    );
    const qty = packQty(load ? n(load) : b.qty, v.pieces);
    const allocated = (o: Doc) =>
      total(
        [...t.by('ship', sale.id), ...t.by('cancel', o.id)].filter(
          (e) => e.data.ref === o.id || meta(e).reserve === o.id,
        ),
      );
    if (!res) {
      await t.available(l, loc.id, qty);
      const held = t.by('reserve', sale.id).reduce((s, r) => s + n(r) - allocated(r), 0);
      const inTransit = t
        .by('ship', sale.id)
        .reduce((s, r) => s + n(r) - total(t.by('signed', r.id)) - total(t.by('back', r.id)), 0);
      ensure(qty + held + inTransit <= commitment(t, sale), '超出未分配承诺量');
      const earlier = t.lots.filter(
        (m) =>
          m.warehouse === w.id &&
          m.sku === l.sku &&
          m.amount !== null &&
          m.expires < l.expires &&
          m.expires > t.day,
      );
      for (const prior of earlier) {
        const [r] = await x.db.query(
          "SELECT 1 FROM inv_batches WHERE lot=$1 AND status='AVAILABLE' AND qty>=$2",
          [prior.id, Number(v.pieces)],
        );
        ensure(!r, '请优先分配临期合格批');
      }
      return t.move(
        'reserve',
        { party: v.party },
        { qty, ref: sale.id, lot: l.id, location: loc.id, sku: l.sku, proof },
        [move(l.id, loc.id, -qty), move(l.id, loc.id, qty, 'RESERVED')],
      );
    }
    const pending = total(t.by('load', res.id).filter((d) => d.stage === 'PENDING' && d.id !== load?.id));
    ensure(qty + pending + allocated(res) <= n(res), '预留不足或已装车');
    await t.available(l, loc.id, qty, 'RESERVED');
    const data = { ref: res.id, location: loc.id, sku: l.sku, lot: l.id, qty, proof };
    if (cancelling) {
      const report = t.docs.find((r) => r.id === l.origin.report),
        flock = t.docs.find((o) => o.id === report?.data.flock);
      const safe = l.expires > t.day && (!report || (!!flock && flock.data.safe! <= report.data.start!));
      return t.move('cancel', { party: v.party }, data, [
        move(l.id, loc.id, -qty, 'RESERVED'),
        move(l.id, loc.id, qty, safe ? 'AVAILABLE' : 'QUARANTINE'),
      ]);
    }
    if (!load) {
      const driver = t.item(b.driver, 'driver'),
        vehicle = t.item(b.vehicle, 'vehicle');
      ensure(driver.data.until >= t.day && Number(vehicle.data.capacity) >= qty, '配送资格或载量不足');
      return t.create(
        'load',
        'PENDING',
        { party: v.party, driver: driver.id, vehicle: vehicle.id, external: field(b.external, '车次号') },
        data,
      );
    }
    t.independent(load, 'post');
    t.location(loc.id, 'post', '成品', x.user(load.author));
    ensure(
      t.item(meta(load).driver, 'driver').data.until >= t.day &&
        Number(t.item(meta(load).vehicle, 'vehicle').data.capacity) >= qty,
      '配送资格或载量失效',
    );
    const amount = await outgoingCost(t, l, qty);
    await x.change(load, 'DISPATCHED', { reviewer: a.id, signProof: proof });
    const ship = await t.move(
      'ship',
      {
        reserve: res.id,
        load: load.id,
        party: v.party,
        pieces: v.pieces,
        price: v.price,
        cost: String(amount),
      },
      { ...data, ref: sale.id },
      [move(l.id, loc.id, -qty, 'RESERVED')],
    );
    await t.post(ship, 'TRANSIT', 'STOCK', amount, { lot: l.id });
    return ship;
  }
  if (b.task === 'signed' || b.task === 'back') {
    t.right('deliver');
    const d = t.current('ship', 'POSTED'),
      v = meta(d),
      party = t.item(v.party, 'customer');
    const back = b.task === 'back',
      l = t.lot(d.data.lot, false),
      loc = t.location(d.data.location, back ? 'post' : 'read');
    const qty = packQty(b.qty, v.pieces),
      done = total([...t.by('signed', d.id), ...t.by('back', d.id)]);
    const cost = allocation(BigInt(v.cost), n(d), done, qty),
      amount = BigInt(v.price) * BigInt(qty);
    const data = { ref: d.id, lot: l.id, location: loc.id, sku: l.sku, qty, proof, file: await x.file(w) };
    const report = t.docs.find((r) => r.id === l.origin.report),
      flock = t.docs.find((o) => o.id === report?.data.flock);
    const info = {
      party: party.id,
      cost: String(cost),
      exception:
        l.expires <= t.day || (report && (!flock || flock.data.safe! > report.data.start!))
          ? '签收时已到期或受限，需追踪'
          : '',
      external: field(b.external, '签收或拒收凭据号'),
    };
    if (back) {
      t.right('post');
      const o = await t.move('back', info, data, [move(l.id, loc.id, qty, 'QUARANTINE')]);
      await t.post(o, 'STOCK', 'TRANSIT', cost, { lot: l.id });
      return o;
    }
    x.independent(a.id, d.author);
    const o = await t.create(
      'signed',
      'POSTED',
      {
        ...info,
        pieces: v.pieces,
        price: v.price,
        amount: String(amount),
        due: plus(t.day, +party.data.term),
      },
      data,
    );
    await t.post(o, 'AR', 'SALES', amount, { party: party.id, lot: l.id });
    await t.post(o, 'COGS', 'TRANSIT', cost, { lot: l.id });
    return o;
  }
  const pending = b.task === 'approveReturn' ? t.current('adjust', 'PENDING') : null;
  const task = pending ? meta(pending).task : String(b.task);
  ensure(['purchaseBack', 'return', 'discount'].includes(task), '未知逆向动作', 400);
  const buy = task === 'purchaseBack',
    discount = task === 'discount';
  const d = pending
      ? x.get(pending.data.ref, buy ? 't.receipt' : 't.signed', ['POSTED'], pending.data.referenceVersion)
      : t.current(buy ? 'receipt' : 'signed', 'POSTED'),
    v = meta(d);
  ensure(!t.by('fxDebt', d.id).length, '已绑定外币确认，须先处理原币核销和冲销');
  if (meta(d).project) t.item(meta(d).project, 'project');
  const role = buy ? 'buy' : 'sell';
  if (pending) {
    t.right('treasury');
    t.independent(pending, role);
  } else t.right(role);
  const party = t.item(v.party, buy ? 'supplier' : 'customer'),
    l = t.lot(d.data.lot, false);
  const qty = pending ? n(pending) : discount ? 0 : buy ? gramsStrict(b.kg) : packQty(b.qty, v.pieces);
  const kind = task;
  const prior = t.by(kind, d.id),
    done = total(prior);
  const amount = discount
    ? pending
      ? BigInt(meta(pending).amount)
      : t.amount(b.amount)
    : allocation(BigInt(v.amount), n(d), done, qty);
  const previous = [...t.by('discount', d.id), ...t.by('return', d.id), ...t.by('purchaseBack', d.id)].reduce(
    (s, o) => s + BigInt(meta(o).amount),
    0n,
  );
  ensure(previous + amount <= BigInt(v.amount) && amount > 0n, '累计冲减超过原金额');
  const cost = discount ? 0n : buy ? withdrawal(t, l, qty) : allocation(BigInt(v.cost), n(d), done, qty);
  ensure(!buy || amount === cost, '退货成本存在尾差，须独立复核');
  if (!pending) {
    if (!discount) t.location(d.data.location, 'read');
    return t.create(
      'adjust',
      'PENDING',
      {
        ...(v.project ? { project: v.project } : {}),
        task,
        party: party.id,
        amount: String(amount),
        cost: String(cost),
        external: field(b.external, '退单或折让凭据号'),
      },
      {
        ref: d.id,
        referenceVersion: d.version,
        qty,
        lot: l.id,
        sku: l.sku,
        proof,
        location: d.data.location,
        file: await x.file(w),
      },
    );
  }
  ensure(meta(pending).amount === String(amount) && meta(pending).cost === String(cost), '冲减依据变化');
  t.item(v.party, buy ? 'supplier' : 'customer', 'read', x.user(pending.author));
  t.item(l.sku, 'sku', 'read', x.user(pending.author));
  const facts = t.facts.filter((f) => f.debt === d.id);
  ensure(!t.by('payment', d.id).some((p) => ['PENDING', 'APPROVED'].includes(p.stage)), '有未完成核销申请');
  const open = buy ? -balance(facts, 'AP') : balance(facts, 'AR'),
    offset = open < amount ? open : amount;
  const info = { ...meta(pending), request: pending.id };
  const data = { ref: d.id, sku: l.sku, lot: l.id, qty, proof, location: d.data.location };
  await x.change(pending, 'POSTED', { reviewer: a.id, signProof: proof });
  let o: Doc;
  if (discount) o = await t.create(kind, 'POSTED', info, data);
  else {
    t.right('post');
    const loc = t.location(data.location, 'post');
    if (buy) await t.available(l, loc.id, qty);
    o = await t.move(kind, info, data, [
      move(l.id, loc.id, buy ? -qty : qty, buy ? 'AVAILABLE' : 'QUARANTINE'),
    ]);
  }
  const opts = { party: party.id, lot: l.id };
  await t.post(o, buy ? 'AP' : 'SALES', buy ? 'STOCK' : 'AR', offset, { ...opts, debt: d.id });
  await t.post(o, buy ? 'DUE_IN' : 'SALES', buy ? 'STOCK' : 'DUE_OUT', amount - offset, opts);
  if (!buy && !discount) await t.post(o, 'STOCK', 'COGS', cost, opts);
  return o;
}
function gramsStrict(v: unknown) {
  return units(Number(fixed(v, 3)));
}
import { fixed } from './trade-store';
