import { ensure, field, hash, normalize } from './core';
import { Doc, Operations, operationVisible, plus } from './operations-store';
import { Business, meta } from './trade-store';
import { bankRef, spendable } from './trade-rules';
import { accountOf } from './reverse-settlement';
import { installed, trialEnabled } from './trial-registry';

export async function expenseBoard(x: Operations) {
  ensure(await installed(x.db), '费用分包未安装', 403);
  const w = x.item(x.b.warehouse, 'warehouse');
  x.right(w, 'read');
  const enabled = await trialEnabled(x.db, '32');
  const docs = x.docs.filter(d => d.anchor === w.id && d.company === w.company && d.data.trade?.module === '32' &&
    operationVisible(x.c, x.a, d, x.docs));
  ensure(enabled || docs.length, '费用分包未启用', 403);
  return { enabled, docs: docs.map(d => {
    const v = meta(d);
    return { id: d.id, code: d.code, version: d.version, stage: d.stage, kind: d.kind, project: v.project,
      amount: v.amount, type: v.type, day: d.data.day };
  }) };
}
function date(raw: unknown) {
  const v = field(raw, '业务日期');
  ensure(/^20\d\d-\d\d-\d\d$/.test(v) && Number.isFinite(Date.parse(v)) && plus(v, 0) === v, '日期无效');
  return v;
}
const value = (d: Doc) => BigInt(meta(d).amount);
export async function expense(ops: Operations) {
  ensure(await trialEnabled(ops.db, '32'), '费用分包未启用', 403);
  const t = await new Business(ops, ops.item(ops.b.warehouse, 'warehouse')).init();
  t.requireOpen();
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
    ensure(!t.by('spend').some(o => meta(o).digest === digest), '请勿复用费用票据');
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
    for (const old of t.by('beneficiary').filter((o) => o.anchor === d.anchor && o.author === d.author && o.stage === 'ACTIVE')) {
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
    t.item(project.id, 'project', 'attachment');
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
    ensure(!t.by('beneficiary').some(o => meta(o).digest === digest), '请勿复用收款证明');
    ensure(
      !t.docs.some(
        (o) =>
          ['t.order', 't.arrival', 't.receipt', 't.purchaseBack'].includes(o.kind) &&
          [o.code, meta(o).external].some((s) => s && normalize(s) === normalize(source)),
      ),
      '已有库存成本来源，禁止重复列支',
    );
    ensure(!t.by('spend').some(d => meta(d).digest === digest &&
      (meta(d).issuer !== issuer || meta(d).voucher !== voucher)), '同一附件不能登记为另一张票据');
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
  if (['submitSpend', 'reviewSpend', 'rejectSpend', 'disburse'].includes(task)) {
    const submit = task === 'submitSpend',
      payment = task === 'disburse';
    const d = t.current('spend', submit ? 'DRAFT' : payment ? 'POSTED' : 'PENDING'),
      v = meta(d);
    const personal = v.type === 'claim',
      role = personal ? 'claim' : 'expense',
      approval = personal ? 'claimReview' : 'expenseReview';
    ensure(v.module === module && operationVisible(x.c, a, d, x.docs), '费用原单超出范围', 403);
    const maker = x.user(d.author);
    const required = submit ? role : payment ? 'pay' : approval;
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
              o.anchor === d.anchor &&
              o.author === maker.id &&
              o.stage === 'ACTIVE' &&
              o.id === v.profile &&
              String(o.version) === v.profileVersion,
          ),
        '本人收款档案已变更，请退回重报',
      );
    else ensure(String(t.item(v.party, 'supplier').version) === v.sv, '供应商版本已变更');
    if (!payment) t.requireOpen(v.date);
    if (submit) return x.change(d, 'PENDING', { reason: proof });
    if (!payment) {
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
    t.item(v.project, 'project', 'attachment');
    t.right('treasury');
    const account = accountOf(t, b.account);
    const amount = t.amount(b.amount);
    const paid = t.by('disburse', d.id).reduce((s, o) => s + value(o), 0n);
    ensure(paid + amount <= value(d) && spendable(t, account.id) >= amount, '费用可付余额不足');
    const entries = t.facts.filter(f => f.debt === d.id);
    const approved = entries.filter(f => f.doc === d.id && f.version === d.version && f.debit === 'EXPENSE' && f.credit === 'AP');
    ensure(approved.length === 1 && BigInt(approved[0].amount) === value(d) &&
      entries.filter(f => f.debit === 'AP' && f.credit === 'CASH').reduce((sum,f) => sum + BigInt(f.amount),0n) === paid,
      '费用应付与原始分录不符');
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
    await t.post(r, 'AP', 'CASH', amount, {
      account: account.id,
      debt: d.id,
      party: v.party || undefined,
    });
    return r;
  }
  ensure(false, '暂不支持该费用操作', 400);
}
