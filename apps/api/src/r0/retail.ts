import { refundedVoid } from './refunded-ticket';
import { cashierFailure, failureActions, resolveFailure } from './failed-ticket';
import { independentCount, reliefChoices } from './shift-relief';
import { depositAccounts, transferView, remit } from './retail-cash';
import { checkHandover, shiftHistory } from './shift-handover';
import { restockTrace } from './restock-trace';
import { restock, restockActions, packs, safe, own, dispatchChoices } from './restock';
import { ensure, field, Fields, Item, normalize } from './core';
import { Business, move, meta, n, outgoingCost, allocation, total } from './trade-store';
import { calendar, Data, Doc, Operations, operationVisible } from './operations-store';
import { accountOf } from './reverse-settlement';
import { bankRef, spendable } from './trade-rules';
import { installed, trialEnabled } from './trial-registry';

export async function retailBoard(x: Operations) {
  ensure(await installed(x.db), '门店未安装', 403);
  const w = x.item(x.b.warehouse, 'warehouse');
  const shop = x.item(x.b.shop, 'shop', w.company);
  ensure(shop.data.warehouse === w.id, '门店与仓库不匹配', 403);
  x.right(shop, 'read');
  x.right(w, 'read');
  const enabled = await trialEnabled(x.db, '31');
  const docs = x.docs.filter(
    (d) =>
      (d.anchor === w.id || (d.kind === 't.restockOut' && d.anchor === shop.data.supply)) &&
      d.company === w.company &&
      d.data.trade?.module === '31' &&
      meta(d).shop === shop.id &&
      operationVisible(x.c, x.a, d, x.docs),
  );
  ensure(enabled || docs.length, '门店未启用', 403);
  const t = await new Business(x, w).init();
  const canSell = x.c.can(x.a, 'pos', shop) && x.c.can(x.a, 'pos', w);
  const available =
    enabled && canSell && x.c.can(x.a, 'read', x.item(shop.data.location, 'location', w.company))
      ? await x.db.query(
          `SELECT b.lot,l.sku,l.expires::text AS expires,b.qty::int AS qty,l.origin->>'ratio' AS ratio,
       l.origin->>'code' AS code FROM inv_batches b JOIN r1_lots l ON b.lot=l.id
       JOIN r2_values cost ON cost.lot=l.id WHERE b.location=$1 AND l.warehouse=$2 AND l.company=$3
       AND b.status='AVAILABLE' AND b.qty>0 AND l.origin->>'wip'='false' ORDER BY l.expires,l.id`,
          [shop.data.location, w.id, w.company],
        )
      : [];
  const batches = available.filter((r: { lot: string; sku: string }) => {
    const lot = t.lots.find((l) => l.id === r.lot);
    const sku = x.c.index.get(r.sku);
    return lot && sku && x.c.active(sku) && x.c.can(x.a, 'read', sku) && safe(t, lot);
  });
  const clearing =
    enabled && canSell && (await x.db.query('SELECT 1 FROM r3_merchant WHERE shop=$1', [shop.id])).length > 0;
  const canInspect =
    (x.c.can(x.a, 'shopLead', w) && x.c.can(x.a, 'shopLead', shop)) ||
    (x.c.can(x.a, 'receive', w) && x.c.can(x.a, 'receive', shop) && x.c.can(x.a, 'post', w));
  const traces = new Map(
    docs
      .filter((d) => canInspect && d.kind === 't.restockOut')
      .map((d) => [d.id, restockTrace(d, (kind, id) => t.by(kind, id))]),
  );
  const pending = docs.find(d => d.kind === 't.shift' && ['OPEN', 'COUNTED', 'DIFFERENCE'].includes(d.stage));
  const relief = enabled && pending && !t.by('tillOut').some(d => meta(d).shop === shop.id && d.stage === 'SENT')
    ? await reliefChoices(t, shop, pending) : [];
  const failed = enabled && pending ? await failureActions(t, shop, pending, docs) : undefined;
  const previous = canSell && enabled ? shiftHistory(docs).at(-1) : undefined;
  return {
    // Do not disclose the previous till amount before the incoming count.
    handover: previous?.stage === 'SEALED' ? previous.id : undefined,
    enabled,
    digits: t.digits,
    currency: t.currency,
    batches,
    depositAccounts: enabled && canSell ? depositAccounts(t) : [],
    dispatch: enabled ? await dispatchChoices(t, shop, docs) : [],
    clearing,
    docs: docs.map((d) => ({
      own: d.author === x.a.id,
      failure: failed?.get(d.id),
      pendingFailure: d.kind === 't.ticket' && !!meta(d).voidMaker,
      pendingRefund: d.kind === 't.ticket' && !!meta(d).voidMaker && !!meta(d).paymentReference,
      counter: d.kind === 't.shift' && (d.data.assignee || d.author) === x.a.id,
      relief: d === pending && relief.length ? relief : undefined,
      transfer: transferView(t, d, x.c.index.get(shop.data.location)),
      restock: ['t.restock', 't.restockOut', 't.restockIn'].includes(d.kind)
        ? {
            product: meta(d).product,
            sku: d.data.sku,
            batch: meta(d).batch,
            status: meta(d).status,
            outstanding: d.kind === 't.restockOut' ? n(d) - total(t.by('restockIn', d.id)) : undefined,
            pieces: meta(d).pieces,
            supply: meta(d).sourceName,
            date: meta(d).date,
            external: meta(d).external,
            request: meta(d).request || meta(d).external,
            blocked: canInspect ? !!traces.get(d.id)?.hold : undefined,
            receivable: traces.get(d.id)?.receivable,
            canReceive:
              d.kind === 't.restockOut' &&
              d.stage === 'POSTED' &&
              (traces.get(d.id)?.receivable ?? 0) > 0 &&
              d.author !== x.a.id &&
              x.c.can(x.a, 'receive', shop) &&
              [w, x.c.index.get(shop.data.location)].every(
                (r) => r && x.c.can(x.a, 'read', r) && x.c.can(x.a, 'receive', r) && x.c.can(x.a, 'post', r),
              ),
          }
        : undefined,
      shortage: ['t.shopShortage', 't.shopFound'].includes(d.kind)
        ? {
            product: meta(d).product,
            batch: meta(d).batch,
            external: meta(d).external,
            sent: meta(d).sent,
            missing: d.kind === 't.shopShortage' ? n(d) - total(t.by('shopFound', d.id)) : undefined,
            pieces:
              d.kind === 't.shopShortage'
                ? meta(x.get(d.data.ref, 't.restockOut', ['POSTED', 'CLOSED'])).pieces
                : undefined,
          }
        : undefined,
      custody: ['t.shopExcess', 't.excessBack'].includes(d.kind)
        ? { product: meta(d).product, batch: meta(d).batch, external: meta(d).external }
        : undefined,
      canRecordExcess:
        d.kind === 't.restockOut' &&
        d.stage === 'CLOSED' &&
        d.author !== x.a.id &&
        !t.by('shopExcess', d.id).length &&
        x.c.can(x.a, 'receive', shop) &&
        [w, x.c.index.get(shop.data.location)].every(
          (r) => r && x.c.can(x.a, 'receive', r) && x.c.can(x.a, 'post', r),
        ) &&
        x.c.can(x.a, 'attachment', x.item(shop.data.location, 'location', w.company)),
      recount: meta(d).recount === '1',
      remaining: d.kind === 't.retail' ? n(d) - total(t.by('retailBack', d.id)) : undefined,
      pending: d.kind === 't.retail' && t.by('shopReturn', d.id).some((r) => r.stage === 'PENDING'),
      paid: d.kind === 't.retailBack' && t.by('retailRefund', d.id).length > 0,
      id: d.id,
      code: d.code,
      stage: d.stage,
      version: d.version,
      kind: d.kind,
      amount: meta(d).amount,
      change: meta(d).change,
      qty: d.data.qty,
    })),
  };
}

async function channel(t: Business, shop: Item, d: Doc, amount: bigint, direction: string) {
  if (!amount) return null;
  const [r] = await t.x.db.query(
    `SELECT c.reference,c.outcome,c.amount,c.currency FROM r3_channel c JOIN r3_merchant m USING(merchant)
 WHERE m.shop=$1 AND c.ticket=$2 AND c.direction=$3`,
    [shop.id, d.id, direction],
  );
  if (!r) return null;
  ensure(r.currency === t.currency && BigInt(r.amount) === amount, '渠道金额或币种不一致，保持待核');
  return r as { reference: string; outcome: string };
}
// Only the channel can attest collection. An existing reversal prevents a
// sale, and a later refund must bind to the exact collection posted at sale.
async function receiptEvidence(
  t: Business, ticket: Doc, reference: string, sale?: Doc, posted?: Doc,
): Promise<Fields> {
  const [row] = await t.x.db.query(
    `SELECT p.merchant AS "paymentMerchant",p.reference AS "paymentReference",
       (extract(epoch FROM p.verified_at)*1000000)::bigint::text AS "paidAt",
       (extract(epoch FROM r.verified_at)*1000000)::bigint::text AS "refundedAt"
     FROM r3_channel p JOIN r3_merchant m ON m.merchant=p.merchant
     JOIN r1_documents d ON d.id=p.ticket AND d.kind='t.ticket' AND d.data->'trade'->>'shop'=m.shop::text
     JOIN r1_steps v ON v.doc=p.ticket AND v.version=2 AND v.actor=d.author
       AND v.snapshot->>'stage'='VERIFY' AND v.snapshot->'data'->'trade'=d.data->'trade'
     LEFT JOIN r3_channel r ON r.ticket=p.ticket AND r.direction='REFUND'
     LEFT JOIN r1_steps s ON s.doc=$3 AND s.version=1
     LEFT JOIN r1_steps booked ON booked.doc=$4 AND booked.version=1
     WHERE p.ticket=$1 AND p.direction='PAY' AND p.outcome='CONFIRMED'
       AND ($4::uuid IS NULL OR (booked.snapshot->'data'=$5::jsonb
         AND booked.snapshot->>'stage'='POSTED'
         AND booked.snapshot->>'kind'=CASE WHEN $3::uuid IS NULL THEN 't.retail' ELSE 't.retailRefund' END
         AND COALESCE(r.verified_at,p.verified_at)<=booked.at_time))
       AND p.verified_at BETWEEN v.at_time AND clock_timestamp()
       AND p.currency=d.data->'trade'->>'currency' AND p.amount::text=d.data->'trade'->>'electronic'
       AND btrim(p.merchant)<>'' AND btrim(p.reference)<>''
       AND (($3::uuid IS NULL AND r.ticket IS NULL AND p.reference=$2)
         OR ($3 IS NOT NULL AND r.reference=$2 AND r.outcome='CONFIRMED' AND btrim(r.reference)<>''
           AND r.merchant=p.merchant AND p.amount=r.amount AND p.currency=r.currency
           AND s.snapshot->>'kind'='t.retail' AND s.snapshot->'data'->>'ref'=d.id::text
           AND s.snapshot->'data'->'trade'->>'providerRef'=p.reference
           AND s.snapshot->'data'->'trade'->>'paymentMerchant'=p.merchant
           AND s.snapshot->'data'->'trade'->>'paidAt'=(extract(epoch FROM p.verified_at)*1000000)::bigint::text
           AND s.snapshot->'data'->'trade'->>'electronic'=p.amount::text
           AND s.snapshot->'data'->'trade'->>'currency'=p.currency
           AND p.verified_at<=s.at_time AND r.verified_at BETWEEN s.at_time AND clock_timestamp()))
       AND NOT EXISTS(SELECT FROM unnest(ARRAY['public.r3_merchant','public.r3_channel']) rel
         WHERE has_any_column_privilege(current_user,rel,'INSERT,UPDATE')
           OR has_table_privilege(current_user,rel,'DELETE,TRUNCATE'))`,
    [ticket.id, reference, sale?.id ?? null, posted?.id ?? null, posted?.data ?? null],
  );
  ensure(
    row && (!sale || (row.paymentReference === meta(sale).providerRef &&
      row.paymentMerchant === meta(sale).paymentMerchant && row.paidAt === meta(sale).paidAt)),
    posted ? '渠道回执与已入账交易不符，请先核对原票' : '支付凭据已变化、时间异常或已有退款，请核对原票',
  );
  return sale
    ? { ...row, providerRef: reference }
    : { paymentMerchant: row.paymentMerchant, paidAt: row.paidAt, providerRef: reference };
}
// Check gross receipts, even when a refund reduces the shift net to zero.
// A later shift may refund a previous shift's sale. Bind both legs to that sale.
async function replayShiftReceipts(t: Business, shift: Doc) {
  const sales = new Map(t.by('retail').map((d) => [d.id, d]));
  const backs = new Map(t.by('retailBack').map((d) => [d.id, d]));
  const checks = new Map<string, { sale: Doc; refund?: Doc }>();
  const current = (d: Doc) => meta(d).shift === shift.id && meta(d).electronic !== '0';
  for (const sale of sales.values()) {
    if (current(sale)) checks.set(sale.id, { sale });
  }
  for (const refund of t.by('retailRefund').filter(current)) {
    const back = backs.get(refund.data.ref!);
    const sale = back && sales.get(back.data.ref!);
    ensure(sale && !checks.get(sale.id)?.refund && meta(refund).shop === meta(shift).shop &&
      meta(refund).electronic === meta(sale).electronic, '渠道回执与退款原单不符');
    checks.set(sale.id, { sale, refund });
  }
  for (const { sale, refund } of checks.values()) {
    const ticket = t.x.get(sale.data.ref, 't.ticket', ['CLOSED']);
    const posted = refund ?? sale;
    ensure(ticket.data.ref === sale.id && meta(sale).shop === meta(shift).shop &&
      meta(ticket).shop === meta(shift).shop && meta(ticket).electronic === meta(sale).electronic,
      '渠道回执与销售原票不符');
    const proof = await receiptEvidence(t, ticket, meta(posted).providerRef, refund ? sale : undefined, posted);
    ensure(Object.entries(proof).every(([k, value]) => meta(posted)[k] === value),
      '渠道回执与入账版本不符');
  }
}
export function shiftTotals(t: Business, s: Doc) {
  const sum = (kind: string, k: string) =>
    t
      .by(kind)
      .filter((d) => meta(d).shift === s.id)
      .reduce((p, d) => p + BigInt(meta(d)[k]), 0n);
  const remitted = sum('tillOut', 'amount');
  const cash = sum('retail', 'cash') - sum('retailRefund', 'cash'),
    electronic = sum('retail', 'electronic') - sum('retailRefund', 'electronic');
  return {
    cash: String(cash),
    electronic: String(electronic),
    remitted: String(remitted),
    expected: String(BigInt(meta(s).float) + cash - remitted),
  };
}
export async function retail(ops: Operations) {
  ensure(await trialEnabled(ops.db, '31'), '门店未启用', 403);
  const t = await new Business(ops, ops.item(ops.b.warehouse, 'warehouse')).init();
  t.requireOpen();
  const { x, w } = t,
    { a, b } = x;
  const task = field(b.task, '门店动作'),
    proof = field(b.proof, '凭据');
  const shop = t.item(b.shop, 'shop');
  const s = shop.data;
  ensure(s.warehouse === w.id && b.terminal === s.terminal, '终端或门店仓不匹配', 403);
  const base: Fields = {
    module: '31',
    shop: shop.id,
    terminal: s.terminal,
    localDay: calendar(x.c, w, x.now).inventory,
  };
  if (restockActions.includes(task)) return restock(t, shop, base, task, proof);
  const supervisor = ['requestFailedVoid', 'withdrawFailedVoid', 'requestRefundVoid', 'withdrawRefundVoid', 'receiveTill', 'relieveShift', 'sealShift', 'requestRecount', 'authorizeBack', 'rejectBack'].includes(task);
  const role = task === 'receiveTill' ? 'treasury' : supervisor ? 'shopLead' : 'pos';
  t.right(role);
  x.right(shop, role);
  const loc = t.location(s.location, role, '成品');
  const current = t
    .by('shift')
    .find((d) => meta(d).shop === shop.id && ['OPEN', 'COUNTED', 'DIFFERENCE'].includes(d.stage));
  if (task === 'openShift') {
    ensure(!current, '门店已有未结班次');
    for (const id of [s.till, s.clearing]) {
      const r = t.item(id, 'cash');
      ensure(
        r.data.currency === t.currency && t.by('open').some((o) => o.anchor === id && o.stage === 'POSTED'),
        '须先核准本币账户期初',
      );
    }
    const opening = t.amount(b.float, true);
    ensure(opening === spendable(t, s.till), '备用金与现金账不符');
    const previous = shiftHistory(t.by('shift').filter((o) => meta(o).shop === shop.id)).at(-1);
    if (previous) {
      ensure(b.id === previous.id && b.version === previous.version, '请刷新并核对上一封班版本');
      ensure(previous.anchor === w.id && operationVisible(x.c, a, previous, x.docs), '无上班交接权限', 403);
      checkHandover(previous, shop.id, s.terminal, s.till, String(opening));
    } else ensure(b.id === undefined && b.version === undefined, '首次开班不能指定上班');
    return t.create(
      'shift',
      'OPEN',
      { ...base, float: String(opening), account: s.till, clearing: s.clearing },
      { proof, ...(previous ? { ref: previous.id, referenceVersion: previous.version } : {}) },
    );
  }
  ensure(current, '请先开班');
  const shift = current;
  if (task !== 'receiveTill') {
    ensure(!t.by('tillOut').some(o => meta(o).shop === shop.id && o.stage === 'SENT'), '交存仍在途，须先核收');
  }
  if (['requestFailedVoid', 'confirmFailedVoid', 'withdrawFailedVoid', 'requestRefundVoid', 'confirmRefundVoid', 'withdrawRefundVoid'].includes(task))
    return resolveFailure(t, shop, shift, loc, base, task, proof);
  if (['relieveShift', 'countShift', 'sendTill'].includes(task)) {
    ensure(
      !t.by('retailBack').some((o) => meta(o).shop === shop.id && !t.by('retailRefund', o.id).length),
      '尚有未结原路退款',
    );
    ensure(
      !t.docs.some(
        (d) => d.data.trade?.shop === shop.id && ['HELD', 'VERIFY', 'REFUND', 'PENDING'].includes(d.stage),
      ),
      '有待核支付、退货或未决单据',
    );
  }
  if (task === 'relieveShift') {
    const d = t.current('shift', 'OPEN', 'COUNTED', 'DIFFERENCE');
    ensure(d.id === shift.id, '非当前班次');
    const assignee = (await reliefChoices(t, shop, d)).find(u => u.id === b.assignee);
    ensure(assignee, '当前经办仍可点收或代点人无资格', 403);
    const file = await x.file(loc);
    return x.change(d, 'OPEN', {
      assignee: assignee.id, assignedBy: a.id, assignmentReason: proof, file,
      trade: { ...meta(d), recount: '1', reliefVersion: String(d.version + 1), reliefFile: file },
    });
  }
  if (task === 'requestRecount') {
    const d = t.current('shift', 'DIFFERENCE');
    ensure(d.id === shift.id, '非当前班次');
    await independentCount(t, shop, d);
    // OPEN retains the single-shift constraint. This is a count-only state.
    // Prior counts and proof remain immutable in r1_steps.
    return x.change(d, 'OPEN', {
      reviewer: a.id,
      signProof: proof,
      file: await x.file(loc),
      trade: { ...meta(d), recount: '1' },
    });
  }
  if (task === 'sealShift') {
    const d = t.current('shift', 'COUNTED', 'DIFFERENCE');
    ensure(d.id === shift.id, '非当前班次');
    await independentCount(t, shop, d);
    ensure(
      d.stage === 'COUNTED' && meta(d).difference === '0' && meta(d).actual === meta(d).expected,
      '首点存在盘差，请先独立核清',
    );
    await replayShiftReceipts(t, d);
    const expected = shiftTotals(t, d);
    ensure(
      expected.electronic === meta(d).electronic &&
        expected.expected === meta(d).expected &&
        expected.expected === String(t.amount(b.actual, true)) &&
        spendable(t, s.till) === BigInt(expected.expected),
      '复点、资金与应交不符，请先核清',
    );
    return x.change(d, 'SEALED', { reviewer: a.id, signProof: proof });
  }
  ensure(shift.stage === 'OPEN' && (supervisor || (shift.data.assignee || shift.author) === a.id), '请使用本人的在班终端', 403);
  ensure(meta(shift).recount !== '1' || task === 'countShift', '盘差复点期间禁止收银');
  if (task === 'receiveTill') return remit(t, shop, loc, shift, base, proof, shiftTotals(t, shift).expected, true);
  if (task === 'countShift' || task === 'sendTill') {
    ensure(t.current('shift', 'OPEN').id === shift.id, '班次已变');
    await replayShiftReceipts(t, shift);
    const sums = shiftTotals(t, shift);
    if (task === 'sendTill') return remit(t, shop, loc, shift, base, proof, sums.expected, false);
    const actual = t.amount(b.actual, true),
      difference = actual - BigInt(sums.expected);
    return x.change(shift, difference ? 'DIFFERENCE' : 'COUNTED', {
      proof,
      file: difference ? await x.file(loc) : undefined,
      trade: { ...meta(shift), ...sums, actual: String(actual), difference: String(difference) },
    });
  }
  const basis: Fields = { ...base, shift: shift.id };
  if (task === 'ticket') {
    const shelf = t.item(b.shelf, 'shelf', 'pos'),
      l = t.lot(b.lot);
    ensure(
      shelf.data.shop === shop.id &&
        shelf.data.sku === l.sku &&
        l.origin.parent &&
        !l.origin.wip &&
        l.amount !== null,
      '非本店价目或未完成品',
    );
    ensure(safe(t, l), '商品不符合销售条件');
    const qty = packs(b.qty, l.origin.ratio),
      price = t.amount(shelf.data.retailPrice),
      amount = price * BigInt(qty);
    await t.available(l, loc.id, qty);
    const tender = t.amount(b.tender, true),
      electronic = t.amount(b.electronic, true);
    ensure(
      electronic <= amount && tender >= amount - electronic && (tender === 0n || electronic < amount),
      '票面、现金或找零不符',
    );
    if (electronic)
      ensure(
        (await x.db.query('SELECT 1 FROM r3_merchant WHERE shop=$1', [shop.id])).length,
        '未核准电子渠道，仅可现金演练',
      );
    const external = normalize(field(b.external, '收银交易号'));
    ensure(
      !t.docs.some((r) => r.kind === 't.ticket' && meta(r).shop === shop.id && meta(r).external === external),
      '本店收银交易号已登记',
    );
    const held = await t.move(
      'ticket',
      {
        ...basis,
        external,
        shelf: shelf.id,
        sv: String(shelf.version),
        amount: String(amount),
        price: String(price),
        tender: String(tender),
        change: String(tender + electronic - amount),
        electronic: String(electronic),
        cash: String(amount - electronic),
      },
      { proof, location: loc.id, lot: l.id, sku: l.sku, qty },
      [move(l.id, loc.id, -qty), move(l.id, loc.id, qty, 'RESERVED')],
    );
    return x.change(held, electronic ? 'VERIFY' : 'HELD', {});
  }
  if (task === 'checkout' || task === 'voidTicket') {
    const d = t.current('ticket', 'VERIFY', 'HELD'),
      v = meta(d);
    own(t, d, shop);
    ensure(!v.voidMaker, '独立作废申请尚未撤回');
    ensure(d.author === a.id && v.shift === shift.id, '收银身份或班次有误', 403);
    const l = t.lot(d.data.lot, false),
      qty = n(d),
      electronic = BigInt(v.electronic);
    t.item(s.till, 'cash');
    t.item(s.clearing, 'cash');
    const result = await channel(t, shop, d, electronic, 'PAY');
    if (electronic) ensure(result, '渠道结果待核，请查原票');
    const recalled = t.by('recall', l.origin.report).length > 0;
    if (!recalled) await t.available(l, loc.id, qty, 'RESERVED');
    if (task === 'voidTicket') {
      if (result?.outcome === 'CONFIRMED') {
        t.right('pay');
        t.right('treasury');
        accountOf(t, s.clearing);
        const reversal = await channel(t, shop, d, electronic, 'REFUND');
        ensure(reversal?.outcome === 'CONFIRMED', '已扣款，请等待原路退回确认');
        Object.assign(basis, await refundedVoid(t, d, result.reference, reversal.reference));
      }
      const data: Data = { ref: d.id, lot: l.id, sku: l.sku, location: loc.id, qty, proof };
      if (result?.outcome === 'CONFIRMED') data.referenceVersion = d.version;
      if (result && result.outcome !== 'CONFIRMED') {
        ensure(result.outcome === 'FAILED', '渠道结果待核，请查原票');
        const final = await cashierFailure(t, d, result.reference);
        Object.assign(basis, final);
        data.referenceVersion = d.version;
        await x.change(d, 'VOID', { reason: proof, trade: { ...v, ...final } });
      } else await x.change(d, 'VOID', { reason: proof });
      if (recalled) return t.create('voidTicket', 'POSTED', basis, data);
      return t.move('voidTicket', basis, data, [
        move(l.id, loc.id, -qty, 'RESERVED'),
        move(l.id, loc.id, qty, safe(t, l) ? 'AVAILABLE' : 'QUARANTINE'),
      ]);
    }
    ensure(!recalled && (!result || result.outcome === 'CONFIRMED'), '已召回或渠道失败');
    const receipt = result ? await receiptEvidence(t, d, result.reference) : {};
    const shelf = t.item(v.shelf, 'shelf', 'pos');
    ensure(
      shelf.data.shop === shop.id &&
        shelf.data.sku === l.sku &&
        String(shelf.version) === v.sv &&
        t.amount(shelf.data.retailPrice) === BigInt(v.price),
      '价目已变化，请作废原票后重开',
    );
    ensure(safe(t, l), '安全依据已变化，请冲正原支付');
    const cost = await outgoingCost(t, l, qty);
    const sale = await t.move(
      'retail',
      { ...v, external: d.code, cost: String(cost), ...receipt },
      { ref: d.id, location: loc.id, sku: l.sku, lot: l.id, qty, proof },
      [move(l.id, loc.id, -qty, 'RESERVED')],
    );
    for (const [account, amount] of [
      [s.till, BigInt(v.cash)],
      [s.clearing, electronic],
    ] as const)
      await t.post(sale, 'CASH', 'SALES', amount, { account, lot: l.id });
    await t.post(sale, 'COGS', 'STOCK', cost, { lot: l.id });
    await x.change(d, 'CLOSED', { ref: sale.id });
    return sale;
  }
  if (task === 'returnTicket') {
    const sale = t.visibleCurrent('retail', 'POSTED');
    own(t, sale, shop);
    const l = t.lot(sale.data.lot, false),
      qty = packs(b.qty, l.origin.ratio);
    const done = total(t.by('retailBack', sale.id));
    ensure(!t.by('shopReturn', sale.id).some((r) => r.stage === 'PENDING'), '已有待审退货');
    ensure(!BigInt(meta(sale).electronic) || (!done && qty === n(sale)), '电子支付只支持整票原路退回');
    const cash = allocation(BigInt(meta(sale).cash), n(sale), done, qty),
      amount = BigInt(meta(sale).price) * BigInt(qty);
    return t.create(
      'shopReturn',
      'PENDING',
      {
        ...basis,
        external: normalize(field(b.external, '退货凭据')),
        cash: String(cash),
        electronic: String(amount - cash),
        amount: String(amount),
        cost: String(allocation(BigInt(meta(sale).cost), n(sale), done, qty)),
      },
      {
        ref: sale.id,
        sku: l.sku,
        location: loc.id,
        lot: l.id,
        qty,
        referenceVersion: sale.version,
        proof,
        file: await x.file(loc),
      },
    );
  }
  if (task === 'authorizeBack' || task === 'rejectBack') {
    const d = t.current('shopReturn', 'PENDING');
    own(t, d, shop);
    ensure(meta(d).shift === shift.id && d.author === shift.author, '申请不属于当前班次');
    if (task === 'rejectBack') return t.reject(d, proof);
    t.independent(d, 'pos');
    const maker = x.user(d.author);
    x.right(shop, 'pos', maker);
    t.location(loc.id, 'pos', '成品', maker);
    const sale = x.get(d.data.ref, 't.retail', ['POSTED'], d.data.referenceVersion);
    own(t, sale, shop);
    ensure(
      [a, maker].every((who) => operationVisible(x.c, who, sale, x.docs)),
      '原销售已超出授权',
      403,
    );
    const done = total(t.by('retailBack', sale.id));
    const info = meta(sale);
    ensure(
      d.data.lot === sale.data.lot &&
        d.data.sku === sale.data.sku &&
        d.data.location === sale.data.location &&
        BigInt(meta(d).amount) === BigInt(info.price) * BigInt(n(d)) &&
        BigInt(meta(d).cash) === allocation(BigInt(info.cash), n(sale), done, n(d)) &&
        BigInt(meta(d).cost) === allocation(BigInt(info.cost), n(sale), done, n(d)),
      '原销售与退货不符',
    );
    t.right('post');
    t.location(loc.id, 'post');
    const l = t.lot(d.data.lot, false),
      qty = n(d);
    const back = await t.move(
      'retailBack',
      { ...meta(d), external: d.code, request: d.id },
      {
        ref: d.data.ref,
        referenceVersion: sale.version,
        location: loc.id,
        lot: l.id,
        sku: l.sku,
        qty,
        proof,
      },
      [move(l.id, loc.id, qty, 'QUARANTINE')],
    );
    await t.post(back, 'SALES', 'DUE_OUT', BigInt(meta(d).amount), { lot: l.id });
    await t.post(back, 'STOCK', 'COGS', BigInt(meta(d).cost), { lot: l.id });
    await x.change(d, 'APPROVED', { reviewer: a.id, signProof: proof });
    return back;
  }
  ensure(task === 'payBack', '未知门店动作', 400);
  const d = t.visibleCurrent('retailBack', 'POSTED'),
    v = meta(d);
  own(t, d, shop);
  ensure(v.shift === shift.id && !t.by('retailRefund', d.id).length, '原班已结或已退款');
  const sale = x.get(d.data.ref, 't.retail', ['POSTED'], d.data.referenceVersion);
  own(t, sale, shop);
  ensure(operationVisible(x.c, a, sale, x.docs), '原销售已超出授权', 403);
  const liability = t.facts.filter(
    (f) => f.doc === d.id && f.version === d.version && f.credit === 'DUE_OUT',
  );
  ensure(
    liability.length === 1 &&
      liability[0].debit === 'SALES' &&
      liability[0].debt === d.id &&
      liability[0].lot === d.data.lot &&
      liability[0].amount === v.amount,
    '退款与销售冲回不符',
  );
  t.right('pay');
  t.right('treasury');
  accountOf(t, s.till);
  accountOf(t, s.clearing);
  const cash = BigInt(v.cash),
    electronic = BigInt(v.electronic);
  const ticket = x.get(sale.data.ref, 't.ticket', ['CLOSED']);
  // The installer registers the refund against the original ticket, not any equal-value return.
  const result = await channel(t, shop, ticket, electronic, 'REFUND');
  if (electronic) {
    const original = await channel(t, shop, ticket, BigInt(meta(sale).electronic), 'PAY');
    ensure(
      ticket.data.ref === sale.id &&
        original?.outcome === 'CONFIRMED' &&
        original.reference === meta(sale).providerRef &&
        result?.outcome === 'CONFIRMED',
      '原路退款待核',
    );
  }
  const receipt = result ? await receiptEvidence(t, ticket, result.reference, sale) : {};
  ensure(cash <= spendable(t, s.till) && electronic <= spendable(t, s.clearing), '账户可退余额不足');
  const r = await t.create(
    'retailRefund',
    'POSTED',
    {
      ...basis,
      amount: v.amount,
      cash: v.cash,
      electronic: v.electronic,
      external: bankRef(t),
      ...receipt,
    },
    {
      ref: d.id,
      referenceVersion: d.version,
      location: loc.id,
      sku: d.data.sku,
      proof,
      file: await x.file(loc),
    },
  );
  await t.post(r, 'DUE_OUT', 'CASH', cash, { account: s.till, debt: d.id });
  await t.post(r, 'DUE_OUT', 'CASH', electronic, { account: s.clearing, debt: d.id });
  return r;
}
