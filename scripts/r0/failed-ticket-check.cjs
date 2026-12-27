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
    const alias = await member('other-checkout31', 'shopLead,pos,pay,attachment');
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
