import { restockTrace } from './restock-trace';
import { ensure, field, Fields, Item, normalize } from './core';
import { Business, Lot, move, meta, n, outgoingCost, allocation, total, freshLot } from './trade-store';
import { calendar, Doc, units, plus, operationVisible } from './operations-store';

export function packs(q: unknown, ratio: string) {
  const count = units(q);
  ensure(count % Number(ratio) === 0, '仅支持整包销售与调拨');
  return count;
}
export function own(t: Business, d: Doc, shop: Item) {
  ensure(d.company === shop.company && meta(d).shop === shop.id, '不可跨店操作', 403);
}
export function safe(t: Business, l: Lot) {
  const report = t.docs.find((d) => d.id === l.origin.report);
  const flock = t.docs.find((d) => d.id === report?.data.flock);
  return (
    report?.kind === 'report' &&
    report.stage === 'CONFIRMED' &&
    flock?.kind === 'flock' &&
    ['ACTIVE', 'CLEAN', 'CLOSED'].includes(flock.stage) &&
    !!flock.data.file &&
    flock.data.safe! <= report.data.start! &&
    !t.by('recall', report.id).length &&
    l.expires > calendar(t.x.c, t.w, t.x.now).inventory
  );
}

function dispatchable(source: Business, lot: Lot) {
  return lot.production <= calendar(source.x.c, source.w, source.x.now).inventory && safe(source, lot);
}

export const restockActions = [
  'restock',
  'approveRestock',
  'rejectRestock',
  'cancelRestock',
  'sendStock',
  'receiveStock',
  'recordExcess',
  'reportShortage',
  'confirmFound',
  'returnExcess',
];

export async function restock(t: Business, shop: Item, base: Fields, task: string, proof: string) {
  const { x, w } = t,
    { a, b } = x,
    s = shop.data;
  const role =
    task === 'restock'
      ? 'pos'
      : task === 'sendStock'
        ? 'read'
        : ['receiveStock', 'recordExcess', 'reportShortage'].includes(task)
          ? 'receive'
          : 'shopLead';
  t.right(role);
  x.right(shop, role);
  const loc = t.location(s.location, role, '成品');
  // A reviewer must see the exact product, pack and source selected by the applicant.
  function requestTerms(skuId: unknown, actor = a) {
    const sku = t.item(skuId, 'sku', 'read', actor);
    const pack = t.item(sku.data.pack, 'pack', 'read', actor);
    const supply = t.item(s.supply, 'warehouse', 'read', actor);
    ensure(
      sku.data.use === '包装成品' && supply.id !== w.id && ['原料', '成品'].includes(supply.data.purpose),
      '仅允许从其他仓库的成品区补货整包成品',
    );
    return {
      supply: supply.id,
      sourceName: supply.data.name,
      product: sku.data.name,
      pieces: pack.data.pieces,
      pack: pack.id,
      skuVersion: String(sku.version),
      packVersion: String(pack.version),
      shopVersion: String(shop.version),
      supplyVersion: String(supply.version),
    };
  }
  if (task === 'restock') {
    const sku = t.item(b.sku, 'sku');
    const terms = requestTerms(sku.id);
    const external = normalize(field(b.external, '申请编号'));
    ensure(
      !t.docs.some((d) => d.kind === 't.restock' && normalize(meta(d).external) === external),
      '申请编号已使用',
    );
    const qty = packs(b.qty, terms.pieces);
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
      { ...base, date, external, ...terms },
      { sku: sku.id, location: loc.id, qty, proof },
    );
  }
  if (task === 'approveRestock' || task === 'rejectRestock') {
    const d = t.visibleCurrent('restock', 'PENDING');
    own(t, d, shop);
    if (task === 'rejectRestock') return t.reject(d, proof);
    t.independent(d, 'pos');
    x.right(shop, 'pos', x.user(d.author));
    t.location(loc.id, 'pos', '成品', x.user(d.author));
    const terms = requestTerms(d.data.sku);
    requestTerms(d.data.sku, x.user(d.author));
    ensure(
      meta(d).date >= t.day &&
        d.data.location === loc.id &&
        meta(d).terminal === s.terminal &&
        Object.entries(terms).every(([k, value]) => meta(d)[k] === value),
      '到货日已过或补货资料已变，请驳回重提',
    );
    packs(n(d), terms.pieces);
    return x.change(d, 'APPROVED', { reviewer: a.id, signProof: proof });
  }

  if (task === 'cancelRestock') {
    const d = t.visibleCurrent('restock', 'APPROVED');
    own(t, d, shop);
    ensure(!t.by('restockOut', d.id).length, '已发货不能撤销');
    return t.reject(d, proof);
  }
  if (task === 'recordExcess') {
    const d = x.current('t.restockOut', 'CLOSED');
    own(t, d, shop);
    ensure(
      operationVisible(x.c, a, d, x.docs) &&
        d.anchor === s.supply &&
        d.data.target === loc.id &&
        meta(d).dest === w.id &&
        n(d) === total(t.by('restockIn', d.id)),
      '非本店已签清发运',
      403,
    );
    x.independent(a.id, d.author);
    t.right('post');
    t.location(loc.id, 'post', '成品');
    t.item(d.data.sku, 'sku');
    ensure(!t.by('shopExcess', d.id).length, '本次发运已登记超收');
    // Unowned goods stay in physical custody. No lot, value or journal entry is created.
    return t.create(
      'shopExcess',
      'CUSTODY',
      {
        ...base,
        external: normalize(field(b.external, '保管编号')),
        supply: s.supply,
        batch: meta(d).batch,
        product: meta(d).product,
        pieces: meta(d).pieces,
      },
      {
        qty: packs(b.qty, meta(d).pieces),
        location: loc.id,
        sku: d.data.sku,
        ref: d.id,
        proof,
        file: await x.file(loc),
      },
    );
  }
  if (task === 'returnExcess') {
    const d = t.visibleCurrent('shopExcess', 'CUSTODY');
    own(t, d, shop);
    // A change of staff cannot strand custody. Check the original person's identity even if disabled.
    const [author] = await x.db.query('SELECT person FROM r0_users WHERE id=$1', [d.author]);
    ensure(author?.person && a.person && a.person !== author.person, '需要不同自然人独立退交', 403);
    ensure(d.data.location === loc.id && meta(d).supply === s.supply, '保管地点变更');
    const back = await t.create(
      'excessBack',
      'POSTED',
      { ...meta(d), ...base, external: normalize(field(b.external, '退交回执')) },
      { qty: n(d), location: loc.id, sku: d.data.sku, ref: d.id, proof, file: await x.file(loc) },
    );
    await x.change(d, 'CLOSED', { reviewer: a.id, signProof: proof, receipt: back.id });
    return back;
  }
  const external = normalize(field(b.external, task === 'sendStock' ? '发运流水' : '签收流水'));
  if (task === 'sendStock') {
    const req = t.visibleCurrent('restock', 'APPROVED');
    own(t, req, shop);
    const v = meta(req),
      terms = requestTerms(req.data.sku);
    ensure(
      req.data.location === loc.id &&
        v.terminal === s.terminal &&
        Object.entries(terms).every(([k, value]) => v[k] === value),
      '补货资料已变，请撤销重提',
    );
    for (const [id, action] of [
      [req.author, 'pos'],
      [req.data.reviewer, 'shopLead'],
    ] as const) {
      const who = x.user(id);
      x.right(shop, action, who);
      t.right(action, who);
      t.location(loc.id, action, '成品', who);
      requestTerms(req.data.sku, who);
    }
    x.independent(req.author, req.data.reviewer, a.id);
    ensure(!t.by('restockOut', req.id).length, '该申请已发货');
    const source = await new Business(x, t.item(s.supply, 'warehouse', 'dispatch')).init();
    source.right('post');
    const from = source.location(b.location, 'dispatch', '成品');
    source.location(from.id, 'post', '成品');
    const l = source.lot(b.lot);
    const qty = packs(b.qty, terms.pieces);
    ensure(
      qty === n(req) &&
        l.sku === req.data.sku &&
        l.origin.parent &&
        !l.origin.wip &&
        String(l.origin.ratio) === terms.pieces &&
        l.origin.unit === '枚' &&
        dispatchable(source, l),
      '须按审批数量整单发运同规格安全成品',
    );
    await source.available(l, from.id, qty);
    const value = await outgoingCost(source, l, qty);
    const out = await source.move(
      'restockOut',
      {
        ...v,
        localDay: calendar(x.c, source.w, x.now).inventory,
        external,
        request: v.external,
        dest: w.id,
        batch: l.origin.code,
        cost: String(value),
      },
      {
        ref: req.id,
        referenceVersion: req.version,
        lot: l.id,
        sku: l.sku,
        location: from.id,
        target: loc.id,
        qty,
        proof,
      },
      [move(l.id, from.id, -qty)],
    );
    await source.post(out, 'TRANSIT', 'STOCK', value, { lot: l.id });
    await x.change(req, 'SENT', { receipt: out.id });
    return out;
  }
  ensure(['receiveStock', 'reportShortage', 'confirmFound'].includes(task), '未知补货动作', 400);
  const pending = task === 'confirmFound' ? t.visibleCurrent('shopShortage', 'PENDING') : undefined;
  if (pending) own(t, pending, shop);
  const out = pending
    ? x.get(pending.data.ref, 't.restockOut', ['POSTED'])
    : x.current('t.restockOut', 'POSTED');
  own(t, out, shop);
  const v = meta(out);
  ensure(
    out.anchor === s.supply &&
      v.dest === w.id &&
      out.data.target === loc.id &&
      operationVisible(x.c, a, out, x.docs),
    '非本店在途或无查看权限',
    403,
  );
  const req = x.get(out.data.ref, 't.restock', ['SENT']);
  ensure(
    req.anchor === w.id &&
      req.company === w.company &&
      req.data.receipt === out.id &&
      meta(req).shop === shop.id &&
      req.data.sku === out.data.sku &&
      n(req) === n(out),
    '补货单和发货单不匹配',
  );
  const { hold, missing, receivable } = restockTrace(out, (kind, id) => t.by(kind, id));
  if (pending) {
    const [reporter] = await x.db.query('SELECT person FROM r0_users WHERE id=$1', [pending.author]);
    ensure(reporter?.person && a.person && reporter.person !== a.person, '需要不同自然人确认找回', 403);
    ensure(hold?.id === pending.id, '短少记录不一致');
  } else {
    ensure(!hold || (task === 'receiveStock' && receivable > 0), '短少待核，请先核实找回');
    t.right('post');
    t.location(loc.id, 'post', '成品');
  }
  x.independent(a.id, out.author);
  const l = t.lots.find((row) => row.id === out.data.lot);
  ensure(
    l &&
      l.warehouse === s.supply &&
      l.sku === out.data.sku &&
      l.amount !== null &&
      l.origin.parent &&
      String(l.origin.ratio) === v.pieces &&
      !l.origin.wip,
    '来源批次与发货不符',
  );
  const sku = t.item(l.sku, 'sku'),
    qty = packs(pending && b.qty === undefined ? n(pending) : b.qty, v.pieces);
  if (hold && !pending) ensure(qty <= receivable, '签收超过已核实找回的数量');
  const signed = t.by('restockIn', out.id);
  const done = total(signed);
  // Use the posted amount, never a mutable display field, to allocate transit cost.
  const postings = t.facts.filter((f) => f.doc === out.id);
  const amount = BigInt(postings[0]?.amount ?? 0);
  ensure(
    String(amount) === v.cost &&
      postings.length === (amount === 0n ? 0 : 1) &&
      postings.every(
        (f) => f.version === 1 && f.debit === 'TRANSIT' && f.credit === 'STOCK' && f.lot === l.id,
      ) &&
      String(done) === (out.data.received ?? '0'),
    '发运成本或累计签收与在途账不符',
  );
  let booked = 0n;
  for (const d of signed) {
    const child = t.lots.find((row) => row.id === d.data.lot);
    const facts = t.facts.filter((f) => f.doc === d.id);
    ensure(
      child &&
        child.origin.previous === l.id &&
        child.doc === d.id &&
        child.valuationDoc === d.id &&
        child.amount !== null &&
        child.qty === n(d) &&
        child.warehouse === w.id &&
        child.sku === l.sku &&
        facts.length === (BigInt(child.amount) === 0n ? 0 : 1) &&
        facts.every(
          (f) =>
            f.lot === child.id && f.debit === 'STOCK' && f.credit === 'TRANSIT' && f.amount === child.amount,
        ),
      '签收批次与在途账不符',
    );
    booked += BigInt(child.amount);
  }
  ensure(booked === allocation(amount, n(out), 0, done), '累计签收成本与在途账不符');
  if (task === 'reportShortage' || pending) {
    if (pending) ensure(qty <= missing, '找回超过剩余短少数量');
    else ensure(qty === n(out) - done, '请先签收实到部分，仅登记全部未到数量');
    const data = { qty, lot: l.id, sku: l.sku, location: loc.id, proof, file: await x.file(loc) };
    const trade = {
      ...base,
      external,
      supply: s.supply,
      batch: v.batch,
      product: v.product,
      sent: v.external,
      received: String(done),
    };
    ensure(
      !t
        .by('shopShortage', out.id)
        .some(
          (r) => r.data.file === data.file || t.by('shopFound', r.id).some((f) => f.data.file === data.file),
        ),
      '本次发运凭据已使用',
    );
    if (!pending)
      return t.create('shopShortage', 'PENDING', trade, {
        ...data,
        ref: out.id,
        referenceVersion: out.version,
      });
    ensure(
      pending.data.lot === l.id &&
        pending.data.sku === l.sku &&
        pending.data.location === loc.id &&
        pending.anchor === w.id &&
        meta(pending).supply === s.supply &&
        meta(pending).sent === v.external &&
        pending.data.file &&
        pending.data.file !== data.file,
      '找回凭据、批次或在途数量不符',
    );
    const found = await t.create('shopFound', 'POSTED', trade, {
      ...data,
      ref: pending.id,
      referenceVersion: out.version,
    });
    if (qty === missing)
      await x.change(pending, 'CLOSED', { reviewer: a.id, signProof: proof, receipt: found.id });
    else await x.change(pending, 'PENDING');
    // Invalidate any receipt opened before the hold, even after its release.
    await x.change(out, 'POSTED');
    return found;
  }
  const value = allocation(amount, n(out), done, qty);
  const lot = freshLot();
  const status =
    safe(t, l) &&
    l.production <= base.localDay &&
    String(sku.version) === v.skuVersion &&
    String(t.item(sku.data.pack, 'pack').version) === v.packVersion &&
    sku.data.pack === v.pack
      ? 'AVAILABLE'
      : 'QUARANTINE';
  const details = { ...v };
  delete details.cost;
  const receipt = await t.move(
    'restockIn',
    { ...details, localDay: base.localDay, external, status },
    { ref: out.id, referenceVersion: out.version, lot, location: loc.id, sku: l.sku, qty, proof },
    [move(lot, loc.id, qty, status)],
    {
      sku,
      production: l.production,
      expires: l.expires,
      origin: { ...l.origin, previous: l.id },
      amount: value,
    },
  );
  await t.post(receipt, 'STOCK', 'TRANSIT', value, { lot });
  const closed = done + qty === n(out);
  await x.change(out, closed ? 'CLOSED' : 'POSTED', { receiver: a.id, received: String(done + qty) });
  if (closed) await x.change(req, 'CLOSED', { receiver: a.id });
  return receipt;
}

export async function dispatchChoices(t: Business, shop: Item, docs: Doc[]) {
  const { x } = t;
  const supply = x.c.index.get(shop.data.supply);
  const authorized = (item: Item | undefined) =>
    !!item &&
    x.c.active(item) &&
    x.c.can(x.a, 'read', item) &&
    x.c.can(x.a, 'dispatch', item) &&
    x.c.can(x.a, 'post', item);
  const approved = docs.filter(
    (d) => d.kind === 't.restock' && d.stage === 'APPROVED' && ![d.author, d.data.reviewer].includes(x.a.id),
  );
  if (!supply || !authorized(supply) || !approved.length) return [];
  const source = new Business(x, supply);
  const rows: { lot: string; location: string; qty: number }[] = await x.db.query(
    `SELECT b.lot,b.location,b.qty::int AS qty FROM inv_batches b JOIN r1_lots l ON l.id=b.lot
     WHERE l.company=$1 AND l.warehouse=$2 AND b.status='AVAILABLE' AND b.qty>0
       AND l.sku=ANY($3::uuid[]) ORDER BY l.expires,l.id,b.location`,
    [t.w.company, supply.id, approved.map((d) => d.data.sku)],
  );
  return rows.flatMap((row) => {
    const loc = x.c.index.get(row.location),
      zone = loc && x.c.index.get(loc.data.zone);
    const l = t.lots.find((r) => r.id === row.lot);
    if (
      !loc ||
      !authorized(loc) ||
      !zone ||
      !x.c.active(zone) ||
      !x.c.can(x.a, 'read', zone) ||
      zone.data.warehouse !== supply.id ||
      zone.data.purpose !== '成品' ||
      !l ||
      !l.origin.parent ||
      l.origin.wip ||
      l.amount === null ||
      !dispatchable(source, l) ||
      !approved.some(
        (d) => d.data.sku === l.sku && meta(d).pieces === String(l.origin.ratio) && n(d) <= row.qty,
      )
    )
      return [];
    return approved
      .filter((d) => d.data.sku === l.sku && n(d) <= row.qty && meta(d).pieces === String(l.origin.ratio))
      .map((d) => ({ ...row, request: d.id, code: l.origin.code, expires: l.expires, bin: loc.data.name }));
  });
}
