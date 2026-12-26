// Uses only the ephemeral PostgreSQL cluster owned by access-check.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { withDatabase } = require('./access-check.cjs');
const { exercise } = require('./operations-check.cjs');
const { configureTrial, trialModules } = require('../../apps/api/dist/r0/trials');

async function run(ctx, f) {
  const { args, appDb: db } = ctx;
  const { member, seed, ref, peer, op, proof, call, warehouse, company, upload } = f;
  const enable = async (on) => assert.deepEqual(await configureTrial(args, '32', on), on ? ['32'] : []);
  assert.deepEqual(await trialModules(db.manager), []);
  const openAccount = async (type, amount) => {
    const account = await seed('cash', { currency: 'CNY', type, bank: 'test-' + type });
    const opening = await op(creator, 'trade', {
      task: 'open',
      warehouse,
      account,
      amount,
      proof,
      file: await upload(creator, account),
    });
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
  const desk = (a) => call(a, 'expenseBoard', { warehouse });
  await assert.rejects(run(maker, 'profile', { alias: '1234' }), /未启用/);
  await enable(true);
  if (process.argv.includes('--journey')) {
    return require('./expense-browser.cjs').journey(ctx, f, { account, project });
  }
  if (process.argv.includes('--browser')) {
    await require('./trial-browser.cjs').browserTrial(
      ctx,
      f,
      '费用与报销',
      'claim,attachment',
      async ({ page, button, submit, id }) => {
        await button('登记收款档案').click();
        await page.getByLabel('本人收款账户后四位').fill('6123');
        const buffer = await require('../../apps/api/node_modules/sharp')({
          create: { width: 4, height: 4, channels: 3, background: 'cyan' },
        })
          .png()
          .toBuffer();
        await page
          .locator('input[type=file]')
          .setInputFiles({ name: 'proof.png', mimeType: 'image/png', buffer });
        await submit('登记收款档案');
        await page.getByText('尾号 6123', { exact: false }).waitFor();
        assert.equal(
          (
            await db.query(
              "SELECT id FROM r1_documents WHERE author=$1 AND kind='t.beneficiary' AND stage='PENDING'",
              [id],
            )
          ).length,
          1,
        );
      },
    );
  }

  const profile = await run(maker, 'profile', { alias: '1234', file: await upload(maker, warehouse) });
  await assert.rejects(run(maker, 'verifyProfile', ref(profile)), /不同自然人/);
  await run(checker, 'verifyProfile', ref(profile));
  async function receipt(color) {
    const content = (
      await require('../../apps/api/node_modules/sharp')({
        create: { width: 3, height: 3, channels: 3, background: color },
      })
        .png()
        .toBuffer()
    ).toString('base64');
    return (await call(maker, 'upload', { key: randomUUID(), company, anchor: warehouse, content })).id;
  }
  const data = {
    date: day,
    project,
    source: 'TRAIN',
    tax: '0',
    voucher: 'J 01',
    cap: '25',
    amount: '25',
    issuer: 'rail',
    file: await receipt('blue'),
    category: '交通',
    department: '巡场',
  };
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
  const displayed = async (who, d) => (await desk(who)).docs.find((row) => row.id === d.id)?.file;
  assert.equal(await displayed(checker, claim), data.file);
  await denyEvidence(checker, project);
  assert.equal(await displayed(checker, claim), undefined);
  await assert.rejects(call(checker, 'file', { id: data.file, document: claim.id }), /项目凭据权限/);
  await assert.rejects(run(maker, 'profile', { alias: '8848', file: data.file }), /复用费用票据/);
  await assert.rejects(run(maker, 'claim', { ...data, voucher: 'Ｊ01' }), /额度/);
  await assert.rejects(run(maker, 'reviewSpend', { ...ref(claim), amount: '25' }), /不同自然人/);
  const ok = await run(checker, 'reviewSpend', { ...ref(claim), amount: '20', reason: '核减' }, peer);
  assert.equal((await desk(outsider)).docs.length, 0);
  await assert.rejects(call(outsider, 'file', { id: data.file, document: claim.id }), /权限/);
  const pay = async (amount, external) =>
    run(cashier, 'disburse', {
      ...ref(ok),
      amount,
      account,
      external,
      file: await upload(cashier, account),
    });
  const firstPaid = await pay('8', 'E-8');
  // Keep the visible bill but prevent disclosure of a receipt mapped to another account.
  const receiptId = await displayed(cashier, firstPaid);
  assert.ok(receiptId);
  await call(cashier, 'file', { id: receiptId, document: firstPaid.id });
  const { connection } = require('../../apps/api/dist/r0/storage');
  const installer = await connection(ctx.args, true).initialize();
  try {
    const otherAccount = await seed('cash', { currency: 'CNY', type: '银行', bank: 'cross-scope-fixture' });
    await installer.query('UPDATE r2_file_scope SET anchor=$1 WHERE file=$2', [otherAccount, receiptId]);
    assert.equal(await displayed(cashier, firstPaid), undefined);
    await assert.rejects(call(cashier, 'file', { id: receiptId, document: firstPaid.id }), /范围不符/);
    await installer.query('UPDATE r2_file_scope SET anchor=$1 WHERE file=$2', [account, receiptId]);
  } finally {
    await installer.destroy();
  }
  assert.equal(await displayed(cashier, firstPaid), receiptId);
  await assert.rejects(pay('7', 'ｅ-8'), /回执/);
  await assert.rejects(pay('13', 'E-13'), /余额/);
  await pay('12', 'E-12');
  assert.deepEqual(
    (
      await db.query('SELECT debit,credit,amount::text FROM r2_journal WHERE debt=$1 ORDER BY amount::int', [
        claim.id,
      ])
    ).map((v) => [v.debit, v.credit, v.amount]),
    [
      ['AP', 'CASH', '800'],
      ['AP', 'CASH', '1200'],
      ['EXPENSE', 'AP', '2000'],
    ],
  );
  const rev = await member('undo-maker', 'reverse,pay,treasury,attachment');
  const audit = await member('undo-auditor', 'reverse,pay,treasury,attachment');
  await assert.rejects(run(rev, 'undoExpense', ref(ok)), /逐笔/);
  const request = await run(rev, 'undoPayment', ref(firstPaid));
  await assert.rejects(run(rev, 'undoPayment', ref(firstPaid)), /待审冲销/);
  await assert.rejects(run(rev, 'confirmUndo', ref(request)), /不同自然人/);
  const returned = { ...ref(request), file: await upload(audit, account), external: 'E-8' };
  await assert.rejects(run(audit, 'confirmUndo', returned), /回执/);
  await run(audit, 'confirmUndo', { ...returned, external: 'UNDO-8' }, peer);
  await assert.rejects(run(rev, 'undoPayment', ref(firstPaid)), /已冲销/);
  const after = (await call(controller, 'tradeBoard', { warehouse })).totals;
  assert.deepEqual([after.CASH, after.EXPENSE], ['8800', '2000']);
  await pay('8', 'REPAY-8');
  const supplier = await seed('supplier', { currency: 'CNY', bank: 'fixture' });
  const expense = await run(maker, 'expense', {
    ...data,
    party: supplier,
    voucher: 'S-02',
    file: await receipt('red'),
  });
  await assert.rejects(run(checker, 'reviewSpend', { ...ref(expense), amount: '22' }), /拆分/);
  await run(checker, 'reviewSpend', { ...ref(expense), amount: '25' });
  const duplicate = await run(maker, 'expense', {
    ...data,
    party: supplier,
    voucher: 'S-03',
    file: await receipt('green'),
  });
  const duplicateBill = await run(checker, 'reviewSpend', { ...ref(duplicate), amount: '25' });
  const cancel = await run(rev, 'undoExpense', ref(duplicateBill));
  await run(audit, 'confirmUndo', { ...ref(cancel), file: await upload(audit, warehouse) });
  await assert.rejects(run(rev, 'undoExpense', ref(duplicateBill)), /已冲销/);
  const totals = (await call(controller, 'tradeBoard', { warehouse })).totals;
  assert.equal(totals.AP, f.mixed ? '3700' : '2500');
  assert.equal(totals.EXPENSE, '4500');
  assert.equal(totals.CASH, '8000');
  const another = await seed('warehouse', { station: f.station, purpose: '成品' });
  const other = await run(maker, 'profile', {
    warehouse: another,
    alias: '1234',
    file: await upload(maker, another),
  });
  await run(checker, 'verifyProfile', { warehouse: another, ...ref(other) });
  assert.equal(
    (
      await db.query(
        "SELECT 1 FROM r1_documents WHERE kind='t.beneficiary' AND stage='ACTIVE' AND author=$1",
        [maker.id],
      )
    ).length,
    2,
  );
  const expired = await member('expired-fin', 'reverse,pay,treasury,attachment');
  const priorUndo = await run(
    expired,
    'undoPayment',
    ref((await desk(expired)).docs.find((d) => d.kind === 't.disburse' && !d.undone)),
  );
  const alt = await run(maker, 'profile', { alias: '1234', file: await upload(maker, warehouse) });
  const pending = await run(maker, 'expense', {
    ...data,
    party: supplier,
    voucher: 'S-04',
    file: await receipt('yellow'),
  });
  const draft = await run(maker, 'expense', {
    ...data,
    party: supplier,
    voucher: 'S-05',
    file: await receipt('purple'),
    draft: true,
  });
  await db.query("UPDATE r0_users SET status='DISABLED' WHERE id=ANY($1::uuid[])", [[expired.id, maker.id]]);
  await assert.rejects(
    run(audit, 'confirmUndo', { ...ref(priorUndo), external: 'expired' }),
    /签认账号已失效/,
  );
  const refuse = { ...ref(priorUndo), key: randomUUID() };
  const undone = await run(audit, 'rejectUndo', refuse);
  assert.equal((await run(audit, 'rejectUndo', refuse, peer)).id, undone.id);
  await run(checker, 'rejectProfile', ref(alt));
  await run(checker, 'rejectSpend', ref(pending));
  await run(checker, 'voidDraft', ref(draft));
  await enable(false);
  assert.equal((await desk(checker)).enabled, false);
  await assert.rejects(run(checker, 'claim', data, peer), /未启用/);
  console.log(
    'R32_EXPENSE=PASS personal=2000 payments=800+1200 AP=' +
      totals.AP +
      ' duplicate=denied file=denied mirrored=2',
  );
}
module.exports = { run };
if (require.main === module)
  withDatabase((ctx) => exercise(ctx, (f) => run(ctx, f)), true, true, true).catch((e) => {
    console.error(
      'R32_FAIL',
      e.code || e.name,
      e.message?.slice(0, 134),
      e.stack
        ?.split('\n')
        .filter((s) => s.includes('/r0/'))
        .slice(0, 5),
    );
    process.exitCode = 1;
  });
