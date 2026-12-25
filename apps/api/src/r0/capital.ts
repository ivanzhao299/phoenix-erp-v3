import { ensure, field, Fields, hash, normalize, uuid } from './core';
import { Action } from './catalog';
import { Doc, Operations, plus } from './operations-store';
import { Business, meta, fixed, balance } from './trade-store';
import { accountOf, bankRef, spendable } from './funds';

type Delta = {
  holder: string;
  project: string;
  shareClass: string;
  points: string;
  pledge: string;
  paid: string;
  returned: string;
  frozen: string;
};
type Position = {
  holder: string;
  project: string;
  shareClass: string;
  points: bigint;
  pledge: bigint;
  paid: bigint;
  returned: bigint;
  frozen: bigint;
  held: bigint;
};
const columns = ['points', 'pledge', 'paid', 'returned', 'frozen'] as const;
const key = (d: Delta) => [d.project, d.shareClass, d.holder].join('/');
const classKey = (r: Position) => r.project + '/' + r.shareClass;
const pointLimit = 100_000_000n;
const pending = (d: Doc) => ['PENDING', 'APPROVED', 'UNKNOWN'].includes(d.stage);
const net = (p: Position) => p.paid - p.returned - p.frozen - p.held;
export function businessDate(raw: unknown) {
  const day = field(raw, '生效日');
  ensure(
    /^20\d\d-\d\d-\d\d$/.test(day) && Number.isFinite(Date.parse(day)) && plus(day, 0) === day,
    '日期无效',
    400,
  );
  return day;
}
function change(
  holder: string,
  project: string,
  shareClass: string,
  values: Partial<Record<(typeof columns)[number], bigint>>,
): Delta {
  return {
    holder,
    project,
    shareClass,
    points: String(values.points ?? 0n),
    pledge: String(values.pledge ?? 0n),
    paid: String(values.paid ?? 0n),
    returned: String(values.returned ?? 0n),
    frozen: String(values.frozen ?? 0n),
  };
}
function deltas(d: Doc): Delta[] {
  return d.data.equity || [];
}
const entries = (t: Business) => t.docs.filter((d) => d.data.trade?.module === '35' && d.data.equity?.length);
function ids(v: Fields, lines: Delta[]) {
  return [
    ...new Set(
      [v.holder, v.recipient, v.account, ...lines.flatMap((l) => [l.holder, l.project, l.shareClass])].filter(
        Boolean,
      ),
    ),
  ];
}
export function capitalVisible(x: Operations, d: Doc, role: Action = 'capitalView', a = x.a) {
  return [d.anchor, ...ids(meta(d), deltas(d))].every((id) => {
    const item = x.c.index.get(id);
    return (
      !!item &&
      item.company === d.company &&
      x.c.can(a, 'read', item) &&
      x.c.can(a, role, item) &&
      (item.kind !== 'cash' || x.c.can(a, 'treasury', item))
    );
  });
}
export function capitalFull(t: Business, role: Action, who = t.x.a) {
  const { c } = t.x;
  return c.items
    .filter(
      (i) =>
        i.company === t.w.company &&
        ['warehouse', 'shareholder', 'project', 'shareClass', 'cash'].includes(i.kind),
    )
    .every(
      (i) => c.can(who, 'read', i) && c.can(who, role, i) && (i.kind !== 'cash' || c.can(who, 'treasury', i)),
    );
}
function authorize(t: Business, v: Fields, lines: Delta[], role: Action, actor = t.x.a) {
  t.right(role, actor);
  const versions: Record<string, number> = {};
  for (const id of ids(v, lines)) {
    const i = t.x.c.index.get(id);
    ensure(i && ['shareholder', 'project', 'shareClass', 'cash'].includes(i.kind), '权益引用无效');
    t.item(i.id, i.kind, role, actor);
    if (i.kind === 'cash') t.x.right(i, 'treasury', actor);
    versions[id] = i.version;
  }
  return hash(JSON.stringify(versions));
}
// Replay effective days as atomic changes. Future approved events are part of validation.
function positions(documents: Doc[], end: string, proposed?: { day: string; lines: Delta[] }, omit?: string) {
  const rows = new Map<string, Position>();
  const movements = documents
    .filter((d) => d.stage === 'POSTED' && d.data.day! <= end)
    .map((d) => ({ day: d.data.day!, lines: deltas(d) }));
  if (proposed) movements.push(proposed);
  const apply = (l: Delta, hold = false) => {
    const p = rows.get(key(l)) || {
      holder: l.holder,
      project: l.project,
      shareClass: l.shareClass,
      points: 0n,
      pledge: 0n,
      paid: 0n,
      returned: 0n,
      frozen: 0n,
      held: 0n,
    };
    if (hold) p.held += BigInt(l.returned);
    else for (const k of columns) p[k] += BigInt(l[k]);
    rows.set(key(l), p);
  };
  const validate = () => {
    const classes = new Map<string, bigint>();
    for (const p of rows.values()) {
      ensure(
        columns.every((k) => p[k] >= 0n) && p.paid <= p.pledge && net(p) >= 0n,
        '认缴、份额或可退本金不足',
      );
      const k = classKey(p),
        points = (classes.get(k) || 0n) + p.points;
      ensure(points <= pointLimit, '项目同类份额将超过 100%');
      classes.set(k, points);
    }
  };
  for (const day of [...new Set(movements.map((e) => e.day))].sort()) {
    for (const e of movements) if (e.day === day) for (const l of e.lines) apply(l);
    validate();
  }
  for (const d of documents)
    if (d.kind === 't.capReturn' && pending(d) && d.data.day! <= end && d.id !== omit)
      for (const l of deltas(d)) apply(l, true);
  validate();
  return [...rows.values()];
}
function verifyTimeline(t: Business, day: string, lines: Delta[], omit?: string) {
  const ds = entries(t);
  for (const at of new Set([
    day,
    ...ds.filter((o) => o.stage === 'POSTED' && o.data.day! > day).map((o) => o.data.day!),
  ]))
    positions(ds, at, { day, lines }, omit);
}
function amounts(t: Business, docs: Doc[], end: string, full: boolean) {
  const all = positions(docs, end);
  return all.map((p) => {
    const h = t.x.c.index.get(p.holder)!;
    const assigned = all.filter((o) => classKey(p) === classKey(o)).reduce((a, o) => a + o.points, 0n);
    return {
      holder: p.holder,
      code: h.code,
      label: h.data.name,
      project: p.project,
      shareClass: p.shareClass,
      points: String(p.points),
      pledge: String(p.pledge),
      paid: String(p.paid),
      returned: String(p.returned),
      held: String(p.held),
      frozen: String(p.frozen),
      remaining: String(p.pledge - p.paid),
      refundable: String(net(p)),
      unassigned: full ? String(pointLimit - assigned) : null,
    };
  });
}
export function capitalSummary(t: Business, end: string) {
  ensure(capitalFull(t, 'capitalView'), '完整权益范围不足', 403);
  const source = entries(t).filter((d) => d.stage === 'POSTED' && d.data.day! <= end);
  const first = end.slice(0, 7) + '-01';
  const snapshot = amounts(t, source, end, true);
  const principal = snapshot.reduce((q, p) => q + BigInt(p.paid) - BigInt(p.returned), 0n);
  const journal = t.facts.filter((f) => f.day <= end);
  ensure(principal === -balance(journal, 'CAPITAL'), '实缴与退资本金不等于资金分录');
  const movements = source
    .filter((d) => d.data.day! >= first)
    .map((d) => ({
      id: d.id,
      code: d.code,
      day: d.data.day,
      version: d.version,
      kind: d.kind,
      approvedBy: d.data.reviewer || d.author,
      source: d.data.ref,
      lines: deltas(d),
    }));
  return {
    end,
    zone: t.company.data.timezone,
    opening: amounts(t, source, plus(first, -1), true),
    movements,
    principal: String(principal),
    positions: snapshot,
    versions: source.map((d) => [d.id, d.version]).sort(),
  };
}
function proofAccess(t: Business, d: Doc) {
  return capitalVisible(t.x, d, 'attachment');
}
export function capitalBoard(t: Business, on: boolean) {
  const { x } = t;
  t.right('capitalView');
  const day = x.b.asOf ? businessDate(x.b.asOf) : t.day;
  const full = capitalFull(t, 'capitalView');
  const visible = t.docs.filter(
    (d) => d.data.trade?.module === '35' && d.kind !== 't.edition' && capitalVisible(x, d),
  );
  // A split or transfer may span multiple scopes. Trim each delta independently,
  // never expose the original document unless every referenced object is visible.
  const scoped = entries(t).map((d) => ({
    ...d,
    data: {
      ...d.data,
      equity: deltas(d).filter((l) =>
        [d.anchor, l.holder, l.project, l.shareClass].every((id) => {
          const i = x.c.index.get(id);
          return !!i && x.c.can(x.a, 'read', i) && x.c.can(x.a, 'capitalView', i);
        }),
      ),
    },
  }));
  const docs = visible
    .filter((d) => d.anchor === t.w.id)
    .map((d) => {
      const data = { ...d.data, trade: { ...meta(d) } };
      if (!proofAccess(t, d)) {
        delete data.file;
        delete data.proof;
        delete data.signProof;
        delete data.reason;
      }
      if (
        !x.c.can(x.a, 'bank', t.w) ||
        (data.trade.account && !x.c.can(x.a, 'bank', x.c.index.get(data.trade.account)!))
      ) {
        delete data.trade.external;
        delete data.trade.attempt;
      }
      if (!proofAccess(t, d)) delete data.receipt;
      if (data.ref && !visible.some((o) => o.id === data.ref)) {
        delete data.ref;
        delete data.referenceVersion;
      }
      return { ...d, data };
    });
  const openAccounts = t
    .by('open')
    .filter((d) => d.stage === 'POSTED' && x.c.can(x.a, 'treasury', x.c.index.get(d.anchor)!))
    .map((d) => d.anchor);
  return {
    enabled: on,
    day: t.day,
    asOf: day,
    currency: t.currency,
    digits: t.digits,
    docs,
    full,
    openAccounts,
    positions: amounts(t, scoped, day, full),
  };
}
export async function capital(t: Business) {
  const { x } = t,
    { a, b } = x,
    task = field(b.task, '权益作业'),
    proof = field(b.proof, '证明与说明');
  const module = '35';
  const authorise = (v: Fields, lines: Delta[], role: Action, who = a) => {
    authorize(t, v, lines, 'capitalView', who);
    return authorize(t, v, lines, role, who);
  };
  function split(holder: string, amount: bigint) {
    ensure(Array.isArray(b.lines) && b.lines.length > 0 && b.lines.length <= 50, '请逐行分配项目', 400);
    const lines: Delta[] = b.lines.map((o) => {
      ensure(o && typeof o === 'object', '分配行无效', 400);
      return change(holder, t.item(o.project, 'project').id, t.item(o.shareClass, 'shareClass').id, {
        paid: t.amount(o.amount),
      });
    });
    ensure(new Set(lines.map(key)).size === lines.length, '同项目同类应合并为一行');
    ensure(lines.reduce((sum, l) => sum + BigInt(l.paid), 0n) === amount, '分配合计须等于本次实收');
    return lines;
  }
  async function submit(kind: string, v: Fields, lines: Delta[], day = t.day, source?: Doc) {
    const basis = authorise(v, lines, 'capital');
    t.requireOpen(day);
    if (v.account) accountOf(t, v.account);
    if (v.holder) t.item(v.holder, 'shareholder');
    if (v.recipient) t.item(v.recipient, 'shareholder');
    verifyTimeline(t, day, lines);
    if (kind === 'capReturn') ensure(spendable(t, v.account) >= BigInt(v.amount), '账户可用额不足');
    const file = await x.file(t.w);
    return x.create('t.' + kind, 'PENDING', t.w, {
      trade: { ...v, module, currency: t.currency, digits: String(t.digits) },
      day,
      proof,
      file,
      equity: lines,
      ref: source?.id,
      referenceVersion: source?.version,
      basis,
    });
  }
  function checkLimit(source: Doc, v: Fields, quantity: bigint, omit?: string) {
    ensure(
      source.company === t.w.company &&
        source.anchor === t.w.id &&
        source.data.day! <= t.day &&
        capitalVisible(x, source),
      '退资依据不可用',
      403,
    );
    const basis = meta(source);
    ensure(
      ['holder', 'project', 'shareClass', 'account'].every((k) => v[k] === basis[k]),
      '退付范围与减资决议不符',
    );
    const used = t
      .by('capReturn', source.id)
      .filter((o) => o.id !== omit && (pending(o) || o.stage === 'PAID'))
      .reduce((q, o) => q + BigInt(meta(o).amount), 0n);
    ensure(used + quantity <= BigInt(basis.amount), '超过已核准的减资退付限额');
  }
  function checkBatch(source: Doc, v: Fields, quantity: bigint, omit?: string) {
    ensure(
      source.company === t.w.company && source.anchor === t.w.id && capitalVisible(x, source),
      '实缴来源不可用',
      403,
    );
    const correction = t.by('capAllocate', source.id);
    ensure(!correction.some((d) => d.stage === 'PENDING'), '原始分配更正待核');
    const paid = [source, ...correction]
      .flatMap(deltas)
      .filter((l) => ['holder', 'project', 'shareClass'].every((k) => v[k] === l[k as keyof Delta]))
      .reduce((q, l) => q + BigInt(l.paid), 0n);
    const used = t
      .by('capMandate', source.id)
      .filter((o) => o.id !== omit && ['holder', 'project', 'shareClass'].every((k) => meta(o)[k] === v[k]))
      .reduce((q, o) => q + BigInt(meta(o).amount), 0n);
    ensure(used + quantity <= paid, '超过来源批次已分配实缴');
  }
  if (task === 'capReturn') {
    ensure(b.id, '须先核准减资退付限额');
    const source = t.current('capMandate', 'POSTED'),
      q = t.amount(b.amount);
    const v: Fields = { ...meta(source), amount: String(q), out: '1' };
    checkLimit(source, v, q);
    t.item(v.holder, 'shareholder', 'bank');
    return submit(task, v, [change(v.holder, v.project, v.shareClass, { returned: q })], t.day, source);
  }
  if (task === 'capDeposit') {
    const holder = t.item(b.holder, 'shareholder').id;
    const account = accountOf(t, uuid(b.account));
    const amount = t.amount(b.amount);
    return submit(
      task,
      { holder, amount: String(amount), external: bankRef(t), account: account.id },
      split(holder, amount),
    );
  }
  if (task === 'capAllocate') {
    const d = t.current('capDeposit', 'POSTED'),
      v = meta(d);
    ensure(capitalVisible(x, d), '到账分配范围不足', 403);
    t.requireOpen(d.data.day);
    ensure(!t.by('capMandate', d.id).length, '已引用减资决议的实缴不可重分配');
    ensure(!t.by('capAllocate', d.id).length, '已有更正，请先核对原分配');
    const lines = [
      ...deltas(d).map((l) => ({ ...l, paid: String(-BigInt(l.paid)) })),
      ...split(v.holder, BigInt(v.amount)),
    ];
    return submit(task, { holder: v.holder, amount: v.amount }, lines, t.day, d);
  }
  if (['capPlan', 'capTransfer', 'capReduce', 'capMandate', 'capFreeze', 'capRelease'].includes(task)) {
    const holder = t.item(b.holder, 'shareholder').id,
      project = t.item(b.project, 'project').id,
      shareClass = t.item(b.shareClass, 'shareClass').id;
    const v: Fields = { holder, project, shareClass, resolution: field(b.resolution, '批准文件编号') };
    ensure(
      !t.docs.some(
        (d) => d.data.trade?.module === '35' && d.stage !== 'VOID' && meta(d).resolution === v.resolution,
      ),
      '决议编号已登记',
    );
    const line = (values: Partial<Record<(typeof columns)[number], bigint>>) =>
      change(holder, project, shareClass, values);
    if (['capMandate', 'capFreeze', 'capRelease'].includes(task)) {
      const q = t.amount(b.amount);
      if (task === 'capMandate') {
        const source = t.current('capDeposit', 'POSTED');
        const account = accountOf(t, uuid(b.account));
        checkBatch(source, v, q);
        t.item(holder, 'shareholder', 'bank');
        return submit(task, { ...v, account: account.id, amount: String(q) }, [line({})], t.day, source);
      }
      return submit(task, { ...v, amount: String(q) }, [line({ frozen: task === 'capFreeze' ? q : -q })]);
    }
    const day = businessDate(b.effective),
      points = fixed(b.points, 6),
      pledge = t.amount(b.pledge, true);
    ensure(points <= pointLimit, '份额超上限');
    if (task === 'capPlan') {
      ensure(
        !t.by('capPlan').some((d) => d.data.day === day && deltas(d).some((l) => key(l) === key(line({})))),
        '同日同一主体已有登记',
      );
      const due = businessDate(b.due);
      ensure(due >= day, '履约日不得早于生效日');
      return submit(task, { ...v, due }, [line({ points, pledge })], day);
    }
    if (task === 'capReduce') {
      const original = positions(entries(t), day).find((p) => key(line({})) === classKey(p) + '/' + p.holder);
      ensure(
        original &&
          !original.held &&
          !original.frozen &&
          !t
            .by('capTransfer')
            .some((d) => d.stage === 'PENDING' && deltas(d).some((l) => key(l) === key(line({})))),
        '有在途、冻结或待核转让',
      );
      return submit(task, v, [line({ points: -points, pledge: -pledge })], day);
    }
    const recipient = t.item(b.recipient, 'shareholder').id,
      paid = t.amount(b.paid, true);
    ensure(recipient !== holder && paid <= pledge, '须选择不同主体并明确承接本金及义务');
    return submit(
      task,
      { ...v, recipient },
      [
        line({ points: -points, pledge: -pledge, paid: -paid }),
        change(recipient, project, shareClass, { points, pledge, paid }),
      ],
      day,
    );
  }
  if (['capApprove', 'capReject'].includes(task)) {
    const d = t.docs.find((o) => o.id === b.id);
    ensure(
      d &&
        [
          't.capPlan',
          't.capTransfer',
          't.capReduce',
          't.capMandate',
          't.capFreeze',
          't.capRelease',
          't.capReturn',
          't.capDeposit',
          't.capAllocate',
        ].includes(d.kind),
      '请选择待审权益单',
    );
    t.current(d.kind.slice(2), 'PENDING');
    const v = meta(d),
      lines = deltas(d);
    const basis = authorise(v, lines, 'capitalReview');
    x.independent(a.id, d.author);
    if (task === 'capReject') return x.change(d, 'VOID', { reviewer: a.id, reason: proof });
    t.requireOpen(d.data.day);
    ensure(
      basis === d.data.basis && authorise(v, lines, 'capital', x.user(d.author)) === basis,
      '主体、账户或项目版本变化，请退回重报',
    );
    verifyTimeline(t, d.data.day!, lines, d.id);
    if (v.account) accountOf(t, v.account);
    if (d.kind === 't.capAllocate') x.get(d.data.ref, 't.capDeposit', ['POSTED'], d.data.referenceVersion);
    if (d.kind === 't.capMandate')
      checkBatch(
        x.get(d.data.ref, 't.capDeposit', ['POSTED'], d.data.referenceVersion),
        v,
        BigInt(v.amount),
        d.id,
      );
    if (d.kind === 't.capReturn') {
      checkLimit(
        x.get(d.data.ref, 't.capMandate', ['POSTED'], d.data.referenceVersion),
        v,
        BigInt(v.amount),
        d.id,
      );
      t.item(v.holder, 'shareholder', 'bank');
      ensure(spendable(t, v.account, d.id) >= BigInt(v.amount), '账户可用额不足');
      return x.change(d, 'APPROVED', { reviewer: a.id, signProof: proof });
    }
    await x.change(d, 'POSTED', { reviewer: a.id, signProof: proof });
    if (d.kind === 't.capDeposit') {
      t.right('treasury');
      t.right('treasury', x.user(d.author));
      await t.post(d, 'CASH', 'CAPITAL', BigInt(v.amount), { account: v.account, day: d.data.day });
    }
    return d;
  }
  ensure(['capPayout', 'capUnknown', 'capFailed'].includes(task), '未知资本动作', 400);
  const d = t.current('capReturn', 'APPROVED', 'UNKNOWN'),
    v = meta(d),
    lines = deltas(d);
  checkLimit(
    x.get(d.data.ref, 't.capMandate', ['POSTED'], d.data.referenceVersion),
    v,
    BigInt(v.amount),
    d.id,
  );
  const role = task === 'capFailed' ? 'capitalReview' : 'capitalPay';
  t.right('treasury');
  t.right('pay');
  const basis = authorise(v, lines, role);
  ensure(basis === d.data.basis, '原收款资料变更，暂停退付');
  if (task !== 'capFailed') x.independent(a.id, d.author, d.data.reviewer);
  const maker = x.user(d.author),
    reviewer = x.user(d.data.reviewer);
  authorise(v, lines, 'capital', maker);
  authorise(v, lines, 'capitalReview', reviewer);
  t.item(v.holder, 'shareholder', 'bank');
  accountOf(t, v.account);
  if (task === 'capUnknown') {
    ensure(d.stage === 'APPROVED', '已登记结果未知，须先核对原始流水');
    return x.change(d, 'UNKNOWN', {
      receiver: a.id,
      reason: proof,
      trade: { ...v, attempt: bankRef(t) },
      receipt: await x.file(t.w),
    });
  }
  if (d.stage === 'UNKNOWN')
    ensure(v.attempt === normalize(field(b.external, '原银行参考号')), '必须核实原付款参考号');
  if (task === 'capFailed') {
    ensure(d.stage === 'UNKNOWN', '请先登记待查结果');
    x.independent(a.id, d.data.receiver, d.author);
    return x.change(d, 'FAILED', { signProof: proof, receipt: await x.file(t.w) });
  }
  ensure(d.stage !== 'UNKNOWN' || b.verified === true, '结果不明时只可核实原回执');
  ensure(spendable(t, v.account, d.id) >= BigInt(v.amount), '余额不足');
  verifyTimeline(t, t.day, lines, d.id);
  const payout = await t.create(
    'capPayout',
    'POSTED',
    { ...v, external: d.stage === 'UNKNOWN' ? v.attempt : bankRef(t) },
    { ref: d.id, proof, file: await x.file(t.w), equity: lines },
  );
  await t.post(payout, 'CAPITAL', 'CASH', BigInt(v.amount), { account: v.account });
  return x.change(d, 'PAID', { receipt: payout.id, receiver: a.id, signProof: proof });
}
