import { checkHandover, shiftHistory } from './shift-handover';
import { restockTrace } from './restock-trace';
import { ensure } from './core';
import { Doc } from './operations-store';
import { allocation, Business, meta, n, total } from './trade-store';

// Only sources with an independently reproducible close may enter the D4 statement.
// Electronic settlements still require a channel reconciliation before a period can close.
const stages: Record<string, string> = {
  't.shift': 'SEALED',
  't.tillOut': 'CLOSED',
  't.tillIn': 'POSTED',
  't.ticket': 'CLOSED',
  't.voidTicket': 'POSTED',
  't.retail': 'POSTED',
  't.shopReturn': 'APPROVED',
  't.retailBack': 'POSTED',
  't.retailRefund': 'POSTED',
  't.restock': 'CLOSED',
  't.restockOut': 'CLOSED',
  't.restockIn': 'POSTED',
  't.shopShortage': 'CLOSED',
  't.shopFound': 'POSTED',
  't.shopExcess': 'CLOSED',
  't.excessBack': 'POSTED',
};

export function checkRetail(t: Business, sources: Doc[], end: string, refunded: ReadonlySet<string>) {
  const rows = sources.filter(
    (d) =>
      d.stage !== 'VOID' && (meta(d).module === '31' || Object.prototype.hasOwnProperty.call(stages, d.kind)),
  );
  const prior = new Map<string, Doc>();
  const transferFiles = new Set<string>();
  const transferRefs = new Set<string>();
  for (const shift of shiftHistory(rows)) {
    const v = meta(shift), previous = prior.get(v.shop);
    const { ref, referenceVersion } = shift.data;
    ensure(ref === previous?.id && referenceVersion === previous?.version, '门店交接班版本断链');
    if (previous) checkHandover(previous, v.shop, v.terminal, v.account, v.float);
    prior.set(v.shop, shift);
  }
  const index = new Map(rows.map((d) => [d.id, d]));
  const related = (kind: string, id: string) =>
    rows.filter((d) => d.kind === 't.' + kind && d.data.ref === id);
  const link = (d: Doc, kind: string, id = d.data.ref) => {
    const r = id && index.get(id);
    ensure(
      r && r.kind === 't.' + kind && meta(r).shop === meta(d).shop && meta(r).terminal === meta(d).terminal,
      '门店来源缺失或跨店',
    );
    return r;
  };
  for (const d of rows) {
    const v = meta(d),
      r = d.data;
    ensure(
      v.module === '31' && stages[d.kind] === d.stage && v.shop && v.terminal,
      '存在未结或未支持的门店单据',
    );
    const returnedBeforeSale = d.kind === 't.voidTicket' && refunded.has(d.id);
    ensure((v.electronic ?? '0') === '0' && (returnedBeforeSale || (!v.providerRef && !v.paymentReference)), '需要门店电子渠道对账');
    // Shop warehouse, terminal and cash bindings are immutable after approval.
    const shop = t.x.c.index.get(v.shop);
    ensure(
      shop &&
        shop.kind === 'shop' &&
        shop.company === d.company &&
        d.company === t.w.company &&
        shop.data.terminal === v.terminal &&
        (d.kind === 't.restockOut' ? shop.data.supply : shop.data.warehouse) === d.anchor &&
        (!r.location || d.kind === 't.restockOut' || shop.data.location === r.location),
      '门店归属与终端或仓位不符',
    );
    if (d.kind === 't.shift') {
      ensure(
        v.account === shop.data.till &&
          v.clearing === shop.data.clearing &&
          v.account !== v.clearing &&
          [v.account, v.clearing].every((id) => {
            const account = t.x.c.index.get(id);
            return (
              account?.kind === 'cash' &&
              account.company === d.company &&
              account.data.currency === t.currency
            );
          }),
        '收银账户与门店绑定不符',
      );
    }
    const facts = t.facts.filter((f) => f.doc === d.id && f.day <= end);
    let line = 0;
    function entry(
      debit: string,
      credit: string,
      amount: string,
      lot?: string,
      account?: string,
      debt = d.id,
    ) {
      if (amount === '0') return;
      const f = facts[line++];
      ensure(
        f &&
          f.version === 1 &&
          f.day === r.day &&
          f.line === line &&
          f.amount === amount &&
          f.debit === debit &&
          f.credit === credit &&
          f.debt === debt &&
          !f.party &&
          (f.lot || undefined) === lot &&
          (f.account || undefined) === account,
        '门店分录与原单、批次或债项不符',
      );
    }
    if (d.kind === 't.shift') {
      const amounts = (kind: string) =>
        rows
          .filter((o) => o.kind === kind && meta(o).shift === d.id)
          .reduce((sum, o) => sum + BigInt(meta(o).cash), 0n);
      const cash = amounts('t.retail') - amounts('t.retailRefund');
      const remitted = related('tillOut', d.id).reduce((s, out) => s + BigInt(meta(out).amount), 0n);
      ensure(
        v.cash === String(cash) &&
          v.actual === v.expected &&
          v.difference === '0' &&
          (v.remitted ?? '0') === String(remitted) &&
          v.expected === String(BigInt(v.float) + cash - remitted) &&
          r.reviewer &&
          r.reviewer !== d.author,
        '封班现金或复核不符',
      );
    }
    if (d.kind === 't.tillOut' || d.kind === 't.tillIn') {
      ensure(r.file && v.external && !transferFiles.has(r.file) && !transferRefs.has(v.external),
        '交存凭据或回执重复');
      transferFiles.add(r.file);
      transferRefs.add(v.external);
    }
    if (d.kind === 't.tillOut') {
      const shift = link(d, 'shift');
      const receipt = link(d, 'tillIn', r.receipt);
      const target = t.x.c.index.get(v.destination);
      ensure(
        shift.id === v.shift && shift.author === d.author && r.referenceVersion === 1 &&
        v.account === meta(shift).account && v.account !== v.destination &&
        target?.kind === 'cash' && target.company === d.company && target.data.type === '现金' &&
        target.data.currency === t.currency && v.currency === t.currency && BigInt(v.amount) > 0n &&
        r.location === shop.data.location && r.location === receipt.data.location &&
        d.version === 2 && receipt.version === 1 && receipt.data.ref === d.id &&
        receipt.data.referenceVersion === 1 && related('tillIn', d.id).length === 1 &&
        d.author !== receipt.author && receipt.author === r.reviewer && r.receipt === receipt.id &&
        r.file && receipt.data.file && r.file !== receipt.data.file && r.proof && receipt.data.proof &&
        v.external && meta(receipt).external && v.external !== meta(receipt).external &&
        ['shift','account','destination','destinationVersion','amount','currency'].every(k =>
          v[k] && v[k] === meta(receipt)[k]),
        '门店交存账户、交接或实收不符',
      );
      entry('CASH_TRANSIT', 'CASH', v.amount, undefined, v.account);
    }
    if (d.kind === 't.tillIn') {
      const out = link(d, 'tillOut');
      ensure(out.data.receipt === d.id, '交存实收缺少原单');
      entry('CASH', 'CASH_TRANSIT', v.amount, undefined, v.destination, out.id);
    }
    if (d.kind === 't.ticket') {
      const sale = link(d, 'retail');
      ensure(
        sale.data.ref === d.id &&
          n(sale) === n(d) &&
          sale.data.lot === r.lot &&
          sale.data.sku === r.sku &&
          ['amount', 'cash', 'electronic', 'price', 'shift'].every((k) => meta(sale)[k] === v[k]) &&
          BigInt(v.tender) - BigInt(v.change) === BigInt(v.amount),
        '小票与销售不符',
      );
    }
    if (d.kind === 't.voidTicket') {
      const original = t.docs.find((x) => x.id === r.ref);
      ensure(
        original?.stage === 'VOID' &&
          original.kind === 't.ticket' &&
          meta(original).shop === v.shop &&
          (meta(original).electronic === '0' || returnedBeforeSale || (v.failedRef && meta(original).failedRef)) &&
          original.data.lot === r.lot &&
          n(original) === n(d),
        '作废小票不符或待核电子渠道',
      );
    }
    if (d.kind === 't.retail') {
      const shift = link(d, 'shift', v.shift);
      const ticket = link(d, 'ticket');
      ensure(
        ticket.data.ref === d.id &&
          v.amount === v.cash &&
          BigInt(v.price) * BigInt(n(d)) === BigInt(v.amount) &&
          shift.author === d.author &&
          shift.anchor === d.anchor,
        '收银金额或班次不符',
      );
      entry('CASH', 'SALES', v.amount, r.lot, meta(shift).account);
      entry('COGS', 'STOCK', v.cost, r.lot);
      const returned = related('retailBack', d.id);
      ensure(
        returned.reduce((s, o) => s + BigInt(meta(o).cost), 0n) ===
          allocation(BigInt(v.cost), n(d), 0, total(returned)),
        '退货累计成本与原票不符',
      );
    }
    if (d.kind === 't.shopReturn') {
      const back = rows.filter((o) => o.kind === 't.retailBack' && meta(o).request === d.id);
      ensure(
        back.length === 1 &&
          back[0].data.ref === r.ref &&
          back[0].author === r.reviewer &&
          n(back[0]) === n(d) &&
          ['cost', 'amount', 'cash'].every((k) => meta(back[0])[k] === v[k]),
        '退货复核与入库不符',
      );
    }
    if (d.kind === 't.retailBack') {
      const sale = link(d, 'retail');
      link(d, 'shopReturn', v.request);
      ensure(
        sale.data.lot === r.lot &&
          sale.data.sku === r.sku &&
          sale.version === r.referenceVersion &&
          BigInt(meta(sale).price) * BigInt(n(d)) === BigInt(v.amount) &&
          v.cash === v.amount &&
          related('retailRefund', d.id).length === 1,
        '退货或退款未核清',
      );
      entry('SALES', 'DUE_OUT', v.amount, r.lot);
      entry('STOCK', 'COGS', v.cost, r.lot);
    }
    if (d.kind === 't.retailRefund') {
      const back = link(d, 'retailBack'),
        shift = link(d, 'shift', v.shift);
      ensure(
        back.version === r.referenceVersion &&
          v.amount === meta(back).amount &&
          v.cash === v.amount &&
          shift.anchor === d.anchor,
        '退款金额或原单不符',
      );
      entry('DUE_OUT', 'CASH', v.amount, undefined, meta(shift).account, back.id);
    }
    if (d.kind === 't.restock') {
      const out = link(d, 'restockOut', r.receipt);
      ensure(
        out.data.ref === d.id &&
          n(out) === n(d) &&
          out.data.sku === r.sku &&
          related('restockOut', d.id).length === 1,
        '补货申请与发运不符',
      );
    }
    if (d.kind === 't.restockOut') {
      const req = link(d, 'restock');
      ensure(
        req.data.receipt === d.id &&
          meta(req).supply === d.anchor &&
          req.anchor === v.dest &&
          req.data.location === r.target,
        '补货仓或库位不符',
      );
      const { ordered, hold } = restockTrace(d, related);
      ensure(!hold, '门店短少未结');
      let done = 0;
      for (const inbound of ordered) {
        const l = t.lots.find((o) => o.id === inbound.data.lot);
        ensure(
          inbound.anchor === req.anchor &&
            inbound.data.location === r.target &&
            l &&
            l.doc === inbound.id &&
            l.valuationDoc === inbound.id &&
            l.origin.previous === r.lot &&
            l.sku === r.sku &&
            l.warehouse === req.anchor &&
            l.qty === n(inbound) &&
            l.amount === String(allocation(BigInt(v.cost), n(d), done, n(inbound))),
          '门店签收批次或成本分摊不符',
        );
        done += n(inbound);
      }
      ensure(done === n(d) && String(done) === r.received, '补货在途未签清');
      entry('TRANSIT', 'STOCK', v.cost, r.lot);
    }
    if (d.kind === 't.restockIn') {
      link(d, 'restockOut');
      const l = t.lots.find((o) => o.id === r.lot);
      ensure(l && l.amount !== null, '门店签收未计价');
      entry('STOCK', 'TRANSIT', l.amount, r.lot);
    }
    if (d.kind === 't.shopShortage') link(d, 'restockOut');
    if (d.kind === 't.shopFound') link(d, 'shopShortage');
    if (d.kind === 't.shopExcess') {
      link(d, 'restockOut');
      const back = link(d, 'excessBack', r.receipt);
      ensure(
        back.data.ref === d.id &&
          n(back) === n(d) &&
          back.data.sku === r.sku &&
          back.author !== d.author &&
          related('excessBack', d.id).length === 1,
        '超收保管尚未核清',
      );
    }
    if (d.kind === 't.excessBack') ensure(link(d, 'shopExcess').data.receipt === d.id, '超收退交无对应保管');
    ensure(line === facts.length, '门店存在额外分录');
  }
  const all = new Map(t.docs.map((o) => [o.id, o]));
  for (const f of t.facts.filter((f) => f.day <= end)) {
    const doc = all.get(f.doc);
    if (doc?.data.trade?.module === '31' || (doc && Object.prototype.hasOwnProperty.call(stages, doc.kind)))
      ensure(index.has(f.doc), '门店分录缺少当期有效来源');
  }
  return index;
}
