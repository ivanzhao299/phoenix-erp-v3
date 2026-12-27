import { isDeepStrictEqual } from 'node:util';
import { ensure, type Fields } from './core';
import { type Doc } from './operations-store';
import { type Business, meta } from './trade-store';

type Payment = {
  ticket: string;
  paymentMerchant: string;
  paymentReference: string;
  providerRef: string;
  paidAt: string;
  refundedAt: string;
};

// Both receipts are supplied outside the ERP runtime. Capture their verification
// times at database precision so reconciliation detects replacement of either.
async function receipts(t: Business, ids: string[]) {
  const rows: Payment[] = await t.x.db.query(
    `SELECT p.ticket,p.merchant AS "paymentMerchant",p.reference AS "paymentReference",
       r.reference AS "providerRef",(extract(epoch FROM p.verified_at)*1000000)::bigint::text AS "paidAt",
       (extract(epoch FROM r.verified_at)*1000000)::bigint::text AS "refundedAt"
     FROM r3_channel p JOIN r3_merchant m ON m.merchant=p.merchant
     JOIN r3_channel r ON r.ticket=p.ticket AND r.merchant=p.merchant AND r.direction='REFUND'
     JOIN r1_documents d ON d.id=p.ticket AND d.kind='t.ticket' AND d.data->'trade'->>'shop'=m.shop::text
     JOIN r1_steps v ON v.doc=d.id AND v.version=d.version-CASE WHEN d.stage='VOID' THEN 1 ELSE 0 END
       AND v.actor=d.author AND v.snapshot->>'stage'='VERIFY' AND v.at_time<=p.verified_at
     WHERE p.ticket=ANY($1::uuid[]) AND p.direction='PAY' AND p.outcome='CONFIRMED' AND r.outcome='CONFIRMED'
       AND p.verified_at<=r.verified_at AND r.verified_at<=clock_timestamp()
       AND p.currency=r.currency AND p.amount=r.amount AND p.currency=d.data->'trade'->>'currency'
       AND p.amount::text=d.data->'trade'->>'amount' AND p.amount::text=d.data->'trade'->>'electronic'
       AND btrim(p.merchant)<>'' AND btrim(p.reference)<>'' AND btrim(r.reference)<>'' AND p.reference<>r.reference
       AND NOT EXISTS(SELECT FROM unnest(ARRAY['public.r3_merchant','public.r3_channel']) rel
         WHERE has_any_column_privilege(current_user,rel,'INSERT,UPDATE')
           OR has_table_privilege(current_user,rel,'DELETE,TRUNCATE'))`,
    [ids],
  );
  return new Map(rows.map((r) => [r.ticket, r]));
}

function pure(d: Doc) {
  const v = meta(d);
  return (
    v.module === '31' &&
    v.tender === '0' &&
    v.cash === '0' &&
    v.change === '0' &&
    v.amount === v.electronic &&
    v.amount !== '0' &&
    !v.failedRef &&
    !v.voidMaker
  );
}

export async function refundedVoid(t: Business, d: Doc, pay: string, refund: string): Promise<Fields> {
  const receipt = (await receipts(t, [d.id])).get(d.id);
  ensure(
    d.stage === 'VERIFY' &&
      d.author === t.x.a.id &&
      pure(d) &&
      receipt &&
      receipt.paymentReference === pay &&
      receipt.providerRef === refund &&
      !t.by('retail', d.id).length &&
      !t.by('voidTicket', d.id).length,
    '须核实整笔电子支付和原路退回回执，混合支付保持待核',
  );
  const { paymentMerchant, paymentReference, providerRef, paidAt, refundedAt } = receipt;
  return { paymentMerchant, paymentReference, providerRef, paidAt, refundedAt };
}

export async function verifyRefundedVoids(t: Business, sources: Doc[]) {
  const accepted = new Set<string>();
  const voids = sources.filter((d) => d.kind === 't.voidTicket' && d.stage === 'POSTED');
  const refunds = voids.filter(
    (d) => meta(d).providerRef || meta(d).paymentReference || meta(d).paymentMerchant,
  );
  if (!refunds.length) return accepted;
  const rows = await receipts(
    t,
    refunds.map((d) => d.data.ref!),
  );
  for (const d of refunds) {
    const v = meta(d);
    const ticket = t.docs.find((x) => x.id === d.data.ref && x.kind === 't.ticket');
    const receipt = rows.get(d.data.ref!);
    ensure(
      ticket &&
        ticket.stage === 'VOID' &&
        pure(ticket) &&
        receipt &&
        !v.failedRef &&
        !v.failedEvidence &&
        !v.failedMerchant &&
        (['paymentReference', 'providerRef', 'paymentMerchant', 'paidAt', 'refundedAt'] as const).every(
          (k) => v[k] === receipt[k],
        ) &&
        ['shop', 'shift', 'terminal', 'currency', 'digits'].every((k) => v[k] === meta(ticket)[k]) &&
        d.company === ticket.company &&
        d.anchor === ticket.anchor &&
        d.author === ticket.author &&
        ticket.version === d.data.referenceVersion! + 1 &&
        d.data.location === ticket.data.location &&
        d.data.lot === ticket.data.lot &&
        d.data.qty === ticket.data.qty &&
        d.data.sku === ticket.data.sku &&
        d.data.proof === ticket.data.reason &&
        voids.filter((o) => o.data.ref === ticket.id).length === 1 &&
        !t.by('retail', ticket.id).length,
      '原路退回作废凭据不一致',
    );
    const [proof] = await t.x.db.query(
      `SELECT a.snapshot AS pending,b.snapshot AS settled,c.snapshot AS released
       FROM r1_steps a JOIN r1_steps b ON b.doc=a.doc AND b.version=a.version+1
       JOIN r1_steps c ON c.doc=$3 AND c.version=$4
       WHERE a.doc=$1 AND a.version=$2 AND a.actor=$5 AND b.actor=$5 AND c.actor=$5
         AND b.at_time<=c.at_time AND extract(epoch FROM b.at_time)*1000000>=$6::numeric`,
      [ticket.id, d.data.referenceVersion, d.id, d.version, d.author, receipt.refundedAt],
    );
    ensure(
      proof?.pending?.stage === 'VERIFY' &&
        proof.settled.stage === 'VOID' &&
        proof.released.stage === 'POSTED' &&
        isDeepStrictEqual(proof.pending.data.trade, meta(ticket)) &&
        isDeepStrictEqual(proof.settled.data, ticket.data) &&
        isDeepStrictEqual(proof.released.data, d.data),
      '原路退回票据版本或审核流水不一致',
    );
    accepted.add(d.id);
  }
  return accepted;
}
