import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
export async function tradingSuite({
  foreignProject,
  call,
  coldNode,
  fixture,
  user,
  grant,
  admin,
  approved,
  entry,
  site,
  secondary,
  outsider,
}) {
  const { dates } = require('./dist/r0/calendar.js'),
    { allocation, fixed } = require('./dist/r0/trade-store.js');
  assert.equal([0, 1, 2].map((i) => allocation(100n, 3, i, 1)).join(','), '33,34,33');
  assert.throws(() => fixed('1.1', 0));
  const timezone = new Date().getUTCHours() < 10 ? 'Asia/Vientiane' : 'America/New_York';
  const currency = 'CNY',
    company = await admin(
      entry('company', '经营闭环样本', { ...site, currency, digits: '2', timezone, registration: 'R2' }),
    );
  const a = await user('buyer02', 'trader01'),
    b = await user('checker02', 'trader02'),
    c = await user('cashier02', 'trader03');
  const perms =
    'read,attachment,credit,bank,confirm,inspect,release,sign,post,close,financeView,treasury,pay,settle,cost,buy,accept,sell,deliver,consume,packaging,receive,stock';
  await grant(a, perms + ',reverse,create,submit,breed,record,dispatch', company);
  await grant(b, perms + ',reverse,review', company);
  await grant(c, perms, company);
  const add = (k, name, data) => approved(a, b, entry(k, name, data, company));
  const station = await add('station', '经营场站', { timezone }),
    farm = await add('farm', '示例养殖场', { station, purpose: '养殖' });
  const warehouse = await add('warehouse', '示例综合仓', {
    station,
    purpose: '原料',
    owner: '仓管',
    category: '饲料与蛋品分区',
  });
  const position = async (purpose, local) =>
    add('location', purpose + '位', {
      local,
      zone: await add('zone', purpose + '区', { warehouse, purpose, local }),
    });
  const loc = await position('原料', 'F1'),
    raw = await position('待检', 'R1'),
    fg = await position('成品', 'E1');
  const other = await add('warehouse', '调入仓', {
    station,
    purpose: '原料',
    owner: '独立仓管',
    category: '饲料',
  });
  const dest = async (purpose) =>
    add('location', '调入' + purpose + '位', {
      local: 'X',
      zone: await add('zone', '调入' + purpose + '区', {
        warehouse: other,
        purpose,
        local: purpose === '待检' ? 'Q' : 'R',
      }),
    });
  const to = await dest('原料'),
    initLoc = await dest('待检');
  const house = await add('house', '示例一舍', { farm, type: 'LAYER', local: 'H01', capacity: '1500' });
  const m = await add('material', '合成饲料', {
    type: '饲料',
    unit: 'kg',
    purchaseUnit: '包',
    ratio: '10',
    expiry: '90',
    quality: '需检验',
  });
  const feed = await add('sku', '饲料十公斤', { material: m, barcode: 'TRADEF', use: '采购及生产领用' });
  const product = async (purpose) =>
    add('product', purpose + '蛋', { unit: '枚', purpose, quality: '需检验' });
  const p = await product('原料'),
    q = await product('成品');
  const grade = async (product, name) =>
    add('grade', name, { product, scheme: '标准', min: '50', max: '60' });
  const first = await grade(p, '原料 A'),
    second = await grade(q, '成品 A');
  const source = await add('source', '一舍自养', {
    farm,
    house,
    type: 'LAYER',
    grades: [first, second].join(','),
  });
  const pack = await add('pack', '双枚装', { pieces: '2', packs: '10', split: '否' });
  const rawSku = await add('sku', '示例原料', {
    product: p,
    grade: first,
    source,
    barcode: 'TRADER',
    use: '原料蛋',
  });
  const sku = await add('sku', '示例双枚装', {
    product: q,
    grade: second,
    source,
    pack,
    barcode: 'TRADEQ',
    use: '包装成品',
  });
  for (const [i, id] of [rawSku, sku].entries())
    await add('standard', '标准' + i, {
      sku: id,
      indicator: '合成指标',
      unit: '点',
      minimum: '1',
      maximum: '3',
      samples: '5',
      life: '90',
    });
  const rawStandard = (await call(a, 'view')).items.find(
    (i) => i.kind === 'standard' && i.data.sku === rawSku,
  );
  const criterion = await add('criterion', '复核指标', {
    standard: rawStandard.id,
    indicator: '附加测量',
    unit: '点',
    minimum: '1',
    maximum: '4',
  });
  const ten = await add('pack', '十枚装', { pieces: '10', packs: '10', split: '否' });
  const tenSku = await add('sku', '示例十枚装', {
    product: q,
    grade: second,
    source,
    pack: ten,
    barcode: 'TRADE10',
    use: '包装成品',
  });
  await add('standard', '十枚标准', {
    sku: tenSku,
    indicator: '合成指标',
    unit: '点',
    minimum: '1',
    maximum: '3',
    samples: '5',
    life: '90',
  });
  const party = await add('supplier', '示例供应商', {
    term: '30',
    settlement: '月结',
    bank: '模拟尾号1001',
    currency,
    type: '饲料',
  });
  const customer = await add('customer', '示例客户', { term: '15', credit: '150', currency, type: '批发' });
  const priceId = await add('price', '双枚批发', { sku, customer, channel: '批发', unitPrice: '2' });
  const driver = await add('driver', '示例司机', { license: '模拟资格', until: '2099-12-31' }),
    vehicle = await add('vehicle', '示例车辆', { plate: '模拟01', capacity: '1000' });
  const project = await add('project', '养殖项目', { leader: '合成' });
  const account = await add('cash', '试算账户', {
    currency,
    type: '现金',
    holder: '合成公司',
    bank: '模拟现金点01',
    purpose: '经营',
  });
  const proof = '合成验收凭据',
    reason = proof,
    ref = (d) => ({ id: d.id, version: d.version });
  const op = (u, op, data = {}, status = 200, origin) => call(u, 'ops', { op, ...data }, status, origin);
  const cmd = (u, task, data = {}, status = 200, origin) =>
    op(u, 'trade', { warehouse, task, proof, ...data }, status, origin);
  const board = () => call(a, 'tradeBoard', { warehouse });
  const expect = async (values) => {
    const { totals } = await board();
    for (const [k, v] of Object.entries(values)) assert.equal(totals[k], String(v), k);
  };
  const file = async (u) => (await call(u, 'upload', { company, content: pixel })).id;
  const fa = await file(a),
    fb = await file(b),
    fc = await file(c);
  const at = (m) => new Date(Date.now() - m * 60000).toISOString();
  const { inventory: day, production: prod } = dates(timezone, '21:00', new Date());
  const init = await op(a, 'opening', { location: raw, qty: 0, proof, file: fa });
  await op(b, 'approveOpening', ref(init));
  const flock = await op(
    b,
    'approveFlock',
    ref(
      await op(a, 'openFlock', {
        house,
        at: at(120),
        age: 154,
        qty: 1000,
        safe: at(130),
        origin: '合成期初',
        reason,
        file: fa,
      }),
    ),
  );
  const opening = await cmd(a, 'open', { account, amount: '200', file: fa });
  await cmd(a, 'approveOpen', ref(opening), 403);
  await cmd(b, 'approveOpen', ref(opening));
  if (process.env.R0_PACKAGE === 'core' && process.env.R0_PROOF_DIR && process.env.R0_CAPACITY !== '1') {
    const { writeFileSync } = await import('node:fs');
    const { createHash } = await import('node:crypto');
    const query = { id: fa, document: opening.id };
    const { mime, bytes } = await call(a, 'file', query);
    const digest = createHash('sha256').update(Buffer.from(bytes, 'base64')).digest('hex');
    assert.equal(digest, fixture(`SELECT encode(sha256(content),'hex') FROM r0_files WHERE id='${fa}'`));
    writeFileSync(process.env.R0_PROOF_DIR + '/original.json', JSON.stringify({ query, mime, digest }),
      { flag: 'wx', mode: 0o600 });
    console.log('T17_ORIGINAL=PASS document=t.open api=database');
  }
  await cmd(a, 'open', { account, amount: '200', file: fa }, 409);
  await call(outsider, 'tradeBoard', { warehouse }, 403);
  assert.ok(!(await call(a, 'opsBoard')).docs.some((d) => d.kind.startsWith('t.')));
  let offer;
  if (process.env.R0_PACKAGE === 'core' && process.env.R0_CAPACITY !== '1') {
    const disabledMaterial = await add('material', '采购禁用样本', {
      type: '饲料', unit: 'kg', purchaseUnit: '包', ratio: '25', expiry: '90', quality: '需检验',
    });
    const blockedFeed = await add('sku', '停用采购品', { material: disabledMaterial, barcode: 'TRADE-OFF', use: '采购及生产领用' });
    const blockedProject = await add('project', '停用样本', { leader: '合成' });
    const custodian = await user('sitehold', 'sitehold');
    await grant(custodian, 'read,freeze', company);
    for (const id of [disabledMaterial, blockedProject]) await call(custodian, 'freeze', { id, version: 1, reason });
    const seen = (await call(a, 'view')).items;
    assert.ok(seen.some(i => i.id === blockedFeed && !i.active));
    assert.ok(!seen.some(i => i.id === foreignProject));
    const requestCount = () => fixture("SELECT count(*) FROM r1_documents WHERE kind='t.request'");
    const count = requestCount();
    for (const bad of [{ sku: blockedFeed }, { project: blockedProject }, { project: foreignProject }]) {
      for (const node of [undefined, secondary]) {
        await cmd(a, 'request', { sku: feed, project, quantity: '10', ...bad }, 409, node);
      }
    }
    assert.equal(requestCount(), count);
    offer = { project, feed, foreignProject, blockedProject, blockedFeed };
  }
  const req = await cmd(
    b,
    'approveRequest',
    ref(await cmd(a, 'request', { sku: feed, project, quantity: '10' })),
  );
  const po = { ...ref(req), party, price: '1', kg: '100', gross: '100', tax: '0', freight: '0', file: fa };
  await cmd(a, 'order', { ...po, tax: '101' }, 409);
  const order = await cmd(b, 'approveOrder', ref(await cmd(a, 'order', po)));
  await cmd(a, 'order', po, 409);
  if (offer) {
    assert.equal(fixture(`SELECT count(*) FROM r1_documents d JOIN r0_records p ON p.id::text=d.data->'trade'->>'project'
      WHERE p.kind='project' AND p.id='${project}' AND p.company=d.company::text AND d.data->>'sku'='${feed}'
      AND ((d.kind='t.request' AND d.id='${req.id}') OR
        (d.kind='t.order' AND d.id='${order.id}' AND d.data->>'ref'='${req.id}'))`), '2');
    console.log('SITE_PO_LINK=PASS nodes=2 frozen-material=409 frozen-project=409 foreign-project=409 effects=0 project=' + project + ' request=' + req.id + ' order=' + order.id);
  }
  await expect({ CASH: 20000, AP: 0, STOCK: 0 });
  const arrive = async (kg, external, accepted = kg) => {
    const d = await cmd(a, 'arrival', { ...ref(order), production: day, location: loc, kg, external });
    return cmd(b, 'inspectBuy', { ...ref(d), kg: accepted, file: fb });
  };
  const firstArrival = await arrive('60', 'A60');
  await cmd(b, 'accept', ref(firstArrival), 403);
  const key = randomUUID(),
    receipt = await cmd(c, 'accept', { ...ref(firstArrival), key });
  assert.deepEqual(ref(await cmd(c, 'accept', { ...ref(firstArrival), key }, 200, secondary)), ref(receipt));
  await cmd(c, 'accept', ref(firstArrival), 409);
  const last = await arrive('42', 'B42', '40');
  await expect({ AP: 6000, STOCK: 6000 });
  fixture("ALTER TABLE r2_journal ADD CONSTRAINT fail_final_line CHECK(credit<>'AP') NOT VALID");
  try {
    await cmd(c, 'accept', ref(last), 503);
  } finally {
    fixture('ALTER TABLE r2_journal DROP CONSTRAINT fail_final_line');
  }
  assert.equal(fixture("SELECT count(*) FROM r1_documents WHERE kind='t.receipt'"), '1');
  const receipt2 = await cmd(c, 'accept', ref(last));
  const secondArrival = (await board()).docs.find((o) => o.id === last.id);
  assert.equal(secondArrival.data.trade.extra, '2000');
  await cmd(a, 'returnCustody', { ...ref(secondArrival), external: 'RETURN2' });
  await expect({ AP: 10000, STOCK: 10000 });
  const pay = async (debt, amount, external) => {
    const p = await cmd(a, 'payment', { ...ref(debt), account, amount });
    await cmd(a, 'approvePayment', ref(p), 403);
    const ap = await cmd(b, 'approvePayment', ref(p));
    await cmd(b, 'execute', { ...ref(ap), amount, external, file: fb }, 403);
    const body = { ...ref(ap), amount, external, file: fc, key: randomUUID() };
    const paid = await cmd(c, 'execute', body);
    assert.deepEqual(ref(await cmd(c, 'execute', body, 200, secondary)), ref(paid));
    await cmd(c, 'execute', { ...body, key: randomUUID() }, 409);
  };
  await cmd(a, 'payment', { ...ref(receipt), account, amount: '61' }, 409);
  await pay(receipt, '40', 'PAY40');
  await expect({ CASH: 16000, AP: 6000, STOCK: 10000 });
  console.log('R2_B02_B06_F01=PASS received=60000+40000g custodyReturned=2000g cash=160 AP=60 rollback=PASS');
  const feedLot = (await board()).lots.find((r) => +r.qty === 60000).lot;
  const issue = await cmd(a, 'issue', { lot: feedLot, location: loc, flock: flock.id, kg: '30' });
  const field = await cmd(b, 'fieldReceive', { ...ref(issue), kg: '30' });
  await cmd(b, 'fieldReceive', { ...ref(issue), kg: '1' }, 409);
  await cmd(a, 'consume', { ...ref(field), kg: '24' });
  await cmd(a, 'restore', { ...ref(field), kg: '2' });
  await cmd(a, 'restore', { ...ref(field), kg: '5' }, 409);
  await expect({ STOCK: 7200, FIELD: 400, CROP: 2400, TRANSIT: 0 });
  const report = await op(
    b,
    'confirmReport',
    ref(
      await op(a, 'report', {
        flock: flock.id,
        sku: rawSku,
        qty: 1000,
        broken: 0,
        abnormal: 0,
        total: 1000,
        shift: '早班',
        start: at(3),
        end: at(2),
        reason,
        proof,
      }),
    ),
  );
  const sent = await op(a, 'dispatch', {
    location: raw,
    proof,
    lines: [{ report: report.id, version: report.version, qty: 1000 }],
  });
  const locked = await op(b, 'lock', ref(await op(b, 'receive', { ...ref(sent), actual: [1000], proof })));
  await op(b, 'post', ref(await op(c, 'sign', { ...ref(locked), reason })));
  const release = async (lot, qty, location) => {
    const testInput = { type: '放行', qty, lot, location, proof, sample: 5, value: 2, file: fa };
    if (location === raw) await op(a, 'inspect', testInput, 409);
    const test = await op(a, 'inspect', { ...testInput, measures: { [criterion]: 2 } });
    await op(b, 'release', { ...ref(test), reason });
  };
  const rawLot = (await board()).lots.find((l) => l.sku === rawSku).lot;
  const cost = { flock: flock.id, production: prod, file: fa };
  await cmd(a, 'cost', cost, 409);
  await release(rawLot, 1000, raw);
  await cmd(b, 'approveCost', ref(await cmd(a, 'cost', cost)));
  await cmd(a, 'cost', cost, 409);
  const packOrder = await cmd(a, 'pack', {
    lot: rawLot,
    location: raw,
    target: fg,
    sku,
    qty: 100,
    loss: 2,
    external: 'PACK100',
  });
  await cmd(a, 'postPack', ref(packOrder), 403);
  assert.ok(!(await board()).lots.some((l) => l.sku === sku));
  await cmd(b, 'postPack', ref(packOrder));
  await cmd(b, 'postPack', ref(packOrder), 409);
  const productLot = (await board()).lots.find((l) => l.sku === sku);
  assert.equal(productLot.saleable, 0);
  await release(productLot.lot, 98, fg);
  assert.equal((await board()).lots.find((l) => l.sku === sku).saleable, 98);
  await expect({ STOCK: 9600, FIELD: 400, CROP: 0 });
  console.log('R2_COST=PASS feed=72000g field=4000g raw=900 packed=98 normalLoss=2');
  assert.ok((await call(a, 'opsBoard')).checklist.find((o) => o.warehouse === warehouse));
  const sale = await cmd(b, 'approveSale', ref(await cmd(a, 'sale', { priceId, qty: 60, external: 'SO60' })));
  await cmd(a, 'sale', { priceId, qty: 16, external: 'SO16' }, 409);
  const hold = { ...ref(sale), lot: productLot.lot, location: fg, qty: 60 };
  await cmd(a, 'reserve', { ...hold, qty: 59 }, 409);
  const competing = await Promise.all([
    cmd(a, 'reserve', hold, [200, 409]),
    cmd(c, 'reserve', hold, [200, 409], secondary),
  ]);
  assert.equal(competing.filter((o) => o.stage === 'POSTED').length, 1);
  assert.equal(competing.filter((o) => o.error).length, 1);
  const reserve = competing.find((o) => o.stage === 'POSTED');
  const segments = (await board()).lots.filter((l) => l.lot === productLot.lot);
  assert.deepEqual(segments.map((l) => [l.status, Number(l.qty)]).sort(), [
    ['AVAILABLE', 38],
    ['RESERVED', 60],
  ]);
  console.log('R2_RESERVE_RACE=PASS concurrent=2 posted=1 reserved=60 available=38');
  const load = await cmd(a, 'load', { ...ref(reserve), qty: 60, driver, vehicle, external: 'LOAD60' });
  await cmd(a, 'ship', ref(load), 403);
  const ship = await cmd(b, 'ship', ref(load));
  await expect({ AR: 0, TRANSIT: 147, SALES: 0 });
  const sign = { ...ref(ship), qty: 60, file: fc, external: 'SIGNED60' };
  const signed = await cmd(c, 'signed', sign);
  await cmd(c, 'signed', sign, 409);
  await expect({ AR: 12000, COGS: 147, SALES: 12000, inventory: 9853, TRANSIT: 0 });
  const { internationalSuite } = await import('./international-suite.mjs');
  const single = /^3[1-7]$/.test(process.env.R0_PACKAGE) ? process.env.R0_PACKAGE : '';
  const core = process.env.R0_PACKAGE === 'core' || !!single;
  const afterCollection = core
    ? null
    : await internationalSuite({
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
        admin,
        approved,
        entry,
        site,
        pixel,
        user,
      });
  await pay(signed, '80', 'COLLECT80');
  await afterCollection?.();
  await expect({ CASH: 24000, AR: 4000, AP: 6000, gross: 11853, inventory: 9853 });
  assert.equal(
    fixture(`SELECT sum(b.qty) FROM inv_batches b JOIN r1_lots l ON l.id=b.lot WHERE l.sku='${sku}'`),
    '38',
  );
  assert.equal(
    fixture(`SELECT sum(b.qty) FROM inv_batches b JOIN r1_lots l ON l.id=b.lot WHERE l.sku='${feed}'`),
    '72000',
  );
  assert.equal(
    fixture('SELECT count(*) FROM r2_journal j LEFT JOIN r1_steps s USING(doc,version) WHERE s.doc IS NULL'),
    '0',
  );
  console.log('R2_S01_F02_F03=PASS signed=60 stock=38 cash=240 AR=40 AP=60 inventory=98.53 gross=118.53');
  await cmd(a, 'month', { period: day.slice(0, 7), file: fa, cash: '240' }, 409);
  const started = performance.now();
  const reads = await Promise.all(
    Array.from({ length: 24 }, async (_, i) => {
      const start = performance.now();
      const snapshot = await call(
        i % 2 ? a : b,
        'tradeBoard',
        { warehouse },
        200,
        i % 2 ? secondary : undefined,
      );
      assert.equal(snapshot.totals.inventory, '9853');
      return Math.round(performance.now() - start);
    }),
  );
  reads.sort((a, b) => a - b);
  console.log(
    'R2_READ_BURST=PASS requests=24 elapsedMs=' +
      Math.round(performance.now() - started) +
      ' p95Ms=' +
      reads[22] +
      ' maxMs=' +
      reads[23],
  );
  const picker = await user('picker03', 'picker-r2');
  await grant(picker, 'read,post', company);
  const limited = await call(picker, 'tradeBoard', { warehouse });
  assert.ok(!limited.totals && !limited.facts && limited.docs.some((d) => d.kind === 't.sale'));
  assert.ok(limited.docs.every((d) => !d.data.trade.cost && !d.data.trade.amount && !d.data.trade.price));
  assert.equal(
    (await call(outsider, 'view')).trend.some((v) => v.id === account),
    false,
  );
  await grant(picker, 'read,buy', company);
  const buyerOnly = await call(picker, 'tradeBoard', { warehouse });
  assert.ok(buyerOnly.docs.some((d) => d.kind === 't.order' && d.data.trade.amount));
  assert.ok(
    buyerOnly.docs
      .filter((d) => d.kind === 't.sale')
      .every((d) => !d.data.trade.amount && !d.data.trade.price),
  );
  await grant(picker, 'read,treasury', company);
  const cashierOnly = await call(picker, 'tradeBoard', { warehouse });
  assert.ok(!cashierOnly.facts && !cashierOnly.totals);
  const cashierSale = cashierOnly.docs.find((d) => d.id === signed.id);
  assert.equal(cashierSale.open, '4000');
  assert.ok(!cashierSale.data.trade.cost && !cashierSale.data.trade.price && !cashierSale.data.proof);
  console.log('R2_FINANCE_VIEW=PASS treasury-only=no-journal');
  await grant(picker, 'read,financeView', company);
  await grant(picker, 'read', company, '拒绝', project);
  const withoutProject = await call(picker, 'tradeBoard', { warehouse });
  assert.ok(
    !withoutProject.facts &&
      !withoutProject.totals &&
      !withoutProject.docs.some((d) => d.kind === 't.receipt'),
  );
  console.log('R2_TRADE_MASK=PASS');
  const { issueSimulation, portfolio } = await import('./portfolio-suite.mjs');
  if (!core || single === '35' || single === '37')
    for (const actor of [a, b, c])
      await grant(
        actor,
        'read,sensitive,export,capital,capitalReview,capitalPay,capitalView,capitalSign,bi,biSign,biExport',
        company,
      );
  const { database, locked: transaction } = require('./dist/r0/core.js'),
    { load: catalog } = require('./dist/r0/workflow.js'),
    { Operations, plus } = require('./dist/r0/operations-store.js');
  const { trade, tradeBoard } = require('./dist/r0/trading.js'),
    { daily, scheduled } = require('./dist/r0/daily.js');
  const ds = await database().initialize();
  try {
    await transaction(ds, async (db) => {
      const cat = await catalog(db);
      const simulated = async (u, task, data = {}, time = at(0)) => {
        const [actor] = await db.query('SELECT id,person,office FROM r0_users WHERE id=$1', [u.id]);
        const action = ['preview', 'seal'].includes(task) ? task : 'trade';
        const x = await new Operations(
          db,
          cat,
          actor,
          { warehouse, op: action, key: randomUUID(), task, proof, reason, ...data },
          randomUUID(),
        ).init();
        x.now = new Date(time);
        return task === 'board' ? tradeBoard(x) : action === 'trade' ? trade(x) : daily(x);
      };
      await db.query('SAVEPOINT adjust');
      if (core) {
        const { stock } = require('./dist/r0/stock.js');
        const time = at(0);
        const move = async (u, op, data) => {
          const [actor] = await db.query('SELECT id,person,office FROM r0_users WHERE id=$1', [u.id]);
          const x = await new Operations(db, cat, actor, { op, ...data, key: randomUUID() }, randomUUID()).init();
          x.now = new Date(time);
          return stock(x);
        };
        const balances = () => db.query('SELECT status,qty::int FROM inv_batches WHERE lot=$1 AND qty<>0 ORDER BY status', [productLot.lot]);
        const before = await balances();
        assert.deepEqual(before, [{ status: 'AVAILABLE', qty: 38 }]);
        await db.query('SAVEPOINT finished_hold');
        try {
          const freeze = await move(a, 'inspect', { type: '冻结', lot: productLot.lot, location: fg, qty: 38, proof, file: fa });
          await move(b, 'release', { ...ref(freeze), reason });
          const frozen = [{ status: 'FROZEN', qty: 38 }];
          assert.deepEqual(await balances(), frozen);
          const rows = (await simulated(a, 'board', {}, time)).lots.filter(l => l.lot === productLot.lot);
          assert.equal(rows.reduce((n, r) => n + Number(r.qty), 0), 38);
          assert.ok(rows.every(r => !r.saleable && r.status !== 'RESERVED'));
          const candidate = await simulated(a, 'sale', { priceId, qty: 20, external: 'W06' }, time);
          const target = await simulated(b, 'approveSale', ref(candidate), time);
          const count = () => db.query("SELECT count(*) AS legs,(SELECT count(*) FROM r1_documents WHERE kind='t.reserve') AS reservations FROM inv_ledger");
          const prior = await count();
          await assert.rejects(simulated(a, 'reserve', {
            ...ref(target), lot: productLot.lot, location: fg, qty: 20,
          }, time), /不足/);
          assert.deepEqual(await count(), prior);
          assert.deepEqual(await balances(), frozen);
        } finally {
          await db.query('ROLLBACK TO SAVEPOINT finished_hold');
        }
        assert.deepEqual(await balances(), before);
        await db.query('SAVEPOINT five_states');
        try {
          const sale = await simulated(a, 'sale', { priceId, qty: 20, external: 'FIVE' }, time);
          const approved = await simulated(b, 'approveSale', ref(sale), time);
          const held = await simulated(a, 'reserve', {
            ...ref(approved), lot: productLot.lot, location: fg, qty: 10,
          }, time);
          for (const [type, qty] of [['冻结', 8], ['退回复检', 4], ['隔离破损', 2]]) {
            const request = await move(a, 'inspect', { type, lot: productLot.lot, location: fg, qty, proof, file: fa });
            await move(b, 'release', { ...ref(request), reason });
          }
          const expected = [
            { status: 'AVAILABLE', qty: 20 }, { status: 'DAMAGED', qty: 2 }, { status: 'FROZEN', qty: 4 },
            { status: 'QUARANTINE', qty: 2 }, { status: 'RESERVED', qty: 10 },
          ];
          const reconcile = async (states) => {
            assert.deepEqual(await balances(), states);
            assert.deepEqual(await db.query('SELECT status,sum(qty)::int qty FROM inv_ledger WHERE lot=$1 GROUP BY status HAVING sum(qty)<>0 ORDER BY status', [productLot.lot]), states);
            const rows = (await simulated(a, 'board', {}, time)).lots.filter(l => l.lot === productLot.lot && +l.qty);
            assert.deepEqual(rows.map(l => [l.status, +l.qty, +l.saleable]).sort(),
              states.map(s => [s.status, s.qty, s.status === 'AVAILABLE' ? s.qty : 0]));
          };
          await reconcile(expected);
          const loading = { ...ref(held), driver, vehicle, external: 'FIVELOAD' };
          await assert.rejects(simulated(a, 'load', { ...loading, qty: 12 }, time), /预留不足/);
          const load = await simulated(a, 'load', { ...loading, qty: 10 }, time);
          await assert.rejects(simulated(a, 'ship', ref(load), time), /自然人/);
          await reconcile(expected);
          await simulated(b, 'ship', ref(load), time);
          await reconcile(expected.slice(0, -1));
        } finally {
          await db.query('ROLLBACK TO SAVEPOINT five_states');
        }
        assert.deepEqual(await balances(), before);
        console.log('SITE_FIVE=PASS physical=38 available=20 damaged=2 frozen=4 quarantine=2 reserved=10 load12=denied shipped=10 left=28 rollback=38 lot=' + productLot.lot);
        console.log('SITE_HOLD=PASS physical=38 frozen=38 saleable=0 reserved=0 new-allocation=denied restored=38 lot=' + productLot.lot);
      }
      const apLines = [
        { ...ref(receipt), amount: '20' },
        { ...ref(receipt2), amount: '40' },
      ];
      const requestSplit = (lines, amount = '60') =>
        simulated(a, 'payment', { account, amount, allocations: lines });
      await assert.rejects(requestSplit([apLines[0], apLines[0]], '40'), /重复/);
      await assert.rejects(requestSplit(apLines, '59'), /合计/);
      await assert.rejects(requestSplit([{ ...apLines[0], amount: '21' }, apLines[1]], '61'), /余额/);
      const multi = await requestSplit(apLines);
      const reserved = await simulated(b, 'approvePayment', ref(multi));
      await assert.rejects(simulated(a, 'payment', { ...ref(receipt2), account, amount: '1' }), /余额/);
      const done = await simulated(c, 'execute', {
        ...ref(reserved),
        amount: '60',
        external: 'BATCH60',
        file: fc,
      });
      const paidView = await simulated(a, 'board');
      assert.equal(paidView.totals.AP, '0');
      assert.equal(paidView.totals.CASH, '18000');
      const allocationFacts = paidView.facts.filter((f) => f.doc === done.id);
      assert.deepEqual(
        allocationFacts.map((f) => [f.debt, f.amount]),
        [
          [receipt.id, '2000'],
          [receipt2.id, '4000'],
        ],
      );
      await assert.rejects(
        simulated(c, 'execute', { ...ref(reserved), amount: '60', external: 'BATCH60', file: fc }),
      );
      const undo = await simulated(a, 'reverseApply', ref(done));
      await assert.rejects(simulated(a, 'reversePayment', { ...ref(undo), external: 'UNDOSPLIT', file: fa }));
      await simulated(b, 'reversePayment', { ...ref(undo), external: 'UNDOSPLIT', file: fb });
      assert.equal((await simulated(a, 'board')).totals.AP, '6000');
      assert.equal((await simulated(a, 'board')).totals.CASH, '24000');
      await assert.rejects(simulated(a, 'reverseApply', ref(done)));
      console.log('R2_CORE_REVERSE=PASS AP=60 cash=240 duplicate=denied');
      await db.query('ROLLBACK TO SAVEPOINT adjust');
      console.log('R2_ALLOCATION=PASS 20+40=60 AP=0 cash=180 held=guarded replay=denied rollback=PASS');
      const originalPayment = (await simulated(a, 'board')).docs.find(
        (d) => d.kind === 't.payment' && d.data.ref === receipt.id,
      );
      const originalUndo = await simulated(a, 'reverseApply', ref(originalPayment));
      await simulated(b, 'reversePayment', { ...ref(originalUndo), file: fb, external: 'BANK-REV-40' });
      const afterOriginal = (await simulated(a, 'board')).totals;
      assert.equal(afterOriginal.AP, '10000');
      assert.equal(afterOriginal.CASH, '28000');
      const allDebt = await requestSplit(
        [
          { ...ref(receipt), amount: '60' },
          { ...ref(receipt2), amount: '40' },
        ],
        '100',
      );
      const signAll = await simulated(b, 'approvePayment', ref(allDebt));
      await simulated(c, 'execute', { ...ref(signAll), amount: '100', file: fc, external: 'BANK-BOTH-100' });
      const fullyCleared = (await simulated(a, 'board')).totals;
      assert.equal(fullyCleared.AP, '0');
      assert.equal(fullyCleared.CASH, '18000');
      await db.query('ROLLBACK TO SAVEPOINT adjust');
      console.log('R2_N15=PASS reverse=40 AP=100 one-receipt=60+40 AP-end=0');
      const purchaseBack = async (qty, external) => {
        const apply = await simulated(a, 'purchaseBack', { ...ref(receipt), file: fa, external, kg: qty });
        return simulated(b, 'approveReturn', ref(apply));
      };
      await purchaseBack('10', 'RETURN10');
      assert.equal((await simulated(a, 'board')).totals.AP, '5000');
      await db.query('ROLLBACK TO SAVEPOINT adjust');
      const full = await simulated(a, 'payment', { ...ref(receipt), account, amount: '20' });
      const agree = await simulated(b, 'approvePayment', ref(full));
      await simulated(c, 'execute', { ...ref(agree), amount: '20', external: 'FULL20', file: fc });
      const dueIn = await purchaseBack('10', 'PAID10');
      const paidBack = (await simulated(a, 'board')).totals;
      assert.deepEqual([paidBack.AP, paidBack.DUE_IN, paidBack.CASH], ['4000', '1000', '22000']);
      const dueReq = await simulated(a, 'payment', { ...ref(dueIn), account, amount: '10' });
      const dueOk = await simulated(b, 'approvePayment', ref(dueReq));
      const receivedBack = await simulated(c, 'execute', {
        ...ref(dueOk),
        amount: '10',
        file: fc,
        external: 'BANK-BACK10',
      });
      const revertDue = await simulated(a, 'reverseApply', ref(receivedBack));
      await simulated(b, 'reversePayment', { ...ref(revertDue), file: fb, external: 'BANK-BACK10-REV' });
      assert.equal((await simulated(a, 'board')).totals.DUE_IN, '1000');
      assert.equal((await simulated(a, 'board')).totals.CASH, '22000');
      await db.query('ROLLBACK TO SAVEPOINT adjust');
      const so = await simulated(a, 'sale', { priceId, qty: 20, external: 'PART20' });
      const approvedSale = await simulated(b, 'approveSale', ref(so));
      const held = await simulated(a, 'reserve', {
        ...ref(approvedSale),
        qty: 20,
        lot: productLot.lot,
        location: fg,
      });
      for (const i of [1, 2]) {
        const truck = await simulated(a, 'load', {
          ...ref(held),
          qty: 10,
          driver,
          vehicle,
          external: 'TRIP' + i,
        });
        const shipment = await simulated(b, 'ship', ref(truck));
        await simulated(c, 'signed', {
          ...ref(shipment),
          qty: i === 1 ? 8 : 10,
          file: fc,
          external: 'PART-' + i,
        });
        if (i === 1) await simulated(c, 'back', { ...ref(shipment), qty: 2, file: fc, external: 'REFUSED2' });
      }
      const partial = await simulated(a, 'board');
      assert.deepEqual([partial.totals.AR, partial.totals.TRANSIT], ['7600', '0']);
      assert.ok(
        partial.lots.some((l) => l.lot === productLot.lot && l.status === 'QUARANTINE' && +l.qty === 2),
      );
      console.log('R2_B04_S02=PASS return-credit=10 paid-refund=10 split-signed=8+10 refused=2');
      await db.query('ROLLBACK TO SAVEPOINT adjust');
      const { stock } = require('./dist/r0/stock.js');
      const openOther = async (u, op, data) => {
        const [actor] = await db.query('SELECT id,person,office FROM r0_users WHERE id=$1', [u.id]);
        const x = await new Operations(
          db,
          cat,
          actor,
          { op, key: randomUUID(), ...data },
          randomUUID(),
        ).init();
        return stock(x);
      };
      const multiple = await openOther(a, 'opening', {
        location: initLoc,
        qty: 2,
        sku: rawSku,
        production: day,
        openingLots: [{ sku: rawSku, qty: 3, production: day }],
        proof,
        file: fa,
      });
      await openOther(b, 'approveOpening', ref(multiple));
      const [check] = await db.query(
        'SELECT count(*) AS lines,sum(qty) AS qty FROM r1_lots WHERE warehouse=$1',
        [other],
      );
      assert.deepEqual(check, { lines: '2', qty: '5' });
      await db.query('ROLLBACK TO SAVEPOINT adjust');
      console.log('R1_MULTI_OPENING_CRITERIA=PASS');
      const seed = await openOther(a, 'opening', { location: initLoc, qty: 0, proof, file: fa });
      await openOther(b, 'approveOpening', ref(seed));
      const plan = await simulated(a, 'transfer', { lot: feedLot, location: loc, target: to, kg: '10' });
      const outbound = await simulated(b, 'transferOut', ref(plan));
      await db.query('SAVEPOINT expired_transport');
      const stale = await simulated(
        a,
        'transferIn',
        { ...ref(outbound), warehouse: other, kg: '9', external: 'EXPIRED9' },
        at(-600 * 1440),
      );
      assert.equal(stale.data.trade.status, 'QUARANTINE');
      await db.query('ROLLBACK TO SAVEPOINT expired_transport');
      console.log('R2_LATE_TRANSIT=PASS');
      await simulated(a, 'transferIn', { ...ref(outbound), warehouse: other, kg: '9', external: 'ARRIVE9' });
      assert.equal((await simulated(a, 'board')).totals.TRANSIT, '100');
      await assert.rejects(
        simulated(a, 'transferIn', { ...ref(outbound), warehouse: other, kg: '9', external: 'ARRIVE9' }),
      );
      await simulated(a, 'transferIn', { ...ref(outbound), warehouse: other, kg: '1', external: 'ARRIVE1' });
      assert.equal((await simulated(a, 'board')).totals.TRANSIT, '0');
      assert.equal((await simulated(a, 'board')).totals.inventory, '9853');
      await db.query('ROLLBACK TO SAVEPOINT adjust');
      const expiredIssue = await simulated(a, 'issue', {
        lot: feedLot,
        location: loc,
        kg: '1',
        flock: flock.id,
      });
      const late = await simulated(b, 'fieldReceive', { ...ref(expiredIssue), kg: '1' }, at(-600 * 1440));
      assert.equal(late.data.trade.status, 'QUARANTINE');
      await assert.rejects(simulated(a, 'consume', { ...ref(late), kg: '1' }, at(-600 * 1440)));
      await db.query('ROLLBACK TO SAVEPOINT adjust');
      console.log('R2_FIELD_LATE=PASS expired=quarantine consumed=0');
      const roll = await simulated(a, 'count', { lot: feedLot, location: loc, kg: '28', file: fa });
      await assert.rejects(
        simulated(a, 'issue', { lot: feedLot, location: loc, kg: '1', flock: flock.id }),
        /盘点冻结/,
      );
      await simulated(b, 'approveCount', ref(roll));
      assert.equal((await simulated(b, 'board')).totals.LOSS, '200');
      await assert.rejects(simulated(b, 'approveCount', ref(roll)));
      await db.query('ROLLBACK TO SAVEPOINT adjust');
      const risk = await simulated(b, 'recall', { lot: rawLot, external: 'MOCK-RECALL' });
      const recalled = await simulated(b, 'board');
      assert.equal(recalled.traces[0].sales[0].party, customer);
      assert.equal(recalled.traces[0].sales[0].qty, 60);
      assert.equal(risk.data.trade.sold, '60');
      assert.equal(
        recalled.lots.filter((l) => l.status === 'FROZEN').reduce((s, l) => s + Number(l.qty), 0),
        938,
      );
      await assert.rejects(
        simulated(a, 'pack', {
          lot: rawLot,
          location: raw,
          target: fg,
          sku,
          qty: 100,
          loss: 2,
          external: 'RECALLED',
        }),
        /召回/,
      );
      const evidence = { ...ref(risk), file: fa, external: 'RECOVER-60' };
      await assert.rejects(simulated(a, 'requestRecovery', evidence), /未核验通知/);
      await assert.rejects(simulated(a, 'notifyRecall', { ...evidence, ticket: ship.id }), /不属于/);
      const notify = { ...ref(risk), file: fa, external: 'NOTICE-60', ticket: signed.id };
      const canRecall = cat.can.bind(cat);
      cat.can = (actor, right, item) =>
        item.kind === 'cash' && right === 'release' ? false : canRecall(actor, right, item);
      const notice = await simulated(a, 'notifyRecall', notify);
      await assert.rejects(simulated(a, 'notifyRecall', notify), /已登记通知/);
      await assert.rejects(simulated(a, 'ackRecall', ref(notice)), /自然人/);
      try {
        cat.can = (actor, right, item) =>
          actor.id === a.id && item.id === customer && right === 'read'
            ? false
            : canRecall(actor, right, item);
        await assert.rejects(simulated(b, 'ackRecall', ref(notice)), /查阅权限/);
        const masked = await simulated(a, 'board');
        assert.ok(!masked.docs.some((d) => d.id === notice.id) && !masked.traces[0].sales.length);
      } finally {
        cat.can = canRecall;
      }
      await simulated(b, 'ackRecall', ref(notice));
      await assert.rejects(simulated(a, 'requestRecovery', evidence), /未收回/);
      let recallDebt;
      for (const qty of [10, 50]) {
        const request = await simulated(a, 'return', {
          ...ref(signed),
          qty,
          file: fa,
          external: 'COLLECT-' + qty,
        });
        recallDebt = await simulated(b, 'approveReturn', ref(request));
        if (qty === 10) await assert.rejects(simulated(a, 'requestRecovery', evidence), /未收回/);
      }
      const recovery = await simulated(a, 'requestRecovery', evidence);
      await assert.rejects(simulated(a, 'verifyRecovery', ref(recovery)), /自然人/);
      const verified = await simulated(c, 'verifyRecovery', ref(recovery));
      assert.equal(verified.stage, 'APPROVED');
      assert.equal(verified.data.qty, 998);
      assert.equal(verified.data.trade.loss, '2');
      await assert.rejects(simulated(a, 'requestRecovery', evidence), /已核结/);
      const afterRecall = await simulated(b, 'board');
      assert.equal(afterRecall.traces[0].sales[0].qty, 0);
      assert.equal(afterRecall.traces[0].sales[0].notice, 'APPROVED');
      assert.equal(afterRecall.totals.DUE_OUT, '8000');
      assert.equal(afterRecall.totals.CASH, '24000');
      assert.equal(
        afterRecall.lots.filter((l) => l.status === 'FROZEN').reduce((s, l) => s + Number(l.qty), 0),
        938,
      );
      assert.ok(
        afterRecall.lots.some(
          (l) => l.lot === productLot.lot && l.status === 'QUARANTINE' && Number(l.qty) === 60,
        ),
      );
      console.log(
        'R2_RECALL_RECOVERY=PASS notices=1 returned=10+50 quarantined=60 frozen=938 loss=2 refund-due=80',
      );
      const recallPay = { ...ref(recallDebt), account, amount: '80' };
      await assert.rejects(simulated(a, 'payment', { ...recallPay, amount: '81' }), /余额/);
      const refundRequest = await simulated(a, 'payment', recallPay);
      await assert.rejects(simulated(a, 'approvePayment', ref(refundRequest)), /自然人/);
      const confirmed = await simulated(b, 'approvePayment', ref(refundRequest));
      const refundArgs = { ...ref(confirmed), amount: '80', file: fc, external: 'RECALL-REFUND-80' };
      await simulated(c, 'execute', refundArgs);
      await assert.rejects(simulated(c, 'execute', refundArgs));
      const [balances] = await db.query(
        `WITH legs AS (SELECT debit AS book,amount AS n FROM r2_journal WHERE company=$1
           UNION ALL SELECT credit,-amount FROM r2_journal WHERE company=$1)
         SELECT sum(n) FILTER(WHERE book='CASH')::int AS cash,
           sum(n) FILTER(WHERE book='AR')::int AS ar, sum(n) FILTER(WHERE book='DUE_OUT')::int AS due,
           sum(n) FILTER(WHERE book='SALES')::int AS sale, sum(n) FILTER(WHERE book='COGS')::int AS cost,
           sum(n) FILTER(WHERE book IN ('FIELD','CROP','STOCK','TRANSIT'))::int AS inventory FROM legs`,
        [company],
      );
      assert.deepEqual(balances, { cash: 16000, ar: 0, due: 0, sale: 0, cost: 0, inventory: 10000 });
      console.log('R2_RECALL_REFUND=PASS cash=160 AR=0 due=0 sales=0 cogs=0 inventory=100 over=blocked replay=blocked');
      await db.query('ROLLBACK TO SAVEPOINT adjust');
      console.log('R2_IV04_IV05_RECALL=PASS transfer=10/9+1 loss=2kg frozen=938 sold=60');
      const workPlan = await simulated(a, 'pack', {
        lot: rawLot,
        location: raw,
        target: fg,
        sku: tenSku,
        qty: 100,
        loss: 2,
        external: 'WIP100',
      });
      const work = await simulated(b, 'postPack', ref(workPlan));
      const split = await db.query(
        'SELECT l.qty,v.amount FROM r1_lots l JOIN r2_values v ON l.id=v.lot WHERE l.doc=$1 ORDER BY l.line',
        [work.id],
      );
      assert.deepEqual(split, [
        { qty: 90, amount: '220' },
        { qty: 8, amount: '20' },
      ]);
      const remake = {
        lot: work.data.trade.wipLot,
        location: fg,
        target: fg,
        sku,
        qty: 8,
        loss: 0,
        external: 'CONTINUE8',
      };
      await assert.rejects(simulated(a, 'pack', { ...remake, qty: 6 }), /整批/);
      const approved = await simulated(a, 'pack', remake);
      const redone = await simulated(b, 'postPack', ref(approved));
      const continuation = await db.query(
        'SELECT v.amount,b.status,b.qty::int FROM r2_values v JOIN inv_batches b ON b.lot=v.lot WHERE v.lot=$1',
        [redone.data.trade.child],
      );
      assert.deepEqual(continuation, [{ amount: '20', status: 'QUARANTINE', qty: 8 }]);
      await assert.rejects(simulated(a, 'pack', { ...remake, external: 'DOUBLE8' }), /不足/);
      await db.query('ROLLBACK TO SAVEPOINT adjust');
      console.log('R2_WIP=PASS 90/8 value=2.20/0.20 continuation=4x2 quarantine');
      for (const qty of [10, 30]) {
        const ask = await simulated(a, 'return', { ...ref(signed), qty, file: fa, external: 'S05-' + qty });
        await assert.rejects(simulated(a, 'approveReturn', ref(ask)), /自然人/);
        const back = await simulated(b, 'approveReturn', ref(ask));
        const after = await simulated(a, 'board');
        assert.equal(after.totals.AR, qty === 10 ? '2000' : '0');
        assert.equal(after.totals.DUE_OUT, qty === 10 ? '0' : '2000');
        assert.equal(after.totals.CASH, '24000');
        assert.ok(
          after.lots.some((r) => r.status === 'QUARANTINE' && r.lot === productLot.lot && +r.qty === qty),
        );
        if (qty === 30) {
          const req = await simulated(a, 'payment', { ...ref(back), account, amount: '20' });
          const ok = await simulated(b, 'approvePayment', ref(req));
          const refund = await simulated(c, 'execute', {
            ...ref(ok),
            amount: '20',
            file: fc,
            external: 'REFUND20',
          });
          assert.equal((await simulated(c, 'board')).totals.CASH, '22000');
          await assert.rejects(
            simulated(c, 'execute', { ...ref(ok), amount: '20', file: fc, external: 'REFUND20' }),
          );
          const reversal = await simulated(a, 'reverseApply', ref(refund));
          await simulated(b, 'reversePayment', { ...ref(reversal), file: fb, external: 'REVOKE-REFUND20' });
          const returned = (await simulated(a, 'board')).totals;
          assert.equal(returned.CASH, '24000');
          assert.equal(returned.DUE_OUT, '2000');
          console.log('R2_REVERSE_REFUNDS=PASS DUE_IN=10 DUE_OUT=20');
        }
        await db.query('ROLLBACK TO SAVEPOINT adjust');
      }
      console.log('R2_S05=PASS isolated-rollback AR=20 or refund=20');
      const period = day.slice(0, 7),
        next = new Date(Date.UTC(+period.slice(0, 4), +period.slice(5), 1, 12)),
        end = plus(next.toISOString().slice(0, 10), -1);
      const args = { period, file: fa, cash: '240' };
      await assert.rejects(simulated(a, 'month', args, next), /日结/);
      await scheduled(db, cat, next);
      for (let when = day; when <= end; when = plus(when, 1)) {
        const d = await simulated(a, 'preview', { day: when }, next);
        assert.deepEqual(d.data.summary.byUnit, { g: 72000, 枚: 938 });
        await simulated(b, 'seal', ref(d), next);
      }
      // Backdate neither the server clock nor a transaction. Use the same simulation
      // time as the signed debt to put a real pending collection into this period.
      await db.query('SAVEPOINT outstanding');
      const outstanding = await simulated(a, 'payment', { ...ref(signed), account, amount: '40' });
      const accepted = await simulated(b, 'approvePayment', ref(outstanding));
      assert.equal(accepted.stage, 'APPROVED');
      await assert.rejects(simulated(a, 'month', args, next), /未处理来源或待执行资金/);
      const [unposted] = await db.query('SELECT count(*) AS n FROM r2_journal WHERE doc=$1', [outstanding.id]);
      assert.equal(unposted.n, '0');
      const unchanged = (await simulated(a, 'board')).totals;
      assert.deepEqual([unchanged.CASH, unchanged.AR, unchanged.AP], ['24000', '4000', '6000']);
      await db.query('ROLLBACK TO SAVEPOINT outstanding');
      console.log('R2_MONTH_PENDING=PASS approved=40 journal=0 close=denied cash=240 AR=40 AP=60 simulation=1');
      const preview = await simulated(a, 'month', args, next);
      await assert.rejects(simulated(a, 'sealMonth', ref(preview), next), /自然人/);
      const sealed = await simulated(b, 'sealMonth', ref(preview), next);
      assert.equal(sealed.data.summary.CASH, '24000');
      assert.equal(sealed.data.summary.lotValues[productLot.lot], '93');
      assert.equal(sealed.data.summary.lotValues[rawLot], '2160');
      const snapshot = JSON.stringify(sealed.data.summary);
      const readVersion =
        core && single !== '37'
          ? null
          : await issueSimulation({
              db,
              cat,
              Operations,
              next,
              period,
              a,
              b,
              warehouse,
              proof,
              ref,
            });
      await assert.rejects(simulated(a, 'payment', { ...ref(signed), account, amount: '40' }), /封存/);
      const request = await simulated(a, 'payment', { ...ref(signed), account, amount: '40' }, next);
      const authorized = await simulated(b, 'approvePayment', ref(request), next);
      await simulated(c, 'execute', { ...ref(authorized), file: fc, external: 'NEXT40', amount: '40' }, next);
      const following = await simulated(a, 'board', {}, next);
      assert.equal(following.totals.CASH, '28000');
      assert.equal(following.totals.AR, '0');
      await readVersion?.(false);
      assert.equal(JSON.stringify(following.docs.find((o) => o.id === sealed.id).data.summary), snapshot);
      if (process.env.R0_ISSUE_DRILL === '1') {
        assert.equal(single, '37');
        assert.ok(readVersion);
        console.log('R37_ISSUE_DRILL=PASS simulated-period=1 persisted=1 next=280/0');
        return;
      }
      await assert.rejects(simulated(c, 'reopen', ref(sealed), next), /授权/);
      const reopen = await simulated(a, 'reopen', ref(sealed), next);
      await simulated(b, 'approveReopen', ref(reopen), next);
      const resealed = await simulated(b, 'sealMonth', ref(await simulated(a, 'month', args, next)), next);
      assert.equal(resealed.data.summary.CASH, '24000');
      assert.equal(resealed.data.summary.AR, '4000');
      await readVersion?.(true);
      await db.query('ROLLBACK TO SAVEPOINT adjust');
      console.log('R2_F02_F05_SIMULATION=PASS sealed=240/40 next=280/0 snapshot=unchanged reverse=resealed');
    });
  } finally {
    await ds.destroy();
  }
  if (process.env.R0_ISSUE_DRILL === '1') return { a, b, c, warehouse };
  if (single) {
    const { singleTrial } = await import('./single-trial.mjs');
    await singleTrial({
      module: single,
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
      customer,
      account,
      fc,
    });
    return { a, b, c, warehouse };
  }
  if (core) {
    let unreserved;
    if (process.env.R0_CAPACITY !== '1') {
      const orders = [];
      for (const external of ['SO-RACE-A', 'SO-RACE-B']) {
        const order = await cmd(a, 'sale', { priceId, qty: 20, external });
        orders.push(await cmd(b, 'approveSale', ref(order)));
      }
      const bodies = orders.map(o => ({ ...ref(o), lot: productLot.lot, location: fg, qty: 20, key: randomUUID() }));
      const callers = [a, c];
      const lotBalance = () => fixture(`SELECT status,qty FROM inv_batches WHERE lot='${productLot.lot}' AND qty<>0 ORDER BY status`);
      const counts = () => fixture(`SELECT (SELECT count(*) FROM inv_ledger),
        (SELECT count(*) FROM r1_documents),(SELECT count(*) FROM r1_steps),(SELECT count(*) FROM r2_journal),
        (SELECT count(*) FROM r0_receipts WHERE idem IN ('${bodies[0].key}','${bodies[1].key}'))`);
      assert.equal(lotBalance(), 'AVAILABLE|38');
      const before = counts();
      fixture("ALTER TABLE inv_ledger ADD CONSTRAINT site_no_reserve CHECK (status <> 'RESERVED') NOT VALID");
      try {
        await cmd(a, 'reserve', bodies[0], 503);
      } finally {
        fixture('ALTER TABLE inv_ledger DROP CONSTRAINT site_no_reserve');
      }
      assert.equal(counts(), before);
      assert.equal(lotBalance(), 'AVAILABLE|38');
      const results = await Promise.all(bodies.map((body, i) =>
        cmd(callers[i], 'reserve', body, [200, 409], i ? secondary : undefined)));
      const i = results.findIndex(r => r.stage === 'POSTED');
      assert.ok(i >= 0);
      assert.match(results[1 - i].error, /不足/);
      unreserved = orders[1 - i];
      const posted = results[i];
      const opposite = i ? undefined : secondary;
      const found = await call(callers[i], 'opsReceipt', { intent: bodies[i].key }, 200, opposite);
      assert.ok(found.found && found.id === posted.id);
      assert.equal((await cmd(callers[i], 'reserve', bodies[i], 200, opposite)).id, posted.id);
      await cmd(callers[i], 'reserve', { ...bodies[i], qty: 10 }, 409);
      assert.equal(lotBalance(), 'AVAILABLE|18\nRESERVED|20');
      assert.equal(fixture(`SELECT count(*),sum(qty) FROM inv_ledger WHERE doc='${posted.id}'`), '2|0');
      const delta = counts().split('|').map((n, j) => +n - +before.split('|')[j]);
      assert.deepEqual(delta, [2, 1, 1, 0, 1]);
      await cmd(a, 'cancel', { ...ref(posted), qty: 20 });
      assert.equal(lotBalance(), 'AVAILABLE|38');
      console.log('SITE_LAST_STOCK=PASS orders=' + orders.map(d => d.id).join('/') +
        ' reserved=' + posted.id + ' race=20+20/38 available=18 reservedQty=20 entries=2 net=0 fault=rollback receipts=1 released=38');
    }
    const snap = await call(a, 'view');
    assert.deepEqual(snap.modules, []);
    for (const k of [
      'shop',
      'shelf',
      'sensor',
      'fxWallet',
      'fxUnit',
      'bookSource',
      'reportPair',
      'shareholder',
      'shareClass',
    ])
      assert.ok(!snap.kinds[k]);
    for (const module of ['31', '32', '33', '34', '35', '36', '37']) {
      await call(a, 'extensionBoard', { module, warehouse }, 403);
      await call(a, 'ops', { op: 'extension', module, warehouse, task: 'wire' }, 403, secondary);
    }
    console.log('R2_ONLY=PASS seven-off read+write=denied');
    if (process.env.R0_CAPACITY === '1') {
      const { capacity } = await import('./capacity.mjs');
      await capacity({
        fixture,
        user,
        grant,
        call,
        cmd,
        a,
        b,
        receipt,
        company,
        warehouse,
        account,
        feed,
        loc,
        day,
        ref,
        pixel,
        secondary,
        outsider,
      });
    }
    let liveLot;
    if (process.env.R0_BROWSER === '1' && process.env.R0_CAPACITY !== '1') {
      const approved = unreserved;
      const lot = productLot.lot;
      const held = await cmd(a, 'reserve', { ...ref(approved), lot, location: fg, qty: 10 });
      for (const [type, qty] of [['冻结', 8], ['退回复检', 4], ['隔离破损', 2]]) {
        const inspection = await op(a, 'inspect', { type, lot, location: fg, qty, proof, file: fa });
        await op(b, 'release', { ...ref(inspection), reason });
      }
      await cmd(a, 'load', { ...ref(held), driver, vehicle, external: 'FIVELOAD', qty: 12 }, 409);
      for (const table of ['inv_batches', 'inv_ledger']) {
        assert.equal(fixture(`SELECT status,sum(qty) FROM ${table} WHERE lot='${lot}' GROUP BY status HAVING sum(qty)<>0 ORDER BY status`),
          'AVAILABLE|20\nDAMAGED|2\nFROZEN|4\nQUARANTINE|2\nRESERVED|10');
      }
      const lots = (await board()).lots.filter(r => r.lot === lot && +r.qty);
      assert.equal(lots.length, 5);
      assert.equal(lots.reduce((n, r) => n + Number(r.saleable), 0), 20);
      liveLot = { lot, location: fg, code: lots[0].code };
      console.log('W06_HTTP=PASS total=38 saleable=20 damaged=2 frozen=4 quarantine=2 reserved=10 excess-load=409');
    }
    return { a, b, c, warehouse, offer, liveLot };
  }
  const { extensionSuite } = await import('./extension-suite.mjs');
  const retail = await extensionSuite({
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
    farm,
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
  });
  await portfolio({
    a,
    b,
    c,
    user,
    op,
    call,
    company,
    warehouse,
    project,
    account,
    add,
    grant,
    day,
    ref,
    proof,
    fa,
    fb,
    fc,
    expect,
    secondary,
    plus,
  });
  return { a, b, c, warehouse, ...retail };
}
