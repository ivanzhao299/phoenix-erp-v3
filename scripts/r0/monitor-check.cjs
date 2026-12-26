// Uses only the ephemeral PostgreSQL cluster owned by access-check.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { withDatabase } = require('./access-check.cjs');
const { exercise } = require('./operations-check.cjs');
const { configureTrial, trialModules } = require('../../apps/api/dist/r0/trials');

async function run(ctx, f) {
  const { args, appDb: db } = ctx;
  const { member, seed, ref, peer, op, proof, call, warehouse, company, upload } = f;
  const enable = async (on) => assert.deepEqual(await configureTrial(args, '36', on), on ? ['36'] : []);
  assert.deepEqual(await trialModules(db.manager), []);
  const collector = await member('collector36', 'telemetry');
  const reviewer = await member('reviewer36', 'monitor,alarmReview');
  const other = await member('other36', 'monitor,alarmReview');
  const at = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
  const sensor = await seed('sensor', {
    house: f.house,
    vendor: 'coop',
    device: 'S1',
    channel: 'A',
    measure: '℃',
    metric: '温度',
    period: '5',
    since: at(180),
    untilAt: at(-60),
    floor: '-30',
    ceiling: '70',
    lower: '10',
    upper: '30',
    band: '1',
    trigger: '2',
    clear: '2',
    stale: '15',
    escalate: '15',
  });
  const run = (a, task, params = {}, ds) =>
    op(
      a,
      'monitor',
      { task, company, sensor, proof, source: { vendor: 'coop', device: 'S1', channel: 'A' }, ...params },
      ds,
    );
  const read = (a) => call(a, 'monitorBoard', { company });
  await assert.rejects(run(collector, 'lease'), /未启用/);
  await enable(true);
  const { signals } = require('../../apps/api/dist/r0/monitor');
  const [record] = await db.query('SELECT * FROM r0_records WHERE id=$1', [sensor]);
  const reading = (minutes, value) => ({
    sample: new Date(at(minutes)),
    reading: String(value),
    quality: 'VALID',
  });
  const alarms = (rows) => signals(record, rows, Date.now()).alarms.filter((r) => r.type !== '缺报');
  assert.deepEqual(alarms([reading(10, 32), reading(9.99, 33)]), []);
  const crossed = [reading(25, 32), reading(20, 33), reading(15, 6), reading(10, 7)];
  assert.deepEqual(
    alarms([...crossed, reading(5, 24), reading(4.99, 22)]).map((r) => [r.type, r.recovered]),
    [
      ['过高', ''],
      ['过低', ''],
    ],
  );
  assert.ok(alarms([...crossed, reading(5, 24), reading(0, 22)]).every((r) => r.recovered));
  const previous = await run(collector, 'lease');
  const lease = await run(collector, 'lease', {}, peer);
  const samples = [32, 33, 25, 24].map((value, i) => ({
    event: 'observation-' + i,
    at: at(20 - 5 * i),
    value: String(value),
    unit: '℃',
  }));
  await assert.rejects(run(collector, 'ingest', { ...ref(previous), samples }), /租约/);
  await assert.rejects(
    run(collector, 'ingest', {
      ...ref(lease),
      samples,
      source: { vendor: 'coop', device: 'S1', channel: 'B' },
    }),
    /采集来源/,
  );
  assert.equal((await read(collector)).cards[0].lease.id, lease.id);
  const params = { ...ref(lease), samples, key: randomUUID() };
  const saved = await run(collector, 'ingest', params);
  assert.equal((await run(collector, 'ingest', params, peer)).id, saved.id);
  const second = await run(collector, 'lease');
  await run(collector, 'ingest', { ...ref(second), samples });
  assert.equal((await db.query('SELECT 1 FROM r3_readings')).length, 4);
  const batch = await run(collector, 'lease');
  await assert.rejects(
    run(collector, 'ingest', {
      ...ref(batch),
      samples: [{ ...samples[0], revision: 2, value: '25' }],
    }),
    /权限|授权/,
  );
  const panel = (await read(reviewer)).cards[0];
  assert.equal(panel.count, 4);
  assert.equal((await read(collector)).cards[0].hourly.length, 0);
  const alarm = panel.alarms.find((a) => a.type === '过高' && a.recovered).id;
  await run(reviewer, 'ack', { alarm });
  await run(reviewer, 'handle', { alarm });
  await assert.rejects(run(reviewer, 'closeAlert', { alarm }), /不同自然人/);
  await run(other, 'closeAlert', { alarm });
  const empty = await seed('sensor', { ...record.data, device: 'S2' });
  assert.ok((await read(reviewer)).cards.some((c) => c.id === empty));
  await enable(false);
  await assert.rejects(run(collector, 'lease', {}, peer), /未启用/);
  const history = await read(reviewer);
  assert.equal(history.enabled, false);
  assert.deepEqual(
    history.cards.map((c) => c.id),
    [sensor],
  );
  assert.equal(history.cards[0].history, true);
  await assert.rejects(read(collector), /未启用/);
  assert.equal((await db.query("SELECT has_table_privilege('r3_readings','INSERT') AS ok"))[0].ok, false);
  await enable(true);
  assert.equal((await read(reviewer)).cards.find((c) => c.id === sensor).count, 4);
  await assert.rejects(run(collector, 'ingest', { ...ref(batch), samples }), /租约/);
  const editor = await member('editor36', 'telemetry,alarmReview');
  const correction = await run(editor, 'lease');
  await run(editor, 'ingest', { ...ref(correction), samples: [{ ...samples[3], revision: 2, value: '32' }] });
  const reopened = (await read(other)).cards
    .find((c) => c.id === sensor)
    .alarms.find((a) => a.type === '过高');
  assert.equal(reopened.stage, 'OPEN');
  assert.notEqual(reopened.id, alarm);
  assert.equal(reopened.recovered, '');
  await assert.rejects(run(reviewer, 'ack', { alarm }), /修订/);
  await run(reviewer, 'ack', { alarm: reopened.id });
  const hour = Math.floor(Date.now() / 3600000) * 3600000 - 3600000;
  const instant = new Date(hour + 300000).toISOString();
  const late = await run(collector, 'lease');
  await run(
    collector,
    'ingest',
    {
      ...ref(late),
      samples: Array.from({ length: 12 }, (_, i) => ({
        ...samples[0],
        event: 'later-' + i,
        at: instant,
        value: '23',
      })),
    },
    peer,
  );
  const bucket = (await read(other)).cards
    .find((c) => c.id === sensor)
    .hourly.find((r) => +new Date(r.hour) === hour);
  assert.ok(bucket.samples >= 12);
  assert.equal(bucket.expected, 12);
  assert.equal(bucket.covered + bucket.missing, 12);
  assert.ok(bucket.covered >= 1 && bucket.covered <= 5 && bucket.missing >= 7);
  if (process.argv.includes('--browser')) {
    await require('./trial-browser.cjs').browserTrial(
      ctx,
      f,
      '环境监测',
      'telemetry,monitor',
      async ({ button, page, submit }) => {
        const buttons = button('申请采集租约');
        const old = await db.query('SELECT count(*)::int AS total FROM r3_readings');
        await buttons.first().click();
        await submit('申请采集租约');
        await button('导入读数').first().click();
        const [owner] = await db.query('SELECT binding FROM r3_lease ORDER BY issued DESC LIMIT 1');
        assert.ok([sensor, empty].includes(owner.binding));
        const payload = {
          source: { vendor: 'coop', device: owner.binding === sensor ? 'S1' : 'S2', channel: 'A' },
          samples: [{ event: 'reading-file', at: at(1), value: '27', unit: '℃' }],
        };
        await page
          .locator('input[name=batch]')
          .setInputFiles({
            name: 'readings.json',
            mimeType: 'application/json',
            buffer: Buffer.from(JSON.stringify(payload)),
          });
        await submit('导入读数');
        assert.equal(
          (await db.query('SELECT count(*)::int AS total FROM r3_readings'))[0].total,
          old[0].total + 1,
        );
        await page.getByText('逐小时覆盖情况').first().waitFor();
      },
    );
  }
  console.log(
    'R36_MONITOR=PASS hours=deduplicated empty=hidden reopen=1 burst=denied cross=2 stale=denied readings=4 duplicate=0 revision=denied close=independent suspended=read-only',
  );
}
module.exports = { run };
if (require.main === module) withDatabase((ctx) => exercise(ctx, (f) => run(ctx, f)), true, true, true).catch((e) => {
  console.error(
    'R36_FAIL',
    e.code || e.name,
    e.message?.slice(0, 134),
    e.stack
      ?.split('\n')
      .filter((s) => s.includes('/r0/'))
      .slice(0, 5),
  );
  process.exitCode = 1;
});
