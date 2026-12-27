// Run only against the independent PG18 clusters started by access-check.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { withDatabase } = require('./access-check.cjs');
const { exercise } = require('./operations-check.cjs');
const { purchase } = require('./purchase-check.cjs');
const { officers } = require('./settlement-check.cjs');
const { install } = require('../../apps/api/dist/r0/install');
const { connection, verifyGovernance } = require('../../apps/api/dist/r0/storage');
const { trialModules, configureTrial, suspendRestoredTrials } = require('../../apps/api/dist/r0/trials');

const { Expansion1798128000000 } = require('../../apps/api/dist/database/migrations/r0/1798128000000-Expansion');

async function checkRollback(owner, registered) {
  const qr = owner.createQueryRunner();
  await qr.connect();
  try {
    await qr.startTransaction();
    const migration = new Expansion1798128000000();
    if (registered) {
      await assert.rejects(migration.down(qr), /前向修复/);
      const locks = await qr.query(`SELECT c.relname FROM pg_locks l JOIN pg_class c ON l.relation=c.oid
        WHERE pid=pg_backend_pid() AND mode='AccessExclusiveLock' AND granted`);
      for (const table of ['r0_records','r1_documents','r2_journal','r3_trial','r3_merchant','r3_channel','r3_lease','r3_readings'])
        assert.ok(locks.some(r => r.relname === table), table);
    } else {
      const journal = () => qr.query('SELECT to_jsonb(j) AS row FROM r2_journal j ORDER BY 1');
      const before = await journal();
      await migration.down(qr);
      assert.deepEqual(await journal(), before);
      assert.deepEqual(await qr.query("SELECT to_regclass('r3_trial') AS trial"), [{trial:null}]);
      assert.equal((await qr.query("SELECT enum_range(null::r2_book)::text AS books"))[0].books.includes('EXPENSE'),false);
    }
  } finally {
    if (qr.isTransactionActive) await qr.rollbackTransaction();
    await qr.release();
  }
}
async function examine(ctx) {
  const { args, runtime, appDb } = ctx;
  const owner = await connection(args, true).initialize();
  try {
    assert.deepEqual(await trialModules(appDb.manager), []);
    assert.equal(await install(args, true, true, true), 'UNCHANGED');
    assert.equal(await install(args, true, true), 'UNCHANGED');
    assert.equal((await appDb.query('SELECT name FROM r0_migrations')).length, 4);
    await assert.rejects(configureTrial(args, 'all', true), /尚未安装/);
    await assert.rejects(configureTrial(args, '99', true), /未知扩围/);
    for (const module of ['33', '34'])
      await assert.rejects(configureTrial(args, module, true), /尚未安装/);
    await assert.rejects(configureTrial(runtime, 'all', false), /隔离/);
    await assert.rejects(appDb.query('UPDATE r3_trial SET enabled=true'), { code: '42501' });
    await assert.rejects(appDb.query('SELECT * FROM r3_channel'), { code: '42501' });
    await assert.rejects(appDb.query('SELECT * FROM r3_latest'), { code: '42501' });
    const verify = () => verifyGovernance(appDb.manager, runtime);
    for (const [sql, error] of [
      ['GRANT UPDATE(enabled) ON r3_trial TO r0_runtime', /授权/],
      ['GRANT SELECT(reference) ON r3_channel TO r0_runtime', /授权/],
      ['GRANT INSERT ON r3_readings TO r0_runtime', /授权/],
      ['ALTER TABLE r3_trial ALTER enabled SET DEFAULT true', /默认关闭/],
      ['ALTER TABLE r3_lease DROP CONSTRAINT r3_lease_check', /扩围结构/],
      ['DROP INDEX r3_bank_reference', /扩围结构/],
      ['DROP VIEW r3_hourly', /授权/],
      ["UPDATE r0_migrations SET timestamp=0 WHERE name='Expansion1798128000000'", /迁移账本/],
    ]) {
      const qr = owner.createQueryRunner();
      await qr.connect();
      try {
        await qr.startTransaction();
        await qr.query(sql);
        await assert.rejects(verifyGovernance(qr.manager, args, false), error);
      } finally {
        if (qr.isTransactionActive) await qr.rollbackTransaction();
        await qr.release();
      }
    }
    await verify();
    await checkRollback(owner, false);
    await verify();
    // Wrong instance and unrecognised candidate never enable a package. The operator can suspend both.
    const stale = owner.createQueryRunner();
    await stale.connect();
    try {
      await stale.startTransaction();
      await stale.query("INSERT INTO r3_trial VALUES('36',$1,'Expansion1798128000000',true)", [randomUUID()]);
      await stale.query('GRANT SELECT ON r3_lease,r3_readings,r3_latest,r3_hourly TO r0_runtime');
      await verifyGovernance(stale.manager, args, false);
      await stale.query('GRANT INSERT ON r3_lease,r3_readings TO r0_runtime');
      await assert.rejects(verifyGovernance(stale.manager, args, false), /授权/);
    } finally {
      if (stale.isTransactionActive) await stale.rollbackTransaction();
      await stale.release();
    }
    await owner.query("INSERT INTO r3_trial VALUES('32',$1,'Expansion1798128000000',true)", [randomUUID()]);
    assert.deepEqual(await trialModules(appDb.manager), []);
    if (args.R0_DATABASE === 'phoenix_r0_preview') {
      await assert.rejects(suspendRestoredTrials(args), /已隔离/);
      const copy = ctx.restoreCopy();
      await assert.rejects(suspendRestoredTrials({ ...copy, R0_INSTANCE: randomUUID() }), /已隔离/);
      assert.deepEqual(await suspendRestoredTrials(copy), []);
      const restored = await connection(copy, true).initialize();
      try {
        const [row] = await restored.query(`SELECT enabled,
          has_database_privilege('r0_runtime',current_database(),'CONNECT') AS access FROM r3_trial`);
        assert.deepEqual(row, { enabled: false, access: false });
        assert.deepEqual(await trialModules(restored.manager), []);
        assert.deepEqual(await appDb.query('SELECT enabled FROM r3_trial'), [{ enabled: true }]);
      } finally { await restored.destroy(); }
      console.log('E0_FENCE=PASS copy=disabled connect=denied source=unchanged');
    }
    await owner.query("UPDATE r3_trial SET instance=$1,candidate='unknown'", [args.R0_INSTANCE]);
    assert.deepEqual(await trialModules(appDb.manager), []);
    assert.deepEqual(await configureTrial(args, 'all', false), []);
    assert.deepEqual(await appDb.query('SELECT enabled FROM r3_trial'), [{ enabled: false }]);
    assert.equal((await appDb.query("SELECT 1 FROM r0_events WHERE verb='trial-disable'")).length, 1);
    await checkRollback(owner, true);
    await verify();
    console.log("E0_DOWN=PASS guarded=8 reversible=empty history=unchanged");
  } finally {
    await owner.destroy();
  }
}

async function upgrade(ctx, f) {
  const { pay, totals } = await officers(f);
  await pay(f.first, '20', 'E0-BEFORE');
  const before = await totals();
  assert.equal(before.CASH, '8000');
  assert.equal(before.AP, '8000');
  const snapshot = async () => {
    const rows = {};
    for (const table of ['r1_documents', 'inv_batches', 'inv_ledger', 'r2_journal', 'r2_values']) {
      rows[table] = await ctx.appDb.query('SELECT to_jsonb(t) AS data FROM ' + table + ' t ORDER BY 1');
      assert.ok(rows[table].length);
    }
    return rows;
  };
  const prior = await snapshot();
  assert.deepEqual(await trialModules(ctx.appDb.manager), []);
  const apply = () => install(ctx.args, false, false, true);
  assert.deepEqual((await Promise.all([apply(), apply()])).sort(), ['UNCHANGED', 'UPGRADED']);
  assert.deepEqual(await snapshot(), prior);
  assert.deepEqual(await totals(), before);
  await examine(ctx);
  await pay(f.second, '10', 'E0-AFTER');
  assert.equal((await totals()).AP, '7000');
  assert.equal((await totals()).CASH, '7000');
  console.log('E0_UPGRADE=PASS concurrent=1 history=3->4 unchanged=5 cash=7000 AP=7000');
}

async function run() {
  await withDatabase(examine, false, false, true);
  console.log('E0_FRESH=PASS trial=off permissions=denied drift=8 stale=denied');
  await withDatabase(ctx => exercise(ctx, f => purchase(ctx, f, data => upgrade(ctx, data))), true);
}
run().catch(e => {
  console.error('E0_CHECK=FAIL', e.code || e.name, e.message?.slice(0, 128),
    e.stack?.split('\n').filter(s => s.includes('/r0/')).slice(0, 4));
  process.exitCode = 1;
});
