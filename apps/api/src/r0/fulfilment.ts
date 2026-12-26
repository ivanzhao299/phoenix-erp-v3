import { ensure, field } from './core';
import { Doc, plus, units } from './operations-store';
import { allocation, balance, Business, meta, move, n, total } from './trade-store';
import { outgoingCost } from './trade-store';

function commitment(t: Business, d: Doc) {
  const shipped = t.by('ship', d.id),
    signed = t.by('signed').filter((s) => shipped.some((o) => o.id === s.data.ref));
  return n(d) - total(signed);
}
// Reserved stock remains committed while loaded. A refusal releases the sales commitment for reshipment.
export function remaining(t: Business, d: Doc, exceptLoad?: string): number | undefined {
  if (d.kind === 't.ship') return n(d) - total(t.by('signed', d.id)) - total(t.by('back', d.id));
  if (d.kind === 't.reserve')
    return n(d) - total(t.by('cancel', d.id)) - total(t.by('load', d.id).filter((o) => o.id !== exceptLoad));
  if (d.kind === 't.sale' && d.stage === 'APPROVED') {
    const held = t.by('reserve', d.id).reduce((sum, r) => sum + n(r) - total(t.by('cancel', r.id)), 0);
    return n(d) - held + t.by('ship', d.id).reduce((sum, s) => sum + total(t.by('back', s.id)), 0);
  }
  return undefined;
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
  if (b.task === 'rejectSale') {
    t.right('confirm');
    t.right('sell');
    return t.reject(t.visibleCurrent('sale', 'PENDING'), proof);
  }
  if (b.task === 'cancelLoad') {
    t.right('deliver');
    const d = t.visibleCurrent('load', 'PENDING');
    t.location(d.data.location, 'deliver', '成品');
    return t.reject(d, proof);
  }
  if (b.task === 'sale') {
    t.right('sell');
    const price = t.item(b.priceId, 'price', 'sell'),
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
        skuVersion: String(sku.version),
        packVersion: String(pack.version),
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
    const load = shipping ? t.visibleCurrent('load', 'PENDING') : null;
    const res =
      loading || cancelling
        ? t.visibleCurrent('reserve', 'POSTED')
        : load
          ? x.get(load.data.ref, 't.reserve', ['POSTED'])
          : null;
    const sale = res
      ? x.get(res.data.ref, 't.sale', ['APPROVED'])
      : t.visibleCurrent('sale', b.task === 'approveSale' ? 'PENDING' : 'APPROVED');
    ensure(
      [sale, res, load].every((d) => !d || (d.company === w.company && d.anchor === w.id)),
      '原单仓库不匹配',
      403,
    );
    const v = meta(sale);
    const role = b.task === 'approveSale' ? 'confirm' : shipping ? 'deliver' : 'post';
    t.right(role);
    if (!cancelling) {
      const p = t.item(v.priceId, 'price'),
        party = t.item(v.party, 'customer');
      ensure(v.priceVersion === String(p.version) && v.pv === String(party.version), '价目或客户版本已变化');
      const sku = t.item(sale.data.sku, 'sku'),
        pack = t.item(sku.data.pack, 'pack');
      ensure(
        p.data.customer === party.id &&
          p.data.sku === sku.id &&
          String(sku.version) === v.skuVersion &&
          String(pack.version) === v.packVersion &&
          pack.data.pieces === v.pieces,
        '销售计量或价目已变化',
      );
      credit(t, party.id, b.task === 'approveSale' ? BigInt(v.amount) : 0n);
    }
    if (b.task === 'approveSale') {
      t.right('sell');
      t.item(v.priceId, 'price', 'sell');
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
    if (!res) {
      await t.available(l, loc.id, qty);
      ensure(qty <= remaining(t, sale)!, '超出未分配承诺量');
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
        if (!prior.origin.parent || prior.origin.wip || !r) continue;
        const report = t.docs.find((d) => d.id === prior.origin.report);
        const flock = t.docs.find((d) => d.id === report?.data.flock);
        if (
          prior.origin.report &&
          (!report ||
            !flock ||
            !flock.data.file ||
            flock.data.safe! > report.data.start! ||
            t.by('recall', report.id).length)
        )
          continue;
        ensure(false, '请优先分配临期合格批');
      }
      return t.move(
        'reserve',
        { party: v.party },
        { qty, ref: sale.id, lot: l.id, location: loc.id, sku: l.sku, proof },
        [move(l.id, loc.id, -qty), move(l.id, loc.id, qty, 'RESERVED')],
      );
    }
    ensure(qty <= remaining(t, res, load?.id)!, '预留不足或已装车');
    await t.available(l, loc.id, qty, 'RESERVED');
    const data = { ref: res.id, location: loc.id, sku: l.sku, lot: l.id, qty, proof };
    if (cancelling) {
      const report = t.docs.find((r) => r.id === l.origin.report),
        flock = t.docs.find((o) => o.id === report?.data.flock);
      const safe =
        l.expires > t.day &&
        (!l.origin.report ||
          (!!report &&
            !!flock &&
            !!flock.data.file &&
            flock.data.safe! <= report.data.start! &&
            !t.by('recall', report.id).length));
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
        priceId: v.priceId,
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
    const d = t.visibleCurrent('ship', 'POSTED'),
      v = meta(d),
      party = t.item(v.party, 'customer');
    const back = b.task === 'back',
      l = t.lot(d.data.lot, false),
      loc = t.location(d.data.location, 'deliver', '成品');
    t.location(loc.id, 'attachment', '成品');
    if (back) t.location(loc.id, 'post', '成品');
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
    t.right('deliver', x.user(d.author));
    t.location(loc.id, 'deliver', '成品', x.user(d.author));
    const o = await t.create(
      'signed',
      'POSTED',
      {
        ...info,
        pieces: v.pieces,
        priceId: v.priceId,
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
  ensure(false, '未知销售动作', 400);
}
