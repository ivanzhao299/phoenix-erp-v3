import { ensure, field, hash, Actor, Fields, event } from './core';
import { Doc, Operations, wholeInventory } from './operations-store';
import { Business, Fact, statement, balance, meta } from './trade-store';
import { businessDate, capitalFull, capitalSummary } from './capital';
import { monthEnd } from './fx';

type Visible = (x: Operations, d: Doc) => boolean;
const signature = (v: unknown) =>
  hash(
    JSON.stringify(v, (_, o) =>
      o && typeof o === 'object' && !Array.isArray(o)
        ? Object.fromEntries(
            Object.keys(o)
              .sort()
              .map((k) => [k, o[k]]),
          )
        : o,
    ),
  );
const formula = 'R37.1';
const factKey = (f: Fact) => [f.doc, f.version, f.line];
function guard(t: Business, topic: string, visible: Visible, who = t.x.a) {
  if (topic === '35') {
    ensure(capitalFull(t, 'capitalView', who), '权益表需要完整范围', 403);
    return;
  }
  t.full('bi', who);
  t.full('treasury', who);
  t.full('cost', who);
  const { x } = t;
  const actor =
    who === x.a ? x : (Object.assign(Object.create(Object.getPrototypeOf(x)), x, { a: who }) as Operations);
  const posted = new Set(t.facts.map((f) => f.doc));
  ensure(
    t.docs.every((d) => !posted.has(d.id) || !d.data.trade?.module || visible(actor, d)),
    '缺少相关资金或来源范围',
    403,
  );
  ensure(
    x.c.items
      .filter(
        (i) =>
          i.company === t.w.company &&
          [
            'warehouse',
            'location',
            'sku',
            'customer',
            'supplier',
            'project',
            'house',
            'farm',
            'cash',
            'shop',
            'fxWallet',
          ].includes(i.kind),
      )
      .every((i) => x.c.can(who, 'read', i) && x.c.can(who, 'bi', i)),
    '经营汇总需要完整授权',
    403,
  );
}
function aging(t: Business, rows: Fact[], day: string) {
  const groups = new Map<string, Fact[]>();
  for (const f of rows)
    for (const book of ['AR', 'AP'] as const) {
      if (f.debit !== book && f.credit !== book) continue;
      const id = book + '|' + f.debt;
      const facts = groups.get(id) || [];
      facts.push(f);
      groups.set(id, facts);
    }
  return [...groups.entries()].flatMap(([key, list]) => {
    const book = key.startsWith('AR') ? 'AR' : 'AP';
    const value = balance(list, book) * (book === 'AR' ? 1n : -1n);
    if (!value) return [];
    const original = t.docs.find((d) => d.id === list[0].debt);
    const due = original?.data.trade?.due || '';
    const days = due ? Math.max(0, (Date.parse(day) - Date.parse(due)) / 86400000) : null;
    const band =
      days === null
        ? '未约定'
        : days === 0
          ? '未逾期'
          : days <= 30
            ? '1–30'
            : days <= 60
              ? '31–60'
              : days <= 90
                ? '61–90'
                : '91+';
    return [{ book, code: original?.code, party: list[0].party, amount: String(value), due, band }];
  });
}
function financial(t: Business, end: string, period: string, seal?: Doc) {
  const all = t.facts.filter((f) => f.day <= end),
    month = all.filter((f) => f.day.startsWith(period));
  const closing = statement(all),
    flow = statement(month);
  if (seal) {
    const saved = seal.data.summary as Fields & { source: unknown };
    ensure(
      saved &&
        signature(saved.source) === signature(all.map(factKey)) &&
        Object.keys(closing).every((k) => (saved[k] ?? (k === 'CAPITAL' ? '0' : undefined)) === closing[k]),
      '封存来源或账面金额发生变化',
    );
  }
  const byId = new Map(t.docs.map((o) => [o.id, o]));
  const rows = month.map((f) => {
    const d = byId.get(f.doc);
    ensure(d, '分录缺失原单');
    return {
      ...f,
      code: d.code,
      kind: d.kind,
      warehouse: d.anchor,
      project: meta(d)?.project || '',
      party: f.party || meta(d)?.party || '',
    };
  });
  const store = statement(month.filter((f) => byId.get(f.doc)?.data.trade?.module === '31'));
  const activity = [...new Set(month.map((f) => f.day))].sort().map((day) => {
    const totals = statement(month.filter((f) => f.day === day));
    return { day, sales: totals.SALES, cost: totals.COGS, gross: totals.gross };
  });
  const inventoryDays = t.docs
    .filter(
      (d) =>
        d.kind === 'close' && d.stage === 'SEALED' && d.data.day! <= end && d.data.day!.startsWith(period),
    )
    .map((d) => ({
      day: d.data.day,
      warehouse: d.anchor,
      code: d.code,
      version: d.version,
      digest: d.data.digest,
      byUnit: (d.data.summary as { byUnit: Record<string, number> }).byUnit,
    }))
    .sort((a, b) => a.code.localeCompare(b.code));
  const production = t.docs
    .filter(
      (d) =>
        d.kind === 'report' &&
        d.stage === 'CONFIRMED' &&
        d.data.day! <= end &&
        d.data.day!.startsWith(period),
    )
    .map((d) => ({
      day: d.data.day,
      house: d.anchor,
      sku: d.data.sku,
      code: d.code,
      version: d.version,
      normal: d.data.qty,
    }))
    .sort((a, b) => a.code.localeCompare(b.code));
  return {
    formula,
    inventoryDays,
    production,
    period,
    end,
    zone: t.company.data.timezone,
    currency: t.currency,
    digits: t.digits,
    company: t.w.company,
    closing,
    flow,
    retail: { sales: store.SALES, cost: store.COGS },
    aging: aging(t, all, end),
    activity,
    rows,
    source: all.map(factKey),
  };
}
async function dailyIndicators(t: Business, day: string) {
  const { x } = t;
  ensure(wholeInventory(x.c, x.a, t.w), '缺少库存范围', 403);
  const batches: Fields[] = await x.db.query(
    `SELECT l.sku,l.id AS lot,i.location,i.status,l.origin->>'unit' AS unit,
 l.expires::text AS expires, sum(i.qty)::text AS quantity,max(i.seq)::text AS last
 FROM inv_ledger i JOIN r1_lots l ON l.id=i.lot WHERE l.warehouse=$1 AND l.company=$2 AND i.inventory<=$3
 GROUP BY l.id,i.location,i.status HAVING sum(i.qty)<>0 ORDER BY l.id,i.location,i.status`,
    [t.w.id, t.w.company, day],
  );
  const totals: Record<string, number> = {};
  for (const b of batches) {
    const id = b.unit + ' · ' + b.status;
    totals[id] = (totals[id] || 0) + Number(b.quantity);
  }
  const closed = t.docs.find(
    (d) => d.kind === 'close' && d.anchor === t.w.id && d.data.day === day && d.stage === 'SEALED',
  );
  const station = t.w.data.station;
  const facts = t.docs.filter((d) => {
    if (d.kind !== 'report' || d.stage !== 'CONFIRMED' || d.data.day !== day) return false;
    const house = x.c.index.get(d.anchor);
    return !!house && x.c.index.get(house.data.farm)?.data.station === station;
  });
  const production = facts.map((d) => {
    const q = x.quantity(d.id);
    return {
      house: d.anchor,
      report: d.code,
      sku: d.data.sku,
      qty: d.data.qty!,
      received: q.posted,
      gap: d.data.qty! - q.posted,
      extra: q.extra,
    };
  });
  const qty = production.length ? production.reduce((s, r) => s + r.qty, 0) : null;
  const received = production.length ? production.reduce((s, r) => s + r.received, 0) : null;
  return {
    day,
    warehouse: t.w.id,
    station,
    seal: closed?.code || null,
    batches,
    totals,
    production,
    qty,
    received,
    gap: qty === null || received === null ? null : qty - received,
  };
}
export async function reports(t: Business, on: boolean, visible: Visible, write = false) {
  const { x } = t,
    { a, b } = x;
  const topic = field(b.module, '报表');
  ensure(topic === '37' || topic === '35', '报表类型无效');
  const equity = topic === '35';
  guard(t, topic, visible);
  const period = b.period ? field(b.period, '期间') : t.day.slice(0, 7);
  const last = monthEnd(period);
  ensure(period <= t.day.slice(0, 7), '不能选择未来期间');
  const end = last < t.day ? last : t.day;
  const seal = t.by('month').find((d) => meta(d).period === period && d.stage === 'SEALED');
  const docs = t.by('edition').filter((d) => meta(d).module === topic && meta(d).period === period);
  const edition = docs.find((d) => d.data.ref === seal?.id && d.stage === 'ISSUED');
  const issue = async (d: Doc) => {
    const [frozen] = await x.db.query(
      'SELECT signature,payload FROM r37_editions WHERE issue=$1 AND company=$2 AND seal=$3 AND topic=$4',
      [d.id, t.w.company, d.data.ref, topic],
    );
    ensure(
      frozen && signature(frozen.payload) === frozen.signature && frozen.signature === d.data.digest,
      '报告摘要不一致',
    );
    return frozen.payload as Record<string, unknown>;
  };
  if (!write && b.edition) {
    const d = docs.find((d) => d.id === b.edition && d.stage === 'ISSUED');
    ensure(d, '签发版不可见', 403);
    if (b.download) {
      ensure(on, '停用后不再提供导出', 403);
      t.full('biExport');
      for (const i of x.c.items.filter(
        (i) =>
          i.company === t.w.company &&
          [
            'project',
            'warehouse',
            'customer',
            'supplier',
            'cash',
            'sku',
            ...(equity ? ['shareholder', 'shareClass'] : ['house', 'farm', 'location', 'shop', 'fxWallet']),
          ].includes(i.kind),
      )) {
        x.right(i, 'export');
        x.right(i, 'biExport');
      }
      await event(x.db, a.id, 'report.download', d.id, x.trace, 'OK', { period, topic });
    }
    return {
      code: d.code,
      issuedAt: new Date(d.changed_at).toISOString(),
      seal: meta(d).seal,
      period,
      signature: d.data.digest,
      replaced: d.data.ref !== seal?.id,
      report: await issue(d),
    };
  }
  const figures = equity
    ? {
        period,
        company: t.w.company,
        currency: t.currency,
        digits: t.digits,
        formula: 'R35.1',
        ...capitalSummary(t, end),
      }
    : financial(t, end, period, seal);
  const payload = {
    ...figures,
    sourceSeal: seal
      ? { id: seal.id, version: seal.version, code: seal.code, at: new Date(seal.changed_at).toISOString() }
      : null,
  };
  const digest = signature(payload);
  if (!write) {
    const day = b.asOf ? businessDate(b.asOf) : end;
    ensure(day <= end && day.startsWith(period), '库存日须在选择期间内');
    const daily = equity ? undefined : await dailyIndicators(t, day);
    return {
      enabled: on,
      refreshedAt: x.now.toISOString(),
      day: t.day,
      period,
      digits: t.digits,
      currency: t.currency,
      seal: seal?.code || '',
      issued: edition?.id || '',
      daily,
      preview: payload,
      digest,
      docs: docs.map((d) => ({
        id: d.id,
        code: d.code,
        stage: d.stage,
        version: d.version,
        replaced: d.data.ref !== seal?.id,
        kind: d.kind,
        data: { trade: meta(d), digest: d.data.digest },
      })),
    };
  }
  ensure(on && seal, '须先完成对应期间的经营封存');
  const proof = field(b.proof, '签发依据');
  const sign = equity ? 'capitalSign' : 'biSign';
  const authorized = (who: Actor) => {
    guard(t, topic, visible, who);
    if (equity) ensure(capitalFull(t, sign, who), '缺少权益签发范围', 403);
    else {
      t.full(sign, who);
      for (const i of x.c.items.filter(
        (i) =>
          i.company === t.w.company &&
          [
            'project',
            'sku',
            'customer',
            'supplier',
            'location',
            'house',
            'farm',
            'shop',
            'fxWallet',
          ].includes(i.kind),
      ))
        x.right(i, sign, who);
    }
  };
  authorized(a);
  if (b.task === 'prepareReport') {
    ensure(
      !docs.some((d) => d.data.ref === seal.id && ['ISSUED', 'PENDING'].includes(d.stage)),
      '该封存版已有申请或签发结果',
    );
    ensure(b.digest === digest, '预览已变化，请重新核对');
    return x.create('t.edition', 'PENDING', t.w, {
      ref: seal.id,
      referenceVersion: seal.version,
      proof,
      digest,
      trade: { module: topic, period, seal: seal.code, formula: payload.formula },
    });
  }
  ensure(['issueReport', 'rejectReport'].includes(field(b.task, '签发动作')), '未知签发动作');
  const d = t.current('edition', 'PENDING');
  ensure(
    meta(d).module === topic && d.data.ref === seal.id && d.data.referenceVersion === seal.version,
    '封存版已替代',
  );
  x.independent(a.id, d.author);
  if (b.task === 'rejectReport') return x.change(d, 'VOID', { reason: proof, reviewer: a.id });
  authorized(x.user(d.author));
  ensure(d.data.digest === digest, '来源已变，请退回重算');
  await x.db.query(
    'INSERT INTO r37_editions(issue,seal,company,topic,signature,payload) VALUES($1,$2,$3,$4,$5,$6)',
    [d.id, seal.id, t.w.company, topic, digest, JSON.stringify(payload)],
  );
  return x.change(d, 'ISSUED', { reviewer: a.id, signProof: proof });
}
