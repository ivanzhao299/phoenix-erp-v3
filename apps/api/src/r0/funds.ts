import { ensure, field, hash, normalize } from './core';
import { Doc, plus } from './operations-store';
import { Book, Business, balance, meta } from './trade-store';

export function spendable(t: Business, account: string, except?: string) {
  const balanceNow = balance(
    t.facts.filter((f) => f.account === account),
    'CASH',
  );
  const held = t.docs.filter(
    (d) =>
      d.id !== except &&
      ((d.kind === 't.capReturn' && ['PENDING', 'APPROVED', 'UNKNOWN'].includes(d.stage)) ||
        (d.stage === 'APPROVED' && ['t.payment', 't.wire'].includes(d.kind))) &&
      meta(d).account === account &&
      meta(d).out === '1',
  );
  return balanceNow - held.reduce((s, d) => s + BigInt(meta(d).amount), 0n);
}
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
export function bankRef(t: Business) {
  const ref = normalize(field(t.x.b.external, '外部回执'));
  ensure(!t.by('capReturn').some((d) => meta(d).attempt === ref), '该参考号已关联退资尝试');
  ensure(
    !t.docs.some(
      (d) =>
        [
          't.payment',
          't.disburse',
          't.sendMoney',
          't.receiveMoney',
          't.refundMoney',
          't.reversePayment',
          't.fxPayment',
          't.fxUndo',
          't.capDeposit',
          't.capPayout',
          't.recoverSpend',
        ].includes(d.kind) &&
        meta(d).external &&
        normalize(meta(d).external) === ref,
    ),
    '资金回执已使用',
  );
  return ref;
}
function date(raw: unknown) {
  const v = field(raw, '业务日期');
  ensure(/^20\d\d-\d\d-\d\d$/.test(v) && Number.isFinite(Date.parse(v)) && plus(v, 0) === v, '日期无效');
  return v;
}
const value = (d: Doc) => BigInt(meta(d).amount);
export async function funds(t: Business) {
  const { x } = t,
    { b, a } = x,
    task = field(b.task, '资金操作'),
    proof = field(b.proof, '依据'),
    module = '32';
  if (task === 'profile') {
    t.right('claim');
    const alias = field(b.alias, '本人收款账户尾号');
    ensure(/^\d{4}$/.test(alias), '只登记已线下核验的后四位');
    const file = await x.file(t.w);
    const [f] = await x.db.query('SELECT content FROM r0_files WHERE id=$1', [file]);
    const digest = hash(f.content);
    ensure(
      !t
        .by('beneficiary')
        .some((o) => meta(o).digest === digest && (o.author !== a.id || meta(o).alias !== alias)),
      '请使用独立的本人收款证明',
    );
    return t.create('beneficiary', 'PENDING', { module, alias, digest }, { proof, file });
  }
  if (task === 'verifyProfile') {
    const d = t.current('beneficiary', 'PENDING');
    t.right('claimReview');
    t.independent(d, 'claim');
    for (const old of t.by('beneficiary').filter((o) => o.author === d.author && o.stage === 'ACTIVE')) {
      ensure(
        !t
          .by('spend')
          .some(
            (o) =>
              meta(o).profile === old.id &&
              o.stage === 'POSTED' &&
              t.by('disburse', o.id).reduce((s, r) => s + value(r), 0n) < value(o),
          ),
        '尚有未结报销',
      );
      await x.change(old, 'SUPERSEDED', { reason: proof });
    }
    return x.change(d, 'ACTIVE', { reviewer: a.id, signProof: proof });
  }
  if (['expense', 'claim'].includes(task)) {
    const personal = task === 'claim',
      role = personal ? 'claim' : 'expense';
    t.right(role);
    const project = t.item(b.project, 'project', role),
      day = date(b.date);
    ensure(day <= t.day, '不允许未来费用');
    ensure(
      t.by('open').some((o) => o.stage === 'POSTED' && o.data.day! <= day),
      '成本归属日早于资金开账',
    );
    t.requireOpen(day);
    const voucher = normalize(field(b.voucher, '票据号')).replace(/[\s\p{Cf}]/gu, ''),
      issuer = normalize(field(b.issuer, '开具方'))
        .replace(/\p{Cf}/gu, '')
        .replace(/\s+/gu, ' ')
        .trim();
    ensure(voucher && issuer, '票据号和开具方不能为空', 400);
    const file = await x.file(t.w);
    const [f] = await x.db.query('SELECT content FROM r0_files WHERE id=$1', [file]);
    const digest = hash(f.content),
      amount = t.amount(b.amount),
      cap = t.amount(b.cap);
    const profile = personal
      ? t.by('beneficiary').find((o) => o.author === a.id && o.stage === 'ACTIVE' && o.anchor === t.w.id)
      : null;
    const supplier = personal ? null : t.item(b.party, 'supplier');
    ensure(
      personal ? profile : supplier?.data.bank && supplier.data.currency === t.currency,
      '收款档案未核准',
    );
    const source = field(b.source, '来源');
    ensure(
      !t.docs.some(
        (o) =>
          ['t.order', 't.arrival', 't.receipt', 't.purchaseBack'].includes(o.kind) &&
          [o.code, meta(o).external].some((s) => s && normalize(s) === normalize(source)),
      ),
      '已有库存成本来源，禁止重复列支',
    );
    const prior = t.by('spend').filter((d) => meta(d).issuer === issuer && meta(d).voucher === voucher);
    ensure(
      prior.every(
        (d) =>
          meta(d).cap === String(cap) &&
          meta(d).digest === digest &&
          d.author === a.id &&
          meta(d).type === task,
      ),
      '凭据内容、申请人或额度冲突',
    );
    ensure(prior.reduce((s, d) => s + value(d), 0n) + amount <= cap, '超出票据剩余额度');
    const tax = t.amount(b.tax, true);
    ensure(tax <= amount, '税额超出费用');
    return t.create(
      'spend',
      b.draft === true ? 'DRAFT' : 'PENDING',
      {
        module,
        type: task,
        category: field(b.category, '类别'),
        department: field(b.department, '部门或行程'),
        date: day,
        source,
        tax: String(tax),
        voucher,
        issuer,
        cap: String(cap),
        digest,
        project: project.id,
        pv: String(project.version),
        amount: String(amount),
        requested: String(amount),
        profile: profile?.id || '',
        profileVersion: String(profile?.version || ''),
        party: supplier?.id || '',
        sv: String(supplier?.version || ''),
      },
      { proof, file },
    );
  }
  if (['submitSpend', 'reviewSpend', 'rejectSpend', 'disburse', 'recoverSpend'].includes(task)) {
    const submit = task === 'submitSpend',
      payment = task === 'disburse',
      recover = task === 'recoverSpend';
    const d = t.current('spend', submit ? 'DRAFT' : payment || recover ? 'POSTED' : 'PENDING'),
      v = meta(d);
    const personal = v.type === 'claim',
      role = personal ? 'claim' : 'expense',
      approval = personal ? 'claimReview' : 'expenseReview';
    const maker = x.user(d.author);
    const required = submit ? role : payment || recover ? 'pay' : approval;
    t.right(required);
    t.item(v.project, 'project', required);
    if (submit) ensure(a.id === d.author, '仅本人可提交', 403);
    else x.independent(a.id, d.author);
    if (task === 'rejectSpend') return x.change(d, 'VOID', { reviewer: a.id, signProof: proof });
    t.right(role, maker);
    ensure(String(t.item(v.project, 'project', role, maker).version) === v.pv, '项目已变化');
    if (personal)
      ensure(
        t
          .by('beneficiary')
          .some(
            (o) =>
              o.author === maker.id &&
              o.stage === 'ACTIVE' &&
              o.id === v.profile &&
              String(o.version) === v.profileVersion,
          ),
        '本人收款档案已变更，请退回重报',
      );
    else ensure(String(t.item(v.party, 'supplier').version) === v.sv, '供应商版本已变更');
    if (!payment && !recover) t.requireOpen(v.date);
    if (submit) return x.change(d, 'PENDING', { reason: proof });
    if (!payment && !recover) {
      const amount = t.amount(b.amount);
      ensure(amount <= value(d) && (personal || amount === value(d)), '超额或拆分核准无效');
      const reason = amount < value(d) ? field(b.reason, '拒绝部分理由') : '';
      await x.change(d, 'POSTED', {
        reviewer: a.id,
        signProof: proof,
        reason,
        day: v.date,
        trade: { ...v, amount: String(amount), denied: String(value(d) - amount) },
      });
      await t.post(d, 'EXPENSE', 'AP', amount, { day: v.date, party: v.party || undefined });
      return d;
    }
    x.independent(a.id, d.author, d.data.reviewer);
    t.right(approval, x.user(d.data.reviewer));
    t.item(v.project, 'project', approval, x.user(d.data.reviewer));
    t.right('treasury');
    const account = accountOf(t, b.account);
    const amount = t.amount(b.amount);
    const paid = t.by('disburse', d.id).reduce((s, o) => s + value(o), 0n);
    const returned = t.by('recoverSpend', d.id).reduce((s, o) => s + value(o), 0n);
    if (payment) ensure(paid + amount <= value(d) && spendable(t, account.id) >= amount, '费用可付余额不足');
    else {
      t.right('reverse');
      ensure(
        amount <= paid - returned &&
          t
            .by('disburse', d.id)
            .filter((o) => meta(o).account === account.id)
            .reduce((s, o) => s + value(o), 0n) >=
            amount +
              t
                .by('recoverSpend', d.id)
                .filter((o) => meta(o).account === account.id)
                .reduce((s, o) => s + value(o), 0n),
        '退回超过实付',
      );
    }
    const r = await t.create(
      task,
      'POSTED',
      {
        module,
        type: v.type,
        project: v.project,
        account: account.id,
        amount: String(amount),
        external: bankRef(t),
      },
      { ref: d.id, proof, file: await x.file(account) },
    );
    await t.post(r, payment ? 'AP' : 'CASH', payment ? 'CASH' : 'EXPENSE', amount, {
      account: account.id,
      debt: d.id,
      party: v.party || undefined,
    });
    return r;
  }
  t.right('funds');
  t.right('treasury');
  if (task === 'wire') {
    const from = accountOf(t, b.account),
      to = accountOf(t, b.to);
    ensure(from.id !== to.id, '转出和到账账户必须不同');
    return t.create(
      'wire',
      'PENDING',
      {
        module,
        account: from.id,
        to: to.id,
        av: String(from.version),
        tv: String(to.version),
        amount: String(t.amount(b.amount)),
        out: '1',
        date: date(b.date),
      },
      { proof },
    );
  }
  if (['rejectReverse', 'reverseApply', 'reversePayment'].includes(task)) return reverseSettlement(t, module);
  const d = t.current('wire', 'PENDING', 'APPROVED', 'SENT'),
    v = meta(d);
  const from = accountOf(t, v.account, v.av),
    to = accountOf(t, v.to, v.tv);
  if (task === 'cancelWire') {
    ensure(d.stage !== 'SENT', '转出后须凭退回流水办理');
    x.independent(a.id, d.author);
    return x.change(d, 'VOID', { reviewer: a.id, reason: proof });
  }
  t.right('funds', x.user(d.author));
  t.item(from.id, 'cash', 'treasury', x.user(d.author));
  t.item(to.id, 'cash', 'treasury', x.user(d.author));
  if (task === 'approveWire') {
    t.independent(d, 'funds');
    ensure(d.stage === 'PENDING' && spendable(t, from.id) >= value(d), '待审状态或可用资金不满足');
    return x.change(d, 'APPROVED', { reviewer: a.id, signProof: proof });
  }
  t.right('pay');
  x.independent(a.id, d.author, d.data.reviewer);
  t.right('funds', x.user(d.data.reviewer));
  const amount = t.amount(b.amount),
    external = bankRef(t);
  const outbound = task === 'sendMoney',
    refund = task === 'refundMoney';
  ensure(outbound || refund || task === 'receiveMoney', '未知调拨动作', 400);
  const paid = [...t.by('receiveMoney', d.id), ...t.by('refundMoney', d.id)].reduce(
    (s, o) => s + value(o),
    0n,
  );
  if (outbound)
    ensure(
      d.stage === 'APPROVED' &&
        amount === value(d) &&
        amount <= spendable(t, from.id, d.id) &&
        v.date <= t.day,
      '计划、额度或状态不符',
    );
  else ensure(d.stage === 'SENT' && amount + paid <= value(d), '超过资金在途余额');
  const account = outbound || refund ? from : to;
  const r = await t.create(
    task,
    'POSTED',
    { module, account: account.id, to: to.id, amount: String(amount), external },
    { ref: d.id, proof, file: await x.file(account) },
  );
  await t.post(r, outbound ? 'CASH_TRANSIT' : 'CASH', outbound ? 'CASH' : 'CASH_TRANSIT', amount, {
    account: account.id,
    debt: d.id,
  });
  await x.change(d, outbound ? 'SENT' : amount + paid === value(d) ? 'CLOSED' : 'SENT', {
    trade: { ...v, remaining: String(outbound ? amount : value(d) - paid - amount) },
    signer: a.id,
  });
  return r;
}

export async function reverseSettlement(t: Business, module?: '32') {
  const { x } = t,
    { b, a } = x,
    task = b.task,
    proof = field(b.proof, '冲销依据');
  t.right('treasury');
  if (task === 'rejectReverse') {
    t.right('reverse');
    const d = t.current('reverseApply', 'PENDING');
    ensure(meta(d).module === module, '冲销来源模块不符');
    t.independent(d, 'reverse');
    return x.change(d, 'VOID', { reviewer: a.id, reason: proof });
  }
  if (task === 'reverseApply' || task === 'reversePayment') {
    t.right('reverse');
    const request = task === 'reversePayment' ? t.current('reverseApply', 'PENDING') : null;
    if (request) ensure(meta(request).module === module, '冲销来源模块不符');
    const d = request
      ? x.get(request.data.ref, 't.payment', ['POSTED'], request.data.referenceVersion)
      : t.current('payment', 'POSTED');
    const v = meta(d);
    ensure(
      d.anchor === t.w.id &&
        !t.by('reversePayment', d.id).length &&
        ['AP', 'AR', 'DUE_IN', 'DUE_OUT'].includes(v.book),
      '不允许重复冲销或无依据冲销',
    );
    ensure(request || !t.by('reverseApply', d.id).some((o) => o.stage === 'PENDING'), '原收付已有待审冲销');
    const partyKind = ['AP', 'DUE_IN'].includes(v.book) ? 'supplier' : 'customer';
    t.item(v.party, partyKind);
    if (request) t.item(v.party, partyKind, 'read', x.user(request.author));
    const lines = d.data.allocations ?? [{ debt: d.data.ref!, amount: v.amount, project: v.project }];
    for (const line of lines) {
      const target = t.docs.find((r) => r.id === line.debt);
      ensure(target, '原核销债项不存在');
      if (line.project) {
        t.item(line.project, 'project');
        if (request) t.item(line.project, 'project', 'read', x.user(request.author));
      }
      ensure(
        !t.by('purchaseBack', target.id).length &&
          !t.by('return', target.id).length &&
          !t.by('discount', target.id).length,
        '存在下游调整',
      );
    }
    const account = accountOf(t, v.account, v.av);
    if (v.project) t.item(v.project, 'project');
    if (!request)
      return t.create(
        'reverseApply',
        'PENDING',
        {
          ...(module ? { module } : {}),
          party: v.party,
          account: account.id,
          project: v.project || '',
          amount: v.amount,
        },
        { allocations: d.data.allocations, ref: d.id, referenceVersion: d.version, proof },
      );
    t.independent(request, 'reverse');
    if (module) t.right('funds', x.user(request.author));
    t.right('treasury', x.user(request.author));
    t.item(v.account, 'cash', 'treasury', x.user(request.author));
    t.right('pay');
    if (v.out !== '1') ensure(spendable(t, account.id) >= value(d), '资金不足');
    await x.change(request, 'APPROVED', { reviewer: a.id, signProof: proof });
    const r = await t.create(
      'reversePayment',
      'POSTED',
      {
        ...(module ? { module } : {}),
        party: v.party,
        account: account.id,
        book: v.book,
        amount: v.amount,
        project: v.project || '',
        external: bankRef(t),
      },
      { allocations: d.data.allocations, ref: d.id, proof, file: await x.file(account) },
    );
    for (const line of lines)
      await t.post(
        r,
        v.out === '1' ? 'CASH' : (v.book as Book),
        v.out === '1' ? (v.book as Book) : 'CASH',
        BigInt(line.amount),
        {
          debt: line.debt,
          account: account.id,
          party: v.party,
        },
      );
    return r;
  }
  ensure(false, '未知冲销请求', 400);
}
