import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../../apps/api/package.json', import.meta.url));
export async function extensionSuite(ctx) {
  const {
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
    rawLot,
    raw,
    fg,
    fa,
    fb,
    fc,
    proof,
    day,
    ref,
    op,
    cmd,
    board,
    release,
    expect,
    user,
  } = ctx;
  for (const actor of [a, b, c])
    await grant(
      actor,
      'read,pos,shopLead,dispatch,expense,expenseReview,claim,claimReview,funds,monitor,alarmReview,telemetry',
      company,
    );
  const run = (module, person, task, body = {}, status = 200, origin) =>
    op(person, 'extension', { module, warehouse, task, proof, ...body }, status, origin);
  const money = (...args) => run('32', ...args);
  const desk = (u = a, id = warehouse, module = '32') =>
    call(u, 'extensionBoard', { module, warehouse: id, company });
  const acct = async (code, amount, type = '现金') => {
    const id = await add('cash', code, {
      currency: 'CNY',
      type,
      holder: '合成公司',
      bank: '账号-' + code,
      purpose: '经营',
    });
    await cmd(b, 'approveOpen', ref(await cmd(a, 'open', { account: id, amount, file: fa })));
    return id;
  };
  const alpha = await acct('调拨甲', '200'),
    beta = await acct('调拨乙', '50', '银行');
  const wire = { account: alpha, to: beta, amount: '100', date: day };
  fixture("UPDATE r3_trial SET enabled=false WHERE module='32'");
  assert.equal((await desk()).enabled, false);
  await money(a, 'wire', wire, 403);
  await money(a, 'wire', wire, 403, secondary);
  fixture("UPDATE r3_trial SET enabled=true WHERE module='32'");
  assert.ok((await desk()).enabled);
  console.log('R3_SWITCH=PASS disabled-both=403 reenabled=1');
  await money(a, 'wire', { ...wire, to: alpha }, 409);
  const req = await money(a, 'wire', wire);
  await money(a, 'approveWire', ref(req), 403);
  const held = await money(b, 'approveWire', ref(req));
  const over = await money(a, 'wire', { ...wire, amount: '101' });
  await money(b, 'approveWire', ref(over), 409);
  await money(b, 'cancelWire', ref(over));
  const signed = await money(c, 'sendMoney', { ...ref(held), amount: '100', external: 'OUT100', file: fc });
  const state = async (x, y, z) => {
    const accounts = (await desk()).accounts;
    assert.deepEqual(
      [
        accounts.find((o) => o.id === alpha).cash,
        accounts.find((o) => o.id === beta).cash,
        (await board()).totals.CASH_TRANSIT,
      ],
      [x, y, z].map((i) => String(i * 100)),
    );
  };
  const live = async (id) => (await desk()).docs.find((d) => d.id === id);
  assert.equal(signed.stage, 'POSTED');
  await state(100, 50, 100);
  const receive = async (amount, external, status = 200) =>
    money(c, 'receiveMoney', { ...ref(await live(req.id)), amount, external, file: fc }, status);
  await receive('90', 'IN90');
  await state(100, 140, 10);
  await receive('10', 'IN90', 409);
  await receive('11', 'IN11', 409);
  await receive('10', 'IN10');
  await state(100, 150, 0);
  const profile = await money(a, 'profile', { alias: '1234', file: fa });
  await money(a, 'verifyProfile', ref(profile), 403);
  await money(b, 'verifyProfile', ref(profile));
  const expense = {
    party,
    source: '合同001',
    issuer: '合成供应商',
    category: '能源',
    department: '生产部门',
    date: day,
    tax: '0',
    project,
    file: fa,
    voucher: 'A30',
    amount: '30',
    cap: '30',
  };
  await money(a, 'expense', { ...expense, source: 'A60' }, 409);
  const draft = await money(a, 'expense', { ...expense, draft: true });
  const e = await money(a, 'submitSpend', ref(draft));
  await money(a, 'expense', expense, 409);
  await money(a, 'expense', { ...expense, voucher: ' Ａ ３\u200b０ ' }, 409, secondary);
  await money(a, 'expense', { ...expense, voucher: '\u200b' }, 400);
  console.log('R32_VOUCHER=PASS normalized-width+space+invisible');
  const claim = await money(a, 'claim', {
    ...expense,
    source: '市内出行',
    department: '试验行程',
    voucher: 'R20',
    category: '交通',
    amount: '20',
    cap: '20',
  });
  const restricted = await user('expense07', 'finance07');
  await grant(restricted, 'read,expense,attachment', company);
  const only = await desk(restricted);
  assert.ok(only.docs.some((r) => r.id === e.id));
  assert.ok(
    !JSON.stringify(only).includes('试验行程') &&
      !only.docs.some((r) => r.id === claim.id || r.id === profile.id),
  );
  await call(restricted, 'file', { id: fa, document: claim.id }, 403);
  await money(a, 'reviewSpend', { ...ref(e), amount: '30' }, 403);
  const ep = await money(b, 'reviewSpend', { ...ref(e), amount: '30' });
  const cp = await money(b, 'reviewSpend', { ...ref(claim), amount: '18', reason: '超限部分不核准' });
  await expect({ AP: 10800, EXPENSE: 4800 });
  await call(restricted, 'file', { id: fa, document: e.id });
  await grant(restricted, 'attachment', company, '拒绝', project);
  await call(restricted, 'file', { id: fa, document: e.id }, 403, secondary);
  assert.equal((await desk(restricted)).docs.find((d) => d.id === e.id).data.file, undefined);
  await grant(restricted, 'treasury', company);
  const limited = await call(restricted, 'tradeBoard', { warehouse });
  assert.ok(!limited.totals && !limited.facts && !JSON.stringify(limited).includes(cp.id));
  console.log('R3_SCOPE=PASS project-file=denied restricted-journal=hidden');
  const pay = async (u, d, amount, external, status = 200) =>
    money(u, 'disburse', { ...ref(d), account: alpha, amount, external, file: u === c ? fc : fb }, status);
  await pay(b, cp, '18', 'BAD', 403);
  await pay(c, cp, '20', 'OVER', 409);
  await pay(c, ep, '12', 'PART');
  await pay(c, ep, '18', 'PART', 409);
  await pay(c, ep, '18', 'FULL');
  await pay(c, cp, '18', 'CLAIM');
  await pay(c, cp, '1', 'OVER', 409);
  await state(52, 150, 0);
  await expect({ AP: 6000, EXPENSE: 4800 });
  console.log('R32_N23=PASS transfer=100/90+10 expense=30 claim=20/18 charged=48 masks=PASS');
  const store = await add('warehouse', '一号门店仓', {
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
  await op(b, 'approveOpening', ref(await op(a, 'opening', { location: waiting, qty: 0, proof, file: fa })));
  const till = await acct('门店备用金', '100'),
    clearing = await acct('门店电子', '0', '银行');
  const terminal = 'TEST-DESK-1';
  const shop = await add('shop', '一号门店', {
    warehouse: store,
    location: loc,
    supply: warehouse,
    till,
    clearing,
    terminal,
    channel: '合成渠道',
  });
  const shelf = await add('shelf', '店内双枚装', { shop, sku, retailPrice: '2' });
  const pos = (actor, task, data = {}, status = 200, origin) =>
    run('31', actor, task, { shop, terminal, warehouse: store, ...data }, status, origin);
  const saleBoard = () => call(a, 'tradeBoard', { warehouse: store });
  const shopDesk = () => desk(a, store, '31');
  const storeDoc = async (id) => (await shopDesk()).docs.find((d) => d.id === id);
  const plan = await cmd(a, 'pack', {
    lot: rawLot,
    location: raw,
    target: fg,
    sku,
    qty: 102,
    loss: 2,
    external: 'FOR-STORE',
  });
  await cmd(b, 'postPack', ref(plan));
  const packed = (await board()).lots.find((l) => l.sku === sku && Number(l.qty) === 100);
  await release(packed.lot, 100, fg);
  const ask = await pos(a, 'restock', { qty: 100, sku, date: day, external: 'STORE-100' });
  const approved = await pos(b, 'approveRestock', ref(ask));
  const sender = await user('sourceblocked31', 'r31-sender');
  await grant(sender, 'read,post,dispatch', company);
  await grant(sender, 'dispatch', company, '拒绝', warehouse, 'warehouse');
  const beforeDispatch = () => fixture(`SELECT
    (SELECT stage FROM r1_documents WHERE id='${approved.id}'),
    (SELECT count(*) FROM r1_documents WHERE kind='t.restockOut' AND data->>'ref'='${approved.id}'),
    (SELECT coalesce(sum(qty),0) FROM inv_batches WHERE lot='${packed.lot}' AND status='AVAILABLE'),
    (SELECT count(*) FROM inv_ledger),(SELECT count(*) FROM r2_journal),(SELECT count(*) FROM r1_steps)`);
  const before = beforeDispatch();
  assert.match(before, /^APPROVED\|0\|100\|/);
  for (const host of [undefined, secondary]) {
    const items = (await call(sender, 'view', {}, 200, host)).items;
    const has = (id, right) => items.find(row => row.id === id)?.rights.includes(right);
    for (const target of [shop, store]) assert.equal(has(target, 'dispatch'), true);
    assert.equal(has(warehouse, 'dispatch'), false);
    assert.equal(has(warehouse, 'post'), true);
    assert.equal(has(fg, 'post'), true);
    await pos(sender, 'sendStock', { ...ref(approved), lot: packed.lot, location: fg,
      qty: 100, external: 'DENY-SOURCE' }, 403, host);
    assert.equal(beforeDispatch(), before);
  }
  // A shop approval does not entitle the dispatcher to pick frozen or quarantined stock.
  const checkStates = expected => {
    for (const table of ['inv_batches','inv_ledger']) {
      assert.equal(fixture(`SELECT status,sum(qty) FROM ${table} WHERE lot='${packed.lot}'
        GROUP BY status HAVING sum(qty)<>0 ORDER BY status`), expected);
    }
  };
  for (const [type, state] of [['冻结','FROZEN'],['退回复检','QUARANTINE']]) {
    const review = await op(a, 'inspect', { type, lot: packed.lot, location: fg, qty: 10, proof, file: fa });
    await op(b, 'release', { ...ref(review), reason: proof });
    const blocked = beforeDispatch();
    assert.match(blocked, /^APPROVED\|0\|90\|/);
    for (const host of [undefined, secondary]) {
      await pos(c, 'sendStock', { ...ref(approved), lot: packed.lot, location: fg, qty: 100,
        external: 'HELD-' + state }, 409, host);
      assert.equal(beforeDispatch(), blocked);
      checkStates('AVAILABLE|90\n' + state + '|10');
    }
  }
  await release(packed.lot, 10, fg);
  checkStates('AVAILABLE|100');
  assert.match(beforeDispatch(), /^APPROVED\|0\|100\|/);
  const sent = await pos(c, 'sendStock', {
    ...ref(approved),
    lot: packed.lot,
    location: fg,
    qty: 100,
    external: 'DISPATCH-100',
  });
  assert.match(beforeDispatch(), /^SENT\|1\|0\|/);
  console.log('W06_R31_HOLD=PASS frozen=10 quarantine=10 nodes=2 denied=4 effects=0 released=100 sent=100');
  console.log('R31_SOURCE_SCOPE=PASS source=403 store=allowed nodes=2 unchanged=1 authorized=100');
  await pos(a, 'receiveStock', { ...ref(sent), qty: 102, external: 'EXTRA' }, 409);
  await pos(a, 'receiveStock', { ...ref(sent), qty: 90, external: 'FIRST90' });
  await expect({ TRANSIT: 24 });
  await pos(a, 'receiveStock', { ...ref(sent), qty: 10, external: 'LAST10' });
  const confirmed = await storeDoc(sent.id);
  const excess = { ...ref(confirmed), qty: 2, external: 'EXCESS-2', file: fa };
  const custody = await pos(a, 'recordExcess', excess);
  assert.equal(custody.stage, 'CUSTODY');
  await pos(a, 'recordExcess', { ...excess, external: 'EXCESS-DUP' }, 409, secondary);
  await pos(a, 'returnExcess', { ...ref(custody), file: fa, external: 'BACK2' }, 403);
  await pos(b, 'returnExcess', { ...ref(custody), file: fb, external: 'BACK2' });
  await pos(b, 'returnExcess', { ...ref(custody), file: fb, external: 'BACK2' }, 409);
  assert.equal((await storeDoc(custody.id)).stage, 'CLOSED');
  console.log('R31_EXCESS=PASS custody=2 returned=2 saleableAdded=0');
  const full = (await saleBoard()).lots;
  assert.equal(
    full.reduce((s, l) => s + l.saleable, 0),
    100,
  );
  const lot = full.find((l) => Number(l.qty) === 90).lot;
  const shift = await pos(a, 'openShift', { float: '100' });
  await pos(a, 'openShift', { float: '100' }, 409);
  const buy = { shelf, lot, qty: 20, tender: '25', electronic: '20', external: 'SALE01' };
  await pos(a, 'ticket', buy, 409);
  fixture("INSERT INTO r3_merchant(shop,merchant) VALUES('" + shop + "','TEST-1')");
  await pos(a, 'ticket', { ...buy, terminal: 'other' }, 403);
  const ticket = await pos(a, 'ticket', buy);
  assert.equal(ticket.stage, 'VERIFY');
  await pos(a, 'checkout', { ...ref(ticket), confirmed: true }, 409);
  await pos(a, 'voidTicket', ref(ticket), 409);
  await pos(a, 'countShift', { ...ref(shift), actual: '100' }, 409);
  const gateway = (id, direction, external, amount) =>
    fixture(
      "INSERT INTO r3_channel(merchant,reference,ticket,direction,currency,amount,outcome) VALUES('TEST-1','" +
        external +
        "','" +
        id +
        "','" +
        direction +
        "','CNY'," +
        amount +
        ",'CONFIRMED') ON CONFLICT DO NOTHING",
    );
  gateway(ticket.id, 'PAY', 'EPAY01', 2000);
  gateway(ticket.id, 'PAY', 'EPAY01', 2000);
  const key = randomUUID();
  const check = () => ({ ...ref(ticket), key });
  const [sale, again] = await Promise.all([
    pos(a, 'checkout', check()),
    pos(a, 'checkout', check(), 200, secondary),
  ]);
  assert.equal(sale.id, again.id);
  await pos(a, 'checkout', ref(ticket), 409);
  const slip = await storeDoc(sale.id);
  assert.deepEqual(
    [slip.data.trade.cash, slip.data.trade.electronic, slip.data.trade.change],
    ['2000', '2000', '500'],
  );
  assert.equal(
    (await saleBoard()).lots.reduce((s, l) => s + l.saleable, 0),
    80,
  );
  const pendingReversal = await pos(a, 'ticket', { ...buy, external: 'PAY-THEN-VOID' });
  gateway(pendingReversal.id, 'PAY', 'PAY-CANCEL', 2000);
  await pos(a, 'voidTicket', ref(pendingReversal), 409);
  gateway(pendingReversal.id, 'REFUND', 'RETURN-CANCEL', 2000);
  await pos(a, 'voidTicket', ref(pendingReversal));
  await pos(a, 'checkout', ref(pendingReversal), 409);
  assert.equal(
    (await saleBoard()).lots.reduce((s, l) => s + l.saleable, 0),
    80,
  );
  const contest = await Promise.all(
    ['CASH01', 'CASH02'].map((external, i) =>
      pos(
        a,
        'ticket',
        { ...buy, external, tender: '140', electronic: '0', qty: 70 },
        [200, 409],
        i ? secondary : undefined,
      ),
    ),
  );
  assert.equal(contest.filter((o) => o.stage === 'HELD').length, 1);
  await pos(a, 'voidTicket', ref(contest.find((o) => o.stage === 'HELD')));
  const diff = await pos(a, 'countShift', { ...ref(shift), actual: '119', file: fa });
  assert.equal(diff.stage, 'DIFFERENCE');
  await pos(b, 'sealShift', { ...ref(diff), actual: '119' }, 409);
  await pos(b, 'sealShift', { ...ref(diff), actual: '120' });
  const snapshot = JSON.stringify(await storeDoc(shift.id));
  const next = await pos(a, 'openShift', { float: '120' });
  const ret = await pos(a, 'returnTicket', { ...ref(sale), qty: 4, file: fa, external: 'RETURN04' });
  const back = await pos(b, 'authorizeBack', ref(ret));
  await pos(a, 'payBack', { ...ref(back), external: 'PENDING', file: fa }, 409);
  gateway(back.id, 'REFUND', 'EREFUND01', 400);
  await pos(a, 'payBack', { ...ref(back), external: 'RF01', file: fa });
  await pos(a, 'payBack', { ...ref(back), external: 'REPLAY', file: fa }, 409);
  const counted = await pos(a, 'countShift', { ...ref(next), actual: '116' });
  await pos(b, 'sealShift', { ...ref(counted), actual: '116' });
  assert.equal(snapshot, JSON.stringify(await storeDoc(shift.id)));
  assert.ok((await saleBoard()).lots.some((l) => l.status === 'QUARANTINE' && Number(l.qty) === 4));
  await expect({
    CASH: 57400,
    AP: 6000,
    AR: 4000,
    inventory: 9814,
    gross: 15014,
    operating: 10214,
    TRANSIT: 0,
    DUE_OUT: 0,
  });
  console.log('R31_N22=PASS stock=100/80+4Q split=20+20 change=5 refund=4+4 shift=119/120/116 concurrent=1');
  const rules = {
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
  };
  const hour = new Date();
  hour.setUTCMinutes(0, 0, 0);
  hour.setUTCHours(hour.getUTCHours() - 2);
  const at = (minutes) => new Date(+hour + minutes * 60000).toISOString();
  const sensor = await add('sensor', '一舍温度', { ...rules, house, since: at(-3000), untilAt: at(1440) });
  const device = (who, task, body = {}, status = 200, origin) =>
    run('36', who, task, { sensor, ...body }, status, origin);
  const samples = Array.from({ length: 12 }, (_, i) => ({
    event: 'R' + i,
    at: at(i * 5),
    unit: '℃',
    value: String(i >= 2 && i < 5 ? 32 : 26),
  }));
  const lease = await device(a, 'lease');
  const lost = await device(b, 'lease', {}, 200, secondary);
  await device(a, 'ingest', { ...ref(lease), samples }, 409);
  assert.equal(fixture('SELECT count(*) FROM r3_readings'), '0');
  await device(b, 'ingest', { ...ref(lost), samples: samples.slice(0, 6) }, 200, secondary);
  const batch = await device(a, 'lease');
  await device(a, 'ingest', { ...ref(batch), samples: samples.slice(3) });
  const signal = async (id) => (await desk(a, warehouse, '36')).cards.find((o) => o.id === id);
  const stats = await signal(sensor);
  const telemetryOnly = await user('sensor37', 'sensor37');
  await grant(telemetryOnly, 'read,telemetry', company);
  const captured = (await desk(telemetryOnly, warehouse, '36')).cards.find((o) => o.id === sensor);
  assert.ok(captured && !captured.alarms.length && !captured.hourly.length && !captured.value);
  console.log('R36_DEVICE_SCOPE=PASS collector=no-alarms-no-history');
  assert.equal(stats.count, 12);
  assert.equal(stats.hourly.filter((h) => h.samples > 0).length, 1);
  assert.equal(stats.hourly.find((h) => h.hour === at(0)).samples, 12);
  assert.ok(stats.hourly.some((h) => h.samples === 0 && h.missing === 12 && h.average === null));
  console.log('R36_EMPTY_HOUR=PASS missing=12 average=null');
  assert.ok(stats.offline);
  const high = stats.alarms.find((o) => o.type === '过高');
  assert.equal(high.at, at(10));
  assert.equal(high.recovered, at(30));
  await device(a, 'ack', { alarm: high.id });
  await device(a, 'handle', { alarm: high.id });
  await device(a, 'closeAlert', { alarm: high.id }, 403);
  await device(b, 'closeAlert', { alarm: high.id });
  const closedAlert = (await signal(sensor)).alarms.find((o) => o.id === high.id);
  assert.ok(closedAlert);
  const deniedLease = await device(telemetryOnly, 'lease', {}, 200, secondary);
  await device(telemetryOnly, 'ingest', {
    ...ref(deniedLease), proof: '试图覆盖已复核的温度',
    samples: [{ ...samples[2], revision: 2, value: '26' }],
  }, 403, secondary);
  assert.equal(fixture("SELECT count(*) FROM r3_readings WHERE event_key='R2' AND revision>1"), '0');
  assert.deepEqual((await signal(sensor)).alarms.find((o) => o.id === high.id), closedAlert);
  console.log('R36_DENIED_REVISION=PASS collector=403 appended=0 closed-alarm=unchanged');
  const bad = await device(a, 'lease');
  await device(a, 'ingest', {
    ...ref(bad),
    samples: [
      { ...samples[0], event: 'BAD', unit: 'F' },
      { ...samples[0], event: 'CLOCK', at: at(-2400) },
    ],
  });
  assert.equal((await signal(sensor)).count, 12);
  assert.deepEqual((await signal(sensor)).invalid.map((i) => i.quality).sort(), ['CLOCK', 'UNIT']);
  const old = await add('sensor', '换绑前', {
    ...rules,
    device: '换绑设备',
    house,
    since: at(0),
    untilAt: at(30),
  });
  const other = await add('house', '环境二舍', {
    farm: ctx.farm,
    type: 'LAYER',
    local: 'MON02',
    capacity: '500',
  });
  const fresh = await add('sensor', '换绑后', {
    ...rules,
    device: '换绑设备',
    house: other,
    since: at(30),
    untilAt: at(1440),
  });
  const later = await device(a, 'lease', { sensor: fresh });
  await device(a, 'ingest', { ...ref(later), sensor: fresh, samples: [samples[5], samples[6]] });
  assert.equal((await signal(old)).count, 1);
  assert.equal((await signal(fresh)).count, 1);
  assert.equal((await desk(restricted, warehouse, '36')).cards.length, 0);
  console.log('R36_N26=PASS accepted=12 replayed=3 hours=1 lost=0 invalid=2 rebound=1+1 offline=stale');
  const { locked, database } = require('./dist/r0/core.js'),
    { load } = require('./dist/r0/workflow.js'),
    { Operations } = require('./dist/r0/operations-store.js'),
    { Business, statement } = require('./dist/r0/trade-store.js'),
    { reconcile } = require('./dist/r0/reconciliation.js');
  const ds = await database().initialize();
  try {
    await locked(ds, async (db) => {
      const cat = await load(db),
        actor = (await db.query('SELECT id,person,office FROM r0_users WHERE id=$1', [a.id]))[0],
        x = await new Operations(db, cat, actor, {}, randomUUID()).init();
      const t = await new Business(x, x.item(warehouse, 'warehouse')).init();
      const amounts = statement(t.facts);
      await reconcile(
        t,
        t.docs.filter((o) => o.kind.startsWith('t.') && o.data.day <= day),
        day,
        amounts,
      );
      assert.equal(amounts.operating, '10214');
      const cashRow = t.facts.find((f) => f.account === alpha && f.debit === 'CASH');
      cashRow.account = beta;
      await assert.rejects(
        reconcile(
          t,
          t.docs.filter((o) => o.kind.startsWith('t.') && o.data.day <= day),
          day,
          amounts,
        ),
        /逐账户/,
      );
      cashRow.account = alpha;
      const { signals } = require('./dist/r0/monitor.js');
      for (const values of [
        [32, 6],
        [6, 32],
      ]) {
        const mixed = signals(
          cat.index.get(sensor),
          values.flatMap((v, i) =>
            [0, 1, 2].map((j) => ({
              sample: new Date(at((i * 3 + j) * 5)),
              quality: 'VALID',
              reading: String(v),
            })),
          ),
          Date.parse(at(27)),
        );
        assert.deepEqual(
          mixed.alarms.filter((o) => o.type !== '缺报').map((o) => o.type),
          values.map((v) => (v === 32 ? '过高' : '过低')),
        );
      }
      const exec = async (person, task, data, future = false) => {
        const [actor] = await db.query('SELECT id,person,office FROM r0_users WHERE id=$1', [person.id]);
        const session = await new Operations(
          db,
          cat,
          actor,
          { op: 'extension', warehouse, task, key: randomUUID(), proof, module: '32', ...data },
          randomUUID(),
        ).init();
        if (future) session.now = new Date(Date.parse(day) + 32 * 86400000);
        const biz = await new Business(session, session.item(warehouse, 'warehouse')).init();
        if (task === 'recall') return require('./dist/r0/warehouse.js').warehouseOps(biz);
        if (['notifyRecall', 'ackRecall', 'requestRecovery'].includes(task))
          return require('./dist/r0/trading.js').trade(session);
        return require('./dist/r0/funds.js').funds(biz);
      };
      await db.query('SAVEPOINT reversals');
      const ap = t.by('payment').find((o) => o.stage === 'POSTED' && o.data.trade.book === 'AP');
      const denied = await exec(a, 'reverseApply', ref(ap));
      await assert.rejects(exec(a, 'reverseApply', ref(ap)), /已有待审/);
      await exec(b, 'rejectReverse', ref(denied));
      const reversal = await exec(a, 'reverseApply', ref(ap));
      const neg = await exec(b, 'reversePayment', { ...ref(reversal), file: fb, external: 'UNDO40' });
      assert.equal(neg.stage, 'POSTED');
      const live = await new Business(x, t.w).init();
      assert.equal(statement(live.facts).AP, '10000');
      assert.equal(statement(live.facts).CASH, '61400');
      await assert.rejects(exec(a, 'reverseApply', ref(ap)));
      const danger = await exec(b, 'recall', { lot: rawLot, external: 'RECALL-ALL' });
      assert.equal(danger.data.trade.sold, '76');
      assert.equal(
        (
          await db.query(
            "SELECT sum(b.qty) AS qty FROM inv_batches b JOIN r1_lots l ON l.id=b.lot WHERE l.warehouse=$1 AND b.status='FROZEN'",
            [store],
          )
        )[0].qty,
        '80',
      );
      const signedSale = t.by('signed').find((r) => r.data.qty === 60);
      assert.ok(signedSale);
      const facts = async () => (await db.query(`SELECT
        (SELECT count(*) FROM inv_ledger) AS movements, (SELECT count(*) FROM r2_journal) AS journal,
        (SELECT sum(b.qty) FROM inv_batches b JOIN r1_lots l ON b.lot=l.id
         WHERE l.origin->>'report'=$1) AS inventory`, [danger.data.ref]))[0];
      const priorFacts = await facts();
      assert.equal(priorFacts.inventory, '920');
      const recover = { ...ref(danger), file: fa, external: 'DUAL-RECOVERY' };
      for (const [index, receipt] of [signedSale, sale].entries()) {
        await assert.rejects(exec(a, 'requestRecovery', recover), /未核验通知/);
        const msg = { ...ref(danger), file: fa, external: 'DUAL-NOTICE-' + index, ticket: receipt.id };
        const notice = await exec(a, 'notifyRecall', msg);
        await assert.rejects(exec(a, 'notifyRecall', msg), /已登记通知/);
        await assert.rejects(exec(a, 'ackRecall', ref(notice)), /自然人/);
        assert.equal((await exec(b, 'ackRecall', ref(notice))).stage, 'APPROVED');
      }
      await assert.rejects(exec(a, 'requestRecovery', recover), /未收回/);
      const destinations = await db.query(`SELECT data->'trade'->>'ticket' AS ticket FROM r1_documents
        WHERE kind='t.recallNotice' AND stage='APPROVED' AND data->>'ref'=$1`, [danger.id]);
      assert.deepEqual(destinations.map((r) => r.ticket).sort(), [sale.id, signedSale.id].sort());
      assert.deepEqual(await facts(), priorFacts);
      console.log('R2_RECALL_CHANNELS=PASS notices=2 retail=16 wholesale=60 inventory=920 packaging-loss=4 duplicate=denied closure=denied history=unchanged');
      await db.query('ROLLBACK TO SAVEPOINT reversals');
      await db.query('SAVEPOINT accrual');
      const lastDay = day;
      const prior = await exec(a, 'expense', { ...expense, date: lastDay, voucher: 'PRIOR30' });
      const accrued = await exec(b, 'reviewSpend', { ...ref(prior), amount: '30' }, true);
      const [whenPosted] = await db.query(
        "SELECT day::text AS day FROM r2_journal WHERE doc=$1 AND debit='EXPENSE'",
        [accrued.id],
      );
      assert.equal(whenPosted.day, lastDay);
      await db.query('ROLLBACK TO SAVEPOINT accrual');
      // Rehearse the combined R2, shop and expense close without changing the live fixture period.
      await db.query('SAVEPOINT shop_close');
      const { scheduled, daily } = require('./dist/r0/daily.js');
      const { trade } = require('./dist/r0/trading.js');
      const period = day.slice(0, 7);
      const next = new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5)), 1, 12));
      const close = async (person, task, data) => {
        const [operator] = await db.query('SELECT id,person,office FROM r0_users WHERE id=$1', [person.id]);
        const op = ['preview', 'seal'].includes(task) ? task : 'trade';
        const session = await new Operations(db, cat, operator,
          { warehouse, op, task, proof, reason: proof, key: randomUUID(), ...data }, randomUUID()).init();
        session.now = next;
        return op === 'trade' ? trade(session) : daily(session);
      };
      await scheduled(db, cat, next);
      const end = next.toISOString().slice(0, 10);
      for (const site of [warehouse, store]) {
        for (let when = day; when < end; when = new Date(Date.parse(when) + 86400000).toISOString().slice(0, 10)) {
          const report = await close(a, 'preview', { warehouse: site, day: when });
          await close(b, 'seal', ref(report));
        }
      }
      const closeArgs = { period, cash: '574', file: fa };
      await db.query('SAVEPOINT open_wire');
      const pending = await exec(a, 'wire', { ...wire, amount: '1' });
      const approvedWire = await exec(b, 'approveWire', ref(pending));
      assert.equal(approvedWire.stage, 'APPROVED');
      await assert.rejects(close(a, 'month', closeArgs), /待执行调拨/);
      const [empty] = await db.query('SELECT count(*) AS n FROM r2_journal WHERE doc=$1', [pending.id]);
      assert.equal(empty.n, '0');
      await db.query('ROLLBACK TO SAVEPOINT open_wire');
      await assert.rejects(close(a, 'month', { ...closeArgs, cash: '574.01' }), /现金对账不符/);
      const preview = await close(a, 'month', closeArgs);
      await assert.rejects(close(a, 'sealMonth', ref(preview)), /自然人/);
      const result = await close(b, 'sealMonth', ref(preview));
      const { CASH, AR, AP, inventory, gross, operating, TRANSIT, CASH_TRANSIT } = result.data.summary;
      assert.equal(result.stage, 'SEALED');
      assert.deepEqual([CASH, AR, AP, inventory, gross, operating, TRANSIT, CASH_TRANSIT],
        ['57400','4000','6000','9814','15014','10214','0','0']);
      await db.query('ROLLBACK TO SAVEPOINT shop_close');
      const [rollback] = await db.query('SELECT count(*) AS n FROM r1_documents WHERE id IN ($1,$2)', [pending.id, result.id]);
      assert.equal(rollback.n, '0');
      console.log('R2_R31_R32_CLOSE=PASS warehouses=2 pending-wire=denied difference=denied self=denied cash=574 operating=102.14 simulation=rollback');
      console.log('R32_ACCRUAL=PASS original-period duplicate-reversal-rejected');
      console.log('R3_COUNTEREXAMPLES=PASS account-swap reversal recall dual-alert');
    });
  } finally {
    await ds.destroy();
  }
  console.log(
    'R3_RECONCILED=PASS cash=574 AR=40 AP=60 inventory=98.14 gross=150.14 expense=48 operating=102.14',
  );
  return { store, shop };
}
