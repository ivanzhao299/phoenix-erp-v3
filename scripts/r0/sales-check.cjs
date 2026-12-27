// Reuse the D1 receipt, actual field consumption, valuation, packaging and WIP checks.
const assert = require('node:assert/strict');
const { randomUUID: id } = require('node:crypto');
const { withDatabase } = require('./access-check.cjs');
const { exercise } = require('./operations-check.cjs');
const { check } = require('./valuation-check.cjs');
const { Business } = require('../../apps/api/dist/r0/trade-store');
const mixed = process.argv.includes('--expenses');
async function sales({
  context, company, station, call,
  db,
  act,
  read,
  day,
  seed,
  sku,
  packed,
  target,
  op,
  ref,
  proof,
  member,
  warehouse,
  upload,
  board,
  quality,
  review,
  peer,
  browser,
}) {
  const customer = await seed('customer', { currency: 'CNY', term: '30', credit: '18' });
  const priceId = await seed('price', { customer, sku, unitPrice: '2', channel: '批发' });
  const a = await member('seller', 'sell,confirm,post,deliver,attachment'),
    b = await member('dispatcher', 'sell,confirm,post,deliver,attachment'),
    c = await member('receiver', 'deliver,post,attachment,financeView');
  const driver = await seed('driver', { until: day }),
    vehicle = await seed('vehicle', { capacity: '30' });
  if (process.argv.includes('--browser')) {
    await browser(async ({ page, button }) => {
      await button('销售与发运').click();
      await button('新建销售订单').click();
      await page.locator('select[name=priceId]').selectOption(priceId);
      await page.locator('input[name=qty]').fill('6');
      await page.locator('input[name=external]').fill('SO-BROWSER');
      await page.locator('input[name=proof]').fill(proof);
      await button('提交销售订单').click();
      await page
        .getByText(/销售订单.*待复核/)
        .first()
        .waitFor();
      const [d] = await db.query("SELECT id,version,data FROM r1_documents WHERE kind='t.sale'");
      assert.equal(d.data.trade.amount, '1200');
      await act(b, 'approveSale', ref(d));
      await button('刷新单据').click();
      await page
        .getByText(/销售订单.*已核准/)
        .first()
        .waitFor();
    });
    return console.log('D3_BROWSER=PASS');
  }
  const [{ id: lot }, { id: wip }] = await db.query('SELECT id FROM r1_lots WHERE doc=$1 ORDER BY line', [
    packed.id,
  ]);
  const sale = { priceId, qty: 9, external: 'SO9' };
  await assert.rejects(act(a, 'sale', { ...sale, qty: 10 }), /整包装/);
  await assert.rejects(act(a, 'sale', { ...sale, qty: 12 }), /授信/);
  const d = await act(a, 'sale', sale);
  await assert.rejects(act(a, 'approveSale', ref(d)), /不同自然人/);
  const approved = await act(b, 'approveSale', ref(d));
  await assert.rejects(act(a, 'sale', { ...sale, external: 'SO9-2' }), /授信/);
  const reserve = { ...ref(approved), qty: 6, lot, location: target };
  await assert.rejects(act(a, 'reserve', reserve), /对应批次/);
  await assert.rejects(act(a, 'reserve', { ...reserve, lot: wip }), /匹配包装/);
  const inspected = await op(quality, 'inspect', {
    lot,
    location: target,
    type: '放行',
    qty: 9,
    sample: 2,
    value: 2,
    proof,
    file: await upload(quality, target),
  });
  await op(review, 'release', { ...ref(inspected), reason: proof }, peer);
  const available = async () =>
    (await board(a)).batches.filter((d) => d.lot === lot).reduce((n, d) => n + d.saleable, 0);
  assert.equal(await available(), 9);
  const outcomes = await Promise.allSettled([act(a, 'reserve', reserve), act(b, 'reserve', reserve, peer)]);
  const wins = outcomes.filter((r) => r.status === 'fulfilled');
  assert.equal(wins.length, 1);
  const held = wins[0].value;
  assert.equal(await available(), 3);
  const last = await act(a, 'reserve', { ...reserve, qty: 3 });
  await act(a, 'cancel', { ...ref(last), qty: 3 });
  assert.equal(await available(), 3);
  const loading = { ...ref(held), driver, vehicle, external: 'LOAD6', qty: 6 };
  const load = await act(a, 'load', loading);
  await assert.rejects(act(a, 'cancel', { ...ref(held), qty: 3 }), /已装车/);
  await assert.rejects(act(a, 'ship', ref(load)), /不同自然人/);
  const ship = await act(b, 'ship', ref(load));
  const remaining = async (o) => (await read(a)).salesOrders.find((d) => d.id === o.id).remaining;
  assert.equal(await remaining(held), 0);
  assert.equal(await remaining(ship), 6);
  const totals = async () => (await read(c)).totals;
  assert.equal((await totals()).TRANSIT, '144');
  const signed = { ...ref(ship), qty: 3, file: await upload(c, warehouse), external: 'sign3', key: id() };
  await assert.rejects(act(b, 'signed', { ...signed, file: await upload(b, warehouse) }), /不同自然人/);
  for (const right of ['deliver', 'attachment']) {
    const limited = await member('deny-' + right, 'deliver,post,attachment');
    const set = await seed('set', { actions: right }, 'ROOT');
    await seed('grant', {
      member: limited.id,
      role: await seed('role', { set }, 'ROOT'),
      scope: target,
      target: 'location',
      effect: '拒绝',
    });
    await assert.rejects(
      act(limited, 'signed', { ...signed, file: await upload(limited, warehouse), key: id() }),
      /授权/,
    );
  }
  const post = Business.prototype.post;
  try {
    Business.prototype.post = async function (...p) {
      await post.apply(this, p);
      if (p[1] === 'COGS') throw Error('injected-cost');
    };
    await assert.rejects(act(c, 'signed', signed), /injected-cost/);
  } finally {
    Business.prototype.post = post;
  }
  assert.equal((await totals()).AR, '0');
  assert.equal((await totals()).TRANSIT, '144');
  const [r, again] = await Promise.all([act(c, 'signed', signed), act(c, 'signed', signed, peer)]);
  assert.deepEqual(r, again);
  await act(c, 'back', { ...ref(ship), qty: 3, file: await upload(c, warehouse), external: 'back3' });
  await assert.rejects(act(c, 'signed', { ...signed, key: id(), external: 'too-many' }), /累计数量/);
  // Attempt a new, internally consistent receipt after the source has been exhausted.
  // The WMS boundary must reject it independently of the command layer.
  await assert.rejects(
    db.transaction(async (tx) => {
      const [fake] = await tx.query(
        `INSERT INTO r1_documents(id,kind,stage,company,anchor,author,version,data)
       SELECT $1,kind,stage,company,anchor,author,version,
         jsonb_set(data,'{trade,external}',to_jsonb('extra-dock-slip'::text)) FROM r1_documents
       WHERE kind='t.back' AND data->>'ref'=$2 RETURNING *`,
        [id(), ship.id],
      );
      await tx.query(
        "INSERT INTO r1_steps(doc,version,actor,op,snapshot,trace) VALUES($1,1,$2,'fixture',$3,$4)",
        [fake.id, c.id, fake, id()],
      );
      const { WmsService } = require('../../apps/api/dist/modules/wms/wms.service');
      await WmsService.postPilotLeg(tx, {
        lot,
        location: target,
        doc: fake.id,
        actor: c.id,
        inventory: fake.data.inventoryDay,
        policy: {},
        intent: id(),
        status: 'QUARANTINE',
        qty: 3,
        leg: 1,
        version: 1,
      });
      throw Error('unexpected duplicate receipt');
    }),
    /Invalid inventory source/,
  );
  const t = await totals();
  assert.equal(t.AR, '600');
  if (process.argv.includes('--group')) return require('./group-check.cjs').checkGroup(context,
    {db,seed,member,op,call,peer,warehouse,company,day,proof,ref,customer,signed:r,act,read,upload,selling:a});
  if (process.argv.includes('--books')) await require('./books-check.cjs').salesProbe(db, company, customer, day);
  assert.equal(t.COGS, '72');
  assert.equal(t.TRANSIT, '0');
  assert.deepEqual(
    await db.query('SELECT status,qty::text FROM inv_batches WHERE lot=$1 AND qty>0 ORDER BY status', [lot]),
    [
      { status: 'AVAILABLE', qty: '3' },
      { status: 'QUARANTINE', qty: '3' },
    ],
  );
  assert.deepEqual(
    await db.query('SELECT debit,credit,amount::text FROM r2_journal WHERE doc=$1 AND lot=$2 ORDER BY line', [
      r.id,
      lot,
    ]),
    [
      { debit: 'AR', credit: 'SALES', amount: '600' },
      { debit: 'COGS', credit: 'TRANSIT', amount: '72' },
    ],
  );
  assert.equal(await remaining(ship), 0);
  assert.equal(await remaining(approved), 6);
  const masked = await member('limited-price', 'sell,deliver');
  const set = await seed('set', { actions: 'sell' }, 'ROOT');
  await seed('grant', {
    member: masked.id,
    role: await seed('role', { set }, 'ROOT'),
    scope: priceId,
    target: 'price',
    effect: '拒绝',
  });
  const orders = (await read(masked)).salesOrders;
  assert.equal(orders.filter((x) => [d.id, ship.id, r.id].includes(x.id)).length, 3);
  assert(orders.every((x) => x.amount === undefined && x.price === undefined));
  const treasury = await member('treasury', 'treasury,post');
  const proposal = { ...ref(r), external: 'return-3', file: await upload(a, warehouse), qty: 3 };
  await assert.rejects(act(a, 'return', { ...proposal, qty: 2 }), /完整包装/);
  if (process.argv.includes('--recall')) {
    const { officers } = require('./settlement-check.cjs');
    const { pay } = await officers({ act, read, seed, member, ref, warehouse, upload }, '0');
    await pay(r, '6', 'collected');
    const lead = await member('recall-lead', 'release,attachment,sell');
    const peerLead = await member('recall-peer', 'release,attachment,sell');
    const recall = await act(lead, 'recall', { lot, external: 'recall-10' });
    const notices = (await read(lead)).recalls.find((o) => o.id === recall.id).tickets;
    assert.equal(notices.length, 1);
    assert.equal(
      (await db.query("SELECT qty::text AS qty FROM inv_batches WHERE lot=$1 AND status='FROZEN'", [lot]))[0]
        .qty,
      '3',
    );
    const notice = await act(lead, 'notifyRecall', {
      ...ref(recall),
      ticket: r.id,
      external: 'proof',
      file: await upload(lead, warehouse),
    });
    await act(peerLead, 'ackRecall', ref(notice));
    const hold = await act(a, 'return', proposal);
    const result = await act(treasury, 'approveReturn', ref(hold));
    assert.equal((await totals()).DUE_OUT, '600');
    await pay(result, '6', 'returned');
    const request = await act(lead, 'requestRecovery', {
      ...ref(recall),
      external: 'report',
      file: await upload(lead, warehouse),
    });
    await assert.rejects(act(lead, 'verifyRecovery', ref(request)), /不同自然人/);
    const done = await act(peerLead, 'verifyRecovery', ref(request));
    assert.equal(done.stage, 'APPROVED');
    const end = await totals();
    assert.deepEqual([end.AR, end.DUE_OUT, end.CASH, end.COGS, end.STOCK], ['0', '0', '0', '0', '1200']);
    if (mixed) await require('./expense-check.cjs').run(context,
      { member,seed,ref,peer,op,proof,call,warehouse,company,station,upload,mixed });
    await require('./period-check.cjs').periodCheck({
      mixed,
      db,
      member,
      warehouse,
      day,
      ref,
      upload,
      proof,
      seed,
      location: target,
    });
    console.log('D4_RECALL=PASS returned=3 refused=3 frozen=3 wip=1 DUE_OUT=0 COGS=0');
    return;
  }
  const returned = await act(a, 'return', proposal);
  await assert.rejects(act(a, 'approveReturn', ref(returned)), /授权/);
  await act(treasury, 'approveReturn', ref(returned));
  assert.equal((await totals()).AR, '0');
  assert.equal((await totals()).COGS, '0');
  await assert.rejects(act(a, 'discount', { ...proposal, amount: '1' }), /冲减超过/);
  assert.equal(
    (await db.query("SELECT qty::text FROM inv_batches WHERE lot=$1 AND status='QUARANTINE'", [lot]))[0].qty,
    '6',
  );
  console.log('D3_RETURN=PASS quarantine=6 AR=0 COGS=0');
  const held2 = await act(a, 'reserve', { ...reserve, qty: 3 });
  const load2 = await act(a, 'load', { ...loading, ...ref(held2), qty: 3, external: 'SECOND' });
  const ship2 = await act(b, 'ship', ref(load2));
  const sign2 = await act(c, 'signed', {
    ...ref(ship2),
    file: await upload(c, warehouse),
    qty: 3,
    external: 'sign-again',
  });
  await db.query("UPDATE r0_records SET state='FROZEN' WHERE id=$1", [priceId]);
  await assert.rejects(act(a, 'sale', { ...sale, external: 'retired-price' }), /有效期/);
  const discount = await act(a, 'discount', {
    ...ref(sign2),
    amount: '1',
    external: 'discount-1',
    file: await upload(a, warehouse),
  });
  await act(treasury, 'approveReturn', ref(discount));
  assert.equal((await totals()).AR, '500');
  assert.equal((await totals()).SALES, '500');
  assert.equal((await totals()).COGS, '72');
  console.log('D3_DISCOUNT=PASS AR=500 SALES=500 COGS=72');
  if (process.argv.includes('--settlement')) {
    const { officers } = require('./settlement-check.cjs');
    const { pay, account, prepare, check, cashier, voucher } = await officers(
      { act, read, seed, member, ref, warehouse, upload },
      '0',
    );
    const request = await act(prepare, 'payment', { ...ref(sign2), account, amount: '5' });
    const accepted = await act(check, 'approvePayment', ref(request));
    await db.query("UPDATE r0_records SET state='FROZEN',version=version+1 WHERE id=$1", [customer]);
    await act(cashier, 'execute', await voucher(accepted, '5', 'signed-collection'));
    await db.query("UPDATE r0_records SET state='ACTIVE',version=version+1 WHERE id=$1", [customer]);
    assert.equal((await totals()).AR, '0');
    const lead = await member('recall-lead', 'release,attachment,sell');
    const peerLead = await member('recall-peer', 'release,attachment,sell');
    const recall = await act(lead, 'recall', { lot, external: 'recall-9' });
    await assert.rejects(act(lead, 'recall', { lot, external: 'duplicate' }), /召回/);
    const notices = (await read(lead)).recalls.find((d) => d.id === recall.id).tickets;
    assert.equal(notices.length, 2);
    await assert.rejects(act(lead, 'requestRecovery', ref(recall)), /未核验/);
    for (const item of notices) {
      const request = await act(lead, 'notifyRecall', {
        ...ref(recall),
        ticket: item.id,
        external: 'proof-' + item.code,
        file: await upload(lead, warehouse),
      });
      await assert.rejects(act(lead, 'ackRecall', ref(request)), /不同自然人/);
      await act(peerLead, 'ackRecall', ref(request));
    }
    await assert.rejects(act(lead, 'requestRecovery', ref(recall)), /未收回/);
    // This delivery already has a discount. An amount-only refund must not manufacture a stock return.
    const next = await act(a, 'discount', {
      ...ref(sign2),
      amount: '5',
      external: 'final-rebate',
      file: await upload(a, warehouse),
    });
    const credit = await act(treasury, 'approveReturn', ref(next));
    assert.equal((await totals()).DUE_OUT, '500');
    await pay(credit, '5', 'paid-back');
    const result = await totals();
    assert.deepEqual([result.DUE_OUT, result.AR, result.CASH, result.COGS], ['0', '0', '0', '72']);
    await assert.rejects(act(lead, 'requestRecovery', ref(recall)), /未收回/);
    console.log('D4_SALES=PASS collected=5 refunded=5 DUE_OUT=0 notice=2 missing-stock=denied');
  }
  const viewer = await member('warehouse-only', 'post');
  const seen = await read(viewer);
  assert.equal(seen.salesOrders.find((x) => x.id === d.id).amount, undefined);
  assert.equal(seen.facts, undefined);
  await assert.rejects(act(viewer, 'sale', sale), /授权/);
  await assert.rejects(act(c, 'postPayment'), /未知经营动作/);
  console.log(
    'D3_SALES=PASS reserve_winners=1 shipped=6 signed=3 rejected=3 AR=600 COGS=72 transit=0 retry=1 rollback=1',
  );
}
withDatabase((ctx) => exercise(ctx, (f) => check(ctx, f, data => sales({ ...f, ...data, context:ctx }))),
  true, false, false, mixed || process.argv.includes('--group')).catch((e) => {
  console.error(
    e.message?.slice(0, 240),
    e.stack
      ?.split('\n')
      .filter((l) => l.includes('/r0/'))
      .slice(0, 5),
  );
  process.exitCode = 1;
});
