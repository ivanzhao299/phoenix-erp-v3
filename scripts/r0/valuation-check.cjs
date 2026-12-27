// Only the disposable PostgreSQL harness is used. No externally configured database is accepted.
const assert = require('node:assert/strict');
const { randomUUID: id } = require('node:crypto');
const { withDatabase } = require('./access-check.cjs');
const { exercise } = require('./operations-check.cjs');
const { install } = require('../../apps/api/dist/r0/install');
const { connection, verifyGovernance } = require('../../apps/api/dist/r0/storage');
const { Trading1798124400000 } = require('../../apps/api/dist/database/migrations/r0/1798124400000-Trading');
const { WmsService } = require('../../apps/api/dist/modules/wms/wms.service');
const { plus } = require('../../apps/api/dist/r0/operations-store');

async function check(context, fixture, sales) {
  const { appDb: db, args, runtime } = context;
  const {
    company,
    station,
    warehouse,
    location,
    op,
    ref,
    call,
    proof,
    flock,
    report,
    lot,
    member,
    seed,
    upload,
    board,
    source,
    peer,
    outside,
    store,
  } = fixture;
  const admin = await connection(args, true, true, true).initialize();
  try {
    const a = await member(
      'cost-a',
      'consume,post,stock,confirm,dispatch,receive,attachment,packaging,cost,financeView',
    );
    const b = await member('cost-b', 'consume,post,stock,confirm,dispatch,receive,attachment,packaging,cost');
    const read = (u, w = warehouse) => call(u, 'tradeBoard', { warehouse: w });
    const act = (u, task, data = {}, ds) => op(u, 'trade', { task, warehouse, proof, ...data }, ds);
    await assert.rejects(read(a), /尚未安装/);
    assert.equal(await install(args, true, true, process.argv.includes('--expansion') || args.R0_DATABASE === 'phoenix_r0_preview'), 'UPGRADED');
    assert.equal(await install(args, true, true), 'UNCHANGED');
    await verifyGovernance(db.manager, runtime);
    const { day } = await read(a);

    const [{ day: production }] = await db.query("SELECT data->>'day' AS day FROM r1_documents WHERE id=$1", [
      report.id,
    ]);
    assert.equal((await read(b)).facts, undefined);
    await assert.rejects(act(a, 'issue', { module: '31' }), /未开放/);
    await assert.rejects(read(outside), /授权/);
    await assert.rejects(act(a, 'recall'), /授权/);
    for (const task of ['buy', 'retail', 'postPayment']) await assert.rejects(act(a, task), /未知经营动作/);
    for (const table of ['r2_journal', 'r2_values', 'r2_file_scope'])
      await assert.rejects(db.query('DELETE FROM ' + table + ' WHERE false'), (e) => e.code === '42501');
    await assert.rejects(
      admin.transaction(async (tx) => {
        await tx.query('DROP INDEX r2_month; CREATE UNIQUE INDEX r2_month ON r1_documents(id)');
        await verifyGovernance(tx, args, false);
      }),
      /经营账簿结构不一致/,
    );
    await assert.rejects(
      admin.transaction(async (tx) => {
        await tx.query('GRANT UPDATE(amount) ON r2_values TO r0_runtime');
        await verifyGovernance(tx, args, false);
      }),
      /列授权不一致/,
    );
    if (!sales && process.argv.includes('--browser')) {
      await fixture.browser(async ({ page, button }) => {
        await button('成本与调拨').click();
        await page.getByRole('heading', { name: /公司账簿/ }).waitFor();
        await button('申请核价').click();
        await page.locator('select[name=flock]').selectOption(flock.id);
        await page.locator('input[name=production]').fill(production);
        await page.locator('input[name=zero]').check();
        await page.locator('input[name=proof]').fill('合成零成本凭据');
        const sharp = require('../../apps/api/node_modules/sharp');
        const buffer = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'white' } })
          .png()
          .toBuffer();
        await page
          .locator('input[name=file]')
          .setInputFiles({ name: 'proof.png', mimeType: 'image/png', buffer });
        await button('提交申请核价').click();
        await button('核准成本').waitFor();
        await page
          .getByText(/OP-.*待复核/)
          .first()
          .waitFor();
        const [d] = await db.query(
          "SELECT id,version FROM r1_documents WHERE kind='t.cost' AND stage='PENDING'",
        );
        await act(b, 'approveCost', d);
        await button('刷新').last().click();
        await page
          .getByText(/申请核价.*已过账/)
          .first()
          .waitFor();
        assert.equal((await db.query('SELECT amount FROM r2_values WHERE lot=$1', [lot]))[0].amount, '0');
        assert.equal((await db.query('SELECT * FROM r2_journal')).length, 0);
      });
      console.log('D1_BROWSER=PASS');
      return;
    }
    const pack = await seed('pack', { pieces: '3' });
    const sku = await seed('sku', { use: '包装成品', source, pack });
    await seed('standard', { sku, life: '8', samples: '2', minimum: '1', maximum: '3' });
    const target = await seed('location', { zone: await seed('zone', { warehouse, purpose: '成品' }) });
    if (sales && process.argv.includes('--browser')) return sales({ ...fixture, db, act, read, day, sku });
    const cost = { production, flock: flock.id, file: await upload(a, warehouse) };
    await assert.rejects(
      act(a, 'cost', { ...cost, zero: true, file: await upload(a, location) }),
      /凭据与当前/,
    );
    await assert.rejects(act(a, 'cost', cost), /零成本/);
    const pending = await act(a, 'cost', { ...cost, zero: true });
    await assert.rejects(act(a, 'approveCost', ref(pending)), /不同自然人/);
    await act(b, 'rejectCost', ref(pending));
    // Keep the D1 WMS negative fixture. The linked sales run obtains feed exclusively
    // via the purchase workflow, including QC, acceptance, AP and lot valuation.
    const raw = await seed('location', { zone: await seed('zone', { warehouse, purpose: '原料' }) });
    let feed = id();
    if (sales) {
      const buyer = await member('chain-buyer', 'buy,receive,attachment'),
        qc = await member('chain-reviewer', 'buy,confirm,inspect,attachment'),
        accept = await member('chain-accept', 'accept,post');
      const material = await seed('material', {
        type: '饲料',
        unit: 'kg',
        expiry: '90',
        ratio: '10',
        purchaseUnit: '包',
      });
      const item = await seed('sku', { use: '采购及生产领用', material });
      const party = await seed('supplier', { term: '30', currency: 'CNY' });
      const request = await act(buyer, 'request', {
        project: await seed('project', {}),
        sku: item,
        quantity: '10',
      });
      const approved = await act(qc, 'approveRequest', ref(request));
      const order = await act(buyer, 'order', {
        ...ref(approved),
        party,
        kg: '100',
        price: '0.12',
        tax: '0',
        freight: '0',
        gross: '12',
        file: await upload(buyer, warehouse),
      });
      const confirmed = await act(qc, 'approveOrder', ref(order));
      const arrival = await act(buyer, 'arrival', {
        ...ref(confirmed),
        kg: '100',
        external: 'D2-D3-feed',
        production: day,
        location: raw,
      });
      const inspected = await act(qc, 'inspectBuy', {
        ...ref(arrival),
        kg: '100',
        file: await upload(qc, warehouse),
      });
      const receipt = await act(accept, 'accept', ref(inspected), peer);
      const [purchased] = await db.query(
        'SELECT id FROM r1_lots WHERE doc=$1 AND warehouse=$2 AND sku=$3 AND qty=100000',
        [receipt.id, warehouse, item],
      );
      feed = purchased.id;
      assert.equal((await read(a)).totals.AP, '1200');
      console.log('D2_D3_FEED=PASS received_g=100000 AP=1200');
    } else
      await db.transaction(async (tx) => {
        const feedSku = await seed('sku', { use: '饲料', unit: 'kg' });
        const step = async (kind, stage, data) => {
          const [d] = await tx.query(
            'INSERT INTO r1_documents(id,kind,stage,company,anchor,author,version,data) VALUES($1,$2,$3,$4,$5,$6,1,$7) RETURNING *',
            [id(), kind, stage, company, warehouse, a.id, data],
          );
          await tx.query(
            "INSERT INTO r1_steps(doc,version,actor,op,snapshot,trace) VALUES($1,1,$2,'fixture',$3,$4)",
            [d.id, a.id, d, id()],
          );
          return d.id;
        };
        const doc = await step('handover', 'POSTED', { location: raw, lines: [] });
        await tx.query(
          'INSERT INTO r1_lots(id,doc,line,sku,warehouse,company,qty,production,expires,origin) VALUES($1,$2,1,$3,$4,$5,100000,$6,$7,$8)',
          [feed, doc, feedSku, warehouse, company, day, plus(day, 60), { unit: 'g' }],
        );
        const row = {
          lot: feed,
          location: raw,
          doc,
          actor: a.id,
          inventory: day,
          policy: {},
          intent: id(),
          status: 'QUARANTINE',
          qty: 100000,
          leg: 1,
          version: 1,
        };
        await WmsService.postPilotLeg(tx, row);
        const inspect = await step('inspection', 'APPLIED', {
          location: raw,
          sku: feedSku,
          lot: feed,
          qty: 100000,
          from: 'QUARANTINE',
          to: 'AVAILABLE',
        });
        await WmsService.postPilotLeg(tx, { ...row, doc: inspect, qty: -100000 });
        await WmsService.postPilotLeg(tx, { ...row, doc: inspect, status: 'AVAILABLE', leg: 2 });
        await tx.query("INSERT INTO r2_values VALUES($1,$2,1,1200,'{}')", [feed, doc]);
        await tx.query(
          "INSERT INTO r2_journal(doc,version,line,company,day,currency,debit,credit,amount,debt,lot) VALUES($1,1,1,$2,$3,'CNY','STOCK','AP',1200,$1,$4)",
          [doc, company, day, feed],
        );
        await tx.query('SAVEPOINT invalid_sources');
        const fake = await step('t.issue', 'POSTED', {
          sku: feedSku,
          lot: feed,
          location: raw,
          inventoryDay: day,
          trade: { amount: '1', currency: 'CNY', digits: '2' },
          qty: 10,
          moves: [{ lot: feed, location: raw, status: 'AVAILABLE', qty: -10 }],
        });
        for (const change of [
          { qty: -9 },
          { status: 'FROZEN' },
          { location },
          { leg: 2 },
          { inventory: plus(day, 1) },
        ]) {
          await assert.rejects(
            WmsService.postPilotLeg(tx, { ...row, doc: fake, status: 'AVAILABLE', qty: -10, ...change }),
            /Invalid inventory source/,
          );
        }
        const later = await step('t.retail', 'POSTED', {
          location: raw,
          sku: feedSku,
          lot: feed,
          inventoryDay: day,
          trade: { amount: '1', currency: 'CNY', digits: '2' },
          qty: 1,
          moves: [{ location: raw, lot: feed, status: 'AVAILABLE', qty: -1 }],
        });
        await assert.rejects(
          WmsService.postPilotLeg(tx, { ...row, doc: later, qty: -1, status: 'AVAILABLE' }),
          /Invalid inventory source/,
        );
        await tx.query('ROLLBACK TO SAVEPOINT invalid_sources');
      });
    const request = { lot: feed, location: raw, flock: flock.id, kg: '20', key: id() };
    const [issue, again] = await Promise.all([act(a, 'issue', request), act(a, 'issue', request, peer)]);
    assert.deepEqual(issue, again);
    await assert.rejects(act(a, 'fieldReceive', { ...ref(issue), kg: '20' }), /不同自然人/);
    const received = await act(b, 'fieldReceive', { ...ref(issue), kg: '20' });
    await act(b, 'consume', { ...ref(received), kg: '20' });
    assert.equal((await read(a)).totals.CROP, '240');
    const quote = await act(a, 'cost', cost);
    await assert.rejects(act(b, 'approveCost', { ...ref(quote), version: 77 }), /状态或版本/);
    await act(b, 'approveCost', ref(quote));
    assert.equal((await read(a)).totals.CROP, '0');
    assert.equal((await board(a)).batches.find((r) => r.lot === lot).cost_state, 'CONFIRMED');
    const [{ doc: originalDoc }] = await db.query('SELECT doc FROM r1_lots WHERE id=$1', [lot]);
    await assert.rejects(
      op(store, 'reverse', {
        id: originalDoc,
        version: (await db.query('SELECT version FROM r1_documents WHERE id=$1', [originalDoc]))[0].version,
        reason: proof,
      }),
      /已计价来源/,
    );
    const work = await act(a, 'pack', { external: 'work-1', lot, qty: 10, loss: 0, location, target, sku });
    const original = WmsService.postPilotLeg;
    try {
      WmsService.postPilotLeg = async function (tx, row) {
        if (row.leg === 2) throw Error('injected-leg');
        return original.call(this, tx, row);
      };
      await assert.rejects(act(b, 'postPack', ref(work)), /injected-leg/);
    } finally {
      WmsService.postPilotLeg = original;
    }
    assert.equal((await db.query("SELECT id FROM r1_documents WHERE kind='t.pack'")).length, 0);
    assert.equal((await db.query('SELECT lot FROM r2_values')).length, 2);
    const packed = await act(b, 'postPack', ref(work));
    const output = await db.query(
      'SELECT qty, amount::text FROM r2_values v JOIN r1_lots l ON v.lot=l.id WHERE v.doc=$1 ORDER BY line',
      [packed.id],
    );
    assert.deepEqual(output, [
      { qty: 9, amount: '216' },
      { qty: 1, amount: '24' },
    ]);
    assert(!(await board(a)).docs.some((d) => d.kind.startsWith('t.')));
    assert.equal((await read(store)).docs.find((d) => d.id === packed.id)?.amount, undefined);
    assert.equal((await read(a)).totals.STOCK, '1200');
    if (sales) return sales({ ...fixture, db, act, read, day, sku, packed, target });
    const departing = await member('leaving', 'stock,attachment');
    const locked = await act(departing, 'count', {
      lot: feed,
      location: raw,
      kg: '80',
      file: await upload(departing, raw),
    });
    await db.query("UPDATE r0_records SET state='FROZEN' WHERE id=$1", [departing.grant]);
    await assert.rejects(act(b, 'approveCount', ref(locked)), /授权/);
    assert.equal((await act(b, 'rejectCount', ref(locked))).stage, 'VOID');
    const count = await act(a, 'count', { lot: feed, location: raw, kg: '79', file: await upload(a, raw) });
    await assert.rejects(act(a, 'issue', { ...request, key: id() }), /冻结/);
    await act(b, 'approveCount', ref(count));
    assert.equal((await read(a)).totals.LOSS, '12');
    const dest = await seed('warehouse', { station, purpose: '原料' });
    const dz = await seed('zone', { warehouse: dest, purpose: '待检' });
    const intake = await seed('location', { zone: dz });
    const destLoc = await seed('location', {
      zone: await seed('zone', { warehouse: dest, purpose: '原料' }),
    });
    const opening = await op(store, 'opening', {
      qty: 0,
      location: intake,
      proof,
      file: await upload(store, intake),
    });
    await op(b, 'approveOpening', ref(opening));
    const cancel = await act(a, 'transfer', { lot: feed, location: raw, target: destLoc, kg: '10' });
    await assert.rejects(act(a, 'rejectTransfer', ref(cancel)), /不同自然人/);
    await act(b, 'rejectTransfer', ref(cancel));
    const xfer = await act(a, 'transfer', { lot: feed, location: raw, target: destLoc, kg: '10' });
    const out = await act(b, 'transferOut', ref(xfer));
    assert.equal((await read(a)).totals.TRANSIT, '120');
    const receiver = await member('dest-only', 'receive,post,financeView');
    const deny = await seed(
      'role',
      { set: await seed('set', { actions: 'read,financeView' }, 'ROOT') },
      'ROOT',
    );
    await seed('grant', {
      member: receiver.id,
      role: deny,
      scope: warehouse,
      target: 'warehouse',
      effect: '拒绝',
    });
    const inbox = await read(receiver, dest);
    assert.equal(inbox.facts, undefined);
    assert.equal(inbox.totals, undefined);
    assert.deepEqual(Object.keys(inbox.inbox[0]).sort(), [
      'code',
      'id',
      'remaining',
      'sku',
      'target',
      'version',
    ]);
    await assert.rejects(
      act(receiver, 'transferIn', { ...ref(out), warehouse: dest, external: 'too-many', kg: '11' }),
      /超过来源/,
    );
    for (const kg of ['3', '7'])
      await act(receiver, 'transferIn', { ...ref(out), warehouse: dest, external: 'sign-' + kg, kg });
    assert.equal((await read(a)).totals.TRANSIT, '0');
    assert.equal((await read(a)).totals.STOCK, '1188');
    assert.deepEqual((await read(receiver, dest)).inbox, []);
    await assert.rejects(
      act(receiver, 'transferIn', { ...ref(out), warehouse: dest, external: 'late', kg: '1' }),
      /状态或版本/,
    );
    await db.query(
      "INSERT INTO r1_documents(id,kind,company,anchor,author,stage,version,data) VALUES($1,'t.month',$2,$3,$4,'SEALED',1,$5)",
      [id(), company, warehouse, a.id, { trade: { period: day.slice(0, 7) } }],
    );
    await assert.rejects(act(a, 'issue', { ...request, key: id() }), /财务期间已封存/);
    await assert.rejects(
      admin.transaction((tx) => new Trading1798124400000().down(tx.queryRunner)),
      /前向修复/,
    );
    await assert.rejects(db.query('UPDATE r2_values SET amount=1'), (e) => e.code === '42501');
    console.log('D1_VALUATION=PASS');
  } finally {
    await admin.destroy();
  }
}
async function run() {
  if (process.argv.includes('--installation')) {
    await withDatabase(async ({ args, runtime, appDb }) => {
      assert.deepEqual((await Promise.all([install(args, true, true), install(args, true, true)])).sort(), [
        'UNCHANGED',
        'UPGRADED',
      ]);
      assert.equal((await appDb.query('SELECT name FROM r0_migrations')).length, 3);
      await verifyGovernance(appDb.manager, runtime);
    });
    await withDatabase(
      async ({ args, runtime, appDb }) => {
        const owner = await connection(args, true, true, true).initialize();
        try {
          assert.equal((await appDb.query('SELECT name FROM r0_migrations')).length, 3);
          await owner.undoLastMigration();
          await verifyGovernance(appDb.manager, runtime);
          assert.equal((await appDb.query('SELECT name FROM r0_migrations')).length, 2);
          assert.equal(await install(args, true, true), 'UPGRADED');
          await verifyGovernance(appDb.manager, runtime);
        } finally {
          await owner.destroy();
        }
      },
      true,
      true,
    );
    console.log('D1_INSTALL=PASS fresh=3 concurrent=1 empty-down=2 replay=3');
    return;
  }
  await withDatabase((ctx) => exercise(ctx, (fixture) => check(ctx, fixture)), true);
}
module.exports = { check };
if (require.main === module)
  run().catch((e) => {
    console.error(
      e.code,
      e.message?.slice(0, 180),
      e.stack
        ?.split('\n')
        .filter((l) => l.includes('dist/r0/') || l.includes('-check.cjs'))
        .slice(0, 5),
    );
    process.exitCode = 1;
  });
