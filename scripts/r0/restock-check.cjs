// Called only with the disposable cluster from retail-check.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

async function exerciseRestock(ctx, f, { lot, cashier, lead, till, clearing, enable }) {
  const { appDb: db } = ctx;
  const { op, call, ref, proof, upload, member, seed, warehouse: supply, station, peer, sku } = f;
  const warehouse = await seed('warehouse', { station, purpose: '成品' });
  const bin = async (purpose) => seed('location', { zone: await seed('zone', { warehouse, purpose }) });
  const location = await bin('成品'),
    intake = await bin('待检');
  const opening = await op(f.store, 'opening', {
    qty: 0,
    location: intake,
    proof,
    file: await upload(f.store, intake),
  });
  await op(f.review, 'approveOpening', ref(opening), peer);
  const terminal = 'RESTOCK-B';
  const shop = await seed('shop', { warehouse, location, terminal, supply, till, clearing });
  const scope = { warehouse, shop, terminal };
  const cmd = (user, task, data = {}, ds) => op(user, 'retail', { ...scope, task, proof, ...data }, ds);
  const board = (user) => call(user, 'retailBoard', scope);
  const current = async (id) => (await db.query('SELECT * FROM r1_documents WHERE id=$1', [id]))[0];
  const ask = async (qty, external) => {
    const d = await cmd(cashier, 'restock', { sku, qty, date: f.day, external });
    return cmd(lead, 'approveRestock', ref(d), peer);
  };
  const sender = await member('dispatch31', 'dispatch,post,receive');
  const receiver = await member('receive31', 'receive,post,attachment,shopLead');
  const inspector = await member('release31', 'release,shopLead,attachment');
  const position = async () => {
    const [r] = await db.query(
      `SELECT coalesce(sum(b.qty) FILTER (WHERE b.lot=$1),0)::int AS origin,
    coalesce(sum(b.qty) FILTER (WHERE b.location=$2 AND b.status='AVAILABLE'),0)::int AS available,
    coalesce(sum(b.qty) FILTER (WHERE b.location=$2 AND b.status='QUARANTINE'),0)::int AS isolated,
    coalesce(sum(b.qty) FILTER (WHERE b.location=$2 AND b.status='FROZEN'),0)::int AS frozen
    FROM inv_batches b WHERE b.lot=$1 OR b.location=$2`,
      [lot, location],
    );
    const [journal] =
      await db.query(`SELECT coalesce(sum(CASE WHEN j.debit='TRANSIT' AND j.credit='STOCK' THEN j.amount
      WHEN j.debit='STOCK' AND j.credit='TRANSIT' THEN -j.amount END),0)::int AS transit
    FROM r2_journal j JOIN r1_documents d ON d.id=j.doc WHERE d.kind IN ('t.restockIn','t.restockOut')`);
    return [r.origin, r.available, r.isolated, r.frozen, journal.transit];
  };
  const req = await ask(6, 'ORDER1');
  const send = { ...ref(req), lot, location: f.target, qty: 6, external: 'DELIVERY1' };
  assert.deepEqual(await position(), [9, 0, 0, 0, 0]);
  await assert.rejects(cmd(receiver, 'sendStock', send));
  await assert.rejects(cmd(sender, 'sendStock', { ...send, location: location }), /库位/);
  await assert.rejects(cmd(sender, 'sendStock', { ...send, qty: 3 }), /整单/);
  assert.equal((await board(receiver)).dispatch.length, 0);
  // 跨生产日时，供货仓的次日标签不能进入当日发运列表，直接提交也必须在记账前拒绝。
  const [{ production }] = await db.query('SELECT production::text FROM r1_lots WHERE id=$1', [lot]);
  assert(production <= f.day);
  const { connection } = require('../../apps/api/dist/r0/storage');
  const fixture = await connection(ctx.args, true).initialize();
  try {
    await fixture.query('UPDATE r1_lots SET production=$2::date + 1 WHERE id=$1', [lot, f.day]);
    assert.deepEqual((await board(sender)).dispatch, []);
    await assert.rejects(cmd(sender, 'sendStock', send), /整单发运同规格安全成品/);
    assert.deepEqual(await position(), [9, 0, 0, 0, 0]);
  } finally {
    try {
      await fixture.query('UPDATE r1_lots SET production=$2 WHERE id=$1', [lot, production]);
    } finally {
      await fixture.destroy();
    }
  }
  console.log('R31_FUTURE_RESTOCK=PASS hidden=1 denied=1 inventory=unchanged transit=0');
  const choices = (await board(sender)).dispatch;
  assert.equal(choices.length, 1);
  assert.equal(choices[0].lot, lot);
  const recallLot = () =>
    op(inspector, 'trade', {
      warehouse: supply,
      task: 'recall',
      lot,
      external: 'RECALL31',
      proof,
    });
  if (process.argv.includes('--restock-browser')) {
    return require('./restock-browser.cjs').check(ctx, f, {
      shop,
      position,
      async recallFinal() {
        const third = await ask(3, 'ORDER3');
        await cmd(sender, 'sendStock', { ...send, ...ref(third), qty: 3, external: 'DELIVERY2' });
        await recallLot();
        assert.deepEqual(await position(), [0, 0, 0, 6, 72]);
      },
    });
  }
  const key = randomUUID();
  const out = await cmd(sender, 'sendStock', { ...send, key });
  assert.equal((await cmd(sender, 'sendStock', { ...send, key }, peer)).id, out.id);
  await assert.rejects(cmd(sender, 'sendStock', send));
  assert.equal((await current(req.id)).stage, 'SENT');
  assert.deepEqual(await position(), [3, 0, 0, 0, 144]);
  const receive = { ...ref(out), qty: 3, external: 'ARRIVAL1' };
  await assert.rejects(cmd(sender, 'receiveStock', receive), /自然人/);
  await assert.rejects(cmd(receiver, 'receiveStock', { ...receive, qty: 9 }), /超过/);
  await assert.rejects(cmd(receiver, 'receiveStock', { ...receive, qty: 1 }), /整包/);
  await assert.rejects(cmd(receiver, 'receiveStock', { ...receive, shop: randomUUID() }));
  const alterCost = (amount) =>
    db.query("UPDATE r1_documents SET data=jsonb_set(data,'{trade,cost}',to_jsonb($2::text)) WHERE id=$1", [
      out.id,
      amount,
    ]);
  await alterCost('145');
  await assert.rejects(cmd(receiver, 'receiveStock', receive), /在途账/);
  assert.deepEqual(await position(), [3, 0, 0, 0, 144]);
  await alterCost('144');
  await enable(false);
  await assert.rejects(cmd(receiver, 'receiveStock', receive), /未启用/);
  await enable(true);
  if (process.argv.includes('--partial-found')) {
    const report = await cmd(receiver, 'reportShortage', {
      ...ref(out),
      qty: 6,
      external: 'ALL-SHORT',
      file: await upload(receiver, location),
    });
    const first = {
      ...ref(report),
      qty: 3,
      external: 'FIRST-FOUND',
      file: await upload(lead, location),
      key: randomUUID(),
    };
    await assert.rejects(cmd(lead, 'confirmFound', { ...first, qty: 1 }), /整包/);
    const recovered = await cmd(lead, 'confirmFound', first, peer);
    assert.equal((await cmd(lead, 'confirmFound', first)).id, recovered.id);
    assert.deepEqual(await position(), [3, 0, 0, 0, 144]);
    const pending = await current(report.id);
    assert.equal(pending.stage, 'PENDING');
    assert.equal(pending.version, 2);
    const desk = (await board(receiver)).docs;
    const limit = desk.find((d) => d.id === out.id).restock;
    assert.equal(limit.receivable, 3);
    assert.equal(limit.canReceive, true);
    assert.equal(limit.blocked, true);
    assert.equal(desk.find((d) => d.id === pending.id).shortage.missing, 3);
    await assert.rejects(cmd(receiver, 'receiveStock', receive), /版本/);
    const allowed = { ...receive, ...ref(await current(out.id)) };
    await assert.rejects(cmd(receiver, 'receiveStock', { ...allowed, qty: 6 }), /超过已核实/);
    await assert.rejects(cmd(receiver, 'reportShortage', allowed), /短少待核/);
    await cmd(receiver, 'receiveStock', allowed);
    if (process.argv.includes('--hold-period')) {
      assert.deepEqual(await position(), [3, 3, 0, 0, 72]);
      return require('./period-check.cjs').periodCheck({
        ...f,
        db,
        location: f.target,
        pendingRestock: true,
      });
    }
    assert.deepEqual(await position(), [3, 3, 0, 0, 72]);
    await assert.rejects(
      cmd(receiver, 'receiveStock', { ...allowed, ...ref(await current(out.id)) }),
      /短少待核/,
    );
    const again = { ...ref(pending), qty: 3, external: 'SECOND-FOUND', file: await upload(lead, location) };
    await assert.rejects(cmd(lead, 'confirmFound', { ...again, ...ref(report) }), /版本/);
    await assert.rejects(cmd(lead, 'confirmFound', { ...again, qty: 6 }), /超过剩余/);
    await assert.rejects(cmd(lead, 'confirmFound', { ...again, file: first.file }), /凭据已使用/);
    const last = await cmd(lead, 'confirmFound', again);
    assert.equal((await current(report.id)).stage, 'CLOSED');
    assert.equal(
      (
        await db.query('SELECT FROM r2_journal WHERE doc=ANY($1::uuid[])', [
          [report.id, recovered.id, last.id],
        ])
      ).length,
      0,
    );
    assert.deepEqual(await position(), [3, 3, 0, 0, 72]);
    console.log(
      'R31_PARTIAL_FOUND=PASS missing=6 released=3+3 transit=144/72 journal=0 replay=once over=denied',
    );
  } else {
    const idem = randomUUID();
    const first = await cmd(receiver, 'receiveStock', { ...receive, key: idem }, peer);
    assert.equal((await cmd(receiver, 'receiveStock', { ...receive, key: idem })).id, first.id);
    assert.deepEqual(await position(), [3, 3, 0, 0, 72]);
    await assert.rejects(cmd(receiver, 'receiveStock', { ...receive, external: 'STALE' }), /版本/);
    const partial = await current(out.id);
    assert.equal((await board(receiver)).docs.find((d) => d.id === out.id).restock.outstanding, 3);
    await assert.rejects(cmd(receiver, 'receiveStock', { ...receive, ...ref(partial) }), /凭据已使用/);
    assert.equal((await current(req.id)).stage, 'SENT');
    const shortage = { ...ref(partial), qty: 3, external: 'SHORT31' };
    await assert.rejects(cmd(receiver, 'reportShortage', shortage));
    await assert.rejects(cmd(receiver, 'reportShortage', { ...shortage, qty: 6 }), /全部未到/);
    const report = await cmd(
      receiver,
      'reportShortage',
      { ...shortage, file: await upload(receiver, location) },
      peer,
    );
    const posOnly = await member('posOnly31', 'pos');
    const limited = (await board(posOnly)).docs;
    assert.equal(
      limited.some((d) => d.id === report.id),
      false,
    );
    assert.equal(limited.find((d) => d.id === out.id).restock.receivable, undefined);
    assert.equal(limited.find((d) => d.id === out.id).restock.blocked, undefined);
    assert.equal(
      (await board(lead)).docs.some((d) => d.id === report.id),
      true,
    );
    const suspended = (await board(receiver)).docs.find((d) => d.id === out.id).restock;
    assert.equal(suspended.blocked, true);
    assert.equal(suspended.canReceive, false);
    await assert.rejects(cmd(receiver, 'reportShortage', shortage), /短少待核/);
    await assert.rejects(cmd(receiver, 'receiveStock', { ...shortage, external: 'HELD' }, peer), /短少待核/);
    const confirm = { ...ref(report), external: 'FOUND31' };
    await assert.rejects(cmd(receiver, 'confirmFound', confirm), /自然人/);
    await assert.rejects(cmd(lead, 'confirmFound', confirm));
    assert.deepEqual(await position(), [3, 3, 0, 0, 72]);
    const found = await cmd(lead, 'confirmFound', { ...confirm, file: await upload(lead, location) });
    assert.equal((await current(report.id)).stage, 'CLOSED');
    await assert.rejects(cmd(lead, 'confirmFound', confirm), /版本/);
    assert.equal(
      (await db.query('SELECT FROM r2_journal WHERE doc=ANY($1::uuid[])', [[report.id, found.id]])).length,
      0,
    );
    assert.deepEqual(await position(), [3, 3, 0, 0, 72]);
    await assert.rejects(cmd(receiver, 'receiveStock', { ...shortage, external: 'OLD-TAB' }), /版本/);
    console.log('R31_SHORTAGE=PASS remaining=3 transit=72 journal=0 held=denied stale=denied self=denied');
  }
  await cmd(receiver, 'receiveStock', { ...ref(await current(out.id)), qty: 3, external: 'ARRIVAL2' });
  assert.equal((await current(req.id)).stage, 'CLOSED');
  assert.equal((await current(out.id)).stage, 'CLOSED');
  assert.deepEqual(await position(), [3, 6, 0, 0, 0]);
  const received = await db.query(
    `SELECT l.qty,v.amount::int AS cost,l.origin->>'previous' AS previous
   FROM r1_lots l JOIN r2_values v ON v.lot=l.id WHERE l.warehouse=$1`,
    [warehouse],
  );
  assert.deepEqual(
    received,
    Array.from({ length: 2 }, () => ({ qty: 3, cost: 72, previous: lot })),
  );
  const closed = await current(out.id);
  const excess = { ...ref(closed), external: 'CUSTODY31', qty: 3 };
  await assert.rejects(cmd(receiver, 'recordExcess', excess));
  assert.equal((await board(receiver)).docs.find((d) => d.id === out.id).canRecordExcess, true);
  const hold = await cmd(receiver, 'recordExcess', { ...excess, file: await upload(receiver, location) });
  assert.equal((await current(hold.id)).stage, 'CUSTODY');
  assert.equal((await board(receiver)).docs.find((d) => d.id === out.id).canRecordExcess, false);
  await assert.rejects(cmd(receiver, 'recordExcess', { ...excess, external: 'MORE' }), /已登记/);
  await assert.rejects(cmd(receiver, 'returnExcess', { ...ref(hold), external: 'SELF' }), /自然人/);
  assert.deepEqual(await position(), [3, 6, 0, 0, 0]);
  const back = await cmd(
    lead,
    'returnExcess',
    { ...ref(hold), external: 'BACK31', file: await upload(lead, location) },
    peer,
  );
  assert.equal((await current(hold.id)).stage, 'CLOSED');
  assert.equal(
    (await db.query('SELECT FROM r2_journal WHERE doc=ANY($1::uuid[])', [[hold.id, back.id]])).length,
    0,
  );
  assert.deepEqual(await position(), [3, 6, 0, 0, 0]);
  console.log(
    'R31_CUSTODY=PASS excess=3 returned=3 stock_delta=0 journal=0 self_return=denied cost_drift=denied',
  );
  const canceled = await ask(3, 'ORDER2');
  await cmd(lead, 'cancelRestock', ref(canceled));
  await assert.rejects(cmd(sender, 'sendStock', { ...send, ...ref(canceled), qty: 3, external: 'CANCELED' }));
  const next = await ask(3, 'ORDER3');
  const last = await cmd(sender, 'sendStock', { ...send, ...ref(next), qty: 3, external: 'DELIVERY2' });
  const recall = await recallLot();
  assert.equal((await current(recall.id)).data.trade.transit, '3');
  assert.deepEqual(await position(), [0, 0, 0, 6, 72]);
  await cmd(receiver, 'receiveStock', { ...ref(last), qty: 3, external: 'ARRIVAL3' });
  assert.deepEqual(await position(), [0, 0, 3, 6, 0]);
  assert.deepEqual((await board(cashier)).batches, []);
  assert.equal((await current(next.id)).stage, 'CLOSED');
  await enable(false);
  const history = await board(receiver);
  assert.equal(history.enabled, false);
  assert.equal(history.dispatch.length, 0);
  assert.equal(history.docs.find((d) => d.id === last.id).restock.outstanding, 0);
  assert.deepEqual(await position(), [0, 0, 3, 6, 0]);
  console.log(
    'R31_TRANSFER=PASS dispatched=6+3 received=3+3+3 cost=72+72+72 transit=0 frozen=6 quarantined=3 double_post=denied',
  );
}
module.exports = { exerciseRestock };
