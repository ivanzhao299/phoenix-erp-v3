import { expenseSources } from './expense-ledger';
import { bankRef, spendable, needsMark, debtBook, outstanding, monthEnd } from './trade-rules';
import { reconcile } from './reconciliation';
import { ensure, field, hash, uuid } from './core';
import { Allocation, plus, operationVisible } from './operations-store';
import { Business, meta, statement, total } from './trade-store';

export async function settlement(t: Business) {
  const { x, w } = t,
    { a, b } = x;
  const proof = field(b.proof, '依据');
  const cash = (id: unknown, version?: string) => {
    const r = t.item(id, 'cash', 'treasury');
    ensure(
      r.data.currency === t.currency && (!version || version === String(r.version)),
      '资金账户版本或币种已变化',
    );
    return r;
  };
  if (['open', 'approveOpen', 'rejectOpen'].includes(String(b.task))) {
    t.right('treasury');
    const d = b.task === 'open' ? null : x.current('t.open', 'PENDING');
    if (d) {
      ensure(d.company === w.company && operationVisible(x.c, a, d, x.docs), '账户超出当前授权', 403);
      if (b.task === 'rejectOpen') return t.reject(d, proof);
      t.right('treasury', x.user(d.author));
    }
    const r = cash(d?.anchor || b.account, d ? meta(d).av : undefined);
    ensure(!t.by('open').some((o) => o.anchor === r.id && o.id !== d?.id), '账户已登记期初');
    if (!d)
      return t.create(
        'open',
        'PENDING',
        { account: r.id, av: String(r.version), amount: String(t.amount(b.amount, true)) },
        { proof, file: await x.file(r) },
        r,
      );
    x.independent(a.id, d.author);
    t.item(r.id, 'cash', 'treasury', x.user(d.author));
    await x.change(d, 'POSTED', { reviewer: a.id, signProof: proof, day: t.day });
    await t.post(d, 'CASH', 'OPEN', BigInt(meta(d).amount), { account: r.id });
    return d;
  }
  if (
    b.task === 'rejectMonth' ||
    b.task === 'rejectReopen' ||
    b.task === 'month' ||
    b.task === 'sealMonth' ||
    b.task === 'reopen' ||
    b.task === 'approveReopen'
  )
    return month(t, proof);
  t.right('treasury');
  const paying = b.task === 'payment';
  const p = paying
    ? null
    : t.visibleCurrent('payment', b.task === 'execute' || b.task === 'voidPayment' ? 'APPROVED' : 'PENDING');
  if (p && (b.task === 'decline' || b.task === 'voidPayment')) {
    if (p.stage === 'APPROVED') {
      t.right('reverse');
      const [reviewer] = await x.db.query('SELECT person FROM r0_users WHERE id=$1', [p.data.reviewer]);
      ensure(reviewer?.person && a.person && reviewer.person !== a.person, '需要不同自然人独立办理', 403);
    }
    return t.reject(p, proof);
  }
  const entered = b.allocations;
  ensure(
    entered === undefined ||
      (paying &&
        Array.isArray(entered) &&
        entered.length > 0 &&
        entered.length <= 50 &&
        entered.every((i) => i && typeof i === 'object' && !Array.isArray(i))),
    '请提交 1 至 50 行完整分配',
    400,
  );
  const inputs = entered as { id: unknown; version: unknown; amount: unknown }[] | undefined;
  const id = uuid(p?.data.ref || inputs?.[0]?.id || b.id),
    d = t.docs.find((o) => o.id === id);
  ensure(
    d &&
      (p || d.version === (inputs?.[0]?.version ?? b.version)) &&
      ['t.receipt', 't.signed', 't.return', 't.discount', 't.purchaseBack'].includes(d.kind) &&
      d.anchor === w.id &&
      d.stage === 'POSTED',
    '须选择同仓已确认债项',
  );
  ensure(!t.by('fxDebt', d.id).length, '已绑定外币确认，须先处理原币核销和冲销');
  ensure(operationVisible(x.c, a, d, x.docs), '原债项超出当前授权', 403);
  const v = meta(d),
    book = debtBook(d),
    out = ['AP', 'DUE_OUT'].includes(book);
  const r = cash(p ? meta(p).account : b.account, p ? meta(p).av : undefined);
  ensure(
    t.by('open').some((o) => o.anchor === r.id && o.stage === 'POSTED'),
    '账户未开账',
  );
  // Historical terms remain readable for receipts. Outgoing funds require a live counterparty.
  const party = x.c.index.get(v.party);
  ensure(
    party &&
      party.company === w.company &&
      party.kind === (['AP', 'DUE_IN'].includes(book) ? 'supplier' : 'customer') &&
      (!out || x.c.active(party)),
    '结算对象无效或付款对象已停用',
  );
  if (out && party.kind === 'supplier')
    ensure(party.data.bank && v.pv === String(party.version), '供应商账户变更或未核准');
  const amount = p ? BigInt(meta(p).amount) : t.amount(b.amount);
  const held = t.by('payment').filter((o) => o.stage === 'APPROVED' && o.id !== p?.id);
  const allocations: Allocation[] =
    p?.data.allocations ??
    (inputs
      ? inputs.map((i) => ({
          debt: uuid(i.id),
          version: typeof i.version === 'number' ? i.version : 0,
          amount: String(t.amount(i.amount)),
        }))
      : [{ debt: d.id, version: d.version, amount: String(amount) }]);
  ensure(
    new Set(allocations.map((i) => i.debt)).size === allocations.length &&
      allocations.reduce((s, i) => s + BigInt(i.amount), 0n) === amount,
    '分配行重复或合计与收付总额不符',
  );
  for (const line of allocations) {
    const original = t.docs.find((o) => o.id === line.debt);
    ensure(
      original &&
        original.kind === d.kind &&
        original.anchor === w.id &&
        original.stage === 'POSTED' &&
        original.version === line.version &&
        meta(original).party === party.id,
      '只允许同仓同类同对象的有效债项',
    );
    ensure(!t.by('fxDebt', original.id).length, '外币债项不可混合核销');
    if (out && party.kind === 'supplier')
      ensure(meta(original).pv === String(party.version), '供应商账户变更或未核准');
    const project = meta(original).project;
    if (p) ensure(line.project === project, '核销项目与原单不符');
    if (project) line.project = project;
    for (const who of [
      a,
      ...(p ? [x.user(p.author)] : []),
      ...(p?.data.reviewer ? [x.user(p.data.reviewer)] : []),
    ]) {
      ensure(operationVisible(x.c, who, original, x.docs), '原债项超出当前授权', 403);
      x.right(party, 'read', who);
    }
    const blocked = held.reduce((s, h) => {
      const value =
        h.data.allocations?.find((i) => i.debt === line.debt)?.amount ??
        (h.data.ref === line.debt ? meta(h).amount : '0');
      return s + BigInt(value);
    }, 0n);
    ensure(
      BigInt(line.amount) > 0n && BigInt(line.amount) + blocked <= outstanding(t, original),
      '超过可核销余额',
    );
  }
  if (out) ensure(amount <= spendable(t, r.id, p?.id), '资金不足，禁止透支');
  if (!p)
    return t.create(
      'payment',
      'PENDING',
      {
        ...(v.project ? { project: v.project } : {}),
        book,
        account: r.id,
        av: String(r.version),
        out: out ? '1' : '0',
        amount: String(amount),
        party: party.id,
        pv: String(party.version),
      },
      { ref: d.id, proof, allocations },
    );
  if (out) ensure(meta(p).pv === String(party.version), '结算对象版本已变化');
  t.right('treasury', x.user(p.author));
  t.item(r.id, 'cash', 'treasury', x.user(p.author));
  if (b.task === 'approvePayment') {
    t.independent(p, 'treasury');
    return x.change(p, 'APPROVED', { reviewer: a.id, signProof: proof });
  }
  ensure(b.task === 'execute', '未知资金动作', 400);
  t.right('pay');
  x.independent(a.id, p.author, p.data.reviewer);
  t.right('treasury', x.user(p.data.reviewer));
  t.item(r.id, 'cash', 'treasury', x.user(p.data.reviewer));
  const external = bankRef(t);
  ensure(!t.by('payment').some((o) => meta(o).external === external), '回执已核销');
  ensure(t.amount(b.amount) === amount, '实收付金额不符');
  await x.change(p, 'POSTED', {
    signer: a.id,
    reason: proof,
    trade: { ...meta(p), external },
    file: await x.file(r),
    day: t.day,
  });
  for (const line of allocations)
    await t.post(p, out ? book : 'CASH', out ? 'CASH' : book, BigInt(line.amount), {
      debt: line.debt,
      account: r.id,
      party: party.id,
    });
  return p;
}

async function month(t: Business, proof: string) {
  const { x } = t,
    { b, a } = x;
  t.full('settle');
  t.full('treasury');
  if (b.task === 'rejectMonth' || b.task === 'rejectReopen') {
    if (b.task === 'rejectReopen') t.full('reverse');
    return t.reject(t.current(b.task === 'rejectMonth' ? 'month' : 'reopen', 'PENDING'), proof);
  }
  const sealed = t
    .by('month')
    .filter((d) => d.stage === 'SEALED')
    .sort((a, b) => meta(b).period.localeCompare(meta(a).period));
  if (b.task === 'reopen' || b.task === 'approveReopen') {
    t.full('reverse');
    const req = b.task === 'approveReopen' ? t.current('reopen', 'PENDING') : null;
    const d = req
      ? x.get(req.data.ref, 't.month', ['SEALED'], req.data.referenceVersion)
      : t.current('month', 'SEALED');
    ensure(d.id === sealed[0]?.id, '只能从最后封存的期间逐期反结');
    if (!req) {
      ensure(!t.by('reopen', d.id).some((r) => r.stage === 'PENDING'), '反结申请已存在');
      return t.create(
        'reopen',
        'PENDING',
        { period: meta(d).period },
        { ref: d.id, referenceVersion: d.version, proof },
      );
    }
    t.independent(req, 'reverse');
    t.full('settle', x.user(req.author));
    t.full('reverse', x.user(req.author));
    t.full('treasury', x.user(req.author));
    await x.change(d, 'REOPENED', { reason: proof });
    return x.change(req, 'POSTED', { reviewer: a.id, signProof: proof });
  }
  const d = b.task === 'sealMonth' ? t.current('month', 'PENDING') : null;
  const period = d ? meta(d).period : field(b.period, '期间');
  ensure(/^20\d\d-(0[1-9]|1[0-2])$/.test(period) && period < t.day.slice(0, 7), '只允许关闭完整月份');
  const end = monthEnd(period);
  if (!d)
    ensure(
      !t.by('month').some((r) => r.stage === 'PENDING' && meta(r).period === period),
      '该期间已有待复核月结',
    );
  const first = t.docs
    .filter((o) => o.stage === 'POSTED' && ['t.open', 'opening'].includes(o.kind))
    .map((o) => o.data.day!)
    .sort()[0];
  const previous = plus(period + '-01', -1).slice(0, 7);
  ensure(
    first && (sealed.length ? meta(sealed[0]).period === previous : first.slice(0, 7) === period),
    '须从开账月连续结账',
  );
  const scope = t.docs.filter((o) => o.data.day && o.data.day <= end && o.stage !== 'VOID');
  const opened = scope.filter((o) => o.kind === 'opening' && o.stage === 'POSTED');
  ensure(
    opened.length &&
      opened.every((o) =>
        scope.some(
          (c) => c.kind === 'close' && c.anchor === o.anchor && c.data.day === end && c.stage === 'SEALED',
        ),
      ),
    '缺月末连续日结',
  );
  for (const o of opened) {
    const start = o.data.day! > period + '-01' ? o.data.day! : period + '-01';
    const seals = scope.filter(
      (c) => c.kind === 'close' && c.stage === 'SEALED' && c.anchor === o.anchor && c.data.day! >= start,
    );
    ensure(seals.length === (Date.parse(end) - Date.parse(start)) / 86400000 + 1, '库存日结不连续');
    const [gaps] = await x.db.query(
      `SELECT 1 FROM r1_documents c LEFT JOIN r1_runs r ON r.warehouse=c.anchor AND r.day=(c.data->>'day')::date
 WHERE c.kind='close' AND c.anchor=$1 AND c.stage='SEALED' AND c.data->>'day' BETWEEN $2 AND $3
 AND (r.result->>'digest' IS DISTINCT FROM c.data->>'digest') LIMIT 1`,
      [o.anchor, start, end],
    );
    ensure(!gaps, '定时记录或日结摘要不一致');
  }
  ensure(!needsMark(t, period).length, '存在未完成的原币重估');
  const sources = scope.filter((o) => o.kind.startsWith('t.') && !['t.month', 't.reopen'].includes(o.kind));
  for (const o of sources) {
    ensure(
      !o.data.inventoryDay || o.data.inventoryDay.slice(0, 7) === o.data.day!.slice(0, 7),
      '存在公司账期与库存日跨月差异，请先核对',
    );
    ensure(
      !['OPEN', 'COUNTED', 'DIFFERENCE', 'VERIFY', 'HELD', 'SENT'].includes(o.stage) &&
        !(o.kind === 't.wire' && o.stage === 'APPROVED'),
      '存在未结门店班次、在途或待执行调拨',
    );
    ensure(
      !['PENDING', 'CHECKED', 'CUSTODY'].includes(o.stage) &&
        !(o.kind === 't.payment' && o.stage === 'APPROVED'),
      '有未处理来源或待执行资金',
    );
    // reconcile calls checkRetail for the complete period, including approvals and sealed shifts.
    ensure(
      !meta(o).module || meta(o).module === '31' ||
        (meta(o).module === '32' && expenseSources.includes(o.kind) && o.stage !== 'DRAFT'),
      '扩展账务须由对应版本关账',
    );
    if (o.kind === 't.ship')
      ensure(
        ['signed', 'back'].reduce(
          (qty, k) => qty + total(t.by(k, o.id).filter((v) => v.data.day! <= end)),
          0,
        ) === o.data.qty,
        '发运在途未签清',
      );
    if (o.kind === 't.arrival')
      ensure(
        Number(meta(o).accepted) === o.data.qty || t.by('custodyBack', o.id).some((c) => c.data.day! <= end),
        '仍有超收或拒收保管',
      );
    if (o.kind === 't.transferOut')
      ensure(
        total(t.by('transferIn', o.id).filter((r) => r.data.day! <= end)) === o.data.qty,
        '调拨在途未签清',
      );
    if (o.kind === 't.issue')
      ensure(
        total(t.by('fieldReceive', o.id).filter((r) => r.data.day! <= end)) === o.data.qty,
        '场端领料未签清',
      );
  }
  const [unknown] = await x.db.query(
    `SELECT 1 FROM r1_lots l JOIN r1_documents d ON d.id=l.doc
 LEFT JOIN r2_values v ON v.lot=l.id LEFT JOIN r1_documents c ON c.id=v.doc
 WHERE l.company=$1 AND d.stage='POSTED' AND EXISTS(SELECT 1 FROM inv_ledger e WHERE e.lot=l.id AND e.inventory<=$2)
 AND (v.lot IS NULL OR c.data->>'day'>$2::date::text) LIMIT 1`,
    [t.w.company, end],
  );
  ensure(!unknown, '存在未计价的批次');
  const rows = t.facts.filter((f) => f.day <= end),
    summary = statement(rows);
  ensure(
    ['CROP', 'DUE_IN', 'DUE_OUT', 'TRANSIT', 'CASH_TRANSIT'].every((k) => summary[k] === '0'),
    '未完工、在途或退款尚未核清',
  );
  const lotValues = await reconcile(t, sources, end, summary);
  const current = statement(rows.filter((f) => f.day.startsWith(period)));
  const digest = hash(
    JSON.stringify([
      rows,
      lotValues,
      sources.map((o) => [o.id, o.version]).sort(),
      scope
        .filter((o) => o.kind === 'close' && o.stage === 'SEALED')
        .map((o) => o.data.digest)
        .sort(),
    ]),
  );
  if (!d) {
    ensure(t.amount(b.cash, true) === BigInt(summary.CASH), '现金对账不符');
    return t.create(
      'month',
      'PENDING',
      { period },
      {
        digest,
        summary: {
          ...summary,
          period,
          lotValues,
          periodSales: current.SALES,
          periodCost: current.COGS,
          periodGross: current.gross,
          source: rows.map((f) => [f.doc, f.version, f.line]),
        },
        proof,
        file: await x.file(t.w),
      },
    );
  }
  t.independent(d, 'settle');
  t.full('settle', x.user(d.author));
  t.full('treasury', x.user(d.author));
  ensure(d.data.digest === digest, '月结依据已变化，请重新预览');
  return x.change(d, 'SEALED', { reviewer: a.id, signProof: proof });
}
