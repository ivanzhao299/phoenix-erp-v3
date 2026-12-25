import { ensure, field, Fields, hash, Item } from './core';
import { Doc, instant, plus } from './operations-store';
import { Business, fixed, meta, balance, Book } from './trade-store';
import { bankRef } from './funds';
import { dates } from './calendar';

const pow = (n: number) => 10n ** BigInt(n);
const round = (n: bigint, d: bigint) => (n * 2n + d) / (2n * d);
export function convertMinor(raw: bigint, fromDigits: number, toDigits: number, rate: string) {
  ensure(/^(0|[1-9]\d{0,9})(\.\d{1,10})?$/.test(rate), '汇率应为正数，最多十位小数', 400);
  const [whole, part = ''] = rate.split('.');
  const units = BigInt(whole + part);
  ensure(units > 0n && raw >= 0n, '汇率与原额无效');
  const local = round(raw * units * pow(toDigits), pow(fromDigits + part.length));
  ensure(local < pow(28), '本币金额溢出');
  return local;
}
export const monthEnd = (period: string) => {
  ensure(/^20\d\d-(0[1-9]|1[0-2])$/.test(period), '期间须为年月', 400);
  return plus(new Date(Date.UTC(+period.slice(0, 4), +period.slice(5), 1)).toISOString().slice(0, 10), -1);
};
export function direct(t: Business, unit: Item, use: string, when: string) {
  const quotes = t
    .by('fxQuote')
    .filter(
      (d) =>
        d.stage === 'ACTIVE' &&
        meta(d).unitId === unit.id &&
        meta(d).use === use &&
        meta(d).from <= when &&
        when < meta(d).until,
    );
  ensure(quotes.length === 1, '缺少唯一有效的直接报价');
  const q = quotes[0];
  t.item(q.anchor, 'warehouse', 'read');
  return { rate: meta(q).rate, quote: q.id, quoteVersion: String(q.version) };
}
export const originalLeft = (t: Business, d: Doc, until = t.day) => {
  const paid = t.docs.filter(
    (o) =>
      ['t.fxPayment', 't.fxUndo'].includes(o.kind) &&
      o.stage === 'POSTED' &&
      meta(o).binding === d.id &&
      o.data.day! <= until,
  );
  const net = (key: string) =>
    paid.reduce((s, o) => s + BigInt(meta(o)[key]) * (o.kind === 't.fxUndo' ? -1n : 1n), 0n);
  return {
    foreign: BigInt(meta(d).foreign) - net('foreign'),
    local: BigInt(meta(d).amount) - net('principal'),
  };
};
export function walletBalance(t: Business, wallet: string, until = t.day) {
  const operations = t.docs.filter(
    (d) => d.stage === 'POSTED' && d.data.day! <= until && d.data.trade?.wallet === wallet,
  );
  return {
    foreign: operations.reduce((s, d) => s + BigInt(meta(d).walletUnits || '0'), 0n),
    local: balance(
      t.facts.filter((f) => f.account === wallet && f.day <= until),
      'CASH',
    ),
  };
}
export function needsMark(t: Business, period: string) {
  const day = monthEnd(period);
  const debts = t
    .by('fxDebt')
    .filter((d) => d.stage === 'POSTED' && d.data.day! <= day && originalLeft(t, d, day).foreign > 0n);
  const wallets = t.x.c.items.filter(
    (i) =>
      i.kind === 'fxWallet' &&
      i.company === t.w.company &&
      (walletBalance(t, i.id, day).foreign !== 0n || walletBalance(t, i.id, day).local !== 0n),
  );
  return [...debts, ...wallets].filter(
    (d) =>
      !t
        .by('fxMark')
        .some((o) => o.stage === 'POSTED' && meta(o).period === period && meta(o).subject === d.id),
  );
}
function priorMarks(t: Business, debt: Doc, wallet: string) {
  const since = t.by('fxOpen').find((d) => d.stage === 'POSTED' && meta(d).wallet === wallet)?.data.day;
  const start = debt.data.day!;
  let period = (since && since < start ? since : start).slice(0, 7);
  while (period < t.day.slice(0, 7)) {
    ensure(
      !needsMark(t, period).some((r) => r.id === debt.id || r.id === wallet),
      '请先复核上期原币重估和次期冲回',
    );
    period = plus(monthEnd(period), 1).slice(0, 7);
  }
}
function walletCost(t: Business, wallet: string, q: bigint) {
  const cash = walletBalance(t, wallet);
  ensure(cash.foreign >= q && cash.local >= 0n, '原币资金不足或账面异常');
  return q === cash.foreign ? cash.local : round(cash.local * q, cash.foreign);
}
function checkOrigin(t: Business, origin: Doc) {
  const v = meta(origin),
    book = origin.kind === 't.signed' ? 'AR' : 'AP';
  ensure(
    origin.stage === 'POSTED' && origin.anchor === t.w.id && ['t.signed', 't.receipt'].includes(origin.kind),
    '只支持同仓已确认签收或验收',
  );
  const counterparty = t.item(v.party, book === 'AR' ? 'customer' : 'supplier');
  if (v.project) t.item(v.project, 'project');
  if (origin.data.sku) t.item(origin.data.sku, 'sku');
  if (origin.data.location) t.item(origin.data.location, 'location');
  const local =
    balance(
      t.facts.filter((f) => f.debt === origin.id),
      book,
    ) * (book === 'AR' ? 1n : -1n);
  ensure(
    local > 0n &&
      local === BigInt(v.amount) &&
      !['payment', 'adjust', 'return', 'purchaseBack', 'discount'].some((k) => t.by(k, origin.id).length),
    '原单已有分配或调整',
  );
  return {
    book,
    party: counterparty.id,
    partyName: counterparty.data.name,
    project: v.project || '',
    due: v.due || '',
    amount: v.amount,
    sourceCode: origin.code,
  };
}
async function bookPayment(t: Business, d: Doc, v: Fields) {
  const account = v.wallet,
    debt = v.origin,
    party = v.party;
  const reverse = d.kind === 't.fxUndo',
    ar = v.book === 'AR';
  const leg = async (from: Book, to: Book, q: bigint) =>
    t.post(d, reverse ? to : from, reverse ? from : to, q, { account, debt, party });
  const principal = BigInt(v.principal);
  await leg(ar ? 'CASH' : 'AP', ar ? 'AR' : 'CASH', principal);
  const delta = BigInt(v.amount) - principal,
    gain = ar ? delta : -delta;
  if (gain > 0n) await leg('CASH', 'FX', gain);
  if (gain < 0n) await leg('FX', 'CASH', -gain);
  const held = BigInt(v.walletGain);
  if (held)
    await t.post(d, held > 0n ? 'CASH' : 'FX', held > 0n ? 'FX' : 'CASH', held < 0n ? -held : held, {
      account,
    });
}
function markBasis(t: Business, subject: string, period: string) {
  const end = monthEnd(period);
  ensure(end < t.day, '仅重估已结束的月份');
  t.requireOpen(end);
  const debt = t.by('fxDebt').find((d) => d.stage === 'POSTED' && d.id === subject && d.data.day! <= end);
  const wallet = debt ? null : t.item(subject, 'fxWallet', 'treasury');
  if (debt) ensure(debt.anchor === t.w.id, '原单仓库不符');
  const unit = t.item(debt ? meta(debt).unitId : wallet!.data.denomination, 'fxUnit');
  const position = debt ? originalLeft(t, debt, end) : walletBalance(t, subject, end);
  ensure(position.foreign > 0n, '没有未结原币余额');
  const when = localEnd(t.company.data.timezone, end);
  const quote = direct(t, unit, '期末', when);
  const target = convertMinor(position.foreign, +unit.data.digits, t.digits, quote.rate);
  return {
    ...quote,
    subject,
    period,
    when,
    book: debt ? meta(debt).book : 'CASH',
    origin: debt?.data.ref || '',
    party: debt ? meta(debt).party : '',
    project: debt ? meta(debt).project : '',
    wallet: wallet?.id || '',
    unitId: unit.id,
    ccy: unit.data.currency,
    precision: unit.data.digits,
    foreign: String(position.foreign),
    before: String(position.local),
    target: String(target),
    delta: String(target - position.local),
  };
}
export function localEnd(zone: string, day: string) {
  // Use the final physical instant of the local month, including a DST change at the boundary.
  let lo = Date.parse(day) - 86400000,
    hi = lo + 4 * 86400000;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (dates(zone, '00:00', new Date(mid)).inventory <= day) lo = mid;
    else hi = mid;
  }
  return new Date(lo).toISOString();
}
async function postMark(t: Business, d: Doc, v: Fields, proof: string) {
  const end = monthEnd(v.period),
    next = plus(end, 1);
  const book = v.book as Book;
  const opts = { account: v.wallet || undefined, party: v.party || undefined, debt: v.origin || d.id };
  const delta = BigInt(v.delta) * (book === 'AP' ? -1n : 1n);
  const debit = delta > 0n ? book : 'REVAL',
    credit = delta > 0n ? 'REVAL' : book,
    amount = delta < 0n ? -delta : delta;
  await t.x.change(d, 'POSTED', { signProof: proof, reviewer: t.x.a.id, day: end });
  await t.post(d, debit, credit, amount, { ...opts, day: end });
  const undo = await t.x.create('t.fxRoll', 'POSTED', t.w, {
    ref: d.id,
    day: next,
    proof,
    trade: { ...v, delta: String(-BigInt(v.delta)) },
  });
  await t.post(undo, credit, debit, amount, { ...opts, day: next });
  return d;
}
export async function fx(t: Business) {
  const { x } = t,
    { b, a } = x,
    task = field(b.task, '外币动作'),
    proof = field(b.proof, '凭据'),
    module = '33';
  if (task === 'quote') {
    t.right('fx');
    const unit = t.item(b.unitId, 'fxUnit', 'fx');
    const from = instant(b.from),
      until = instant(b.until),
      use = field(b.use, '用途'),
      rate = field(b.rate, '直接汇率');
    ensure(until > from && ['交易', '收付', '期末', '集团'].includes(use), '用途或报价区间无效');
    convertMinor(1n, 0, 0, rate);
    return x.create('t.fxQuote', 'PENDING', t.w, {
      proof,
      file: await x.file(t.w),
      trade: {
        module,
        unitId: unit.id,
        ccy: unit.data.currency,
        precision: unit.data.digits,
        currency: t.currency,
        use,
        rate,
        from,
        until,
        timezone: t.company.data.timezone,
        provider: field(b.provider, '来源'),
      },
    });
  }
  if (task === 'approveQuote' || task === 'rejectFx') {
    const d = x.docs.find((o) => o.id === b.id);
    ensure(
      d &&
        ['t.fxQuote', 't.fxDebt', 't.fxPayment', 't.fxOpen', 't.fxUndo', 't.fxMark'].includes(d.kind) &&
        d.anchor === t.w.id,
      '须选择本仓待审单',
    );
    x.current(d.kind, 'PENDING');
    t.right('fxReview');
    x.independent(a.id, d.author);
    if (task === 'rejectFx') return x.change(d, 'VOID', { reviewer: a.id, reason: proof });
    ensure(d.kind === 't.fxQuote', '请选择报价');
    const v = meta(d);
    t.right('fx', x.user(d.author));
    t.item(v.unitId, 'fxUnit', 'fxReview');
    t.item(v.unitId, 'fxUnit', 'fx', x.user(d.author));
    ensure(
      !t
        .by('fxQuote')
        .some(
          (o) =>
            o.stage === 'ACTIVE' &&
            meta(o).unitId === v.unitId &&
            meta(o).use === v.use &&
            v.from < meta(o).until &&
            v.until > meta(o).from,
        ),
      '同方向同用途生效区间重叠',
    );
    return x.change(d, 'ACTIVE', { reviewer: a.id, signProof: proof });
  }
  if (task === 'bindFx' || task === 'approveFx') {
    const d = task === 'approveFx' ? t.current('fxDebt', 'PENDING') : null;
    const origin = t.docs.find((o) => o.id === (d?.data.ref || b.id));
    ensure(origin && origin.version === (d?.data.referenceVersion ?? b.version), '原单已变更');
    const info = checkOrigin(t, origin);
    t.requireOpen(origin.data.day);
    t.right(d ? 'fxReview' : 'fx');
    t.right('treasury');
    const unit = t.item(d ? meta(d).unitId : b.unitId, 'fxUnit', d ? 'fxReview' : 'fx');
    const when = new Date(origin.changed_at).toISOString(),
      q = direct(t, unit, '交易', when);
    const raw = d ? BigInt(meta(d).foreign) : fixed(b.foreign, +unit.data.digits);
    ensure(
      convertMinor(raw, +unit.data.digits, t.digits, q.rate) === BigInt(info.amount),
      '原币折算与入账金额不同',
    );
    if (d) {
      t.independent(d, 'fx');
      t.right('treasury', x.user(d.author));
      t.item(info.party, info.book === 'AR' ? 'customer' : 'supplier', 'read', x.user(d.author));
      if (info.project) t.item(info.project, 'project', 'read', x.user(d.author));
      ensure(
        meta(d).quote === q.quote &&
          meta(d).quoteVersion === q.quoteVersion &&
          meta(d).amount === info.amount,
        '原单或报价已变',
      );
      return x.change(d, 'POSTED', { reviewer: a.id, signProof: proof });
    }
    ensure(!t.by('fxDebt', origin.id).length, '已登记原币');
    return x.create('t.fxDebt', 'PENDING', t.w, {
      ref: origin.id,
      referenceVersion: origin.version,
      day: origin.data.day,
      proof,
      trade: {
        module,
        ...info,
        ...q,
        when,
        origin: origin.id,
        unitId: unit.id,
        foreign: String(raw),
        ccy: unit.data.currency,
        precision: unit.data.digits,
        currency: t.currency,
        digits: String(t.digits),
      },
    });
  }
  if (task === 'mark' || task === 'approveMark') {
    const d = task === 'approveMark' ? t.current('fxMark', 'PENDING') : null;
    t.full(d ? 'fxReview' : 'fx');
    t.full('treasury');
    const current = markBasis(
      t,
      d ? meta(d).subject : field(b.subject, '重估对象'),
      d ? meta(d).period : field(b.period, '期间'),
    );
    const digest = hash(JSON.stringify(current));
    if (!d) {
      ensure(
        !t.by('fxMark').some((o) => meta(o).period === current.period && meta(o).subject === current.subject),
        '该月已登记重估',
      );
      return x.create('t.fxMark', 'PENDING', t.w, {
        day: monthEnd(current.period),
        proof,
        digest,
        trade: { ...current, module, currency: t.currency, digits: String(t.digits) },
      });
    }
    t.independent(d, 'fx');
    t.full('fx', x.user(d.author));
    ensure(d.data.digest === digest, '重估依据已变化，请退回重报');
    return postMark(t, d, meta(d), proof);
  }
  if (['openFx', 'fxPay', 'undoFx'].includes(task)) {
    t.right('fx');
    t.right('treasury');
    const original = task === 'undoFx' ? t.current('fxPayment', 'POSTED') : null;
    const debt =
      task === 'openFx'
        ? null
        : original
          ? x.get(meta(original).binding, 't.fxDebt', ['POSTED'])
          : t.current('fxDebt', 'POSTED');
    if (debt) {
      ensure(debt.anchor === t.w.id, '原单仓库不符');
      t.item(meta(debt).party, meta(debt).book === 'AR' ? 'customer' : 'supplier');
      if (meta(debt).project) t.item(meta(debt).project, 'project');
    }
    const wallet = t.item(original ? meta(original).wallet : b.wallet, 'fxWallet', 'treasury');
    const unit = t.item(wallet.data.denomination, 'fxUnit', 'fx');
    if (debt) priorMarks(t, debt, wallet.id);
    if (debt) ensure(unit.id === meta(debt).unitId, '须使用同币种账户');
    const precision = Number(unit.data.digits);
    if (original) {
      ensure(!t.by('fxUndo', original.id).length, '已申请冲销');
      t.right('reverse');
      const v = meta(original);
      return t.create(
        'fxUndo',
        'PENDING',
        {
          ...v,
          external: bankRef(t),
          walletUnits: String(-BigInt(v.walletUnits)),
          gain: String(-BigInt(v.gain)),
          walletGain: String(-BigInt(v.walletGain)),
        },
        { ref: original.id, proof, file: await x.file(wallet) },
      );
    }
    const when = x.now.toISOString(),
      raw = fixed(b.foreign, precision, !debt),
      quote = direct(t, unit, debt ? '收付' : '交易', when);
    const amount = convertMinor(raw, precision, t.digits, quote.rate);
    const base = {
      module,
      ...quote,
      when,
      wallet: wallet.id,
      wv: String(wallet.version),
      unitId: unit.id,
      ccy: unit.data.currency,
      precision: String(precision),
      foreign: String(raw),
      amount: String(amount),
    };
    if (!debt) {
      ensure(!t.by('fxOpen').some((o) => meta(o).wallet === wallet.id), '外币账户已登记');
      return t.create(
        'fxOpen',
        'PENDING',
        { ...base, walletUnits: String(raw) },
        { proof, file: await x.file(wallet) },
      );
    }
    ensure(
      amount > 0n && t.by('fxOpen').some((o) => o.stage === 'POSTED' && meta(o).wallet === wallet.id),
      '外币账户未开立或金额过小',
    );
    const v = meta(debt),
      left = originalLeft(t, debt);
    ensure(
      raw <= left.foreign && !t.by('fxPayment', debt.id).some((o) => o.stage === 'PENDING'),
      '超过未结额或有待审分配',
    );
    const principal = raw === left.foreign ? left.local : round(raw * left.local, left.foreign);
    const sign = v.book === 'AR' ? 1n : -1n;
    const walletGain = sign > 0n ? 0n : amount - walletCost(t, wallet.id, raw);
    return t.create(
      'fxPayment',
      'PENDING',
      {
        ...base,
        walletGain: String(walletGain),
        binding: debt.id,
        origin: v.origin,
        party: v.party,
        project: v.project,
        book: v.book,
        walletUnits: String(sign * raw),
        principal: String(principal),
        gain: String((amount - principal) * sign),
        outstanding: String(left.foreign),
        external: bankRef(t),
      },
      { ref: debt.id, proof, file: await x.file(wallet) },
    );
  }
  ensure(task === 'postFx', '未知外币动作', 400);
  const d = t.docs.find((o) => o.id === b.id && ['t.fxOpen', 't.fxPayment', 't.fxUndo'].includes(o.kind));
  ensure(d, '请选择原币收付或期初单');
  t.current(d.kind.slice(2), 'PENDING');
  t.right('fxPay');
  t.right('pay');
  t.right('treasury');
  t.independent(d, 'fx');
  const v = meta(d),
    wallet = t.item(v.wallet, 'fxWallet', 'treasury'),
    maker = x.user(d.author);
  ensure(String(wallet.version) === v.wv && d.data.day === t.day, '账户版本或执行日已变，请退回');
  t.item(v.wallet, 'fxWallet', 'treasury', maker);
  t.right('treasury', maker);
  const unit = t.item(v.unitId, 'fxUnit', 'fxPay');
  t.item(v.unitId, 'fxUnit', 'fx', maker);
  if (d.kind === 't.fxOpen') {
    ensure(direct(t, unit, '交易', x.now.toISOString()).quote === v.quote, '报价已变');
    await x.change(d, 'POSTED', { reviewer: a.id, signProof: proof });
    await t.post(d, 'CASH', 'OPEN', BigInt(v.amount), { account: wallet.id });
    return d;
  }
  const debt = x.get(v.binding, 't.fxDebt', ['POSTED']);
  ensure(debt.anchor === t.w.id, '原单已变化');
  priorMarks(t, debt, wallet.id);
  const undo = d.kind === 't.fxUndo';
  const payments = t.by('fxPayment').filter((p) => p.stage === 'POSTED');
  const ordered = payments
    .filter((p) => !t.by('fxUndo', p.id).some((r) => r.stage === 'POSTED'))
    .sort((a, b) => Number(meta(b).order) - Number(meta(a).order));
  for (const who of [maker, a]) {
    t.item(v.party, v.book === 'AR' ? 'customer' : 'supplier', 'read', who);
    if (v.project) t.item(v.project, 'project', 'read', who);
  }
  if (undo) {
    t.right('reverse');
    t.right('reverse', maker);
    const last = ordered.find((p) => p.data.ref === debt.id || meta(p).wallet === v.wallet);
    ensure(
      last?.id === d.data.ref && !t.by('fxPayment', debt.id).some((o) => o.stage === 'PENDING'),
      '请按分配逆序冲销',
    );
  } else {
    if (v.book === 'AP')
      ensure(
        BigInt(v.amount) - walletCost(t, wallet.id, BigInt(v.foreign)) === BigInt(v.walletGain),
        '资金账面成本变更，请退回重报',
      );
    ensure(
      direct(t, unit, '收付', x.now.toISOString()).quote === v.quote &&
        String(originalLeft(t, debt).foreign) === v.outstanding,
      '核销余额或报价已变',
    );
  }
  const cash = walletBalance(t, wallet.id);
  ensure(cash.foreign + BigInt(v.walletUnits) >= 0n, '原币资金不足');
  const nextCash =
    cash.local + BigInt(v.walletGain) + (v.book === 'AR' ? 1n : -1n) * (undo ? -1n : 1n) * BigInt(v.amount);
  ensure(
    nextCash >= 0n && (cash.foreign + BigInt(v.walletUnits) !== 0n || nextCash === 0n),
    '账户原币与账面未同时结清',
  );
  await x.change(d, 'POSTED', {
    reviewer: a.id,
    signProof: proof,
    trade: { ...v, order: String(payments.length + 1) },
  });
  await bookPayment(t, d, v);
  return d;
}
