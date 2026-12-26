// Local mixed-package rehearsal only. The fixture owns its disposable PG18 instance.
const assert = require('node:assert/strict');
const { withDatabase } = require('./access-check.cjs');
const { connection, verifyGovernance } = require('../../apps/api/dist/r0/storage');
const { configureTrial, suspendRestoredTrials, trialModules } = require('../../apps/api/dist/r0/trials');

async function run({ args, runtime, appDb, restoreCopy }) {
  const state = async expected => {
    await verifyGovernance(appDb.manager, runtime);
    assert.deepEqual(await trialModules(appDb.manager), expected);
    const [rights] = await appDb.query(`SELECT
      has_table_privilege('r3_readings','INSERT') AS readings,
      has_table_privilege('r3_lease','INSERT') AS lease,
      has_any_column_privilege('r3_merchant','UPDATE,INSERT') AS bind,
      has_any_column_privilege('r3_channel','UPDATE,INSERT') AS confirm,
      has_any_column_privilege('r3_trial','UPDATE,INSERT') AS register`);
    const device = expected.includes('36');
    assert.deepEqual(rights, { readings:device, lease:device, bind:false, confirm:false, register:false });
  };
  const all = ['31','32','36'];
  await state([]);
  await Promise.all(all.map(id => configureTrial(args, id, true)));
  await state(all);
  await configureTrial(args,'31',false);
  await state(['32','36']);
  await configureTrial(args,'36',false);
  await state(['32']);
  await Promise.all(['31','36'].map(id => configureTrial(args,id,true)));
  await state(all);
  const copy = restoreCopy();
  await suspendRestoredTrials(copy);
  const isolated = await connection(copy, true).initialize();
  try {
    const [summary] = await isolated.query(`SELECT count(*)::int AS total, bool_or(enabled) AS enabled,
      has_database_privilege('r0_runtime',current_database(),'CONNECT') AS access,
      has_any_column_privilege('r0_runtime','r3_readings','INSERT') AS ingest FROM r3_trial`);
    assert.deepEqual(summary, { total:3, enabled:false, access:false, ingest:false });
  } finally {
    await isolated.destroy();
  }
  await state(all);
  await configureTrial(args, 'all', false);
  await state([]);
  await appDb.query('SELECT * FROM r3_latest LIMIT 1');
  await appDb.query('SELECT * FROM r3_channel LIMIT 1');
  console.log('R3_FIRST=PASS active=3->2->1->3->0 fenced=3 source=unchanged runtime=restricted');
}
withDatabase(run, true, true, true).catch(e => {
  console.error('R3_FIRST_FAIL', e.code || e.name, e.message?.slice(0, 140));
  process.exitCode = 1;
});
