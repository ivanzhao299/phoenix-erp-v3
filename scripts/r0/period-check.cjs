// Disposable D4 acceptance only. The date override is scoped to an in-memory command
// context, never to the host clock or to the independent inventory observation.
const assert = require('node:assert/strict');
const { randomUUID: id } = require('node:crypto');
const { load } = require('../../apps/api/dist/r0/workflow');
const { daily, scheduled } = require('../../apps/api/dist/r0/daily');
const { Operations, plus, operationVisible } = require('../../apps/api/dist/r0/operations-store');
const { trade } = require('../../apps/api/dist/r0/trading');
const { reconcile } = require('../../apps/api/dist/r0/reconciliation');
const { Business, statement } = require('../../apps/api/dist/r0/trade-store');

async function periodCheck({ mixed, db, member, warehouse, day, ref, upload, proof, seed, location }) {
  const roles = 'settle,treasury,close,reverse,attachment';
  const author = await member('month-origin', roles);
  const reviewer = await member('month-reviewer', roles);
  const limited = await member('month-limited', roles);
  const deny = await seed('set', { actions: 'read' }, 'ROOT');
  await seed('grant', {
    member: limited.id,
    role: await seed('role', { set: deny }, 'ROOT'),
    target: 'location',
    scope: location,
    effect: '拒绝',
  });
  const file = await upload(author, warehouse);
  const period = day.slice(0, 7),
    next = new Date(Date.UTC(+period.slice(0, 4), +period.slice(5), 1, 6));
  const end = plus(next.toISOString().slice(0, 10), -1);
  await db.transaction(async (tx) => {
    const cat = await load(tx);
    const run = async (actor, task, data = {}, when = next) => {
      const op = ['preview', 'seal'].includes(task) ? task : 'trade';
      const x = await new Operations(
        tx,
        cat,
        actor,
        { warehouse, key: id(), op, task, proof, reason: proof, ...data },
        id(),
      ).init();
      x.now = when;
      return op === 'trade' ? trade(x) : daily(x);
    };
    const preview = { period, cash: mixed ? '80' : '0', file };
    await assert.rejects(run(author, 'month', preview), /日结/);
    await scheduled(tx, cat, next);
    const [{ first }] = await tx.query(
      "SELECT min(data->>'day') AS first FROM r1_documents WHERE kind='opening' AND anchor=$1",
      [warehouse],
    );
    for (let date = first; date <= end; date = plus(date, 1)) {
      const proposal = await run(author, 'preview', { day: date });
      await run(reviewer, 'seal', ref(proposal));
    }
    await assert.rejects(run(author, 'month', { ...preview, cash: '1' }), /现金对账/);
    const x = await new Operations(tx, cat, author, { warehouse }, id()).init();
    const t = await new Business(x, cat.index.get(warehouse)).init();
    const rows = t.docs.filter((d) => d.kind.startsWith('t.') && d.data.day <= end);
    const original = statement(t.facts);
    const cashRows = t.facts.filter((r) => r.debit === 'CASH' || r.credit === 'CASH');
    assert.ok(cashRows.length);
    if (mixed) assert.ok(cashRows.some((r) => r.credit === 'OPEN'));
    for (const entry of cashRows) {
      const debt = entry.debt;
      // Use another real debt to preserve foreign keys and all account balances.
      const other = rows.find((d) => d.id !== debt && d.kind === 't.receipt');
      assert.ok(other);
      entry.debt = other.id;
      await assert.rejects(reconcile(t, rows, end, original), /债项/, '漏检现金债项 ' + entry.debit + '/' + entry.credit);
      entry.debt = debt;
    }
    if (mixed) {
      // Select the deliberately equal supplier invoices regardless of journal order.
      const bills = t.facts.filter(r => r.debit === 'EXPENSE');
      const receipt = bills.find(r => bills.some(s => s.doc !== r.doc && s.amount === r.amount));
      assert.ok(receipt);
      const other = t.facts.find(r => r.debit === 'EXPENSE' && r.doc !== receipt.doc && r.amount === receipt.amount);
      assert.ok(other);
      [receipt.debt,other.debt] = [other.debt,receipt.debt];
      await assert.rejects(reconcile(t, rows, end, original), /费用分录/);
      [receipt.debt,other.debt] = [other.debt,receipt.debt];
      const payment = t.facts.find(r=>rows.some(d=>d.id===r.doc && d.kind==='t.disburse'));
      assert.ok(payment);
      const account = payment.account;
      payment.account = id();
      await assert.rejects(reconcile(t, rows, end, original), /费用分录/);
      payment.account = account;
    }
    const request = await run(author, 'month', preview);
    assert.equal(operationVisible(cat, limited, request, x.docs), false);
    assert.equal(operationVisible(cat, reviewer, request, x.docs), true);
    await assert.rejects(run(limited, 'sealMonth', ref(request)), /完整范围/);
    assert.equal(request.data.summary.inventory, '1200');
    assert.equal(request.data.summary.AP, mixed ? '3700' : '1200');
    if(mixed) assert.equal(request.data.summary.EXPENSE,'4500');
    await assert.rejects(run(author, 'month', preview), /待复核/);
    await assert.rejects(run(author, 'sealMonth', ref(request)), /不同自然人/);
    const sealed = await run(reviewer, 'sealMonth', ref(request));
    assert.equal(sealed.stage, 'SEALED');
    await assert.rejects(run(author, 'month', preview, new Date(day + 'T06:00:00Z')), /已封存/);
    const unseal = await run(author, 'reopen', ref(sealed));
    await assert.rejects(run(author, 'approveReopen', ref(unseal)), /不同自然人/);
    await run(reviewer, 'approveReopen', ref(unseal));
    const again = await run(author, 'month', preview);
    assert.equal(again.data.digest, sealed.data.digest);
    assert.equal((await run(reviewer, 'sealMonth', ref(again))).stage, 'SEALED');
    console.log(
      'D4_PERIOD=PASS cash-rows=' + cashRows.length + ' simulation=1 missing-days=denied cash-difference=denied wrong-debt=denied resealed=1',
    );
  });
}
module.exports = { periodCheck };
