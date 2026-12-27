// Exercise all three packages against one company before restoring a fenced copy.
// This fixture owns its loopback-only PostgreSQL cluster. No external service is contacted.
const assert = require('node:assert/strict');
const { withDatabase } = require('./access-check.cjs');
const { exercise } = require('./operations-check.cjs');
const { check } = require('./valuation-check.cjs');
const { connection } = require('../../apps/api/dist/r0/storage');
const { configureTrial, suspendRestoredTrials, trialModules } = require('../../apps/api/dist/r0/trials');

async function snapshot(db) {
  const result = {};
  for (const table of [
    'r0_files',
    'r0_records',
    'r1_documents',
    'r1_steps',
    'r1_lots',
    'inv_batches',
    'inv_ledger',
    'r2_values',
    'r2_journal',
    'r3_lease',
    'r3_readings',
  ]) {
    const rows = await db.query(
      'SELECT to_jsonb(t)::text AS body FROM ' + table + ' t ORDER BY to_jsonb(t)::text COLLATE "C"',
    );
    assert.ok(rows.length, table);
    result[table] = rows.map((r) => r.body);
  }
  return result;
}
async function run(ctx, f) {
  const { args, appDb, restoreCopy } = ctx;
  await require('./expense-check.cjs').run(ctx, { ...f, mixed: true });
  await require('./retail-check.cjs').run(ctx, f);
  await require('./monitor-check.cjs').run(ctx, f);
  const fx = process.argv.includes('--fx');
  if (fx) {
    const { install } = require('../../apps/api/dist/r0/install');
    assert.equal(await install(args, false, false, false, true), 'UPGRADED');
    await require('./fx-check.cjs').check(ctx, f);
  }
  const all = fx ? ['31', '32', '33', '36'] : ['31', '32', '36'];
  for (const n of all) await configureTrial(args, n, true);
  assert.deepEqual(await trialModules(appDb.manager), all);
  const [totals] = await appDb.query(
    `SELECT
    sum(CASE WHEN debit='CASH' THEN amount WHEN credit='CASH' THEN -amount ELSE 0 END)::text AS cash,
    sum(CASE WHEN credit='AP' THEN amount WHEN debit='AP' THEN -amount ELSE 0 END)::text AS ap,
    sum(CASE WHEN debit='EXPENSE' THEN amount WHEN credit='EXPENSE' THEN -amount ELSE 0 END)::text AS expense,
    sum(CASE WHEN credit='DUE_OUT' THEN amount WHEN debit='DUE_OUT' THEN -amount ELSE 0 END)::text AS refund
    FROM r2_journal WHERE company=$1`,
    [f.company],
  );
  assert.deepEqual(totals, { cash: '18000', ap: '3700', expense: '4500', refund: '0' });
  if (process.argv.includes('--restock')) {
    const [position] = await appDb.query(
      `
      SELECT (SELECT count(*)::int FROM r1_documents WHERE kind='t.restockOut' AND stage='CLOSED') AS sent,
        (SELECT count(*)::int FROM r1_documents WHERE kind='t.shopExcess' AND stage='CLOSED') AS returned,
        (SELECT count(*)::int FROM r1_documents WHERE kind='t.restockIn' AND stage='POSTED') AS received,
        sum(CASE WHEN j.debit='TRANSIT' THEN j.amount WHEN j.credit='TRANSIT' THEN -j.amount ELSE 0 END)::text AS transit,
        sum(CASE WHEN j.credit='TRANSIT' THEN j.amount ELSE 0 END)::text AS stocked
      FROM r2_journal j JOIN r1_documents d ON d.id=j.doc
      WHERE d.kind IN ('t.restockOut','t.restockIn') AND j.company=$1`,
      [f.company],
    );
    assert.deepEqual(position, { sent: 2, returned: 1, received: 3, transit: '0', stocked: '216' });
    console.log('R31_SHARED=PASS shipments=2 received=3 returned=1 transit=0 stocked=216');
  }
  if (process.argv.includes('--retail-period')) {
    await require('./period-check.cjs').periodCheck({
      ...f,
      db: appDb,
      location: f.target,
      mixed: true,
      retail: true,
    });
  }
  const original = await snapshot(appDb);
  const copy = restoreCopy();
  await suspendRestoredTrials(copy);
  const isolated = await connection(copy, true).initialize();
  try {
    const [fence] = await isolated.query(`SELECT count(*)::int AS total, bool_or(enabled) AS enabled,
      has_database_privilege('r0_runtime',current_database(),'CONNECT') AS access,
      has_table_privilege('r0_runtime','r3_readings','INSERT') AS ingest FROM r3_trial`);
    assert.deepEqual(fence, { total: all.length, enabled: false, access: false, ingest: false });
    assert.deepEqual(await snapshot(isolated), original);
  } finally {
    await isolated.destroy();
  }
  assert.deepEqual(await trialModules(appDb.manager), all);
  assert.deepEqual(await snapshot(appDb), original);
  console.log(
    'R3_SHARED=PASS company=1 cash=18000 AP=3700 expense=4500 DUE_OUT=0 tables=11 docs=' +
      original.r1_documents.length +
      ' entries=' +
      original.r2_journal.length +
      ' readings=' +
      original.r3_readings.length +
      ' fenced=' + all.length + ' source=unchanged',
  );
}
withDatabase(
  (ctx) => exercise(ctx, (f) => check(ctx, f, (data) => run(ctx, data))),
  true,
  false,
  false,
  true,
).catch((e) => {
  console.error(
    'R3_SHARED_FAIL',
    e.code || e.name,
    e.message?.slice(0, 145),
    e.stack
      ?.split('\n')
      .filter((s) => s.includes('/r0/'))
      .slice(0, 4),
  );
  process.exitCode = 1;
});
