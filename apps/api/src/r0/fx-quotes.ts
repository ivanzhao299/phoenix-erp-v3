import { ensure, field, type Db, type Actor } from './core';
import type { Catalog } from './catalog';
import { type Operations, operationVisible, type Doc } from './operations-store';
import { Business, meta } from './trade-store';
import { previewBoundary, previewRates } from './fx-preview';
import { purposes, quoteTime, validateQuote, lockAmount } from './fx-rates';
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

// Internal replay for a previously locked foreign amount. Recheck current read access, then
// validate the original approved snapshot rather than resolving the latest rate for that date.
export async function replayForeignAmount(x: Operations, locked: ReturnType<typeof lockAmount>) {
  ensure((await registeredTrials(x.db)).includes('33'), '报价未登记', 403);
  const company = x.c.index.get(locked.company);
  ensure(
    company?.kind === 'company' &&
      company.data.currency === locked.currency &&
      company.data.digits === String(locked.digits),
    '原本币或精度不符',
  );
  const original = x.get(locked.id, 't.fxQuote', ['ACTIVE', 'SUPERSEDED']);
  ensure(
    original.company === locked.company &&
      original.anchor === x.b.warehouse &&
      operationVisible(x.c, x.a, original, x.docs),
    '无历史报价权限',
    403,
  );
  ensure(
    Number.isSafeInteger(locked.version) && locked.version > 0 && locked.version <= original.version,
    '引用版本无效',
  );
  const [step]: { snapshot: Doc }[] = await x.db.query(
    'SELECT snapshot FROM r1_steps WHERE doc=$1 AND version=$2',
    [original.id, locked.version],
  );
  const d = step?.snapshot;
  ensure(
    d &&
      d.kind === 't.fxQuote' &&
      d.stage === 'ACTIVE' &&
      d.id === original.id &&
      d.version === locked.version &&
      d.anchor === original.anchor &&
      d.company === original.company &&
      meta(d).unitId === meta(original).unitId &&
      d.data.reviewer &&
      d.data.reviewer !== d.author &&
      String(locked.fromDigits) === meta(d).precision &&
      operationVisible(x.c, x.a, d, x.docs),
    '原核准版不符',
  );
  const amount = lockAmount(
    [quote(d)],
    {
      company: locked.company,
      fromCurrency: locked.fromCurrency,
      currency: locked.currency,
      use: locked.use,
    },
    locked.at,
    locked.raw,
    locked.fromDigits,
    locked.digits,
    locked,
  );
  ensure(amount.local === locked.local, '原锁定本币金额不符');
  return amount;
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
  const scoped = t.docs.filter((d) => d.kind === 't.fxQuote' && operationVisible(x.c, x.a, d, x.docs));
  // Quote approval enforces a company-wide interval. Check both the source
  // warehouse and this desk; no foreign proofs or approval controls are exposed.
  const prices = enabled ? scoped.filter((d) => {
    const unit = x.c.index.get(meta(d).unitId);
    const source = x.c.index.get(d.anchor);
    return d.stage === 'ACTIVE' && unit && source && x.c.active(source) && x.c.active(unit) &&
      (['fx','fxReview'] as const).some(k => x.c.can(x.a,k,t.w) && x.c.can(x.a,k,unit) && x.c.can(x.a,k,source));
  }).map((d) => ({ ...quote(d), code:d.code, stage:d.stage, precision:meta(d).precision, unitId:meta(d).unitId })) : [];
  const visible = scoped.filter((d) => d.anchor === t.w.id);
  const proofs = await fxProofs(x.db, x.c, x.a, visible);
  const rows = visible.map((d) => {
    const v = meta(d);
    return {
      ...quote(d),
      kind: d.kind,
      code: d.code,
      unitId: v.unitId,
      replaces: d.data.ref ? visible.find((row) => row.id === d.data.ref)?.code : undefined,
      replacedBy: d.data.receipt ? visible.find((row) => row.id === d.data.receipt)?.code : undefined,
      originalVersion: d.data.referenceVersion,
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
          : d.stage === 'SUPERSEDED'
            ? '已替代'
            : '',
    };
  });
  if (x.b.preview !== undefined) {
    ensure(enabled, '报价试算未启用', 403);
    if (x.b.preview === 'boundary') return previewBoundary(t.company.data.timezone, x.b.period);
    ensure(x.b.preview === 'settlement', '报价试算类型无效', 400);
    const unit = t.item(x.b.unitId, 'fxUnit');
    ensure((['fx','fxReview'] as const).some(k => x.c.can(x.a,k,t.w) && x.c.can(x.a,k,unit)),
      '无该币种报价权限', 403);
    return { preview: previewRates(prices, t.w.company, t.currency, t.digits, t.company.data.timezone, unit, x.b) };
  }
  return { enabled, rows, prices, purposes, currency: t.currency };
}

export async function fx(x: Operations) {
  ensure(await trialEnabled(x.db, '33'), '报价未启用', 403);
  const { b, a } = x;
  const t = new Business(x, x.item(b.warehouse, 'warehouse'));
  const proof = field(b.proof, '办理依据');
  // Quotations are reference records. They carry no posting day, movement or journal entry.
  if (b.task === 'quote' || b.task === 'replaceQuote') {
    t.right('fx');
    const old = b.task === 'replaceQuote' ? x.current('t.fxQuote', 'ACTIVE') : undefined;
    if (old) ensure(old.anchor === t.w.id && operationVisible(x.c, a, old, x.docs), '无原报价权限', 403);
    const prior = old && meta(old);
    const unit = t.item(prior ? prior.unitId : b.unitId, 'fxUnit', 'fx');
    const originalFrom = field(prior ? prior.originalFrom : b.from, '生效时刻'),
      originalUntil = field(prior ? prior.originalUntil : b.until, '失效时刻');
    x.right(unit, 'attachment');
    const timezone = field(prior ? prior.timezone : b.timezone, '来源时区', 64);
    const from = sourceTime(originalFrom, timezone),
      until = sourceTime(originalUntil, timezone);
    const use = field(prior ? prior.use : b.use, '用途'),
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
    const file = await x.file(t.w);
    if (old && prior) {
      ensure(
        prior.ccy === ccy &&
          prior.currency === currency &&
          prior.precision === unit.data.digits &&
          prior.unitVersion === String(unit.version) &&
          prior.companyZone === t.company.data.timezone,
        '原报价币种、精度或版本已变',
      );
      ensure(
        old.data.file !== file && (await fxProofs(x.db, x.c, a, [old])).has(old.id),
        '请核对原凭据并另附替代依据',
      );
    }
    return x.create('t.fxQuote', 'PENDING', t.w, {
      proof,
      file,
      ...(old ? { ref: old.id, referenceVersion: old.version } : {}),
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
  // The replacement is bound to one exact approved edition. Its interval and scope cannot be edited.
  const old = d.data.ref ? x.get(d.data.ref, 't.fxQuote', ['ACTIVE'], d.data.referenceVersion) : undefined;
  if (old) {
    const prior = meta(old);
    ensure(
      old.version === d.data.referenceVersion &&
        old.anchor === d.anchor &&
        old.company === d.company &&
        operationVisible(x.c, a, old, x.docs) &&
        operationVisible(x.c, creator, old, x.docs) &&
        old.data.file !== d.data.file &&
        (await fxProofs(x.db, x.c, a, [old])).has(old.id) &&
        [
          'unitId',
          'unitVersion',
          'companyZone',
          'ccy',
          'currency',
          'precision',
          'use',
          'from',
          'until',
          'timezone',
          'originalFrom',
          'originalUntil',
        ].every((k) => prior[k] === v[k]),
      '待替代报价已变化或无权访问',
      403,
    );
  }
  // The transaction lock covers every warehouse of this company, including unseen conflicting quotes.
  validateQuote(
    quote(d),
    t
      .by('fxQuote')
      .filter((q) => q.stage === 'ACTIVE' && q.id !== old?.id)
      .map(quote),
  );
  // Keep the original rate, approval and versioned snapshot for previously locked amounts.
  if (old) await x.change(old, 'SUPERSEDED', { receipt: d.id });
  return x.change(d, 'ACTIVE', { reviewer: a.id, signProof: proof });
}
