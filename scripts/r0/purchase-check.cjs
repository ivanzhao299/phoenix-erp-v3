// This harness only starts disposable PostgreSQL. No existing database is used.
const assert = require('node:assert/strict');
const { randomUUID: id } = require('node:crypto');
const { withDatabase } = require('./access-check.cjs');
const { exercise } = require('./operations-check.cjs');
const { install } = require('../../apps/api/dist/r0/install');
const { Business } = require('../../apps/api/dist/r0/trade-store');

async function purchase(
  { appDb: db, args },
  { company, warehouse, location, member, seed, proof, op, ref, peer, call, upload, outside, browser },
  settlement,
) {
  await install(args, true, true, process.argv.includes('--expansion'));
  const a = await member('buyer', 'buy,receive,confirm,attachment'),
    b = await member('checker-buy', 'buy,confirm,inspect,attachment'),
    c = await member('collector', 'accept,post,financeView'),
    raw = await seed('location', { zone: await seed('zone', { warehouse, purpose: '原料' }) });
  const project = await seed('project', {}),
    foreign = await seed('project', {}, id()),
    party = await seed('supplier', {
      term: '30',
      currency: 'CNY',
      ...(settlement ? { bank: 'fixture-ref' } : {}),
    });
  const material = await seed('material', {
      type: '饲料',
      unit: 'kg',
      expiry: '90',
      ratio: '10',
      purchaseUnit: '包',
    }),
    sku = await seed('sku', { material, use: '采购及生产领用' });
  const read = (u) => call(u, 'tradeBoard', { warehouse });
  const act = (u, task, data = {}, ds) => op(u, 'trade', { warehouse, task, proof, ...data }, ds);
  const { day: production } = await read(c);
  const form = { project, sku, quantity: '10', key: id() };
  if (!settlement && process.argv.includes('--browser')) {
    await browser(async ({ page, button }) => {
      await button('采购与验收').click();
      await button('新建采购申请').click();
      await page.locator('select[name=project]').selectOption(project);
      await page.locator('select[name=sku]').selectOption(sku);
      await page.locator('input[name=quantity]').fill('10');
      await page.locator('input[name=proof]').fill(proof);
      await button('查看项目档案').click();
      const close = page.getByRole('button', { name: '关闭', exact: true }).last();
      await page.getByText('下游引用', { exact: false }).first().waitFor();
      await close.click();
      assert.equal(await page.locator('input[name=quantity]').inputValue(), '10');
      assert.equal(await page.locator('select[name=project]').inputValue(), project);
      await button('提交采购申请').click();
      await page
        .getByText(/采购申请.*待复核/)
        .first()
        .waitFor();
      const [d] = await db.query("SELECT id,version,data FROM r1_documents WHERE kind='t.request'");
      assert.equal(d.data.trade.project, project);
      assert.equal(d.data.qty, 100000);
      await act(b, 'approveRequest', ref(d));
      await button('刷新单据').click();
      await button('下采购单').waitFor();
    });
    return console.log('D2_BROWSER=PASS');
  }
  await assert.rejects(act(outside, 'request', form));
  await assert.rejects(act(a, 'request', { ...form, project: foreign }), /归属/);
  await assert.rejects(act(a, 'request', { ...form, quantity: '0.5' }), /换算/);
  await db.query("UPDATE r0_records SET state='FROZEN' WHERE id=$1", [project]);
  await assert.rejects(act(a, 'request', form), /归属/);
  await db.query("UPDATE r0_records SET state='ACTIVE' WHERE id=$1", [project]);
  const [r, again] = await Promise.all([act(a, 'request', form), act(a, 'request', form, peer)]);
  assert.deepEqual(r, again);
  await assert.rejects(act(a, 'approveRequest', ref(r)), /不同自然人/);
  const limited = await member('limited-confirm', 'confirm,buy');
  const deny = await seed('set', { actions: 'read' }, 'ROOT');
  await seed('grant', {
    member: limited.id,
    role: await seed('role', { set: deny }, 'ROOT'),
    target: 'project',
    scope: project,
    effect: '拒绝',
  });
  assert.equal((await read(limited)).purchases.length, 0);
  await assert.rejects(act(limited, 'rejectRequest', ref(r)), /授权/);
  const approved = await act(b, 'approveRequest', ref(r));
  const order = {
    ...ref(approved),
    party,
    price: '1',
    kg: '100',
    gross: '100',
    tax: '0',
    freight: '0',
    file: await upload(a, warehouse),
  };
  await assert.rejects(act(a, 'order', { ...order, tax: '101' }), /税额/);
  await assert.rejects(act(a, 'order', { ...order, file: await upload(a, location) }), /作业对象/);
  const po = await act(a, 'order', order);
  await assert.rejects(act(a, 'order', order), /超过/);
  await assert.rejects(act(a, 'approveOrder', ref(po)), /不同自然人/);
  const contract = await act(b, 'approveOrder', ref(po));
  const arrive = (kg, external, more = {}) =>
    act(a, 'arrival', { ...ref(contract), kg, external, production, location: raw, ...more });
  await assert.rejects(arrive('1', 'bad', { production: '2025-02-30' }), /效期/);
  await assert.rejects(arrive('2', 'bad', { location }), /用途/);
  let second;
  for (const [kg, good] of [
    ['60', '60'],
    ['42', '40'],
  ]) {
    const d = await arrive(kg, 'in-' + kg);
    await assert.rejects(act(a, 'inspectBuy', { ...ref(d), kg }), /授权/);
    const qc = { ...ref(d), kg: good, file: await upload(b, warehouse) };
    if (kg !== good) await assert.rejects(act(b, 'inspectBuy', { ...qc, kg }), /超收/);
    const checked = await act(b, 'inspectBuy', qc);
    const args = { ...ref(checked), key: id() };
    if (kg !== good) {
      const post = Business.prototype.post;
      try {
        Business.prototype.post = async function (...args) {
          await post.apply(this, args);
          throw Error('injected-AP');
        };
        await assert.rejects(act(c, 'accept', args), /injected-AP/);
      } finally {
        Business.prototype.post = post;
      }
      assert.equal((await read(c)).totals.AP, '6000');
      assert.equal((await db.query("SELECT id FROM r1_documents WHERE kind='t.receipt'")).length, 1);
      assert.equal(
        (await db.query('SELECT stage FROM r1_documents WHERE id=$1', [d.id]))[0].stage,
        'CHECKED',
      );
      second = d.id;
    }
    const [receipt, retry] = await Promise.all([act(c, 'accept', args), act(c, 'accept', args, peer)]);
    assert.deepEqual(receipt, retry);
    await assert.rejects(act(c, 'accept', ref(checked)), /状态或版本/);
    const [line] = await db.query(
      `SELECT l.qty,j.amount::text,v.amount::text AS value,b.qty::text AS actual,j.debt,j.party
  FROM r1_lots l JOIN r2_values v ON v.lot=l.id AND v.doc=l.doc JOIN inv_batches b ON b.lot=l.id AND b.status='AVAILABLE'
  JOIN r2_journal j ON j.doc=l.doc AND j.lot=l.id AND j.debit='STOCK' AND j.credit='AP'
  JOIN inv_ledger i ON i.doc=l.doc AND i.lot=l.id AND i.location=b.location AND i.qty=l.qty
  WHERE l.doc=$1 AND l.warehouse=$2 AND b.location=$3`,
      [receipt.id, warehouse, raw],
    );
    assert.deepEqual(line, {
      qty: Number(good) * 1000,
      amount: good + '00',
      value: good + '00',
      actual: good + '000',
      debt: receipt.id,
      party,
    });
  }
  assert.equal((await read(a)).purchases.find((r) => r.id === po.id).remaining, 0);
  const row = (await read(a)).purchases.find((d) => d.id === second);
  const back = { ...ref(row), external: 'return-2' };
  await act(a, 'returnCustody', back);
  await assert.rejects(act(a, 'returnCustody', back), /退保管/);
  await assert.rejects(arrive('1', 'bad'), /已足量/);
  const result = await read(c);
  assert.equal(result.totals.AP, '10000');
  assert.equal(result.totals.STOCK, '10000');
  assert.equal(result.purchases.filter((d) => d.kind === 't.receipt').length, 2);
  const first = result.purchases.find((d) => d.kind === 't.receipt' && d.qty === 60000);
  if (settlement)
    return settlement({
      db,
      act,
      read,
      seed,
      member,
      warehouse,
      upload,
      ref,
      project,
      party,
      peer,
      proof,
      browser,
      call,
      a,
      first,
      second: result.purchases.find((d) => d.kind === 't.receipt' && d.qty === 40000),
    });
  const treasury = await member('treasury', 'treasury,post');
  const reversal = { ...ref(first), kg: '5', external: 'PR5', file: await upload(a, warehouse) };
  await db.query("UPDATE r0_records SET state='FROZEN' WHERE id=$1", [party]);
  const proposal = await act(a, 'purchaseBack', reversal);
  await assert.rejects(act(a, 'approvePurchaseBack', ref(proposal)), /授权/);
  await assert.rejects(act(a, 'purchaseBack', reversal), /待复核/);
  await act(treasury, 'approvePurchaseBack', ref(proposal));
  await assert.rejects(act(treasury, 'approvePurchaseBack', ref(proposal)), /状态或版本/);
  assert.equal((await read(c)).totals.AP, '9500');
  assert.equal((await read(c)).totals.STOCK, '9500');
  console.log('D2_RETURN=PASS returned_g=5000 AP=9500 stock=9500');
  const receiver = await member('dock', 'receive');
  assert.equal((await read(receiver)).purchases.find((d) => d.id === po.id).amount, undefined);
  await assert.rejects(call(receiver, 'file', { id: order.file, document: po.id }), /权限/);
  await assert.rejects(act(a, 'postPayment'), /未知经营动作/);
  console.log('D2_PURCHASE=PASS accepted_g=100000 AP=10000 returned_g=2000 retry=1 rollback=1');
}
module.exports = { purchase };
if (require.main === module)
  withDatabase((ctx) => exercise(ctx, (f) => purchase(ctx, f)), true).catch((e) => {
    console.error(
      e.message?.slice(0, 220),
      e.stack
        ?.split('\n')
        .filter((l) => l.includes('/r0/'))
        .slice(0, 5),
    );
    process.exitCode = 1;
  });
