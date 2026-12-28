const assert = require('node:assert/strict');
const { randomUUID: id } = require('node:crypto');
const { configureTrial } = require('../../apps/api/dist/r0/trials');

// Two legal entities and real D2 acceptance / D3 signature. No synthetic journal entries.
exports.checkGroup = async (ctx, f) => {
  const { db, seed, member, op, call, peer, warehouse, company, day, proof, ref, customer, signed } = f;
  const { install } = require('../../apps/api/dist/r0/install');
  assert.equal(await install(ctx.args, true, true, true, true), 'UPGRADED');
  const foreign = await seed(
    'company',
    { currency: 'CNY', digits: '2', timezone: 'Asia/Vientiane', cutoff: '21:00' },
    'ROOT',
  );
  const add = (kind, data) => seed(kind, data, foreign);
  const station = await add('station', { timezone: 'Asia/Vientiane', cutoff: '21:00' });
  const hub = await add('warehouse', { station, purpose: '原料' });
  const loc = async (purpose) => add('location', { zone: await add('zone', { purpose, warehouse: hub }) });
  const raw = await loc('原料');
  const buyer = await member('group-buyer', 'stock,post,receive,buy,attachment', foreign);
  const qc = await member('group-qc', 'confirm,sign,release,buy,inspect,attachment', foreign);
  const accept = await member('group-accept', 'accept,post', foreign);
  const sharp = require('../../apps/api/node_modules/sharp');
  const content = (
    await sharp({ create: { width: 3, height: 3, channels: 3, background: 'blue' } })
      .png()
      .toBuffer()
  ).toString('base64');
  const upload = async (u, anchor = hub) =>
    (await call(u, 'upload', { key: id(), anchor, company: foreign, content })).id;
  const location = await loc('待检');
  const opening = await op(buyer, 'opening', {
    qty: 0,
    location,
    proof,
    file: await upload(buyer, location),
  });
  await op(qc, 'approveOpening', ref(opening), peer);
  const material = await add('material', {
    type: '饲料',
    unit: 'kg',
    expiry: '90',
    ratio: '10',
    purchaseUnit: '包',
  });
  const sku = await add('sku', { use: '采购及生产领用', material });
  const party = await add('supplier', { term: '30', currency: 'CNY', bank: 'fixture-ref' });
  const act = (u, task, data) => op(u, 'trade', { task, warehouse: hub, proof, ...data });
  const request = await act(buyer, 'request', { project: await add('project', {}), sku, quantity: '10' });
  const approved = await act(qc, 'approveRequest', ref(request));
  const order = await act(buyer, 'order', {
    ...ref(approved),
    party,
    kg: '100',
    price: '0.06',
    tax: '0',
    freight: '0',
    gross: '6',
    file: await upload(buyer),
  });
  const confirmed = await act(qc, 'approveOrder', ref(order));
  async function receive(kg, external) {
    const arrival = await act(buyer, 'arrival', {
      ...ref(confirmed),
      kg,
      external,
      production: day,
      location: raw,
    });
    const inspected = await act(qc, 'inspectBuy', { ...ref(arrival), kg, file: await upload(qc) });
    return act(accept, 'accept', ref(inspected));
  }
  const purchase = await receive('99.70', 'R33-AP');
  const extra = await receive('0.30', 'R33-AP-2');
  const rights = async (u, org, target = '*') => {
    const [{ data }] = await db.query('SELECT data FROM r0_records WHERE id=$1', [u.grant]);
    return seed('grant', { ...data, target }, org);
  };
  const role = 'financeView,groupMatch';
  const seller = await member('ar-author', role),
    supplier = await member('ap-author', role, foreign);
  const clerk = await member('group-author', role),
    reviewer = await member('group-reviewer', 'financeView,groupReview');
  const single = await member('single-group', role);
  await rights(seller, foreign, 'company');
  await rights(supplier, company, 'company');
  const other = await rights(clerk, foreign);
  const otherReview = await rights(reviewer, foreign);
  const alias = await member('group-alias', 'financeView,groupReview');
  await rights(alias, foreign);
  await db.query('UPDATE r0_users SET person=$1 WHERE id=$2', [clerk.person, alias.id]);
  alias.person = clerk.person;
  const saleRule = await seed('internalCustomer', { party: customer, peer: foreign, warehouse });
  const buyRule = await add('internalSupplier', { party, peer: company, warehouse: hub });
  const read = (a, w = warehouse) => call(a, 'groupBoard', { warehouse: w });
  const run = (a, task, data = {}, ds) => op(a, 'group', { warehouse, task, proof, ...data }, ds);
  const declare = (book, d, scopeId, w) => ({
    book,
    ...ref(d),
    scopeId,
    scopeVersion: 1,
    warehouse: w,
    amount: '600',
    internal: 'IC-33',
  });
  const ar = declare('AR', signed, saleRule, warehouse),
    ap = { ...declare('AP', purchase, buyRule, hub), amount: '598' };
  await assert.rejects(run(seller, 'declare', ar), /启用/);
  await configureTrial(ctx.args, '33', true);
  assert.equal((await read(seller)).rows.find((r) => r.id === signed.id).amount, '600');
  assert.equal((await read(single)).rows.length, 0);
  await assert.rejects(run(single, 'declare', ar), /范围/);
  await assert.rejects(run(seller, 'declare', { ...ar, scopeId: buyRule }), /范围/);
  await assert.rejects(run(seller, 'declare', { ...ar, amount: '599' }), /金额/);
  const fingerprint = async () =>
    db.query(`SELECT (SELECT md5(string_agg(j::text,',' ORDER BY doc,version,line))
    FROM r2_journal j) journal, (SELECT md5(string_agg(l::text,',' ORDER BY seq)) FROM inv_ledger l) stock`);
  const before = await fingerprint();
  const left = await run(seller, 'declare', ar);
  await assert.rejects(run(seller, 'declare', ar), /已申报/);
  // This disposable fixture seeds its companies directly. Record the first
  // one as the real installation workflow does before testing a catalog edit.
  await db.query('UPDATE r0_installation SET first_company=$1 WHERE first_company IS NULL', [company]);
  const admin = await member('group-catalog', 'edit,submit', foreign);
  await rights(admin, company, 'company');
  const [binding] = await db.query('SELECT id,kind,company,version,data FROM r0_records WHERE id=$1', [
    buyRule,
  ]);
  const update = (state) => call(admin, 'preflight', { entries: [{ ...binding, state }], reason: proof });
  const wrong = await run(supplier, 'declare', { ...ap, internal: 'OTHER-33' });
  await assert.rejects(update('DISABLED'), /有效申报/);
  await assert.rejects(update('ACTIVE'), /有效申报/);
  const link = (q, amount) => ({ ...ref(left), other: q.id, otherVersion: q.version, amount });
  await assert.rejects(run(clerk, 'match', link(wrong, '6')), /不匹配/);
  const retire = { ...ref(wrong), warehouse: hub };
  await assert.rejects(run(reviewer, 'retireOffer', retire), /代退/);
  const blockAuthor = (on) =>
    db.query('UPDATE r0_users SET status=$1 WHERE id=$2', [on ? 'DISABLED' : 'ACTIVE', supplier.id]);
  await blockAuthor(true);
  const retired = async () => (await read(reviewer, hub)).offers.find((o) => o.id === wrong.id)?.canRetire;
  assert.equal(await retired(), true);
  await assert.rejects(run(clerk, 'retireOffer', retire), /代退/);
  await assert.rejects(run(reviewer, 'retireOffer', { ...retire, warehouse }), /代退/);
  await assert.rejects(run(reviewer, 'retireOffer', { ...retire, proof: ' ' }), /依据/);
  await db.query('UPDATE r0_users SET person=$1 WHERE id=$2', [supplier.person, alias.id]);
  alias.person = supplier.person;
  assert.equal((await read(alias, hub)).offers[0].canRetire, false);
  await assert.rejects(run(alias, 'retireOffer', retire), /代退/);
  await db.query('UPDATE r0_users SET person=$1 WHERE id=$2', [clerk.person, alias.id]);
  alias.person = clerk.person;
  await blockAuthor(false);
  assert.equal(await retired(), false);
  await assert.rejects(run(reviewer, 'retireOffer', retire), /代退/);
  await blockAuthor(true);
  const race = await Promise.allSettled([
    run(reviewer, 'retireOffer', retire),
    run(reviewer, 'retireOffer', retire, peer),
  ]);
  assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1);
  assert.deepEqual(
    await db.query(
      "SELECT author,stage,data->>'reviewer' reviewer,data->>'reason' reason FROM r1_documents WHERE id=$1",
      [wrong.id],
    ),
    [{ author: supplier.id, stage: 'VOID', reviewer: reviewer.id, reason: proof }],
  );
  await blockAuthor(false);
  assert.equal((await read(reviewer, hub)).retired.find((o) => o.id === wrong.id).independent, true);
  assert.equal(
    (await read(clerk, hub)).rows.some((o) => o.id === purchase.id),
    true,
  );
  await update('DISABLED');
  const right = await run(supplier, 'declare', { ...ap, internal: 'ＩＣ-33' });
  assert.equal((await read(seller)).offers[0].links.length, 0);
  assert.equal((await read(clerk)).offers[0].links.length, 1);
  await assert.rejects(run(seller, 'match', link(right, '6')), /范围|权限|授权/);
  const checkAP = async (stage, source) => {
    assert.equal((await read(clerk, hub)).pairs.find((q) => q.id === source.id)?.stage, stage);
    if (['PENDING', 'ACTIVE', 'REVERSING'].includes(stage)) {
      await blockAuthor(true);
      await assert.rejects(run(reviewer, 'retireOffer', { ...ref(right), warehouse: hub }), /代退/);
      await blockAuthor(false);
    }
    assert.equal((await read(supplier, hub)).pairs.length, 0);
  };
  assert.equal((await read(clerk, hub)).offers[0].links.length, 1);
  const match = link(right, '5.98');
  const declaration = async () => (await read(clerk)).offers.find((q) => q.id === left.id);
  const evidence = await declaration();
  assert.equal(evidence.sourceUnit, '枚');
  assert.equal(evidence.sourceQty, '3');
  assert.equal(evidence.links[0].sourceUnit, 'g');
  assert.match(evidence.links[0].differences, /单位不同/);
  assert.equal(evidence.links[0].sourceLot, undefined);
  const perturb = async (act) => {
    const change = (by) => db.query(
      "UPDATE r1_documents SET data=jsonb_set(data,'{qty}',to_jsonb((data->>'qty')::int+$2::int)) WHERE id=$1",
      [signed.id, by],
    );
    await change(1);
    try {
      const held = await declaration();
      assert.equal(held.hold, 'SOURCE_CHANGED');
      assert.equal(held.amount, '0');
      assert.deepEqual(held.links, []);
      await assert.rejects(act(), /原单行/);
    } finally {
      await change(-1);
    }
  };
  await perturb(() => run(clerk, 'match', match));
  const both = await Promise.allSettled([run(clerk, 'match', match), run(clerk, 'match', match, peer)]);
  assert.equal(both.filter((r) => r.status === 'fulfilled').length, 1);
  const first = both.find((r) => r.status === 'fulfilled').value;
  await checkAP('PENDING', first);
  await perturb(() => run(reviewer, 'approve', ref(first)));
  // A pre-upgrade offer has no net quantity. Keep the pair on hold until
  // the commitment can be released and both parties can inspect the basis.
  const [saved] = await db.query("SELECT data FROM r1_documents WHERE id=$1",[left.id]);
  await db.query("UPDATE r1_documents SET data=data #- '{trade,returnedQty}' #- '{trade,netQty}' WHERE id=$1",[left.id]);
  try {
    assert.equal((await declaration()).hold, 'SOURCE_CHANGED');
    assert.equal((await read(reviewer)).pairs.find((p) => p.id === first.id).hold, 'SOURCE_CHANGED');
    await assert.rejects(run(reviewer, 'approve', ref(first)), /原单行/);
  } finally {
    await db.query("UPDATE r1_documents SET data=$2 WHERE id=$1",[left.id,saved.data]);
  }
  const pair = (await read(reviewer)).pairs.find((q) => q.id === first.id);
  assert.match(pair.differences, /单位不同/);
  assert.equal(pair.saleBasis.netQty, '3');
  assert.equal(pair.buyBasis.netQty, '99700');
  for (const basis of [pair.saleBasis, pair.buyBasis]) {
    assert.equal(basis.sourceSku, undefined);
    assert.equal(basis.sourceLot, undefined);
  }
  assert.equal(pair.stage, 'PENDING');
  console.log('R33_BASIS=PASS units=distinct changed=held match=denied approve=denied');
  await assert.rejects(run(alias, 'approve', ref(first)), /不同自然人/);
  await assert.rejects(run(alias, 'reject', ref(first)), /独立/);
  await assert.rejects(run(seller, 'withdraw', ref(left)), /占用/);
  const freeze = (grant, on) =>
    db.query('UPDATE r0_records SET state=$1 WHERE id=$2', [on ? 'FROZEN' : 'ACTIVE', grant]);
  for (const grant of [other, seller.grant, supplier.grant, otherReview]) {
    await freeze(grant, true);
    await assert.rejects(run(reviewer, 'approve', ref(first)), /范围|授权|权限|无效/);
    if (grant === other) assert.equal((await read(clerk)).pairs.length, 0);
    await freeze(grant, false);
  }
  const version = (change) =>
    db.query('UPDATE r0_records SET version=version+$1 WHERE id=$2', [change, buyRule]);
  await version(1);
  await assert.rejects(run(reviewer, 'approve', ref(first)), /关系/);
  await version(-1);
  const approveKey = { ...ref(first), key: id() };
  const active = await run(reviewer, 'approve', approveKey);
  await checkAP('ACTIVE', first);
  assert.equal((await run(reviewer, 'approve', approveKey, peer)).id, active.id);
  await assert.rejects(run(clerk, 'match', link(right, '0.03')), /余额/);
  assert.equal((await read(clerk)).offers[0].amount, '2');
  await assert.rejects(run(clerk, 'match', link(right, '0.02')), /余额/);
  const remainder = await run(supplier, 'declare', { ...ap, ...ref(extra), amount: '2' });
  const tail = await run(clerk, 'match', link(remainder, '0.02'));
  await run(reviewer, 'approve', ref(tail));
  assert.equal((await read(clerk)).offers[0].amount, '0');
  const undo = await run(clerk, 'reverse', ref(active));
  assert.equal((await read(clerk)).offers[0].amount, '0');
  await checkAP('REVERSING', first);
  const reversalRow = async (who) => (await read(who)).pairs.find((p) => p.id === active.id);
  const disable = (on) => db.query('UPDATE r0_users SET status=$1 WHERE id=$2', [
    on ? 'DISABLED' : 'ACTIVE', clerk.id,
  ]);
  await disable(true);
  await assert.rejects(run(reviewer, 'confirmReverse', ref(undo)));
  await assert.rejects(run(alias, 'rejectReverse', ref(undo)), /独立/);
  await assert.rejects(run(reviewer, 'rejectReverse', { ...ref(undo), proof: ' ' }), /依据/);
  await freeze(otherReview, true);
  await assert.rejects(run(reviewer, 'rejectReverse', ref(undo)), /范围|权限|授权/);
  await freeze(otherReview, false);
  await version(1);
  await assert.rejects(run(reviewer, 'rejectReverse', ref(undo)), /关系/);
  await version(-1);
  assert.equal((await reversalRow(alias)).canRejectReverse, false);
  assert.equal((await reversalRow(reviewer)).canConfirmReverse, false);
  assert.equal((await reversalRow(reviewer)).canRejectReverse, true);
  const backKey = { ...ref(undo), key: id(), proof: '离岗退回，请重新申请' };
  const returned = await run(reviewer, 'rejectReverse', backKey);
  assert.equal((await run(reviewer, 'rejectReverse', backKey, peer)).version, returned.version);
  await freeze(otherReview, true);
  await assert.rejects(run(reviewer, 'rejectReverse', backKey, peer));
  await freeze(otherReview, false);
  assert.equal((await reversalRow(reviewer)).returnedReverse, true);
  await assert.rejects(run(reviewer, 'rejectReverse', ref(undo)));
  await disable(false);
  assert.equal((await read(clerk)).offers[0].amount, '0');
  const again = await run(clerk, 'reverse', ref(returned));
  await freeze(other, true);
  await assert.rejects(run(reviewer, 'confirmReverse', ref(again)), /范围|授权|权限/);
  assert.equal((await reversalRow(reviewer)).canConfirmReverse, false);
  const returns = await Promise.allSettled([
    run(reviewer, 'rejectReverse', ref(again)),
    run(reviewer, 'rejectReverse', ref(again), peer),
  ]);
  assert.equal(returns.filter((p) => p.status === 'fulfilled').length, 1);
  await freeze(other, false);
  await checkAP('ACTIVE', first);
  const finalRequest = await run(clerk, 'reverse', ref(returns.find((p) => p.status === 'fulfilled').value));
  await assert.rejects(run(reviewer, 'confirmReverse', ref(undo)));
  assert.equal((await reversalRow(reviewer)).canConfirmReverse, true);
  assert.equal((await reversalRow(reviewer)).returnedReverse, false);
  await run(reviewer, 'confirmReverse', ref(finalRequest));
  const history = await db.query(
    "SELECT actor,snapshot->'data'->>'returnReason' AS note FROM r1_steps WHERE doc=$1 AND version=$2",
    [active.id, returned.version],
  );
  assert.deepEqual(history, [{ actor: reviewer.id, note: backKey.proof }]);
  console.log('R33_REVERSE_RETURN=PASS disabled=held lost-grant=held alias=denied race=one retry=once reapply=approved');
  await checkAP('REVERSED', first);
  assert.equal((await read(clerk)).offers[0].amount, '598');
  const rejected = await run(clerk, 'match', match);
  await freeze(other, true);
  await run(reviewer, 'reject', ref(rejected));
  await freeze(other, false);
  assert.equal((await read(clerk)).offers[0].amount, '598');
  if (process.argv.includes('--group-browser')) {
    await freeze(supplier.grant, true);
    await assert.rejects(run(clerk, 'match', match), /范围|授权|权限|无效/);
    await freeze(otherReview, true);
    await assert.rejects(
      run(reviewer, 'retireOffer', { ...ref(right), warehouse: hub }),
      /范围|授权|权限|无效|代退/,
    );
    await freeze(otherReview, false);
    await require('./group-browser.cjs').verify(ctx, f, foreign, warehouse, hub, async () => {
      await freeze(supplier.grant, false);
      await checkAP('REVERSED', first);
      await checkAP('VOID', rejected);
      const otherMaker = await member('ap-next', role, foreign);
      await rights(otherMaker, company, 'company');
      await run(otherMaker, 'declare', ap);
    });
  }
  console.log(
    'R33_RETIRED=PASS scope-change=guarded disabled=held alias=denied occupied=denied reactivated=blocked race=one reissued=1',
  );
  assert.deepEqual(await fingerprint(), before);
  // Adjustment requests must not interfere with settlement. Net matching changes
  // only after an approved return or allowance, then requires a fresh declaration.
  if (!process.argv.includes('--group-browser')) {
    const treasury = await member('group-sales-approval', 'treasury,post');
    const accounts = await require('./settlement-check.cjs').officers(f, '0');
    const received = await accounts.pay(signed, '1', 'group-collection');
    const view = async () => (await read(clerk)).offers.find((o) => o.id === left.id);
    assert.equal((await view()).amount, '598');
    const reversal = await f.act(accounts.prepare, 'reverseApply', ref(received));
    await f.act(accounts.check, 'reversePayment', {
      ...ref(reversal),
      file: await f.upload(accounts.check, accounts.account),
      external: 'group-reverse',
    });
    assert.equal((await view()).amount, '598');
    // Settle enough to split a subsequent return between open AR and a refund.
    await accounts.pay(signed, '5.50', 'group-partial-collection');
    assert.equal((await view()).amount, '598');
    const request = await run(clerk, 'match', match);
    const discount = async (external) =>
      f.act(f.selling, 'discount', {
        ...ref(signed),
        amount: '1',
        external,
        file: await f.upload(f.selling, warehouse),
      });
    const hold = await discount('group-discount-reject');
    assert.equal((await view()).hold, 'PENDING');
    await assert.rejects(run(reviewer, 'approve', ref(request)), /冲减/);
    await f.act(treasury, 'rejectAdjustment', ref(hold));
    assert.equal((await view()).hold, '');
    const fullReturn = process.argv.includes('--group-return');
    const change = fullReturn
      ? await f.act(f.selling, 'return', {
          ...ref(signed),
          qty: 3,
          external: 'group-return',
          file: await f.upload(f.selling, warehouse),
        })
      : await discount('group-discount');
    const creditNote = await f.act(treasury, 'approveReturn', ref(change));
    const liability = await db.query(
      "SELECT debt,amount::text FROM r2_journal WHERE doc=$1 AND credit='DUE_OUT'",
      [creditNote.id],
    );
    assert.deepEqual(liability, [{ debt: creditNote.id, amount: fullReturn ? '550' : '50' }]);
    const changed = await fingerprint();
    assert.equal((await view()).hold, 'CHANGED');
    assert.equal((await view()).amount, '0');
    for (const side of [warehouse, hub]) {
      const affected = (await read(clerk, side)).pairs.filter((p) => [tail.id, request.id].includes(p.id));
      assert.equal(affected.length, 2);
      assert.ok(affected.every((p) => p.hold === 'CHANGED'));
    }
    await assert.rejects(run(reviewer, 'approve', ref(request)), /冲减/);
    await run(reviewer, 'reject', ref(request));
    const activeTail = (await read(clerk)).pairs.find((p) => p.id === tail.id);
    const remove = await run(clerk, 'reverse', ref(activeTail));
    await run(reviewer, 'confirmReverse', ref(remove));
    await assert.rejects(run(clerk, 'match', link(right, '1')), /冲减/);
    await run(seller, 'withdraw', ref(left));
    await assert.rejects(run(seller, 'declare', ar), /金额/);
    const line = (await read(seller)).rows.find((row) => row.id === signed.id);
    if (fullReturn) assert.equal(line, undefined);
    else assert.equal(line.amount, '500');
    const netSale = !fullReturn && (await run(seller, 'declare', { ...ar, amount: '500' }));
    assert.deepEqual(await fingerprint(), changed);
    const buyerCheck = await member('group-purchase-approval', 'treasury,post', foreign);
    const payments = await require('./settlement-check.cjs').officers(
      {
        act,
        seed: add,
        member: (login, duties) => member('ap-' + login, duties, foreign),
        ref,
        warehouse: hub,
        upload,
      },
      '10',
    );
    await payments.pay(purchase, '5.96', 'group-paid');
    assert.equal((await read(supplier, hub)).offers.find((o) => o.id === right.id).amount, '598');
    const credit = await act(buyer, 'purchaseBack', {
      ...ref(purchase),
      kg: '1',
      external: 'group-purchase-back',
      file: await upload(buyer),
    });
    const apLine = async () => (await read(supplier, hub)).offers.find((o) => o.id === right.id);
    assert.equal((await apLine()).hold, 'PENDING');
    const returned = await act(buyerCheck, 'approvePurchaseBack', ref(credit));
    assert.deepEqual(
      await db.query("SELECT debt,amount::text FROM r2_journal WHERE doc=$1 AND debit='DUE_IN'", [
        returned.id,
      ]),
      [{ debt: returned.id, amount: '4' }],
    );
    assert.equal((await apLine()).hold, 'CHANGED');
    const adjusted = await fingerprint();
    await run(supplier, 'withdraw', { ...ref(right), warehouse: hub });
    await checkAP('REVERSED', first);
    await checkAP('VOID', rejected);
    const netPurchase = await run(supplier, 'declare', { ...ap, amount: '592' });
    const revised = async () => (await read(supplier, hub)).offers.find((o) => o.id === netPurchase.id);
    const apNet = await revised();
    assert.equal(apNet.sourceQty, '99700');
    assert.equal(apNet.returnedQty, '1000');
    assert.equal(apNet.netQty, '98700');
    if (netSale) {
      const arNet = (await read(clerk)).offers.find((o) => o.id === netSale.id);
      assert.equal(arNet.returnedQty, '0');
      assert.equal(arNet.netQty, '3');
      assert.equal(arNet.links.find((o) => o.id === netPurchase.id).netQty, '98700');
      const reissued = await run(clerk, 'match', {
        ...ref(netSale),
        other: netPurchase.id,
        otherVersion: netPurchase.version,
        amount: '4.99',
      });
      // Equal monetary totals cannot mask a changed returned quantity, even if
      // both the request and the credit note drift together.
      const changeQty = (by) => db.query(
        "UPDATE r1_documents SET data=jsonb_set(data,'{qty}',to_jsonb((data->>'qty')::int+$2::int)) WHERE id=ANY($1::uuid[])",
        [[credit.id,returned.id], by],
      );
      const [snapshot] = await db.query('SELECT data FROM r1_documents WHERE id=$1',[netPurchase.id]);
      await changeQty(1);
      try {
        // Even a declaration edited to agree with both documents must fail
        // against the independent 1,000 g stock movement.
        const altered = structuredClone(snapshot.data);
        Object.assign(altered.trade, { netQty:'98699', returnedQty:'1001' });
        await db.query('UPDATE r1_documents SET data=$2 WHERE id=$1',[netPurchase.id,altered]);
        assert.equal((await revised()).hold, 'SOURCE_CHANGED');
        assert.equal((await revised()).amount, '0');
        await assert.rejects(run(clerk, 'match', {
          ...ref(netSale),other:netPurchase.id,otherVersion:netPurchase.version,amount:'0.01',
        }), /原单行/);
        await assert.rejects(run(reviewer, 'approve', ref(reissued)), /原单行/);
      } finally {
        await db.query('UPDATE r1_documents SET data=$2 WHERE id=$1',[netPurchase.id,snapshot.data]);
        await changeQty(-1);
      }
      await run(reviewer, 'approve', ref(reissued));
      console.log('R33_NET=PASS receipt=99700 returned=1000 net=98700 discount_qty=unchanged drift=blocked');
      assert.equal((await read(clerk, hub)).offers.find((o) => o.id === netPurchase.id).amount, '93');
    }
    assert.deepEqual(await fingerprint(), adjusted);
    console.log(
      'R33_ADJUST=PASS settlement=unchanged reversal=unchanged pending=held approval=denied AR=' +
        (fullReturn ? '0' : '500') +
        ' AP=592',
    );
  }
  await configureTrial(ctx.args, '33', false);
  await assert.rejects(run(clerk, 'match', match), /启用/);
  assert.equal((await read(clerk)).enabled, false);
  console.log(
    'R33_GROUP=PASS real-AR/AP=600/600 dual=598+2 reversal=598 race=1 revoked=4 partial=hidden replay=once journal-and-inventory=unchanged',
  );
};
