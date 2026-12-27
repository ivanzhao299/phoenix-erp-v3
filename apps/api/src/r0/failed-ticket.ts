import { isDeepStrictEqual } from 'node:util';
import { Actor, ensure, Fields, Item } from './core';
import { Doc } from './operations-store';
import { Business, meta, move, n } from './trade-store';
import { safe } from './restock';
import { paymentFields, pureElectronic, refundReceipts, sameRefund } from './refunded-ticket';
import { accountOf } from './reverse-settlement';

type Failure = {
  evidence: string;
  ticket: string;
  reference: string;
  merchant: string;
  amount: string;
  currency: string;
};

// The channel is populated out of band. Neither UI flags nor a timeout can
// establish failure. A contradictory refund anywhere on the ticket blocks it.
async function failures(t: Business, tickets: Doc[]) {
  if (!tickets.length) return new Map<string, Failure>();
  const [installed] = await t.x.db.query(`SELECT current_database()='phoenix_r0_preview' AND
    has_table_privilege(current_user,to_regclass('public.r3_decline_proof'),'SELECT') AND
    NOT has_any_column_privilege(current_user,to_regclass('public.r3_decline_proof'),'INSERT,UPDATE') AND
    NOT has_table_privilege(current_user,to_regclass('public.r3_decline_proof'),'DELETE,TRUNCATE') AS ok`);
  if (!installed.ok) return new Map<string, Failure>();
  const rows: Failure[] = await t.x.db.query(
    `SELECT p.ticket,p.reference,p.merchant,p.amount::text,p.currency,f.evidence
     FROM r3_channel p JOIN r3_merchant m USING(merchant)
     JOIN public.r3_decline_proof f ON f.ticket=p.ticket AND f.merchant=p.merchant AND f.reference=p.reference
       AND f.direction=p.direction AND f.outcome=p.outcome AND f.attested<=clock_timestamp() JOIN r1_documents d ON d.id=p.ticket
     WHERE p.ticket=ANY($1::uuid[]) AND p.direction='PAY' AND p.outcome='FAILED'
       AND p.verified_at<=clock_timestamp() AND btrim(p.reference)<>''
       AND d.kind='t.ticket' AND d.data->'trade'->>'shop'=m.shop::text
       AND NOT EXISTS (SELECT FROM r3_channel f WHERE f.ticket=p.ticket AND f.direction='REFUND')`,
    [tickets.map((d) => d.id)],
  );
  return new Map(rows.map((row) => [row.ticket, row]));
}

function matches(d: Doc, result?: Failure): result is Failure {
  const v = meta(d);
  return (
    !!result &&
    result.ticket === d.id &&
    v.electronic === result.amount &&
    v.amount === result.amount &&
    v.currency === result.currency &&
    v.tender === '0' &&
    v.cash === '0'
  );
}

// The cashier may void their own ticket, but a channel status alone is mutable.
// Use the same independently attested final outcome as the handover path.
export async function cashierFailure(t: Business, ticket: Doc, reference: string): Promise<Fields> {
  const result = (await failures(t, [ticket])).get(ticket.id);
  ensure(
    ticket.author === t.x.a.id &&
      ticket.stage === 'VERIFY' &&
      !meta(ticket).voidMaker &&
      matches(ticket, result) &&
      result.reference === reference &&
      !t.by('retail', ticket.id).length &&
      !t.by('voidTicket', ticket.id).length,
    '整笔电子支付缺少有效终态证明或存在冲突，请保持待核',
  );
  return { failedRef: result.reference, failedMerchant: result.merchant, failedEvidence: result.evidence };
}

function authorized(t: Business, shop: Item, user: Actor, role: 'shopLead' | 'pos') {
  const loc = t.x.c.index.get(shop.data.location);
  const zone = loc && t.x.c.index.get(loc.data.zone);
  return !!(
    loc &&
    zone &&
    t.x.c.active(loc) &&
    t.x.c.active(zone) &&
    zone.data.warehouse === t.w.id &&
    t.x.c.can(user, 'read', zone) &&
    [t.w, shop, loc].every((r) => t.x.c.can(user, 'read', r) && t.x.c.can(user, role, r))
  );
}

export async function failureActions(t: Business, shop: Item, shift: Doc, docs: Doc[]) {
  const actions = new Map<string,
    'request' | 'confirm' | 'withdraw' | 'refundRequest' | 'refundConfirm' | 'refundWithdraw'
  >();
  const { x } = t;
  const tickets = docs.filter(
    (d) =>
      d.kind === 't.ticket' &&
      d.stage === 'VERIFY' &&
      d.author === shift.author &&
      d.data.location === shop.data.location &&
      meta(d).shift === shift.id &&
      meta(d).terminal === shop.data.terminal,
  );
  if (!tickets.length || shift.stage !== 'OPEN' || meta(shift).recount === '1') return actions;
  const [maker] = await x.db.query('SELECT person FROM r0_users WHERE id=$1', [shift.author]);
  if (!maker?.person || maker.person === x.a.person) return actions;
  const lead = authorized(t, shop, x.a, 'shopLead');
  const owner = x.users.find((u) => u.id === shift.author);
  const inactive = !owner || !authorized(t, shop, owner, 'pos');
  const loc = x.item(shop.data.location, 'location', shop.company);
  const receipts = await failures(t, tickets);
  const refunds = await refundReceipts(t, tickets.map((d) => d.id));
  const clearing = x.c.index.get(shop.data.clearing);
  const treasury = clearing && clearing.kind === 'cash' && clearing.company === t.w.company &&
    meta(shift).clearing === clearing.id && x.c.active(clearing) && clearing.data.currency === t.currency &&
    x.c.can(x.a, 'read', clearing) && x.c.can(x.a, 'treasury', clearing) && x.c.can(x.a, 'treasury', t.w) &&
    t.by('open').some((o) => o.anchor === clearing.id && o.stage === 'POSTED');
  for (const ticket of tickets) {
    const r = meta(ticket),
      failed = receipts.get(ticket.id),
      refund = refunds.get(ticket.id);
    if (r.voidMaker && lead) actions.set(ticket.id, r.paymentReference ? 'refundWithdraw' : 'withdraw');
    if (
      !inactive ||
      !(matches(ticket, failed) || (refund && pureElectronic(ticket))) ||
      !x.c.can(x.a, 'attachment', loc) ||
      t.by('retail', ticket.id).length ||
      t.by('voidTicket', ticket.id).length
    )
      continue;
    if (!r.voidMaker) {
      if (lead) actions.set(ticket.id, refund ? 'refundRequest' : 'request');
      continue;
    }
    const requester = x.users.find((u) => u.id === r.voidMaker);
    if (
      requester &&
      requester.person !== maker.person &&
      requester.person !== x.a.person &&
      authorized(t, shop, requester, 'shopLead') &&
      x.c.can(requester, 'attachment', loc) &&
      authorized(t, shop, x.a, 'pos') &&
      x.c.can(x.a, 'pay', t.w)
    ) {
      if (refund && treasury && sameRefund(ticket, refund)) actions.set(ticket.id, 'refundConfirm');
      if (failed && r.failedRef === failed.reference && r.failedEvidence === failed.evidence &&
          r.failedMerchant === failed.merchant) actions.set(ticket.id, 'confirm');
    }
  }
  return actions;
}

export async function resolveFailure(
  t: Business,
  shop: Item,
  shift: Doc,
  loc: Item,
  base: Fields,
  task: string,
  proof: string,
) {
  const { x } = t;
  const ticket = t.visibleCurrent('ticket', 'VERIFY'),
    v = meta(ticket);
  ensure(
    v.shop === shop.id && ticket.company === shop.company && v.currency === t.currency,
    '小票门店或币种不符',
  );
  const action = (await failureActions(t, shop, shift, [ticket])).get(ticket.id);
  const refund = task.endsWith('RefundVoid');
  if (task === 'withdrawFailedVoid' || task === 'withdrawRefundVoid') {
    // A different manager may release an abandoned request even if its author left.
    ensure(action && v.voidMaker && !!v.paymentReference === refund, '无对应的待撤销作废申请', 403);
    x.right(shop, 'shopLead');
    if (refund) {
      const restored = { ...v };
      for (const k of ['voidMaker','voidFile','voidProof','paymentReference','refundReference','paymentMerchant','paidAt','refundedAt'])
        delete restored[k];
      return x.change(ticket, 'VERIFY', { reason: proof, trade: restored });
    }
    return x.change(ticket, 'VERIFY', {
      reason: proof,
      trade: {
        ...v,
        voidMaker: '',
        voidFile: '',
        voidProof: '',
        failedRef: '',
        failedMerchant: '',
        failedEvidence: '',
      },
    });
  }
  const request = task === 'requestFailedVoid' || task === 'requestRefundVoid';
  const expected = refund
    ? (request ? 'refundRequest' : 'refundConfirm')
    : (request ? 'request' : 'confirm');
  ensure(
    action === expected,
    refund ? '须核实原路退回和离岗身份，主管与资金复核须独立' : '须为已离岗原收银员的整笔失败支付，且经办与复核独立',
    403,
  );
  const file = await x.file(loc);
  let fields: Fields;
  if (refund) {
    const pair = (await refundReceipts(t, [ticket.id])).get(ticket.id);
    ensure(pair && pureElectronic(ticket) && (request || sameRefund(ticket, pair)), '原路退回凭据已变化');
    fields = paymentFields(pair);
    if (request) {
      // Only the posted void consumes the company's unique providerRef.
      fields.refundReference = fields.providerRef;
      delete fields.providerRef;
    } else {
      t.right('treasury');
      accountOf(t, shop.data.clearing);
    }
  } else {
    const failed = (await failures(t, [ticket])).get(ticket.id);
    ensure(matches(ticket, failed), '渠道失败凭据无效');
    fields = { failedRef: failed.reference, failedMerchant: failed.merchant, failedEvidence: failed.evidence };
  }
  if (request)
    return x.change(ticket, 'VERIFY', {
      trade: {
        ...v,
        voidMaker: x.a.id,
        voidFile: file,
        voidProof: proof,
        ...fields,
      },
    });
  ensure(
    (refund || Object.entries(fields).every(([k, value]) => v[k] === value)) && v.voidFile && v.voidProof,
    '申请凭据已变化',
  );
  const lot = t.lot(ticket.data.lot, false),
    qty = n(ticket);
  const recalled = t.by('recall', lot.origin.report).length > 0;
  if (!recalled) await t.available(lot, loc.id, qty, 'RESERVED');
  const data = {
    ref: ticket.id,
    referenceVersion: ticket.version,
    lot: lot.id,
    sku: lot.sku,
    location: loc.id,
    qty,
    proof,
    file,
  };
  const trade = {
    ...base,
    shift: shift.id,
    ...fields,
  };
  await x.change(ticket, 'VOID', { reviewer: x.a.id, signProof: proof, file });
  if (recalled) return t.create('voidTicket', 'POSTED', trade, data);
  return t.move('voidTicket', trade, data, [
    move(lot.id, loc.id, -qty, 'RESERVED'),
    move(lot.id, loc.id, qty, safe(t, lot) ? 'AVAILABLE' : 'QUARANTINE'),
  ]);
}

export async function verifyFailures(t: Business, sources: Doc[]) {
  const voids = sources.filter((d) => d.kind === 't.voidTicket' && d.stage === 'POSTED');
  const originals = t.docs.filter(
    (d) => d.kind === 't.ticket' && d.stage === 'VOID' && ((meta(d).voidMaker && !meta(d).paymentReference) || meta(d).failedRef),
  );
  const pairs = voids
    .map((doc) => ({ doc, original: originals.find((d) => d.id === doc.data.ref) }))
    .filter((p) => p.original || meta(p.doc).failedRef);
  if (!pairs.length) return;
  const receipts = await failures(
    t,
    pairs.flatMap((p) => (p.original ? [p.original] : [])),
  );
  for (const { doc, original } of pairs) {
    const v = meta(doc);
    ensure(original && matches(original, receipts.get(original.id)), '失败支付凭据缺失或冲突');
    const o = meta(original),
      r = receipts.get(original.id)!;
    const [decision] = await t.x.db.query(
      `SELECT a.actor,a.snapshot,b.actor AS checker,b.snapshot AS sealed FROM r1_steps a
       JOIN r1_steps b ON b.doc=a.doc AND b.version=a.version+1
       WHERE a.doc=$1 AND a.version=$2`,
      [original.id, doc.data.referenceVersion],
    );
    const before = decision?.snapshot?.data?.trade;
    const validDecision = o.voidMaker
      ? decision?.actor === o.voidMaker &&
        isDeepStrictEqual(before, o) &&
        o.voidFile &&
        o.voidProof &&
        doc.data.file &&
        decision.sealed.data.file === doc.data.file &&
        doc.data.proof === original.data.signProof &&
        original.data.reviewer === doc.author &&
        new Set([original.author, o.voidMaker, doc.author]).size === 3
      : decision?.actor === original.author &&
        doc.author === original.author &&
        !before?.voidMaker &&
        !before?.failedRef &&
        !original.data.reviewer &&
        !doc.data.file &&
        doc.data.proof === original.data.reason &&
        isDeepStrictEqual(
          { ...before, failedRef: r.reference, failedMerchant: r.merchant, failedEvidence: r.evidence },
          o,
        );
    ensure(
      validDecision &&
        decision.snapshot.stage === 'VERIFY' &&
        decision.checker === doc.author &&
        decision.sealed.stage === 'VOID' &&
        isDeepStrictEqual(decision.sealed.data, original.data) &&
        original.version === doc.data.referenceVersion! + 1 &&
        o.failedEvidence === v.failedEvidence &&
        v.failedEvidence === r.evidence &&
        o.failedRef === v.failedRef &&
        v.failedRef === r.reference &&
        o.failedMerchant === v.failedMerchant &&
        v.failedMerchant === r.merchant &&
        o.shift === v.shift &&
        original.anchor === doc.anchor &&
        original.company === doc.company &&
        original.data.location === doc.data.location &&
        original.data.sku === doc.data.sku &&
        o.shop === v.shop &&
        o.terminal === v.terminal &&
        original.data.qty === doc.data.qty &&
        original.data.lot === doc.data.lot &&
        voids.filter((d) => d.data.ref === original.id).length === 1,
      '失败支付作废或签认不一致',
    );
  }
}
