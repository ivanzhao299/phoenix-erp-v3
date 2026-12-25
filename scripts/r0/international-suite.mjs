import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../../apps/api/package.json', import.meta.url));
export async function internationalSuite(ctx) {
  const {
    a,
    b,
    c,
    grant,
    company,
    add,
    warehouse,
    customer,
    party,
    signed,
    op,
    ref,
    call,
    fixture,
    fa,
    proof,
    day,
    secondary,
    at,
    timezone,
  } = ctx;
  const rights =
    'read,fx,fxReview,fxPay,groupMatch,groupReview,checkSync,checkMap,checkReview,checkView,checkHandle';
  for (const who of [a, b, c]) await grant(who, rights, company);
  const period = day.slice(0, 7);
  const source = await add('bookSource', '合成对账账套', {
    bookCode: 'LOCAL34',
    regionTime: timezone,
    mode: '合成只读样本',
    currency: 'CNY',
  });
  const run = (who, task, args = {}, status = 200, host) =>
    op(who, 'extension', { task, warehouse, proof, module: '34', source, period, ...args }, status, host);
  const board = async () =>
    (await call(a, 'extensionBoard', { warehouse, company, module: '34', source, period })).view;
  const identity = () =>
    fixture('SELECT md5(jsonb_agg(to_jsonb(j) ORDER BY doc,version,line)::text) FROM r2_journal j');
  const before = identity();
  const lease = () => run(a, 'leaseCheck');
  const sample = (last) => ({
    sourceVersion: 'v1',
    cutoff: at(0),
    count: 2,
    total: String(70 + last),
    pages: [70, last].map((amount, index) => ({
      page: index + 1,
      pages: 2,
      book: 'LOCAL34',
      period,
      version: 'v1',
      currency: 'CNY',
      rows: [
        {
          id: 'sub' + index,
          customer: 'C1',
          label: '同名客户',
          subject: '科目' + index,
          amount: String(amount),
        },
      ],
    })),
  });
  const publish = async (data) => run(a, 'publishSample', { ...ref(await lease()), ...data });
  const check = async (values) => {
    const row = (await board()).rows.find((o) => o.id === customer);
    assert.deepEqual([row.A, row.B, row.C, row.diff1, row.diff2], values);
    return row;
  };
  const old = await lease();
  await run(b, 'leaseCheck', {}, 409, secondary);
  fixture(
    "UPDATE r1_documents SET data=jsonb_set(data,'{trade,expires}',to_jsonb((clock_timestamp()-interval '1 minute')::text)) WHERE kind='t.pull' AND stage='RUNNING'",
  );
  const wrongDay = sample(40);
  wrongDay.cutoff = at(3 * 1440);
  assert.equal((await publish(wrongDay)).stage, 'FAILED');
  const mixed = sample(40);
  mixed.pages[1].version = 'changed';
  assert.equal((await publish(mixed)).stage, 'FAILED');
  const names = sample(55);
  names.pages[0].rows[0].amount = '60';
  names.total = '115';
  names.pages[1].rows[0].customer = 'C2';
  const unlinked = await publish(names);
  assert.equal((await board()).pending, 2);
  await run(c, 'approveLedger', ref(unlinked), 409);
  const zero = await add('customer', '无应收客户', {
    term: '15',
    credit: '150',
    currency: 'CNY',
    type: '批发',
  });
  const start = sample(40);
  start.pages[1].rows.push({
    id: 'other',
    customer: 'C2',
    label: '同名客户',
    subject: '第二客户',
    amount: '50',
  });
  start.count = 3;
  start.total = '160';
  const first = await publish(start);
  assert.equal(first.stage, 'COMPLETE');
  await run(a, 'publishSample', { ...ref(old), ...sample(70) }, 409);
  await run(b, 'approveLedger', ref(first), 409);
  await run(b, 'approveLink', ref(await run(a, 'link', { stable: 'C2', party: zero })));
  const map = await run(a, 'link', { stable: 'C1', party: customer });
  await run(a, 'approveLink', ref(map), 403);
  const reviewer = await ctx.user('check3401', 'reviewer3401');
  await grant(reviewer, 'read,checkReview', company);
  const queue = { warehouse, company, module: '34', source, period };
  const assigned = await call(reviewer, 'extensionBoard', queue);
  assert.ok(!assigned.view && assigned.docs.some((d) => d.id === map.id));
  await run(reviewer, 'approveLink', ref(map));
  await grant(reviewer, 'read', company, '拒绝', '*', 'customer');
  await call(reviewer, 'extensionBoard', queue, 403, secondary);
  console.log(
    'R34_SCOPE=PASS dual-name=2 missing-link=blocked cutoff=blocked mixed=blocked reviewer=separate revoked=403',
  );
  await run(a, 'approveLedger', ref(first), 403);
  const ledgers = await Promise.all([
    run(c, 'approveLedger', ref(first)),
    run(c, 'approveLedger', ref(first), 200, secondary),
  ]);
  assert.equal(ledgers[0].id, ledgers[1].id);
  const z = (await board()).rows.find((o) => o.id === zero);
  assert.deepEqual([z.A, z.B, z.C, z.diff1, z.diff2], ['0', '5000', '5000', '-5000', '0']);
  console.log('R34_ZERO=PASS 0/50/50=-50/0');
  const second = await publish(sample(45));
  const row = await check(['12000', '11000', '11500', '1000', '-500']);
  const issue = await run(a, 'dispute', { comparisonKey: row.key, category: '待查', deadline: at(-60) });
  const own = await run(b, 'assign', ref(issue));
  const fixed = await run(b, 'fix', ref(own));
  await run(b, 'closeCheck', ref(fixed), 403);
  await run(c, 'closeCheck', ref(fixed));
  await run(c, 'approveLedger', ref(second));
  await check(['12000', '11500', '11500', '500', '0']);
  const partial = sample(45);
  partial.pages.pop();
  assert.equal((await publish(partial)).stage, 'FAILED');
  assert.equal((await board()).stale, true);
  await check(['12000', '11500', '11500', null, null]);
  const reversed = sample(45);
  [reversed.pages[0].rows, reversed.pages[1].rows] = [reversed.pages[1].rows, reversed.pages[0].rows];
  for (let i = 0; i < 2; i++) assert.equal((await publish(reversed)).stage, 'REPLAY');
  assert.equal(fixture('SELECT count(*) FROM r34_snapshot'), '3');
  const last = await publish(sample(48));
  await check(['12000', '11500', '11800', '500', '-300']);
  const current = await run(c, 'approveLedger', ref(last));
  const revoke = await run(a, 'requestRevoke', ref(current));
  await run(a, 'approveRevoke', ref(revoke), 403);
  await run(b, 'approveRevoke', ref(revoke));
  await check(['12000', null, '11800', null, null]);
  await run(c, 'approveLedger', ref(last), 409);
  assert.equal(identity(), before);
  console.log(
    'R34_N25=PASS A=120 B=110 C=115 deltas=10/-5 partial=stale replay=2 corrected=118 dual=1 revoked=none journal=unchanged',
  );
  const unitId = await add('fxUnit', '美元两位', { currency: 'USD', digits: '2' });
  const wallet = await add('fxWallet', '美元试算账户', {
    denomination: unitId,
    holder: '经营公司',
    bank: '合成账户USD1',
  });
  const fx = (who, task, args = {}, status = 200, host) =>
    op(who, 'extension', { module: '33', task, proof, warehouse, ...args }, status, host);
  const create = (use, rate, from = at(120), until = at(-80 * 1440)) =>
    fx(a, 'quote', { file: fa, unitId, use, provider: '合成报价', from, until, rate });
  const quote = await create('交易', '7');
  await fx(a, 'approveQuote', ref(quote), 403);
  await fx(b, 'approveQuote', ref(quote));
  const duplicate = await create('交易', '7');
  await fx(b, 'approveQuote', ref(duplicate), 409);
  await fx(b, 'rejectFx', ref(duplicate));
  const boundary = at(-1440);
  await fx(b, 'approveQuote', ref(await create('收付', '7.10', at(120), boundary)));
  await fx(b, 'approveQuote', ref(await create('收付', '7.30', boundary)));
  await fx(b, 'approveQuote', ref(await create('期末', '7.20')));
  await fx(a, 'bindFx', { ...ref(signed), unitId, foreign: '17.14' }, 409);
  const open = await fx(a, 'openFx', { file: fa, wallet, foreign: '0' });
  await fx(a, 'postFx', ref(open), 403);
  await fx(c, 'postFx', ref(open));
  console.log('R33_QUOTE=PASS overlap=blocked self=blocked mismatch=blocked wallet=0');
  const { admin, approved, entry, site, pixel } = ctx;
  const peer = await admin(
    entry('company', '集团乙公司', {
      ...site,
      currency: 'CNY',
      registration: 'PAIR-B',
      digits: '2',
      timezone,
    }),
  );
  for (const who of [a, b, c])
    await grant(
      who,
      'read,fx,fxReview,fxPay,groupMatch,groupReview,treasury,bank,attachment,' +
        (who === b ? 'review' : 'create,submit'),
      peer,
    );
  const matcher = await ctx.user('matcher35', 'matchPerson35');
  for (const id of [company, peer]) await grant(matcher, 'read,groupMatch', id);
  const addPeer = (k, name, data) => approved(a, b, entry(k, name, data, peer));
  const station = await addPeer('station', '配对站', { timezone });
  const peerWarehouse = await addPeer('warehouse', '配对仓', {
    station,
    purpose: '原料',
    owner: '合成仓管',
    category: '饲料',
  });
  const peerParty = await addPeer('supplier', '甲方内部供应商', {
    term: '30',
    settlement: '月结',
    bank: '模拟内部',
    currency: 'CNY',
    type: '饲料',
  });
  const peerUnit = await addPeer('fxUnit', '美元', { currency: 'USD', digits: '2' });
  const scopeId = await add('reportPair', '集团报表范围', { reportWarehouse: warehouse, peer });
  const peerFile = (await call(a, 'upload', { company: peer, content: pixel })).id;
  const peerQuote = await fx(a, 'quote', {
    warehouse: peerWarehouse,
    file: peerFile,
    unitId: peerUnit,
    use: '交易',
    provider: '合成',
    from: at(120),
    until: at(-1440),
    rate: '7',
  });
  await fx(b, 'approveQuote', { warehouse: peerWarehouse, ...ref(peerQuote) });
  const { database, locked } = require('./dist/r0/core.js'),
    { Operations } = require('./dist/r0/operations-store.js'),
    { load } = require('./dist/r0/workflow.js'),
    { Business, statement } = require('./dist/r0/trade-store.js'),
    { expansion } = require('./dist/r0/expansion.js'),
    { originalLeft, convertMinor, walletBalance, direct } = require('./dist/r0/fx.js');
  assert.equal(convertMinor(1n, 0, 3, '1.2345'), 1235n);
  assert.equal(convertMinor(1500n, 3, 0, '1'), 2n);
  assert.throws(() => convertMinor(100n, 2, 2, '0'));
  const ds = await database().initialize();
  try {
    await locked(ds, async (db) => {
      const cat = await load(db);
      let time = at(0);
      const ops = async (who, args = {}) => {
        const [actor] = await db.query('SELECT id,person,office FROM r0_users WHERE id=$1', [who.id]);
        const x = await new Operations(
          db,
          cat,
          actor,
          { op: 'extension', module: '33', proof, key: randomUUID(), warehouse, ...args },
          randomUUID(),
        ).init();
        x.now = new Date(time);
        return x;
      };
      const task = async (who, task, args) => expansion(await ops(who, { task, ...args }));
      const state = async (wh = warehouse) => new Business(await ops(a), cat.index.get(wh)).init();
      const unit = cat.index.get(unitId);
      assert.equal(
        direct(await state(), unit, '收付', new Date(Date.parse(boundary) - 1000).toISOString()).rate,
        '7.10',
      );
      assert.equal(direct(await state(), unit, '收付', boundary).rate, '7.30');
      const bind = async (side, wh = warehouse, supplier = party, id = unitId, foreign = '100') => {
        const t = await state(wh),
          ar = side === 'AR',
          counterparty = ar ? customer : supplier;
        const amount = BigInt(foreign) * 700n;
        const original = await t.create(
          ar ? 'signed' : 'receipt',
          'POSTED',
          { party: counterparty, amount: String(amount), due: day },
          { qty: Number(foreign) },
        );
        await t.post(original, ar ? 'AR' : 'STOCK', ar ? 'SALES' : 'AP', amount, { party: counterparty });
        const req = await task(a, 'bindFx', { ...ref(original), warehouse: wh, unitId: id, foreign });
        await assert.rejects(task(a, 'approveFx', { ...ref(req), warehouse: wh }), /自然人/);
        return task(b, 'approveFx', { ...ref(req), warehouse: wh });
      };
      const settle = async (debt, foreign, external) => {
        const body = { ...ref(debt), file: fa, foreign, wallet, external };
        const req = await task(a, 'fxPay', body);
        await assert.rejects(task(a, 'fxPay', { ...body, external: external + 'X' }), /未结额/);
        return task(b, 'postFx', ref(req));
      };
      const next = new Date(
        Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5)), 3, 12),
      ).toISOString();
      await db.query('SAVEPOINT fx');
      const ar = await bind('AR');
      const ar1 = await settle(ar, '60', 'AR60');
      assert.deepEqual(
        [ar1.data.trade.amount, ar1.data.trade.principal, ar1.data.trade.gain],
        ['42600', '42000', '600'],
      );
      assert.deepEqual(originalLeft(await state(), ar), { foreign: 4000n, local: 28000n });
      await assert.rejects(
        task(a, 'fxPay', { ...ref(ar), wallet, foreign: '41', file: fa, external: 'TOO41' }),
        /未结额/,
      );
      time = next;
      const mark = async (subject) => task(b, 'approveMark', ref(await task(a, 'mark', { subject, period })));
      await assert.rejects(settle(ar, '40', 'PRIOR'), /重估/);
      const change = await mark(ar.id);
      await assert.rejects(settle(ar, '40', 'WALLETWAIT'), /重估/);
      const fxCashMark = await mark(wallet);
      assert.equal(fxCashMark.data.trade.delta, '600');
      assert.deepEqual([change.data.trade.target, change.data.trade.delta], ['28800', '800']);
      const facts = () => state().then((t) => t.facts.filter((r) => r.debt === ar.data.ref));
      assert.equal(statement((await facts()).filter((f) => f.day.slice(0, 7) === period)).REVAL, '800');
      const ar2 = await settle(ar, '40', 'AR40');
      assert.equal(ar2.data.trade.gain, '1200');
      const statementAr = statement(await facts());
      assert.deepEqual(
        [statementAr.CASH, statementAr.AR, statementAr.FX, statementAr.REVAL],
        ['71800', '0', '1800', '0'],
      );
      await assert.rejects(
        task(a, 'fxPay', { ...ref(ar), wallet, foreign: '1', file: fa, external: 'AGAIN' }),
      );
      const undo = await task(a, 'undoFx', { ...ref(ar2), external: 'REV40', file: fa });
      await task(b, 'postFx', ref(undo));
      assert.deepEqual(originalLeft(await state(), ar), { foreign: 4000n, local: 28000n });
      assert.equal(walletBalance(await state(), wallet).foreign, 6000n);
      await db.query('ROLLBACK TO SAVEPOINT fx');
      time = at(0);
      const ap = await bind('AP');
      const funding = await bind('AR');
      await settle(funding, '100', 'FUND100');
      const ap1 = await settle(ap, '60', 'AP60');
      assert.equal(ap1.data.trade.gain, '-600');
      time = next;
      await mark(ap.id);
      await mark(wallet);
      const ap2 = await settle(ap, '40', 'AP40');
      assert.equal(ap2.data.trade.gain, '-1200');
      assert.equal(ap2.data.trade.walletGain, '800');
      assert.deepEqual(walletBalance(await state(), wallet), { foreign: 0n, local: 0n });
      const apFacts = (await state()).facts.filter((r) => r.debt === ap.data.ref);
      assert.equal(statement(apFacts.filter((r) => r.day.slice(0, 7) === period)).REVAL, '-800');
      assert.deepEqual(
        [statement(apFacts).AP, statement(apFacts).FX, statement(apFacts).REVAL],
        ['0', '-1800', '0'],
      );
      await db.query('ROLLBACK TO SAVEPOINT fx');
      time = at(0);
      console.log(
        'R33_N24=PASS AR=700->280->288->0 cash=718 FX=18 AP_FX=-18 reval=8/-8 reverse=once boundary=left-closed',
      );
      const left = await bind('AR'),
        right = await bind('AP', peerWarehouse, peerParty, peerUnit, '98');
      const prior = (await state()).facts;
      const common = { scopeId, internal: 'INT001', measure: '箱' };
      const o1 = await task(a, 'groupOffer', { ...ref(left), ...common, counter: peer });
      const o2 = await task(b, 'groupOffer', {
        ...ref(right),
        ...common,
        counter: company,
        warehouse: peerWarehouse,
      });
      const request = { ...ref(o1), other: o2.id, foreign: '98' };
      await assert.rejects(task(a, 'groupMatch', { ...request, foreign: '100' }), /超过/);
      const pair = await task(matcher, 'groupMatch', request);
      const originalCan = cat.can.bind(cat);
      try {
        cat.can = (actor, action, item) =>
          actor.id === matcher.id && action === 'groupMatch' && item.id === peerParty
            ? false
            : originalCan(actor, action, item);
        await assert.rejects(task(c, 'groupApprove', ref(pair)), /授权/);
      } finally {
        cat.can = originalCan;
      }
      console.log('R33_MATCHER=PASS peer-revocation=denied');
      await assert.rejects(task(a, 'groupApprove', ref(pair)), /自然人/);
      const approvedPair = await task(c, 'groupApprove', ref(pair));
      await assert.rejects(task(a, 'groupMatch', request), /超过/);
      const preview = async () =>
        (await expansion(await ops(a, { period }), true)).preview.find((o) => o.id === o1.id);
      assert.equal((await preview()).left, '200');
      const peerView = await expansion(await ops(c, { period, warehouse: peerWarehouse }), true);
      assert.deepEqual(
        peerView.preview.find((o) => o.id === o1.id),
        await preview(),
      );
      const extra = await bind('AP', peerWarehouse, peerParty, peerUnit, '2');
      const o3 = await task(b, 'groupOffer', {
        ...ref(extra),
        ...common,
        counter: company,
        warehouse: peerWarehouse,
      });
      await task(
        c,
        'groupApprove',
        ref(await task(a, 'groupMatch', { ...request, other: o3.id, foreign: '2' })),
      );
      assert.equal((await preview()).left, '0');
      const revoke = await task(a, 'groupCancel', ref(approvedPair));
      assert.equal((await preview()).left, '0');
      await task(c, 'groupReverse', ref(revoke));
      assert.equal((await preview()).left, '9800');
      assert.deepEqual((await state()).facts, prior);
      await db.query('ROLLBACK TO SAVEPOINT fx');
      console.log('R33_PAIR=PASS matched=98+2 unilateral=held reversal=98 local=unchanged');
    });
  } finally {
    await ds.destroy();
  }
  return async () => check(['4000', null, '11800', null, null]);
}
