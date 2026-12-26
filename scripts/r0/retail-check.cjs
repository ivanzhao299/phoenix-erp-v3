// Uses only the ephemeral PostgreSQL cluster owned by access-check.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { withDatabase } = require('./access-check.cjs');
const { exercise } = require('./operations-check.cjs');
const { configureTrial, trialModules } = require('../../apps/api/dist/r0/trials');

async function run(ctx, f) {
  const { args, appDb: db } = ctx;
  const { member, seed, ref, peer, op, proof, call, warehouse, company, upload } = f;
  const enable = async on => assert.deepEqual(await configureTrial(args, '31', on), on ? ['31'] : []);
  assert.deepEqual(await trialModules(db.manager), []);
  const openAccount = async (type, amount) => {
    const account = await seed('cash', { currency: 'CNY', type, bank: 'test-' + type });
    const opening = await op(creator, 'trade', { task: 'open', warehouse, account, amount,
      proof, file: await upload(creator, account) });
    await op(controller, 'trade', { task: 'approveOpen', warehouse, ...ref(opening), proof }, peer);
    return account;
  };
  const creator = await member('open-creator', 'treasury,attachment');
  const controller = await member('open-controller', 'treasury,attachment,financeView');
  const till = await openAccount('现金', '100');
  const clearing = await openAccount('银行', '0');
  const terminal = 'TERMINAL-A', location = f.target;
  const shop = await seed('shop', { terminal, warehouse, location, supply: await seed('warehouse', { station:f.station, purpose:'成品' }), till, clearing });
  const shelf = await seed('shelf', { shop, sku:f.sku, retailPrice:'2' });
  const cashier = await member('cashier31','pos,shopLead,attachment');
  const lead = await member('lead31','shopLead,attachment');
  const run = (who, task, data = {}, ds) => op(who, 'retail', { task, terminal, warehouse, shop, proof, ...data }, ds);
  const read = a => call(a, 'retailBoard', { warehouse, shop });
  const [{ id:lot }] = await db.query('SELECT id FROM r1_lots WHERE doc=$1 ORDER BY line',[f.packed.id]);
  const inspected = await op(f.quality, 'inspect', {
    lot, location, type:'放行', qty:9, sample:2, value:2, proof, file:await upload(f.quality,location),
  });
  await op(f.review,'release',{ ...ref(inspected), reason:proof },peer);
  await assert.rejects(run(cashier, 'openShift', { float:'100' }), /未启用/);
  await enable(true);
  await assert.rejects(run(cashier, 'openShift', { float:'100', terminal:'OTHER' }), /终端/);
  await assert.rejects(run(cashier, 'openShift', { float:'10' }), /备用金/);
  const shift = await run(cashier, 'openShift', { float:'100' });
  await assert.rejects(run(cashier, 'openShift', { float:'100' }, peer), /未结/);
  const input = { key:randomUUID(), shelf, qty:3, lot, tender:'10', electronic:'0', external:'TICKET-001' };
  await assert.rejects(run(cashier, 'ticket', { ...input, qty:2 }), /整包/);
  await assert.rejects(run(cashier, 'ticket', { ...input, electronic:'1' }), /未核准电子渠道/);
  const t = await run(cashier, 'ticket', input);
  assert.equal((await run(cashier,'ticket',input,peer)).id,t.id);
  await assert.rejects(run(cashier,'countShift',{...ref(shift),actual:'100'}), /待核|未决/);
  await db.query('UPDATE r0_records SET version=version+1 WHERE id=$1', [shelf]);
  await assert.rejects(run(cashier, 'checkout', ref(t)), /价目已变化/);
  await run(cashier,'voidTicket',ref(t));
  await assert.rejects(run(cashier, 'ticket', { ...input, key: randomUUID() }), /交易号已登记/);
  const qty = async () => db.query('SELECT status,qty::int FROM inv_batches WHERE lot=$1',[lot]);
  assert.deepEqual(await qty(), [{status:'AVAILABLE', qty:9}]);
  const second = await run(cashier,'ticket',{...input,key:randomUUID(),external:'TICKET-002'});
  const pay = { ...ref(second), key:randomUUID() };
  const sale = await run(cashier,'checkout',pay,peer);
  assert.equal((await run(cashier,'checkout',pay)).id,sale.id);
  assert.deepEqual(await qty(), [{status:'AVAILABLE',qty:6}]);
  assert.deepEqual((await db.query('SELECT debit,credit,amount::text FROM r2_journal WHERE doc=$1 ORDER BY line',
    [sale.id])).map(r=>[r.debit,r.credit,r.amount]), [['CASH','SALES','600'], ['COGS','STOCK','72']]);
  const counted = await run(cashier,'countShift',{...ref(shift),actual:'106'});
  await assert.rejects(run(cashier,'sealShift',{...ref(counted),actual:'106'}),/不同自然人/);
  await assert.rejects(run(lead,'sealShift',{...ref(counted),actual:'105'}),/复点/);
  await run(lead,'sealShift',{...ref(counted),actual:'106'},peer);
  const open2 = await run(cashier, 'openShift', { float:'106' });
  const diff = await run(cashier,'countShift',{...ref(open2),actual:'105',file:await upload(cashier,location)});
  await assert.rejects(run(lead, 'sealShift', { ...ref(diff), actual:'106' }), /盘差/);
  const recallBy = who => op(who, 'trade', { task:'recall', warehouse, lot, external:'R31-recall', proof });
  await assert.rejects(recallBy(f.review), /全部销售去向权限/);
  const inspector = await member('recall31', 'release,shopLead,attachment');
  const recalled = await recallBy(inspector);
  const result = await call(inspector,'tradeBoard',{ warehouse });
  const tickets = result.recalls.find(r=>r.id === recalled.id).tickets;
  assert.deepEqual(tickets.map(r => [r.id,r.qty]), [[sale.id,3]]);
  assert.deepEqual(await qty(), [{status:'FROZEN',qty:6}]);
  await enable(false);
  assert.equal((await read(cashier)).enabled,false);
  await assert.rejects(run(cashier,'openShift',{float:'106'}),/未启用/);
  console.log('R31_RETAIL=PASS qty=9->6 void=restored sales=600 COGS=72 replay=1 sealed=independent variance=denied recall=3+6 OFF=read-only');
}
const { check } = require('./valuation-check.cjs');
withDatabase(ctx => exercise(ctx, f => check(ctx,f, data => run(ctx, data))), true, false, false, true).catch(e => {
  console.error('R31_FAIL', e.code || e.name, e.message?.slice(0, 134),
    e.stack?.split('\n').filter(s => s.includes('/r0/')).slice(0,5));
  process.exitCode = 1;
});
