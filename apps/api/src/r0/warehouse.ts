import { ensure, field } from './core';
import { Business, allocation, freshLot, grams, meta, move, n, total } from './trade-store';
import { withdrawal } from './conversion';
import { calendar, operationVisible } from './operations-store';

export async function warehouseOps(t: Business) {
  const { x, w } = t,
    { a, b } = x,
    proof = field(b.proof, '核验凭据');
  if (b.task === 'recall') {
    t.right('release');
    const l = t.lot(b.lot, false);
    ensure(l.origin.report, '只开放有来源报告的蛋品召回');
    const report = x.get(l.origin.report, 'report', ['CONFIRMED']);
    t.item(report.anchor, 'house', 'release');
    ensure(!t.by('recall', report.id).length, '该来源已进入召回');
    const lots = t.lots.filter((v) => v.origin.report === report.id);
    const scopes = new Map<string, Business>();
    for (const id of new Set(lots.map((o) => o.warehouse))) {
      const target = id === w.id ? t : await new Business(x, t.item(id, 'warehouse', 'release')).init();
      target.requireOpen();
      scopes.set(id, target);
    }
    const ids = lots.map((v) => v.id);
    const stock = await x.db.query(
      "SELECT * FROM inv_batches WHERE lot=ANY($1::uuid[]) AND status IN ('AVAILABLE','RESERVED') ORDER BY lot,location,status",
      [ids],
    );
    const groups = new Map<string, ReturnType<typeof move>[]>();
    for (const row of stock) {
      const id = lots.find((o) => o.id === row.lot)!.warehouse;
      scopes.get(id)!.location(row.location, 'release');
      const moves = groups.get(id) || [];
      moves.push(
        move(row.lot, row.location, -row.qty, row.status),
        move(row.lot, row.location, Number(row.qty), 'FROZEN'),
      );
      groups.set(id, moves);
    }
    const sales = t.by('signed').filter((d) => ids.includes(d.data.lot!));
    const shipped = t.by('ship').filter((d) => ids.includes(d.data.lot!));
    const restocking = t.by('restockOut').filter(d => ids.includes(d.data.lot!));
    const outstanding = restocking.reduce((sum, d) => sum + n(d) - total(t.by('restockIn', d.id)), 0) +
      total(shipped) - total(sales) - total(t.by('back').filter((d) => ids.includes(d.data.lot!)));
    const retail = t.by('retail').filter((d) => ids.includes(d.data.lot!));
    const sold = total(retail) - total(t.by('retailBack').filter(d => ids.includes(d.data.lot!))) + total(sales) - total(t.by('return').filter((d) => ids.includes(d.data.lot!)));
    for (const lot of lots) t.item(lot.sku, 'sku');
    ensure(
      [...sales, ...retail].every((d) => operationVisible(x.c, x.a, d, x.docs)),
      '需要全部销售去向权限',
      403,
    );
    for (const [id, scope] of scopes) {
      if (id === w.id) continue;
      await scope.move(
        'recall',
        { linked: '1' },
        { ref: report.id, house: report.anchor, lot: lots.find((o) => o.warehouse === id)!.id, proof },
        groups.get(id) || [],
      );
    }
    return t.move(
      'recall',
      {
        sold: String(sold),
        transit: String(outstanding),
        affected: String(lots.length),
        external: field(b.external, '召回编号'),
      },
      { ref: report.id, house: report.anchor, lot: l.id, proof, qty: total([report]) },
      groups.get(w.id) || [],
    );
  }
  if (b.task === 'count') {
    t.right('stock');
    const l = t.lot(b.lot, false),
      loc = t.location(b.location, 'stock');
    ensure(l.origin.unit === 'g' && l.amount !== null, '当前仅允许已计价的饲料盘点');
    ensure(!t.by('count').some((o) => o.data.location === loc.id && o.stage === 'PENDING'), '该库位正在盘点');
    const [row] = await x.db.query(
      "SELECT qty FROM inv_batches WHERE lot=$1 AND location=$2 AND status='AVAILABLE'",
      [l.id, loc.id],
    );
    ensure(row, '需要可用库存快照');
    const qty = grams(b.kg, true);
    ensure(qty <= Number(row.qty), '盘盈需要额外来源和核价，禁止直接增加可用量');
    return t.create(
      'count',
      'PENDING',
      { bookQty: String(row.qty) },
      { lot: l.id, sku: l.sku, qty, proof, location: loc.id, file: await x.file(loc) },
    );
  }
  if (b.task === 'approveCount' || b.task === 'rejectCount') {
    const d = t.current('count', 'PENDING');
    t.right('confirm');
    const loc = t.location(d.data.location, 'confirm');
    if (b.task === 'rejectCount') return t.reject(d, proof);
    t.independent(d, 'stock');
    t.location(loc.id, 'stock', undefined, x.user(d.author));
    t.right('post');
    const l = t.lot(d.data.lot, false),
      qty = Number(meta(d).bookQty) - n(d);
    const [row] = await x.db.query(
      "SELECT qty FROM inv_batches WHERE lot=$1 AND location=$2 AND status='AVAILABLE'",
      [l.id, loc.id],
    );
    ensure(row && String(row.qty) === meta(d).bookQty, '盘点快照已变');
    await x.change(d, 'APPROVED', { reviewer: a.id, signProof: proof });
    if (!qty) return d;
    const value = withdrawal(t, l, qty);
    const loss = await t.move(
      'loss',
      { amount: String(value) },
      { lot: l.id, sku: l.sku, location: loc.id, qty, ref: d.id, proof },
      [move(l.id, loc.id, -qty)],
    );
    await t.post(loss, 'LOSS', 'STOCK', value, { lot: l.id });
    return loss;
  }
  if (b.task === 'transfer') {
    t.right('dispatch');
    const l = t.lot(b.lot),
      qty = grams(b.kg),
      loc = t.location(b.location, 'dispatch', '原料');
    const target = t.item(b.target, 'location'),
      zone = t.item(target.data.zone, 'zone'),
      dest = t.item(zone.data.warehouse, 'warehouse');
    ensure(
      l.origin.unit === 'g' &&
        dest.id !== w.id &&
        zone.data.purpose === '原料' &&
        t.docs.some((d) => d.kind === 'opening' && d.stage === 'POSTED' && d.anchor === dest.id),
      '请选择已开账的本公司其他仓及原料位',
    );
    await t.available(l, loc.id, qty);
    return t.create(
      'transfer',
      'PENDING',
      { dest: dest.id },
      { lot: l.id, location: loc.id, target: target.id, qty, sku: l.sku, proof },
    );
  }
  if (b.task === 'rejectTransfer') {
    const d = t.current('transfer', 'PENDING');
    t.right('confirm');
    t.location(d.data.location, 'confirm');
    return t.reject(d, proof);
  }
  if (b.task === 'transferOut') {
    const d = t.current('transfer', 'PENDING');
    t.independent(d, 'dispatch');
    t.right('confirm');
    t.right('post');
    const l = t.lot(d.data.lot),
      loc = t.location(d.data.location, 'post', '原料'),
      dest = t.item(meta(d).dest, 'warehouse');
    t.location(loc.id, 'dispatch', '原料', x.user(d.author));
    const target = t.item(d.data.target, 'location');
    const dz = t.item(target.data.zone, 'zone');
    const author = x.user(d.author);
    t.item(target.id, 'location', 'read', author);
    t.item(dest.id, 'warehouse', 'read', author);
    t.item(dz.id, 'zone', 'read', author);
    ensure(dz.data.warehouse === dest.id && dz.data.purpose === '原料', '调入仓已变');
    const qty = n(d);
    await t.available(l, loc.id, qty);
    const value = withdrawal(t, l, qty);
    await x.change(d, 'DISPATCHED', { reviewer: a.id, signProof: proof });
    const r = await t.move(
      'transferOut',
      { ...meta(d), amount: String(value) },
      { ref: d.id, lot: l.id, location: loc.id, target: target.id, qty, sku: l.sku, proof },
      [move(l.id, loc.id, -qty)],
    );
    await t.post(r, 'TRANSIT', 'STOCK', value, { lot: l.id });
    return r;
  }
  ensure(b.task === 'transferIn', '未知库存操作', 400);
  const d = x.current('t.transferOut', 'POSTED');
  ensure(d.company === w.company && meta(d).dest === w.id, '请选择调入仓', 403);
  t.right('receive');
  t.right('post');
  x.independent(a.id, d.author);
  const l = t.lots.find((r) => r.id === d.data.lot);
  ensure(l && l.warehouse === d.anchor && l.sku === d.data.sku && l.amount !== null, '调拨来源无效');
  const sku = t.item(l.sku, 'sku'),
    target = t.location(d.data.target, 'receive', '原料');
  t.location(target.id, 'post', '原料');
  const qty = grams(b.kg),
    done = total(t.by('transferIn', d.id));
  const value = allocation(BigInt(meta(d).amount), n(d), done, qty),
    lot = freshLot();
  const day = calendar(x.c, w, x.now).inventory;
  const late = l.expires <= day;
  const r = await t.move(
    'transferIn',
    {
      external: field(b.external, '签收凭据'),
      amount: String(value),
      status: late ? 'QUARANTINE' : 'AVAILABLE',
      remaining: String(n(d) - done - qty),
    },
    { ref: d.id, lot, location: target.id, qty, sku: sku.id, proof },
    [move(lot, target.id, qty, late ? 'QUARANTINE' : 'AVAILABLE')],
    {
      sku,
      production: l.production,
      expires: l.expires,
      origin: { ...l.origin, previous: l.id },
      amount: value,
    },
  );
  await t.post(r, 'STOCK', 'TRANSIT', value, { lot });
  if (done + qty === n(d)) await x.change(d, 'CLOSED', { receiver: a.id });
  return r;
}
