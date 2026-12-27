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

async function periodCheck({
  retail = false,
  pendingRestock = false,
  mixed,
  db,
  member,
  warehouse,
  day,
  ref,
  upload,
  proof,
  seed,
  location,
}) {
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
    const preview = { period, cash: retail ? (mixed ? '180' : '100') : mixed ? '80' : '0', file };
    await assert.rejects(run(author, 'month', preview), /日结/);
    await scheduled(tx, cat, next);
    const openings = await tx.query(
      `SELECT anchor, min(data->>'day') AS first FROM r1_documents
        WHERE kind='opening' AND stage='POSTED' AND company::text=(SELECT company FROM r0_records WHERE id=$1)
        GROUP BY anchor`,
      [warehouse],
    );
    for (const { anchor, first } of openings) {
      for (let date = first; date <= end; date = plus(date, 1)) {
        const proposal = await run(author, 'preview', { warehouse: anchor, day: date });
        await run(reviewer, 'seal', { warehouse: anchor, ...ref(proposal) });
      }
    }
    if (pendingRestock) {
      const [blocked] = await tx.query(
        "SELECT count(*)::int AS n FROM r1_documents WHERE kind='t.shopShortage' AND stage='PENDING'",
      );
      assert.equal(blocked.n, 1);
      await assert.rejects(run(author, 'month', preview), /在途|未处理来源/);
      assert.equal((await tx.query("SELECT FROM r1_documents WHERE kind='t.month'")).length, 0);
      console.log('R31_MONTH_HOLD=PASS remaining=3 transit=72 close=denied');
      return;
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
      await assert.rejects(
        reconcile(t, rows, end, original),
        /债项/,
        '漏检现金债项 ' + entry.debit + '/' + entry.credit,
      );
      entry.debt = debt;
    }
    if (mixed) {
      // Select the deliberately equal supplier invoices regardless of journal order.
      const bills = t.facts.filter((r) => r.debit === 'EXPENSE');
      const receipt = bills.find((r) => bills.some((s) => s.doc !== r.doc && s.amount === r.amount));
      assert.ok(receipt);
      const other = t.facts.find(
        (r) => r.debit === 'EXPENSE' && r.doc !== receipt.doc && r.amount === receipt.amount,
      );
      assert.ok(other);
      [receipt.debt, other.debt] = [other.debt, receipt.debt];
      await assert.rejects(reconcile(t, rows, end, original), /费用分录/);
      [receipt.debt, other.debt] = [other.debt, receipt.debt];
      const payment = t.facts.find((r) => rows.some((d) => d.id === r.doc && d.kind === 't.disburse'));
      assert.ok(payment);
      const account = payment.account;
      payment.account = id();
      await assert.rejects(reconcile(t, rows, end, original), /费用分录/);
      payment.account = account;
    }
    if (retail) {
      const entries = t.facts.filter((f) => rows.some((d) => d.id === f.doc && d.data.trade.module === '31'));
      assert.ok(entries.length >= 4);
      for (const f of entries) {
        const originalLot = f.lot;
        f.lot = id();
        await assert.rejects(reconcile(t, rows, end, original), /门店分录/);
        f.lot = originalLot;
      }
      if (process.argv.includes('--failed-payment')) {
        const release = rows.find(d => d.kind==='t.voidTicket' && d.data.trade.failedRef==='DECLINED-31');
        const direct = rows.find(d => d.kind==='t.voidTicket' && d.data.trade.failedRef==='DECLINED-OWN');
        assert.ok(release && direct);
        for (const [row,key,wrong] of [[direct.data.trade,'failedEvidence','changed'],
          [direct.data.trade,'failedRef','DECLINED-31'],[direct.data.trade,'failedMerchant','wrong'],
          [direct.data,'referenceVersion',1],[direct,'author',id()],[direct.data,'proof','changed']]) {
          const saved = row[key];
          row[key] = wrong;
          await assert.rejects(reconcile(t,rows,end,original),/失败支付/);
          row[key] = saved;
        }
        console.log('R31_CASHIER_CLOSE=PASS tamper=6');
        const credited=rows.find(d=>d.kind==='t.voidTicket' && d.data.trade.providerRef==='CREDITED-31');
        assert.ok(credited);
        for(const [row,key,wrong] of [
          [credited.data.trade,'paymentReference','CHANGED'],[credited.data.trade,'providerRef','WRONG'],
          [credited.data.trade,'paidAt','1'],[credited.data.trade,'refundedAt','2'],
          [credited.data.trade,'paymentMerchant','OTHER'],[credited.data.trade,'currency','THB'],
          [credited.data,'referenceVersion',1],[credited.data,'proof','changed'],
          [credited,'author',id()],[credited.data,'ref',direct.data.ref],
        ]) {
          const saved=row[key];row[key]=wrong;
          await assert.rejects(reconcile(t,rows,end,original),/原路退回|渠道/);
          row[key]=saved;
        }
        console.log('R31_REFUNDED_CLOSE=PASS bound=pair tamper=10');
        const handed = rows.find(d => d.kind === 't.voidTicket' && d.data.trade.providerRef === 'REFUND-TRANSFER-A');
        assert.ok(handed);
        for (const [row,key,wrong] of [
          [handed.data.trade,'paymentMerchant','OTHER'],[handed.data.trade,'paidAt','1'],
          [handed.data,'referenceVersion',2],[handed.data,'file',id()],
          [handed,'author',id()],[handed.data,'proof','changed'],
        ]) {
          const saved=row[key];row[key]=wrong;
          await assert.rejects(reconcile(t,rows,end,original),/原路退回|渠道/);
          row[key]=saved;
        }
        console.log('R31_REFUND_LEAD_CLOSE=PASS tamper=6');
        for (const [row,key,wrong] of [[release.data.trade,'failedRef','wrong'],
          [release.data.trade,'failedMerchant','other'],[release.data.trade,'failedEvidence','tampered'],[release.data,'referenceVersion',1],
          [release.data,'file',id()],[release,'author',id()]]) {
          const originalValue = row[key];
          row[key] = wrong;
          await assert.rejects(reconcile(t,rows,end,original),/失败支付/);
          row[key] = originalValue;
        }
        console.log('R31_FAILED_CLOSE=PASS source=bound version=bound evidence=bound tamper=6');
      }
      const out = rows.find(d => d.kind === 't.tillOut');
      if (out) {
        // Reconstruct an unresolved outbound slip without mutating the database.
        const held = await new Operations(tx, cat, author,
          { ...preview, warehouse, op:'trade', task:'month', key:id(), proof, reason:proof }, id()).init();
        held.now = next;
        held.docs.find(d => d.id === out.id).stage = 'SENT';
        await assert.rejects(trade(held), /在途/);
        assert.equal((await tx.query("SELECT FROM r1_documents WHERE kind='t.month'")).length, 0);
        const receipt = rows.find(d => d.id === out.data.receipt);
        const f = entries.find(e => e.doc === receipt.id);
        const target = f.account;
        f.account = out.data.trade.account;
        await assert.rejects(reconcile(t, rows, end, original), /门店分录/);
        f.account = target;
        const approval = out.data.reviewer;
        out.data.reviewer = out.author;
        await assert.rejects(reconcile(t, rows, end, original), /交存/);
        out.data.reviewer = approval;
        receipt.data.referenceVersion++;
        await assert.rejects(reconcile(t, rows, end, original), /交存/);
        receipt.data.referenceVersion--;
        const current = rows.find(d => d.id === out.data.ref);
        if (process.argv.includes('--relief')) {
          assert.ok(current.data.assignee);
          for (const [row, key, swap] of [
            [current.data,'assignee',undefined], [current.data,'assignedBy',current.author],
            [current.data.trade,'reliefVersion','1'], [current.data.trade,'reliefFile',id()],
            [current.data,'assignmentReason','edited'], [current.data,'reviewer',current.data.assignee],
          ]) {
            const save = row[key];
            row[key] = swap;
            await assert.rejects(reconcile(t, rows, end, original), /代点/);
            row[key] = save;
          }
          console.log('R31_RELIEF_CLOSE=PASS count=bound assignment=bound seal=independent tamper=6');
        }
        const actual = current.data.trade.remitted;
        current.data.trade.remitted = '0';
        await assert.rejects(reconcile(t, rows, end, original), /封班/);
        current.data.trade.remitted = actual;
        await assert.rejects(reconcile(t, rows.filter(d => d.id !== receipt.id), end, original), /门店/);
        console.log('R31_TILL_CLOSE=PASS account=denied historical-version=denied orphan=denied total=denied signer=denied');
      }
      const shopShift = rows.find((d) => d.kind === 't.shift');
      if (shopShift) {
        const incoming = rows.find(d => d.kind === 't.shift' && d.data.ref);
        assert.ok(incoming);
        const previous = incoming.data.ref;
        incoming.data.ref = id();
        await assert.rejects(reconcile(t,rows,end,original), /交接班版本/);
        incoming.data.ref = previous;
        incoming.data.referenceVersion++;
        await assert.rejects(reconcile(t,rows,end,original), /交接班版本/);
        incoming.data.referenceVersion--;
        const shift = shopShift.data.trade;
        const electronic = shift.electronic;
        shift.electronic = '1';
        await assert.rejects(reconcile(t, rows, end, original), /电子渠道对账/);
        shift.electronic = electronic;
        const account = shift.account;
        const receipts = entries.filter(
          (f) =>
            f.account === account && rows.some((d) => d.id === f.doc && d.data.trade.shift === shopShift.id),
        );
        assert.ok(receipts.length);
        shift.account = shift.clearing;
        for (const r of receipts) r.account = shift.clearing;
        await assert.rejects(reconcile(t, rows, end, original), /收银账户/);
        shift.account = account;
        for (const r of receipts) r.account = account;
        const sale = rows.find((d) => d.kind === 't.retail');
        const back = rows.find((d) => d.kind === 't.retailBack');
        const req = rows.find((d) => d.kind === 't.shopReturn' && d.stage === 'APPROVED');
        const values = [sale, back, req].map((d) => d.data.trade);
        const costs = entries.filter((f) => f.credit === 'COGS' || f.debit === 'COGS');
        assert.equal(costs.length, 2);
        const cost = sale.data.trade.cost;
        for (const v of values) v.cost = String(Number(cost) + 1);
        for (const f of costs) f.amount = String(Number(cost) + 1);
        await assert.rejects(reconcile(t, rows, end, original), /源批次复算/);
        for (const v of values) v.cost = cost;
        for (const f of costs) f.amount = cost;
      }
      const child = rows.find((d) => d.kind === 't.restockIn');
      if (child) {
        for (const kind of ['t.restockIn', 't.excessBack', 't.shopFound']) {
          const excluded = rows.find((d) => d.kind === kind);
          assert.ok(excluded);
          const earlier = rows.filter((d) => d !== excluded);
          await assert.rejects(reconcile(t, earlier, end, original), /门店|在途/);
        }
        const shortage = rows.find((d) => d.kind === 't.shopShortage');
        shortage.stage = 'PENDING';
        await assert.rejects(reconcile(t, rows, end, original), /未结/);
        shortage.stage = 'CLOSED';
        const found = rows.find((d) => d.kind === 't.shopFound');
        const findings = rows.filter((d) => d.kind === 't.shopFound' && d.data.ref === shortage.id);
        if (findings.length === 1) {
          // Rehearse the single full find saved before per-dispatch versions were added.
          const version = found.data.referenceVersion;
          delete found.data.referenceVersion;
          await reconcile(t, rows, end, original);
          found.data.referenceVersion = version;
        }
        if (findings.length === 2) {
          const [one, two] = findings.sort((a, b) => a.data.referenceVersion - b.data.referenceVersion);
          const previous = two.data.referenceVersion;
          two.data.referenceVersion = one.data.referenceVersion;
          await assert.rejects(reconcile(t, rows, end, original), /在途版本/);
          two.data.referenceVersion = previous;
          const originalFile = two.data.file;
          two.data.file = one.data.file;
          await assert.rejects(reconcile(t, rows, end, original), /短少找回/);
          two.data.file = originalFile;
          const middle = rows.find(
            (d) =>
              d.kind === 't.restockIn' &&
              d.data.ref === shortage.data.ref &&
              d.data.referenceVersion === one.data.referenceVersion + 1,
          );
          assert.ok(middle);
          const swap = one.data.referenceVersion;
          one.data.referenceVersion = middle.data.referenceVersion;
          middle.data.referenceVersion = swap;
          await assert.rejects(reconcile(t, rows, end, original), /短少/);
          middle.data.referenceVersion = one.data.referenceVersion;
          one.data.referenceVersion = swap;
        }
        const reviewer = found.author;
        found.author = shortage.author;
        await assert.rejects(reconcile(t, rows, end, original), /短少/);
        found.author = reviewer;
        shortage.data.qty++;
        await assert.rejects(reconcile(t, rows, end, original), /短少/);
        shortage.data.qty--;
        const custody = rows.find((d) => d.kind === 't.shopExcess');
        custody.stage = 'CUSTODY';
        await assert.rejects(reconcile(t, rows, end, original), /未结/);
        custody.stage = 'CLOSED';
        const batch = t.lots.find((l) => l.id === child.data.lot);
        const amount = batch.amount;
        batch.amount = String(Number(amount) + 1);
        await assert.rejects(reconcile(t, rows, end, original), /门店签收|门店分录/);
        batch.amount = amount;
      }
      console.log(
        'R31_MONTH_DETAIL=PASS entries=' +
          entries.length +
          ' wrong-lot=denied ' +
          (child
            ? 'missing-receipt=denied excess=denied shortage=denied split-drift=denied'
            : 'till=denied pricing=denied electronic=blocked'),
      );
    }
    const request = await run(author, 'month', preview);
    assert.equal(operationVisible(cat, limited, request, x.docs), false);
    assert.equal(operationVisible(cat, reviewer, request, x.docs), true);
    await assert.rejects(run(limited, 'sealMonth', ref(request)), /完整范围/);
    assert.equal(request.data.summary.inventory, '1200');
    assert.equal(request.data.summary.AP, mixed ? '3700' : '1200');
    if (mixed) assert.equal(request.data.summary.EXPENSE, '4500');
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
      'D4_PERIOD=PASS cash-rows=' +
        cashRows.length +
        ' simulation=1 missing-days=denied cash-difference=denied wrong-debt=denied resealed=1',
    );
  });
}
module.exports = { periodCheck };
