const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { connection } = require('../../apps/api/dist/r0/storage');

exports.checkFailure = async ({
  ctx,
  args,
  db,
  f,
  shop,
  shift,
  cashier,
  lead,
  run,
  read,
  location,
  input,
}) => {
  const { member, ref, peer, upload } = f;
  const controller = await connection(args, true).initialize();
  try {
    const cashier2 = await member('payment-witness31', 'pos,pay,attachment');
    const noPay = await member('no-payment31', 'pos,attachment');
    const alias = await member('other-checkout31', 'shopLead,pos,pay,treasury,attachment');
    await db.query('UPDATE r0_users SET person=$1 WHERE id=$2', [cashier.person, alias.id]);
    alias.person = cashier.person;
    await controller.query("INSERT INTO r3_merchant(shop,merchant) VALUES($1,'TEST31')", [shop]);
    const held = await run(cashier, 'ticket', {
      ...input,
      key: randomUUID(),
      external: 'FAILED-31',
      tender: '0',
      electronic: '6',
    });
    const inspect = async (who) => (await read(who)).docs.find((d) => d.id === held.id);
    const grant = (who, status) =>
      db.query('UPDATE r0_records SET state=$1 WHERE id=$2', [status, who.grant]);
    const refundedForHandover = async (suffix) => {
      await grant(cashier, 'ACTIVE');
      const doc = await run(cashier, 'ticket', {
        ...input, key: randomUUID(), external: 'CANCEL-31-' + suffix, tender: '0', electronic: '6',
      });
      await grant(cashier, 'FROZEN');
      const pay = (direction) => controller.query(
        "INSERT INTO r3_channel(merchant,reference,ticket,direction,currency,amount,outcome) VALUES('TEST31',$1,$2,$3,'CNY',600,'CONFIRMED')",
        [direction + '-TRANSFER-' + suffix, doc.id, direction],
      );
      await pay('PAY');
      const file = await upload(lead, location);
      await assert.rejects(run(lead, 'requestRefundVoid', { ...ref(doc), file }));
      await pay('REFUND');
      return { doc, file };
    };
    const offer = { ...ref(held), file: await upload(lead, location) };
    const request = () => run(lead, 'requestFailedVoid', offer);
    await grant(cashier, 'FROZEN');
    await assert.rejects(request(), /失败支付/);
    await assert.rejects(
      run(lead, 'relieveShift', { ...ref(shift), file: offer.file, assignee: cashier2.id }),
      /未决/,
    );
    const channel = (direction, ref, cents, result) =>
      controller.query(
        "INSERT INTO r3_channel(merchant,reference,ticket,direction,currency,amount,outcome) VALUES('TEST31',$1,$2,$3,'CNY',$4,$5)",
        [ref, held.id, direction, cents, result],
      );
    await channel('PAY', 'DECLINED-31', 600, 'CONFIRMED');
    await assert.rejects(request(), /失败支付/);
    const receipt = (outcome, cents, currency) =>
      controller.query(
        "UPDATE r3_channel SET outcome=$1,amount=$2,currency=$3 WHERE ticket=$4 AND direction='PAY'",
        [outcome, cents, currency, held.id],
      );
    for (const patch of [
      [601, 'CNY'],
      [600, 'EUR'],
    ]) {
      await receipt('FAILED', ...patch);
      await assert.rejects(request(), /失败支付/);
    }
    await receipt('FAILED', 600, 'CNY');
    await assert.rejects(request(), /失败支付/);
    const {
      DeclineProof1798153200000,
    } = require('../../apps/api/dist/database/migrations/r0/1798153200000-DeclineProof');
    const migration = new DeclineProof1798153200000();
    const apply = (method) => controller.transaction((tx) => migration[method](tx.queryRunner));
    await apply('up');
    await apply('down');
    await apply('up');
    await assert.rejects(request(), /失败支付/);
    const [{ role }] = await db.query('SELECT quote_ident(current_user) AS role');
    await controller.query('GRANT SELECT ON r3_decline_proof TO ' + role);
    await assert.rejects(request(), /失败支付/);
    const attest = `INSERT INTO r3_decline_proof(ticket,merchant,reference,direction,currency,amount,outcome,verified_at,evidence)
      SELECT ticket,merchant,reference,direction,currency,amount,outcome,verified_at,repeat('a',64)
      FROM r3_channel WHERE ticket=$1 AND direction='PAY'`;
    await assert.rejects(db.query(attest, [held.id]), { code: '42501' });
    await controller.query(attest, [held.id]);
    await assert.rejects(apply('down'), /拒绝回退/);
    await controller.query('GRANT UPDATE(evidence) ON r3_decline_proof TO ' + role);
    await assert.rejects(request(), /失败支付/);
    await controller.query('REVOKE UPDATE(evidence) ON r3_decline_proof FROM ' + role);
    await grant(cashier, 'ACTIVE');
    await assert.rejects(request(), /失败支付/);
    await grant(cashier, 'FROZEN');
    assert.equal((await inspect(lead)).failure, 'request');
    await assert.rejects(
      run(alias, 'requestFailedVoid', { ...offer, file: await upload(alias, location) }),
      /失败支付/,
    );
    if (process.argv.includes('--failure-browser')) {
      await require('./trial-browser.cjs').browserTrial(
        ctx,
        f,
        '门店收银',
        'shopLead,attachment',
        async ({ page, button, submit, signIn }) => {
          const requestLabel = '申请作废失败支付',
            confirmLabel = '复核失败支付并解占';
          const attach = async (view, background) => {
            const sharp = require('../../apps/api/node_modules/sharp');
            const buffer = await sharp({ create: { width: 6, height: 8, channels: 3, background } })
              .png()
              .toBuffer();
            await view
              .locator('input[type=file]')
              .setInputFiles({ name: 'proof.png', mimeType: 'image/png', buffer });
          };
          await button(requestLabel).click();
          await attach(page, 'red');
          await submit(requestLabel);
          await button('撤回作废申请').waitFor();
          assert.equal(await button(confirmLabel).count(), 0);
          const restricted = await signIn('denied31', 'pos,attachment');
          await restricted.page.getByText('等待独立核对支付失败凭证').first().waitFor();
          assert.equal(await restricted.button(confirmLabel).count(), 0);
          const checker = await signIn('independent31', 'pos,pay,attachment');
          await checker.button(confirmLabel).click();
          await attach(checker.page, 'blue');
          await checker.submit(confirmLabel);
          await checker.button(confirmLabel).waitFor({ state: 'detached' });
          assert.equal((await inspect(lead)).stage, 'VOID');
          assert.deepEqual(
            await db.query('SELECT status,qty::int FROM inv_batches WHERE lot=$1', [input.lot]),
            [{ status: 'AVAILABLE', qty: 9 }],
          );
          await button('刷新业务').click();
          await button('撤回作废申请').waitFor({ state: 'detached' });
          await button('申请补货').waitFor({ state: 'detached' });
          await page.getByText('已作废', { exact: true }).first().waitFor();
          const { doc } = await refundedForHandover('browser');
          await button('刷新业务').click();
          await button('申请作废已退款小票').click();
          await attach(page, 'gold');
          await submit('申请作废已退款小票');
          await button('撤回退款作废申请').waitFor();
          await checker.button('刷新业务').click();
          await checker.page.getByText('等待独立核对原路退款凭证').first().waitFor();
          assert.equal(await checker.button('复核原路退款并解占').count(), 0);
          const finance = await signIn('treasury31', 'pos,pay,treasury,attachment');
          await finance.button('复核原路退款并解占').click();
          await attach(finance.page, 'green');
          await finance.submit('复核原路退款并解占');
          await finance.button('复核原路退款并解占').waitFor({ state: 'detached' });
          assert.equal((await read(lead)).docs.find(d => d.id === doc.id).stage, 'VOID');
          console.log('R31_REFUND_LEAD_BROWSER=PASS roles=3 no-treasury=hidden restored=1');
        },
      );
      console.log('R31_FAILED_BROWSER=PASS independent=1 missing-pay=denied supervisor=cleared');
      return;
    }
    const decision = await request();
    assert.equal((await inspect(lead)).failure, 'withdraw');
    assert.equal((await inspect(cashier2)).failure, 'confirm');
    assert.equal((await inspect(noPay)).failure, undefined);
    const proof = await upload(cashier2, location);
    const approve = (source, actor = cashier2) =>
      run(actor, 'confirmFailedVoid', { ...ref(source), file: proof }, peer);
    await assert.rejects(approve(decision, noPay));
    await assert.rejects(approve(decision, alias));
    await assert.rejects(approve(held), /版本/);
    await grant(lead, 'FROZEN');
    await assert.rejects(approve(decision), /失败支付/);
    await grant(lead, 'ACTIVE');
    const reset = await run(lead, 'withdrawFailedVoid', ref(decision));
    const renewed = await run(lead, 'requestFailedVoid', {
      ...ref(reset),
      file: await upload(lead, location),
    });
    await channel('REFUND', 'CONFLICT-31', 600, 'CONFIRMED');
    await assert.rejects(approve(renewed), /失败支付/);
    await controller.query("DELETE FROM r3_channel WHERE ticket=$1 AND direction='REFUND'", [held.id]);
    await assert.rejects(receipt('CONFIRMED', 600, 'CNY'), { code: '23503' });
    const command = { ...ref(renewed), file: proof, key: randomUUID() };
    const other = { ...command, key: randomUUID() };
    const race = await Promise.allSettled([
      run(cashier2, 'confirmFailedVoid', command),
      run(cashier2, 'confirmFailedVoid', other, peer),
    ]);
    if (race.every((r) => r.status === 'rejected')) throw race[0].reason;
    assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1);
    const released = race.find((r) => r.status === 'fulfilled').value;
    const winner = race[0].status === 'fulfilled';
    assert.equal(
      (await run(cashier2, 'confirmFailedVoid', winner ? command : other, winner ? peer : undefined)).id,
      released.id,
    );
    assert.equal((await inspect(lead)).stage, 'VOID');
    await assert.rejects(receipt('CONFIRMED', 600, 'CNY'), { code: '23503' });
    for (const sql of [
      "UPDATE r3_decline_proof SET evidence=repeat('b',64)",
      'DELETE FROM r3_decline_proof',
      'TRUNCATE r3_decline_proof',
    ])
      await assert.rejects(db.query(sql), { code: '42501' });
    assert.deepEqual(await db.query('SELECT status,qty::int FROM inv_batches WHERE lot=$1', [input.lot]), [
      { status: 'AVAILABLE', qty: 9 },
    ]);
    assert.equal(
      (await db.query("SELECT id FROM r1_documents WHERE kind='t.voidTicket' AND data->>'ref'=$1", [held.id]))
        .length,
      1,
    );
    assert.deepEqual(
      await db.query('SELECT * FROM r2_journal WHERE doc=ANY($1::uuid[])', [[held.id, released.id]]),
      [],
    );
    await grant(cashier, 'ACTIVE');
    // A mutable channel row must not release stock even for the original author.
    const own = await run(cashier, 'ticket', {
      ...input,
      key: randomUUID(),
      external: 'FAILED-OWN-31',
      tender: '0',
      electronic: '6',
    });
    const original = { ...ref(own), key: randomUUID() };
    const stock = () =>
      db.query('SELECT status,qty::int FROM inv_batches WHERE lot=$1 ORDER BY status', [input.lot]);
    const heldStock = [
      { status: 'AVAILABLE', qty: 6 },
      { status: 'RESERVED', qty: 3 },
    ];
    await controller.query(
      "INSERT INTO r3_channel(merchant,reference,ticket,direction,currency,amount,outcome) VALUES('TEST31','DECLINED-OWN',$1,'PAY','CNY',600,'FAILED')",
      [own.id],
    );
    await assert.rejects(run(cashier, 'voidTicket', ref(own)), /终态证明/);
    assert.deepEqual(await stock(), heldStock);
    await controller.query(attest.replace("repeat('a',64)", "repeat('b',64)"), [own.id]);
    await controller.query(
      "INSERT INTO r3_channel(merchant,reference,ticket,direction,currency,amount,outcome) VALUES('TEST31','CONFLICT-OWN',$1,'REFUND','CNY',600,'CONFIRMED')",
      [own.id],
    );
    await assert.rejects(run(cashier, 'voidTicket', ref(own)), /终态证明/);
    await controller.query("DELETE FROM r3_channel WHERE ticket=$1 AND direction='REFUND'", [own.id]);
    await controller.query('GRANT UPDATE(evidence) ON r3_decline_proof TO ' + role);
    await assert.rejects(run(cashier, 'voidTicket', ref(own)), /终态证明/);
    await controller.query('REVOKE UPDATE(evidence) ON r3_decline_proof FROM ' + role);
    await assert.rejects(run(cashier2, 'voidTicket', ref(own)));
    assert.deepEqual(await stock(), heldStock);
    const cancelled = await run(cashier, 'voidTicket', original);
    assert.equal((await run(cashier, 'voidTicket', original, peer)).id, cancelled.id);
    await assert.rejects(run(cashier, 'voidTicket', ref(own)));
    assert.deepEqual(await stock(), [{ status: 'AVAILABLE', qty: 9 }]);
    assert.deepEqual(
      await db.query('SELECT 1 FROM r2_journal WHERE doc=ANY($1::uuid[])', [[own.id, cancelled.id]]),
      [],
    );
    // Confirmed money returned before sale must leave no cash or sales journal.
    const paid = await run(cashier, 'ticket', {
      ...input,
      key: randomUUID(),
      external: 'REFUNDED-31',
      tender: '0',
      electronic: '6',
    });
    const refundKey = { ...ref(paid), key: randomUUID() };
    const insertReceipt = (direction, reference, cents, when) =>
      controller.query(
        "INSERT INTO r3_channel(merchant,reference,ticket,direction,currency,amount,outcome,verified_at) VALUES('TEST31',$1,$2,$3,'CNY',$4,'CONFIRMED',coalesce($5::timestamptz,clock_timestamp()))",
        [reference, paid.id, direction, cents, when ?? null],
      );
    await insertReceipt('PAY', 'CHARGED-31', 600);
    await assert.rejects(run(cashier, 'voidTicket', ref(paid)), /原路退回/);
    await insertReceipt('REFUND', 'CREDITED-31', 599);
    await assert.rejects(run(cashier, 'voidTicket', ref(paid)), /金额/);
    const refundLine = " WHERE ticket=$1 AND direction='REFUND'";
    const setRefund = (sql) => controller.query('UPDATE r3_channel SET ' + sql + refundLine, [paid.id]);
    await setRefund("amount=600,verified_at=clock_timestamp()+interval '1 hour'");
    await assert.rejects(run(cashier, 'voidTicket', ref(paid)), /回执/);
    await setRefund("verified_at=clock_timestamp()-interval '1 day'");
    await assert.rejects(run(cashier, 'voidTicket', ref(paid)), /回执/);
    await setRefund('verified_at=clock_timestamp()');
    await controller.query('GRANT UPDATE(reference) ON r3_channel TO ' + role);
    await assert.rejects(run(cashier, 'voidTicket', ref(paid)), /回执/);
    await controller.query('REVOKE UPDATE(reference) ON r3_channel FROM ' + role);
    assert.deepEqual(await stock(), heldStock);
    const credited = await run(cashier, 'voidTicket', refundKey);
    assert.equal((await run(cashier, 'voidTicket', refundKey, peer)).id, credited.id);
    assert.deepEqual(await stock(), [{ status: 'AVAILABLE', qty: 9 }]);
    assert.deepEqual(
      await db.query('SELECT 1 FROM r2_journal WHERE doc=ANY($1::uuid[])', [[paid.id, credited.id]]),
      [],
    );
    // Re-read the real rows with the runtime identity after voiding. Change the
    // verifier's receipts through the separate disposable owner connection.
    const { load } = require('../../apps/api/dist/r0/workflow');
    const { Operations } = require('../../apps/api/dist/r0/operations-store');
    const { Business } = require('../../apps/api/dist/r0/trade-store');
    const { verifyRefundedVoids } = require('../../apps/api/dist/r0/refunded-ticket');
    const { WmsService } = require('../../apps/api/dist/modules/wms/wms.service');
    await db.transaction(async (tx) => {
      const catalog = await load(tx);
      const x = await new Operations(tx, catalog, cashier, {}, randomUUID()).init();
      const doc = x.docs.find((d) => d.id === credited.id);
      const ledger = await new Business(x, catalog.index.get(doc.anchor)).init();
      const replay = () => verifyRefundedVoids(ledger, [doc]);
      assert.ok((await replay()).has(doc.id));
      for (const [direction, change, restore] of [
        ['PAY', "outcome='FAILED'", "outcome='CONFIRMED'"],
        ['REFUND', 'amount=599', 'amount=600'],
        ['PAY', "currency='THB'", "currency='CNY'"],
        ['REFUND', "reference='REPLACED-31'", "reference='CREDITED-31'"],
        [
          'PAY',
          "verified_at=verified_at-interval '1 microsecond'",
          "verified_at=verified_at+interval '1 microsecond'",
        ],
      ]) {
        const alter = (sql) =>
          controller.query('UPDATE r3_channel SET ' + sql + ' WHERE ticket=$1 AND direction=$2', [
            paid.id,
            direction,
          ]);
        await alter(change);
        try {
          await assert.rejects(replay(), /原路退回/);
          await assert.rejects(
            WmsService.postPilotLeg(tx, {
              doc: doc.id,
              version: doc.version,
              actor: cashier.id,
              lot: input.lot,
              location,
              leg: 1,
              inventory: doc.data.inventoryDay,
              policy: {},
              intent: randomUUID(),
              qty: -3,
              status: 'RESERVED',
              refundedVoid: true,
            }),
            /Invalid inventory source/,
          );
        } finally {
          await alter(restore);
        }
        assert.ok((await replay()).has(doc.id));
      }
    });
    await assert.rejects(run(cashier, 'checkout', ref(paid)), /状态|版本/);
    assert.deepEqual(await stock(), [{ status: 'AVAILABLE', qty: 9 }]);
    console.log('R31_REFUNDED_RECEIPT=PASS after-void=5 wms=5 restored=5 resale=denied');
    const finance = await member('refund-witness31', 'pos,pay,treasury,attachment');
    const handover = await refundedForHandover('A');
    const handoff = handover.doc;
    const init = { ...ref(handoff), file: handover.file };
    const refundedRow = async (who) => (await read(who)).docs.find(d => d.id === handoff.id);
    await assert.rejects(run(alias, 'requestRefundVoid', init));
    await assert.rejects(run(lead, 'requestFailedVoid', init));
    const pending = await run(lead, 'requestRefundVoid', init);
    const sign = { ...ref(pending), file: await upload(finance, location) };
    await assert.rejects(run(lead, 'withdrawFailedVoid', ref(pending)));
    await assert.rejects(run(alias, 'confirmRefundVoid', { ...ref(pending), file: await upload(alias, location) }), /独立/);
    await assert.rejects(run(finance, 'confirmFailedVoid', sign));
    assert.equal((await refundedRow(cashier2)).failure, undefined);
    await assert.rejects(run(cashier2, 'confirmRefundVoid', { ...ref(pending), file: proof }));
    await grant(cashier, 'ACTIVE');
    await assert.rejects(run(finance, 'confirmRefundVoid', sign));
    await assert.rejects(run(cashier, 'checkout', ref(pending)));
    await grant(cashier, 'FROZEN');
    await grant(lead, 'FROZEN');
    await assert.rejects(run(finance, 'confirmRefundVoid', sign));
    await grant(lead, 'ACTIVE');
    const alter = (cents) => controller.query('UPDATE r3_channel SET amount=$2' + refundLine, [handoff.id, cents]);
    await alter(599);
    await assert.rejects(run(finance, 'confirmRefundVoid', sign));
    assert.deepEqual(await stock(), heldStock);
    const back = await run(lead, 'withdrawRefundVoid', ref(pending));
    await alter(600);
    const second = await run(lead, 'requestRefundVoid', { ...ref(back), file: handover.file });
    await assert.rejects(run(finance, 'confirmRefundVoid', sign));
    await controller.query("UPDATE r3_channel SET verified_at=clock_timestamp()" + refundLine, [handoff.id]);
    await assert.rejects(run(finance, 'confirmRefundVoid', { ...sign, ...ref(second) }));
    const clear = await run(lead, 'withdrawRefundVoid', ref(second));
    const third = await run(lead, 'requestRefundVoid', { ...ref(clear), file: handover.file });
    const keys = [0,1].map(() => ({ ...sign, ...ref(third), key: randomUUID() }));
    const attempts = await Promise.allSettled(keys.map((key, i) =>
      run(finance, 'confirmRefundVoid', key, i ? peer : undefined)));
    const win = attempts.findIndex(r => r.status === 'fulfilled');
    if (win === -1) throw attempts[0].reason;
    assert.equal(attempts.filter(r => r.status === 'fulfilled').length, 1);
    const result = attempts[win].value;
    assert.equal((await run(finance, 'confirmRefundVoid', keys[win], peer)).id, result.id);
    assert.deepEqual(await stock(), [{ status: 'AVAILABLE', qty: 9 }]);
    assert.deepEqual(await db.query('SELECT 1 FROM r2_journal WHERE doc=ANY($1::uuid[])', [[handoff.id, result.id]]), []);
    assert.equal((await refundedRow(lead)).stage, 'VOID');
    await grant(cashier, 'ACTIVE');
    console.log('R31_REFUND_LEAD=PASS withdraw=2 changed=denied stale=denied race=one replay=once journal=0');
    // Withdrawal returns the original ticket to its owner. The abandoned
    // application remains in the version chain but never consumes a second receipt.
    const resumed = await refundedForHandover('B');
    const pendingB = await run(lead, 'requestRefundVoid', { ...ref(resumed.doc), file: resumed.file });
    await grant(cashier, 'ACTIVE');
    await assert.rejects(run(cashier, 'voidTicket', ref(pendingB)), /未撤回/);
    const restored = await run(lead, 'withdrawRefundVoid', ref(pendingB));
    const ownerKey = { ...ref(restored), key: randomUUID() };
    const self = await run(cashier, 'voidTicket', ownerKey);
    assert.equal((await run(cashier, 'voidTicket', ownerKey, peer)).id, self.id);
    assert.deepEqual(await stock(), [{ status: 'AVAILABLE', qty: 9 }]);
    const claims = await db.query(
      "SELECT id FROM r1_documents WHERE data->'trade'->>'providerRef' IN ('REFUND-TRANSFER-A','REFUND-TRANSFER-B')",
    );
    assert.deepEqual(claims.map(row => row.id).sort(), [result.id, self.id].sort());
    await db.transaction(async (tx) => {
      const catalog = await load(tx);
      const x = await new Operations(tx, catalog, cashier, {}, randomUUID()).init();
      const warehouse = x.docs.find(row => row.id === self.id).anchor;
      const ledger = await new Business(x, catalog.index.get(warehouse)).init();
      const sources = x.docs.filter(row => row.id === result.id || row.id === self.id);
      assert.equal((await verifyRefundedVoids(ledger, sources)).size, 2);
      for (const [voidId, ticketId, actor, step] of [
        [result.id, handoff.id, finance.id, third.version],
        [self.id, resumed.doc.id, cashier.id, pendingB.version],
      ]) {
        const doc = sources.find(row => row.id === voidId);
        const [saved] = await controller.query('SELECT snapshot FROM r1_steps WHERE doc=$1 AND version=$2', [ticketId,step]);
        try {
          await controller.query("UPDATE r1_steps SET snapshot=snapshot #- '{data,trade,paymentReference}' WHERE doc=$1 AND version=$2", [ticketId,step]);
          await assert.rejects(verifyRefundedVoids(ledger, [doc]), /原路退回/);
          await assert.rejects(WmsService.postPilotLeg(tx, {
            doc: voidId, version: doc.version, actor, lot: input.lot, location, leg: 1,
            inventory: doc.data.inventoryDay, policy: {}, intent: randomUUID(),
            qty: -3, status: 'RESERVED', refundedVoid: true,
          }), /Invalid inventory source/);
        } finally {
          await controller.query('UPDATE r1_steps SET snapshot=$3 WHERE doc=$1 AND version=$2', [ticketId,step,saved.snapshot]);
        }
      }
      assert.equal((await verifyRefundedVoids(ledger, sources)).size, 2);
    });
    console.log('R31_REFUND_RESUME=PASS self=restored proof=one-per-void tamper=2 wms=2');
    console.log(
      'R31_REFUNDED_VOID=PASS partial=denied future=denied order=denied writable=denied replay=once journal=0',
    );
    console.log(
      'R31_CASHIER_FAILED=PASS mutable=denied conflict=denied writable=denied replay=once journal=0',
    );
    console.log(
      'R31_FAILED_VOID=PASS no-receipt=denied confirmed=denied refund=denied revoked=denied alias=denied release=once journal=0 final-proof=runtime-read-only',
    );
  } finally {
    await controller.destroy();
  }
};
