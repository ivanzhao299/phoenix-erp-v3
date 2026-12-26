// D4 on the D2 purchase path. The harness owns an isolated, disposable PG18 instance.
const assert = require('node:assert/strict');
const { randomUUID: id } = require('node:crypto');
const { withDatabase } = require('./access-check.cjs');
const { exercise } = require('./operations-check.cjs');
const { purchase } = require('./purchase-check.cjs');
const { Business } = require('../../apps/api/dist/r0/trade-store');

async function officers({ act, read, seed, member, ref, warehouse, upload }, start = '100') {
  const account = await seed('cash', { currency: 'CNY', bank: 'fixture-test' });
  const prepare = await member('originator', 'treasury,pay,reverse,attachment');
  const check = await member('auditor', 'treasury,pay,reverse,attachment');
  const cashier = await member('cashier', 'treasury,pay,reverse,attachment');
  const controller = await member('controller', 'financeView');
  const open = { account, amount: start };
  await assert.rejects(act(prepare, 'open', { ...open, file: await upload(prepare, warehouse) }), /凭据/);
  const opening = await act(prepare, 'open', { ...open, file: await upload(prepare, account) });
  await assert.rejects(act(prepare, 'approveOpen', ref(opening)), /不同自然人/);
  await act(check, 'approveOpen', ref(opening));
  const totals = async () => (await read(controller)).totals;
  const voucher = async (d, amount, external) => ({
    ...ref(d),
    amount,
    external,
    file: await upload(cashier, account),
    key: id(),
  });
  async function pay(debt, amount, external) {
    const p = await act(prepare, 'payment', { ...ref(debt), account, amount });
    const ok = await act(check, 'approvePayment', ref(p));
    return act(cashier, 'execute', await voucher(ok, amount, external));
  }
  return { account, prepare, check, cashier, controller, totals, voucher, pay };
}
async function settlement(f) {
  const {
    db,
    act,
    read,
    warehouse,
    ref,
    seed,
    member,
    peer,
    first,
    second,
    project,
    party,
    browser,
    proof,
    a,
    upload,
    call,
  } = f;
  const { account, prepare, check, cashier, totals, voucher, pay } = await officers(f);
  if (!process.argv.includes('--browser')) {
    const departed = await member('left-treasury', 'treasury,attachment');
    const other = await seed('cash', { currency: 'CNY', bank: 'secondary' });
    const open = { account: other, amount: '0', file: await upload(departed, other) };
    const pending = await act(departed, 'open', open);
    await db.query("UPDATE r0_users SET status='DISABLED' WHERE id=$1", [departed.id]);
    await assert.rejects(act(check, 'approveOpen', ref(pending)));
    await act(check, 'rejectOpen', ref(pending));
    const fresh = await act(prepare, 'open', { ...open, file: await upload(prepare, other) });
    await act(check, 'approveOpen', ref(fresh));
    await assert.rejects(act(prepare, 'payment', { account: other, ...ref(first), amount: '1' }), /透支/);
    console.log('D4_DEPARTURE=PASS approved=denied rejected=1 reopened=1 overdraft=denied');
  }
  const input = {
    account,
    amount: '60',
    allocations: [
      { ...ref(first), amount: '20' },
      { ...ref(second), amount: '40' },
    ],
  };
  if (process.argv.includes('--browser')) {
    const create = async ({ page, button }) => {
      await button('收付与关账').click();
      const line = page.locator('.line').filter({ hasText: first.code });
      await line.getByRole('button', { name: '办理核销', exact: true }).click();
      await page.locator('select[name=account]').selectOption(account);
      await page.locator('input[name=amount]').fill('60');
      for (const d of input.allocations)
        await page.locator('input[name="allocate-' + d.id + '"]').fill(d.amount);
      await page.locator('input[name=proof]').fill(proof);
      await button('提交办理核销').click();
      await page
        .getByText(/收付款单.*待复核/)
        .first()
        .waitFor();
      const [row] = await db.query("SELECT id,version,data FROM r1_documents WHERE kind='t.payment'");
      assert.deepEqual(
        row.data.allocations.map((l) => [l.debt, l.amount]),
        [
          [first.id, '2000'],
          [second.id, '4000'],
        ],
      );
      await act(check, 'approvePayment', ref(row), peer);
      await button('刷新单据').click();
      await page
        .getByText(/收付款单.*已核准/)
        .first()
        .waitFor();
    };
    create.settlement = true;
    await browser(create);
    return console.log('D4_BROWSER=PASS lines=2 approved=1');
  }
  const restricted = await member('limited-treasury', 'treasury,pay');
  const denial = await seed('set', { actions: 'read' }, 'ROOT');
  await seed('grant', {
    member: restricted.id,
    role: await seed('role', { set: denial }, 'ROOT'),
    scope: project,
    target: 'project',
    effect: '拒绝',
  });
  assert.equal((await read(prepare)).facts, undefined);
  assert.equal((await read(a)).settlements.length, 0);
  await assert.rejects(act(restricted, 'payment', input), /授权/);
  await assert.rejects(act(prepare, 'payment', { ...input, amount: '61' }), /合计/);
  await assert.rejects(
    act(prepare, 'payment', {
      ...input,
      allocations: input.allocations.map((l) => ({ ...l, id: first.id })),
    }),
    /重复/,
  );
  await assert.rejects(
    act(prepare, 'payment', {
      ...input,
      allocations: [input.allocations[0], { ...input.allocations[1], version: 9 }],
    }),
    /有效债项/,
  );
  const p = await act(prepare, 'payment', input);
  assert(!(await read(restricted)).settlements.some((o) => o.id === p.id));
  await assert.rejects(act(prepare, 'approvePayment', ref(p)), /不同自然人/);
  const approved = await act(check, 'approvePayment', ref(p), peer);
  await assert.rejects(act(prepare, 'payment', { account, ...ref(second), amount: '0.01' }), /超过/);
  const payArgs = await voucher(approved, '60', 'Bank-60');
  for (const role of [prepare, check])
    await assert.rejects(act(role, 'execute', { ...payArgs, key: id() }), /不同自然人/);
  const post = Business.prototype.post;
  let lines = 0;
  try {
    Business.prototype.post = async function (...args) {
      await post.apply(this, args);
      if (++lines === 2) throw Error('injected-second-line');
    };
    await assert.rejects(act(cashier, 'execute', payArgs), /injected-second-line/);
  } finally {
    Business.prototype.post = post;
  }
  assert.equal(lines, 2);
  assert.deepEqual(
    (
      await db.query(
        'SELECT stage,version,(SELECT count(*)::int FROM r2_journal WHERE doc=$1) AS entries FROM r1_documents WHERE id=$1',
        [p.id],
      )
    )[0],
    { stage: 'APPROVED', version: approved.version, entries: 0 },
  );
  assert.equal((await totals()).CASH, '10000');
  const [paid, replayed] = await Promise.all([
    act(cashier, 'execute', payArgs),
    act(cashier, 'execute', payArgs, peer),
  ]);
  assert.deepEqual(replayed, paid);
  const journal = async (d) =>
    db.query(
      'SELECT debt,amount::text,debit,credit,account,party FROM r2_journal WHERE doc=$1 ORDER BY line',
      [d.id],
    );
  const expected = input.allocations.map((l) => ({
    debt: l.id,
    amount: l.amount + '00',
    debit: 'AP',
    credit: 'CASH',
    account,
    party,
  }));
  assert.deepEqual(await journal(paid), expected);
  assert.equal((await totals()).AP, '4000');
  assert.equal((await totals()).CASH, '4000');
  await assert.rejects(call(restricted, 'file', { id: payArgs.file, document: paid.id }), /权限/);
  await db.query("UPDATE r0_records SET state='FROZEN' WHERE id=$1", [account]);
  assert.equal((await call(check, 'file', { id: payArgs.file, document: paid.id })).mime, 'image/png');
  await assert.rejects(act(prepare, 'reverseApply', ref(paid)));
  await db.query("UPDATE r0_records SET state='ACTIVE' WHERE id=$1", [account]);
  await db.query("UPDATE r0_records SET state='FROZEN' WHERE id=$1", [party]);
  await assert.rejects(act(prepare, 'payment', { ...ref(second), account, amount: '1' }), /停用/);
  const reversal = await act(prepare, 'reverseApply', ref(paid));
  const reverse = { ...ref(reversal), file: await upload(check, account), external: 'Reverse60' };
  await assert.rejects(act(check, 'reversePayment', { ...reverse, external: 'BANK-60' }), /回执/);
  const reversed = await act(check, 'reversePayment', reverse);
  assert.deepEqual(
    await journal(reversed),
    expected.map((l) => ({ ...l, debit: l.credit, credit: l.debit })),
  );
  await assert.rejects(act(prepare, 'reverseApply', ref(paid)), /冲销/);
  assert.equal((await totals()).AP, '10000');
  assert.equal((await totals()).CASH, '10000');
  await db.query("UPDATE r0_records SET state='ACTIVE' WHERE id=$1", [party]);
  await pay(first, '60', 'paid-in-full');
  const request = await act(a, 'purchaseBack', {
    ...ref(first),
    kg: '5',
    external: 'return-paid',
    file: await upload(a, warehouse),
  });
  const reviewer = await member('return-approver', 'treasury,post');
  const returned = await act(reviewer, 'approvePurchaseBack', ref(request));
  assert.equal((await totals()).DUE_IN, '500');
  await pay(returned, '5', 'refunded');
  const end = await totals();
  assert.deepEqual([end.AP, end.DUE_IN, end.CASH, end.STOCK], ['4000', '0', '4500', '9500']);
  console.log(
    'D4_PURCHASE=PASS split=20+40 duplicate=denied scope=denied three-person=verified second-line=rollback reversed=60 refunded=5',
  );
}
module.exports = { officers };
if (require.main === module)
  withDatabase((ctx) => exercise(ctx, (f) => purchase(ctx, f, settlement)), true).catch((e) => {
    console.error(
      e.message?.slice(0, 210),
      e.stack
        ?.split('\n')
        .filter((s) => s.includes('/r0/'))
        .slice(0, 7),
    );
    process.exitCode = 1;
  });
