const assert = require('node:assert/strict');
const { randomUUID: id } = require('node:crypto');
const { withDatabase } = require('./access-check.cjs');
const { connection, verifyGovernance } = require('../../apps/api/dist/r0/storage');
const { install } = require('../../apps/api/dist/r0/install');
const { WmsService } = require('../../apps/api/dist/modules/wms/wms.service');
const { load, protectStock } = require('../../apps/api/dist/r0/workflow');

async function verify({ args, runtime, appDb }) {
  assert.equal((await load(appDb.manager)).operations, false);
  assert.deepEqual((await Promise.all([install(args, true), install(args, true)])).sort(), [
    'UNCHANGED',
    'UPGRADED',
  ]);
  const owner = await connection(args, true, true).initialize();
  const peer = await connection(runtime).initialize();
  try {
    const optionCount = async () =>
      Number(
        (
          await appDb.query(
            "SELECT count(*) AS count FROM r0_records WHERE data->>'group' IN ('R1_FLOCK_EVENT','R1_INSPECTION')",
          )
        )[0].count,
      );
    assert.equal(await optionCount(), 12);
    await owner.undoLastMigration();
    assert.equal(await optionCount(), 0);
    assert.equal(await verifyGovernance(appDb.manager, runtime), false);
    assert.equal(await install(args, true), 'UPGRADED');
    assert.equal(await optionCount(), 12);
    assert.equal((await load(peer.manager)).operations, true);
    assert.equal(await verifyGovernance(appDb.manager, runtime), true);
    await assert.rejects(appDb.query('UPDATE inv_ledger SET qty=0'), { code: '42501' });
    await assert.rejects(appDb.query('DELETE FROM r1_steps'), { code: '42501' });
    await assert.rejects(appDb.query("SELECT setval('r1_no',1)"), { code: '42501' });
    await owner.query('GRANT UPDATE(qty) ON inv_ledger TO r0_runtime');
    await assert.rejects(verifyGovernance(peer.manager, runtime), /列授权/);
    await owner.query('REVOKE UPDATE(qty) ON inv_ledger FROM r0_runtime');
    const actor = (await appDb.query("SELECT id FROM r0_users WHERE office='CONFIG'"))[0].id;
    const company = id(),
      house = id(),
      source = id(),
      warehouse = id(),
      zone = id(),
      location = id(),
      sku = id(),
      other = id();
    for (const [key, kind, data] of [
      [company, 'company', {}],
      [warehouse, 'warehouse', {}],
      [zone, 'zone', { warehouse }],
      [location, 'location', { zone }],
      [other, 'location', { zone: id() }],
      [house, 'house', {}],
      [source, 'source', { house }],
      [sku, 'sku', { source }],
    ])
      await appDb.query(
        "INSERT INTO r0_records(id,code,kind,company,state,version,data) VALUES($1,$2,$3,$4,'ACTIVE',1,$5)",
        [key, key, kind, kind === 'company' ? 'ROOT' : company, data],
      );
    async function document(kind, stage, data) {
      const doc = id();
      const [d] = await appDb.query(
        'INSERT INTO r1_documents(id,company,anchor,kind,stage,version,author,data) VALUES($1,$2,$3,$4,$5,1,$6,$7) RETURNING *',
        [doc, company, warehouse, kind, stage, actor, data],
      );
      await appDb.query(
        "INSERT INTO r1_steps(doc,version,actor,op,snapshot,trace) VALUES($1,1,$2,'test',$3,$4)",
        [doc, actor, d, id()],
      );
      return doc;
    }
    const inventory = '2026-03-01',
      policy = { inventory };
    const base = { location, actor, inventory, policy, version: 1, leg: 1, status: 'QUARANTINE' };
    async function seed(qty) {
      const doc = await document('handover', 'POSTED', { location, day: inventory }),
        lot = id();
      await appDb.query(
        "INSERT INTO r1_lots(id,doc,line,sku,warehouse,company,qty,production,expires,origin) VALUES($1,$2,1,$3,$4,$5,$6,'2026-03-01','2026-03-11','{}')",
        [lot, doc, sku, warehouse, company, qty],
      );
      return { ...base, lot, doc, qty, intent: id() };
    }
    const post = (row, db = appDb) => db.transaction((m) => WmsService.postPilotLeg(m, row));
    const start = await seed(10);
    await assert.rejects(WmsService.postPilotLeg(appDb.manager, start), /transaction/);
    for (const patch of [
      { location: other },
      { qty: 9 },
      { status: 'AVAILABLE' },
      { actor: id() },
      { leg: 2 },
      { version: 2 },
    ])
      await assert.rejects(post({ ...start, ...patch }), /source/);
    const once = async (tasks) =>
      assert.equal((await Promise.allSettled(tasks)).filter((r) => r.status === 'fulfilled').length, 1);
    await once([post(start), post(start, peer)]);
    const catalog = await load(appDb.manager);
    for (const key of [company, house, source, warehouse, location, zone, sku])
      await assert.rejects(protectStock(appDb.manager, catalog, catalog.index.get(key)), /在库批次/);
    const lot = start.lot;
    async function inspection(from, to, qty) {
      const doc = await document('inspection', 'APPLIED', { location, lot, sku, from, to, qty });
      return { ...base, doc, lot, status: from, qty: -qty, intent: id() };
    }
    const transfer = (row, to, db = appDb) =>
      db.transaction(async (m) => {
        await WmsService.postPilotLeg(m, row);
        if (to) await WmsService.postPilotLeg(m, { ...row, status: to, leg: 2, qty: -row.qty });
      });
    const release = await inspection('QUARANTINE', 'AVAILABLE', 6),
      second = await inspection('QUARANTINE', 'AVAILABLE', 6);
    await assert.rejects(transfer(release, 'FROZEN'), /source/);
    await assert.rejects(transfer({ ...release, inventory: '2026-03-11' }, 'AVAILABLE'), /source/);
    await once([transfer(release, 'AVAILABLE'), transfer(second, 'AVAILABLE', peer)]);
    await transfer(await inspection('AVAILABLE', 'FROZEN', 2), 'FROZEN');
    await transfer(await inspection('FROZEN', 'QUARANTINE', 1), 'QUARANTINE');
    await transfer(await inspection('QUARANTINE', 'DAMAGED', 2), 'DAMAGED');
    await transfer(await inspection('DAMAGED', '', 1), '');
    await assert.rejects(transfer(await inspection('AVAILABLE', 'RESERVED', 1), 'RESERVED'), /source/);
    assert.deepEqual(
      await appDb.query('SELECT status,qty::int FROM inv_batches WHERE lot=$1 ORDER BY status', [lot]),
      [
        { status: 'AVAILABLE', qty: 4 },
        { status: 'DAMAGED', qty: 1 },
        { status: 'FROZEN', qty: 1 },
        { status: 'QUARANTINE', qty: 3 },
      ],
    );
    const next = await seed(5);
    await post(next);
    const [{ seq }] = await appDb.query('SELECT seq FROM inv_ledger WHERE lot=$1', [next.lot]);
    const undo = {
      ...next,
      doc: await document('reversal', 'APPLIED', { ref: next.doc, referenceVersion: 1, location }),
      qty: -5,
      reversal: seq,
      intent: id(),
    };
    await assert.rejects(post({ ...undo, reversal: '1' }), /source/);
    await once([post(undo), post(undo, peer)]);
    assert.equal((await peer.query('SELECT * FROM inv_batches WHERE lot=$1', [next.lot])).length, 0);
    await assert.rejects(document('close', 'SEALED', {}), { code: '23514' });
    await document('close', 'SEALED', { day: inventory });
    await assert.rejects(document('close', 'SEALED', { day: inventory }), { code: '23505' });
    await assert.rejects(post(await seed(3)), /sealed/);
    assert.deepEqual(
      await appDb.query(`SELECT lot FROM inv_batches FULL JOIN
      (SELECT lot,location,status,sum(qty) AS total FROM inv_ledger GROUP BY lot,location,status)
      USING(lot,location,status) WHERE coalesce(qty,0)<>coalesce(total,0) OR qty<0`),
      [],
    );
    await assert.rejects(owner.undoLastMigration(), /已有业务/);
    assert.equal(await verifyGovernance(peer.manager, runtime), true);
    for (const key of ['r1_occupied', 'r1_office', 'r1_reverse_once']) {
      await owner.query('ALTER INDEX ' + key + ' RENAME TO missing_index');
      await assert.rejects(verifyGovernance(peer.manager, runtime), /库存唯一/);
      await owner.query('ALTER INDEX missing_index RENAME TO ' + key);
    }
  } finally {
    await peer.destroy();
    await owner.destroy();
  }
}
withDatabase(verify)
  .then(() =>
    withDatabase(async ({ appDb, runtime }) => {
      assert.equal(await verifyGovernance(appDb.manager, runtime), true);
    }, true),
  )
  .then(() => console.log('C1_STOCK=PASS'))
  .catch((e) => {
    console.error(
      'C1_STOCK=HOLD',
      e.code || '',
      e.message.slice(0, 160),
      e.stack
        ?.split('\n')
        .filter((s) => s.includes('stock-check.cjs'))
        .slice(0, 2),
    );
    process.exitCode = 1;
  });
