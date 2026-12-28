import { ensure, field, normalize, type Actor } from './core';
import { operationVisible, type Doc, type Operations } from './operations-store';
import { Business, meta } from './trade-store';
import { registeredTrials, trialEnabled } from './trial-registry';

type Duty = 'groupMatch' | 'groupReview';
const visible = (x: Operations, user: Actor, d: Doc) => operationVisible(x.c, user, d, x.docs);
function relation(x: Operations, d: Doc, who: Actor, duty: Duty) {
  const side = d.kind === 't.signed' ? 'internalCustomer' : 'internalSupplier';
  if (!['t.signed', 't.receipt'].includes(d.kind) || d.stage !== 'POSTED' || !visible(x, who, d)) return;
  const w = x.c.index.get(d.anchor),
    party = x.c.index.get(meta(d).party);
  if (
    !w ||
    !party ||
    w.kind !== 'warehouse' ||
    !x.c.can(who, 'financeView', w) ||
    party.kind !== (side === 'internalCustomer' ? 'customer' : 'supplier')
  )
    return;
  const rows = x.c.items.filter(
    (m) =>
      m.kind === side &&
      m.data.party === party.id &&
      m.data.warehouse === w.id &&
      m.company === d.company &&
      x.c.active(m),
  );
  if (rows.length !== 1) return;
  const r = rows[0],
    peer = x.c.index.get(r.data.peer);
  if (
    peer?.kind === 'company' &&
    peer.id !== r.company &&
    x.c.active(peer) &&
    x.c.can(who, 'read', peer) &&
    [w, party, r].every(
      (item) =>
        item.company === d.company &&
        x.c.active(item) &&
        x.c.can(who, 'read', item) &&
        x.c.can(who, duty, item),
    )
  )
    return r;
}

// A settlement changes the open balance only. Posted concessions and returns
// change the transaction itself, including the part already paid and now refundable.
async function source(x: Operations, d: Doc, cache = new Map<string, Business>()) {
  let t = cache.get(d.anchor);
  if (!t) {
    t = await new Business(x, x.item(d.anchor, 'warehouse', d.company)).init();
    cache.set(d.anchor, t);
  }
  const ar = d.kind === 't.signed',
    v = meta(d);
  const facts = t.facts.filter((f) => f.doc === d.id && (ar ? f.debit === 'AR' : f.credit === 'AP'));
  const f = facts[0];
  ensure(
    facts.length === 1 &&
      f.version === d.version &&
      f.party === v.party &&
      f.debt === d.id &&
      'currency' in f &&
      f.currency === t.currency &&
      f.amount === v.amount &&
      f.day === d.data.day &&
      f.lot === d.data.lot &&
      (ar ? f.credit === 'SALES' : f.debit === 'STOCK') &&
      v.currency === t.currency &&
      v.digits === String(t.digits),
    '原单分录或币种不一致',
  );
  const requests = t.by('adjust', d.id);
  const posted = requests.filter((q) => q.stage === 'POSTED');
  const reductions = (ar ? ['return', 'discount'] : ['purchaseBack']).flatMap((kind) => t.by(kind, d.id));
  const remaining = new Set(posted.map((q) => q.id));
  // Reconcile actual returns to inventory legs. A monetary discount never
  // reduces physical quantity, even when its amount equals a return.
  let returned = 0;
  let physical = true;
  const legs: { doc: string; version: number; lot: string; location: string; status: string; qty: number }[] =
    reductions.length ? await x.db.query(
      'SELECT doc,version,lot,location,status,qty FROM inv_ledger WHERE doc=ANY($1::uuid[])',
      [reductions.map((r) => r.id)],
    ) : [];
  let net = BigInt(f.amount);
  for (const change of reductions) {
    const data = meta(change);
    const request = posted.find((q) => q.id === data.request);
    const rows = t.facts.filter(
      (r) => r.doc === change.id && (ar ? r.debit === 'SALES' : r.credit === 'STOCK'),
    );
    const amount = BigInt(data.amount);
    ensure(
      request &&
        remaining.delete(request.id) &&
        change.stage === 'POSTED' &&
        request.data.referenceVersion === d.version &&
        change.anchor === d.anchor &&
        request.anchor === d.anchor &&
        change.kind === 't.' + meta(request).task &&
        meta(request).amount === data.amount &&
        data.party === v.party &&
        data.currency === t.currency &&
        change.data.lot === d.data.lot &&
        amount > 0n &&
        rows.length > 0 &&
        rows.length <= 2 &&
        new Set(rows.map((r) => r.debt)).size === rows.length &&
        rows.every(
          (r) =>
            BigInt(r.amount) > 0n &&
            r.version === change.version &&
            r.party === v.party &&
            r.lot === d.data.lot &&
            r.day === change.data.day &&
            'currency' in r &&
            r.currency === t.currency &&
            (ar
              ? (r.credit === 'AR' && r.debt === d.id) || (r.credit === 'DUE_OUT' && r.debt === change.id)
              : (r.debit === 'AP' && r.debt === d.id) || (r.debit === 'DUE_IN' && r.debt === change.id)),
        ) &&
        rows.reduce((sum, r) => sum + BigInt(r.amount), 0n) === amount,
      '原单冲减依据或分录不符',
    );
    const quantity = change.data.qty;
    const movement = legs.filter((l) => l.doc === change.id);
    const discount = change.kind === 't.discount';
    physical &&= Number.isSafeInteger(quantity) && request.data.qty === quantity &&
      [request, change].every((row) => row.data.lot === d.data.lot && row.data.sku === d.data.sku &&
        row.data.location === d.data.location) &&
      (discount ? quantity === 0 && !movement.length :
        quantity! > 0 && movement.length === 1 && movement[0].version === change.version &&
        movement[0].lot === d.data.lot && movement[0].location === d.data.location &&
        movement[0].status === (ar ? 'QUARANTINE' : 'AVAILABLE') &&
        Number(movement[0].qty) === (ar ? quantity : -quantity!));
    if (physical) returned += quantity!;
    net -= amount;
  }
  ensure(!remaining.size && net >= 0n, '冲减未完整入账或超过原交易金额');
  const lot = t.lots.find((l) => l.id === f.lot && l.warehouse === d.anchor);
  ensure(
    lot && lot.sku === d.data.sku && lot.origin.unit && Number.isSafeInteger(d.data.qty) && d.data.qty! > 0,
    '原单货物或数量依据不完整',
  );
  physical &&= Number.isSafeInteger(returned) && returned <= d.data.qty!;
  const basis = {
    sourceCode: d.code,
    sourceDay: f.day,
    sourceLine: String(f.line),
    sourceLot: lot.id,
    sourceSku: lot.sku,
    sourceUnit: lot.origin.unit,
    sourceQty: String(d.data.qty),
    returnedQty: String(returned),
    netQty: String(d.data.qty! - returned),
  };
  return { net, physical, pending: requests.some((q) => q.stage === 'PENDING'), t, basis };
}

function consistent(offer: Doc, basis: Record<string, string>) {
  return Object.entries(basis).every(([k, v]) => meta(offer)[k] === v);
}

// Equal amounts or units do not establish cross-company SKU equivalence.
function summary(d: Doc) {
  const { sourceCode, sourceDay, sourceLine, sourceUnit, sourceQty, returnedQty, netQty } = meta(d);
  return { sourceCode, sourceDay, sourceLine, sourceUnit, sourceQty, returnedQty, netQty };
}

function differences(a: Doc, b: Doc) {
  const u = meta(a), v = meta(b);
  return [
    u.sourceDay?.slice(0, 7) !== v.sourceDay?.slice(0, 7) && '跨期',
    u.sourceUnit !== v.sourceUnit ? '单位不同' : u.netQty !== v.netQty && '退货后净数量不同',
  ].filter(Boolean).join('、');
}

function committed(x: Operations, id: string, except?: string) {
  return x.docs
    .filter(
      (p) =>
        p.kind === 't.groupPair' &&
        ['PENDING', 'ACTIVE', 'REVERSING'].includes(p.stage) &&
        p.id !== except &&
        (p.data.ref === id || meta(p).other === id),
    )
    .reduce((sum, p) => sum + BigInt(meta(p).amount), 0n);
}

// Recover an unoccupied declaration only when its maker cannot act on this
// side any more. The offer and its history stay visible under current rights.
async function releasable(x: Operations, offers: Doc[]) {
  const candidates = offers.filter((d) => {
    if (d.stage !== 'ACTIVE' || d.author === x.a.id || committed(x, d.id) || !visible(x, x.a, d))
      return false;
    const original = x.docs.find((o) => o.id === d.data.ref);
    if (!original) return false;
    const rule = relation(x, original, x.a, 'groupReview');
    if (!rule || rule.id !== meta(d).scopeId || String(rule.version) !== meta(d).scopeVersion) return false;
    const maker = x.users.find((u) => u.id === d.author);
    return !maker || !relation(x, original, maker, 'groupMatch');
  });
  if (!candidates.length) return new Set<string>();
  // Inactive users are not in Operations.users. Resolve the original person
  // from the registry to prevent review through a second account.
  const independent: { id: string }[] = await x.db.query(
    'SELECT id FROM r0_users WHERE id=ANY($1::uuid[]) AND person<>$2',
    [candidates.map((d) => d.author), x.a.person],
  );
  const authors = new Set(independent.map((u) => u.id));
  return new Set(candidates.filter((d) => authors.has(d.author)).map((d) => d.id));
}

function checkOffer(x: Operations, offer: Doc, actor: Actor, duty: Duty) {
  const v = meta(offer);
  ensure(visible(x, actor, offer), '双边范围不足', 403);
  const doc = x.get(
    offer.data.ref,
    v.book === 'AR' ? 't.signed' : 't.receipt',
    ['POSTED'],
    offer.data.referenceVersion,
  );
  const rule = relation(x, doc, actor, duty);
  ensure(
    rule &&
      rule.id === v.scopeId &&
      String(rule.version) === v.scopeVersion &&
      rule.data.peer === v.peer &&
      meta(doc).party === v.party &&
      meta(doc).currency === v.currency &&
      meta(doc).digits === v.digits,
    '申报关系已变化或授权不足',
    403,
  );
  return doc;
}

function opposite(a: Doc, b: Doc) {
  const u = meta(a),
    v = meta(b);
  return (
    a.company !== b.company &&
    u.book === 'AR' &&
    v.book === 'AP' &&
    u.peer === b.company &&
    v.peer === a.company &&
    u.internal === v.internal &&
    u.currency === v.currency &&
    u.digits === v.digits
  );
}
const base = (d: Doc) => ({ id: d.id, version: d.version, code: d.code, kind: d.kind, stage: d.stage });

export async function groupBoard(x: Operations) {
  ensure((await registeredTrials(x.db)).includes('33'), '未登记内部往来', 403);
  const w = x.item(x.b.warehouse, 'warehouse');
  x.right(w, 'financeView');
  ensure(x.c.can(x.a, 'groupMatch', w) || x.c.can(x.a, 'groupReview', w), '无内部往来权限', 403);
  const enabled = await trialEnabled(x.db, '33');
  const docs = x.docs.filter((d) => ['t.groupPair', 't.groupOffer'].includes(d.kind) && visible(x, x.a, d));
  const rows = [];
  const cache = new Map<string, Business>();
  if (enabled)
    for (const d of x.docs.filter(
      (d) => d.anchor === w.id && d.company === w.company && ['t.signed', 't.receipt'].includes(d.kind),
    )) {
      const rule = relation(x, d, x.a, 'groupMatch');
      if (
        !rule ||
        x.docs.some((q) => q.kind === 't.groupOffer' && q.stage === 'ACTIVE' && q.data.ref === d.id)
      )
        continue;
      const { net, pending, physical } = await source(x, d, cache);
      if (net > 0n && !pending && physical)
        rows.push({
          ...base(d),
          peer: x.c.index.get(rule.data.peer)!.data.name,
          party: x.c.index.get(rule.data.party)!.data.name,
          scopeId: rule.id,
          scopeVersion: rule.version,
          amount: String(net),
          currency: meta(d).currency,
          digits: +meta(d).digits,
        });
    }
  const local = docs.filter((d) => d.kind === 't.groupOffer' && d.anchor === w.id);
  const retire = enabled ? await releasable(x, local) : new Set<string>();
  const offers = docs.filter((d) => d.kind === 't.groupOffer' && d.stage === 'ACTIVE');
  const pairs = docs.filter(
    (d) => d.kind === 't.groupPair' && (d.anchor === w.id || local.some((o) => o.id === meta(d).other)),
  );
  const waiting = pairs.filter((d) => d.stage === 'REVERSING' && d.anchor === w.id);
  // A disabled account is absent from x.users. Identity separation still
  // applies to the reviewer, even when only a return is permissible.
  const independent: { id: string }[] = waiting.length
    ? await x.db.query('SELECT id FROM r0_users WHERE id=ANY($1::uuid[]) AND person<>$2', [
        waiting.map((d) => d.data.signer),
        x.a.person,
      ])
    : [];
  const reviewable = new Set(independent.map((r) => r.id));
  const reversal = (d: Doc) => {
    const signer = x.users.find((u) => u.id === d.data.signer);
    const allowed = (actor: Actor, duty: Duty) =>
      [d.data.ref, meta(d).other].every((key) => {
        const offer = offers.find((o) => o.id === key);
        const original = offer && x.docs.find((o) => o.id === offer.data.ref);
        const rule = original && relation(x, original, actor, duty);
        return !!(offer && rule && rule.id === meta(offer).scopeId && String(rule.version) === meta(offer).scopeVersion);
      });
    const canRejectReverse = !!(
      enabled && d.stage === 'REVERSING' && d.anchor === w.id && d.data.signer &&
      reviewable.has(d.data.signer) && allowed(x.a, 'groupReview')
    );
    return {
      canRejectReverse,
      canConfirmReverse: !!(canRejectReverse && signer && allowed(signer, 'groupMatch')),
      returnedReverse: d.stage === 'ACTIVE' && !!d.data.returnReason,
    };
  };
  const capacities = new Map<string, { amount: string; hold: string }>();
  for (const offer of offers) {
    const original = x.get(offer.data.ref, meta(offer).book === 'AR' ? 't.signed' : 't.receipt', ['POSTED']);
    const { net, pending, basis, physical } = await source(x, original, cache);
    const used = committed(x, offer.id);
    const declared = BigInt(meta(offer).amount);
    ensure(declared >= used && declared >= net, '原单基础或配对合计不符');
    const hold = !physical || offer.data.referenceVersion !== original.version ? 'SOURCE_CHANGED'
      : net !== declared ? 'CHANGED' : !consistent(offer, basis) ? 'SOURCE_CHANGED' : pending ? 'PENDING' : '';
    capacities.set(offer.id, { amount: hold ? '0' : String(net - used), hold });
  }
  // A pair is only visible when both underlying offers pass operationVisible.
  const offerIndex = new Map(docs.filter((d) => d.kind === 't.groupOffer').map((d) => [d.id, d]));
  const details = [];
  for (const d of offers.filter((q) => q.anchor === w.id)) {
    const links = [];
    for (const other of offers.filter((o) => opposite(d, o) || opposite(o, d))) {
      const { amount } = capacities.get(other.id)!;
      if (!capacities.get(d.id)!.hold && BigInt(amount) > 0n && x.c.can(x.a, 'groupMatch', x.c.index.get(other.anchor)!))
        links.push({ ...base(other), amount, ...summary(other), differences: differences(d, other) });
    }
    details.push({
      ...base(d),
      internal: meta(d).internal,
      book: meta(d).book,
      currency: meta(d).currency,
      digits: +meta(d).digits,
      ...summary(d),
      ...capacities.get(d.id)!,
      links,
      own: d.author === x.a.id,
      used: committed(x, d.id) > 0n,
      canRetire: retire.has(d.id),
    });
  }
  return {
    enabled,
    rows,
    offers: details,
    retired: local
      .filter((d) => d.stage === 'VOID')
      .map((d) => ({ ...base(d), internal: meta(d).internal, independent: !!d.data.reviewer })),
    pairs: pairs.map((d) => ({
      ...base(d),
      own: x.a.id === d.author,
      origin: d.anchor === w.id,
      hold: ['PENDING', 'ACTIVE', 'REVERSING'].includes(d.stage)
        ? capacities.get(d.data.ref!)?.hold || capacities.get(meta(d).other)?.hold || ''
        : '',
      ...reversal(d),
      internal: meta(d).internal,
      amount: meta(d).amount,
      digits: +meta(d).digits,
      currency: meta(d).currency,
      differences: differences(offerIndex.get(d.data.ref!)!, offerIndex.get(meta(d).other)!),
      sale: offerIndex.get(d.data.ref!)!.code,
      buy: offerIndex.get(meta(d).other)!.code,
      saleBasis: summary(offerIndex.get(d.data.ref!)!),
      buyBasis: summary(offerIndex.get(meta(d).other)!),
    })),
  };
}

export async function group(x: Operations) {
  ensure(await trialEnabled(x.db, '33'), '内部往来未启用', 403);
  const { b, a } = x,
    proof = field(b.proof, '办理依据'),
    w = x.item(b.warehouse, 'warehouse');
  const task = field(b.task, '内部往来动作');
  if (task === 'declare') {
    const d = x.current(b.book === 'AR' ? 't.signed' : 't.receipt', 'POSTED');
    const rule = relation(x, d, a, 'groupMatch');
    ensure(
      rule &&
        rule.id === b.scopeId &&
        rule.version === b.scopeVersion &&
        d.anchor === w.id &&
        b.book === (d.kind === 't.signed' ? 'AR' : 'AP'),
      '申报范围或版本不一致',
      403,
    );
    ensure(
      !x.docs.some((p) => p.kind === 't.groupOffer' && p.stage === 'ACTIVE' && p.data.ref === d.id),
      '原单已申报',
    );
    const { net, pending, t, basis, physical } = await source(x, d);
    ensure(physical, '原单行与退货数量或库存记录不符');
    ensure(!pending, '原单存在待复核冲减');
    ensure(net > 0n && b.amount === String(net), '原单金额已变化');
    const internal = normalize(field(b.internal, '内部对账编号', 64));
    ensure(/^[a-z0-9][a-z0-9._-]{0,63}$/.test(internal), '内部对账编号无效');
    return x.create('t.groupOffer', 'ACTIVE', w, {
      ref: d.id,
      referenceVersion: d.version,
      proof,
      trade: {
        module: '33',
        ...basis,
        scopeId: rule.id,
        scopeVersion: String(rule.version),
        book: d.kind === 't.signed' ? 'AR' : 'AP',
        internal,
        party: rule.data.party,
        peer: rule.data.peer,
        currency: t.currency,
        digits: String(t.digits),
        amount: String(net),
      },
    });
  }
  if (task === 'retireOffer') {
    const d = x.current('t.groupOffer', 'ACTIVE');
    ensure(
      d.anchor === w.id && (await releasable(x, [d])).has(d.id),
      '申报仍有经办、已被占用或无代退权限',
      403,
    );
    return x.change(d, 'VOID', { reviewer: a.id, reason: proof });
  }
  if (task === 'withdraw') {
    const d = x.current('t.groupOffer', 'ACTIVE');
    ensure(
      d.anchor === w.id && d.author === a.id && visible(x, a, d) && !committed(x, d.id),
      '申报已占用或未授权',
      403,
    );
    return x.change(d, 'VOID', { reason: proof });
  }
  const match = task === 'match',
    reverse = task === 'reverse',
    cancel = task === 'reject',
    reviewReverse = task === 'rejectReverse' || task === 'confirmReverse';
  ensure(match || reverse || cancel || task === 'approve' || reviewReverse, '内部往来动作无效');
  const p = match
    ? undefined
    : x.current('t.groupPair', reverse ? 'ACTIVE' : reviewReverse ? 'REVERSING' : 'PENDING');
  if (p) ensure(p.anchor === w.id && visible(x, a, p), '无双边授权', 403);
  const left = p
    ? x.get(p.data.ref, 't.groupOffer', ['ACTIVE'], p.data.referenceVersion)
    : x.current('t.groupOffer', 'ACTIVE');
  const right = x.get(
    p ? meta(p).other : b.other,
    't.groupOffer',
    ['ACTIVE'],
    p ? Number(meta(p).otherVersion) : b.otherVersion,
  );
  ensure(
    left.anchor === w.id && opposite(left, right) && (p || b.otherVersion === right.version),
    '双边申报不匹配',
  );
  const role = match || reverse ? 'groupMatch' : 'groupReview';
  if (cancel && p) {
    // Reject can release a hold after its author leaves. It never applies an offset.
    x.right(w, 'groupReview');
    const [maker] = await x.db.query('SELECT person FROM r0_users WHERE id=$1', [p.author]);
    ensure(maker && maker.person !== a.person, '须独立复核', 403);
    for (const offer of [left, right]) {
      const original = x.get(offer.data.ref, meta(offer).book === 'AR' ? 't.signed' : 't.receipt', [
        'POSTED',
      ]);
      ensure(relation(x, original, a, 'groupReview'), '无双边复核授权', 403);
    }
    return x.change(p, 'VOID', { reviewer: a.id, reason: proof });
  }
  const amount = p ? BigInt(meta(p).amount) : new Business(x, w).amount(b.amount);
  ensure(amount > 0n, '金额须为正');
  for (const d of [left, right]) {
    const src = checkOffer(x, d, a, role);
    if (!reverse && !reviewReverse) {
      checkOffer(x, d, x.user(d.author), 'groupMatch');
      if (p) checkOffer(x, d, x.user(p.author), 'groupMatch');
      const { net, pending, basis, physical } = await source(x, src);
      ensure(!pending && net === BigInt(meta(d).amount), '原单冲减待核或已入账，请核对申报');
      ensure(physical && consistent(d, basis), '原单行、日期或货物依据已变化，请重新申报');
      const used = committed(x, d.id, p?.id);
      ensure(used + amount <= net, '金额超过双边可配余额');
    } else if (p && task === 'confirmReverse') checkOffer(x, d, x.user(p.data.signer), 'groupMatch');
  }
  const v = meta(left);
  if (!p) {
    x.independent(left.author, right.author, a.id);
    return x.create('t.groupPair', 'PENDING', w, {
      ref: left.id,
      referenceVersion: left.version,
      proof,
      trade: {
        module: '33',
        internal: v.internal,
        other: right.id,
        otherVersion: String(right.version),
        amount: String(amount),
        currency: v.currency,
        digits: v.digits,
      },
    });
  }
  if (reverse)
    return x.change(p, 'REVERSING', { reason: proof, signer: a.id, returnReason: '', reversalReviewer: '' });
  if (task === 'rejectReverse') {
    // Returning the request preserves both commitments. Only confirmation can
    // release an amount, and still requires the signer's current authority.
    const [maker] = await x.db.query('SELECT person FROM r0_users WHERE id=$1', [p.data.signer]);
    ensure(maker?.person && maker.person !== a.person, '须独立复核撤销申请', 403);
    return x.change(p, 'ACTIVE', { reversalReviewer: a.id, returnReason: proof });
  }
  if (task === 'confirmReverse') {
    x.independent(a.id, p.data.signer);
    return x.change(p, 'REVERSED', { reversalReviewer: a.id, correction: proof });
  }
  x.independent(left.author, right.author, p.author, a.id);
  return x.change(p, 'ACTIVE', { reviewer: a.id, signProof: proof });
}
