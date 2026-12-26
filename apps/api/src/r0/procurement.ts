import { ensure, field } from './core';
import { calendar, plus } from './operations-store';
import { Business, allocation, fixed, grams, meta, move, n, total, freshLot } from './trade-store';

export async function procurement(t: Business) {
  const { x, w } = t,
    { b, a } = x;
  const proof = field(b.proof, '依据');
  const kg = () => grams(b.kg);
  const supplier = (id: unknown, version?: string) => {
    const s = t.item(id, 'supplier');
    ensure(
      s.data.currency === t.currency &&
        (!version || version === String(s.version)) &&
        (!s.data.qualification || s.data.qualification >= t.day) &&
        +s.data.term <= 3650,
      '供应商版本、账期、资质或币种不符',
    );
    return s;
  };
  if (b.task === 'rejectRequest' || b.task === 'rejectOrder') {
    t.right('confirm');
    if (b.task === 'rejectOrder') t.right('buy');
    return t.reject(t.visibleCurrent(b.task === 'rejectRequest' ? 'request' : 'order', 'PENDING'), proof);
  }
  if (b.task === 'request') {
    t.right('buy');
    const sku = t.item(b.sku, 'sku'),
      m = t.item(sku.data.material, 'material'),
      project = t.item(b.project, 'project');
    ensure(
      sku.data.use === '采购及生产领用' &&
        m.data.unit === 'kg' &&
        m.data.type === '饲料' &&
        Number.isInteger(+m.data.expiry) &&
        +m.data.expiry > 0 &&
        +m.data.expiry <= 3650,
      '首批仅开放已定义效期的公斤饲料',
    );
    const count = fixed(b.quantity, 3),
      ratio = fixed(m.data.ratio, 6);
    ensure(
      (m.data.purchaseUnit === 'kg' || count % 1000n === 0n) && (count * ratio) % 1000000n === 0n,
      '采购单位或换算精度错误',
    );
    const qty = Number((count * ratio) / 1000000n);
    ensure(Number.isSafeInteger(qty) && qty > 0 && qty <= 99999999, '采购量超过单行上限');
    return t.create(
      'request',
      'PENDING',
      {
        project: project.id,
        unit: m.data.purchaseUnit,
        quantity: String(b.quantity),
        ratio: m.data.ratio,
        material: m.id,
        mv: String(m.version),
        sv: String(sku.version),
      },
      { sku: sku.id, qty, proof },
    );
  }
  if (b.task === 'approveRequest' || b.task === 'order') {
    const authorize = b.task === 'approveRequest',
      r = t.visibleCurrent('request', authorize ? 'PENDING' : 'APPROVED');
    const role = authorize ? 'confirm' : 'buy';
    t.right(role);
    t.item(meta(r).project, 'project');
    const sku = t.item(r.data.sku, 'sku'),
      m = t.item(meta(r).material, 'material');
    ensure(String(m.version) === meta(r).mv && String(sku.version) === meta(r).sv, '申请计量已变化');
    if (authorize) {
      t.independent(r, 'buy');
      return x.change(r, 'APPROVED', { reviewer: a.id, signProof: proof });
    }
    t.right('confirm', x.user(r.data.reviewer));
    const qty = kg(),
      s = supplier(b.party);
    ensure(total(t.by('order', r.id)) + qty <= n(r), '超过剩余申请量');
    const price = fixed(b.price, 6),
      gross = (price * BigInt(qty) * 10n ** BigInt(t.digits) + 500000000n) / 1000000000n;
    const tax = t.amount(b.tax, true),
      freight = t.amount(b.freight, true);
    ensure(gross > 0n && tax <= gross && t.amount(b.gross) === gross, '含税金额或税额不符');
    return t.create(
      'order',
      'PENDING',
      {
        ...meta(r),
        party: s.id,
        pv: String(s.version),
        price: String(b.price),
        gross: String(gross),
        tax: String(tax),
        freight: String(freight),
        amount: String(gross + freight),
      },
      { qty, sku: sku.id, ref: r.id, proof, file: await x.file(w) },
    );
  }
  if (b.task === 'approveOrder' || b.task === 'arrival') {
    const auth = b.task === 'approveOrder',
      order = t.visibleCurrent('order', auth ? 'PENDING' : 'APPROVED'),
      o = meta(order);
    t.right(auth ? 'confirm' : 'receive');
    if (auth) t.right('buy');
    supplier(o.party, o.pv);
    t.item(o.project, 'project');
    ensure(
      String(t.item(order.data.sku, 'sku').version) === o.sv &&
        String(t.item(o.material, 'material').version) === o.mv,
      '订单计量已变化',
    );
    if (auth) {
      t.independent(order, 'buy');
      return x.change(order, 'APPROVED', { reviewer: a.id, signProof: proof });
    }
    t.right('confirm', x.user(order.data.reviewer));
    t.right('buy', x.user(order.data.reviewer));
    const location = t.location(b.location, 'receive', '原料').id,
      qty = kg(),
      production = field(b.production, '生产日');
    const m = t.item(o.material, 'material'),
      day = calendar(x.c, w, x.now).inventory;
    ensure(
      /^\d{4}-\d\d-\d\d$/.test(production) &&
        Number.isFinite(Date.parse(production)) &&
        plus(production, 0) === production &&
        production <= day &&
        plus(production, +m.data.expiry) > day,
      '生产日或效期错误',
    );
    const used = t
      .by('arrival', order.id)
      .reduce((p, d) => p + (d.stage === 'POSTED' ? Number(meta(d).accepted) : Number(meta(d).expected)), 0);
    const expected = Math.min(qty, n(order) - used);
    ensure(expected > 0, '订单已足量到货');
    return t.create(
      'arrival',
      'CUSTODY',
      {
        project: o.project,
        party: o.party,
        expected: String(expected),
        extra: String(qty - expected),
        external: field(b.external, '到货单号'),
        production,
      },
      { qty, location, sku: order.data.sku, ref: order.id, proof },
    );
  }
  if (b.task === 'inspectBuy') {
    const d = t.visibleCurrent('arrival', 'CUSTODY'),
      qty = grams(b.kg, true);
    t.right('inspect');
    t.item(meta(d).project, 'project');
    t.item(meta(d).party, 'supplier');
    t.item(d.data.sku, 'sku');
    t.location(d.data.location, 'attachment', '原料');
    t.location(d.data.location, 'inspect', '原料');
    t.location(d.data.location, 'receive', '原料', x.user(d.author));
    t.independent(d, 'receive');
    ensure(qty <= Number(meta(d).expected), '合格量不可含超收');
    return x.change(d, 'CHECKED', {
      trade: { ...meta(d), accepted: String(qty), rejected: String(Number(meta(d).expected) - qty) },
      reviewer: a.id,
      signProof: proof,
      file: await x.file(w),
    });
  }
  if (b.task === 'returnCustody') {
    t.right('receive');
    const d = t.visibleCurrent('arrival', 'POSTED');
    t.location(d.data.location, 'receive');
    const qty = n(d) - Number(meta(d).accepted);
    ensure(qty > 0 && !t.by('custodyBack', d.id).length, '无待退保管量');
    return t.create(
      'custodyBack',
      'POSTED',
      { party: meta(d).party, project: meta(d).project, external: field(b.external, '退交单号') },
      { ref: d.id, sku: d.data.sku, qty, proof, location: d.data.location },
    );
  }
  ensure(b.task === 'accept', '未知验收动作', 400);
  const d = t.visibleCurrent('arrival', 'CHECKED'),
    o = x.get(d.data.ref, 't.order', ['APPROVED']),
    v = meta(o),
    qty = Number(meta(d).accepted);
  t.right('accept');
  t.right('post');
  x.independent(a.id, d.author, d.data.reviewer);
  t.right('inspect', x.user(d.data.reviewer));
  t.right('receive', x.user(d.author));
  const loc = t.location(d.data.location, 'post', '原料');
  t.location(loc.id, 'receive', '原料', x.user(d.author));
  t.location(loc.id, 'inspect', '原料', x.user(d.data.reviewer));
  const s = supplier(v.party, v.pv),
    sku = t.item(d.data.sku, 'sku'),
    m = t.item(v.material, 'material');
  t.item(v.project, 'project');
  ensure(v.mv === String(m.version) && v.sv === String(sku.version), '验收引用已变化');
  ensure(
    o.anchor === w.id &&
      o.company === w.company &&
      d.data.sku === o.data.sku &&
      v.party === meta(d).party &&
      v.project === meta(d).project,
    '到货与订单不符',
  );
  const done = total(t.by('receipt', o.id)),
    amount = allocation(BigInt(v.amount), n(o), done, qty);
  await x.change(d, 'POSTED', { signer: a.id, reason: proof });
  if (!qty) return d;
  ensure(amount > 0n, '本次金额过小，请合并验收');
  const lot = freshLot(),
    production = meta(d).production,
    expires = plus(production, +m.data.expiry);
  const r = await t.move(
    'receipt',
    {
      party: s.id,
      pv: v.pv,
      project: v.project,
      arrival: d.id,
      amount: String(amount),
      tax: String(allocation(BigInt(v.tax), n(o), done, qty)),
      freight: String(allocation(BigInt(v.freight), n(o), done, qty)),
      due: plus(t.day, +s.data.term),
    },
    { sku: sku.id, location: loc.id, lot, ref: o.id, qty, proof },
    [move(lot, loc.id, qty)],
    {
      sku,
      production,
      expires,
      origin: { unit: 'g', ratio: v.ratio, purchaseUnit: v.unit, materialVersion: m.version },
      amount,
    },
  );
  await t.post(r, 'STOCK', 'AP', amount, { party: s.id, lot });
  return r;
}
