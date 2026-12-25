import { exposures, recallAction } from './recall';
import { warehouseOps } from './warehouse';
import { Action } from './catalog';
import { ensure, field } from './core';
import { Doc, Operations, calendar } from './operations-store';
import { Business, meta, statement } from './trade-store';
import { procurement } from './procurement';
import { extensionVisible } from './expansion';
import { conversion } from './conversion';
import { fulfilment } from './fulfilment';
import { reverseSettlement } from './funds';
import { settlement, outstanding } from './settlement';

const groups: Record<string, Action[]> = {
  transfer: ['dispatch', 'confirm'],
  transferOut: ['post', 'receive'],
  transferIn: ['post', 'receive'],
  count: ['stock', 'confirm'],
  loss: ['stock', 'post'],
  recall: ['release', 'sell'],
  recallNotice: ['release'],
  recovery: ['release'],
  request: ['buy', 'confirm'],
  order: ['buy', 'confirm', 'receive'],
  arrival: ['receive', 'inspect', 'accept'],
  custodyBack: ['receive', 'buy'],
  receipt: ['buy', 'accept', 'treasury'],
  issue: ['post', 'consume'],
  fieldReceive: ['post', 'consume'],
  restore: ['consume', 'post'],
  consume: ['consume', 'cost'],
  cost: ['cost'],
  work: ['packaging', 'confirm'],
  pack: ['packaging', 'post'],
  sale: ['sell', 'confirm', 'post'],
  reserve: ['post', 'sell'],
  cancel: ['post', 'sell'],
  load: ['deliver', 'post'],
  ship: ['sell', 'deliver', 'post'],
  signed: ['sell', 'deliver', 'treasury'],
  back: ['deliver', 'post'],
  purchaseBack: ['buy', 'treasury'],
  return: ['sell', 'treasury'],
  discount: ['sell', 'treasury'],
  adjust: ['treasury', 'sell', 'buy'],
  open: ['treasury'],
  payment: ['treasury'],
  reverseApply: ['treasury'],
  reversePayment: ['treasury'],
  month: ['settle'],
  reopen: ['settle'],
};
export function visible(x: Operations, d: Doc): boolean {
  const w = x.c.index.get(d.anchor);
  if (!w || !x.c.can(x.a, 'read', w) || !groups[d.kind.slice(2)]?.some((action) => x.c.can(x.a, action, w)))
    return false;
  const v = meta(d);
  if (d.kind === 't.recallNotice') {
    const ticket = x.docs.find((o) => o.id === v.ticket && o.company === d.company);
    if (
      !ticket ||
      !(ticket.kind === 't.retail'
        ? extensionVisible(x, ticket)
        : ticket.kind === 't.signed' && visible(x, ticket))
    )
      return false;
  }
  if (
    d.kind === 't.adjust' &&
    !x.c.can(x.a, 'treasury', w) &&
    !x.c.can(x.a, v.task === 'purchaseBack' ? 'buy' : 'sell', w)
  )
    return false;
  return [
    d.data.location,
    d.data.house,
    d.data.target,
    d.data.sku,
    v.party,
    ...(d.data.allocations || []).map((line) => line.project),
    v.account,
    v.project,
    v.driver,
    v.vehicle,
    v.priceId,
  ].every((id) => {
    if (!id) return true;
    const item = x.c.index.get(id);
    return item && x.c.can(x.a, 'read', item);
  });
}
export async function tradeBoard(x: Operations) {
  const w = x.item(x.b.warehouse, 'warehouse'),
    t = await new Business(x, w).init();
  const journalDocs = new Set(t.facts.map((f) => f.doc));
  const finance =
    t.hasScope('financeView') &&
    t.docs.every((d) => !d.data.trade?.module || !journalDocs.has(d.id) || extensionVisible(x, d));
  const docs = t.docs
    .filter(
      (d) =>
        d.kind.startsWith('t.') &&
        !d.data.trade?.module &&
        (d.anchor === w.id || d.kind === 't.open') &&
        visible(x, d),
    )
    .map((d) => {
      const data = { ...d.data, trade: { ...meta(d) } };
      const execution =
        x.c.can(x.a, 'treasury', w) &&
        [
          't.open',
          't.payment',
          't.reversePayment',
          't.reverseApply',
          't.receipt',
          't.signed',
          't.return',
          't.discount',
          't.purchaseBack',
        ].includes(d.kind);
      if (!finance) {
        const k = d.kind === 't.adjust' ? 't.' + meta(d).task : d.kind;
        const role = ['t.purchaseBack', 't.receipt', 't.order', 't.arrival'].includes(k)
          ? 'buy'
          : ['t.sale', 't.return', 't.discount', 't.signed', 't.ship'].includes(k)
            ? 'sell'
            : ['t.pack', 't.cost', 't.issue', 't.consume', 't.restore', 't.fieldReceive'].includes(k)
              ? 'cost'
              : null;
        if (!role || !x.c.can(x.a, role, w)) {
          for (const key of ['amount', 'price', 'gross', 'tax', 'freight', 'unitPrice', 'cost'])
            if (key !== 'amount' || !execution) delete data.trade[key];
          delete data.proof;
          delete data.signProof;
          delete data.reason;
        }
        delete data.summary;
        delete data.trade.cost;
      }
      if (!['t.recallNotice', 't.recovery'].includes(d.kind) || !x.c.can(x.a, 'attachment', w))
        delete data.file;
      delete data.moves;
      const debt = ['t.receipt', 't.signed', 't.return', 't.discount', 't.purchaseBack'].includes(d.kind);
      return { ...d, data, ...((finance || execution) && debt ? { open: String(outstanding(t, d)) } : {}) };
    });
  for (const d of t.by('transferOut').filter((o) => meta(o).dest === w.id && o.stage === 'POSTED')) {
    const target = x.c.index.get(d.data.target!)!;
    if (!x.c.can(x.a, 'receive', w) || !x.c.can(x.a, 'read', target) || !x.c.can(x.a, 'receive', target))
      continue;
    docs.push({
      ...d,
      data: {
        target: d.data.target,
        qty: d.data.qty,
        trade: {
          remaining: String(d.data.qty! - t.by('transferIn', d.id).reduce((s, r) => s + r.data.qty!, 0)),
        },
      },
    });
  }
  const locations = x.c.items
    .filter((i) => i.company === w.company && i.kind === 'location' && x.c.can(x.a, 'read', i))
    .map((i) => i.id);
  const balances = await x.db.query(
    'SELECT b.*,l.sku FROM inv_batches b JOIN r1_lots l ON b.lot=l.id WHERE l.warehouse=$1 AND b.location=ANY($2::uuid[]) ORDER BY l.expires,l.id',
    [w.id, locations],
  );
  const lots = [];
  for (const row of balances) {
    const l = t.lots.find((l) => l.id === row.lot)!;
    if (!x.c.can(x.a, 'read', x.c.index.get(l.sku)!)) continue;
    const report = t.docs.find((d) => d.id === l.origin.report),
      flock = t.docs.find((d) => d.id === report?.data.flock);
    const expired = l.expires <= calendar(x.c, w, x.now).inventory;
    const safe =
      !expired &&
      (!report || !t.by('recall', report.id).length) &&
      (!report || (!!flock && flock.data.safe! <= report.data.start!)) &&
      x.c.active(x.c.index.get(l.sku)) &&
      x.c.active(x.c.index.get(row.location));
    const pieces = Number(l.origin.ratio);
    lots.push({
      ...row,
      expires: l.expires,
      unit: l.origin.unit,
      code: l.origin.code,
      valued: l.amount !== null,
      wip: !!l.origin.wip,
      expired,
      saleable:
        safe && l.origin.parent && !l.origin.wip && l.amount !== null && row.status === 'AVAILABLE'
          ? Math.floor(Number(row.qty) / pieces) * pieces
          : 0,
    });
  }
  const traces = t
    .by('recall')
    .filter((d) => d.anchor === w.id && visible(x, d))
    .map((d) => {
      const chain = t.lots.filter(
        (l) =>
          l.origin.report === d.data.ref &&
          x.c.can(x.a, 'read', x.c.index.get(l.warehouse)!) &&
          x.c.can(x.a, 'read', x.c.index.get(l.sku)!),
      );
      const { sales } = exposures(t, d, visible);
      return {
        code: d.code,
        source: t.docs.find((o) => o.id === d.data.ref)?.code,
        lots: chain.map((l) => ({ code: l.origin.code, qty: l.qty })),
        sales: sales.filter((s) => s.visible),
      };
    });
  const flocks = t.docs
    .filter(
      (d) => d.kind === 'flock' && d.stage === 'ACTIVE' && x.c.can(x.a, 'read', x.c.index.get(d.anchor)!),
    )
    .map((d) => ({ id: d.id, code: d.code, house: d.anchor }));
  return {
    day: t.day,
    digits: t.digits,
    currency: t.currency,
    docs,
    lots,
    flocks,
    traces,
    ...(finance ? { totals: statement(t.facts), facts: t.facts } : {}),
  };
}
export async function trade(x: Operations) {
  const t = await new Business(x, x.item(x.b.warehouse, 'warehouse')).init();
  t.requireOpen();
  const task = field(x.b.task, '业务动作', 32);
  if (['notifyRecall', 'ackRecall', 'requestRecovery', 'verifyRecovery'].includes(task))
    return recallAction(t, visible);
  if (['rejectReverse', 'reverseApply', 'reversePayment'].includes(task)) return reverseSettlement(t);
  if (
    ['transfer', 'transferOut', 'transferIn', 'count', 'approveCount', 'rejectCount', 'recall'].includes(task)
  )
    return warehouseOps(t);
  if (
    [
      'request',
      'approveRequest',
      'order',
      'approveOrder',
      'arrival',
      'inspectBuy',
      'accept',
      'returnCustody',
    ].includes(task)
  )
    return procurement(t);
  if (
    [
      'issue',
      'fieldReceive',
      'consume',
      'restore',
      'cost',
      'approveCost',
      'pack',
      'postPack',
      'rejectPack',
    ].includes(task)
  )
    return conversion(t);
  if (
    [
      'sale',
      'approveSale',
      'reserve',
      'load',
      'ship',
      'signed',
      'back',
      'cancel',
      'purchaseBack',
      'return',
      'discount',
      'approveReturn',
    ].includes(task)
  )
    return fulfilment(t);
  if (
    [
      'open',
      'approveOpen',
      'payment',
      'approvePayment',
      'decline',
      'execute',
      'month',
      'sealMonth',
      'reopen',
      'approveReopen',
    ].includes(task)
  )
    return settlement(t);
  ensure(false, '未开放的业务动作', 400);
}
