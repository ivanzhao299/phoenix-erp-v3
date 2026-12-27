import { ensure, field, type Db, type Actor } from './core';
import type { Catalog } from './catalog';
import { type Operations, operationVisible, type Doc } from './operations-store';
import { Business, meta } from './trade-store';
import { purposes, quoteTime, validateQuote } from './fx-rates';
import { registeredTrials, trialEnabled } from './trial-registry';

function quote(d: Doc) {
  const { ccy, currency, use, from, until, rate } = meta(d);
  return {
    company: d.company,
    fromCurrency: ccy,
    currency,
    use,
    from,
    until,
    rate,
    id: d.id,
    version: d.version,
  };
}

// Check the two instants separately, including a possible change of daylight saving offset.
function sourceTime(raw: string, timezone: string) {
  const iso = quoteTime(raw);
  let local = '';
  try {
    const parts = new Intl.DateTimeFormat('sv-SE', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hourCycle: 'h23',
      hour: '2-digit',
      minute: '2-digit',
    }).formatToParts(new Date(iso));
    const p = Object.fromEntries(parts.map((v) => [v.type, v.value]));
    local = p.year + '-' + p.month + '-' + p.day + 'T' + p.hour + ':' + p.minute;
  } catch {
    ensure(false, '来源时区无效', 400);
  }
  ensure(local === raw.slice(0, 16), '报价时刻与来源时区不一致', 400);
  return iso;
}

// A receipt is valid only for this quote's current warehouse, unit permission, company and original uploader.
export async function fxProofs(db: Db, c: Catalog, a: Actor, docs: Doc[]) {
  const allowed = docs.filter((d) => {
    const unit = c.index.get(meta(d).unitId),
      w = c.index.get(d.anchor);
    return (
      w &&
      unit &&
      unit.kind === 'fxUnit' &&
      unit.company === d.company &&
      w.company === d.company &&
      c.can(a, 'attachment', w) &&
      c.can(a, 'attachment', unit)
    );
  });
  if (!allowed.length) return new Set<string>();
  const rows: { id: string }[] = await db.query(
    `SELECT d.id FROM r1_documents d
    JOIN r0_files f ON f.id::text=d.data->>'file' AND f.company=d.company AND f.owner_id=d.author
    JOIN r2_file_scope s ON s.file=f.id AND s.anchor=d.anchor
    WHERE d.kind='t.fxQuote' AND d.id=ANY($1::uuid[])`,
    [allowed.map((d) => d.id)],
  );
  return new Set(rows.map((r) => r.id));
}

export async function fxBoard(x: Operations) {
  ensure((await registeredTrials(x.db)).includes('33'), '报价未登记', 403);
  const t = new Business(x, x.item(x.b.warehouse, 'warehouse'));
  ensure(
    (['fx', 'fxReview'] as const).some((k) => x.c.can(x.a, k, t.w)),
    '无报价权限',
    403,
  );
  const enabled = await trialEnabled(x.db, '33');
  const visible = t.docs
    .filter((d) => d.kind === 't.fxQuote')
    .filter((d) => d.anchor === t.w.id && operationVisible(x.c, x.a, d, x.docs));
  const proofs = await fxProofs(x.db, x.c, x.a, visible);
  const rows = visible.map((d) => {
    const v = meta(d);
    return {
      ...quote(d),
      kind: d.kind,
      code: d.code,
      stage: d.stage,
      own: d.author === x.a.id,
      provider: v.provider,
      timezone: v.timezone,
      originalFrom: v.originalFrom,
      originalUntil: v.originalUntil,
      precision: v.precision,
      reason: d.data.reason,
      file: proofs.has(d.id) ? d.data.file : undefined,
      effective:
        d.stage === 'ACTIVE'
          ? x.now.toISOString() < v.from
            ? '待生效'
            : x.now.toISOString() < v.until
              ? '有效'
              : '已失效'
          : '',
    };
  });
  return { enabled, rows, purposes, currency: t.currency };
}

export async function fx(x: Operations) {
  ensure(await trialEnabled(x.db, '33'), '报价未启用', 403);
  const { b, a } = x;
  const t = new Business(x, x.item(b.warehouse, 'warehouse'));
  const proof = field(b.proof, '办理依据');
  // Quotations are reference records. They carry no posting day, movement or journal entry.
  if (b.task === 'quote') {
    t.right('fx');
    const unit = t.item(b.unitId, 'fxUnit', 'fx');
    const originalFrom = field(b.from, '生效时刻'),
      originalUntil = field(b.until, '失效时刻');
    x.right(unit, 'attachment');
    const timezone = field(b.timezone, '来源时区', 64);
    const from = sourceTime(originalFrom, timezone),
      until = sourceTime(originalUntil, timezone);
    const use = field(b.use, '用途'),
      rate = field(b.rate, '汇率');
    const ccy = unit.data.currency,
      currency = t.currency;
    ensure(['0', '2', '3'].includes(unit.data.digits), '外币精度无效');
    validateQuote(
      {
        company: t.w.company,
        fromCurrency: ccy,
        currency,
        use,
        from,
        until,
        rate,
        id: unit.id,
        version: unit.version,
      },
      [],
    );
    return x.create('t.fxQuote', 'PENDING', t.w, {
      proof,
      file: await x.file(t.w),
      trade: {
        module: '33',
        unitId: unit.id,
        unitVersion: String(unit.version),
        ccy,
        currency,
        precision: unit.data.digits,
        use,
        from,
        until,
        originalFrom,
        originalUntil,
        rate,
        provider: field(b.provider, '报价来源'),
        timezone,
        companyZone: t.company.data.timezone,
      },
    });
  }
  ensure(b.task === 'approveQuote' || b.task === 'rejectQuote', '未知报价动作', 400);
  t.right('fxReview');
  const d = x.current('t.fxQuote', 'PENDING');
  ensure(d.anchor === t.w.id && operationVisible(x.c, a, d, x.docs), '无报价复核权限', 403);
  const [author] = await x.db.query('SELECT person FROM r0_users WHERE id=$1', [d.author]);
  ensure(author?.person && a.person && author.person !== a.person, '需要不同自然人复核', 403);
  if (b.task === 'rejectQuote') return x.change(d, 'VOID', { reviewer: a.id, reason: proof });
  const v = meta(d);
  const creator = x.user(d.author);
  t.right('fx', creator);
  const unit = t.item(v.unitId, 'fxUnit', 'fxReview');
  t.item(unit.id, 'fxUnit', 'fx', creator);
  ensure(
    unit.data.currency === v.ccy &&
      unit.data.digits === v.precision &&
      String(unit.version) === v.unitVersion &&
      t.currency === v.currency &&
      t.company.data.timezone === v.companyZone &&
      sourceTime(v.originalFrom, v.timezone) === v.from &&
      sourceTime(v.originalUntil, v.timezone) === v.until,
    '币种或版本已变，须退回重提',
  );
  x.right(t.w, 'attachment', creator);
  x.right(t.w, 'attachment');
  x.right(unit, 'attachment', creator);
  ensure((await fxProofs(x.db, x.c, a, [d])).has(d.id), '报价凭据与当前作业对象不符');
  // The transaction lock covers every warehouse of this company, including unseen conflicting quotes.
  validateQuote(
    quote(d),
    t
      .by('fxQuote')
      .filter((q) => q.stage === 'ACTIVE')
      .map(quote),
  );
  return x.change(d, 'ACTIVE', { reviewer: a.id, signProof: proof });
}
