// Only for the disposable second installation, before any business data exist.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
const e = process.env;
assert.equal(e.R0_HOST, '127.0.0.1');
assert.equal(e.R0_DATABASE, 'phoenix_r0_second');
assert.ok(e.R0_FIXTURE_OWNER && e.instance && e.LEGACY_TEST_PASSWORD);
const inspect = (template) => execFileSync('docker', ['inspect', '--format', template, e.instance], {encoding:'utf8'}).trim();
assert.equal(inspect('{{index .Config.Labels "phoenix.rollout.fixture"}}'), e.R0_FIXTURE_OWNER);
assert.equal(inspect('{{(index (index .NetworkSettings.Ports "5432/tcp") 0).HostPort}}'), e.R0_PORT);
const require = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const { Client } = require('pg');
const { GenericCrudService } = require('./dist/modules/generic-crud/generic-crud.service.js');
const { Logger } = require('@nestjs/common');
const { BackgroundTaskService } = require('./dist/modules/background-control/background-task.service.js');
const { FarmCronService } = require('./dist/modules/farm/farm.cron.js');
const { EggDailyService } = require('./dist/modules/wms/egg-daily.service.js');
Logger.overrideLogger(false);
const client = (user, database = e.R0_DATABASE) => new Client({ user, database,
  host: '127.0.0.1', port: Number(e.R0_PORT), password: e.LEGACY_TEST_PASSWORD, connectionTimeoutMillis: 3000 });
for (const user of ['obsolete_app','obsolete_job']) {
  const positive = client(user, 'postgres');
  await positive.connect();
  try {
    assert.equal((await positive.query('SELECT current_user')).rows[0].current_user, user);
    if (user === 'obsolete_app') {
      // Use a session-local legacy table in the disposable control database.
      await positive.query('CREATE TEMP TABLE wms_zones(zone_code text PRIMARY KEY)');
      const manager = { query: async (sql, params) => (await positive.query(sql, params)).rows };
      await new GenericCrudService(manager).create('wms_zones', { zone_code: 'OLD-CLIENT' });
      assert.equal((await positive.query('SELECT zone_code FROM pg_temp.wms_zones')).rows[0].zone_code, 'OLD-CLIENT');
    }
  } finally { await positive.end(); }
  if (user === 'obsolete_app' || process.argv[2] === 'fenced') {
    const denied = client(user);
    try { await assert.rejects(denied.connect(), { code: '42501' }); } finally { await denied.end(); }
  }
}
if (process.argv[2] === 'fenced') {
  console.log('T38_OLD_CRUD=PASS executable=GenericCrudService control=created target=42501');
  console.log('T38_TCP=PASS roles=2 control=2 application=42501 scheduler=42501');
} else {
  assert.equal(process.argv[2], 'limited');
  const pg = client('obsolete_job');
  await pg.connect();
  try {
    const results = [];
    const db = { async query(sql, args) {
      try {
        const {rows} = await pg.query(sql, args);
        results.push(rows[0]?.ready === false ? 'resolver-absent' : 'unexpected');
        return rows;
      } catch (error) { results.push(error.code); throw error; }
    } };
    let failures = 0, checked = 0;
    const monitor = { fail: async (job) => { assert.equal(job, 'farm_daily'); failures++; }, ok: () => assert.fail() };
    const run = async (control) => {
      await new EggDailyService(db, null, control).persistCommitTimes();
      await new FarmCronService(db, monitor, control).updateMedicationStatus();
    };
    // Recreate the worker twice with a closed admission gate. No callbacks can reach SQL.
    for (let n = 0; n < 2; n++) await run(new BackgroundTaskService(null, {
      bindLoss() {}, bindIdentity() {}, async gateEnter() { checked++; return false; },
    }));
    assert.equal(checked, 4);
    assert.deepEqual(results, []);
    // Exercise the legacy callbacks separately, even if an obsolete scheduler ignored the gate.
    const jobs = [];
    await run({ async runScheduled(name, scope, action) {
      assert.equal(scope, 'LOCAL'); jobs.push(name); return action();
    } });
    assert.deepEqual(jobs, ['wms.egg-daily-commit-times', 'farm.medication-status']);
    assert.deepEqual(results, ['resolver-absent', '42P01']);
    assert.equal(failures, 1);
    await assert.rejects(pg.query('INSERT INTO inv_ledger(qty) VALUES (1)'), {code:'42501'});
    await assert.rejects(pg.query('SET ROLE r0_runtime'), {code:'42501'});
    console.log('T38_SCHEDULER=PASS callbacks=2 simulated-fence=4 sql-when-fenced=0 resolver=absent medication=42P01 ledger=42501 role=42501');
  } finally { await pg.end(); }
}
