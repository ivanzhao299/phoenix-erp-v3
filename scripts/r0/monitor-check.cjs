// Uses only the ephemeral PostgreSQL cluster owned by access-check.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { withDatabase } = require('./access-check.cjs');
const { exercise } = require('./operations-check.cjs');
const { configureTrial, trialModules } = require('../../apps/api/dist/r0/trials');

async function run(ctx, f) {
  const { args, appDb: db } = ctx;
  const { member, seed, ref, peer, op, proof, call, warehouse, company, upload } = f;
  const enable = async on => assert.deepEqual(await configureTrial(args, '36', on), on ? ['36'] : []);
  assert.deepEqual(await trialModules(db.manager), []);
  const collector = await member('collector36', 'telemetry');
  const reviewer = await member('reviewer36', 'monitor,alarmReview');
  const other = await member('other36', 'monitor,alarmReview');
  const at = minutes => new Date(Date.now() - minutes * 60000).toISOString();
  const sensor = await seed('sensor', {
    house: f.house, vendor: 'coop', device: 'S1', channel: 'A', measure: '℃', metric: '温度',
    period: '5', since: at(180), untilAt: at(-60), floor: '-30', ceiling: '70', lower: '10',
    upper: '30', band: '1', trigger: '2', clear: '2', stale: '15', escalate: '15',
  });
  const run = (a, task, params = {}, ds) => op(a, 'monitor', { task, company, sensor, proof, ...params }, ds);
  const read = a => call(a, 'monitorBoard', { company });
  await assert.rejects(run(collector, 'lease'), /未启用/);
  await enable(true);
  const { signals } = require('../../apps/api/dist/r0/monitor');
  const [record] = await db.query('SELECT * FROM r0_records WHERE id=$1',[sensor]);
  const reading = (minutes, value) => ({sample: new Date(at(minutes)), reading:String(value), quality:'VALID'});
  const alarms = rows => signals(record, rows, Date.now()).alarms.filter(r => r.type !== '缺报');
  assert.deepEqual(alarms([reading(10,32),reading(9.99,33)]), []);
  const crossed = [reading(25,32),reading(20,33),reading(15,6),reading(10,7)];
  assert.deepEqual(alarms([...crossed,reading(5,24),reading(4.99,22)]).map(r=>[r.type,r.recovered]),
    [['过高',''],['过低','']]);
  assert.ok(alarms([...crossed,reading(5,24),reading(0,22)]).every(r=>r.recovered));
  const previous = await run(collector, 'lease');
  const lease = await run(collector, 'lease', {}, peer);
  const samples = [32,33,25,24].map((value, i) => ({
    event: 'observation-' + i, at: at(20 - 5 * i), value: String(value), unit: '℃',
  }));
  await assert.rejects(run(collector, 'ingest', { ...ref(previous), samples }), /租约/);
  const params = { ...ref(lease), samples, key: randomUUID() };
  const saved = await run(collector, 'ingest', params);
  assert.equal((await run(collector, 'ingest', params, peer)).id, saved.id);
  const second = await run(collector, 'lease');
  await run(collector, 'ingest', { ...ref(second), samples });
  assert.equal((await db.query('SELECT 1 FROM r3_readings')).length, 4);
  const batch = await run(collector, 'lease');
  await assert.rejects(run(collector, 'ingest', {
    ...ref(batch), samples: [{ ...samples[0], revision: 2, value: '25' }],
  }), /权限|授权/);
  const panel = (await read(reviewer)).cards[0];
  assert.equal(panel.count, 4);
  assert.equal((await read(collector)).cards[0].hourly.length, 0);
  const alarm = panel.alarms.find(a => a.type === '过高' && a.recovered).id;
  await run(reviewer, 'ack', { alarm });
  await run(reviewer, 'handle', { alarm });
  await assert.rejects(run(reviewer, 'closeAlert', { alarm }), /不同自然人/);
  await run(other, 'closeAlert', { alarm });
  await enable(false);
  await assert.rejects(run(collector, 'lease', {}, peer), /未启用/);
  assert.equal((await read(reviewer)).enabled, false);
  assert.equal((await db.query("SELECT has_table_privilege('r3_readings','INSERT') AS ok"))[0].ok, false);
  await enable(true);
  assert.equal((await read(reviewer)).cards[0].count, 4);
  await assert.rejects(run(collector, 'ingest', { ...ref(batch), samples }), /租约/);
  const editor = await member('editor36','telemetry,alarmReview');
  const correction = await run(editor, 'lease');
  await run(editor, 'ingest', { ...ref(correction), samples:[{ ...samples[3], revision:2, value:'32' }] });
  const reopened = (await read(other)).cards[0].alarms.find(a => a.type === '过高');
  assert.equal(reopened.stage, 'OPEN');
  assert.notEqual(reopened.id, alarm);
  assert.equal(reopened.recovered, '');
  await assert.rejects(run(reviewer, 'ack', { alarm }), /修订/);
  await run(reviewer,'ack',{alarm:reopened.id});
  console.log('R36_MONITOR=PASS reopen=1 burst=denied cross=2 stale=denied readings=4 duplicate=0 revision=denied close=independent suspended=read-only');
}
withDatabase(ctx => exercise(ctx, f => run(ctx, f)), true, true, true).catch(e => {
  console.error('R36_FAIL', e.code || e.name, e.message?.slice(0, 134),
    e.stack?.split('\n').filter(s => s.includes('/r0/')).slice(0,5));
  process.exitCode = 1;
});
