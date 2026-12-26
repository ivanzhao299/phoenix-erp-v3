import { ensure, field } from './core';
import { Business, meta } from './trade-store';
import { bankRef, reversalLines, spendable } from './trade-rules';
import { operationVisible } from './operations-store';

export function accountOf(t: Business, id: unknown, version?: string) {
  const r = t.item(id, 'cash', 'treasury');
  ensure(
    r.data.currency === t.currency &&
      (!version || String(r.version) === version) &&
      t.by('open').some((o) => o.anchor === r.id && o.stage === 'POSTED'),
    '账户未核准、版本或币种已变',
  );
  return r;
}
export async function reverseSettlement(t: Business) {
  const { x } = t,
    { b, a } = x,
    task = b.task,
    proof = field(b.proof, '冲销依据');
  t.right('treasury');
  if (task === 'rejectReverse') {
    t.right('reverse');
    const d = t.visibleCurrent('reverseApply', 'PENDING');
    ensure(!meta(d).module, '冲销来源模块不符');
    return t.reject(d, proof);
  }
  if (task === 'reverseApply' || task === 'reversePayment') {
    t.right('reverse');
    const request = task === 'reversePayment' ? t.visibleCurrent('reverseApply', 'PENDING') : null;
    if (request) ensure(!meta(request).module, '冲销来源模块不符');
    const d = request
      ? x.get(request.data.ref, 't.payment', ['POSTED'], request.data.referenceVersion)
      : t.visibleCurrent('payment', 'POSTED');
    const v = meta(d);
    ensure(
      d.anchor === t.w.id &&
        !t.by('reversePayment', d.id).length &&
        ['AP', 'AR', 'DUE_IN', 'DUE_OUT'].includes(v.book),
      '不允许重复冲销或无依据冲销',
    );
    ensure(request || !t.by('reverseApply', d.id).some((o) => o.stage === 'PENDING'), '原收付已有待审冲销');
    for (const who of [a, ...(request ? [x.user(request.author)] : [])])
      ensure(operationVisible(x.c, who, d, x.docs), '原收付超出当前授权', 403);
    const partyKind = ['AP', 'DUE_IN'].includes(v.book) ? 'supplier' : 'customer';
    // The original entry identifies the historical party. Money still goes through an active, version-checked cash account.
    const party = x.c.index.get(v.party);
    ensure(party && party.kind === partyKind && party.company === t.w.company, '原往来方与收付不符');
    for (const who of [a, ...(request ? [x.user(request.author)] : [])]) x.right(party, 'read', who);
    const lines = d.data.allocations;
    const mirror = reversalLines(t.facts, d.id, d.version);
    ensure(
      lines &&
        lines.length === mirror.length &&
        lines.every((l, i) => {
          const f = mirror[i];
          return (
            f.debt === l.debt &&
            f.amount === l.amount &&
            f.account === v.account &&
            f.party === v.party &&
            f.debit === (v.out === '1' ? 'CASH' : v.book) &&
            f.credit === (v.out === '1' ? v.book : 'CASH')
          );
        }),
      '核销分配与原分录不符',
    );
    for (const line of lines) {
      const target = t.docs.find((r) => r.id === line.debt);
      ensure(target, '原核销债项不存在');
      ensure(
        !t.by('purchaseBack', target.id).length &&
          !t.by('return', target.id).length &&
          !t.by('discount', target.id).length,
        '存在下游调整',
      );
    }
    const account = accountOf(t, v.account, v.av);

    if (!request)
      return t.create(
        'reverseApply',
        'PENDING',
        {
          party: v.party,
          account: account.id,
          project: v.project || '',
          amount: v.amount,
        },
        { allocations: d.data.allocations, ref: d.id, referenceVersion: d.version, proof },
      );
    t.independent(request, 'reverse');
    t.right('treasury', x.user(request.author));
    t.item(v.account, 'cash', 'treasury', x.user(request.author));
    t.right('pay');
    if (v.out !== '1') ensure(spendable(t, account.id) >= BigInt(v.amount), '资金不足');
    await x.change(request, 'APPROVED', { reviewer: a.id, signProof: proof });
    const r = await t.create(
      'reversePayment',
      'POSTED',
      {
        party: v.party,
        account: account.id,
        book: v.book,
        amount: v.amount,
        project: v.project || '',
        external: bankRef(t),
      },
      { allocations: d.data.allocations, ref: d.id, proof, file: await x.file(account) },
    );
    for (const entry of mirror) await t.post(r, entry.debit, entry.credit, BigInt(entry.amount), entry);
    return r;
  }
  ensure(false, '未知冲销请求', 400);
}
