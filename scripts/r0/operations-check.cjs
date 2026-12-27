// Runs only against the disposable PG18 created by access-check. No clock changes or external fixtures.
const assert = require('node:assert/strict');
const { randomUUID: id } = require('node:crypto');
const sharp = require('../../apps/api/node_modules/sharp');
const { withDatabase } = require('./access-check.cjs');
const { connection } = require('../../apps/api/dist/r0/storage');
const { invite, locked } = require('../../apps/api/dist/r0/core');
const { load } = require('../../apps/api/dist/r0/workflow');
const { command } = require('../../apps/api/dist/r0/service');
const { scheduled } = require('../../apps/api/dist/r0/daily');
const { Operations, plus, calendar } = require('../../apps/api/dist/r0/operations-store');

// Use a separately enrolled member, with access only to the primary company.
async function browserBoard(runtime, appDb, company, seed, proof, document, valuation) {
  const { start, call, stopNodes } = require('./entry-check.cjs');
  const { TOTP } = require('../../apps/api/node_modules/otpauth');
  const { chromium } = require('../../apps/web/node_modules/@playwright/test');
  const { randomBytes } = require('node:crypto');
  let browser;
  try {
    const login = 'inventory-reader';
    const { id: uid, credential: ticket } = await invite(appDb.manager, login, login, login, 'MEMBER', proof);
    const set = await seed('set', { actions: 'read,stock,close,inspect'+(valuation?.settlement?',treasury':'')+(valuation?',attachment,cost,financeView,buy,sell':'') }, 'ROOT');
    const role = await seed('role', { set }, 'ROOT');
    const grant = await seed(
      'grant',
      { member: uid, role, scope: '*', target: '*', effect: '允许' },
      company,
    );
    const [base, peer] = await Promise.all([start(runtime, 'stock-a'), start(runtime, 'stock-b')]);
    const { secret } = await call(base, 'begin', { login, ticket });
    const password = randomBytes(20).toString('hex');
    const { recovery } = await call(peer, 'enroll', {
      login,
      ticket,
      password,
      otp: new TOTP({ secret }).generate(),
    });
    browser = await chromium.launch({ headless: true });
    const ctx = await browser.newContext();
    ctx.setDefaultTimeout(9500);
    const page = await ctx.newPage();
    const failures = [];
    page.on('pageerror', (e) => failures.push(e.name));
    await page.goto(base);
    await page.getByRole('button', { name: '恢复登录' }).click();
    await page.getByLabel('登录名').fill(login);
    await page.getByLabel('密码').fill(password);
    await page.getByLabel('一次性恢复码').fill(recovery);
    const button = (name) => page.getByRole('button', { name, exact: true });
    await button('登录').click();
    if (valuation) await valuation({page,button});
    else assert.equal(await button('成本与调拨').count(), 0);
    await button('库存与质检').click();
    const ledgerCount=valuation?.settlement ? 5 : 3;
    const summary = page.locator('summary').filter({ hasText: new RegExp('出入库流水.*'+ledgerCount+' 笔') });
    await summary.click();
    await page
      .getByText(/原批 .*流水/)
      .first()
      .waitFor();
    await button('送检或处置').click();
    assert.equal(await page.locator('select[name=type] option:not([value=""])').count(), 5);
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await button('库存实盘').waitFor();
    await button('生产交接').click();
    await page.getByText(document.code, { exact: false }).first().waitFor();
    await button('养殖与报产').click();
    await page.getByLabel('筛选场站作业').waitFor();
    const [cookie] = (await ctx.cookies()).filter((c) => c.name === 'r0');
    const auth = { cookie: cookie.name + '=' + cookie.value };
    const { me, operations } = await call(peer, 'view', {}, auth);
    assert.equal(operations, true);
    auth.sid = me.sid;
    assert.equal((await call(peer, 'opsBoard', { company }, auth)).ledger.length, ledgerCount);
    await appDb.query("UPDATE r0_records SET state='FROZEN' WHERE id=$1", [grant]);
    assert.equal((await call(base, 'opsBoard', { company }, auth)).ledger.length, 0);
    await page.reload();
    await page.getByRole('heading', { name: '工作概览' }).waitFor();
    assert.equal(await button('库存与质检').count(), 0);
    assert.equal(await button('成本与调拨').count(), 0);
    assert.deepEqual(failures, []);
    console.log('C2_BROWSER=PASS');
  } finally {
    await browser?.close();
    await stopNodes();
  }
}
async function exercise({ runtime, appDb }, afterRelease) {
  const peer = await connection(runtime).initialize();
  const company = id(),
    foreign = id();
  const proof = '合成验收记录',
    reason = proof;
  const seed = async (kind, data, org = company, key = id()) => {
    await appDb.query(
      "INSERT INTO r0_records(id,code,kind,company,state,version,data) VALUES($1,$2,$3,$4,'ACTIVE',1,$5)",
      [key, key, kind, org, { name: kind, ...data }],
    );
    return key;
  };
  // 补货正例要求产蛋、成本归集与发货落在同一库存日。让合成场避开 21:00 切日和午夜，
  // 保留实际系统时间及业务切日规则。次日标签的拒绝路径由 restock-check 单独覆盖。
  const restocking = process.argv.includes('--restock') || process.argv.includes('--restock-browser');
  const hour = new Date().getUTCHours();
  const timezone = restocking && hour >= 13 && hour < 18 ? 'UTC' : 'Asia/Vientiane';
  const clock = { currency: 'CNY', digits: '2', timezone, cutoff: '21:00' };
  const member = async (login, actions, org = company) => {
    const { id: uid } = await invite(appDb.manager, login, login, login, 'MEMBER', proof);
    const [[actor]] = await appDb.query(
      "UPDATE r0_users SET status='ACTIVE',invite_hash=NULL WHERE id=$1 RETURNING id,person,office,label,login",
      [uid],
    );
    const set = await seed('set', { actions: 'read,' + actions }, 'ROOT');
    const role = await seed('role', { set }, 'ROOT');
    const grant = await seed('grant', { member: uid, role, scope: '*', target: '*', effect: '允许' }, org);
    return { ...actor, grant };
  };
  try {
    await seed('company', clock, 'ROOT', company);
    await seed('company', clock, 'ROOT', foreign);
    const station = await seed('station', clock),
      farm = await seed('farm', { station });
    const house = await seed('house', { farm, type: 'LAYER', capacity: '2000' });
    const grade = await seed('grade', {}),
      source = await seed('source', { house, farm, grades: grade });
    const sku = await seed('sku', { grade, source, use: '原料蛋' });
    await seed('standard', { sku, life: '10', samples: '2', minimum: '1', maximum: '3' });
    const warehouse = await seed('warehouse', { station, purpose: '原料' });
    const zone = await seed('zone', { warehouse, purpose: '待检' }),
      location = await seed('location', { zone });
    const maker = await member('layer', 'breed,record,dispatch,attachment,confirm');
    const store = await member('keeper', 'stock,post,receive,attachment,close,reverse');
    const review = await member('checker', 'confirm,sign,release,close,reverse,attachment');
    const quality = await member('quality', 'inspect,attachment,export');
    const outside = await member('outside', 'stock,release,attachment,close', foreign);
    const call = (who, action, data = {}, ds = appDb) =>
      locked(ds, async (db) => command(db, await load(db), who, { action, ...data }, id()));
    const op = (who, op, data = {}, ds) => call(who, 'ops', { key: id(), op, ...data }, ds);
    const ref = ({ id, version }) => ({ id, version });
    const content = (
      await sharp({ create: { width: 2, height: 2, channels: 3, background: 'white' } })
        .png()
        .toBuffer()
    ).toString('base64');
    const upload = async (who, anchor) =>
      (await call(who, 'upload', { key: id(), anchor, company, content })).id;
    const board = (who) => call(who, 'opsBoard', { company }, peer);
    const previous = (n) => new Date(Date.now() - n).toISOString();
    const opening = await op(store, 'opening', {
      qty: 0,
      location,
      proof,
      file: await upload(store, location),
    });
    await op(review, 'approveOpening', ref(opening), peer);
    const file = await upload(maker, house);
    const flock = await op(maker, 'openFlock', {
      house,
      qty: 1000,
      age: 90,
      safe: previous(120000),
      at: previous(110000),
      origin: proof,
      reason,
      file,
    });
    await assert.rejects(op(maker, 'approveFlock', ref(flock)), /不同自然人/);
    const activeFlock = await op(review, 'approveFlock', ref(flock), peer);
    assert.equal((await call(review, 'file', { id: file, document: flock.id })).mime, 'image/png');
    await assert.rejects(call(outside, 'file', { id: file, document: flock.id }), /权限/);
    await assert.rejects(
      op(maker, 'flockEvent', { ...ref(activeFlock), type: '无效', qty: 1, at: previous(5000), reason }),
      /字典/,
    );
    const report = await op(maker, 'report', {
      flock: flock.id,
      sku,
      start: previous(60000),
      end: previous(59000),
      shift: '白班',
      qty: 10,
      total: 10,
      broken: 0,
      abnormal: 0,
      reason,
    });
    const confirmed = await op(review, 'confirmReport', ref(report));
    await assert.rejects(op(review, 'confirmReport', ref(report)), /版本/);
    const lines = [{ report: confirmed.id, version: confirmed.version, qty: 10 }];
    const sent = await op(maker, 'dispatch', { lines, location, proof });
    await assert.rejects(op(maker, 'dispatch', { lines, location, proof }), /余量/);
    const received = await op(store, 'receive', { ...ref(sent), actual: [10], proof });
    const frozen = await op(store, 'lock', ref(received));
    const signed = await op(review, 'sign', { ...ref(frozen), reason });
    const request = { ...ref(signed), key: id() };
    const [a, b] = await Promise.all([op(store, 'post', request), op(store, 'post', request, peer)]);
    assert.deepEqual(a, b);
    assert.equal(a.stage, 'POSTED');
    assert.equal((await call(store, 'opsReceipt', { intent: request.key })).id, a.id);
    assert.equal((await call(outside, 'opsReceipt', { intent: request.key })).found, false);
    await assert.rejects(op(store, 'post', { ...request, version: 1 }), /相同请求号/);
    const intent = id();
    assert.deepEqual(await call(maker, 'opsReceipt', { intent, retireMissing: true }), {
      found: false,
      retired: true,
    });
    await assert.rejects(op(maker, 'dispatch', { lines, location, proof, key: intent }), /已作废/);
    const current = await board(store);
    assert.equal(current.ledger.length, 1);
    assert.equal(current.batches[0].status, 'QUARANTINE');
    assert.equal(current.batches[0].available, 0);
    assert.deepEqual((await board(outside)).batches, []);
    const lot = current.batches[0].lot;
    const check = await op(quality, 'inspect', {
      lot,
      location,
      type: '放行',
      qty: 10,
      sample: 2,
      value: 2,
      proof,
      file: await upload(quality, location),
    });
    await assert.rejects(op(outside, 'release', { ...ref(check), reason }), /授权/);
    await op(review, 'release', { ...ref(check), reason }, peer);
    const result = await board(store);
    assert.equal(result.ledger.length, 3);
    assert.equal(result.batches.length, 1);
    assert.equal(result.batches[0].available, 10);
    assert.equal(result.batches[0].saleable, 0);
    if (afterRelease) return await afterRelease({
      company, station, seed, member, warehouse, location, upload, call, op, ref, proof, board,
      flock, report, lot, source, peer, outside, store, quality, review, house,
      browser: (fn) => browserBoard(runtime,appDb,company,seed,proof,a,fn),
    });
    await assert.rejects(op(store, 'reverse', { ...ref(a), reason }), /下游/);
    await assert.rejects(op(store, 'trade', { module: '31' }), /未知|不支持|无效|未开放/);
    if (process.argv.includes('--browser')) await browserBoard(runtime, appDb, company, seed, proof, a);
    const assessment = (await board(store)).checklist.find((r) => r.warehouse === warehouse);
    assert.equal(assessment.ready, false);
    const admission = { warehouse, digest: assessment.digest, previous: null, reason };
    assert.equal((await op(store, 'recordAdmission', admission)).stage, 'HELD');
    await assert.rejects(op(store, 'recordAdmission', admission), /评估/);
    const frozenLot = await op(quality, 'inspect', {
      lot,
      location,
      type: '冻结',
      qty: 3,
      proof,
      file: await upload(quality, location),
    });
    const isolation = await op(review, 'release', { ...ref(frozenLot), reason });
    const issue = { ...ref(isolation), assignee: store.id, reason };
    const ncr = await op(quality, 'openNcr', issue);
    await assert.rejects(op(quality, 'openNcr', issue), /隔离单/);
    const recheck = { lot, location, type: '退回复检', qty: 3, proof, file: await upload(quality, location) };
    await assert.rejects(op(quality, 'inspect', recheck), /尚未结案/);
    const correction = await op(store, 'correctNcr', { ...ref(ncr), reason, proof }, peer);
    await assert.rejects(op(store, 'closeNcr', { ...ref(correction), reason }), /权限/);
    const closed = await op(review, 'closeNcr', { ...ref(correction), reason });
    assert.equal(closed.stage, 'NCR_CLOSED');
    assert.equal((await board(store)).ledger.length, 5);
    const reinspection = await op(quality, 'inspect', recheck);
    await op(review, 'release', { ...ref(reinspection), reason }, peer);
    const c = await load(appDb.manager);
    const today = calendar(c, c.index.get(warehouse), new Date()).inventory;
    const simulation = new Date(plus(today, 1) + 'T00:00:05+07:00');
    for (const ds of [appDb, peer])
      await locked(ds, async (db) => scheduled(db, await load(db), simulation, 'INTERVAL'));
    const runs = (await board(store)).runs;
    assert.equal(runs.length, 1);
    assert.equal(runs[0].mode, 'SIMULATION');
    await assert.rejects(op(store, 'preview', { warehouse, day: today }), /完整库存日/);
    // A separate empty warehouse is seeded with a prior opening. Its startup catch-up must
    // never count as a timer observation. No wall clock or observed warehouse is modified.
    const archival = await seed('warehouse', { station, purpose: '原料' });
    const pastZone = await seed('zone', { warehouse: archival, purpose: '待检' });
    const pastLocation = await seed('location', { zone: pastZone });
    const day = plus(today, -1);
    await locked(appDb, async (db) => {
      const records = await load(db);
      const x = await new Operations(db, records, store, { op: 'opening' }, id()).init();
      await x.create('opening', 'POSTED', records.index.get(archival), {
        day,
        location: pastLocation,
        qty: 0,
        reviewer: review.id,
        proof,
      });
    });
    for (const ds of [appDb, peer]) await locked(ds, async (db) => scheduled(db, await load(db)));
    assert.deepEqual(await appDb.query('SELECT mode FROM r1_runs WHERE warehouse=$1', [archival]), [
      { mode: 'CATCHUP' },
    ]);
    const preview = await op(store, 'preview', { warehouse: archival, day });
    await assert.rejects(op(store, 'seal', { ...ref(preview), reason }), /不同自然人/);
    const sealRequest = { ...ref(preview), key: id(), reason };
    const seals = await Promise.all([op(review, 'seal', sealRequest), op(review, 'seal', sealRequest, peer)]);
    assert.deepEqual(seals[0], seals[1]);
    assert.equal(seals[0].stage, 'SEALED');
    await assert.rejects(op(review, 'seal', { ...ref(preview), reason }), /版本/);
    assert.equal(
      (await appDb.query("SELECT id FROM r1_documents WHERE kind='close' AND stage='SEALED'")).length,
      1,
    );
    await appDb.query("UPDATE r0_records SET state='FROZEN' WHERE id=$1", [store.grant]);
    await assert.rejects(call(store, 'opsReceipt', { intent: request.key }), /无权/);
    await assert.rejects(op(store, 'post', request, peer), /无权/);
    assert.equal((await peer.query('SELECT count(*)::int AS n FROM inv_ledger'))[0].n, 7);
  } finally {
    await peer.destroy();
  }
}
module.exports = { exercise };
if (require.main === module) withDatabase(exercise, true)
  .then(() => console.log('C2_OPERATIONS=PASS'))
  .catch((e) => {
    console.error(
      'C2_OPERATIONS=HOLD',
      e.code || '',
      e.message.slice(0, 180),
      e.stack
        ?.split('\n')
        .filter((s) => s.includes('operations-check.cjs') || s.includes('dist/r0/'))
        .slice(0, 5),
    );
    process.exitCode = 1;
  });
