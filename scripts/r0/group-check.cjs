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
  const party = await add('supplier', { term: '30', currency: 'CNY' });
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
  const wrong = await run(supplier, 'declare', { ...ap, internal: 'OTHER-33' });
  const link = (q, amount) => ({ ...ref(left), other: q.id, otherVersion: q.version, amount });
  await assert.rejects(run(clerk, 'match', link(wrong, '6')), /不匹配/);
  await run(supplier, 'withdraw', { ...ref(wrong), warehouse: hub });
  const right = await run(supplier, 'declare', { ...ap, internal: 'ＩＣ-33' });
  assert.equal((await read(seller)).offers[0].links.length, 0);
  assert.equal((await read(clerk)).offers[0].links.length, 1);
  await assert.rejects(run(seller, 'match', link(right, '6')), /范围|权限|授权/);
  const checkAP = async (stage, source) => {
    assert.equal((await read(clerk, hub)).pairs.find((q) => q.id === source.id)?.stage, stage);
    assert.equal((await read(supplier, hub)).pairs.length, 0);
  };
  assert.equal((await read(clerk, hub)).offers[0].links.length, 1);
  const match = link(right, '5.98');
  const both = await Promise.allSettled([run(clerk, 'match', match), run(clerk, 'match', match, peer)]);
  assert.equal(both.filter((r) => r.status === 'fulfilled').length, 1);
  const first = both.find((r) => r.status === 'fulfilled').value;
  await checkAP('PENDING', first);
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
  await run(reviewer, 'confirmReverse', ref(undo));
  await checkAP('REVERSED', first);
  assert.equal((await read(clerk)).offers[0].amount, '598');
  const rejected = await run(clerk, 'match', match);
  await freeze(other, true);
  await run(reviewer, 'reject', ref(rejected));
  await freeze(other, false);
  assert.equal((await read(clerk)).offers[0].amount, '598');
  if (process.argv.includes('--group-browser'))
    await require('./group-browser.cjs').verify(ctx, f, foreign, warehouse);
  await configureTrial(ctx.args, '33', false);
  await assert.rejects(run(clerk, 'match', match), /启用/);
  assert.equal((await read(clerk)).enabled, false);
  assert.deepEqual(await fingerprint(), before);
  console.log(
    'R33_GROUP=PASS real-AR/AP=600/600 dual=598+2 reversal=598 race=1 revoked=4 partial=hidden replay=once journal-and-inventory=unchanged',
  );
};
