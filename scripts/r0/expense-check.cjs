// Uses only the ephemeral PostgreSQL cluster owned by access-check.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { withDatabase } = require('./access-check.cjs');
const { exercise } = require('./operations-check.cjs');
const { configureTrial, trialModules } = require('../../apps/api/dist/r0/trials');

async function run(ctx, f) {
  const { args, appDb: db } = ctx;
  const { member, seed, ref, peer, op, proof, call, warehouse, company, upload } = f;
  const enable = async on => assert.deepEqual(await configureTrial(args, '32', on), on ? ['32'] : []);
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
  const account = await openAccount('银行', '100');
  const { day } = await call(controller, 'tradeBoard', { warehouse });
  const project = await seed('project', {});
  const maker = await member('maker', 'claim,claimReview,expense,expenseReview,attachment');
  const checker = await member('reviewer', 'claimReview,expenseReview,attachment');
  const cashier = await member('paying', 'pay,treasury,attachment');
  const outsider = await member('uninvolved', 'stock,attachment');
  const run = (who, task, data = {}, node) => op(who, 'expense', { task, warehouse, proof, ...data }, node);
  const desk = a => call(a, 'expenseBoard', { warehouse });
  await assert.rejects(run(maker, 'profile', { alias: '1234' }), /未启用/);
  await enable(true);
  const profile = await run(maker, 'profile', { alias: '1234', file: await upload(maker, warehouse) });
  await assert.rejects(run(maker, 'verifyProfile', ref(profile)), /不同自然人/);
  await run(checker, 'verifyProfile', ref(profile));
  async function receipt(color) {
    const content = (await require('../../apps/api/node_modules/sharp')({
      create: { width: 3, height: 3, channels: 3, background: color },
    }).png().toBuffer()).toString('base64');
    return (await call(maker,'upload',{ key: randomUUID(), company, anchor: warehouse, content })).id;
  }
  const data = { date: day, project, source: 'TRAIN', tax: '0', voucher: 'J 01', cap: '25', amount: '25',
    issuer: 'rail', file: await receipt('blue'), category: '交通', department: '巡场' };
  const denyEvidence = async (who, scope) => {
    const set = await seed('set', { actions: 'attachment' }, 'ROOT');
    const role = await seed('role', { set }, 'ROOT');
    await seed('grant', { member: who.id, role, scope, target: 'project', effect: '拒绝' });
  };
  const blocked = await seed('project', {});
  await denyEvidence(maker, blocked);
  await assert.rejects(run(maker, 'claim', { ...data, project: blocked }), /授权|权限/);
  const claim = await run(maker, 'claim', data);
  await call(checker, 'file', { id: data.file, document: claim.id });
  await denyEvidence(checker, project);
  await assert.rejects(call(checker, 'file', { id: data.file, document: claim.id }), /项目凭据权限/);
  await assert.rejects(run(maker, 'profile', { alias:'8848', file:data.file }), /复用费用票据/);
  await assert.rejects(run(maker, 'claim', { ...data, voucher: 'Ｊ01' }), /额度/);
  await assert.rejects(run(maker, 'reviewSpend', { ...ref(claim), amount: '25' }), /不同自然人/);
  const ok = await run(checker, 'reviewSpend', { ...ref(claim), amount: '20', reason: '核减' }, peer);
  assert.equal((await desk(outsider)).docs.length, 0);
  await assert.rejects(call(outsider, 'file', { id: data.file, document: claim.id }), /权限/);
  const pay = async (amount, external) => run(cashier, 'disburse', {
    ...ref(ok), amount, account, external, file: await upload(cashier, account),
  });
  await pay('8', 'E-8');
  await assert.rejects(pay('7', 'ｅ-8'), /回执/);
  await assert.rejects(pay('13', 'E-13'), /余额/);
  await pay('12', 'E-12');
  assert.deepEqual((await db.query('SELECT debit,credit,amount::text FROM r2_journal WHERE debt=$1 ORDER BY amount::int',
    [claim.id])).map(v => [v.debit, v.credit, v.amount]), [
    ['AP','CASH','800'],['AP','CASH','1200'],['EXPENSE','AP','2000'],
  ]);
  const supplier = await seed('supplier', { currency:'CNY', bank:'fixture' });
  const expense = await run(maker, 'expense', { ...data, party:supplier, voucher:'S-02', file: await receipt('red') });
  await assert.rejects(run(checker, 'reviewSpend', { ...ref(expense), amount: '22' }), /拆分/);
  await run(checker, 'reviewSpend', { ...ref(expense), amount: '25' });
  const totals = (await call(controller, 'tradeBoard', { warehouse })).totals;
  assert.equal(totals.AP, '2500');
  assert.equal(totals.EXPENSE, '4500');
  assert.equal(totals.CASH, '8000');
  const another = await seed('warehouse', { station: f.station, purpose: '成品' });
  const other = await run(maker, 'profile', { warehouse: another, alias:'1234', file: await upload(maker, another) });
  await run(checker, 'verifyProfile', { warehouse: another, ...ref(other) });
  assert.equal((await db.query("SELECT 1 FROM r1_documents WHERE kind='t.beneficiary' AND stage='ACTIVE' AND author=$1",
    [maker.id])).length, 2);
  await enable(false);
  assert.equal((await desk(maker)).enabled, false);
  await assert.rejects(run(maker, 'claim', data, peer), /未启用/);
  console.log('R32_EXPENSE=PASS personal=2000 payments=800+1200 AP=2500 duplicate=denied file=denied');
}
withDatabase(ctx => exercise(ctx, f => run(ctx, f)), true, true, true).catch(e => {
  console.error('R32_FAIL', e.code || e.name, e.message?.slice(0, 134),
    e.stack?.split('\n').filter(s => s.includes('/r0/')).slice(0,5));
  process.exitCode = 1;
});
