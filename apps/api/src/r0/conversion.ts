import { ensure, field, hash } from './core';
import { calendar, plus, units } from './operations-store';
import { Business, allocation, grams, meta, n, total, move, freshLot, Lot } from './trade-store';

function assigned(t: Business, lot: Lot) {
  const issues = [...t.by('issue'), ...t.by('transferOut'), ...t.by('loss')].filter(
    (d) => d.data.lot === lot.id,
  );
  const other = t.docs.filter(
    (d) => ['t.purchaseBack', 't.restore'].includes(d.kind) && d.data.lot === lot.id,
  );
  return {
    qty:
      total(issues) +
      total(other.filter((d) => d.kind === 't.purchaseBack')) -
      total(other.filter((d) => d.kind === 't.restore')),
    value:
      issues.reduce((p, d) => p + BigInt(meta(d).amount), 0n) +
      other.reduce((p, d) => p + (d.kind === 't.restore' ? -1n : 1n) * BigInt(meta(d).amount), 0n),
  };
}
export function withdrawal(t: Business, lot: Lot, qty: number) {
  const prev = assigned(t, lot);
  ensure(lot.amount !== null, '缺少采购成本');
  const desired = allocation(BigInt(lot.amount), lot.qty, 0, prev.qty + qty);
  return desired - prev.value;
}
export async function conversion(t: Business) {
  const { x, w } = t,
    { a, b } = x;
  const proof = field(b.proof, '依据');
  if (b.task === 'issue') {
    t.right('post');
    const l = t.lot(b.lot),
      qty = grams(b.kg),
      loc = t.location(b.location, 'post', '原料');
    const f = x.get(b.flock, 'flock', ['ACTIVE']),
      house = t.item(f.anchor, 'house');
    ensure(
      t.item(house.data.farm, 'farm').data.station === w.data.station && l.origin.unit === 'g',
      '仅可向本场在养群发料',
    );
    await t.available(l, loc.id, qty);
    const amount = withdrawal(t, l, qty);
    const d = await t.move(
      'issue',
      { amount: String(amount) },
      { sku: l.sku, lot: l.id, location: loc.id, qty, flock: f.id, house: house.id, proof },
      [move(l.id, loc.id, -qty)],
    );
    await t.post(d, 'TRANSIT', 'STOCK', amount, { lot: l.id });
    return d;
  }
  if (['fieldReceive', 'consume', 'restore'].includes(String(b.task))) {
    const received = b.task === 'fieldReceive',
      source = t.current(received ? 'issue' : 'fieldReceive', 'POSTED');
    t.right('consume');
    const house = t.item(source.data.house, 'house', 'consume'),
      f = x.get(source.data.flock, 'flock', ['ACTIVE']);
    const day = calendar(x.c, house, x.now).production;
    t.location(source.data.location, 'read');
    t.requireOpen(day);
    const l = t.lot(source.data.lot, b.task === 'consume'),
      qty = grams(b.kg);
    const previous = received
      ? t.by('fieldReceive', source.id)
      : [...t.by('consume', source.id), ...t.by('restore', source.id)];
    const amount = allocation(BigInt(meta(source).amount), n(source), total(previous), qty);
    const data = {
      qty,
      flock: f.id,
      house: house.id,
      location: source.data.location,
      sku: l.sku,
      lot: l.id,
      ref: source.id,
      proof,
    };
    const hold = l.expires <= calendar(x.c, t.w, x.now).inventory;
    if (b.task === 'consume') ensure(meta(source).status !== 'QUARANTINE', '到场隔离物料须退回');
    const v = {
      amount: String(amount),
      production: day,
      ...(received ? { status: hold ? 'QUARANTINE' : 'AVAILABLE' } : {}),
    };
    if (b.task === 'restore') {
      t.right('post');
      const loc = t.location(data.location, 'post', '原料');
      const d = await t.move('restore', v, data, [move(l.id, loc.id, qty, 'QUARANTINE')]);
      await t.post(d, 'STOCK', 'FIELD', amount, { lot: l.id });
      return d;
    }
    if (received) {
      const [issuer] = await x.db.query('SELECT person FROM r0_users WHERE id=$1', [source.author]);
      ensure(issuer && issuer.person !== x.a.person, '发料与签收须不同自然人', 403);
    } else
      ensure(
        !t.by('cost').some((d) => d.data.flock === f.id && meta(d).production === day),
        '当日成本已送审或核准',
      );
    const d = await t.create(received ? 'fieldReceive' : 'consume', 'POSTED', v, data);
    await t.post(d, received ? 'FIELD' : 'CROP', received ? 'TRANSIT' : 'FIELD', amount, { lot: l.id });
    return d;
  }
  if (b.task === 'rejectCost') {
    const d = t.current('cost', 'PENDING');
    t.right('cost');
    t.item(d.data.house, 'house', 'cost');
    return t.reject(d, proof);
  }
  if (b.task === 'cost' || b.task === 'approveCost') {
    t.right('cost');
    const d = b.task === 'approveCost' ? t.current('cost', 'PENDING') : undefined;
    const f = x.get(d?.data.flock || b.flock, 'flock', ['ACTIVE', 'CLOSED', 'CLEAN']);
    t.item(f.anchor, 'house', 'cost');
    const day = d ? meta(d).production : field(b.production, '生产日');
    t.requireOpen(day);
    const reports = t.docs.filter((r) => r.kind === 'report' && r.data.flock === f.id && r.data.day === day);
    ensure(
      reports.length &&
        reports.every(
          (r) =>
            r.stage === 'CONFIRMED' &&
            x.quantity(r.id).remaining === 0 &&
            !x.quantity(r.id).held &&
            !x.quantity(r.id).extra,
        ),
      '同群同日必须交清',
    );
    const consumed = t.by('consume').filter((o) => o.data.flock === f.id && meta(o).production === day);
    const amount = consumed.reduce((v, o) => v + BigInt(meta(o).amount), 0n);
    const lots = t.lots.filter(
      (l) =>
        reports.some((r) => r.id === l.origin.report) &&
        t.docs.find((o) => o.id === l.doc)?.stage === 'POSTED',
    );
    const qty = lots.reduce((v, l) => v + l.qty, 0);
    ensure(
      qty > 0 && qty === total(reports) && lots.every((l) => l.amount === null && l.warehouse === w.id),
      '未交清、已计价或跨仓来源',
    );
    for (const l of lots) {
      t.lot(l.id);
      const [row] = await x.db.query(
        "SELECT sum(qty) AS qty FROM inv_batches WHERE lot=$1 AND status='AVAILABLE'",
        [l.id],
      );
      ensure(+row.qty === l.qty, '须先放行全部计价来源');
    }
    ensure(amount > 0n || b.zero === true || (d && meta(d).zero === 'true'), '零成本须明确声明并举证');
    const digest = hash(
      JSON.stringify([
        reports.map((r) => [r.id, r.version]).sort(),
        consumed.map((r) => r.id).sort(),
        lots.map((l) => l.id),
        String(amount),
      ]),
    );
    if (!d) {
      ensure(
        !t.by('cost').some((r) => r.data.flock === f.id && meta(r).production === day),
        '本日已申请核价',
      );
      return t.create(
        'cost',
        'PENDING',
        { production: day, amount: String(amount), zero: String(!amount) },
        { flock: f.id, house: f.anchor, qty, proof, digest, file: await x.file(w) },
      );
    }
    t.independent(d, 'cost');
    t.item(f.anchor, 'house', 'cost', x.user(d.author));
    t.right('attachment', x.user(d.author));
    ensure(d.data.digest === digest, '核价依据已变化');
    await x.change(d, 'POSTED', { reviewer: a.id, signProof: proof });
    let done = 0;
    for (const l of lots) {
      const part = allocation(amount, qty, done, l.qty);
      await t.value(d, l.id, part, { feed: consumed.map((v) => v.id), qty, amount: String(amount) });
      await t.post(d, 'STOCK', 'CROP', part, { lot: l.id });
      done += l.qty;
    }
    return d;
  }
  ensure(['pack', 'postPack', 'rejectPack'].includes(String(b.task)), '未知转换动作', 400);
  const order = b.task === 'pack' ? null : t.current('work', 'PENDING');
  if (order) {
    t.right('confirm');
    if (b.task === 'rejectPack') {
      t.location(order.data.location, 'read');
      t.location(order.data.target, 'read');
      return t.reject(order, proof);
    }
    x.independent(a.id, order.author);
    t.right('post');
    t.right('packaging', x.user(order.author));
  } else t.right('packaging');
  const l = t.lot(order?.data.lot || b.lot),
    role = order ? 'post' : 'packaging',
    from = t.location(order?.data.location || b.location, role),
    target = t.location(order?.data.target || b.target, role, '成品'),
    sku = t.item(order?.data.sku || b.sku, 'sku');
  const raw = t.item(l.sku, 'sku'),
    qty = order ? n(order) : units(b.qty),
    loss = order ? Number(meta(order).loss) : units(b.loss, true),
    good = qty - loss;
  ensure(
    l.amount !== null &&
      (raw.data.use === '原料蛋' || (l.origin.wip && l.origin.parent && raw.data.use === '包装成品')) &&
      sku.data.use === '包装成品' &&
      sku.data.source === raw.data.source &&
      good > 0,
    '包装须使用已计价同源原料',
  );
  const pack = t.item(sku.data.pack, 'pack'),
    pieces = Number(pack.data.pieces);
  const standard = x.standard(sku),
    expires = [l.expires, plus(l.production, +standard.data.life)].sort()[0];
  if (l.origin.wip) {
    ensure(qty === l.qty && good % pieces === 0, '在制批须整批续包，产出须为整包');
    const prior = t.docs.find((o) => o.id === l.doc);
    ensure(
      prior?.kind === 't.pack' && meta(prior).wipLot === l.id && prior.stage === 'POSTED',
      '无法核实在制批来源',
    );
  }
  await t.available(l, from.id, qty, l.origin.wip ? 'QUARANTINE' : 'AVAILABLE');
  const done = total(t.by('pack').filter((d) => d.data.lot === l.id)),
    amount = allocation(BigInt(l.amount), l.qty, done, qty);
  if (!order) {
    return t.create(
      'work',
      'PENDING',
      {
        external: field(b.external, '包装工单'),
        loss: String(loss),
        good: String(good),
        pieces: String(pieces),
        packs: String(Math.floor(good / pieces)),
        wip: String(good % pieces),
        sv: String(sku.version),
        standard: standard.id,
        version: String(standard.version),
      },
      { lot: l.id, ref: l.doc, sku: sku.id, location: from.id, target: target.id, qty, proof },
    );
  }
  t.location(from.id, 'packaging', undefined, x.user(order.author));
  t.location(target.id, 'packaging', '成品', x.user(order.author));
  t.item(sku.id, 'sku', 'read', x.user(order.author));
  t.item(raw.id, 'sku', 'read', x.user(order.author));
  const basis = meta(order);
  ensure(
    basis.sv === String(sku.version) &&
      basis.pieces === String(pieces) &&
      basis.standard === standard.id &&
      basis.version === String(standard.version),
    '包装规格或检验标准发生改变',
  );
  await x.change(order, 'APPROVED', { reviewer: a.id, signProof: proof });
  const child = freshLot(),
    remainder = good % pieces,
    wipLot = freshLot();
  const moves = [move(l.id, from.id, -qty, l.origin.wip ? 'QUARANTINE' : 'AVAILABLE')];
  if (good > remainder) moves.push(move(child, target.id, good - remainder, 'QUARANTINE'));
  if (remainder) moves.push(move(wipLot, target.id, remainder, 'QUARANTINE'));
  const d = await t.move(
    'pack',
    {
      child: good > remainder ? child : '',
      wipLot: remainder ? wipLot : '',
      loss: String(loss),
      good: String(good),
      pieces: String(pieces),
      packs: String(Math.floor(good / pieces)),
      wip: String(good % pieces),
      amount: String(amount),
      external: basis.external,
      work: order.id,
    },
    { lot: l.id, ref: l.doc, sku: sku.id, location: from.id, target: target.id, qty, proof },
    moves,
    {
      sku,
      wip: remainder,
      production: l.production,
      expires,
      origin: {
        unit: '枚',
        ratio: pieces,
        parent: l.id,
        source: raw.data.source,
        report: l.origin.report,
        standard: standard.id,
        standardVersion: standard.version,
      },
      amount,
    },
  );
  return d;
}
