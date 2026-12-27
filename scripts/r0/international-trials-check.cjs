// Disposable PG18 only. New package IDs do not imply the handlers or business tables are installed.
const assert = require('node:assert/strict');
const { withDatabase } = require('./access-check.cjs');
const { install } = require('../../apps/api/dist/r0/install');
const { connection, verifyGovernance } = require('../../apps/api/dist/r0/storage');
const { configureTrial, suspendRestoredTrials } = require('../../apps/api/dist/r0/trials');
const {
  registeredTrials,
  trialModules,
  internationalCandidate,
  candidateFor,
  packaged,
} = require('../../apps/api/dist/r0/trial-registry');
const {
  InternationalTrials1798131600000,
} = require('../../apps/api/dist/database/migrations/r0/1798131600000-InternationalTrials');

async function inspect({ appDb, args, runtime, restoreCopy }, upgrade) {
  const owner = await connection(args, true).initialize();
  try {
    const apply = () => install(args, false, false, false, true);
    if (upgrade) {
      await configureTrial(args, '36', true);
      assert.equal(await apply(), 'UPGRADED');
    }
    assert.equal(await apply(), 'UNCHANGED');
    await verifyGovernance(appDb.manager, runtime);
    const before = upgrade ? ['36'] : [];
    assert.deepEqual(await trialModules(appDb.manager), before);
    const history = await appDb.query('SELECT name FROM r0_migrations ORDER BY id');
    assert.equal(history.length, 5);
    assert.equal(history.at(-1).name, internationalCandidate);
    for (const id of ['33', '34']) {
      assert.equal(candidateFor(id), internationalCandidate);
      if (!packaged.includes(id)) await assert.rejects(configureTrial(args, id, true), /尚未安装/);
    }
    await assert.rejects(appDb.query('UPDATE r3_trial SET enabled=true'), { code: '42501' });
    const change = new InternationalTrials1798131600000();
    const qr = owner.createQueryRunner();
    await qr.connect();
    try {
      await assert.rejects(change.down(qr), /事务/);
      for (const mode of ['empty', 'history', 'bad-candidate', 'drift']) {
        await qr.startTransaction();
        try {
          if (mode === 'drift') {
            await qr.query('ALTER TABLE r3_trial DROP CONSTRAINT r3_trial_module_check');
            await assert.rejects(verifyGovernance(qr.manager, args, false), /结构/);
          } else if (mode === 'empty') {
            await change.down(qr);
            await assert.rejects(verifyGovernance(qr.manager, args, false), /结构/);
            await change.up(qr);
            await verifyGovernance(qr.manager, args, false);
          } else {
            const candidate = mode === 'bad-candidate' ? 'Expansion1798128000000' : internationalCandidate;
            await qr.query("INSERT INTO r3_trial VALUES ('33',$1,$2,$3),('34',$1,$2,$3)", [
              args.R0_INSTANCE,
              candidate,
              mode === 'bad-candidate',
            ]);
            assert.deepEqual(await trialModules(qr.manager), before);
            if (mode === 'bad-candidate') assert.deepEqual(await registeredTrials(qr.manager), before);
            await assert.rejects(change.down(qr), /前向修复/);
            const locks = await qr.query(`SELECT c.relname FROM pg_locks l JOIN pg_class c ON l.relation=c.oid
              WHERE pid=pg_backend_pid() AND mode='AccessExclusiveLock' AND granted`);
            for (const table of ['r0_records', 'r1_documents', 'r3_trial'])
              assert.ok(locks.some((x) => x.relname === table));
          }
        } finally {
          await qr.rollbackTransaction();
        }
      }
    } finally {
      await qr.release();
    }
    await verifyGovernance(appDb.manager, runtime);
    const copy = restoreCopy();
    assert.deepEqual(await suspendRestoredTrials(copy), []);
    assert.deepEqual(await trialModules(appDb.manager), before);
    console.log(
      'F0_TRIAL=PASS mode=' +
        (upgrade ? '4-to-5' : 'fresh') +
        ' runtime=denied locks=3 drift=denied stale=denied restore=fenced',
    );
  } finally {
    await owner.destroy();
  }
}
async function run() {
  await withDatabase((ctx) => inspect(ctx, false), false, false, false, true, true);
  await withDatabase((ctx) => inspect(ctx, true), false, false, true, true);
}
run().catch((e) => {
  console.error(
    'F0_TRIAL=FAIL',
    e.code || e.name,
    e.stack
      ?.split('\n')
      .filter((s) => s.includes('/r0/'))
      .slice(0, 4),
  );
  process.exitCode = 1;
});
