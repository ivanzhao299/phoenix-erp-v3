import { settlement } from './settlement';
import { reverseSettlement } from './reverse-settlement';
import { financeBoard } from './finance-board';
import { recallAction } from './recall';
import { procurement } from './procurement';
import { adjustment } from './adjustment';
import { ensure, field } from './core';
import { Operations, operationVisible } from './operations-store';
import { Business, statement, meta } from './trade-store';
import { warehouseOps } from './warehouse';
import { fulfilment, remaining } from './fulfilment';
import { conversion } from './conversion';

async function context(x: Operations) {
  ensure(x.c.trading, '尚未安装经营账簿', 403);
  return new Business(x, x.item(x.b.warehouse, 'warehouse')).init();
}
export async function trade(x: Operations) {
  ensure(x.b.module === undefined, '扩展交易尚未开放', 403);
  const t = await context(x);
  const task = field(x.b.task, '业务动作', 32);
  t.requireOpen();
  if (
    [
      'open',
      'approveOpen',
      'rejectOpen',
      'payment',
      'approvePayment',
      'decline',
      'voidPayment',
      'execute',
      'month',
      'sealMonth',
      'rejectMonth',
      'reopen',
      'approveReopen',
      'rejectReopen',
    ].includes(task)
  )
    return settlement(t);
  if (['reverseApply', 'reversePayment', 'rejectReverse'].includes(task)) return reverseSettlement(t);
  if (['notifyRecall', 'ackRecall', 'requestRecovery', 'verifyRecovery'].includes(task))
    return recallAction(t, (viewer, d) => operationVisible(viewer.c, viewer.a, d, viewer.docs));
  if (['purchaseBack', 'approvePurchaseBack', 'rejectPurchaseBack'].includes(task))
    return adjustment(t, true);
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
      'rejectRequest',
      'rejectOrder',
    ].includes(task)
  )
    return procurement(t);
  if (['return', 'discount', 'approveReturn', 'rejectAdjustment'].includes(task)) return adjustment(t, false);
  if (
    [
      'recall',
      'count',
      'approveCount',
      'rejectCount',
      'rejectTransfer',
      'transfer',
      'transferOut',
      'transferIn',
    ].includes(task)
  )
    return warehouseOps(t);
  if (
    [
      'sale',
      'approveSale',
      'rejectSale',
      'reserve',
      'cancel',
      'load',
      'cancelLoad',
      'ship',
      'signed',
      'back',
    ].includes(task)
  )
    return fulfilment(t);
  ensure(
    [
      'issue',
      'fieldReceive',
      'consume',
      'restore',
      'cost',
      'approveCost',
      'rejectCost',
      'pack',
      'postPack',
      'rejectPack',
    ].includes(task),
    '未知经营动作',
    400,
  );
  return conversion(t);
}

export async function tradeBoard(x: Operations) {
  const t = await context(x),
    { w } = t;
  const finance = t.hasScope('financeView');
  const purchases = t.docs
    .filter(
      (d) =>
        d.anchor === w.id &&
        (['t.request', 't.order', 't.arrival', 't.custodyBack', 't.receipt', 't.purchaseBack'].includes(
          d.kind,
        ) ||
          (d.kind === 't.adjust' && meta(d).task === 'purchaseBack')) &&
        operationVisible(x.c, x.a, d, x.docs),
    )
    .map((d) => {
      const v = meta(d);
      const { id, code, version, kind, stage } = d,
        { qty, sku, day, location, file } = d.data;
      return {
        id,
        code,
        version,
        kind,
        stage,
        qty,
        sku,
        day,
        location,
        ref:
          d.data.ref && t.docs.some((r) => r.id === d.data.ref && operationVisible(x.c, x.a, r, x.docs))
            ? d.data.ref
            : undefined,
        ...(x.c.can(x.a, 'attachment', w) &&
        (!location || x.c.can(x.a, 'attachment', x.c.index.get(location)!))
          ? { file }
          : {}),
        remaining:
          d.stage !== 'APPROVED'
            ? undefined
            : d.kind === 't.request'
              ? qty! - t.by('order', d.id).reduce((s, o) => s + o.data.qty!, 0)
              : d.kind === 't.order'
                ? qty! -
                  t
                    .by('arrival', d.id)
                    .reduce(
                      (s, o) => s + Number(o.stage === 'POSTED' ? meta(o).accepted : meta(o).expected),
                      0,
                    )
                : undefined,
        project: v.project,
        adjustment: d.kind === 't.adjust' ? v.task : undefined,
        party: v.party,
        production: v.production,
        expected: v.expected,
        accepted: v.accepted,
        extra: v.extra,
        unit: v.unit,
        quantity: v.quantity,
        ratio: v.ratio,
        ...(finance || (d.kind === 't.adjust' && x.c.can(x.a, 'treasury', w)) || x.c.can(x.a, 'buy', w)
          ? { amount: v.amount, gross: v.gross, tax: v.tax, freight: v.freight, price: v.price, due: v.due }
          : {}),
      };
    });
  const docs = t.docs
    .filter(
      (d) =>
        d.anchor === w.id &&
        d.kind.startsWith('t.') && d.data.trade?.module !== '33' && d.kind !== 't.fxQuote' &&
        !(
          ['t.request', 't.order', 't.arrival', 't.custodyBack', 't.receipt', 't.purchaseBack'].includes(
            d.kind,
          ) ||
          (d.kind === 't.adjust' && meta(d).task === 'purchaseBack') ||
          [
            't.sale',
            't.reserve',
            't.cancel',
            't.load',
            't.ship',
            't.signed',
            't.back',
            't.return',
            't.discount',
          ].includes(d.kind) ||
          (d.kind === 't.adjust' && ['return', 'discount'].includes(meta(d).task))
        ) &&
        operationVisible(x.c, x.a, d, x.docs),
    )
    .map((d) => {
      const { qty, sku, location, house, target, lot, ref, flock, file, day } = d.data;
      const { production, good, loss, packs, wip, bookQty, status, zero, amount } = meta(d);
      return {
        id: d.id,
        code: d.code,
        version: d.version,
        kind: d.kind,
        stage: d.stage,
        qty,
        sku,
        location,
        house,
        target,
        lot,
        ref:
          ref && t.docs.some((r) => r.id === ref && operationVisible(x.c, x.a, r, x.docs)) ? ref : undefined,
        flock,
        day,
        production,
        good,
        loss,
        packs,
        wip,
        bookQty,
        status,
        zero,
        ...(x.c.can(x.a, 'attachment', w) &&
        (!location || x.c.can(x.a, 'attachment', x.c.index.get(location)!))
          ? { file }
          : {}),
        ...(finance || x.c.can(x.a, 'cost', w) ? { amount } : {}),
      };
    });
  const salesOrders = t.docs
    .filter(
      (d) =>
        d.anchor === w.id &&
        ([
          't.sale',
          't.reserve',
          't.cancel',
          't.load',
          't.ship',
          't.signed',
          't.back',
          't.return',
          't.discount',
        ].includes(d.kind) ||
          (d.kind === 't.adjust' && ['return', 'discount'].includes(meta(d).task))) &&
        operationVisible(x.c, x.a, d, x.docs),
    )
    .map((d) => {
      const v = meta(d);
      const { id, code, version, kind, stage } = d,
        { qty, sku, day, location, file } = d.data;
      return {
        id,
        code,
        version,
        kind,
        stage,
        qty,
        sku,
        day,
        location,
        ref:
          d.data.ref && t.docs.some((r) => r.id === d.data.ref && operationVisible(x.c, x.a, r, x.docs))
            ? d.data.ref
            : undefined,
        ...(x.c.can(x.a, 'attachment', w) &&
        (!location || x.c.can(x.a, 'attachment', x.c.index.get(location)!))
          ? { file }
          : {}),
        remaining: remaining(t, d),
        adjustment: d.kind === 't.adjust' ? v.task : undefined,
        party: v.party,
        driver: v.driver,
        vehicle: v.vehicle,
        external: v.external,
        exception: v.exception,
        pieces: v.pieces,
        ...(finance ||
        (d.kind === 't.adjust' && x.c.can(x.a, 'treasury', w)) ||
        (x.c.can(x.a, 'sell', w) &&
          v.priceId &&
          x.c.index.has(v.priceId) &&
          x.c.can(x.a, 'sell', x.c.index.get(v.priceId)!))
          ? { amount: v.amount, price: v.price, due: v.due }
          : {}),
      };
    });
  // A receiver may not have any access to the sending warehouse.
  const inbox = t
    .by('transferOut')
    .filter((d) => {
      if (d.stage !== 'POSTED' || meta(d).dest !== w.id || !x.c.can(x.a, 'receive', w)) return false;
      const loc = x.c.index.get(d.data.target!),
        sku = x.c.index.get(d.data.sku!);
      const zone = loc && x.c.index.get(loc.data.zone);
      return !!(
        loc &&
        sku &&
        zone &&
        zone.data.warehouse === w.id &&
        [loc, sku, zone].every((i) => i.company === w.company && x.c.active(i) && x.c.can(x.a, 'read', i)) &&
        x.c.can(x.a, 'receive', loc)
      );
    })
    .map((d) => ({
      id: d.id,
      version: d.version,
      code: d.code,
      sku: d.data.sku,
      target: d.data.target,
      remaining: d.data.qty! - t.by('transferIn', d.id).reduce((s, r) => s + r.data.qty!, 0),
    }));
  return {
    ...financeBoard(t, finance),
    salesOrders,
    day: t.day,
    currency: t.currency,
    digits: t.digits,
    purchases,
    docs,
    inbox,
    ...(finance ? { facts: t.facts, totals: statement(t.facts) } : {}),
  };
}
