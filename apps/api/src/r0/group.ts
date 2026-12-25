import { ensure, field, Refusal } from './core';
import { Doc, Operations } from './operations-store';
import { Business, meta, fixed } from './trade-store';
import { convertMinor, direct, monthEnd } from './fx';

export function groupVisible(x: Operations, d: Doc): boolean {
  const v = meta(d),
    { a, c } = x;
  const roles = ['groupMatch', 'groupReview'] as const;
  const scope = c.index.get(v.scopeId);
  if (!scope || !c.can(a, 'read', scope) || !c.can(a, 'read', c.index.get(v.counter)!)) return false;
  const party = c.index.get(v.party),
    w = c.index.get(d.anchor);
  if (!w || !party || !c.can(a, 'read', party) || !c.can(a, 'read', w)) return false;
  if (v.project && !c.can(a, 'read', c.index.get(v.project)!)) return false;
  if (!roles.some((role) => c.can(a, role, w) && c.can(a, role, party))) return false;
  if (d.kind === 't.groupOffer') return true;
  const other = x.docs.find((p) => p.id === v.other && p.kind === 't.groupOffer');
  return !!other && groupVisible(x, other);
}

function remaining(x: Operations, offer: Doc) {
  return (
    BigInt(meta(offer).foreign) -
    x.docs
      .filter(
        (d) =>
          d.kind === 't.groupPair' &&
          ['PENDING', 'ACTIVE', 'REVERSING'].includes(d.stage) &&
          [d.data.ref, meta(d).other].includes(offer.id),
      )
      .reduce((q, d) => q + BigInt(meta(d).foreign), 0n)
  );
}
export async function group(t: Business) {
  const { x } = t,
    { a, b } = x,
    task = field(b.task, '抵销动作'),
    proof = field(b.proof, '证据');
  if (task === 'groupOffer') {
    const debt = t.current('fxDebt', 'POSTED'),
      v = meta(debt);
    t.right('groupMatch');
    t.item(v.party, v.book === 'AR' ? 'customer' : 'supplier', 'groupMatch');
    if (v.project) t.item(v.project, 'project');
    const counter = x.item(b.counter, 'company');
    x.right(counter, 'read');
    ensure(counter.id !== t.w.company && !t.by('groupOffer', debt.id).length, '对方公司无效或已认领');
    const scope = x.item(b.scopeId, 'reportPair');
    x.right(scope, 'read');
    ensure(
      [scope.company, scope.data.peer].every((id) => [t.w.company, counter.id].includes(id)),
      '申报双方与集团范围不符',
    );
    const origin = x.get(
      debt.data.ref,
      v.book === 'AR' ? 't.signed' : 't.receipt',
      ['POSTED'],
      debt.data.referenceVersion,
    );
    return x.create('t.groupOffer', 'ACTIVE', t.w, {
      proof,
      ref: debt.id,
      trade: {
        module: '33',
        scopeId: scope.id,
        scopeVersion: String(scope.version),
        book: v.book,
        party: v.party,
        project: v.project,
        counter: counter.id,
        internal: field(b.internal, '内部交易号'),
        measure: field(b.measure, '计量单位'),
        qty: String(origin.data.qty),
        day: debt.data.day!,
        ccy: v.ccy,
        precision: v.precision,
        foreign: v.foreign,
        currency: t.currency,
        amount: v.amount,
        digits: String(t.digits),
      },
    });
  }
  const matching = task === 'groupMatch',
    reverse = task === 'groupCancel';
  const pair = matching
    ? null
    : t.current('groupPair', task === 'groupReverse' ? 'REVERSING' : reverse ? 'ACTIVE' : 'PENDING');
  const own = pair ? x.get(pair.data.ref, 't.groupOffer', ['ACTIVE']) : t.current('groupOffer', 'ACTIVE');
  const other = x.get(pair ? meta(pair).other : b.other, 't.groupOffer', ['ACTIVE']);
  const u = meta(own),
    v = meta(other);
  const role = pair && !reverse ? 'groupReview' : 'groupMatch';
  for (const d of [own, other]) {
    const w = x.item(d.anchor, 'warehouse'),
      item = x.item(meta(d).party, meta(d).book === 'AR' ? 'customer' : 'supplier', d.company);
    x.right(w, role);
    x.right(item, role);
    x.right(w, 'groupMatch', x.user(d.author));
    x.right(item, 'groupMatch', x.user(d.author));
    if (meta(d).project) x.right(x.item(meta(d).project, 'project', d.company), 'read');
    ensure(groupVisible(x, d), '缺少双边范围', 403);
  }
  x.independent(own.author, other.author);
  const scope = x.item(u.scopeId, 'reportPair');
  ensure(
    u.scopeId === v.scopeId && u.scopeVersion === v.scopeVersion && u.scopeVersion === String(scope.version),
    '报告范围或版本不一致',
  );
  ensure(
    u.counter === other.company &&
      v.counter === own.company &&
      u.internal === v.internal &&
      u.measure === v.measure &&
      u.book !== v.book &&
      u.ccy === v.ccy &&
      u.precision === v.precision,
    '双方公司、方向、编号、单位或币种不符',
  );
  if (!pair) {
    const q = fixed(b.foreign, +u.precision);
    ensure(q <= remaining(x, own) && q <= remaining(x, other), '超过双方可抵销金额');
    return x.create('t.groupPair', 'PENDING', t.w, {
      proof,
      ref: own.id,
      trade: { ...u, other: other.id, foreign: String(q) },
    });
  }
  if (reverse) return x.change(pair, 'REVERSING', { reason: proof, receiver: a.id });
  ensure(['groupApprove', 'groupReverse', 'groupReject'].includes(task), '未知集团动作');
  for (const id of [
    own.author,
    other.author,
    pair.author,
    ...(pair.data.receiver ? [pair.data.receiver] : []),
  ])
    x.independent(a.id, id);
  for (const id of [pair.author, ...(pair.data.receiver ? [pair.data.receiver] : [])]) {
    const maker = x.user(id);
    x.right(scope, 'read', maker);
    for (const d of [own, other]) {
      const details = meta(d);
      x.right(x.item(d.anchor, 'warehouse'), 'groupMatch', maker);
      x.right(
        x.item(details.party, details.book === 'AR' ? 'customer' : 'supplier', d.company),
        'groupMatch',
        maker,
      );
      if (details.project) x.right(x.item(details.project, 'project', d.company), 'read', maker);
      x.right(x.item(details.counter, 'company'), 'read', maker);
    }
  }
  return x.change(pair, task === 'groupApprove' ? 'ACTIVE' : task === 'groupReject' ? 'VOID' : 'REVERSED', {
    reviewer: a.id,
    signProof: proof,
  });
}

export function groupPreview(t: Business, period: string) {
  const { x } = t,
    cutoff = monthEnd(period);
  const offers = x.docs.filter(
    (o) =>
      o.kind === 't.groupOffer' &&
      o.stage === 'ACTIVE' &&
      meta(o).day <= cutoff &&
      [o.company, meta(o).counter].includes(t.w.company) &&
      groupVisible(x, o),
  );
  return offers
    .map((o) => {
      const v = meta(o);
      const reasons: string[] = [];
      const pairs = x.docs.filter(
        (p) =>
          p.kind === 't.groupPair' &&
          [p.data.ref, meta(p).other].includes(o.id) &&
          ['ACTIVE', 'REVERSING'].includes(p.stage) &&
          groupVisible(x, p) &&
          offers.some((q) => q.id === p.data.ref) &&
          offers.some((q) => q.id === meta(p).other),
      );
      const matched = pairs.reduce((s, p) => s + BigInt(meta(p).foreign), 0n);
      if (matched !== BigInt(v.foreign)) reasons.push('存在未达金额');
      if (pairs.some((p) => p.stage === 'REVERSING')) reasons.push('撤销待核');
      if (
        ![o.company, v.counter].every((id) =>
          x.docs.some(
            (d) =>
              d.company === id && d.kind === 't.month' && d.stage === 'SEALED' && meta(d).period === period,
          ),
        )
      )
        reasons.push('双方未完成封存');
      const scope = x.c.index.get(v.scopeId)!;
      const reportWarehouse = x.c.index.get(scope.data.reportWarehouse)!;
      if (!x.c.can(x.a, 'read', reportWarehouse)) return null;
      const target = new Business(x, reportWarehouse);
      if (!x.c.active(scope) || String(scope.version) !== v.scopeVersion) reasons.push('范围版已替代');
      const original = x.docs.find((d) => d.id === o.data.ref)!;
      const when = meta(original).when;
      let rate = '1',
        quote = '',
        report: string | null = null;
      try {
        if (v.currency !== target.currency) {
          const unit = x.c.items.find(
            (i) =>
              i.kind === 'fxUnit' &&
              i.company === target.w.company &&
              i.data.currency === v.currency &&
              x.c.active(i),
          );
          ensure(unit, '缺少折算币种');
          x.right(unit, 'read');
          ({ rate, quote } = direct(target, unit, '集团', when));
        }
        report = String(convertMinor(BigInt(v.amount), +v.digits, target.digits, rate));
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        reasons.push('缺集团直接报价');
        rate = '';
      }
      reasons.push('内部毛利待核');
      return {
        id: o.id,
        internal: v.internal,
        company: o.company,
        day: v.day,
        book: v.book,
        ccy: v.ccy,
        precision: v.precision,
        foreign: v.foreign,
        matched: String(matched),
        left: String(BigInt(v.foreign) - matched),
        currency: v.currency,
        local: v.amount,
        scopeId: v.scopeId,
        scopeVersion: v.scopeVersion,
        reportCurrency: target.currency,
        reportDigits: String(target.digits),
        report,
        rate,
        quote,
        reasons,
      };
    })
    .filter((row) => !!row);
}
