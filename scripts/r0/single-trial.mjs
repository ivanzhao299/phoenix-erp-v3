// Each invocation gets its own fresh, labelled cluster, standard R2 facts and exactly one trial row.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
export async function singleTrial({
  module,
  coldNode,
  a,
  b,
  c,
  call,
  fixture,
  secondary,
  add,
  grant,
  company,
  project,
  party,
  warehouse,
  station,
  house,
  sku,
  fg,
  fa,
  proof,
  day,
  ref,
  op,
  cmd,
  plus,
  at,
  timezone,
  productLot,
  account,
  customer,
  fc,
}) {
  const roles = {
    31: 'pos,shopLead,dispatch',
    32: 'expense,expenseReview,claim,claimReview,funds',
    33: 'fx,fxReview,fxPay',
    34: 'checkSync,checkMap,checkReview,checkView,checkHandle',
    36: 'monitor,alarmReview,telemetry',
  };
  if (roles[module]) for (const u of [a, b, c]) await grant(u, 'read,' + roles[module], company);
  const args = { module, company, warehouse };
  const run = (u, task, data = {}, status = 200, origin) =>
    op(u, 'extension', { ...args, task, proof, ...data }, status, origin);
  const board = (origin) => call(a, 'extensionBoard', args, 200, origin);
  const switches = async (enabled) => {
    for (const origin of [undefined, secondary]) {
      assert.deepEqual((await call(a, 'view', {}, 200, origin)).modules, enabled ? [module] : []);
      assert.equal((await board(origin)).enabled, enabled);
    }
  };
  for (const other of ['31', '32', '33', '34', '35', '36', '37'].filter((k) => k !== module)) {
    await call(a, 'extensionBoard', { warehouse, module: other }, 403);
    await op(a, 'extension', { warehouse, module: other, task: 'wire' }, 403, secondary);
  }
  let stamp, resume;
  const again = (host) => (actor, task, body = {}, status = 200) => run(actor, task, body, status, host);
  const fact = (doc, debit, credit, amount) => {
    const journal = fixture(`SELECT amount FROM r2_journal WHERE doc='${doc.id}' AND debit='${debit}' AND credit='${credit}'`);
    assert.equal(journal, String(amount));
  };
  if (module === '31') {
    const store = await add('warehouse', '单包门店仓', {
      station,
      purpose: '成品',
      owner: '门店一',
      category: '零售整包',
    });
    const position = async (purpose, local) =>
      add('location', local, {
        local,
        zone: await add('zone', purpose + '店区', { warehouse: store, purpose, local }),
      });
    const loc = await position('成品', 'P01'),
      waiting = await position('待检', 'Q01');
    await op(
      b,
      'approveOpening',
      ref(await op(a, 'opening', { location: waiting, qty: 0, proof, file: fa })),
    );
    const tillAccount = async (type) => {
      const id = await add('cash', '门店' + type, {
        currency: 'CNY',
        type,
        holder: '合成公司',
        bank: '账号-' + type,
        purpose: '经营',
      });
      await cmd(b, 'approveOpen', ref(await cmd(a, 'open', { account: id, amount: '0', file: fa })));
      return id;
    };
    const terminal = 'SOLO-31';
    const shop = await add('shop', '单包门店', {
      warehouse: store,
      location: loc,
      supply: warehouse,
      till: await tillAccount('现金'),
      clearing: await tillAccount('银行'),
      terminal,
      channel: '合成渠道',
    });
    const shelf = await add('shelf', '店内双枚装', { shop, sku, retailPrice: '2' });
    Object.assign(args, { shop, terminal, warehouse: store });
    const ask = await run(a, 'restock', { qty: 2, sku, date: day, external: 'SOLO-2' });
    const approved = await run(b, 'approveRestock', ref(ask));
    const sent = await run(c, 'sendStock', {
      ...ref(approved),
      lot: productLot.lot,
      location: fg,
      qty: 2,
      external: 'SEND-2',
    });
    stamp = await run(a, 'receiveStock', { ...ref(sent), qty: 2, external: 'ARRIVED-2' });
    assert.equal(
      fixture(
        "SELECT sum(b.qty) FROM inv_batches b JOIN r1_lots l ON l.id=b.lot WHERE l.warehouse='" + store + "'",
      ),
      '2',
    );
    resume = async (host) => {
      const pos = again(host);
      const lot = fixture(`SELECT data->>'lot' FROM r1_documents WHERE id='${stamp.id}'`);
      const shift = await pos(a, 'openShift', { float: '0' });
      const ticket = await pos(a, 'ticket', {
        shelf, lot, qty: 2, tender: '4', electronic: '0', external: 'SOLO-SALE2',
      });
      const sale = await pos(a, 'checkout', ref(ticket));
      await pos(a, 'checkout', ref(ticket), 409);
      fact(sale, 'CASH', 'SALES', 400);
      fact(sale, 'COGS', 'STOCK', 5);
      const counted = await pos(a, 'countShift', { ...ref(shift), actual: '4' });
      assert.equal((await pos(b, 'sealShift', { ...ref(counted), actual: '4' })).stage, 'SEALED');
      assert.equal(fixture(`SELECT count(*) FROM inv_batches WHERE lot='${lot}'`), '0');
      return 'sold=2 cash=400 cost=5 shift=sealed';
    };
  } else if (module === '32') {
    const profile = await run(a, 'profile', { alias: '1234', file: fa });
    await run(a, 'verifyProfile', ref(profile), 403);
    await run(b, 'verifyProfile', ref(profile));
    const claim = {
      party,
      source: '市内出行',
      issuer: '合成供应商',
      category: '交通',
      department: '单包差旅',
      date: day,
      tax: '0',
      project,
      file: fa,
      voucher: 'SOLO-20',
      amount: '20',
      cap: '20',
    };
    stamp = await run(a, 'claim', claim);
    await run(a, 'claim', claim, 409, secondary);
    resume = async (host) => {
      const pay = again(host);
      await pay(a, 'reviewSpend', { ...ref(stamp), amount: '20' }, 403);
      const reviewed = await pay(b, 'reviewSpend', { ...ref(stamp), amount: '20' });
      fact(reviewed, 'EXPENSE', 'AP', 2000);
      const args = { ...ref(reviewed), account, amount: '20', external: 'SOLO-PAY20', file: fc };
      await pay(c, 'disburse', { ...args, amount: '21' }, 409);
      const paid = await pay(c, 'disburse', args);
      fact(paid, 'AP', 'CASH', 2000);
      await pay(c, 'disburse', args, 409);
      return 'approved=2000 paid=2000 self=403 excess=409';
    };
  } else if (module === '33') {
    const unitId = await add('fxUnit', '美元两位', { currency: 'USD', digits: '2' });
    const quote = await run(a, 'quote', {
      file: fa,
      unitId,
      use: '交易',
      provider: '合成报价',
      from: at(120),
      until: at(-1440),
      rate: '7',
    });
    await run(a, 'approveQuote', ref(quote), 403);
    stamp = await run(b, 'approveQuote', ref(quote));
    const wallet = await add('fxWallet', '外币期初试算', { denomination: unitId, holder: '经营公司', bank: '合成账户USD1' });
    resume = async (host) => {
      const fx = again(host);
      const open = await fx(a, 'openFx', { file: fa, wallet, foreign: '10' });
      await fx(a, 'postFx', ref(open), 403);
      const posted = await fx(c, 'postFx', ref(open));
      fact(posted, 'CASH', 'OPEN', 7000);
      return 'USD=10 rate=7 cash=7000 self=403';
    };
  } else if (module === '34') {
    const customer2 = await add('customer', '示例客户', { term: '15', credit: '150', currency: 'CNY', type: '批发' });
    const source = await add('bookSource', '合成对账账套', {
      bookCode: 'LOCAL34',
      regionTime: timezone,
      mode: '合成只读样本',
      currency: 'CNY',
    });
    const period = day.slice(0, 7);
    Object.assign(args, { source, period });
    const lease = await run(a, 'leaseCheck');
    await run(b, 'leaseCheck', {}, 409, secondary);
    stamp = await run(a, 'publishSample', {
      ...ref(lease),
      sourceVersion: 'v1',
      cutoff: at(0),
      count: 2,
      total: '110',
      pages: [70, 40].map((amount, i) => ({
        page: i + 1,
        pages: 2,
        book: 'LOCAL34',
        period,
        version: 'v1',
        currency: 'CNY',
        rows: [
          { id: 's' + i, customer: 'C1', label: '同名客户', subject: '科目' + i, amount: String(amount) },
        ],
      })),
    });
    assert.equal(fixture('SELECT count(*) FROM r34_snapshot'), '1');
    assert.equal(fixture('SELECT count(*) FROM r34_ledger'), '0');
    resume = async (host) => {
      const check = again(host);
      const erpBalance = () => fixture(`SELECT concat_ws('/',sum(amount) FILTER (WHERE debit='AR'),
        sum(amount) FILTER (WHERE credit='AR'),count(*)) FROM r2_journal WHERE party='${customer}'`);
      const beforeApproval = erpBalance();
      assert.match(beforeApproval, /^12000\/8000\/\d+$/);
      const mapping = await check(a, 'link', { stable: 'C1', party: customer });
      await check(a, 'approveLink', ref(mapping), 403);
      await check(b, 'approveLink', ref(mapping));
      const original = fixture("SELECT rows->0->>'amount' FROM r34_snapshot");
      assert.match(original, /^\d+$/);
      assert.notEqual(original, '1');
      fixture("UPDATE r34_snapshot SET rows=jsonb_set(rows,'{0,amount}',to_jsonb('1'::text))");
      try {
        await check(c, 'approveLedger', ref(stamp), 409);
        assert.equal(fixture('SELECT count(*) FROM r34_ledger'), '0');
      } finally {
        fixture(`UPDATE r34_snapshot SET rows=jsonb_set(rows,'{0,amount}',to_jsonb('${original}'::text))`);
      }
      await check(c, 'approveLedger', ref(stamp));
      fixture('UPDATE r34_ledger SET amount=amount+1');
      try {
        await call(a, 'extensionBoard', args, 409, host);
        assert.equal(erpBalance(), beforeApproval);
      } finally {
        fixture('UPDATE r34_ledger SET amount=amount-1');
      }
      console.log('R34_READBACK=PASS altered-source=409 posted=0 altered-ledger=409 erp=unchanged');
      assert.equal(fixture('SELECT sum(amount) FROM r34_ledger'), '11000');
      const row = (await board(host)).view.rows.find((r) => r.id === customer);
      assert.equal(erpBalance(), beforeApproval);
      assert.deepEqual([row.A, row.B, row.C, row.diff1, row.diff2], ['4000', '11000', '11000', '-7000', '0']);
      const publish = async () => {
        const lease = await check(a, 'leaseCheck');
        return check(a, 'publishSample', { ...ref(lease), sourceVersion: 'v2', cutoff: at(0), count: 3,
          total: '140', pages: [{ page: 1, pages: 1, book: 'LOCAL34', period, version: 'v2', currency: 'CNY',
            rows: [70, 40, 30].map((n, i) => ({ id: 's' + i, customer: i === 2 ? 'C2' : 'C1',
              label: '同名客户', subject: '科目' + i, amount: String(n) })) }] });
      };
      const next = await publish();
      assert.equal(next.stage, 'COMPLETE');
      assert.equal(fixture('SELECT count(*) FROM r34_snapshot'), '2');
      const link2 = await check(a, 'link', { stable: 'C2', party: customer2 });
      await check(b, 'approveLink', ref(link2));
      const approval = await check(c, 'approveLedger', ref(next));
      assert.equal((await publish()).stage, 'REPLAY');
      assert.equal(fixture('SELECT count(*) FROM r34_snapshot'), '2');
      assert.equal(fixture(`SELECT count(*),sum(amount) FROM r34_ledger WHERE approval='${approval.id}'`), '2|14000');
      assert.equal(fixture(`SELECT count(*),sum(amount) FROM r34_ledger WHERE batch='${stamp.id}'`), '1|11000');
      assert.equal(fixture("SELECT count(*) FROM r1_documents WHERE kind='t.checkLedger' AND stage='ACTIVE'"), '1');
      const view = (await board(host)).view;
      assert.equal(view.approved, approval.id);
      assert.equal(view.batch, next.id);
      for (const [id, value] of [[customer,'11000'],[customer2,'3000']]) {
        const { B, C } = view.rows.find(r => r.id === id);
        assert.deepEqual([B, C], [value, value]);
      }
      assert.equal(erpBalance(), beforeApproval);
      console.log('R34_MULTIPLE=PASS customers=2 same-name=1 prior=11000 active=14000 replay=1 snapshots=2');
      return 'A=4000 B=11000 C=11000 diff=-7000/0 unchanged=1';
    };
  } else if (module === '35') {
    const shareClass = await add('shareClass', '普通权益', { classNo: 'A' });
    const holder = await add('shareholder', '单包股东', {
      identityRef: '验证S1',
      category: '自然人',
      bank: '收款S1',
      currency: 'CNY',
    });
    const plan = await run(a, 'capPlan', {
      holder,
      project,
      shareClass,
      file: fa,
      resolution: randomUUID(),
      points: '60',
      pledge: '80',
      effective: day,
      due: plus(day, 60),
    });
    await run(a, 'capApprove', ref(plan), 403);
    stamp = await run(b, 'capApprove', ref(plan));
    resume = async (host) => {
      const cap = again(host);
      const deposit = await cap(a, 'capDeposit', {
        holder, account, file: fa, external: 'SOLO-CAP10', amount: '10',
        lines: [{ project, shareClass, amount: '10' }],
      });
      await cap(a, 'capApprove', ref(deposit), 403);
      const approved = await cap(b, 'capApprove', ref(deposit));
      fact(approved, 'CASH', 'CAPITAL', 1000);
      return 'capital=1000 self=403';
    };
  } else if (module === '36') {
    const sensor = await add('sensor', '一舍温度', {
      vendor: '样本来源',
      device: '模拟探头',
      model: '合成温度计',
      channel: '01',
      metric: '舍温',
      measure: '℃',
      period: '5',
      floor: '-50',
      ceiling: '70',
      lower: '10',
      upper: '30',
      band: '2',
      trigger: '3',
      clear: '2',
      stale: '15',
      escalate: '15',
      attachment: fa,
      house,
      since: at(1440),
      untilAt: at(-1440),
    });
    const lease = await run(a, 'lease', { sensor });
    stamp = await run(a, 'ingest', {
      ...ref(lease),
      sensor,
      samples: [{ event: 'S-1', at: at(15), unit: '℃', value: '26' }],
    });
    assert.equal(fixture('SELECT count(*) FROM r3_readings'), '1');
    resume = async (host) => {
      const device = again(host);
      const task = await device(a, 'lease', { sensor });
      await device(a, 'ingest', { ...ref(task), sensor, samples: [
        { event: 'S-2', at: at(10), unit: '℃', value: '27' },
      ] });
      assert.equal(fixture('SELECT count(*) FROM r3_readings'), '2');
      assert.equal(fixture('SELECT sum(samples) FROM r3_hourly'), '2');
      return 'events=2 samples=2';
    };
  } else {
    assert.equal(module, '37');
    const bi = await board();
    assert.equal(bi.preview.flow.SALES, '12000');
    assert.equal(bi.preview.closing.AR, '4000');
    await run(a, 'prepareReport', { digest: bi.digest }, 409);
    resume = async (host) => {
      const report = await board(host);
      assert.equal(report.digest, bi.digest);
      await again(host)(a, 'prepareReport', { digest: report.digest }, 409);
      assert.equal(fixture('SELECT count(*) FROM r37_editions'), '0');
      return 'unclosed=409 editions=0';
    };
  }
  const tables = [
    'r1_documents',
    'r1_steps',
    'r1_lots',
    'r2_journal',
    'r2_values',
    'inv_ledger',
    'r3_channel',
    'r3_merchant',
    'r3_lease',
    'r3_readings',
    'r3_hourly',
    'r34_snapshot',
    'r34_ledger',
    'r37_editions',
  ];
  const snapshot = () =>
    fixture(
      tables
        .map(
          (table) =>
            "SELECT '" +
            table +
            "',count(*),md5(coalesce(string_agg(to_jsonb(d)::text,',' ORDER BY to_jsonb(d)::text),'')) FROM " +
            table +
            ' d',
        )
        .join(';'),
    );
  const history = (v) =>
    module === '37'
      ? v.digest
      : module === '36'
        ? v.cards.map((r) => [r.id, r.count])
        : module === '35'
          ? v.positions
          : v.docs.map((r) => [r.id, r.stage, r.version]).sort();
  await switches(true);
  const prior = history(await board());
  assert.ok(prior.length > 0);
  const before = snapshot();
  fixture('UPDATE r3_trial SET enabled=false');
  await switches(false);
  const cold = await coldNode();
  assert.deepEqual((await call(a, 'view', {}, 200, cold)).modules, []);
  assert.equal((await board(cold)).enabled, false);
  for (const origin of [undefined, secondary, cold]) {
    assert.deepEqual(history(await board(origin)), prior);
    await run(
      a,
      {
        31: 'restock',
        32: 'claim',
        33: 'quote',
        34: 'leaseCheck',
        35: 'capPlan',
        36: 'lease',
        37: 'prepareReport',
      }[module],
      {},
      403,
      origin,
    );
  }
  fixture('UPDATE r3_trial SET enabled=true');
  await switches(true);
  assert.deepEqual(history(await board(secondary)), prior);
  assert.equal(snapshot(), before);
  assert.equal((await board(cold)).enabled, true);
  console.log('R3_RESUMED=PASS module=' + module + ' ' + await resume(cold));
  console.log(
    'R3_SINGLE_GATE=PASS module=' +
      module +
      ' nodes=2 cold-start=1 disabled=403 projection=stable tables=14 reenabled=1 stage=' +
      (stamp?.stage || 'preview'),
  );
}
