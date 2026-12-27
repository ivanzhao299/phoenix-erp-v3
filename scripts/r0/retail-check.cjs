// Uses only the ephemeral PostgreSQL cluster owned by access-check.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { withDatabase } = require('./access-check.cjs');
const { exercise } = require('./operations-check.cjs');
const { configureTrial, trialModules } = require('../../apps/api/dist/r0/trials');

async function run(ctx, f) {
  const { args, appDb: db } = ctx;
  const { member, seed, ref, peer, op, proof, call, warehouse, company, upload } = f;
  const enable = async (on) => assert.deepEqual(await configureTrial(args, '31', on), on ? ['31'] : []);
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
  const creator = await member('open-creator31', 'treasury,attachment');
  const controller = await member('open-controller31', 'treasury,attachment,financeView');
  const till = await openAccount('现金', '100');
  const clearing = await openAccount('银行', '0');
  const deposit = process.argv.includes('--till') || process.argv.includes('--till-browser')
    ? await openAccount('现金', '0') : undefined;
  const terminal = 'TERMINAL-A',
    location = f.target;
  const shop = await seed('shop', {
    terminal,
    warehouse,
    location,
    supply: await seed('warehouse', { station: f.station, purpose: '成品' }),
    till,
    clearing,
  });
  const shelf = await seed('shelf', { shop, sku: f.sku, retailPrice: '2' });
  const cashier = await member('cashier31', 'pos,shopLead,pay,treasury,post,attachment');
  const lead = await member('lead31', 'shopLead,post,attachment');
  const run = (who, task, data = {}, ds) =>
    op(who, 'retail', { task, terminal, warehouse, shop, proof, ...data }, ds);
  const read = (a) => call(a, 'retailBoard', { warehouse, shop });
  const [{ id: lot }] = await db.query('SELECT id FROM r1_lots WHERE doc=$1 ORDER BY line', [f.packed.id]);
  const inspected = await op(f.quality, 'inspect', {
    lot,
    location,
    type: '放行',
    qty: 9,
    sample: 2,
    value: 2,
    proof,
    file: await upload(f.quality, location),
  });
  await op(f.review, 'release', { ...ref(inspected), reason: proof }, peer);
  await assert.rejects(run(cashier, 'openShift', { float: '100' }), /未启用/);
  await enable(true);
  await assert.rejects(run(cashier, 'openShift', { float: '100', terminal: 'OTHER' }), /终端/);
  await assert.rejects(run(cashier, 'openShift', { float: '10' }), /备用金/);
  if (process.argv.includes('--restock') || process.argv.includes('--restock-browser'))
    return require('./restock-check.cjs').exerciseRestock(ctx, f, {
      lot,
      cashier,
      lead,
      till,
      clearing,
      enable,
    });
  const application = { qty: 3, sku: f.sku, date: f.day, external: 'SHOP-REQ' };
  await assert.rejects(run(cashier, 'restock', { ...application, qty: 2 }), /整包/);
  await assert.rejects(run(cashier, 'restock', { ...application, date: '2026-02-30' }), /日期/);
  const req = await run(cashier, 'restock', application);
  await assert.rejects(run(cashier, 'approveRestock', ref(req)), /自然人|独立/);
  await assert.rejects(run(cashier, 'rejectRestock', ref(req)), /自然人|独立/);
  await assert.rejects(
    run(cashier, 'restock', { ...application, external: ' ｓｈｏｐ-Ｒｅｑ ' }, peer),
    /编号已使用/,
  );
  const info = (await read(lead)).docs.find((d) => d.id === req.id).restock;
  assert.equal(info.pieces, '3');
  assert.equal(info.date, f.day);
  assert.ok(info.product && info.supply);
  const [[product]] = await db.query(
    'UPDATE r0_records SET version=version+1 WHERE id=$1 RETURNING version',
    [f.sku],
  );
  await assert.rejects(run(lead, 'approveRestock', ref(req), peer), /资料已变/);
  await run(lead, 'rejectRestock', ref(req), peer);
  await assert.rejects(run(cashier, 'restock', application), /编号已使用/);
  assert.ok(product.version > 1);
  const applicant = await member('applicant31', 'pos');
  const revoked = await run(applicant, 'restock', { ...application, external: 'REVOKED' });
  await db.query("UPDATE r0_records SET state='FROZEN' WHERE id=$1", [applicant.grant]);
  await assert.rejects(run(lead, 'approveRestock', ref(revoked), peer), /授权|权限|无权|范围/);
  await run(lead, 'rejectRestock', ref(revoked), peer);
  const live = await run(cashier, 'restock', { ...application, external: 'LIVE' });
  await run(lead, 'approveRestock', ref(live), peer);
  await assert.rejects(run(lead, 'rejectRestock', ref(live)), /单据|状态|版本/);
  assert.equal((await read(cashier)).docs.find((d) => d.id === live.id).stage, 'APPROVED');
  if (process.argv.includes('--retail-period')) {
    const approved = (await read(lead)).docs.find((d) => d.id === live.id);
    await run(lead, 'cancelRestock', ref(approved));
  }
  console.log('R31_RESTOCK_REVIEW=PASS duplicate=denied revoked=denied stale=denied independent=approved');
  if (process.argv.includes('--till-browser'))
    return require('./retail-cash-check.cjs').browserCash(ctx, f, deposit);
  let lastShift;
  if (process.argv.includes('--retail-browser')) {
    await require('./trial-browser.cjs').browserTrial(
      ctx,
      f,
      '门店收银',
      'pos,attachment',
      async ({ button, page, submit, id, signIn }) => {
        await button('申请补货').click();
        await page.locator('select[name=sku]').selectOption(f.sku);
        await page.getByLabel('数量（枚）').fill('3');
        await page.getByLabel('期望日期').fill(f.day);
        await page.getByLabel('外部凭据号').fill('SHOP-BROWSER');
        await submit('申请补货');
        const supervisor = await signIn('supervisor31', 'shopLead,attachment');
        const row = supervisor.page.locator('article').filter({ hasText: 'shop-browser' });
        await row.getByText('每包 3 枚', { exact: false }).waitFor();
        await row.getByRole('button', { name: '核准补货' }).click();
        await supervisor.submit('核准补货');
        await row.getByText('已核准', { exact: true }).waitFor();
        await button('开班').click();
        await page.getByLabel('实收备用金').fill('100');
        await submit('开班');
        await button('点收交班').click();
        await page.getByLabel('实点现金').fill('100');
        await submit('点收交班');
        await page.getByText('待复点', { exact: true }).first().waitFor();
        const [toSeal] = await db.query(
          "SELECT * FROM r1_documents WHERE kind='t.shift' AND stage='COUNTED' AND author=$1",
          [id],
        );
        const sealed = await run(lead, 'sealShift', { ...ref(toSeal), actual: '100' });
        const next = await signIn('incoming31', 'pos,attachment');
        await next.button('接班开班').click();
        await next.page.getByText('接收上一封班 ' + toSeal.code, { exact: false }).first().waitFor();
        await next.page.getByLabel('实收备用金').fill('100');
        await next.submit('接班开班');
        const [opened] = await db.query("SELECT * FROM r1_documents WHERE kind='t.shift' AND stage='OPEN' AND author=$1",[next.id]);
        assert.equal(opened.data.ref, sealed.id);
        assert.equal(opened.data.referenceVersion, sealed.version);
        await next.button('点收交班').click();
        await next.page.getByLabel('实点现金').fill('100');
        await next.submit('点收交班');
        const [again] = await db.query("SELECT * FROM r1_documents WHERE id=$1 AND stage='COUNTED'",[opened.id]);
        lastShift = await run(lead, 'sealShift', { ...ref(again), actual: '100' });
        await assert.rejects(run(cashier,'openShift',{float:'100',...ref(sealed)}), /上一封班/);
      },
    );
  }
  if (!lastShift) await assert.rejects(run(cashier,'openShift',{float:'100',id:randomUUID(),version:1}),/首次开班/);
  const shift = await run(cashier, 'openShift', { float: '100', ...(lastShift ? ref(lastShift) : {}) });
  await assert.rejects(run(cashier, 'openShift', { float: '100' }, peer), /未结/);
  const input = {
    key: randomUUID(),
    shelf,
    qty: 3,
    lot,
    tender: '10',
    electronic: '0',
    external: 'TICKET-001',
  };
  await assert.rejects(run(cashier, 'ticket', { ...input, qty: 2 }), /整包/);
  await assert.rejects(run(cashier, 'ticket', { ...input, electronic: '1' }), /未核准电子渠道/);
  if (process.argv.includes('--failed-payment') || process.argv.includes('--failure-browser')) {
    await require('./failed-ticket-check.cjs').checkFailure({ ctx, args, db, f, shop, shift, cashier, lead, run, read, location, input });
    if (process.argv.includes('--failure-browser')) return;
  }
  if (process.argv.includes('--electronic')) {
    const { connection } = require('../../apps/api/dist/r0/storage');
    const owner = await connection(args, true).initialize();
    try {
      await owner.query("INSERT INTO r3_merchant(shop,merchant) VALUES($1,'TEST31')", [shop]);
      const register = (id, reference, direction) =>
        owner.query(
          "INSERT INTO r3_channel(merchant,reference,ticket,direction,currency,amount,outcome) VALUES('TEST31',$1,$2,$3,'CNY',1200,'CONFIRMED')",
          [reference, id, direction],
        );
      if (process.argv.includes('--mixed-paid')) {
        const ticket = await run(cashier, 'ticket', { ...input, key:randomUUID(), external:'MIX-SALE',
          qty:3, electronic:'2', tender:'5' });
        const attest = direction => owner.query(
          "INSERT INTO r3_channel(merchant,reference,ticket,direction,currency,amount,outcome) VALUES('TEST31',$1,$2,$3,'CNY',200,'CONFIRMED')",
          ['MIX-' + direction,ticket.id,direction],
        );
        const legs = (doc, debit, credit) => db.query(
          'SELECT account,amount::text FROM r2_journal WHERE doc=$1 AND debit=$2 AND credit=$3 ORDER BY line',
          [doc.id,debit,credit],
        );
        const split = [{account:till,amount:'400'},{account:clearing,amount:'200'}];
        await attest('PAY');
        const sale = await run(cashier,'checkout',ref(ticket));
        assert.deepEqual(await legs(sale,'CASH','SALES'), split);
        if (process.argv.includes('--paid-only')) {
          const counted = await run(cashier,'countShift',{...ref(shift),actual:'104'});
          const seal = () => run(lead,'sealShift',{...ref(counted),actual:'104'},peer);
          await attest('REFUND');
          await assert.rejects(seal(), /渠道回执/);
          assert.equal((await db.query('SELECT stage FROM r1_documents WHERE id=$1',[shift.id]))[0].stage,'COUNTED');
          console.log('R31_UNBOOKED=PASS new-refund=blocked counted=retained');
          return;
        }
        let refundShift = shift;
        if (process.argv.includes('--next-shift')) {
          const counted = await run(cashier,'countShift',{...ref(shift),actual:'104'});
          const sealed = await run(lead,'sealShift',{...ref(counted),actual:'104'},peer);
          refundShift = await run(cashier,'openShift',{...ref(sealed),float:'104'});
        }
        const request = await run(cashier,'returnTicket',{...ref(sale),qty:3,external:'MIX-RET',
          file:await upload(cashier,location)});
        const back = await run(lead,'authorizeBack',ref(request),peer);
        const refund = {...ref(back),key:randomUUID(),external:'MIX-REF',file:await upload(cashier,location)};
        await attest('REFUND');
        const paid = await run(cashier,'payBack',refund,peer);
        assert.equal((await run(cashier,'payBack',refund)).id,paid.id);
        assert.deepEqual(await legs(paid,'DUE_OUT','CASH'),split);
        const changeTime = (direction, delta) => owner.query(
          "UPDATE r3_channel SET verified_at=verified_at+$3::int*interval '1 microsecond' WHERE ticket=$1 AND direction=$2",
          [ticket.id, direction, delta],
        );
        const count = () => run(cashier,'countShift',{...ref(refundShift),actual:'100'});
        await changeTime('PAY', -1);
        await assert.rejects(count(), /渠道回执/);
        await changeTime('PAY', 1);
        const counted = await count();
        const seal = () => run(lead,'sealShift',{...ref(counted),actual:'100'},peer);
        await changeTime('REFUND', -1);
        await assert.rejects(seal(), /渠道回执/);
        await changeTime('REFUND', 1);
        await owner.query("UPDATE r3_channel SET reference='LATE-EDIT' WHERE ticket=$1 AND direction='REFUND'", [ticket.id]);
        await assert.rejects(seal(), /渠道回执/);
        await owner.query("UPDATE r3_channel SET reference='MIX-REFUND' WHERE ticket=$1 AND direction='REFUND'", [ticket.id]);
        const sealed = await seal();
        assert.equal((await read(cashier)).handover, sealed.id);
        assert.deepEqual(await legs(paid,'DUE_OUT','CASH'),split);
        console.log('R31_REPLAY=PASS count=pay-bound seal=refund-bound shift=' +
          (refundShift.id === shift.id ? 'net-zero' : 'next'));
        console.log('R31_MIXED=PASS cash=400 change=100 electronic=200 refunded=600 replay=once');
        return;
      }
      const captured = await run(cashier, 'ticket', {
        ...input, key:randomUUID(), external:'ET-VOID', qty:6, electronic:'12', tender:'0',
      });
      await register(captured.id,'CAPTURED-VOID','PAY');
      await assert.rejects(run(cashier,'voidTicket',ref(captured)), /原路退回/);
      await register(captured.id,'REFUNDED-VOID','REFUND');
      await assert.rejects(run(cashier, 'checkout', ref(captured)), /支付凭据/);
      assert.equal((await db.query("SELECT stage FROM r1_documents WHERE id=$1", [captured.id]))[0].stage, 'VERIFY');
      assert.equal((await db.query("SELECT qty::int FROM inv_batches WHERE lot=$1 AND status='RESERVED'", [lot]))[0].qty, 6);
      const voided = await run(cashier,'voidTicket',ref(captured),peer);
      assert.equal(voided.stage,'POSTED');
      assert.deepEqual(await db.query('SELECT status,qty::int FROM inv_batches WHERE lot=$1',[lot]),
        [{status:'AVAILABLE',qty:9}]);
      const ticket = await run(cashier, 'ticket', {
        ...input,
        key: randomUUID(),
        external: 'ET-1',
        qty: 6,
        electronic: '12',
        tender: '0',
      });
      await assert.rejects(run(cashier, 'checkout', ref(ticket)), /待核/);
      await register(ticket.id, 'PAY-1', 'PAY');
      const shiftReceipt = (direction, time) => owner.query(
        `UPDATE r3_channel SET verified_at=${time} WHERE ticket=$1 AND direction=$2`,
        [ticket.id, direction],
      );
      await shiftReceipt('PAY', "clock_timestamp()+interval '1 hour'");
      await assert.rejects(run(cashier, 'checkout', ref(ticket)), /支付凭据/);
      await shiftReceipt('PAY', "clock_timestamp()-interval '1 day'");
      await assert.rejects(run(cashier, 'checkout', ref(ticket)), /支付凭据/);
      await shiftReceipt('PAY', 'clock_timestamp()');
      const [{ runtime }] = await db.query('SELECT quote_ident(current_user) AS runtime');
      await owner.query('GRANT UPDATE(verified_at) ON r3_channel TO ' + runtime);
      try {
        await assert.rejects(run(cashier, 'checkout', ref(ticket)), /支付凭据/);
      } finally {
        await owner.query('REVOKE UPDATE(verified_at) ON r3_channel FROM ' + runtime);
      }
      const sold = await run(cashier, 'checkout', ref(ticket), peer);
      const receipt = async (id) =>
        (await db.query("SELECT data->'trade' AS v FROM r1_documents WHERE id=$1", [id]))[0].v;
      const saleBasis = await receipt(sold.id);
      assert.equal(saleBasis.paymentMerchant, 'TEST31');
      assert.equal(saleBasis.providerRef, 'PAY-1');
      assert.match(saleBasis.paidAt, /^\d{16}$/);
      const issue = { ...ref(sold), qty: 6, external: 'ET-RET', file: await upload(cashier, location) };
      await assert.rejects(run(cashier, 'returnTicket', { ...issue, qty: 3 }), /整票/);
      const requested = await run(cashier, 'returnTicket', issue);
      const back = await run(lead, 'authorizeBack', ref(requested), peer);
      const refund = { ...ref(back), external: 'RF-E', file: await upload(cashier, location) };
      await register(back.id, 'WRONG-1', 'REFUND');
      await assert.rejects(run(cashier, 'payBack', refund), /原路退款待核/);
      await register(ticket.id, 'RF-1', 'REFUND');
      await shiftReceipt('REFUND', "clock_timestamp()+interval '1 hour'");
      await assert.rejects(run(cashier, 'payBack', refund), /支付凭据/);
      await shiftReceipt('REFUND', "(SELECT verified_at FROM r3_channel WHERE ticket=$1 AND direction='PAY')");
      await assert.rejects(run(cashier, 'payBack', refund), /支付凭据/);
      await shiftReceipt('REFUND', 'clock_timestamp()');
      await shiftReceipt('PAY', "verified_at+interval '1 microsecond'");
      await assert.rejects(run(cashier, 'payBack', refund), /支付凭据/);
      await shiftReceipt('PAY', "verified_at-interval '1 microsecond'");
      const paid = await run(cashier, 'payBack', refund, peer);
      const reversal = await receipt(paid.id);
      assert.equal(reversal.paidAt, saleBasis.paidAt);
      assert.equal(reversal.paymentReference, saleBasis.providerRef);
      assert.equal(reversal.providerRef, 'RF-1');
      assert.ok(BigInt(reversal.refundedAt) > BigInt(reversal.paidAt));
      console.log('R31_CHANNEL=PASS refunded-sale=blocked future=denied early=denied microsecond=bound');
      const entries = await db.query(
        'SELECT debit,credit,amount::text,account FROM r2_journal WHERE doc=$1',
        [paid.id],
      );
      assert.deepEqual(entries, [{ debit: 'DUE_OUT', credit: 'CASH', amount: '1200', account: clearing }]);
      assert.deepEqual(
        await db.query('SELECT status,qty::int FROM inv_batches WHERE lot=$1 ORDER BY status', [lot]),
        [
          { status: 'AVAILABLE', qty: 3 },
          { status: 'QUARANTINE', qty: 6 },
        ],
      );
      // Even an attested decline covers only the electronic portion of a mixed tender.
      const mixed = await run(cashier,'ticket',{
        ...input,key:randomUUID(),external:'ET-MIXED',qty:3,electronic:'3',tender:'3',
      });
      const { DeclineProof1798153200000 } = require('../../apps/api/dist/database/migrations/r0/1798153200000-DeclineProof');
      await owner.transaction(tx => new DeclineProof1798153200000().up(tx.queryRunner));
      const [{role}] = await db.query('SELECT quote_ident(current_user) AS role');
      await owner.query('GRANT SELECT ON r3_decline_proof TO '+role);
      await owner.query(
        "INSERT INTO r3_channel(merchant,reference,ticket,direction,currency,amount,outcome) VALUES('TEST31','MIXED',$1,'PAY','CNY',300,'FAILED')",
        [mixed.id],
      );
      await owner.query(`INSERT INTO r3_decline_proof(ticket,merchant,reference,direction,currency,amount,outcome,verified_at,evidence)
        SELECT ticket,merchant,reference,direction,currency,amount,outcome,verified_at,repeat('c',64)
        FROM r3_channel WHERE ticket=$1 AND direction='PAY'`,[mixed.id]);
      await assert.rejects(run(cashier,'voidTicket',ref(mixed)),/终态证明/);
      assert.deepEqual(await db.query("SELECT qty::int FROM inv_batches WHERE lot=$1 AND status='RESERVED'",[lot]),[{qty:3}]);
      console.log('R31_VOID_RULES=PASS captured=blocked refunded=restored mixed=held');
      console.log(
        'R31_ELECTRONIC=PASS fixture=1 wrong-ticket=denied partial=denied original=1200 quarantine=6',
      );
      return;
    } finally {
      await owner.destroy();
    }
  }
  const t = await run(cashier, 'ticket', input);
  assert.equal((await run(cashier, 'ticket', input, peer)).id, t.id);
  await assert.rejects(run(cashier, 'countShift', { ...ref(shift), actual: '100' }), /待核|未决/);
  await db.query('UPDATE r0_records SET version=version+1 WHERE id=$1', [shelf]);
  await assert.rejects(run(cashier, 'checkout', ref(t)), /价目已变化/);
  await run(cashier, 'voidTicket', ref(t));
  await assert.rejects(run(cashier, 'ticket', { ...input, key: randomUUID() }), /交易号已登记/);
  const qty = async () => db.query('SELECT status,qty::int FROM inv_batches WHERE lot=$1', [lot]);
  assert.deepEqual(await qty(), [{ status: 'AVAILABLE', qty: 9 }]);
  const second = await run(cashier, 'ticket', { ...input, key: randomUUID(), external: 'TICKET-002' });
  const pay = { ...ref(second), key: randomUUID() };
  const sale = await run(cashier, 'checkout', pay, peer);
  assert.equal((await run(cashier, 'checkout', pay)).id, sale.id);
  assert.deepEqual(await qty(), [{ status: 'AVAILABLE', qty: 6 }]);
  assert.deepEqual(
    (
      await db.query('SELECT debit,credit,amount::text FROM r2_journal WHERE doc=$1 ORDER BY line', [sale.id])
    ).map((r) => [r.debit, r.credit, r.amount]),
    [
      ['CASH', 'SALES', '600'],
      ['COGS', 'STOCK', '72'],
    ],
  );
  const counted = await run(cashier, 'countShift', { ...ref(shift), actual: '106' });
  await assert.rejects(run(cashier, 'sealShift', { ...ref(counted), actual: '106' }), /不同自然人/);
  await assert.rejects(run(lead, 'sealShift', { ...ref(counted), actual: '105' }), /复点/);
  const sealed = await run(lead, 'sealShift', { ...ref(counted), actual: '106' }, peer);
  assert.equal((await read(cashier)).handover, sealed.id);
  await assert.rejects(run(cashier, 'openShift', { float:'106' }), /上一封班/);
  await assert.rejects(run(cashier, 'openShift', { float:'106', ...ref(counted) }), /上一封班/);
  await assert.rejects(run(cashier, 'openShift', { float:'105', ...ref(sealed) }), /备用金/);
  const handover = { float: '106', ...ref(sealed), key: randomUUID() };
  const requests = [handover, {...handover,key:randomUUID()}];
  const race = await Promise.allSettled(requests.map((b,i) => run(cashier,'openShift',b,i?peer:undefined)));
  assert.equal(race.filter(r => r.status==='fulfilled').length,1);
  assert.match(String(race.find(r=>r.status==='rejected').reason),/未结/);
  const winner = race.findIndex(r=>r.status==='fulfilled');
  const open2 = race[winner].value;
  assert.equal((await run(cashier,'openShift',requests[winner])).id,open2.id);
  const [stored]=await db.query('SELECT data FROM r1_documents WHERE id=$1',[open2.id]);
  assert.equal(stored.data.ref,sealed.id);
  assert.equal(stored.data.referenceVersion,sealed.version);
  assert.equal((await read(cashier)).handover, undefined);
  console.log('R31_HANDOVER=PASS stale=denied cash=10600 concurrent=1 replay=1');
  const recallBy = (who) =>
    op(who, 'trade', { task: 'recall', warehouse, lot, external: 'R31-recall', proof });
  await assert.rejects(recallBy(f.review), /全部销售去向权限/);
  const inspector = await member('recall31', 'release,shopLead,attachment');
  const recalled = await recallBy(inspector);
  const result = await call(inspector, 'tradeBoard', { warehouse });
  const tickets = result.recalls.find((r) => r.id === recalled.id).tickets;
  assert.deepEqual(
    tickets.map((r) => [r.id, r.qty]),
    [[sale.id, 3]],
  );
  assert.deepEqual(await qty(), [{ status: 'FROZEN', qty: 6 }]);
  const issue = { ...ref(sale), qty: 3, external: 'return-31', file: await upload(cashier, location) };
  await assert.rejects(run(cashier, 'returnTicket', { ...issue, qty: 6 }), /累计数量/);
  const requested = await run(cashier, 'returnTicket', issue);
  await assert.rejects(run(cashier, 'returnTicket', issue), /待审退货/);
  await assert.rejects(run(cashier, 'authorizeBack', ref(requested)), /不同自然人/);
  const role = await seed('role', { set: await seed('set', { actions: 'pos' }, 'ROOT') }, 'ROOT');
  const denied = await seed('grant', {
    role,
    member: cashier.id,
    scope: warehouse,
    target: 'shop',
    effect: '拒绝',
  });
  await assert.rejects(run(lead, 'authorizeBack', ref(requested)), /权限|授权/);
  await db.query("UPDATE r0_records SET state='FROZEN' WHERE id=$1", [denied]);
  const back = await run(lead, 'authorizeBack', ref(requested), peer);
  assert.deepEqual(
    (await qty()).sort((a, b) => a.status.localeCompare(b.status)),
    [
      { status: 'FROZEN', qty: 6 },
      { status: 'QUARANTINE', qty: 3 },
    ],
  );
  await assert.rejects(run(cashier, 'countShift', { ...ref(open2), actual: '106' }), /退款/);
  const refund = {
    ...ref(back),
    external: 'RF-31',
    file: await upload(cashier, location),
    key: randomUUID(),
  };
  const paid = await run(cashier, 'payBack', refund);
  assert.equal((await run(cashier, 'payBack', refund, peer)).id, paid.id);
  await assert.rejects(run(cashier, 'payBack', { ...refund, key: randomUUID() }), /已退款/);
  const due = (
    await db.query('SELECT debit,credit,amount::text FROM r2_journal WHERE debt=$1 ORDER BY debit', [back.id])
  )
    .map((r) => [r.debit, r.credit, r.amount])
    .sort();
  assert.deepEqual(
    due,
    [
      ['DUE_OUT', 'CASH', '600'],
      ['SALES', 'DUE_OUT', '600'],
      ['STOCK', 'COGS', '72'],
    ].sort(),
  );
  const seen = await call(inspector, 'tradeBoard', { warehouse });
  assert.equal(seen.recalls.find((r) => r.id === recalled.id).tickets[0].qty, 0);
  const noticeKey = randomUUID();
  const notice = await op(inspector, 'trade', {
    key: noticeKey,
    task: 'notifyRecall',
    warehouse,
    ...ref(recalled),
    ticket: sale.id,
    external: 'R31-notice',
    proof,
    file: await upload(inspector, warehouse),
  });
  assert.equal((await call(inspector, 'opsReceipt', { intent: noticeKey }, peer)).code, notice.code);
  assert.ok((await call(inspector, 'tradeBoard', { warehouse })).recalls.some((d) => d.id === notice.id));
  if (process.argv.includes('--retail-period')) {
    const peerInspector = await member('peer31', 'release,shopLead,attachment');
    const recallAction = (actor, task, data) => op(actor, 'trade', { task, warehouse, proof, ...data });
    await recallAction(peerInspector, 'ackRecall', ref(notice));
    const request = await recallAction(inspector, 'requestRecovery', {
      ...ref(recalled),
      external: 'CLOSE31',
      file: await upload(inspector, warehouse),
    });
    await recallAction(peerInspector, 'verifyRecovery', ref(request));
  }
  if (deposit) await require('./retail-cash-check.cjs').verifyCash({
    db, f, open2, cashier, lead, read, run, till, clearing, deposit, location,
  });
  const closing = deposit ? '93' : '100';
  const diff = await run(cashier, 'countShift', {
    ...ref(open2),
    actual: '99',
    file: await upload(cashier, location),
  });
  await assert.rejects(run(lead, 'sealShift', { ...ref(diff), actual: '100' }), /盘差/);
  await assert.rejects(run(cashier, 'requestRecount', ref(diff)), /不同自然人/);
  const relief = process.argv.includes('--relief');
  let counter = relief ? await member('counter31', 'pos,shopLead,attachment') : cashier;
  let recount;
  if (relief) {
    const assign = { ...ref(diff), assignee: counter.id, file: await upload(lead, location) };
    const choices = async who => (await read(who)).docs.find(d => d.id === diff.id).relief;
    assert.equal(await choices(lead), undefined);
    await assert.rejects(run(lead, 'relieveShift', assign), /仍可点收/);
    // The terminal can be lost while the account is active. A supervisor cannot
    // take over until the original operator's authority is actually withdrawn.
    await db.query("UPDATE r0_records SET state='FROZEN' WHERE id=$1", [cashier.grant]);
    assert((await choices(lead)).some(u => u.id === counter.id));
    await assert.rejects(run(cashier, 'countShift', { ...ref(diff), actual: closing }, peer), /权限|授权|范围/);
    await db.query("UPDATE r0_records SET state='ACTIVE' WHERE id=$1", [cashier.grant]);
    await db.query("UPDATE r0_users SET status='DISABLED' WHERE id=$1", [cashier.id]);
    await assert.rejects(run(lead, 'requestRecount', ref(diff)), /失效/);
    const alias = await member('counter-alias31', 'pos,shopLead,attachment');
    await db.query('UPDATE r0_users SET person=$1 WHERE id=$2',[cashier.person,alias.id]);
    alias.person = cashier.person;
    assert.equal(await choices(alias), undefined);
    const eligible = await choices(lead);
    assert(eligible.some(u => u.id === counter.id));
    assert(!eligible.some(u => [alias.id, cashier.id, lead.id, applicant.id].includes(u.id)));
    for (const patch of [{ assignee: alias.id }, { assignee: lead.id }, { assignee: applicant.id },
      { version: diff.version + 1 }, { file: await upload(counter, location) }, { file: undefined }])
      await assert.rejects(run(lead, 'relieveShift', { ...assign, ...patch }));
    const race = await Promise.allSettled([run(lead, 'relieveShift', assign), run(lead, 'relieveShift', assign, peer)]);
    assert.equal(race.filter(r => r.status === 'fulfilled').length, 1);
    recount = race.find(r => r.status === 'fulfilled').value;
    await db.query("UPDATE r0_users SET status='ACTIVE' WHERE id=$1", [cashier.id]);
    await assert.rejects(run(cashier, 'countShift', { ...ref(recount), actual: closing }), /本人/);
    await assert.rejects(run(lead, 'relieveShift', { ...assign, ...ref(recount) }), /仍可点收/);
    // Another loss of authority invalidates the first relief assignment. The
    // original operator and any aliases are still excluded from the new list.
    await db.query("UPDATE r0_records SET state='FROZEN' WHERE id=$1", [counter.grant]);
    const nextCounter = await member('reserve-counter31', 'pos,shopLead,attachment');
    assert(!(await choices(lead)).some(u => [cashier.id, alias.id, counter.id].includes(u.id)));
    await assert.rejects(run(counter, 'countShift', { ...ref(recount), actual: closing }), /权限|授权|范围/);
    recount = await run(lead, 'relieveShift', { ...ref(recount), assignee: nextCounter.id,
      file: await upload(lead, location) }, peer);
    await db.query("UPDATE r0_records SET state='ACTIVE' WHERE id=$1", [counter.grant]);
    await assert.rejects(run(counter, 'countShift', { ...ref(recount), actual: closing }), /本人/);
    counter = nextCounter;
    console.log('R31_RELIEF_REASSIGN=PASS old-grant=denied replaced=1 former-counter=denied');
    console.log('R31_RELIEF=PASS disabled=assigned alias=denied proof=bound race=one reactivated=denied');
  } else recount = await run(
    lead,
    'requestRecount',
    { ...ref(diff), file: await upload(lead, location) },
    peer,
  );
  await assert.rejects(
    run(counter, 'ticket', { ...input, key: randomUUID(), external: 'DENY-REOPEN' }),
    /复点期间/,
  );
  await assert.rejects(run(counter, 'countShift', { ...ref(diff), actual: '100' }), /版本/);
  const corrected = await run(counter, 'countShift', { ...ref(recount), actual: closing });
  if (relief) {
    for (const who of [cashier,counter])
      await assert.rejects(run(who,'sealShift',{ ...ref(corrected), actual: closing }), /不同自然人/);
  }
  await run(lead, 'sealShift', { ...ref(corrected), actual: closing }, peer);
  assert.equal(
    (
      await db.query(
        "SELECT snapshot->'data'->'trade'->>'actual' AS actual FROM r1_steps WHERE doc=$1 AND version=$2",
        [diff.id, diff.version],
      )
    )[0].actual,
    '9900',
  );
  await enable(false);
  assert.equal((await read(cashier)).enabled, false);
  await assert.rejects(run(cashier, 'openShift', { float: '106' }), /未启用/);
  console.log(
    'R31_RETAIL=PASS qty=9->6 void=restored sales=600 COGS=72 replay=1 sealed=independent variance=denied recount=sealed recall=3+6 refund=600 quarantine=3 OFF=read-only',
  );
}
const { check } = require('./valuation-check.cjs');
module.exports = { run };
if (require.main === module)
  withDatabase(
    (ctx) => exercise(ctx, (f) => check(ctx, f, (data) => run(ctx, data))),
    true,
    false,
    false,
    true,
  ).catch((e) => {
    console.error(
      'R31_FAIL',
      e.code || e.name,
      e.message?.slice(0, 134),
      e.stack
        ?.split('\n')
        .filter((s) => s.includes('/r0/'))
        .slice(0, 5),
    );
    process.exitCode = 1;
  });
