import { Refusal, ensure, field, Fields, hash, Item } from './core';
import { Business, meta, balance, fixed } from './trade-store';
import { Doc, units, instant } from './operations-store';
import { monthEnd } from './fx';
import { Action } from './catalog';
import { dates } from './calendar';

type SourceRow = {
  id: string;
  stable: string;
  label: string;
  subject: string;
  department: string;
  amount: string;
};
type Snapshot = { batch: string; digest: string; rows: SourceRow[]; recorded: Date };
type Mapped = { row: SourceRow; mapping: Doc; customer: Item };
export function sourceAccess(t: Business, source: Item, role: Action) {
  t.right(role);
  t.x.right(source, role);
  ensure(
    source.company === t.w.company && source.data.mode === '合成只读样本',
    '仅启用经核准的同公司合成来源',
    403,
  );
}
const sourceDocs = (t: Business, kind: string, source: string, period: string) =>
  t.by(kind).filter((o) => meta(o).source === source && meta(o).period === period);
function mappings(t: Business, source: string, period: string, snap: Snapshot) {
  const end = monthEnd(period);
  return snap.rows.map((row) => {
    const mapping = t
      .by('linkCustomer')
      .find(
        (o) =>
          ['ACTIVE', 'RETIRED'].includes(o.stage) &&
          meta(o).source === source &&
          meta(o).stable === row.stable &&
          meta(o).since <= end &&
          (!meta(o).until || meta(o).until > end),
      );
    const customer = mapping ? t.x.c.index.get(meta(mapping).party) : undefined;
    if (!customer || !mapping || customer.company !== t.w.company) return null;
    return { row, mapping, customer };
  });
}
async function latest(t: Business, source: string, period: string): Promise<Snapshot | undefined> {
  const [snapshot] = await t.x.db.query(
    'SELECT * FROM r34_snapshot WHERE source=$1 AND period=$2 ORDER BY sequence_no DESC LIMIT 1',
    [source, monthEnd(period)],
  );
  const complete = sourceDocs(t, 'pull', source, period).find((d) => d.stage === 'COMPLETE');
  if (!snapshot && !complete) return;
  ensure(snapshot && complete?.id === snapshot.batch && complete, '完整快照缺失或批次不符');
  // PostgreSQL jsonb does not preserve the original order of object keys.
  ensure(Array.isArray(snapshot.rows), '快照结构损坏');
  const rows = snapshot.rows.map((r: SourceRow) => {
    ensure(r && typeof r === 'object' && Object.keys(r).length === 6, '快照行结构损坏');
    const { id, stable, label, subject, department, amount } = r;
    ensure([id, stable, label, subject, department, amount].every((v) => typeof v === 'string'), '快照字段损坏');
    return { id, stable, label, subject, department, amount };
  });
  const seal = meta(complete);
  ensure(
    seal.count === String(rows.length) && seal.currency === snapshot.currency &&
      snapshot.digest === seal.digest && hash(JSON.stringify(rows)) === seal.digest,
    '快照行与采集回执不一致',
  );
  return snapshot;
}
function readSample(t: Business, src: Item, period: string) {
  const { b } = t.x;
  const pages = b.pages;
  ensure(!b.url && !b.endpoint && !b.headers && !b.method, '不接受外部连接参数', 400);
  ensure(Array.isArray(pages) && pages.length > 0 && pages.length <= 100, '样本页数不合法');
  const version = field(b.sourceVersion, '源版本'),
    rows: SourceRow[] = [],
    seen = new Set<string>();
  const cutoff = instant(b.cutoff);
  ensure(new Date(cutoff) <= t.x.now, '截止时间不能在未来');
  const localDay = dates(src.data.regionTime, '00:00', new Date(cutoff)).inventory;
  ensure(localDay === (period === t.day.slice(0, 7) ? t.day : monthEnd(period)), '截止日不属于当前核对口径');
  for (const [index, p] of pages.entries()) {
    ensure(
      p &&
        p.page === index + 1 &&
        p.pages === pages.length &&
        p.version === version &&
        p.currency === src.data.currency &&
        p.period === period &&
        p.book === src.data.bookCode &&
        Array.isArray(p.rows),
      '分页不完整或来源口径变化',
    );
    for (const raw of p.rows) {
      ensure(raw && typeof raw === 'object' && rows.length < 10000, '单次最多一万行');
      const id = field(raw.id, '源行标识'),
        stable = field(raw.customer, '稳定客户标识'),
        label = field(raw.label, '客户原名');
      const amount = field(raw.amount, '期末余额');
      const key = JSON.stringify([id, raw.subject || '', raw.department || '']);
      ensure(!seen.has(key), '存在重复源行');
      seen.add(key);
      const principal = fixed(amount.replace(/^-/, ''), t.digits, true) * (amount.startsWith('-') ? -1n : 1n);
      rows.push({
        id,
        stable,
        label,
        subject: raw.subject ? field(raw.subject, '科目') : '',
        department: raw.department ? field(raw.department, '部门') : '',
        amount: String(principal),
      });
    }
  }
  ensure(rows.length === units(b.count, true), '控制行数不一致');
  const total = field(b.total, '控制合计');
  const expected = fixed(total.replace(/^-/, ''), t.digits, true) * (total.startsWith('-') ? -1n : 1n);
  ensure(rows.reduce((s, v) => s + BigInt(v.amount), 0n) === expected, '控制金额不一致');
  rows.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  return {
    rows,
    digest: hash(JSON.stringify(rows)),
    rawDigest: hash(JSON.stringify(pages)),
    version,
    cutoff,
  };
}
function groupRows(records: Mapped[]) {
  const groups = new Map<string, { mapping: string; customer: string; label: string; amount: bigint }>();
  for (const { row, mapping, customer } of records) {
    const old = groups.get(customer.id);
    ensure(!old || old.mapping === mapping.id, '客户存在重叠映射');
    groups.set(customer.id, {
      mapping: mapping.id,
      customer: customer.id,
      label: customer.data.name,
      amount: (old?.amount || 0n) + BigInt(row.amount),
    });
  }
  return [...groups.values()].map((o) => ({ ...o, amount: String(o.amount) }));
}
function ledgerDigest(rows: ReturnType<typeof groupRows>) {
  return hash(JSON.stringify([...rows].sort((a, b) => a.customer.localeCompare(b.customer))));
}
function scopeAll(t: Business, role: Action) {
  const { a, c } = t.x;
  ensure(
    c.items
      .filter((i) => i.company === t.w.company && ['warehouse', 'customer', 'project'].includes(i.kind))
      .every((i) => c.can(a, 'read', i) && c.can(a, role, i)),
    '需要完整公司与客户对账范围',
    403,
  );
}
const isStale = (t: Business, s: string, p: string) => {
  const latest = sourceDocs(t, 'pull', s, p).find((d) => d.stage !== 'LOST');
  if (!latest || !['COMPLETE', 'REPLAY'].includes(latest.stage)) return true;
  const src = t.x.c.index.get(s)!;
  const reference = p === t.day.slice(0, 7) ? t.day : monthEnd(p);
  return (
    dates(src.data.regionTime, '00:00', new Date(meta(latest).cutoff)).inventory !== reference ||
    meta(latest).sv !== String(src.version)
  );
};
export async function comparison(t: Business, src: Item, period: string) {
  sourceAccess(t, src, 'checkView');
  scopeAll(t, 'checkView');
  const end = monthEnd(period),
    snap = await latest(t, src.id, period);
  const links = snap ? mappings(t, src.id, period, snap) : [];
  const pending = links.filter((m) => !m).length;
  const ledger = sourceDocs(t, 'checkLedger', src.id, period).find((d) => d.stage === 'ACTIVE');
  const entries: Fields[] = ledger
    ? await t.x.db.query('SELECT batch,mapping,customer,amount,customer_label FROM r34_ledger WHERE approval=$1', [
        ledger.id,
      ])
    : [];
  if (ledger) {
    const seal = meta(ledger);
    const rows = entries.map((r) => ({
      mapping: r.mapping, customer: r.customer, label: r.customer_label, amount: String(r.amount),
    }));
    ensure(
      seal.batch === ledger.data.ref && seal.count === String(entries.length) &&
        entries.every((r) => r.batch === seal.batch) && ledgerDigest(rows) === seal.digest,
      '审核总账与审批回执不一致',
    );
  }
  const stale = isStale(t, src.id, period);
  const mapped = groupRows(links.filter((m): m is Mapped => !!m));
  const same = src.data.currency === t.currency;
  const closed = t.by('month').find((o) => o.stage === 'SEALED' && meta(o).period === period);
  const ids = new Set([
    ...entries.map((r) => r.customer),
    ...mapped.map((r) => r.customer),
    ...t.facts.filter((r) => r.day <= end && [r.debit, r.credit].includes('AR')).map((r) => r.party),
  ]);
  const rows = [...ids].sort().map((id) => {
    const customer = t.x.c.index.get(id);
    ensure(
      customer && customer.company === t.w.company && t.x.c.can(t.x.a, 'checkView', customer),
      '客户范围不完整',
      403,
    );
    const facts = t.facts.filter((f) => f.day <= end && f.party === id && [f.debit, f.credit].includes('AR'));
    const asOf = t
      .by('fxDebt')
      .filter(
        (d) => d.stage === 'POSTED' && d.data.day! <= end && meta(d).book === 'AR' && meta(d).party === id,
      );
    const excluded = new Set(asOf.map((d) => d.data.ref));
    const comparable = facts.filter((f) => !excluded.has(f.debt));
    const opened = t.by('open').some((d) => d.stage === 'POSTED' && d.data.day! <= end);
    const A =
      same && (comparable.length || (!asOf.length && opened)) ? String(balance(comparable, 'AR')) : null;
    const B = entries.find((o) => o.customer === id)?.amount ?? null;
    const C = mapped.find((o) => o.customer === id)?.amount ?? null;
    const usable = !stale && !pending && same && C !== null && A !== null && B !== null;
    const diff1 = usable ? String(BigInt(A) - BigInt(B)) : null,
      diff2 = usable ? String(BigInt(B) - BigInt(C)) : null;
    const key = hash(
      JSON.stringify([
        src.id,
        period,
        id,
        closed?.id || '',
        comparable.map((f) => [f.doc, f.version, f.line]),
        ledger?.id,
        snap?.batch,
        stale,
        mapped.find((o) => o.customer === id)?.mapping,
      ]),
    );
    return {
      id,
      key,
      name: entries.find((o) => o.customer === id)?.customer_label || customer.data.name,
      A,
      B,
      C,
      diff1,
      diff2,
      reason: !same ? '异币不可比' : stale ? '过期或未同步' : pending ? '待映射' : !usable ? '缺少来源' : '',
      sourceCount: comparable.length,
    };
  });
  return {
    rows,
    stale,
    pending,
    period,
    batch: snap?.batch || '',
    approved: ledger?.id || '',
    closed: closed?.code || '',
    recorded: snap?.recorded || null,
    currency: src.data.currency,
    sourceRows: snap?.rows || [],
    externalWrites: 0,
  };
}
export async function checkBooks(t: Business) {
  const { x } = t,
    { a, b } = x;
  const src = t.item(b.source, 'bookSource'),
    period = field(b.period, '期间');
  const end = monthEnd(period),
    task = field(b.task, '核对动作'),
    proof = field(b.proof, '核对依据');
  ensure(period <= t.day.slice(0, 7), '不允许未来期间');
  const allowed: Action[] = ['checkSync', 'checkMap', 'checkView', 'checkReview', 'checkHandle'];
  ensure(
    allowed.some((role) => x.c.can(a, role, t.w) && x.c.can(a, role, src)) && x.c.can(a, 'read', src),
    '账套范围不足',
    403,
  );
  const base = {
    module: '34',
    source: src.id,
    period,
    currency: src.data.currency,
    sv: String(src.version),
    digits: String(t.digits),
  };
  const create = (kind: string, stage: string, extra: Fields = {}, ref?: string) =>
    x.create('t.' + kind, stage, t.w, { trade: { ...base, ...extra }, ref, proof });
  const current = (kind: string, ...stages: string[]) => {
    const d = t.current(kind, ...stages),
      v = meta(d);
    ensure(v.source === src.id && v.period === period && v.sv === base.sv, '须使用同一账套、期间和核准版本');
    return d;
  };
  if (task === 'leaseCheck' || task === 'publishSample') {
    sourceAccess(t, src, 'checkSync');
    scopeAll(t, 'checkSync');
    if (task === 'leaseCheck') {
      for (const o of sourceDocs(t, 'pull', src.id, period).filter((o) => o.stage === 'RUNNING')) {
        ensure(
          (await x.db.query('SELECT clock_timestamp()>=$1::timestamptz AS expired', [meta(o).expires]))[0]
            .expired,
          '当前采集尚未过期',
        );
        await x.change(o, 'LOST', { reason: '采集被新租约接管' });
      }
      return create('pull', 'RUNNING', { expires: new Date(+x.now + 120000).toISOString() });
    }
    const run = current('pull', 'RUNNING');
    ensure(run.author === a.id, '租约归属不符', 403);
    const valid = async () =>
      ensure(
        (await x.db.query('SELECT clock_timestamp() < $1::timestamptz AS ok', [meta(run).expires]))[0].ok,
        '采集租约失效',
      );
    await valid();
    let data: ReturnType<typeof readSample>;
    try {
      data = readSample(t, src, period);
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      return x.change(run, 'FAILED', { reason: '采集完整性或质量核验失败' });
    }
    const prior = await latest(t, src.id, period);
    const lastSuccess = sourceDocs(t, 'pull', src.id, period).find((d) =>
      ['COMPLETE', 'REPLAY'].includes(d.stage),
    );
    if (lastSuccess && data.cutoff < meta(lastSuccess).cutoff)
      return x.change(run, 'FAILED', { reason: '截止时间早于末次完整采集' });
    const unchanged = prior?.digest === data.digest;
    const trade = {
      ...base,
      digest: data.digest,
      rawDigest: data.rawDigest,
      sourceVersion: data.version,
      cutoff: data.cutoff,
      count: String(data.rows.length),
    };
    if (!unchanged) {
      await x.db.query(
        'INSERT INTO r34_snapshot(batch,source,period,currency,digest,rows) VALUES($1,$2,$3,$4,$5,$6)',
        [run.id, src.id, end, base.currency, data.digest, JSON.stringify(data.rows)],
      );
    }
    await valid();
    return x.change(run, unchanged ? 'REPLAY' : 'COMPLETE', {
      proof,
      trade,
      ref: unchanged ? prior?.batch : undefined,
    });
  }
  const snap = await latest(t, src.id, period);
  ensure(snap, '暂无完整批次');
  if (task === 'link' || task === 'approveLink' || task === 'retireLink') {
    const d = task === 'link' ? null : current('linkCustomer', task === 'approveLink' ? 'PENDING' : 'ACTIVE');
    const role = d ? 'checkReview' : 'checkMap';
    sourceAccess(t, src, role);
    scopeAll(t, role);
    const stable = d ? meta(d).stable : field(b.stable, '稳定客户标识');
    const party = t.item(d ? meta(d).party : b.party, 'customer', role);
    const row = snap.rows.find((r) => r.stable === stable);
    ensure(row, '来源标识未见于完整批次');
    if (d) {
      t.independent(d, 'checkMap');
      t.item(party.id, 'customer', 'checkMap', x.user(d.author));
      if (task === 'retireLink') {
        const until = field(b.until, '停用月份');
        monthEnd(until);
        ensure(until > t.day.slice(0, 7), '仅能停止后续使用');
        return x.change(d, 'RETIRED', { trade: { ...meta(d), until: until + '-01' }, reason: proof });
      }
      ensure(
        meta(d).batch === snap.batch && meta(d).pv === String(party.version),
        '映射来源或客户版本已变化',
      );
    }
    t.requireOpen(end);
    ensure(!isStale(t, src.id, period), '来源已过期');
    const since = period + '-01';
    ensure(
      !t
        .by('linkCustomer')
        .some(
          (o) =>
            ['ACTIVE', 'RETIRED'].includes(o.stage) &&
            meta(o).source === src.id &&
            (meta(o).party === party.id || meta(o).stable === stable) &&
            (!meta(o).until || meta(o).until > since),
        ),
      '有效期内须一对一',
    );
    return d
      ? x.change(d, 'ACTIVE', { reviewer: a.id, signProof: proof })
      : create('linkCustomer', 'PENDING', {
          stable,
          party: party.id,
          pv: String(party.version),
          label: row.label,
          batch: snap.batch,
          since,
        });
  }
  if (task === 'approveLedger') {
    sourceAccess(t, src, 'checkReview');
    scopeAll(t, 'checkReview');
    const pull = current('pull', 'COMPLETE');
    t.requireOpen(end);
    ensure(
      !isStale(t, src.id, period) && pull.id === snap.batch && base.currency === t.currency,
      '来源已过期或币种不同',
    );
    t.independent(pull, 'checkSync');
    x.right(src, 'checkSync', x.user(pull.author));
    const resolved = mappings(t, src.id, period, snap);
    const rows = groupRows(resolved.filter((m): m is Mapped => !!m));
    ensure(!resolved.includes(null), '仍有待映射客户');
    for (const row of rows) {
      const link = x.get(row.mapping, 't.linkCustomer', ['ACTIVE', 'RETIRED']);
      x.independent(a.id, link.author);
      ensure(meta(link).sv === base.sv, '账套版本已变化');
      t.item(row.customer, 'customer', 'checkReview');
      t.item(row.customer, 'customer', 'checkMap', x.user(link.author));
      x.right(src, 'checkMap', x.user(link.author));
    }
    const all = sourceDocs(t, 'checkLedger', src.id, period),
      old = all.find((d) => d.stage === 'ACTIVE');
    if (old?.data.ref === pull.id) return old;
    ensure(!all.some((d) => d.data.ref === pull.id), '已撤销或被替代的批次不得直接恢复');
    if (old) await x.change(old, 'SUPERSEDED', { reason: proof });
    const doc = await create(
      'checkLedger',
      'ACTIVE',
      { batch: pull.id, count: String(rows.length), digest: ledgerDigest(rows) },
      pull.id,
    );
    for (const r of rows)
      await x.db.query(
        'INSERT INTO r34_ledger(approval,batch,mapping,customer,customer_label,amount) VALUES($1,$2,$3,$4,$5,$6)',
        [doc.id, pull.id, r.mapping, r.customer, r.label, r.amount],
      );
    return doc;
  }
  if (task === 'requestRevoke' || task === 'approveRevoke') {
    sourceAccess(t, src, 'checkReview');
    scopeAll(t, 'checkReview');
    t.requireOpen(end);
    if (task === 'requestRevoke') {
      const doc = current('checkLedger', 'ACTIVE');
      ensure(!t.by('revokeCheck', doc.id).some((d) => d.stage === 'PENDING'), '已申请撤销');
      return create('revokeCheck', 'PENDING', {}, doc.id);
    }
    const req = current('revokeCheck', 'PENDING');
    t.independent(req, 'checkReview');
    const old = x.get(req.data.ref, 't.checkLedger', ['ACTIVE']);
    await x.change(old, 'REVOKED', { reason: proof });
    return x.change(req, 'POSTED', { reviewer: a.id, signProof: proof });
  }
  sourceAccess(t, src, 'checkHandle');
  scopeAll(t, 'checkHandle');
  const view = await comparison(t, src, period);
  if (task === 'dispute') {
    const row = view.rows.find((r) => r.key === b.comparisonKey);
    ensure(row && (row.reason || row.diff1 !== '0' || row.diff2 !== '0'), '差异已变化或不存在');
    const category = field(b.category, '差异类别'),
      deadline = instant(b.deadline);
    ensure(
      ['期间差', '收款未核销', '映射差', '来源不全', '汇率不可比', '待查'].includes(category) &&
        new Date(deadline) > x.now,
      '分类或期限无效',
    );
    const old = sourceDocs(t, 'dispute', src.id, period).find((d) => meta(d).key === row.key);
    return old || create('dispute', 'NEW', { category, deadline, party: row.id, key: row.key });
  }
  ensure(['assign', 'fix', 'closeCheck', 'returnCheck'].includes(task), '未知对账动作', 400);
  const d = current('dispute', task === 'assign' ? 'NEW' : task === 'fix' ? 'OWNED' : 'VERIFY');
  ensure(
    view.rows.some((r) => r.key === meta(d).key),
    '差异已被新版本替代',
  );
  if (task === 'assign') return x.change(d, 'OWNED', { receiver: a.id, signProof: proof });
  if (task === 'fix') {
    ensure(d.data.receiver === a.id, '仅责任人可补充调查', 403);
    return x.change(d, 'VERIFY', { reason: proof });
  }
  sourceAccess(t, src, 'checkReview');
  scopeAll(t, 'checkReview');
  x.independent(a.id, d.data.receiver);
  return x.change(d, task === 'closeCheck' ? 'CLOSED' : 'OWNED', { reviewer: a.id, signProof: proof });
}

export async function checkBoard(t: Business, on: boolean) {
  const { x } = t,
    { a, c, b } = x;
  const roles: Action[] = ['checkView', 'checkMap', 'checkReview', 'checkSync', 'checkHandle'];
  const sources = c.items.filter(
    (i) =>
      i.kind === 'bookSource' &&
      i.company === t.w.company &&
      c.active(i) &&
      c.can(a, 'read', i) &&
      roles.some((k) => c.can(a, k, t.w) && c.can(a, k, i)),
  );
  const src = b.source ? sources.find((i) => i.id === b.source) : sources[0];
  ensure(!b.source || src, '账套不可访问', 403);
  const period = b.period ? field(b.period, '期间') : t.day.slice(0, 7);
  monthEnd(period);
  ensure(period <= t.day.slice(0, 7), '不能预览未来期间');
  const info = {
    enabled: on,
    sources: sources.map((s) => s.id),
    source: src?.id || '',
    day: t.day,
    period,
    digits: t.digits,
    currency: t.currency,
  };
  if (!src) return { ...info, docs: [] };
  const view =
    c.can(a, 'checkView', t.w) && c.can(a, 'checkView', src) ? await comparison(t, src, period) : undefined;
  const review = c.can(a, 'checkReview', src) && c.can(a, 'checkReview', t.w);
  const map = c.can(a, 'checkMap', src) && c.can(a, 'checkMap', t.w);
  if (!view && (review || map)) scopeAll(t, review ? 'checkReview' : 'checkMap');
  const snap = !view && (review || map) ? await latest(t, src.id, period) : undefined;
  const customers = snap?.rows.map(({ stable, label }) => ({ stable, label }));
  const docs = t.docs
    .filter(
      (d) =>
        d.data.trade?.module === '34' &&
        d.anchor === t.w.id &&
        meta(d).source === src.id &&
        meta(d).period === period &&
        (view ||
          review ||
          (!meta(d).party && d.author === a.id && c.can(a, 'checkSync', src)) ||
          (map && d.kind === 't.linkCustomer' && d.author === a.id)),
    )
    .map((d) => ({
      ...d,
      replaced: d.kind === 't.dispute' && view && !view.rows.some((r) => r.key === meta(d).key),
    }));
  return { ...info, docs, view, customers, batch: snap?.batch };
}
